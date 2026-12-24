import { clockTime } from "./clock.js";

export type TempUnit = "F" | "C";

export interface Reading {
  at: number;
  /** Always °F here; shown in the probe's own unit. */
  f: number;
}

/** Something being measured, e.g. the monkfish: its readings so far, oldest first. */
export interface Probe {
  id: string;
  label: string;
  /** What the thermometer shows. */
  unit: TempUnit;
  targetF?: number;
  readings: Reading[];
  /** Set once the target was reached, so it rings only once. */
  reached?: boolean;
  alertId?: string;
}

/** What the boards need to draw a card. Temperatures are in the probe's unit. */
export interface TempCard {
  id: string;
  label: string;
  unit: TempUnit;
  value: number;
  target?: number;
  at: number;
  /** How far along from the first reading to the target, 0 to 1. */
  progress?: number;
  eta?: Eta;
  near: boolean;
  reached: boolean;
}

/** When it should reach the target. */
export interface Eta {
  from: number;
  to: number;
}

const MINUTE = 60_000;
const WINDOW_MS = 6 * MINUTE;
const MIN_READINGS = 3;
const MIN_SPAN_MS = MINUTE;
/** Slower than this counts as flat. */
const FLAT_F_PER_MIN = 0.1;
const NEAR_F = 5;
/** Food speeds up towards the end, so it may be ready this much sooner. */
const EARLY = 0.25;
/** A probe without a reading for this long belongs to an earlier cook. */
export const PROBE_KEEP_MS = 4 * 60 * MINUTE;

export const toF = (value: number, unit: TempUnit) => (unit === "C" ? (value * 9) / 5 + 32 : value);
const fromF = (f: number, unit: TempUnit) => (unit === "C" ? ((f - 32) * 5) / 9 : f);
const round = (n: number, step = 0.1) => Number((Math.round(n / step) * step).toFixed(1));

/** °F per minute, from a straight line through the latest readings. Undefined when there is too little to go on. */
export function risePerMinute(readings: Reading[]): number | undefined {
  const last = readings.at(-1);
  if (!last || readings.length < MIN_READINGS) return undefined;
  const recent = readings.filter((r) => r.at >= last.at - WINDOW_MS);
  const used = recent.length >= MIN_READINGS ? recent : readings.slice(-MIN_READINGS);
  if (last.at - used[0].at < MIN_SPAN_MS) return undefined;
  const x = used.map((r) => (r.at - last.at) / MINUTE);
  const mean = (a: number[]) => a.reduce((s, n) => s + n, 0) / a.length;
  const mx = mean(x);
  const my = mean(used.map((r) => r.f));
  const over = used.reduce((s, r, i) => s + (x[i] - mx) * (r.f - my), 0);
  return over / x.reduce((s, n) => s + (n - mx) ** 2, 0);
}

export function estimate(p: Probe): Eta | undefined {
  const last = p.readings.at(-1);
  const rise = risePerMinute(p.readings);
  if (!last || p.targetF === undefined || last.f >= p.targetF || rise === undefined || rise < FLAT_F_PER_MIN) return undefined;
  const ms = ((p.targetF - last.f) / rise) * MINUTE;
  // Further out than this, a straight line says nothing useful.
  if (ms > 12 * 60 * MINUTE) return undefined;
  return { from: last.at + ms * (1 - EARLY), to: last.at + ms };
}

const isNear = (p: Probe) => {
  const last = p.readings.at(-1);
  return !!last && p.targetF !== undefined && last.f < p.targetF && p.targetF - last.f <= NEAR_F;
};

const atTarget = (p: Probe) => p.targetF !== undefined && p.readings.at(-1)!.f >= p.targetF;

/** e.g. "122°F (50°C)" */
export function tempText(f: number, unit: TempUnit): string {
  const other = unit === "F" ? "C" : "F";
  return `${round(fromF(f, unit))}°${unit} (${Math.round(fromF(f, other))}°${other})`;
}

const etaText = ({ from, to }: Eta) =>
  clockTime(from) === clockTime(to) ? clockTime(to) : `${clockTime(from)} to ${clockTime(to)}`;

/** e.g. "Monkfish 122°F (50°C), +4.5°F/min. Target 135°F around 20:30 to 20:32." */
export function describeProbe(p: Probe, now = Date.now()): string {
  const last = p.readings.at(-1)!;
  const rise = risePerMinute(p.readings);
  const rate =
    rise === undefined ? "" : `, ${rise < 0 ? "-" : "+"}${round(Math.abs(p.unit === "C" ? (rise * 5) / 9 : rise))}°${p.unit}/min`;
  const parts = [`${p.label} ${tempText(last.f, p.unit)}${rate}.`];
  if (p.targetF === undefined) parts.push("No target set: pass target to get an estimate.");
  else {
    const target = `${round(fromF(p.targetF, p.unit))}°${p.unit}`;
    const eta = estimate(p);
    if (atTarget(p)) parts.push(`TARGET REACHED (${target}).`);
    else if (eta) parts.push(eta.to <= now ? `Target ${target} should be reached by now, measure again.` : `Target ${target} around ${etaText(eta)}.`);
    else parts.push(`Target ${target}. ${rise === undefined ? "Not enough readings for an estimate yet." : "Not rising, so no estimate."}`);
    if (isNear(p)) parts.push("Almost there, stay close.");
  }
  return parts.join(" ");
}

export function tempCard(p: Probe): TempCard {
  const last = p.readings.at(-1)!;
  const first = p.readings[0];
  const span = p.targetF === undefined ? 0 : p.targetF - first.f;
  return {
    id: p.id,
    label: p.label,
    unit: p.unit,
    value: round(fromF(last.f, p.unit)),
    target: p.targetF === undefined ? undefined : round(fromF(p.targetF, p.unit)),
    at: last.at,
    progress: span > 0 ? Math.min(1, Math.max(0, (last.f - first.f) / span)) : undefined,
    eta: estimate(p),
    near: isNear(p),
    reached: atTarget(p),
  };
}
