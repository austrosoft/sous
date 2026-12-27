import { EventEmitter } from "node:events";
import type { Board } from "./board.js";
import { formatDuration } from "./duration.js";
import type { Cameras, Frame, Region } from "./cameras.js";
import type { Store } from "./store.js";
import { type Checker, type CheckResult, GeminiUnavailable, type Photo } from "./vision.js";

export type Verdict = CheckResult["verdict"] | "failed";

export interface WatchNote {
  at: number;
  verdict: Verdict;
  text: string;
  confidence?: CheckResult["confidence"];
  /** The check failed in a way that the next one will too. */
  blocked?: boolean;
}

export type WatchStatus = "active" | "done" | "ended" | "stopped";

export interface Watch {
  id: string;
  camera: string;
  brief: string;
  doneWhen: string;
  warnWhen: string;
  intervalSec: number;
  region?: Region;
  light: boolean;
  /** When checking starts (later than createdAt with start_after_minutes). */
  startsAt: number;
  endsAt: number;
  /** How long it was first set for, to run the same again. */
  lengthSec?: number;
  nextAt: number;
  status: WatchStatus;
  finishedAt?: number;
  /** One per check, oldest first. */
  notes: WatchNote[];
}

export interface StartWatch {
  camera?: string;
  brief: string;
  doneWhen: string;
  warnWhen: string;
  intervalSec: number;
  startAfterSec: number;
  maxSec: number;
  region?: Region;
  light: boolean;
}

const MAX_ACTIVE = 4;
const KEEP_FINISHED = 10;
/** Checks that fail in a row before it rings. */
const FAILURES_BEFORE_ALERT = 3;
const RECONNECT_MS = 15_000;

/** Photos stay in memory only, and go when the watch does. */
interface Photos {
  first?: Photo;
  previous?: Photo;
  latest?: Frame & { camera: string };
}

/**
 * Camera watches, run by the server: every interval, take a photo, have the
 * vision model judge it, leave a note, and raise an alert when it matters.
 * Emits "change" when the boards should update.
 */
export class Watches extends EventEmitter {
  private watches: Watch[];
  private photos = new Map<string, Photos>();
  private busy = new Set<string>();
  private interval?: NodeJS.Timeout;

  constructor(
    private readonly board: Board,
    private readonly cameras: Pick<Cameras, "capture" | "resolveEye">,
    private readonly store: Store,
    private readonly check?: Checker,
  ) {
    super();
    this.watches = store.loadWatches();
    // After a restart, give the cameras a moment to reconnect.
    for (const w of this.active()) w.nextAt = Math.max(w.nextAt, Date.now() + RECONNECT_MS);
  }

  run(everyMs = 1000): void {
    this.interval = setInterval(() => this.tick(), everyMs);
  }

  close(): void {
    clearInterval(this.interval);
  }

  start(input: StartWatch, now = Date.now()): Watch {
    if (!this.check) {
      throw new Error("The camera watcher needs GEMINI_API_KEY (or ANTHROPIC_API_KEY) set on the server. Until then, use look to check by hand.");
    }
    if (this.active().length >= MAX_ACTIVE) {
      throw new Error(`Already watching ${MAX_ACTIVE} things. Stop one with stop_watch first.`);
    }
    // Fails here, with a helpful message, if the camera isn't connected.
    const camera = this.cameras.resolveEye(input.camera).name;
    const startsAt = now + input.startAfterSec * 1000;
    const watch: Watch = {
      id: `w${Math.max(0, ...this.watches.map((w) => Number(w.id.slice(1)) || 0)) + 1}`,
      camera,
      brief: input.brief.trim(),
      doneWhen: input.doneWhen.trim(),
      warnWhen: input.warnWhen.trim(),
      intervalSec: input.intervalSec,
      region: input.region,
      light: input.light,
      startsAt,
      endsAt: startsAt + input.maxSec * 1000,
      lengthSec: input.maxSec,
      nextAt: startsAt,
      status: "active",
      notes: [],
    };
    this.watches.push(watch);
    this.board.log({ kind: "watchStart", camera, brief: watch.brief, doneWhen: watch.doneWhen });
    this.commit();
    return structuredClone(watch);
  }

