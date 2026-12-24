import type { Board } from "./board.js";
import type { Notifier } from "./notify.js";
import type { Store } from "./store.js";

/** What is remembered about a camera eye, connected or not. */
export interface EyeRecord {
  /** The name in lower case. */
  id: string;
  name: string;
  /** Set when it dropped off without being turned off. */
  lostAt?: number;
  /** Whether the grace period after dropping off has been dealt with. */
  settled?: boolean;
  /** Undefined for a camera only known from its battery reports. */
  seen?: boolean;
  battery?: { level: number; warnedAt?: number; warnedLevel?: number };
}

const GRACE_MS = 30_000;
const HOUR = 3600_000;
/** A watch that went blind this long before the drop already said so. */
const WATCH_LOST_MS = 10 * 60_000;
const LOW = 20;
const VERY_LOW = 10;
const BATTERY_REPEAT_MS = 30 * 60_000;

const cameraTitle = (name: string) => {
  const title = name.charAt(0).toUpperCase() + name.slice(1);
  return /camera$/i.test(title) ? title : `${title} camera`;
};

/**
 * Notices when a camera eye drops off mid-cook or its battery runs low, and
 * puts a quiet notice on the board plus one phone push.
 */
export class CameraGuard {
  private eyes: EyeRecord[];
  private interval?: NodeJS.Timeout;

  constructor(
    private readonly board: Board,
    private readonly store: Store,
    /** Whether anyone would miss a camera right now. */
    private readonly cooking: () => boolean,
    private readonly notify?: Notifier,
    now = Date.now(),
  ) {
    this.eyes = store.loadEyes();
    // Eyes that were connected when the server stopped have to come back.
    for (const e of this.eyes) if (e.seen) e.lostAt ??= now;
  }

  run(everyMs = 1000): void {
    this.interval = setInterval(() => this.tick(), everyMs);
  }

  close(): void {
    clearInterval(this.interval);
  }

  connected(name: string): void {
    const eye = this.record(name);
    eye.seen = true;
    eye.lostAt = undefined;
    eye.settled = undefined;
    this.save();
    this.board.clearNotice("gone", eye.id);
  }

  /** An eye went away: turned off with its button (or renamed), or just gone. */
  left(name: string, onPurpose: boolean, now = Date.now()): void {
    const eye = this.record(name);
    if (onPurpose) {
      this.eyes = this.eyes.filter((e) => e !== eye);
      this.board.clearNotice("battery", eye.id);
    } else {
      eye.lostAt = now;
      eye.settled = false;
    }
    this.save();
  }

  tick(now = Date.now()): void {
    let changed = false;
    for (const eye of this.eyes) {
      if (!eye.lostAt || eye.settled || now - eye.lostAt < GRACE_MS) continue;
      eye.settled = true;
      changed = true;
      if (this.cooking() && !this.board.watchLostSince(eye.name, eye.lostAt - WATCH_LOST_MS)) {
        this.warn("gone", eye, `${cameraTitle(eye.name)} is gone`, "Its phone may be off, locked or on another page.");
      }
    }
    const kept = this.eyes.filter((e) => !e.lostAt || now - e.lostAt < HOUR || e.battery);
    if (changed || kept.length !== this.eyes.length) {
      this.eyes = kept;
      this.save();
    }
  }

  /** Cameras that dropped off in the last hour and aren't back. */
  lostLately(now = Date.now()): { name: string; lostAt: number }[] {
    return this.eyes.flatMap((e) => (e.lostAt && now - e.lostAt < HOUR ? [{ name: e.name, lostAt: e.lostAt }] : []));
  }

  /** A battery level in percent. Returns whether it raised a warning. */
  battery(camera: string, level: number, charging = false, now = Date.now()): boolean {
    const name = camera.trim();
    if (!name || name.length > 40) throw new Error("camera must be a name of up to 40 characters.");
    if (!(level >= 0 && level <= 100)) throw new Error("level must be a number from 0 to 100.");
    const percent = Math.round(level);
    const eye = this.record(name);
    const last = eye.battery;
    eye.battery = { ...last, level: percent };
    let warned = false;
    if (percent > LOW || charging) this.board.clearNotice("battery", eye.id);
    else {
      const text = `${cameraTitle(eye.name)}: ${percent}% battery`;
      const rested = !last?.warnedAt || now - last.warnedAt >= BATTERY_REPEAT_MS;
      const worse = percent <= VERY_LOW && (last?.warnedLevel ?? 100) > VERY_LOW;
      warned = rested || worse;
      if (warned) {
        eye.battery = { level: percent, warnedAt: now, warnedLevel: percent };
        this.warn("battery", eye, text, "Plug it in.");
      } else this.board.updateNotice("battery", eye.id, text);
    }
    this.save();
    return warned;
  }

  private record(name: string): EyeRecord {
    const id = name.trim().toLowerCase();
    let eye = this.eyes.find((e) => e.id === id);
    if (!eye) this.eyes.push((eye = { id, name: name.trim() }));
    return eye;
  }

  private warn(kind: "gone" | "battery", eye: EyeRecord, text: string, hint: string): void {
    this.board.addNotice(kind, eye.id, text);
    // Quieter than an alarm: normal priority, and never repeated.
    void this.notify?.({ title: "Sous: camera", body: `${text}. ${hint}`, priority: 3, tag: "camera" });
  }

  private save(): void {
    try {
      this.store.saveEyes(this.eyes);
    } catch (err) {
      console.error("Could not save cameras:", err);
    }
  }
}
