import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { clockTime, ringsAt } from "./clock.js";
import { COOK_GAP_MS, type CookEvent, describeLog } from "./cooklog.js";
import { formatDuration } from "./duration.js";
import { backFrom, byPlan, behindBy, dishText, planStatus } from "./plan.js";
import { Store } from "./store.js";
import { describeProbe, PROBE_KEEP_MS, type Probe, type Reading, tempCard, type TempCard, tempText, type TempUnit, toF } from "./temps.js";

export type Section = "prep" | "cook";

export interface Step {
  id: string;
  section: Section;
  text: string;
  /** Short cue shown under the step, e.g. "until deep golden, ~7 min". */
  detail?: string;
  done: boolean;
  doneAt?: number;
  /** Id of the dish it belongs to, when the board holds several. */
  dish?: string;
  /** Planned start, epoch ms. */
  startAt?: number;
  durationSec?: number;
}

/** One of several things being cooked for the same dinner. */
export interface Dish {
  id: string;
  title: string;
  recipePath?: string;
  serveAt?: number;
}

/** Something to have ready before cooking: an ingredient or a tool. */
export interface Item {
  id: string;
  /** e.g. "Ribeye" or "Cast-iron pan". */
  text: string;
  /** Quantity or note, e.g. "1 × 7 cm, ~1 kg" or "30 cm". */
  amount?: string;
  /** Optional heading to group by, e.g. "Salad". */
  group?: string;
  /** Ticked off as gathered. */
  have: boolean;
  /** Id of the dish it is for, when the board holds several. */
  dish?: string;
}

export interface ItemInput {
  text: string;
  amount?: string;
  group?: string;
}

export type ItemKind = "ingredients" | "tools";

export interface Timer {
  id: string;
  label: string;
  durationSec: number;
  /** How long it was first set for, to run the same again. */
  setSec?: number;
  /** Epoch ms when the timer ends. */
  endsAt: number;
  /** Set once someone dismisses the alarm. */
  dismissed?: boolean;
  /** The alert raised when this timer ended. */
  alertId?: string;
  /** What to time next, in order. The first starts when this timer is acknowledged. */
  then?: FollowUp[];
}

export interface FollowUp {
  label: string;
  durationSec: number;
}

/** An acknowledged alert, with the follow-up timer that started because of it. */
export type Acknowledged = Alert & { started?: Timer };

export type AckBy = "board" | "claude" | "timer changed" | "newer alert" | "temperature cleared";

/**
 * What a camera watch has to say: "done" (finish condition met), "warn",
 * "ended" (time ran out first) or "lost" (it can't see any more).
 */
export type WatchAlertKind = "done" | "warn" | "ended" | "lost";

/** Raised when a timer ends, a temperature reaches its target or a watch needs the cook. Rings and pushes until someone acknowledges it. */
export interface Alert {
  id: string;
  /** Missing on alerts saved before watches existed: those are timers. */
  kind?: "timer" | "temp" | WatchAlertKind;
  timerId?: string;
  watchId?: string;
  probeId?: string;
  /** The label of the timer or temperature, or the camera's name. */
  label: string;
  /** For watches: what it saw. For temperatures: the reading. */
  detail?: string;
  /** When the timer ended or the watch noticed. */
  endedAt: number;
  /** When the server noticed; later than endedAt if it was down. */
  firedAt: number;
  /** Phone pushes tried so far (0 to 2). */
  pushes: number;
  /** When the latest push was tried. */
  pushedAt?: number;
  /** Whether any push got through. */
  pushOk?: boolean;
  ackAt?: number;
  ackBy?: AckBy;
}

/** Something worth knowing about a camera, or Gemini, that doesn't need the alarm. Stays until it is solved or dismissed. */
export interface Notice {
  id: string;
  kind: "gone" | "battery" | "gemini";
  /** The camera's name in lower case, or "gemini". */
  camera: string;
  text: string;
  at: number;
}

export interface BoardState {
  title: string | null;
  recipePath: string | null;
  /** Empty for a plain recipe put up with show_recipe. */
  dishes?: Dish[];
  steps: Step[];
  /** What to gather before starting. Older saved boards may not have these. */
  ingredients?: Item[];
  tools?: Item[];
  timers: Timer[];
  /** Watch and temperature alerts still ringing, for the screens. Timers carry their own state. */
  alerts?: Alert[];
  /** Quiet camera warnings, for the screens. */
  notices?: Notice[];
  /** Temperatures being followed, for the screens. */
  temps?: TempCard[];
  /** A short line from the sous chef, shown in its speech bubble. */
  note?: { text: string; at: number } | null;
  /** A recipe someone picked in the board's recipe browser, waiting for Claude to set it up. */
  picked?: { path: string; title: string; at: number } | null;
  /** When on, look sends Claude a description instead of the photo. A setting, so clearing the board keeps it. */
  lowToken?: boolean;
  /** Bumped on every change so clients can ignore stale updates. */
  version: number;
}

export interface StepInput {
  text: string;
  detail?: string;
  startAt?: number;
  durationSec?: number;
}

const ALERT_KEEP_MS = 7 * 24 * 3600_000;
const NOTICE_KEEP_MS = 4 * 3600_000;
const ALERT_SHOW_MS = 12 * 3600_000;
/** A screen's clock can run slightly ahead, so accept "Got it" this much early. */
const EARLY_ACK_MS = 3000;

