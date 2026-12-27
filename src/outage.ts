import type { Board } from "./board.js";
import type { Notifier } from "./notify.js";
import type { GeminiOutage } from "./vision.js";

const PUSH_REPEAT_MS = 30 * 60_000;

/**
 * Tells the cook when a Gemini key fails: a notice on the board, which goes away
 * once it works again, and one phone push per outage. A key that comes and goes
 * pushes at most every half hour.
 */
export function outageReporter(board: Board, notify?: Notifier): (outage: GeminiOutage | undefined, now?: number) => void {
  const pushed = new Map<string, number>();
  return (outage, now = Date.now()) => {
    if (!outage) return board.clearNotice("gemini", "gemini");
    const { down, reason } = outage;
    const text = down ? `Gemini isn't working (${reason})` : `Gemini's primary key failed (${reason}), using the second key`;
    // Still up from before a restart: already told.
    if (board.snapshot.notices?.some((n) => n.kind === "gemini" && n.text === text)) return;
    board.addNotice("gemini", "gemini", text);
    const level = down ? "down" : "primary";
    if (now - (pushed.get(level) ?? -Infinity) < PUSH_REPEAT_MS) return;
    pushed.set(level, now);
    const hint = down ? "Camera watches and low token mode are off until it works again." : "Camera watches keep working.";
    void notify?.({ title: "Sous: Gemini", body: `${text}. ${hint}`, priority: down ? 4 : 3, tag: "warning" });
  };
}
