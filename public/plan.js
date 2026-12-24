// Several dishes on one dinner timeline: the order of the steps, how late the
// cook is running, and the Plan view. Mirrors src/plan.ts.

const MIN = 60_000;
/** Less than this counts as on time. */
const ON_TIME = 3 * MIN;
/** Offer to shift the plan beyond this. */
export const OFFER_SHIFT = 5 * MIN;

/** Told apart on the dark board; the name is always written too. */
const COLOURS = ["#ffb547", "#5cc8ff", "#ff8fb0", "#8fe06a", "#c0a2ff", "#ffe066", "#4fe0c8", "#ff9a6b"];

export const several = (board) => (board?.dishes?.length ?? 0) > 1;
export const hasPlan = (board) => !!board?.steps.some((s) => s.startAt !== undefined);

export function byPlan(steps) {
  const timed = steps.filter((s) => s.startAt !== undefined).sort((a, b) => a.startAt - b.startAt);
  return [...timed, ...steps.filter((s) => s.startAt === undefined)];
}

const delay = (s, now) => (s.done || s.startAt === undefined ? 0 : Math.max(0, now - s.startAt));
export const behindBy = (steps, now) => Math.max(0, ...steps.map((s) => delay(s, now)));
export const behindText = (ms) => (ms < ON_TIME ? "On time" : `${Math.round(ms / MIN)} min behind`);

function make(tag, className, text = "") {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

/** The dish's name as a coloured tag, when there is more than one dish. */
export function dishTag(board, step) {
  const i = several(board) ? board.dishes.findIndex((d) => d.id === step.dish) : -1;
  if (i < 0) return null;
  const tag = make("span", "dish-tag", board.dishes[i].title);
  tag.style.setProperty("--dish", COLOURS[i % COLOURS.length]);
  return tag;
}

/** A gap between ticks that leaves room for the labels. */
function tickGap(span, width) {
  const most = Math.max(3, Math.floor(width / 90));
  return [5, 10, 15, 30, 60, 120, 240].map((m) => m * MIN).find((gap) => span / gap <= most) ?? 480 * MIN;
}

/** One time axis, one row per dish, a line for now, late steps in red. */
export function planView(board, { now, clock, text, width }) {
  const steps = board.steps.filter((s) => s.startAt !== undefined);
  const dishes = board.dishes?.length ? [...board.dishes] : [{ title: board.title ?? "Steps" }];
  const known = new Set(dishes.map((d) => d.id));
  if (steps.some((s) => !known.has(s.dish))) dishes.push({ title: "Other", other: true });

  const own = (d) => (d.other ? steps.filter((s) => !known.has(s.dish)) : steps.filter((s) => s.dish === d.id)).sort((a, b) => a.startAt - b.startAt);
  // A step runs for its planned length, but no further than the next one of its dish.
  const endOf = (s, i, list) => {
    const next = list[i + 1]?.startAt ?? Infinity;
    const end = s.startAt + (s.durationSec ? s.durationSec * 1000 : 5 * MIN);
    return next > s.startAt ? Math.min(end, next) : end;
  };
  const ends = dishes.flatMap((d) => own(d).map(endOf));
  const todo = steps.filter((s) => !s.done).map((s) => s.startAt);
  // Leave out what is long done, so the rest of the evening gets the width.
  const from = Math.min(now - 5 * MIN, ...todo, Math.max(now - 20 * MIN, Math.min(...steps.map((s) => s.startAt))));
  const to = Math.max(now + 20 * MIN, ...ends, ...dishes.map((d) => d.serveAt ?? 0)) + 2 * MIN;
  const x = (at) => ((Math.min(to, Math.max(from, at)) - from) / (to - from)) * 100;

  const plan = make("div", "plan");
  const axis = make("div", "plan-axis");
  const gap = tickGap(to - from, width);
  for (let at = Math.ceil(from / gap) * gap; at < to; at += gap) {
    if (x(at) > 97 || x(at) < 2 || Math.abs(x(at) - x(now)) < 6500 / width) continue; // room for its label, and for "now"
    const tick = make("span", "", clock(at));
    tick.style.left = `${x(at)}%`;
    axis.append(tick);
  }
  const nowLabel = make("b", "", clock(now));
  nowLabel.style.left = `${x(now)}%`;
  axis.append(nowLabel);

  const rows = make("div", "plan-rows");
  dishes.forEach((d, i) => {
    const row = make("div", "plan-row");
    row.style.setProperty("--dish", d.other ? "#b3a89c" : COLOURS[i % COLOURS.length]);
    const list = own(d);
    const next = list.find((s) => !s.done) ?? board.steps.find((s) => !s.done && (d.other ? !known.has(s.dish) : s.dish === d.id));
    const head = make("div", "plan-head");
    head.append(make("b", "", d.title));
    const late = next && delay(next, now) >= ON_TIME;
    head.append(make("span", `plan-next${late ? " late" : ""}`, next ? `${next.startAt === undefined ? "" : `${clock(next.startAt)} `}${text(next.text)}` : "✓ done"));
    if (d.serveAt) head.append(make("span", "plan-serve", `serve ${clock(d.serveAt)}`));
    const track = make("div", "plan-track");
    list.forEach((s, n) => {
      const end = endOf(s, n, list);
      if (end <= from) return;
      const state = s.done ? " done" : delay(s, now) >= ON_TIME ? " late" : "";
      const block = make("div", `plan-step${state}`, text(s.text));
      block.title = `${clock(s.startAt)} ${s.text}`;
      block.style.left = `${x(s.startAt)}%`;
      block.style.width = `${Math.max(0.6, x(end) - x(s.startAt))}%`;
      track.append(block);
    });
    const line = make("div", "plan-now");
    line.style.left = `${x(now)}%`;
    track.append(line);
    row.append(head, track);
    rows.append(row);
  });
  plan.append(axis, rows);
  return plan;
}