const SECTION_ORDER: Section[] = ["prep", "cook"];

function emptyState(): BoardState {
  return { title: null, recipePath: null, dishes: [], steps: [], ingredients: [], tools: [], timers: [], version: 0 };
}

/**
 * The single shared kitchen board. Every device and the MCP tools read and
 * write this; each change emits "change" so connected screens update, and
 * "alert" when something starts ringing.
 */
export class Board extends EventEmitter {
  private state: BoardState;
  private alerts: Alert[] = [];
  private probes: Probe[] = [];
  private notices: Notice[] = [];
  private nextId = 1;
  private nextAlertId = 1;

  constructor(
    private readonly persistPath?: string,
    private readonly store: Store = new Store(),
  ) {
    super();
    this.state = emptyState();
    if (persistPath) {
      try {
        this.state = JSON.parse(readFileSync(persistPath, "utf8")) as BoardState;
      } catch {
        // No saved board yet.
      }
    }
    this.state.ingredients ??= [];
    this.state.tools ??= [];
    this.state.dishes ??= [];
    const saved = this.store.load();
    this.alerts = saved.alerts;
    this.probes = saved.probes;
    this.notices = saved.notices;
    // Boards saved before the database existed kept their timers in the JSON file.
    const old = (this.state.timers ?? []).filter((t) => !saved.timers.some((s) => s.id === t.id));
    this.state.timers = [...saved.timers, ...old];
    if (old.length) this.save();
    this.nextAlertId = Math.max(0, ...this.alerts.map((a) => Number(a.id.slice(1)) || 0)) + 1;
    const ids = [...this.state.steps, ...this.state.ingredients, ...this.state.tools, ...this.state.timers, ...this.probes, ...this.state.dishes]
      .map((x) => Number(x.id.slice(1)))
      .filter(Number.isFinite);
    this.nextId = ids.length ? Math.max(...ids) + 1 : 1;
  }

  get snapshot(): BoardState {
    return structuredClone({
      ...this.state,
      alerts: this.alerts.filter((a) => !a.timerId && !a.ackAt),
      temps: this.probes.map(tempCard),
      notices: this.notices,
    });
  }

  private get dishes(): Dish[] {
    return this.state.dishes ?? [];
  }

  /** Steps in display order: all prep, then all cook. With several dishes, by planned start. */
  orderedSteps(): Step[] {
    const steps = SECTION_ORDER.flatMap((s) => this.state.steps.filter((x) => x.section === s));
    return this.dishes.length > 1 ? byPlan(steps) : steps;
  }

  currentStep(): Step | undefined {
    return this.orderedSteps().find((s) => !s.done);
  }

  private id(prefix: "s" | "t" | "i" | "p" | "d"): string {
    return `${prefix}${this.nextId++}`;
  }

  private commit(): void {
    this.state.version++;
    // Drop timers that ended and were dismissed more than a minute ago.
    const now = Date.now();
    this.state.timers = this.state.timers.filter((t) => !(t.dismissed && t.endsAt < now - 60_000));
    this.alerts = this.alerts.filter((a) => !a.ackAt || a.firedAt > now - ALERT_KEEP_MS);
    this.probes = this.probes.filter((p) => p.readings.at(-1)!.at > now - PROBE_KEEP_MS);
    this.notices = this.notices.filter((n) => n.at > now - NOTICE_KEEP_MS);
    this.save();
    this.emit("change", this.snapshot);
  }

  private save(): void {
    try {
      this.store.save(this.state.timers, this.alerts, this.probes, this.notices);
    } catch (err) {
      console.error("Could not save timers:", err);
    }
    if (this.persistPath) {
      try {
        mkdirSync(dirname(this.persistPath), { recursive: true });
        // Timers live in the database.
        writeFileSync(this.persistPath, JSON.stringify({ ...this.state, timers: [] }));
      } catch (err) {
        console.error("Could not save board:", err);
      }
    }
  }

  /** Add to the cook log. It must never get in the way of cooking. */
  log(event: CookEvent, at = Date.now()): void {
    try {
      this.store.addEvent(event, at);
    } catch (err) {
      console.error("Could not write the cook log:", err);
    }
  }

  /** A readable timeline: the current cook unless given a start. */
  cookLog(since?: number, until = Date.now()): string {
    return describeLog(this.store.events(since ?? this.store.lastRunStart(COOK_GAP_MS, until), until));
  }

  private findStep(ref: string): Step {
    const step =
      ref === "current"
        ? this.currentStep()
        : this.state.steps.find((s) => s.id === ref) ??
          // Allow 1-based position in display order, e.g. "3".
          (/^\d+$/.test(ref) ? this.orderedSteps()[Number(ref) - 1] : undefined);
    if (!step) throw new Error(`No step "${ref}". Use get_board to see step ids.`);
    return step;
  }

