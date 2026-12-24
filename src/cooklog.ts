import { clockTime, kitchenDay } from "./clock.js";
import { formatDuration } from "./duration.js";
import { tempText, type TempUnit } from "./temps.js";

/** What happened while cooking, for writing up the recipe afterwards. Never photos. */
export type CookEvent =
  | { kind: "recipe"; title: string; path?: string }
  | { kind: "dish"; title: string; serveAt?: number; added: boolean }
  | { kind: "shift"; minutes: number; dish?: string }
  | { kind: "step"; text: string; done: boolean; dish?: string }
  | { kind: "timerSet"; label: string; sec: number }
  | { kind: "timerChanged"; label: string; bySec: number; endsAt: number }
  | { kind: "timerEarly"; label: string; leftSec: number }
  | { kind: "timerCancelled"; label: string; leftSec: number }
  | { kind: "rang"; alert: string; title: string }
  /** Belongs to the ring with the same alert id. */
  | { kind: "acknowledged"; alert: string; by: string; afterSec: number }
  | { kind: "temp"; label: string; f: number; unit: TempUnit }
  | { kind: "watchStart"; camera: string; brief: string; doneWhen: string }
  | { kind: "watchVerdict"; camera: string; verdict: string; text: string }
  | { kind: "watchEnd"; camera: string; status: string }
  | { kind: "note"; text: string };

export type LoggedEvent = CookEvent & { at: number };

/** A quiet spell this long separates one cook from the next. */
export const COOK_GAP_MS = 4 * 3600_000;
const MAX_LINES = 600;

function ackText(ack: Extract<CookEvent, { kind: "acknowledged" }> | undefined): string {
  if (!ack) return "not acknowledged";
  const after = `after ${formatDuration(ack.afterSec)}`;
  if (ack.by === "board" || ack.by === "claude") return `acknowledged ${after}`;
  return `${{ "newer alert": "replaced by a newer alert", "temperature cleared": "cleared" }[ack.by] ?? "changed or cancelled"} ${after}`;
}

function line(e: LoggedEvent, acks: Map<string, Extract<CookEvent, { kind: "acknowledged" }>>): string {
  switch (e.kind) {
    case "recipe":
      return `Recipe on the board: ${e.title}${e.path ? ` (${e.path})` : ""}`;
    case "step":
      return `Step ${e.done ? "done" : "reopened"}: ${e.dish ? `[${e.dish}] ` : ""}${e.text}`;
    case "dish":
      return `Dish ${e.added ? "added" : "removed"}: ${e.title}${e.serveAt ? `, serving at ${clockTime(e.serveAt)}` : ""}`;
    case "shift":
      return `Plan moved by ${e.minutes} min${e.dish ? ` for ${e.dish}` : ""}`;
    case "timerSet":
      return `Timer "${e.label}" ${formatDuration(e.sec)}`;
    case "timerChanged":
      return `Timer "${e.label}" ${e.bySec < 0 ? "-" : "+"}${formatDuration(Math.abs(e.bySec))}, rings at ${clockTime(e.endsAt)}`;
    case "timerEarly":
      return `Timer "${e.label}" done early${e.leftSec > 0 ? `, ${formatDuration(e.leftSec)} left` : ""}`;
    case "timerCancelled":
      return `Timer "${e.label}" cancelled${e.leftSec > 0 ? `, ${formatDuration(e.leftSec)} left` : ""}`;
    case "rang":
      return `"${e.title}" rang, ${ackText(acks.get(e.alert))}`;
    case "temp":
      return `${e.label} ${tempText(e.f, e.unit)}`;
    case "watchStart":
      return `Watching ${e.camera}: ${e.brief} (done when: ${e.doneWhen})`;
    case "watchVerdict":
      return `${e.camera}: ${e.verdict}. ${e.text}`;
    case "watchEnd":
      return `Watch on ${e.camera} ${e.status}`;
    case "note":
      return `Note: ${e.text}`;
    case "acknowledged":
      return "";
  }
}

/** A readable timeline in kitchen time, oldest first. */
export function describeLog(events: LoggedEvent[]): string {
  const acks = new Map(events.flatMap((e) => (e.kind === "acknowledged" ? [[e.alert, e] as const] : [])));
  const shown = events.filter((e) => e.kind !== "acknowledged");
  if (!shown.length) return "Nothing logged for that time.";
  const lines: string[] = [];
  let day = "";
  for (const e of shown.slice(-MAX_LINES)) {
    if (kitchenDay(e.at) !== day) lines.push(`${(day = kitchenDay(e.at))}:`);
    lines.push(`${clockTime(e.at)} ${line(e, acks)}`);
  }
  if (shown.length > MAX_LINES) lines.unshift(`Only the last ${MAX_LINES} of ${shown.length} entries. Use since and until for the rest.`);
  return lines.join("\n");
}
