import { type Alert, type Board, alertTitle } from "./board.js";
import type { Notifier, Push } from "./notify.js";

function message(a: Alert): Push {
  const first = { done: "Sous: it's done", warn: "Sous: look at the stove", ended: "Sous: watch finished", lost: "Sous: camera problem", temp: "Sous: target reached" };
  const what = a.detail ? `${alertTitle(a)}. ${a.detail.replace(/\.$/, "")}.` : `Time's up: ${a.label}.`;
  return {
    title: a.pushes > 0 ? "Sous: still ringing" : (first[a.kind as keyof typeof first] ?? "Sous: timer done"),
    body: `${what} Tap "Got it" on the board or tell Claude.`,
  };
}

export const REPEAT_PUSH_MS = 60_000;

/**
 * Watches the board's timers. When one ends it raises an alert. Every alert,
 * from a timer or a camera watch, is pushed to the phone, and once more if nobody has acknowledged it a minute later.
 * All state is on the board (and saved), so a restart picks up where it was.
 */
export class Alarms {
  private readonly sending = new Set<string>();
  private interval?: NodeJS.Timeout;

  constructor(
    private readonly board: Board,
    private readonly notify?: Notifier,
    private readonly repeatMs = REPEAT_PUSH_MS,
  ) {}

  start(everyMs = 250): void {
    this.tick();
    this.interval = setInterval(() => this.tick(), everyMs);
  }

  stop(): void {
    clearInterval(this.interval);
  }

  tick(now = Date.now()): void {
    this.board.fireDueTimers(now);
    if (!this.notify) return;
    for (const a of this.board.unacknowledged()) {
      const due = a.pushes === 0 || (a.pushes === 1 && now - (a.pushedAt ?? a.firedAt) >= this.repeatMs);
      if (due && !this.sending.has(a.id)) void this.push(a);
    }
  }

  private async push(alert: Alert): Promise<void> {
    this.sending.add(alert.id);
    try {
      const ok = await this.notify!(message(alert));
      this.board.recordPush(alert.id, ok);
    } finally {
      this.sending.delete(alert.id);
    }
  }
}