  load(input: {
    title: string;
    recipePath?: string | null;
    prep: StepInput[];
    cook: StepInput[];
    ingredients?: ItemInput[];
    tools?: ItemInput[];
  }): void {
    this.state.title = input.title;
    this.state.recipePath = input.recipePath ?? null;
    this.state.note = null;
    this.state.picked = null;
    this.state.dishes = [];
    this.state.steps = [
      ...input.prep.map((s) => this.makeStep("prep", s)),
      ...input.cook.map((s) => this.makeStep("cook", s)),
    ];
    this.state.ingredients = (input.ingredients ?? []).map((i) => this.makeItem(i));
    this.state.tools = (input.tools ?? []).map((i) => this.makeItem(i));
    this.log({ kind: "recipe", title: input.title, path: input.recipePath ?? undefined });
    this.commit();
  }

  // ---- Several dishes ------------------------------------------------------

  /** Add a dish next to whatever is on the board already. */
  addDish(input: {
    title: string;
    serveAt?: number;
    recipePath?: string;
    prep: StepInput[];
    cook: StepInput[];
    ingredients?: ItemInput[];
    tools?: ItemInput[];
  }): Dish {
    const title = input.title.trim();
    if (!title) throw new Error("The dish needs a title.");
    if (this.dishes.some((d) => d.title.toLowerCase() === title.toLowerCase())) {
      throw new Error(`"${title}" is already on the board. Use remove_dish first to replace it.`);
    }
    // A recipe put up with show_recipe becomes the first dish.
    if (!this.dishes.length && this.state.steps.length) {
      const first: Dish = {
        id: this.id("d"),
        title: this.state.title ?? "Other steps",
        recipePath: this.state.recipePath ?? undefined,
      };
      for (const x of [...this.state.steps, ...(this.state.ingredients ?? []), ...(this.state.tools ?? [])]) x.dish = first.id;
      this.state.dishes = [first];
    }
    const dish: Dish = { id: this.id("d"), title, recipePath: input.recipePath, serveAt: input.serveAt };
    const own = <T extends Step | Item>(x: T): T => ({ ...x, dish: dish.id });
    const planned = backFrom(input.serveAt, [...input.prep, ...input.cook]);
    this.state.dishes = [...this.dishes, dish];
    this.state.steps.push(...planned.map((s, i) => own(this.makeStep(i < input.prep.length ? "prep" : "cook", s))));
    (this.state.ingredients ??= []).push(...(input.ingredients ?? []).map((i) => own(this.makeItem(i))));
    (this.state.tools ??= []).push(...(input.tools ?? []).map((i) => own(this.makeItem(i))));
    if (this.state.picked?.path === input.recipePath) this.state.picked = null;
    this.nameBoard();
    this.log({ kind: "dish", title, serveAt: input.serveAt, added: true });
    this.commit();
    return { ...dish };
  }

  /** Take one dish off, with its steps, ingredients and tools. Timers stay. */
  removeDish(ref: string): Dish {
    const dish = this.findDish(ref);
    const others = <T extends { dish?: string }>(list: T[] = []) => list.filter((x) => x.dish !== dish.id);
    this.state.dishes = this.dishes.filter((d) => d !== dish);
    this.state.steps = others(this.state.steps);
    this.state.ingredients = others(this.state.ingredients);
    this.state.tools = others(this.state.tools);
    this.nameBoard();
    this.log({ kind: "dish", title: dish.title, added: false });
    this.commit();
    return dish;
  }

  private nameBoard(): void {
    this.state.title = this.dishes.map((d) => d.title).join(" + ") || null;
    this.state.recipePath = this.dishes.length === 1 ? (this.dishes[0].recipePath ?? null) : null;
  }

  private findDish(ref: string): Dish {
    const lower = ref.trim().toLowerCase();
    const dish =
      this.dishes.find((d) => d.id === lower || d.title.toLowerCase() === lower) ??
      this.dishes.find((d) => lower && d.title.toLowerCase().includes(lower));
    if (!dish) {
      const known = this.dishes.map((d) => d.title).join(", ");
      throw new Error(`No dish "${ref}".${known ? ` On the board: ${known}.` : " The board has no separate dishes."}`);
    }
    return dish;
  }

  /** Whether any step has a planned start. */
  hasPlan(): boolean {
    return this.state.steps.some((s) => s.startAt !== undefined);
  }

  /** How late the cook is running, in ms. */
  behind(now = Date.now()): number {
    return behindBy(this.state.steps, now);
  }

  /** Move everything still to do, and the serving times, by some minutes. Never touches timers. */
  shiftPlan(minutes: number, dishRef?: string, now = Date.now()): { steps: number; dish?: Dish } {
    const dish = dishRef === undefined ? undefined : this.findDish(dishRef);
    const ms = Math.round(minutes * 60_000);
    const steps = this.state.steps.filter((s) => !s.done && s.startAt !== undefined && (!dish || s.dish === dish.id));
    const serving = this.dishes.filter(
      (d) => d.serveAt !== undefined && (!dish || d === dish) && (d.serveAt > now || steps.some((s) => s.dish === d.id)),
    );
    if (!steps.length && !serving.length) throw new Error("Nothing left to do has a planned time.");
    for (const s of steps) s.startAt! += ms;
    for (const d of serving) d.serveAt! += ms;
    this.log({ kind: "shift", minutes, dish: dish?.title });
    this.commit();
    return { steps: steps.length, dish: dish && { ...dish } };
  }