  /**
   * Keep watching for longer: the length it was first set for, unless told
   * otherwise. Picks a finished watch up again, still knowing the first photo.
   */
  extend(id: string, by: "board" | "claude", sec?: number, now = Date.now()): Watch {
    const watch = this.find(id);
    watch.lengthSec ??= Math.round((watch.endsAt - watch.startsAt) / 1000);
    const add = sec || watch.lengthSec;
    if (watch.status === "active") {
      watch.endsAt = Math.max(now, watch.endsAt + add * 1000);
      watch.nextAt = Math.min(watch.nextAt, watch.endsAt);
    } else {
      if (add <= 0) throw new Error("That watch has already finished. Give it more time, not less.");
      if (this.active().length >= MAX_ACTIVE) throw new Error(`Already watching ${MAX_ACTIVE} things. Stop one first.`);
      watch.status = "active";
      watch.finishedAt = undefined;
      watch.endsAt = now + add * 1000;
      watch.nextAt = Math.min(now + watch.intervalSec * 1000, watch.endsAt);
    }
    this.board.acknowledgeWatch(watch.id, by);
    this.commit();
    return structuredClone(watch);
  }

  /** Newest watch by id or camera name, if there is one. */
  match(ref: string): Watch | undefined {
    const lower = ref.trim().toLowerCase();
    return structuredClone(this.watches.findLast((w) => w.id === lower || w.camera.toLowerCase() === lower));
  }

  stop(id: string, by: "board" | "claude"): Watch {
    const watch = this.find(id);
    if (watch.status === "active") this.finish(watch, "stopped");
    this.board.acknowledgeWatch(watch.id, by);
    this.commit();
    return structuredClone(watch);
  }

  /** Active watches, or the most recent one if none is running. */
  current(): Watch[] {
    const active = this.active();
    return structuredClone(active.length ? active : this.watches.slice(-1));
  }

  get(id: string): Watch {
    return structuredClone(this.find(id));
  }

  latestPhoto(id: string): (Frame & { camera: string }) | undefined {
    return this.photos.get(id)?.latest;
  }

  /** What the boards show: running watches, and finished ones until someone acknowledges them. */
  forBoards(): (Watch & { photoAt?: number })[] {
    const ringing = new Set(this.board.unacknowledged().map((a) => a.watchId));
    const shown = this.watches.filter((w) => w.status === "active" || ringing.has(w.id));
    return structuredClone(shown.map((w) => ({ ...w, photoAt: this.photos.get(w.id)?.latest?.capturedAt })));
  }

  private active(): Watch[] {
    return this.watches.filter((w) => w.status === "active");
  }

  private find(id: string): Watch {
    const watch = this.watches.find((w) => w.id === id.trim().toLowerCase());
    if (!watch) throw new Error(`No watch "${id}". Use watch_status to see them.`);
    return watch;
  }

  private commit(): void {
    const finished = this.watches.filter((w) => w.status !== "active");
    const drop = new Set(finished.slice(0, -KEEP_FINISHED).map((w) => w.id));
    this.watches = this.watches.filter((w) => !drop.has(w.id));
    for (const id of drop) this.photos.delete(id);
    try {
      this.store.saveWatches(this.watches);
    } catch (err) {
      console.error("Could not save watches:", err);
    }
    this.emit("change");
  }

  private finish(watch: Watch, status: WatchStatus): void {
    watch.status = status;
    watch.finishedAt = Date.now();
    const how = { active: "", done: "finished", ended: "ran out of time", stopped: "stopped" }[status];
    this.board.log({ kind: "watchEnd", camera: watch.camera, status: how });
  }

  tick(now = Date.now()): void {
    for (const w of this.active()) {
      if (now >= w.nextAt && !this.busy.has(w.id)) void this.runCheck(w, now);
    }
  }

  async runCheck(watch: Watch, startedAt = Date.now()): Promise<void> {
    this.busy.add(watch.id);
    try {
      const note = await this.look(watch, startedAt);
      // It may have been stopped while the photo was being judged.
      if (watch.status !== "active") return;
      this.record(watch, note, startedAt);
      this.commit();
    } finally {
      this.busy.delete(watch.id);
    }
  }

