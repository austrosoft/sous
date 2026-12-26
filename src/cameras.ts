import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";

export interface Frame {
  /** Base64 JPEG, no data: prefix. */
  data: string;
  mimeType: string;
  width: number;
  height: number;
  /** A reduced copy, when asked for. Same format as data. */
  small?: string;
  capturedAt: number;
  /** What the eye captured from, e.g. "photo 4032x3024" or "video frame 1920x1080". */
  source?: string;
  /** Which of the device's cameras, e.g. "Back Camera". */
  lens?: string;
}

/** Part of the full picture to zoom into, as fractions (0-1) of its size. */
export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Eye {
  id: string;
  name: string;
  socket: WebSocket;
  /** Random per page load, so a reconnect is recognised before the old connection is known to be dead. */
  device?: string;
  connectedAt: number;
}

interface Pending {
  resolve: (f: Frame) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  eyeId: string;
}

function parsePicture(url: unknown): { data: string; mimeType: string } | undefined {
  const match = typeof url === "string" ? /^data:(image\/(?:jpeg|png|webp));base64,(?=.)/.exec(url) : null;
  return match ? { mimeType: match[1], data: match.input.slice(match[0].length) } : undefined;
}

/**
 * Devices that registered as "eyes". Frames are requested on demand over the
 * eye's WebSocket and handed straight back to the caller; nothing is stored.
 */
export class Cameras {
  private eyes = new Map<string, Eye>();
  private pending = new Map<string, Pending>();
  onChange: () => void = () => {};
  onConnected: (name: string) => void = () => {};
  onLeft: (name: string, onPurpose: boolean) => void = () => {};

  constructor(private readonly timeoutMs = 15_000) {}

  register(socket: WebSocket, requestedName: string, device?: string): Eye {
    const before = device && [...this.eyes.values()].find((e) => e.device === device);
    if (before) {
      this.remove(before.id);
      if (before.socket !== socket) before.socket.terminate();
    }
    const name = this.uniqueName(requestedName.trim() || this.defaultName());
    const eye: Eye = { id: randomUUID(), name, socket, device, connectedAt: Date.now() };
    this.eyes.set(eye.id, eye);
    this.onConnected(name);
    this.onChange();
    return eye;
  }

  /** The eye was turned off on purpose, or its connection dropped. */
  unregister(id: string, onPurpose: boolean): void {
    const eye = this.remove(id);
    if (!eye) return;
    this.onLeft(eye.name, onPurpose);
    this.onChange();
  }

  private remove(id: string): Eye | undefined {
    const eye = this.eyes.get(id);
    this.eyes.delete(id);
    for (const [reqId, p] of this.pending) {
      if (p.eyeId === id) {
        clearTimeout(p.timer);
        p.reject(new Error("The camera disconnected before sending a picture."));
        this.pending.delete(reqId);
      }
    }
    return eye;
  }

  rename(id: string, name: string): string | undefined {
    const eye = this.eyes.get(id);
    if (!eye) return undefined;
    const before = eye.name;
    eye.name = this.uniqueName(name.trim() || eye.name, id);
    if (eye.name !== before) {
      this.onLeft(before, true);
      this.onConnected(eye.name);
    }
    this.onChange();
    return eye.name;
  }

  list(): { name: string; connectedAt: number }[] {
    return [...this.eyes.values()].map(({ name, connectedAt }) => ({ name, connectedAt }));
  }

  private defaultName(): string {
    let i = 1;
    while (this.byName(`VID${i}`)) i++;
    return `VID${i}`;
  }

  private uniqueName(name: string, selfId?: string): string {
    let candidate = name;
    let i = 2;
    while ([...this.eyes.values()].some((e) => e.id !== selfId && e.name.toLowerCase() === candidate.toLowerCase())) {
      candidate = `${name} ${i++}`;
    }
    return candidate;
  }

  private byName(name: string): Eye | undefined {
    const lower = name.toLowerCase();
    return [...this.eyes.values()].find((e) => e.name.toLowerCase() === lower);
  }

  resolveEye(name?: string): Eye {
    const eyes = [...this.eyes.values()];
    if (!eyes.length) {
      throw new Error('No cameras connected. On a spare phone, open the Sous page and tap Eye.');
    }
    if (!name) {
      if (eyes.length === 1) return eyes[0];
      throw new Error(`Several cameras are connected (${eyes.map((e) => e.name).join(", ")}). Say which one.`);
    }
    const eye =
      this.byName(name) ?? eyes.find((e) => e.name.toLowerCase().includes(name.toLowerCase()));
    if (!eye) throw new Error(`No camera called "${name}". Connected: ${eyes.map((e) => e.name).join(", ")}.`);
    return eye;
  }

  capture(name?: string, region?: Region, light = false, small = false): Promise<Frame & { camera: string }> {
    const eye = this.resolveEye(name);
    const reqId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(
          new Error(
            `${eye.name} did not send a picture in time. Its screen may be locked or the Sous page in the background.`,
          ),
        );
      }, this.timeoutMs);
      this.pending.set(reqId, {
        eyeId: eye.id,
        timer,
        reject,
        resolve: (f) => resolve({ ...f, camera: eye.name }),
      });
      eye.socket.send(JSON.stringify({ type: "capture", reqId, region, light, small }));
    });
  }

  /** Called when an eye answers a capture request. */
  deliver(
    eyeId: string,
    msg: { reqId?: unknown; data?: unknown; width?: unknown; height?: unknown; error?: unknown; source?: unknown; lens?: unknown; small?: unknown },
  ): void {
    const reqId = typeof msg.reqId === "string" ? msg.reqId : "";
    const p = this.pending.get(reqId);
    if (!p || p.eyeId !== eyeId) return;
    this.pending.delete(reqId);
    clearTimeout(p.timer);
    if (typeof msg.error === "string") {
      p.reject(new Error(`Camera error: ${msg.error}`));
      return;
    }
    const picture = parsePicture(msg.data);
    if (!picture) {
      p.reject(new Error("The camera sent an empty picture, or not a JPEG, PNG or WebP."));
      return;
    }
    p.resolve({
      ...picture,
      width: Number(msg.width) || 0,
      height: Number(msg.height) || 0,
      small: parsePicture(msg.small)?.data,
      capturedAt: Date.now(),
      source: typeof msg.source === "string" ? msg.source.slice(0, 80) : undefined,
      lens: typeof msg.lens === "string" ? msg.lens.slice(0, 80) : undefined,
    });
  }
}