  /** Replace the ingredient and/or tool lists without touching step progress. */
  setItems(input: { ingredients?: ItemInput[]; tools?: ItemInput[] }): void {
    if (input.ingredients) this.state.ingredients = input.ingredients.map((i) => this.makeItem(i));
    if (input.tools) this.state.tools = input.tools.map((i) => this.makeItem(i));
    this.commit();
  }

  /** Tick an ingredient or tool as gathered (or not). */
  setHave(kind: ItemKind, id: string, have: boolean): Item {
    const item = (this.state[kind] ?? []).find((i) => i.id === id);
    if (!item) throw new Error(`No ${kind === "tools" ? "tool" : "ingredient"} "${id}".`);
    item.have = have;
    this.commit();
    return { ...item };
  }

  /** Tick ingredients and tools by name, as spoken: exact name first, then a partial match. */
  setHaveByName(names: string[], have: boolean): { ticked: string[]; missing: string[] } {
    const items = [...(this.state.ingredients ?? []), ...(this.state.tools ?? [])];
    const hits = new Set<Item>();
    const missing: string[] = [];
    for (const name of names) {
      const n = name.trim().toLowerCase();
      const exact = items.filter((i) => n === "all" || i.text.toLowerCase() === n);
      const found = exact.length ? exact : items.filter((i) => n && i.text.toLowerCase().includes(n));
      if (!found.length && n !== "all") missing.push(name);
      for (const i of found) hits.add(i);
    }
    for (const i of hits) i.have = have;
    if (hits.size) this.commit();
    return { ticked: [...hits].map((i) => i.text), missing };
  }

  private makeItem(i: ItemInput): Item {
    return {
      id: this.id("i"),
      text: i.text.trim(),
      amount: i.amount?.trim() || undefined,
      group: i.group?.trim() || undefined,
      have: false,
    };
  }

  /** Put a short line in the sous chef's speech bubble on every screen. */
  say(text: string): void {
    const t = text.trim().slice(0, 140);
    if (!t) throw new Error("Nothing to say.");
    this.state.note = { text: t, at: Date.now() };
    this.commit();
  }

  get lowToken(): boolean {
    return this.state.lowToken ?? false;
  }

  setLowToken(on: boolean): void {
    this.state.lowToken = on;
    this.commit();
  }

  /** Mark a recipe as chosen on the board, for Claude to turn into steps. */
  pick(path: string, title: string): void {
    const p = path.trim();
    if (!p) throw new Error("No recipe path.");
    this.state.picked = { path: p, title: title.trim().slice(0, 200) || p, at: Date.now() };
    this.commit();
  }

  unpick(): void {
    if (!this.state.picked) return;
    this.state.picked = null;
    this.commit();
  }

  clear(): void {
    const timers = this.state.timers;
    this.state = { ...emptyState(), lowToken: this.state.lowToken, version: this.state.version };
    this.state.timers = timers;
    this.commit();
  }

  private makeStep(section: Section, s: StepInput): Step {
    return { id: this.id("s"), section, text: s.text.trim(), detail: s.detail?.trim() || undefined, done: false, startAt: s.startAt, durationSec: s.durationSec };
  }

  setDone(ref: string, done: boolean): Step {
    const step = this.findStep(ref);
    if (step.done !== done) this.log({ kind: "step", text: step.text, done, dish: this.dishes.find((d) => d.id === step.dish)?.title });
    step.done = done;
    step.doneAt = done ? Date.now() : undefined;
    this.commit();
    return { ...step };
  }