  private async look(watch: Watch, startedAt: number): Promise<WatchNote> {
    const photos = this.photos.get(watch.id) ?? {};
    this.photos.set(watch.id, photos);
    let frame: Frame & { camera: string };
    try {
      frame = await this.cameras.capture(watch.camera, watch.region, watch.light, true);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return { at: Date.now(), verdict: "failed", text: `No picture. ${why}` };
    }
    photos.latest = frame;
    // Older photos are only for comparison, so a smaller copy will do.
    const small: Photo = { data: frame.small ?? frame.data, mimeType: frame.mimeType };
    try {
      const r = await this.check!({
        camera: watch.camera,
        brief: watch.brief,
        doneWhen: watch.doneWhen,
        warnWhen: watch.warnWhen,
        elapsedSec: Math.max(0, (startedAt - watch.startsAt) / 1000),
        first: photos.first,
        previous: photos.previous,
        current: frame,
      });
      // Being wrong about "done" ruins dinner more than one extra check does.
      const verdict = r.verdict === "done" && r.confidence === "low" ? "keep_watching" : r.verdict;
      return { at: Date.now(), verdict, text: r.sees.trim().slice(0, 200), confidence: r.confidence };
    } catch (err) {
      console.error(`[watch] ${watch.id} check failed:`, err instanceof Error ? err.message : err);
      const blocked = err instanceof GeminiUnavailable && err.lasting;
      const why = err instanceof GeminiUnavailable ? `${err.message}.` : "the check didn't work.";
      return { at: Date.now(), verdict: "failed", text: `Took a picture, but ${why}`, blocked: blocked || undefined };
    } finally {
      photos.first ??= small;
      photos.previous = small;
    }
  }

  private record(watch: Watch, note: WatchNote, startedAt: number): void {
    const previous = watch.notes.at(-1);
    watch.notes.push(note);
    this.board.log({ kind: "watchVerdict", camera: watch.camera, verdict: VERDICT_TEXT[note.verdict], text: note.text }, note.at);

    if (note.verdict === "done") {
      this.finish(watch, "done");
      this.board.raiseWatchAlert("done", watch.id, watch.camera, note.text);
      return;
    }
    if (note.verdict === "warn" && previous?.verdict !== "warn") {
      this.board.raiseWatchAlert("warn", watch.id, watch.camera, note.text);
    }
    const lastFew = watch.notes.slice(-FAILURES_BEFORE_ALERT - 1);
    const failures = lastFew.length - 1 - lastFew.findLastIndex((n) => n.verdict !== "failed");
    // No point in waiting for a third failure when nothing can work.
    if (note.blocked ? !previous?.blocked : failures === FAILURES_BEFORE_ALERT) {
      this.board.raiseWatchAlert("lost", watch.id, watch.camera, `I can't see. ${note.text}`);
    }

    if (startedAt >= watch.endsAt) {
      this.finish(watch, "ended");
      this.board.raiseWatchAlert("ended", watch.id, watch.camera, `Not done yet. ${note.text}`);
      return;
    }
    // Keep to the rhythm, and always check once more right at the end.
    watch.nextAt = Math.min(Math.max(startedAt + watch.intervalSec * 1000, Date.now()), watch.endsAt);
  }
}

const VERDICT_TEXT: Record<Verdict, string> = {
  keep_watching: "keep watching",
  warn: "WARNING",
  done: "DONE",
  unclear: "couldn't tell",
  failed: "CHECK FAILED",
};

/** Plain-text summary of one watch for Claude. */
export function describeWatch(w: Watch, now = Date.now()): string {
  const ago = (t: number) => `${formatDuration((now - t) / 1000)} ago`;
  const state =
    w.status !== "active"
      ? { done: "finished: done", ended: "finished: time ran out before it was done", stopped: "stopped" }[w.status] +
        ` ${ago(w.finishedAt ?? now)}`
      : now < w.startsAt
        ? `starts in ${formatDuration((w.startsAt - now) / 1000)}`
        : `watching, next check in ${formatDuration((w.nextAt - now) / 1000)}, ends in ${formatDuration((w.endsAt - now) / 1000)}`;
  const lines = [`${w.id} on ${w.camera}: ${w.brief} (${state})`, `Done when: ${w.doneWhen}`, `Warn when: ${w.warnWhen}`];
  const last = w.notes.at(-1);
  if (last) {
    const sure = last.confidence ? `, ${last.confidence} confidence` : "";
    lines.push(`Latest verdict: ${VERDICT_TEXT[last.verdict]}${sure}`, `History (checks so far: ${w.notes.length}):`);
    for (const n of w.notes.slice(-20)) lines.push(`- ${ago(n.at)}: ${VERDICT_TEXT[n.verdict]}. ${n.text}`);
  } else lines.push("No checks yet.");
  return lines.join("\n");
}
