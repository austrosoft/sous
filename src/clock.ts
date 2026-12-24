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

/** "rings at 19:45", for a timer that ends then. */
export function ringsAt(endsAt: number, now = Date.now()): string {
  return endsAt > now ? `rings at ${clockTime(endsAt)}` : "rings now";
}