  /** Undo the most recently completed step. */
  undoLast(): Step | undefined {
    const last = this.state.steps.filter((s) => s.done).sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))[0];
    if (!last) return undefined;
    return this.setDone(last.id, false);
  }

  addSteps(section: Section, steps: StepInput[], afterRef?: string, dishRef?: string): Step[] {
    const before = afterRef ? this.findStep(afterRef) : undefined;
    const dish = dishRef ? this.findDish(dishRef).id : (before?.dish ?? (this.dishes.length === 1 ? this.dishes[0].id : undefined));
    // Timed steps sort by time, so one that follows a timed step starts when that one ends.
    let at = before?.startAt === undefined ? undefined : before.startAt + (before.durationSec ?? 0) * 1000;
    const created = steps.map((s) => {
      const step = { ...this.makeStep(section, s), dish };
      step.startAt ??= at;
      if (step.startAt !== undefined) at = step.startAt + (step.durationSec ?? 0) * 1000;
      return step;
    });
    let index = this.state.steps.length;
    if (afterRef) {
      const after = this.findStep(afterRef);
      index = this.state.steps.indexOf(after) + 1;
      // Inserting "after" a step from another section would be invisible in
      // display order, so keep the requested section but honour position.
    } else {
      const lastInSection = this.state.steps.map((s) => s.section).lastIndexOf(section);
      if (lastInSection >= 0) index = lastInSection + 1;
    }
    this.state.steps.splice(index, 0, ...created);
    this.commit();
    return created.map((s) => ({ ...s }));
  }

  editStep(ref: string, patch: { text?: string; detail?: string | null; startAt?: number; durationSec?: number }): Step {
    const step = this.findStep(ref);
    if (patch.text !== undefined) step.text = patch.text.trim();
    if (patch.detail !== undefined) step.detail = patch.detail?.trim() || undefined;
    if (patch.startAt !== undefined) step.startAt = patch.startAt;
    if (patch.durationSec !== undefined) step.durationSec = patch.durationSec;
    this.commit();
    return { ...step };
  }

  removeStep(ref: string): Step {
    const step = this.findStep(ref);
    this.state.steps = this.state.steps.filter((s) => s !== step);
    this.commit();
    return step;
  }

  /** Give endsAt as well when it has to ring at an exact clock time. */
  addTimer(
    label: string,
    durationSec: number,
    endsAt = Date.now() + Math.round(durationSec) * 1000,
    then: FollowUp[] = [],
  ): Timer {
    const timer = this.pushTimer(label, durationSec, endsAt, then);
    this.commit();
    return structuredClone(timer);
  }

  private pushTimer(label: string, durationSec: number, endsAt: number, then: FollowUp[]): Timer {
    const timer: Timer = {
      id: this.id("t"),
      label: label.trim() || "Timer",
      durationSec: Math.round(durationSec),
      endsAt,
      then: then.length ? then : undefined,
    };
    this.state.timers.push(timer);
    this.log({ kind: "timerSet", label: timer.label, sec: timer.durationSec });
    return timer;
  }

  /**
   * Start a timer's follow-up, if it has one. The rest of the chain moves to
   * the new timer, so a second tap finds nothing left to start.
   */
  private startFollowUp(timer: Timer): Timer | undefined {
    const [next, ...rest] = timer.then ?? [];
    if (!next) return undefined;
    timer.then = undefined;
    return this.pushTimer(next.label, next.durationSec, Date.now() + Math.round(next.durationSec) * 1000, rest);
  }

  /** The thing was done early: end this timer without ringing and start its follow-up now. */
  nextTimer(ref: string | undefined, by: AckBy): { ended: Timer; started: Timer } {
    const timer = ref === undefined ? this.onlyChain() : this.findTimer(ref);
    const started = this.startFollowUp(timer);
    if (!started) throw new Error(`Nothing follows "${timer.label}". Use cancel_timer to stop it.`);
    this.log({ kind: "timerEarly", label: timer.label, leftSec: (timer.endsAt - Date.now()) / 1000 });
    this.settleAlert(timer, by);
    this.state.timers = this.state.timers.filter((t) => t !== timer);
    this.commit();
    return structuredClone({ ended: timer, started });
  }

  /** The one timer with a follow-up waiting: the ringing one, else the only one. */
  private onlyChain(): Timer {
    const chains = this.state.timers.filter((t) => t.then?.length);
    const ringing = chains.filter((t) => t.endsAt <= Date.now());
    const options = ringing.length ? ringing : chains;
    if (options.length === 1) return options[0];
    if (!options.length) throw new Error("No timer has a follow-up waiting.");
    throw new Error(`Which one? ${options.map((t) => `${t.id} "${t.label}"`).join(", ")}`);
  }

  hasTimer(ref: string): boolean {
    try {
      return Boolean(this.findTimer(ref));
    } catch {
      return false;
    }
  }

  private findTimer(ref: string): Timer {
    const lower = ref.toLowerCase();
    const timer =
      this.state.timers.find((t) => t.id === ref) ??
      this.state.timers.find((t) => t.label.toLowerCase() === lower) ??
      this.state.timers.find((t) => t.label.toLowerCase().includes(lower));
    if (!timer) throw new Error(`No timer "${ref}". Use get_board to see timers.`);
    return timer;
  }

  /** Add (or with a negative value, remove) time from a timer. */
  adjustTimer(ref: string, deltaSec: number): Timer {
    const timer = this.findTimer(ref);
    this.settleAlert(timer, "timer changed");
    timer.alertId = undefined;
    timer.setSec ??= timer.durationSec;
    const now = Date.now();
    const ended = timer.endsAt <= now;
    timer.endsAt = (ended ? now : timer.endsAt) + deltaSec * 1000;
    timer.durationSec = ended ? deltaSec : timer.durationSec + deltaSec;
    timer.dismissed = false;
    this.log({ kind: "timerChanged", label: timer.label, bySec: deltaSec, endsAt: timer.endsAt });
    this.commit();
    return { ...timer };
  }

  /** Give a timer more time: the length it was first set for, unless told otherwise. */
  extendTimer(ref: string, sec?: number): Timer {
    const timer = this.findTimer(ref);
    return this.adjustTimer(timer.id, sec || (timer.setSec ?? timer.durationSec));
  }

  /** Stop a timer that is ringing. One that is still running is left alone. */
  dismissTimer(ref: string): Timer {
    const timer = this.findTimer(ref);
    const now = Date.now();
    if (timer.endsAt > now + EARLY_ACK_MS) return { ...timer };
    if (!timer.alertId) this.raise(timer, now);
    this.settleAlert(timer, "board");
    timer.dismissed = true;
    this.startFollowUp(timer);
    this.commit();
    return { ...timer };
  }

  // ---- Alerts ------------------------------------------------------------

  private raise(timer: Timer, now: number): Alert {
    const alert: Alert = {
      id: `a${this.nextAlertId++}`,
      kind: "timer",
      timerId: timer.id,
      label: timer.label,
      endedAt: timer.endsAt,
      firedAt: now,
      pushes: 0,
    };
    timer.alertId = alert.id;
    this.ring(alert);
    return alert;
  }

  private settleAlert(of: Timer | Probe, by: AckBy): void {
    const alert = this.alerts.find((a) => a.id === of.alertId);
    if (alert && !alert.ackAt) this.settle(alert, by);
  }

  private ring(alert: Alert): void {
    this.alerts.push(alert);
    this.log({ kind: "rang", alert: alert.id, title: alertTitle(alert) }, alert.firedAt);
  }

  private settle(alert: Alert, by: AckBy): void {
    alert.ackAt = Date.now();
    alert.ackBy = by;
    this.log({ kind: "acknowledged", alert: alert.id, by, afterSec: (alert.ackAt - alert.firedAt) / 1000 });
  }

  // ---- Camera notices ------------------------------------------------------

  /** Whether anything is under way: open steps, or a timer running or ringing. */
  isCooking(): boolean {
    return Boolean(this.currentStep()) || this.state.timers.some((t) => !t.dismissed);
  }

  /** Whether a watch on this camera has said it can't see any more. */
  watchLostSince(camera: string, since: number): boolean {
    return this.alerts.some((a) => a.kind === "lost" && a.firedAt >= since && a.label.toLowerCase() === camera.toLowerCase());
  }

  addNotice(kind: Notice["kind"], camera: string, text: string): void {
    this.notices = this.notices.filter((n) => n.kind !== kind || n.camera !== camera);
    this.notices.push({ id: `n${Date.now()}-${kind}-${camera}`, kind, camera, text, at: Date.now() });
    this.commit();
  }

  /** Change a notice that is still showing. One that was dismissed stays away. */
  updateNotice(kind: Notice["kind"], camera: string, text: string): void {
    const notice = this.notices.find((n) => n.kind === kind && n.camera === camera);
    if (!notice || notice.text === text) return;
    notice.text = text;
    this.commit();
  }

  clearNotice(kind: Notice["kind"], camera: string): void {
    this.dropNotices((n) => n.kind === kind && n.camera === camera);
  }

  /** By id or camera name, or "all" of them. */
  dismissNotices(ref: string): Notice[] {
    const lower = ref.trim().toLowerCase();
    return this.dropNotices((n) => lower === "all" || n.id === ref || n.camera === lower);
  }

  private dropNotices(match: (n: Notice) => boolean): Notice[] {
    const dropped = this.notices.filter(match);
    if (dropped.length) {
      this.notices = this.notices.filter((n) => !dropped.includes(n));
      this.commit();
    }
    return dropped;
  }

  // ---- Temperatures --------------------------------------------------------

  /**
   * Note a reading. The unit and target are remembered per label; reaching the
   * target rings once, unless the target is then raised.
   */
  logTemp(label: string, value: number, unit?: TempUnit, target?: number, now = Date.now()): { probe: Probe; text: string } {
    const name = label.trim();
    if (!name) throw new Error("What is being measured? Give it a label.");
    let probe = this.probes.find((p) => p.id === name || p.label.toLowerCase() === name.toLowerCase());
    if (probe && probe.readings.at(-1)!.at <= now - PROBE_KEEP_MS) {
      this.probes = this.probes.filter((p) => p !== probe);
      probe = undefined;
    }
    const shown = unit ?? probe?.unit ?? "F";
    const reading: Reading = { at: now, f: toF(value, shown) };
    for (const f of [reading.f, target === undefined ? 100 : toF(target, shown)]) {
      if (!(f >= -60 && f <= 1000)) throw new Error("That doesn't look like a cooking temperature.");
    }
    if (!probe) {
      probe = { id: this.id("p"), label: name, unit: shown, readings: [] };
      this.probes.push(probe);
    }
    probe.unit = shown;
    probe.readings.push(reading);
    if (target !== undefined && toF(target, shown) !== probe.targetF) {
      probe.targetF = toF(target, shown);
      probe.reached = false;
    }
    this.log({ kind: "temp", label: probe.label, f: reading.f, unit: shown }, now);
    let rings = false;
    if (probe.targetF !== undefined && reading.f >= probe.targetF) {
      rings = !probe.reached;
      probe.reached = true;
    }
    if (rings) {
      const alert: Alert = {
        id: `a${this.nextAlertId++}`,
        kind: "temp",
        probeId: probe.id,
        label: probe.label,
        detail: tempText(reading.f, shown),
        endedAt: now,
        firedAt: now,
        pushes: 0,
      };
      probe.alertId = alert.id;
      this.ring(alert);
    }
    this.commit();
    if (rings) this.emit("alert");
    return { probe: structuredClone(probe), text: describeProbe(probe, now) };
  }

  clearTemp(ref: string): Probe {
    const lower = ref.trim().toLowerCase();
    const probe =
      this.probes.find((p) => p.id === lower || p.label.toLowerCase() === lower) ??
      this.probes.find((p) => lower && p.label.toLowerCase().includes(lower));
    if (!probe) throw new Error(`No temperature "${ref}". Use get_board to see them.`);
    this.settleAlert(probe, "temperature cleared");
    this.probes = this.probes.filter((p) => p !== probe);
    this.commit();
    return probe;
  }

  /** Raise an alert for every timer that has ended since the last call. */
  fireDueTimers(now = Date.now()): Alert[] {
    const due = this.state.timers.filter((t) => t.endsAt <= now && !t.dismissed && !t.alertId);
    if (!due.length) return [];
    const raised = due.map((t) => this.raise(t, now));
    this.commit();
    this.emit("alert");
    return raised.map((a) => ({ ...a }));
  }

  /** A newer alert from the same watch replaces the one still ringing. */
  raiseWatchAlert(kind: WatchAlertKind, watchId: string, camera: string, detail: string, now = Date.now()): Alert {
    this.settleWatch(watchId, "newer alert");
    const alert: Alert = {
      id: `a${this.nextAlertId++}`,
      kind,
      watchId,
      label: camera,
      detail,
      endedAt: now,
      firedAt: now,
      pushes: 0,
    };
    this.ring(alert);
    this.commit();
    this.emit("alert");
    return { ...alert };
  }

  /** Silence whatever a watch still has ringing. */
  acknowledgeWatch(watchId: string, by: AckBy): void {
    if (this.settleWatch(watchId, by)) this.commit();
  }

  private settleWatch(watchId: string, by: AckBy): boolean {
    const open = this.alerts.filter((a) => a.watchId === watchId && !a.ackAt);
    for (const a of open) this.settle(a, by);
    return open.length > 0;
  }

  unacknowledged(): Alert[] {
    return this.alerts.filter((a) => !a.ackAt).map((a) => ({ ...a }));
  }

  /**
   * Wait until something rings: at once if it already is, else until an alert
   * is raised, the time is up, or the caller gives up. Says whether it rang.
   */
  async waitForAlert(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.unacknowledged().length && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timeout);
          this.off("alert", finish);
          signal?.removeEventListener("abort", finish);
          resolve();
        };
        const timeout = setTimeout(finish, ms);
        this.on("alert", finish);
        signal?.addEventListener("abort", finish);
      });
    }
    return this.unacknowledged().length > 0;
  }

  recordPush(alertId: string, ok: boolean): void {
    const alert = this.alerts.find((a) => a.id === alertId);
    if (!alert) return;
    alert.pushes++;
    alert.pushedAt = Date.now();
    alert.pushOk = alert.pushOk || ok;
    this.save();
  }

  /** Acknowledge one alert (by alert id, timer, watch or temperature id, or label), or "all" of them. */
  acknowledge(ref: string, by: AckBy): Acknowledged[] {
    const open = this.alerts.filter((a) => !a.ackAt);
    const lower = ref.trim().toLowerCase();
    const one =
      open.find((a) => a.id === lower || a.timerId === lower || a.watchId === lower || a.probeId === lower) ??
      open.find((a) => a.label.toLowerCase() === lower) ??
      open.find((a) => a.label.toLowerCase().includes(lower));
    const hits = lower === "all" ? open : one ? [one] : [];
    if (!hits.length) {
      if (lower === "all" || this.alerts.some((a) => a.id === lower || a.label.toLowerCase().includes(lower))) return [];
      throw new Error(`No alert "${ref}". Use get_board to see alerts.`);
    }
    const done = hits.map((a): Acknowledged => {
      this.settle(a, by);
      const timer = this.state.timers.find((t) => t.alertId === a.id);
      if (!timer) return { ...a };
      timer.dismissed = true;
      return structuredClone({ ...a, started: this.startFollowUp(timer) });
    });
    this.commit();
    return done;
  }

  /** Stops a timer and drops whatever was to follow it. */
  cancelTimer(ref: string): Timer {
    const timer = this.findTimer(ref);
    this.log({ kind: "timerCancelled", label: timer.label, leftSec: (timer.endsAt - Date.now()) / 1000 });
    this.settleAlert(timer, "timer changed");
    this.state.timers = this.state.timers.filter((t) => t !== timer);
    this.commit();
    return timer;
  }

  /** Plain-text summary for Claude. */
  describe(now = Date.now()): string {
    const ordered = this.orderedSteps();
    const lines: string[] = [this.hasPlan() ? planStatus(ordered, now) : `The time is ${clockTime(now)}.`];
    lines.push(this.state.title ? `Recipe: ${this.state.title}` : "No recipe on the board.");
    if (this.state.recipePath) lines.push(`File: ${this.state.recipePath}`);
    if (this.lowToken) lines.push("Low token mode is on: look answers in words instead of sending the photo.");
    const current = this.currentStep();
    if (this.dishes.some((d) => d.serveAt !== undefined) || this.dishes.length > 1) {
      lines.push("", "Dishes:", ...this.dishes.map((d) => `- ${dishText(d, this.state.steps)}`));
    }
    const several = this.dishes.length > 1;
    const describeStep = (s: Step) => {
      const mark = s.done ? "[x]" : s === current ? "[>]" : "[ ]";
      const time = s.startAt === undefined ? "" : `${clockTime(s.startAt)} `;
      const long = s.durationSec ? ` (${formatDuration(s.durationSec)})` : "";
      const dish = several && s.dish ? `[${this.dishes.find((d) => d.id === s.dish)?.title}] ` : "";
      return `${mark} ${s.id}: ${time}${dish}${s.text}${long}${s.detail ? ` — ${s.detail}` : ""}`;
    };
    const groups: [string, Step[]][] = several
      ? [["All dishes, in order", ordered]]
      : SECTION_ORDER.map((section) => [
          section === "prep" ? "Mise en place" : "Cook",
          this.state.steps.filter((s) => s.section === section),
        ]);
    for (const [name, steps] of groups) {
      if (!steps.length) continue;
      lines.push("", `${name} (${steps.filter((s) => s.done).length}/${steps.length} done):`, ...steps.map(describeStep));
    }
    if (this.state.steps.length && !current) lines.push("", "All steps done.");
    for (const kind of ["ingredients", "tools"] as const) {
      const items = this.state[kind] ?? [];
      if (!items.length) continue;
      const got = items.filter((i) => i.have).length;
      lines.push("", `${kind === "tools" ? "Tools" : "Ingredients"} (${got}/${items.length} ready):`);
      for (const i of items) {
        lines.push(`${i.have ? "[x]" : "[ ]"} ${i.group ? `${i.group}: ` : ""}${i.text}${i.amount ? ` — ${i.amount}` : ""}`);
      }
    }
    if (this.state.title && !(this.state.ingredients ?? []).length) {
      lines.push("", "No ingredients listed on the board. Add them with set_ingredients so the user can gather them.");
    }
    if (this.state.picked) {
      const p = this.state.picked;
      lines.push(
        "",
        `Picked to cook next (chosen on the board): ${p.title} — ${p.path}. Read it with get_recipe and put it up with show_recipe (recipe_path "${p.path}") when the user is ready.`,
      );
    }
    if (this.state.timers.length) {
      lines.push("", "Timers:");
      for (const t of this.state.timers) {
        const left = Math.round((t.endsAt - now) / 1000);
        const status = left > 0 ? `${formatDuration(left)} left, ${ringsAt(t.endsAt, now)}` : t.dismissed ? "finished" : "RINGING";
        lines.push(`- ${t.id}: ${t.label}, ${status}${t.then ? `. ${followUpText(t.then)}` : ""}`);
      }
    }
    if (this.notices.length) lines.push("", ...this.notices.map((n) => `${n.text} (since ${clockTime(n.at)}).`));
    if (this.probes.length) {
      lines.push("", "Temperatures:");
      for (const p of this.probes) {
        lines.push(`- ${describeProbe(p, now)} Read ${formatDuration((now - p.readings.at(-1)!.at) / 1000)} ago.`);
      }
    }
    const alerts = this.alerts.filter((a) => !a.ackAt || a.firedAt > now - ALERT_SHOW_MS).slice(-10);
    if (alerts.length) {
      lines.push("", "Alerts (last 12 hours):");
      for (const a of alerts) lines.push(`- ${a.id}: ${describeAlert(a, now)}`);
    }
    return lines.join("\n");
  }
}

