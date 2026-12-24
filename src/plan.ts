import type { Dish, Step, StepInput } from "./board.js";
import { clockTime } from "./clock.js";

const MINUTE = 60_000;
/** Less than this counts as on time. */
export const ON_TIME_MS = 3 * MINUTE;

/**
 * With several dishes, steps go by their planned start, whatever the dish.
 * Steps without a time keep their order, after the timed ones.
 */
export function byPlan(steps: Step[]): Step[] {
  const timed = steps.filter((s) => s.startAt !== undefined).sort((a, b) => a.startAt! - b.startAt!);
  return [...timed, ...steps.filter((s) => s.startAt === undefined)];
}

/** The largest delay among undone steps whose planned start has passed, in ms. */
export function behindBy(steps: Step[], now = Date.now()): number {
  return Math.max(0, ...steps.filter((s) => !s.done && s.startAt !== undefined).map((s) => now - s.startAt!));
}

/**
 * Work back from the serving time, one step after another. Only when every
 * step says how long it takes and none has a start of its own.
 */
export function backFrom(serveAt: number | undefined, steps: StepInput[]): StepInput[] {
  if (serveAt === undefined || !steps.length || steps.some((s) => !s.durationSec || s.startAt !== undefined)) return steps;
  let end = serveAt;
  return steps
    .toReversed()
    .map((s) => ({ ...s, startAt: (end -= s.durationSec! * 1000) }))
    .reverse();
}

/** e.g. "20:05. Running 10 min behind. Now: reduce beurre blanc. Next: monkfish in the pan 20:13." */
export function planStatus(ordered: Step[], now = Date.now()): string {
  const [current, next] = ordered.filter((s) => !s.done);
  const behind = behindBy(ordered, now);
  const parts = [`${clockTime(now)}.`, behind >= ON_TIME_MS ? `Running ${Math.round(behind / MINUTE)} min behind.` : "On time."];
  const when = (s: Step) => (s.startAt === undefined ? "" : ` ${clockTime(s.startAt)}`);
  if (!current) parts.push("All steps done.");
  else if (current.startAt !== undefined && current.startAt > now) parts.push(`Nothing due yet. Next: ${current.text}${when(current)}.`);
  else {
    parts.push(`Now: ${current.text}.`);
    if (next) parts.push(`Next: ${next.text}${when(next)}.`);
  }
  return parts.join(" ");
}

export function dishText(d: Dish, steps: Step[]): string {
  const own = steps.filter((s) => s.dish === d.id);
  const serve = d.serveAt === undefined ? "" : `, serving at ${clockTime(d.serveAt)}`;
  return `${d.id}: ${d.title}${serve} (${own.filter((s) => s.done).length}/${own.length} steps done)${d.recipePath ? `, file ${d.recipePath}` : ""}`;
}
