import type { Board } from "./board.js";
import type { Notifier } from "./notify.js";

export const REPEAT_PUSH_MS = 60_000;

/**
 * Watches the board's timers. When one ends it raises an alert, pushes to the
 * phone, and pushes once more if nobody has acknowledged it a minute later.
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
      if (due && !this.sending.has(a.id)) void this.push(a.id, a.label, a.pushes > 0);
    }
  }

  private async push(id: string, label: string, again: boolean): Promise<void> {
    this.sending.add(id);
    try {
      const ok = await this.notify!({
        title: again ? "Sous: still ringing" : "Sous: timer done",
        body: `Time's up: ${label}. Tap "Got it" on the board or tell Claude.`,
      });
      this.board.recordPush(id, ok);
    } finally {
      this.sending.delete(id);
    }
  }
}
