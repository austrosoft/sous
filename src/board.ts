import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type Section = "prep" | "cook";

export interface Step {
  id: string;
  section: Section;
  text: string;
  /** Short cue shown under the step, e.g. "until deep golden, ~7 min". */
  detail?: string;
  done: boolean;
  doneAt?: number;
}

export interface Timer {
  id: string;
  label: string;
  durationSec: number;
  /** Epoch ms when the timer ends. */
  endsAt: number;
  /** Set once someone dismisses the alarm. */
  dismissed?: boolean;
}

export interface BoardState {
  title: string | null;
  recipePath: string | null;
  steps: Step[];
  timers: Timer[];
  /** A short line from the sous chef, shown in its speech bubble. */
  note?: { text: string; at: number } | null;
  /** A recipe someone picked in the board's recipe browser, waiting for Claude to set it up. */
  picked?: { path: string; title: string; at: number } | null;
  /** Bumped on every change so clients can ignore stale updates. */
  version: number;
}

export interface StepInput {
  text: string;
  detail?: string;
}

const SECTION_ORDER: Section[] = ["prep", "cook"];

function emptyState(): BoardState {
  return { title: null, recipePath: null, steps: [], timers: [], version: 0 };
}

/**
 * The single shared kitchen board. Every device and the MCP tools read and
 * write this; each change emits "change" so connected screens update.
 */
export class Board extends EventEmitter {
  private state: BoardState;
  private nextId = 1;

  constructor(private readonly persistPath?: string) {
    super();
    this.state = emptyState();
    if (persistPath) {
      try {
        this.state = JSON.parse(readFileSync(persistPath, "utf8")) as BoardState;
      } catch {
        // No saved board yet.
      }
    }
    const ids = [...this.state.steps, ...this.state.timers]
      .map((x) => Number(x.id.slice(1)))
      .filter(Number.isFinite);
    this.nextId = ids.length ? Math.max(...ids) + 1 : 1;
  }

  get snapshot(): BoardState {
    return structuredClone(this.state);
  }

  /** Steps in display order: all prep, then all cook. */
  orderedSteps(): Step[] {
    return SECTION_ORDER.flatMap((s) => this.state.steps.filter((x) => x.section === s));
  }

  currentStep(): Step | undefined {
    return this.orderedSteps().find((s) => !s.done);
  }

  private id(prefix: "s" | "t"): string {
    return `${prefix}${this.nextId++}`;
  }

  private commit(): void {
    this.state.version++;
    // Drop timers that ended and were dismissed more than a minute ago.
    const now = Date.now();
    this.state.timers = this.state.timers.filter((t) => !(t.dismissed && t.endsAt < now - 60_000));
    if (this.persistPath) {
      try {
        mkdirSync(dirname(this.persistPath), { recursive: true });
        writeFileSync(this.persistPath, JSON.stringify(this.state));
      } catch (err) {
        console.error("Could not save board:", err);
      }
    }
    this.emit("change", this.snapshot);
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

  load(input: { title: string; recipePath?: string | null; prep: StepInput[]; cook: StepInput[] }): void {
    this.state.title = input.title;
    this.state.recipePath = input.recipePath ?? null;
    this.state.note = null;
    this.state.picked = null;
    this.state.steps = [
      ...input.prep.map((s) => this.makeStep("prep", s)),
      ...input.cook.map((s) => this.makeStep("cook", s)),
    ];
    this.commit();
  }

  /** Put a short line in the sous chef's speech bubble on every screen. */
  say(text: string): void {
    const t = text.trim().slice(0, 140);
    if (!t) throw new Error("Nothing to say.");
    this.state.note = { text: t, at: Date.now() };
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
    this.state = { ...emptyState(), version: this.state.version };
    this.state.timers = timers;
    this.commit();
  }

  private makeStep(section: Section, s: StepInput): Step {
    return { id: this.id("s"), section, text: s.text.trim(), detail: s.detail?.trim() || undefined, done: false };
  }

  setDone(ref: string, done: boolean): Step {
    const step = this.findStep(ref);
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

  addSteps(section: Section, steps: StepInput[], afterRef?: string): Step[] {
    const created = steps.map((s) => this.makeStep(section, s));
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

  editStep(ref: string, patch: { text?: string; detail?: string | null }): Step {
    const step = this.findStep(ref);
    if (patch.text !== undefined) step.text = patch.text.trim();
    if (patch.detail !== undefined) step.detail = patch.detail?.trim() || undefined;
    this.commit();
    return { ...step };
  }

  removeStep(ref: string): Step {
    const step = this.findStep(ref);
    this.state.steps = this.state.steps.filter((s) => s !== step);
    this.commit();
    return step;
  }

  addTimer(label: string, durationSec: number): Timer {
    const timer: Timer = {
      id: this.id("t"),
      label: label.trim() || "Timer",
      durationSec: Math.round(durationSec),
      endsAt: Date.now() + Math.round(durationSec) * 1000,
    };
    this.state.timers.push(timer);
    this.commit();
    return { ...timer };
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
    const base = Math.max(timer.endsAt, Date.now());
    timer.endsAt = base + deltaSec * 1000;
    timer.durationSec += deltaSec;
    timer.dismissed = false;
    this.commit();
    return { ...timer };
  }

  dismissTimer(ref: string): Timer {
    const timer = this.findTimer(ref);
    timer.dismissed = true;
    this.commit();
    return { ...timer };
  }

  cancelTimer(ref: string): Timer {
    const timer = this.findTimer(ref);
    this.state.timers = this.state.timers.filter((t) => t !== timer);
    this.commit();
    return timer;
  }

  /** Plain-text summary for Claude. */
  describe(now = Date.now()): string {
    const lines: string[] = [];
    lines.push(this.state.title ? `Recipe: ${this.state.title}` : "No recipe on the board.");
    if (this.state.recipePath) lines.push(`File: ${this.state.recipePath}`);
    const current = this.currentStep();
    for (const section of SECTION_ORDER) {
      const steps = this.state.steps.filter((s) => s.section === section);
      if (!steps.length) continue;
      const done = steps.filter((s) => s.done).length;
      lines.push("", `${section === "prep" ? "Mise en place" : "Cook"} (${done}/${steps.length} done):`);
      for (const s of steps) {
        const mark = s.done ? "[x]" : s === current ? "[>]" : "[ ]";
        lines.push(`${mark} ${s.id}: ${s.text}${s.detail ? ` — ${s.detail}` : ""}`);
      }
    }
    if (this.state.steps.length && !current) lines.push("", "All steps done.");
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
        const status = left > 0 ? `${formatDuration(left)} left` : t.dismissed ? "finished" : "RINGING";
        lines.push(`- ${t.id}: ${t.label}, ${status}`);
      }
    }
    return lines.join("\n");
  }
}

export function formatDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  if (!m) return `${r}s`;
  return r ? `${m}m ${r}s` : `${m}m`;
}
