const DEFAULT_TZ = "Europe/Zurich";

function formatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

function pickTimeZone(wanted: string | undefined): string {
  if (!wanted) return DEFAULT_TZ;
  try {
    formatter(wanted);
    return wanted;
  } catch {
    console.error(`KITCHEN_TZ "${wanted}" is not a time zone, using ${DEFAULT_TZ}.`);
    return DEFAULT_TZ;
  }
}

/** The kitchen's time zone: every clock time the server writes is in it. */
export const KITCHEN_TZ = pickTimeZone(process.env.KITCHEN_TZ);

const kitchen = formatter(KITCHEN_TZ);

/** What the kitchen clock shows at a moment, e.g. "19:45". */
export function clockTime(at: number): string {
  return kitchen.format(at);
}

const MINUTE = 60_000;

/** The next moment the kitchen clock turns to a time like "19:45". */
export function nextClockTime(time: string, now = Date.now()): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
    throw new Error(`"${time}" is not a clock time. Use 24-hour time like "19:45".`);
  }
  const wanted = `${m[1].padStart(2, "0")}:${m[2]}`;
  // Reading the clock minute by minute stays right when it changes for summer
  // time. Two days, because a time can be skipped on one of them.
  const first = (Math.floor(now / MINUTE) + 1) * MINUTE;
  for (let at = first; at <= first + 48 * 60 * MINUTE; at += MINUTE) {
    if (clockTime(at) === wanted) return at;
  }
  throw new Error(`The clock never shows ${wanted}.`);
}

/** A planned time like "20:13", for a dinner being cooked now: up to 3 hours ago, else the next one. */
export function plannedTime(time: string, now = Date.now()): number {
  return nextClockTime(time, now - 180 * MINUTE);
}

/** "rings at 19:45", for a timer that ends then. */
export function ringsAt(endsAt: number, now = Date.now()): string {
  return endsAt > now ? `rings at ${clockTime(endsAt)}` : "rings now";
}

const day = new Intl.DateTimeFormat("en-GB", { timeZone: KITCHEN_TZ, weekday: "short", day: "numeric", month: "short", year: "numeric" });

/** e.g. "Thu, 24 Dec 2026" */
export function kitchenDay(at: number): string {
  return day.format(at);
}

const wall = new Intl.DateTimeFormat("sv-SE", { timeZone: KITCHEN_TZ, dateStyle: "short", timeStyle: "medium" });

/** What the kitchen's calendar and clock say, read as if it were UTC. */
const asUtc = (at: number) => Date.parse(`${wall.format(at).replace(" ", "T")}Z`);

/** The moment a date and time like "2026-12-24T19:30" happens in the kitchen. */
function kitchenMoment(local: string): number {
  const wanted = Date.parse(`${local}:00Z`);
  // Correct by the offset at the guess, twice, for guesses across a clock change.
  if (Number.isNaN(wanted)) return NaN;
  let at = wanted;
  for (let i = 0; i < 2; i++) at += wanted - asUtc(at);
  return at;
}

/**
 * A past moment as people write it, in kitchen time: "19:30" (the last time the
 * clock showed it), "2026-12-24" or "2026-12-24 19:30". A date alone means its
 * start, or its end when endOfDay is set.
 */
export function pastMoment(text: string, { endOfDay = false, now = Date.now() } = {}): number {
  const t = text.trim();
  if (/^\d{1,2}:\d{2}$/.test(t)) return nextClockTime(t, now - 24 * 60 * MINUTE);
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?$/.exec(t);
  const at = m ? kitchenMoment(`${m[1]}T${m[2] ?? (endOfDay ? "23:59" : "00:00")}`) : NaN;
  if (Number.isNaN(at)) throw new Error(`"${text}" is not a time. Use "19:30", "2026-12-24" or "2026-12-24 19:30".`);
  return m && !m[2] && endOfDay ? at + MINUTE - 1 : at;
}