/** e.g. `Then: "Smelts out" 3m, once acknowledged.` */
export function followUpText(then: FollowUp[]): string {
  return `Then: ${then.map((f) => `"${f.label}" ${formatDuration(f.durationSec)}`).join(", ")}, once acknowledged.`;
}

/** Short headline: "Pasta" for a timer, "Stove: done" for a watch, "Monkfish: target reached" for a temperature. */
export function alertTitle(a: Alert): string {
  if (a.kind === "temp") return `${a.label}: target reached`;
  if (!a.watchId) return a.label;
  const what = { done: "done", warn: "needs you", ended: "watch finished", lost: "can't see" }[a.kind as WatchAlertKind];
  return `${a.label}: ${what}`;
}

/** What Claude has to pass on when something is ringing. Empty when nothing is. */
export function ringingText(alerts: Alert[], now = Date.now()): string {
  if (!alerts.length) return "";
  const each = alerts.map((a) => {
    const ago = `rang ${formatDuration((now - a.firedAt) / 1000)} ago`;
    if (a.kind === "temp") return `${a.id} "${alertTitle(a)}" (${a.detail}), ${ago}.`;
    if (!a.watchId) return `${a.id} "${a.label}" (timer), ${ago}.`;
    return `${a.id} "${alertTitle(a)}" (camera watch ${a.watchId}), ${ago}. It saw: ${a.detail?.replace(/\.$/, "")}.`;
  });
  return `RINGING NOW, tell the user: ${each.join(" ")}`;
}

function describeAlert(a: Alert, now: number): string {
  const about = a.watchId ? ` (watch ${a.watchId}: ${a.detail})` : a.detail ? ` (${a.detail})` : "";
  const what = alertTitle(a) + about;
  const parts = [`${what}, rang ${formatDuration((now - a.firedAt) / 1000)} ago`];
  const late = a.firedAt - a.endedAt;
  if (late > 10_000) parts.push(`${formatDuration(late / 1000)} late because the server was restarting`);
  if (!a.ackAt) parts.push("NOT ACKNOWLEDGED, still ringing");
  else if (a.ackBy === "timer changed") parts.push("stopped when the timer was changed or cancelled");
  else if (a.ackBy === "temperature cleared") parts.push("stopped when the temperature was cleared");
  else if (a.ackBy === "newer alert") parts.push("replaced by a newer alert");
  else {
    const after = formatDuration((a.ackAt - a.firedAt) / 1000);
    parts.push(`acknowledged ${a.ackBy === "claude" ? "through Claude" : "on the board"} after ${after}`);
  }
  if (a.pushes) parts.push(a.pushOk ? `phone push sent${a.pushes > 1 ? " twice" : ""}` : "PHONE PUSH FAILED");
  return parts.join(", ");
}
