// Metric / imperial converter for the board. Rewrites quantities inside free
// text ("~40 g butter", "pull at 115 °F", "28 cm pan") into the chosen system
// and leaves everything else alone. Spoons (tsp/tbsp) are the same in both.

const NUM = String.raw`(\d+(?:[.,]\d+)?|\d*\s?[¼½¾⅓⅔⅛])`;
const RANGE = String.raw`${NUM}(?:\s*(?:-|–|to)\s*${NUM})?`;

const UNITS = {
  // metric
  g: { kind: "mass", base: 1, sys: "metric" },
  gram: { kind: "mass", base: 1, sys: "metric" },
  grams: { kind: "mass", base: 1, sys: "metric" },
  kg: { kind: "mass", base: 1000, sys: "metric" },
  ml: { kind: "vol", base: 1, sys: "metric" },
  cl: { kind: "vol", base: 10, sys: "metric" },
  dl: { kind: "vol", base: 100, sys: "metric" },
  l: { kind: "vol", base: 1000, sys: "metric" },
  litre: { kind: "vol", base: 1000, sys: "metric" },
  liter: { kind: "vol", base: 1000, sys: "metric" },
  mm: { kind: "len", base: 0.1, sys: "metric" },
  cm: { kind: "len", base: 1, sys: "metric" },
  // imperial
  oz: { kind: "mass", base: 28.3495, sys: "imperial" },
  lb: { kind: "mass", base: 453.592, sys: "imperial" },
  lbs: { kind: "mass", base: 453.592, sys: "imperial" },
  "fl oz": { kind: "vol", base: 29.5735, sys: "imperial" },
  cup: { kind: "vol", base: 236.588, sys: "imperial" },
  cups: { kind: "vol", base: 236.588, sys: "imperial" },
  inch: { kind: "len", base: 2.54, sys: "imperial" },
  inches: { kind: "len", base: 2.54, sys: "imperial" },
};

// Longest first so "fl oz" wins over "oz" and "kg" over "g".
const UNIT_RE = Object.keys(UNITS)
  .sort((a, b) => b.length - a.length)
  .map((u) => u.replace(" ", "\\s?"))
  .join("|");

const QTY = new RegExp(String.raw`${RANGE}\s?(${UNIT_RE})(?![\p{L}\d])`, "giu");
const TEMP = new RegExp(String.raw`${RANGE}\s?°\s?([CF])(?![\p{L}])`, "gu");

const FRACTIONS = { "¼": 0.25, "½": 0.5, "¾": 0.75, "⅓": 1 / 3, "⅔": 2 / 3, "⅛": 0.125 };

function parseNum(s) {
  if (s == null) return null;
  const t = s.trim().replace(",", ".");
  const m = /^(\d*)\s?([¼½¾⅓⅔⅛])$/.exec(t);
  if (m) return (m[1] ? Number(m[1]) : 0) + FRACTIONS[m[2]];
  return Number(t);
}

function nice(n, step) {
  const r = Math.round(n / step) * step;
  return Number(r.toFixed(2)).toString();
}

/** 0.5 → "½", 1.25 → "1¼", 0.3 → "⅓". Nearest kitchen fraction. */
function frac(n) {
  const opts = [[0, ""], [0.25, "¼"], [1 / 3, "⅓"], [0.5, "½"], [2 / 3, "⅔"], [0.75, "¾"], [1, ""]];
  let whole = Math.floor(n);
  let best = opts[0];
  for (const o of opts) if (Math.abs(n - whole - o[0]) < Math.abs(n - whole - best[0])) best = o;
  if (best[0] === 1) whole += 1;
  if (!whole && !best[1]) return n > 0 ? "⅛" : "0";
  return `${whole || ""}${best[1]}`;
}

// Pick the target unit from the larger end of a range, then format both ends with it.
function toImperial(kind, grams) {
  if (kind === "mass") {
    const oz = grams / 28.3495;
    if (oz >= 16) return { unit: "lb", f: (g) => nice(g / 453.592, 0.1) };
    return { unit: "oz", f: (g) => (g / 28.3495 < 3 ? frac(g / 28.3495) : nice(g / 28.3495, 0.5)) };
  }
  if (kind === "vol") {
    if (grams < 15) return { unit: "tsp", f: (ml) => frac(ml / 4.929) };
    if (grams < 59) return { unit: "tbsp", f: (ml) => frac(ml / 14.787) };
    return { unit: "cup", plural: "cups", f: (ml) => frac(ml / 236.588) };
  }
  return { unit: "in", f: (cm) => frac(cm / 2.54) };
}

function toMetric(kind, base) {
  if (kind === "mass") {
    if (base >= 1000) return { unit: "kg", f: (g) => nice(g / 1000, 0.1) };
    return { unit: "g", f: (g) => nice(g, g >= 50 ? 5 : 1) };
  }
  if (kind === "vol") {
    if (base >= 1000) return { unit: "l", f: (ml) => nice(ml / 1000, 0.1) };
    return { unit: "ml", f: (ml) => nice(ml, ml >= 50 ? 10 : 5) };
  }
  if (base < 1) return { unit: "mm", f: (cm) => nice(cm * 10, 1) };
  return { unit: "cm", f: (cm) => nice(cm, cm >= 10 ? 1 : 0.5) };
}

function tempTo(target, value, from) {
  if (target === "imperial" && from === "C") {
    const f = (value * 9) / 5 + 32;
    return nice(f, value >= 100 ? 5 : 1);
  }
  if (target === "metric" && from === "F") {
    const c = ((value - 32) * 5) / 9;
    return nice(c, value >= 200 ? 5 : 1);
  }
  return null;
}

/** Rewrite quantities in `text` into "metric" or "imperial". */
export function convertText(text, system) {
  if (!text || (system !== "metric" && system !== "imperial")) return text;
  let out = text.replace(TEMP, (all, a, b, unit) => {
    const from = unit.toUpperCase();
    const want = system === "imperial" ? "F" : "C";
    if (from === want) return all;
    const x = tempTo(system, parseNum(a), from);
    const y = b != null ? tempTo(system, parseNum(b), from) : null;
    return `${x}${y != null ? `-${y}` : ""} °${want}`;
  });
  out = out.replace(QTY, (all, a, b, rawUnit) => {
    const key = rawUnit.toLowerCase().replace(/\s+/g, " ");
    const u = UNITS[key];
    if (!u || u.sys === system) return all;
    const lo = parseNum(a) * u.base;
    const hi = b != null ? parseNum(b) * u.base : null;
    if (!Number.isFinite(lo)) return all;
    const pick = (system === "imperial" ? toImperial : toMetric)(u.kind, hi ?? lo);
    const x = pick.f(lo);
    const y = hi != null ? pick.f(hi) : null;
    if (x === "0" || (y != null && x === y)) {
      if (x === "0") return all;
    }
    const value = y != null && y !== x ? `${x}-${y}` : x;
    const many = parseNum(String(y ?? x).replace(/[¼½¾⅓⅔⅛]/, "")) > 1 || /\d[¼½¾⅓⅔]/.test(y ?? x);
    return `${value} ${many && pick.plural ? pick.plural : pick.unit}`;
  });
  return out;
}
