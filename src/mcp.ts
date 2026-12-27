import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Board, StepInput } from "./board.js";
import { followUpText, ringingText, type Timer, alertTitle } from "./board.js";
import type { Cameras } from "./cameras.js";
import type { CameraGuard } from "./guard.js";
import { clockTime, nextClockTime, pastMoment, plannedTime, ringsAt } from "./clock.js";
import { formatDuration } from "./duration.js";
import { normalisePath, type RecipeStore } from "./recipes.js";
import { extractItems } from "./extract.js";
import { type Describer, GeminiUnavailable } from "./vision.js";
import { describeWatch, type Watches } from "./watches.js";

const INSTRUCTIONS = `Sous gives you a shared kitchen board and camera "eyes" while the user cooks.

The board is a web page the user glances at with wet hands. It shows the current step large, the next two smaller, and timers pinned on top.
- When a recipe is chosen, call show_recipe with short steps split into "prep" (mise en place) and "cook". Keep each step's text under about 60 characters and put the cue (time, heat, what to look for) in detail. Always include the full ingredient list (with amounts) and the tools needed (pans, trays, thermometer, etc.), so the user can gather everything before starting.
- When several dishes are cooked for the same dinner, use add_dish for each one instead of show_recipe, which replaces the board. Give serve_at and minutes for every step and the starts are worked out back from the serving time, or give start_at yourself so that dishes don't need the cook, a burner or the oven at the same moment. get_board then begins with where things stand: use it for "am I falling behind?" and "what's next?". If it is behind and the user agrees, call shift_plan.
- When the user says they finished something, call complete_step. Call get_board if you are unsure where they are; they may have ticked steps on the screen themselves.
- Set timers with set_timer whenever a step has a duration, and tell the user out loud. Timers run on the server, so they keep going if this conversation drops. For a clock time ("ring at quarter to eight") pass at instead of a duration. Replies say when each timer rings and get_board starts with the current time, so you don't need to look the time up.
- If something is ringing, every tool reply ends with "RINGING NOW, tell the user: ...". Tell the user straight away, before anything else. It stays until the alert is acknowledged.
- wait_for_alert holds the call open until something rings, so you can speak up yourself. Only use it when the user asks you to wait ("tell me when it rings"): you may not be able to talk or listen while it is open.
- When one timed thing follows another ("3 minutes, flip, 3 more"), set both at once with set_timer's then. The follow-up starts when the first is acknowledged, because that is when the food is really flipped, on the board or through acknowledge_alert. If the user did it before the timer rang ("I flipped early"), call next_timer. cancel_timer drops the whole chain.
- When a timer ends, every open board rings and the user's phone gets a push until someone acknowledges it. After a break or reconnect, call get_board: it lists running timers and alerts that fired, and whether they were acknowledged. If one is not, tell the user. When they say they heard it ("got it", "I'm on it") or want it gone ("dismiss it", "close that"), call acknowledge_alert straight away, without asking which one. When it isn't done yet ("extend it", "another 5 minutes"), call adjust_timer, which also extends camera watches. Everything on the board can be cleared by voice: acknowledge_alert for anything ringing or popped up, cancel_timer, stop_watch, clear_board.
- When the user reads out a temperature ("fish is at 122"), call log_temp every time, with the target the first time. From the third reading it estimates when the target is reached: pass that range on instead of working out your own. It rings when a reading reaches the target. clear_temp takes it off the board.
- When the user asks you to look ("check Stove", "how does this look?"), call look and judge from the picture. For fine detail, look again with a region to zoom in at full resolution. If it is too dark, look again with light on. Pictures are taken on demand and not stored.
- Always pass look a question, the thing the user wants to know. In low token mode Gemini looks at the photo and you get its answer in words, to save the user's Claude usage; pass the answer on as what the camera shows. If the words aren't enough or the user wants you to see it yourself, look again with answer_as "photo". When the user says they are running low on usage, or asks for it, call low_token_mode.
- If a camera drops off mid-cook or its phone runs low, the board shows a quiet notice and the phone gets one push. get_board and list_cameras show it. Mention it when the user asks you to look or watch.
- To keep an eye on something over time ("watch the onions", "check every minute for 5 minutes"), call start_watch instead of looking repeatedly. The server takes the photos, leaves a note on the board after every check, and rings when it is done or something looks wrong. It returns at once, so carry on talking. Call watch_status when the user asks how it is going, or after an alert.
- The board has an animated sous chef called Sous, with a speech bubble. Sous reacts automatically when steps are ticked, added or timers ring. Use say to have Sous show a short, friendly line worth showing (a tip, encouragement, what to watch for), not to repeat the step. Lines are shown as Sous speaking, so write them in Sous's voice.
- Recipes live in a git repo. Use list_recipes and get_recipe to load them. The user can also browse recipes on the board and tap "Cook this": get_board then shows a "Picked to cook next" recipe. When they say something like "I picked a recipe, let's cook", call get_board, read the picked recipe and call show_recipe with its path. Save new or changed recipes as drafts with save_recipe (they go to the work-in-progress folder) and only promote_recipe when the user is happy with it.
- Sous keeps a cook log by itself: steps, timers, temperatures and watches with their real times. When the user says something worth keeping for next time ("hob at 8 took 12 minutes to char the onion"), add it with log_note. When saving a recipe after cooking, call get_cook_log first and write the real times into it, not the planned ones.`;

const stepInput = z.object({
  text: z.string().min(1).describe("Short instruction, e.g. 'Dice 2 shallots finely'."),
  detail: z.string().optional().describe("Cue or quantity, e.g. 'hob 6, ~4 min, until soft and glossy'."),
});

const startAt = z.string().optional().describe('Planned kitchen clock time to start, 24-hour, e.g. "20:13".');
const stepMinutes = z.number().positive().max(24 * 60).optional().describe("How long it takes.");
const plannedStepInput = stepInput.extend({ start_at: startAt, minutes: stepMinutes });

function planned({ start_at, minutes, ...s }: z.infer<typeof plannedStepInput>): StepInput {
  return { ...s, startAt: start_at ? plannedTime(start_at) : undefined, durationSec: minutes && Math.round(minutes * 60) };
}

const itemInput = z.object({
  text: z.string().min(1).describe("Ingredient or tool, e.g. 'Ribeye' or 'Cast-iron pan'."),
  amount: z.string().optional().describe("Quantity or note, e.g. '1 × 7 cm, ~1 kg', '40 g', '30 cm'."),
  group: z.string().optional().describe("Optional heading when a recipe has parts, e.g. 'Steak', 'Salad'."),
});

const regionInput = z.object({
  x: z.number().min(0).max(1).describe("Left edge, as a fraction of the frame width (0 = left)."),
  y: z.number().min(0).max(1).describe("Top edge, as a fraction of the frame height (0 = top)."),
  width: z.number().gt(0).max(1).describe("Width, as a fraction of the frame width."),
  height: z.number().gt(0).max(1).describe("Height, as a fraction of the frame height."),
});

function text(t: string) {
  return { content: [{ type: "text" as const, text: t }] };
}

/** `Started "Smelts out", 3m, rings at 19:29.` */
function startedText(t: Timer): string {
  return `Started "${t.label}", ${formatDuration(t.durationSec)}, ${ringsAt(t.endsAt)}.${t.then ? ` ${followUpText(t.then)}` : ""}`;
}

function fail(err: unknown) {
  return { content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }], isError: true };
}

async function attempt(fn: () => Promise<ReturnType<typeof text>> | ReturnType<typeof text>) {
  try {
    return await fn();
  } catch (err) {
    return fail(err);
  }
}

/**
 * If the board shows a recipe from the repo but has no ingredient or tool
 * list (e.g. it went up before those existed), fill them from the file.
 */
export async function fillMissingItems(board: Board, recipes?: RecipeStore): Promise<void> {
  const st = board.snapshot;
  if (!recipes || !st.recipePath) return;
  const needIng = !st.ingredients?.length;
  const needTools = !st.tools?.length;
  if (!needIng && !needTools) return;
  try {
    const found = extractItems((await recipes.get(st.recipePath)).content);
    const patch = {
      ingredients: needIng && found.ingredients.length ? found.ingredients : undefined,
      tools: needTools && found.tools.length ? found.tools : undefined,
    };
    if (patch.ingredients || patch.tools) board.setItems(patch);
  } catch (err) {
    console.error("Could not fill ingredients from recipe:", err);
  }
}

/**
 * The timer or watch "extend it" means when none is named: the one ringing,
 * else the only one. Without watches, only timers count.
 */
function onlyClock(board: Board, watches?: Watches): string {
  const alerts = board.unacknowledged().filter((a) => watches || !a.watchId);
  const ringing = [...new Set(alerts.map((a) => a.watchId ?? a.timerId ?? ""))].filter(Boolean);
  const now = Date.now();
  const running = [
    ...board.snapshot.timers.filter((t) => t.endsAt > now).map((t) => t.id),
    ...(watches?.forBoards() ?? []).filter((w) => w.status === "active").map((w) => w.id),
  ];
  const options = ringing.length ? ringing : running;
  if (options.length === 1) return options[0];
  if (options.length) throw new Error(`Which one? ${options.join(", ")} (see get_board).`);
  throw new Error(`No timer${watches ? " or watch" : ""} is running or ringing.`);
}

/** Claude gives up on a tool call after 240 seconds, so answer well before. */
const MAX_WAIT_SEC = 220;

type ToolRun = (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;

export interface Deps {
  board: Board;
  cameras: Cameras;
  guard?: CameraGuard;
  watches: Watches;
  recipes?: RecipeStore;
  /** Puts a photo into words, for low token mode. */
  describe?: Describer;
  publicUrl?: string;
  /** Closes any panel or recipe left open on the boards. */
  closePanels?: () => void;
  /** Whether timer alerts are also pushed to a phone. */
  pushEnabled?: boolean;
}

export function createMcpServer({ board, cameras, guard, watches, recipes, describe, publicUrl, closePanels, pushEnabled }: Deps): McpServer {
  const server = new McpServer({ name: "sous", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  // Claude can't be told when something rings, so every reply says it.
  // get_board and wait_for_alert already do.
  const registerTool = server.registerTool.bind(server) as (name: string, config: object, run: ToolRun) => RegisteredTool;
  server.registerTool = ((name: string, config: object, run: ToolRun) =>
    registerTool(name, config, async (...args) => {
      const result = await run(...args);
      const ringing = name === "get_board" || name === "wait_for_alert" ? "" : ringingText(board.unacknowledged());
      return ringing ? { ...result, content: [...result.content, ...text(ringing).content] } : result;
    })) as typeof server.registerTool;

  // ---- Board -------------------------------------------------------------

  server.registerTool(
    "get_board",
    {
      title: "Get board",
      description: "Show the current time and what is on the kitchen board. With planned times it begins with how far behind the cook is, what is due now and what is next. Then: recipe or dishes, steps with ids and done state, current step, running timers with time left and when they ring, temperatures, camera watches, and alerts that fired with whether they were acknowledged.",
      annotations: readOnly,
    },
    async () => {
      await fillMissingItems(board, recipes);
      const push = pushEnabled ? "" : "\n\nPhone push is off (NOTIFY_URL is not set): alerts only ring on open boards.";
      const active = watches.current().filter((w) => w.status === "active");
      const watching = active.length ? `\n\nCamera watches:\n${active.map((w) => describeWatch(w)).join("\n\n")}` : "";
      return text(board.describe() + watching + push + (publicUrl ? `\n\nBoard page: ${publicUrl}` : ""));
    },
  );

  server.registerTool(
    "show_recipe",
    {
      title: "Show recipe on board",
      description:
        "Put a recipe on the board: steps, ingredients and tools together, in one call. Split steps into prep (mise en place) and cook, in order. Always fill ingredients (every one, with its amount) and tools (pans, trays, thermometer, etc.): the board has separate Ingredients and Tools tabs for them, so never add them as 'gather' steps. Replaces everything on the board except timers; to cook several dishes at once, use add_dish.",
      inputSchema: {
        title: z.string().min(1),
        recipe_path: z.string().optional().describe("Path in the recipes repo, if the recipe came from there."),
        prep: z.array(stepInput).default([]),
        cook: z.array(stepInput).default([]),
        ingredients: z.array(itemInput).default([]).describe("Everything to gather, with amounts."),
        tools: z.array(itemInput).default([]).describe("Pans, trays, thermometer, knives, etc."),
      },
    },
    async ({ title, recipe_path, prep, cook, ingredients, tools }) =>
      attempt(async () => {
        // A recipe from the repo should land complete: fill in lists Claude left out from the file.
        let filled = "";
        if (recipe_path && recipes && (!ingredients.length || !tools.length)) {
          try {
            const found = extractItems((await recipes.get(recipe_path)).content);
            if (!ingredients.length && found.ingredients.length) {
              ingredients = found.ingredients;
              filled += " Ingredients were taken from the recipe file.";
            }
            if (!tools.length && found.tools.length) {
              tools = found.tools;
              filled += " Tools were taken from the recipe file.";
            }
          } catch {
            // The steps still go up; Claude is told below what is missing.
          }
        }
        board.load({ title, recipePath: recipe_path, prep, cook, ingredients, tools });
        const missing = [!ingredients.length && "ingredients", !tools.length && "tools"].filter(Boolean);
        const nudge = missing.length
          ? ` The board has no ${missing.join(" or ")} yet: call set_ingredients now with them (amounts included).`
          : "";
        return text(`Board now shows "${title}".${filled}${nudge}\n\n${board.describe()}`);
      }),
  );

  server.registerTool(
    "add_dish",
    {
      title: "Add a dish to the dinner",
      description:
        "Add a dish next to what is already on the board, without touching the other dishes. If an old recipe is still up from an earlier meal, call clear_board first. Same content as show_recipe, plus planned times: " +
        "serve_at for the dish, start_at and minutes per step. With serve_at and minutes on every step but no start_at, the starts are worked out back from serving, one step after another. " +
        "With several dishes the board shows the step that is planned next, whatever the dish, and a Plan tab with all of them on one time axis.",
      inputSchema: {
        title: z.string().min(1).max(60).describe('Short, it is shown as a tag on every step, e.g. "Monkfish".'),
        serve_at: z.string().optional().describe('Kitchen clock time to serve it, 24-hour, e.g. "20:30".'),
        recipe_path: z.string().optional().describe("Path in the recipes repo, if the recipe came from there."),
        prep: z.array(plannedStepInput).default([]),
        cook: z.array(plannedStepInput).default([]),
        ingredients: z.array(itemInput).default([]).describe("Everything to gather, with amounts."),
        tools: z.array(itemInput).default([]).describe("Pans, trays, thermometer, knives, etc."),
      },
    },
    async ({ title, serve_at, recipe_path, prep, cook, ingredients, tools }) =>
      attempt(() => {
        if (!prep.length && !cook.length) throw new Error("The dish needs at least one step.");
        const dish = board.addDish({
          title,
          serveAt: serve_at ? plannedTime(serve_at) : undefined,
          recipePath: recipe_path,
          prep: prep.map(planned),
          cook: cook.map(planned),
          ingredients,
          tools,
        });
        const untimed = board.snapshot.steps.filter((s) => s.dish === dish.id && s.startAt === undefined).length;
        const note = untimed ? ` ${untimed} of its steps have no planned time, so they come after the timed ones.` : "";
        return text(`Added "${dish.title}" (${dish.id}).${note}\n\n${board.describe()}`);
      }),
  );

  server.registerTool(
    "remove_dish",
    {
      title: "Remove a dish",
      description: "Take one dish off the board, with its steps, ingredients and tools. The other dishes and all timers stay.",
      inputSchema: { dish: z.string().min(1).describe('Title or id, e.g. "Barszcz" or "d2".') },
    },
    async ({ dish }) => attempt(() => text(`Removed "${board.removeDish(dish).title}".`)),
  );

  server.registerTool(
    "shift_plan",
    {
      title: "Shift the plan",
      description:
        "Move the planned times of all steps that aren't done yet, and the serving times, by some minutes: later, or earlier with a negative number. For one dish, or all of them. Timers that are running are never touched.",
      inputSchema: {
        minutes: z.number().min(-600).max(600),
        dish: z.string().optional().describe("Title or id. Leave out for every dish."),
      },
    },
    async ({ minutes, dish }) =>
      attempt(() => {
        if (!minutes) throw new Error("Give the number of minutes to shift by.");
        const moved = board.shiftPlan(minutes, dish);
        const what = moved.dish ? `"${moved.dish.title}"` : "the plan";
        return text(`Moved ${what} by ${minutes} min (steps moved: ${moved.steps}).\n\n${board.describe()}`);
      }),
  );

  server.registerTool(
    "set_ingredients",
    {
      title: "Set ingredients and tools",
      description:
        "Fill or replace the Ingredients and/or Tools tabs on the board (for every dish at once), without resetting step progress. Use this when the user asks to put ingredients or tools on the board. Omit a list to leave it as it is.",
      inputSchema: {
        ingredients: z.array(itemInput).optional(),
        tools: z.array(itemInput).optional(),
      },
    },
    async ({ ingredients, tools }) =>
      attempt(() => {
        board.setItems({ ingredients, tools });
        return text(board.describe());
      }),
  );

  server.registerTool(
    "complete_step",
    {
      title: "Tick off step",
      description: 'Mark a step done. Use "current" for the step the user is on.',
      inputSchema: { step: z.string().default("current").describe('Step id like "s4", or "current".') },
    },
    async ({ step }) =>
      attempt(() => {
        const s = board.setDone(step, true);
        const next = board.currentStep();
        return text(`Done: ${s.text}.\n${next ? `Now: ${next.text}${next.detail ? ` (${next.detail})` : ""}` : "All steps done."}`);
      }),
  );

  server.registerTool(
    "reopen_step",
    {
      title: "Un-tick step",
      description: 'Mark a step not done again. Use "last" to undo the most recent tick.',
      inputSchema: { step: z.string().default("last") },
    },
    async ({ step }) =>
      attempt(() => {
        const s = step === "last" ? board.undoLast() : board.setDone(step, false);
        return text(s ? `Reopened: ${s.text}` : "Nothing to undo.");
      }),
  );

  server.registerTool(
    "add_steps",
    {
      title: "Add steps",
      description: "Add steps to the board, at the end of a section or right after a given step.",
      inputSchema: {
        section: z.enum(["prep", "cook"]),
        steps: z.array(plannedStepInput).min(1),
        after: z.string().optional().describe('Insert after this step id (or "current").'),
        dish: z.string().optional().describe("Which dish they belong to, by title or id. Default: the dish of the step in after."),
      },
    },
    async ({ section, steps, after, dish }) =>
      attempt(() => {
        const created = board.addSteps(section, steps.map(planned), after, dish);
        return text(`Added ${created.map((s) => `${s.id} "${s.text}"`).join(", ")}.`);
      }),
  );

  server.registerTool(
    "edit_step",
    {
      title: "Edit step",
      description: "Change a step's text, detail or planned time, e.g. when the plan changes mid-cook.",
      inputSchema: {
        step: z.string(),
        text: z.string().optional(),
        detail: z.string().nullable().optional().describe("New detail; null removes it."),
        start_at: startAt,
        minutes: stepMinutes,
      },
    },
    async ({ step, text: t, detail, start_at, minutes }) =>
      attempt(() => {
        const { startAt: at, durationSec } = planned({ text: t ?? "", start_at, minutes });
        const s = board.editStep(step, { text: t, detail, startAt: at, durationSec });
        return text(`Updated ${s.id}: ${s.text}${s.detail ? ` — ${s.detail}` : ""}`);
      }),
  );

  server.registerTool(
    "remove_step",
    {
      title: "Remove step",
      description: "Delete a step from the board.",
      inputSchema: { step: z.string() },
    },
    async ({ step }) =>
      attempt(() => {
        const s = board.removeStep(step);
        return text(`Removed: ${s.text}`);
      }),
  );

  server.registerTool(
    "say",
    {
      title: "Say on board",
      description:
        "Show a short line in Sous's speech bubble (Sous is the board's sous chef), e.g. a tip or encouragement. Under about 100 characters.",
      inputSchema: { text: z.string().min(1).max(140) },
    },
    async ({ text: line }) =>
      attempt(() => {
        board.say(line);
        return text("Shown on the board.");
      }),
  );

  server.registerTool(
    "tick_items",
    {
      title: "Tick ingredients or tools",
      description: "Tick off (or untick) ingredients and tools on the board as the user gathers them.",
      inputSchema: {
        items: z.array(z.string().min(1)).min(1).describe('Names as on the board, e.g. ["sugar", "spatula"], or ["all"].'),
        have: z.boolean().default(true).describe("false to untick."),
      },
    },
    async ({ items, have }) =>
      attempt(() => {
        const { ticked, missing } = board.setHaveByName(items, have);
        const lines = [];
        if (ticked.length) lines.push(`${have ? "Ticked" : "Unticked"}: ${ticked.join(", ")}.`);
        if (missing.length) lines.push(`Not on the board: ${missing.join(", ")}.`);
        return text(lines.join("\n") || "There are no ingredients or tools on the board.");
      }),
  );

  server.registerTool(
    "clear_board",
    { title: "Clear board", description: "Remove the recipe and all steps. Timers and temperatures are kept." },
    async () =>
      attempt(() => {
        board.clear();
        return text("Board cleared.");
      }),
  );

  // ---- Timers ------------------------------------------------------------

  server.registerTool(
    "set_timer",
    {
      title: "Set timer",
      description: "Start a countdown on the board. It runs on the server. When it ends it rings on every open board and pushes to the user's phone until acknowledged. Give minutes and/or seconds, or at for a clock time. The reply says when it rings.",
      inputSchema: {
        label: z.string().describe('What it is for, e.g. "Pasta" or "Flip duck".'),
        minutes: z.number().min(0).default(0),
        seconds: z.number().min(0).default(0),
        at: z
          .string()
          .optional()
          .describe('Ring at this kitchen clock time instead of after a duration, 24-hour, e.g. "19:45". Means the next time the clock shows it.'),
        then: z
          .array(
            z.object({
              label: z.string().min(1),
              minutes: z.number().min(0).default(0),
              seconds: z.number().min(0).default(0),
            }),
          )
          .max(5)
          .optional()
          .describe('Timers to run after this one, in order, e.g. [{label: "Smelts out", minutes: 3}]. Each starts when the one before it is acknowledged.'),
      },
    },
    async ({ label, minutes, seconds, at, then = [] }) =>
      attempt(() => {
        const now = Date.now();
        let total = minutes * 60 + seconds;
        if (at && total) throw new Error("Give either at or a duration (minutes, seconds), not both.");
        const endsAt = at ? nextClockTime(at, now) : undefined;
        if (endsAt) total = (endsAt - now) / 1000;
        else if (total < 1) throw new Error("A timer needs at least one second, or a clock time in at.");
        const chain = then.map((f) => ({ label: f.label.trim(), durationSec: Math.round(f.minutes * 60 + f.seconds) }));
        const empty = chain.find((f) => f.durationSec < 1);
        if (empty) throw new Error(`The follow-up "${empty.label}" needs a duration of at least one second.`);
        const t = board.addTimer(label, total, endsAt, chain);
        const after = t.then ? ` ${followUpText(t.then)}` : "";
        return text(`Timer ${t.id} "${t.label}" set for ${formatDuration(total)}, ${ringsAt(t.endsAt)}.${after}`);
      }),
  );

  server.registerTool(
    "next_timer",
    {
      title: "Go to the follow-up timer now",
      description:
        'For "I flipped early": ends a timer that has a follow-up (set with then) without ringing, and starts the follow-up now. Leave timer out for the ringing one, or the only one with a follow-up.',
      inputSchema: { timer: z.string().optional().describe("Timer id or label.") },
    },
    async ({ timer }) =>
      attempt(() => {
        const { ended, started } = board.nextTimer(timer, "claude");
        return text(`Ended "${ended.label}". ${startedText(started)}`);
      }),
  );

  server.registerTool(
    "adjust_timer",
    {
      title: "Adjust or extend a timer or watch",
      description:
        "Give a timer or camera watch more time (negative takes time off). Stops it ringing and restarts one that already ended, so use it for \"extend it\", \"not done yet\", \"another 5 minutes\". Leave minutes and seconds out for the same length again. Leave timer out for the one that is ringing, or the only one there is.",
      inputSchema: {
        timer: z.string().optional().describe('Timer id or label, or watch id ("w2") or camera name.'),
        minutes: z.number().default(0),
        seconds: z.number().default(0),
      },
    },
    async ({ timer, minutes, seconds }) =>
      attempt(() => {
        const sec = minutes * 60 + seconds;
        const target = timer ?? onlyClock(board, watches);
        const watch = watches.match(target);
        if (watch && (watch.id === target.trim().toLowerCase() || !board.hasTimer(target))) {
          const w = watches.extend(watch.id, "claude", sec);
          return text(`Watching ${w.camera} (${w.id}) for another ${formatDuration((w.endsAt - Date.now()) / 1000)}, every ${w.intervalSec}s, until ${clockTime(w.endsAt)}.`);
        }
        const t = board.extendTimer(target, sec);
        return text(`Timer "${t.label}" now has ${formatDuration((t.endsAt - Date.now()) / 1000)} left, ${ringsAt(t.endsAt)}.`);
      }),
  );

  server.registerTool(
    "cancel_timer",
    {
      title: "Cancel timer",
      description: "Stop and remove a timer, including one that is ringing, and any follow-ups waiting behind it. Leave timer out for the one that is ringing, or the only one there is. Camera watches are stopped with stop_watch.",
      inputSchema: { timer: z.string().optional().describe("Timer id or label.") },
    },
    async ({ timer }) =>
      attempt(() => {
        const t = board.cancelTimer(timer ?? onlyClock(board));
        const dropped = t.then?.length ? ` Also dropped: ${t.then.map((f) => `"${f.label}"`).join(", ")}.` : "";
        return text(`Cancelled "${t.label}".${dropped}`);
      }),
  );

  server.registerTool(
    "wait_for_alert",
    {
      title: "Wait for something to ring",
      description:
        "Holds this call open and returns the moment a timer ends or a camera watch raises an alert, or at once if something is already ringing. " +
        `Experimental: use it only when the user asks you to wait. ${MAX_WAIT_SEC} seconds is the most one call can wait, because Claude drops tool calls at 240; call it again to wait longer. It never acknowledges anything.`,
      inputSchema: { max_seconds: z.number().min(5).max(MAX_WAIT_SEC).default(45) },
      annotations: readOnly,
    },
    async ({ max_seconds }, { signal }) =>
      attempt(async () => {
        if (await board.waitForAlert(max_seconds * 1000, signal)) return text(ringingText(board.unacknowledged()));
        const now = Date.now();
        const next = board.snapshot.timers.filter((t) => t.endsAt > now).sort((a, b) => a.endsAt - b.endsAt)[0];
        const after = next ? `Next: "${next.label}" in ${formatDuration((next.endsAt - now) / 1000)}.` : "No timer is running.";
        return text(`Nothing rang in ${formatDuration(max_seconds)}. ${after}`);
      }),
  );

  server.registerTool(
    "acknowledge_alert",
    {
      title: "Acknowledge alert",
      description:
        "Dismiss what is on the board: stops ringing alerts (timer, temperature or camera watch) on every board, clears finished watches and camera notices, and cancels the repeat phone push. If the timer has a follow-up, this starts it, and the reply says so. If nothing is ringing, closes any panel or recipe left open on the boards. Call it when the user has heard the alert or asks to dismiss, close or clear it.",
      inputSchema: {
        alert: z.string().default("all").describe('Alert id like "a3", the timer\'s label, the watch id, a camera name, or "all".'),
      },
    },
    async ({ alert }) =>
      attempt(() => {
        const notices = board.dismissNotices(alert);
        if (notices.length && (alert !== "all" || !board.unacknowledged().length)) {
          return text(`Dismissed: ${notices.map((n) => n.text).join(", ")}.`);
        }
        const done = board.acknowledge(alert, "claude");
        if (done.length) {
          const names = done.map((a) => alertTitle(a)).join(", ");
          return text([`Dismissed: ${names}.`, ...done.flatMap((a) => (a.started ? [startedText(a.started)] : []))].join(" "));
        }
        closePanels?.();
        return text("Nothing is ringing. Closed any open panel on the boards.");
      }),
  );

  // ---- Temperatures ------------------------------------------------------

  server.registerTool(
    "log_temp",
    {
      title: "Log a temperature",
      description:
        "Note a temperature the user reads out, e.g. from a probe in the fish. The reply gives how fast it is rising and, from the third reading on, when it should reach the target. Shown on the board. Rings once when a reading reaches the target.",
      inputSchema: {
        label: z.string().min(1).max(40).describe('What is being measured, e.g. "Monkfish". Use the same label each time.'),
        value: z.number(),
        unit: z.enum(["F", "C"]).optional().describe("Default F, or whatever this label used last. Also the unit of target."),
        target: z.number().optional().describe("Temperature to reach. Remembered for the label after the first time."),
      },
    },
    async ({ label, value, unit, target }) => attempt(() => text(board.logTemp(label, value, unit, target).text)),
  );

  server.registerTool(
    "clear_temp",
    {
      title: "Clear a temperature",
      description: "Take a temperature off the board, with its readings and target.",
      inputSchema: { label: z.string().min(1) },
    },
    async ({ label }) => attempt(() => text(`Cleared "${board.clearTemp(label).label}".`)),
  );

  // ---- Cook log ----------------------------------------------------------

  server.registerTool(
    "log_note",
    {
      title: "Note in the cook log",
      description: 'Write down something the user said while cooking that matters for next time, e.g. "hob at 8 took 12 min to char the onion".',
      inputSchema: { text: z.string().trim().min(1).max(500) },
    },
    async ({ text: note }) =>
      attempt(() => {
        board.log({ kind: "note", text: note });
        return text(`Noted at ${clockTime(Date.now())}.`);
      }),
  );

  server.registerTool(
    "get_cook_log",
    {
      title: "Read the cook log",
      description:
        "Timeline of what really happened while cooking, in kitchen time: recipes shown, steps ticked, timers, temperatures, camera watches and notes. Without since: the current cook, meaning everything since the last quiet spell of 4 hours or more. Kept for 90 days.",
      inputSchema: {
        since: z.string().optional().describe('Kitchen time: "19:30" (the last time the clock showed it), "2026-12-24" or "2026-12-24 19:30".'),
        until: z.string().optional().describe("Same formats. Default now."),
      },
      annotations: readOnly,
    },
    async ({ since, until }) =>
      attempt(() => {
        const from = since ? pastMoment(since) : undefined;
        const to = until ? pastMoment(until, { endOfDay: true }) : Date.now();
        if (from !== undefined && from > to) throw new Error("since is later than until.");
        return text(board.cookLog(from, to));
      }),
  );

  // ---- Cameras -----------------------------------------------------------

  server.registerTool(
    "list_cameras",
    {
      title: "List cameras",
      description: "List the camera eyes that are connected right now, and any that dropped off in the last hour.",
      annotations: readOnly,
    },
    async () => {
      const list = cameras.list();
      const lost = (guard?.lostLately() ?? []).map(
        (c) => `Lost: ${c.name}, at ${clockTime(c.lostAt)} (${formatDuration((Date.now() - c.lostAt) / 1000)} ago).`,
      );
      const now = list.length
        ? `Connected cameras: ${list.map((c) => c.name).join(", ")}`
        : "No cameras connected. On a spare phone, open the Sous page and tap Eye.";
      return text([now, ...lost].join("\n"));
    },
  );

  server.registerTool(
    "look",
    {
      title: "Look through a camera",
      description:
        "Take one picture with a camera eye and see it. Use when the user asks you to check something. " +
        "The eye shoots a full-resolution photo and sends it at the largest size you can see. " +
        "To see fine detail (doneness, browning, bubbles, a thermometer), look again with region set to the part " +
        "of the frame you care about: the crop comes from the full-resolution photo, so it is much sharper than " +
        "the overview. Pictures are not stored. In low token mode it returns a description instead of the picture.",
      inputSchema: {
        camera: z.string().optional().describe("Camera name, e.g. Stove. Optional when only one is connected."),
        region: regionInput
          .optional()
          .describe("Zoom into this part of the frame. Omit for the whole view."),
        light: z
          .boolean()
          .optional()
          .describe(
            "Light the shot with the phone's torch (or flash) just for this picture. Use when the last picture " +
              "was too dark to judge; leave off otherwise, since it can glare on shiny pans and liquids.",
          ),
        question: z
          .string()
          .max(500)
          .optional()
          .describe("What to find out, with context, e.g. 'Are the onions deep golden all over? They have cooked 20 min in butter.'"),
        answer_as: z
          .enum(["photo", "text"])
          .optional()
          .describe("photo: see it yourself. text: a description by Gemini, far fewer tokens. Leave out to follow low token mode."),
      },
      annotations: readOnly,
    },
    async ({ camera, region, light, question, answer_as }) => {
      try {
        const inWords = answer_as ? answer_as === "text" : board.lowToken && !!describe;
        if (inWords && !describe) throw new Error("Descriptions need GEMINI_API_KEY set on the server. Look with answer_as photo.");
        const frame = await cameras.capture(camera, region, light ?? false);
        const parts = [`From ${frame.camera}`];
        if (frame.lens) parts.push(`(${frame.lens})`);
        parts.push(`at ${clockTime(frame.capturedAt)}: ${frame.width}x${frame.height}`);
        if (frame.source) parts.push(`from a ${frame.source}`);
        if (region) parts.push(`zoomed to x=${region.x} y=${region.y} w=${region.width} h=${region.height}`);
        if (inWords) {
          try {
            return text(`Described by Gemini, you have not seen the photo. ${parts.join(" ")}.\n\n${await describe!(frame, question)}`);
          } catch (err) {
            console.error("[look] description failed:", err instanceof Error ? err.message : err);
            const why = err instanceof GeminiUnavailable ? ` ${err.message}, tell the user.` : "";
            throw new Error(`The photo was taken, but Gemini couldn't describe it.${why} Look again with answer_as photo to see it yourself.`);
          }
        }
        return {
          content: [
            { type: "image" as const, data: frame.data, mimeType: frame.mimeType },
            { type: "text" as const, text: parts.join(" ") + "." },
          ],
        };
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- Watches -----------------------------------------------------------

  server.registerTool(
    "low_token_mode",
    {
      title: "Low token mode",
      description:
        "Turn low token mode on or off. When on, look has Gemini describe the photo and returns only the words, which saves the user's Claude usage. " +
        "It stays as set until changed, here or on the board. You can't see how much usage is left, so go by what the user says.",
      inputSchema: { on: z.boolean() },
    },
    async ({ on }) =>
      attempt(() => {
        if (on && !describe) throw new Error("Low token mode needs GEMINI_API_KEY set on the server.");
        board.setLowToken(on);
        return text(on ? "Low token mode is on: look now answers in words." : "Low token mode is off: look sends you the photo.");
      }),
  );

  server.registerTool(
    "start_watch",
    {
      title: "Watch with a camera",
      description:
        "Have the server watch something through a camera and return at once with a watch_id. At every interval it takes " +
        "a photo, compares it with the first and previous ones, and leaves a note on the board. It rings on every board " +
        "and pushes to the phone when done_when is met (which ends the watch), when warn_when is seen, when it can't see " +
        "any more, or when max_minutes runs out. Take one look first to check the view, and use region to frame the pan.",
      inputSchema: {
        camera: z.string().optional().describe("Camera name, e.g. Stove. Optional when only one is connected."),
        brief: z.string().min(1).max(500).describe("What it is and how it is cooking, e.g. 'Sliced onions in butter, steel pan, medium heat'."),
        done_when: z.string().min(1).max(500).describe("What done looks like, visibly, e.g. 'evenly deep golden brown and collapsed'."),
        warn_when: z.string().min(1).max(500).describe("What trouble looks like, e.g. 'black edges, smoke, or a dry pan'."),
        interval_seconds: z.number().min(20).max(1800).default(60),
        start_after_minutes: z.number().min(0).max(240).default(0).describe("Wait this long before the first check."),
        max_minutes: z.number().min(1).max(240).describe("Stop after this long, counted from the first check."),
        region: regionInput.optional().describe("Only watch this part of the frame."),
        light: z.boolean().optional().describe("Light each shot with the torch or flash. Only if the view is too dark."),
      },
    },
    async (a) =>
      attempt(() => {
        const w = watches.start({
          camera: a.camera,
          brief: a.brief,
          doneWhen: a.done_when,
          warnWhen: a.warn_when,
          intervalSec: a.interval_seconds,
          startAfterSec: a.start_after_minutes * 60,
          maxSec: a.max_minutes * 60,
          region: a.region,
          light: a.light ?? false,
        });
        const first = a.start_after_minutes ? `First check in ${formatDuration(a.start_after_minutes * 60)}` : "First check now";
        return text(
          `watch_id: ${w.id}. Watching ${w.camera}. ${first}, then every ${formatDuration(w.intervalSec)} for up to ${formatDuration(a.max_minutes * 60)}.`,
        );
      }),
  );

  server.registerTool(
    "watch_status",
    {
      title: "Watch status",
      description:
        "Latest verdict, history and latest photo of a camera watch. Without watch_id: every running watch, or the last one if none is running. Judge the photo yourself too.",
      inputSchema: { watch_id: z.string().optional().describe('e.g. "w2"') },
      annotations: readOnly,
    },
    async ({ watch_id }) => {
      try {
        const list = watch_id ? [watches.get(watch_id)] : watches.current();
        if (!list.length) return text("Nothing has been watched yet. Use start_watch.");
        const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [];
        for (const w of list) {
          const photo = watches.latestPhoto(w.id);
          if (photo) content.push({ type: "image", data: photo.data, mimeType: photo.mimeType });
          const taken = photo
            ? `Photo taken ${formatDuration((Date.now() - photo.capturedAt) / 1000)} ago.`
            : "No photo available (none taken yet, or the server restarted).";
          content.push({ type: "text", text: `${describeWatch(w)}\n${taken}` });
        }
        return { content };
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "stop_watch",
    {
      title: "Stop watch",
      description: "Stop a camera watch, silence anything it has ringing and clear it off the board. Without watch_id: every running watch.",
      inputSchema: { watch_id: z.string().optional().describe('e.g. "w2"') },
    },
    async ({ watch_id }) =>
      attempt(() => {
        const ids = watch_id ? [watch_id] : watches.forBoards().map((w) => w.id);
        if (!ids.length) return text("Nothing is being watched.");
        const stopped = ids.map((id) => watches.stop(id, "claude"));
        return text(stopped.map((w) => `Stopped ${w.id} on ${w.camera} (checks done: ${w.notes.length}).`).join("\n"));
      }),
  );

  // ---- Recipes -----------------------------------------------------------

  if (!recipes) return server;

  server.registerTool(
    "list_recipes",
    {
      title: "List recipes",
      description: "List recipe files in the recipes repo, with an optional loose search (title, path and text).",
      inputSchema: { query: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) =>
      attempt(async () => {
        const list = await recipes.list(query);
        if (!list.length) return text(query ? `No recipes match "${query}".` : "The recipes repo has no Markdown files.");
        return text(list.map((r) => `- ${r.title} — ${r.path}${r.wip ? " (draft)" : ""}`).join("\n"));
      }),
  );

  server.registerTool(
    "get_recipe",
    {
      title: "Read recipe",
      description: "Read a recipe file from the recipes repo.",
      inputSchema: { path: z.string().describe("Path from list_recipes.") },
      annotations: { readOnlyHint: true },
    },
    async ({ path }) =>
      attempt(async () => {
        const r = await recipes.get(path);
        return text(`# File: ${r.path}\n\n${r.content}`);
      }),
  );

  server.registerTool(
    "save_recipe",
    {
      title: "Save recipe",
      description: `Commit a recipe as Markdown. By default it goes to the work-in-progress folder ("${recipes.wipDir}/") as a draft. Use folder "main" only to update an existing finished recipe the user asked you to change.`,
      inputSchema: {
        filename: z.string().describe('e.g. "hungarian-duck.md". May include subfolders.'),
        content: z.string().min(1),
        folder: z.enum(["wip", "main"]).default("wip"),
        message: z.string().optional().describe("Commit message."),
      },
    },
    async ({ filename, content, folder, message }) =>
      attempt(async () => {
        const name = normalisePath(filename);
        const draft = `${recipes.wipDir}/`;
        const path = folder === "wip" ? draft + (name.startsWith(draft) ? name.slice(draft.length) : name) : name;
        const r = await recipes.save(path, content, message ?? `Update ${path}`);
        return text(`Saved ${r.path}. Commit: ${r.commitUrl}`);
      }),
  );

  server.registerTool(
    "promote_recipe",
    {
      title: "Promote draft recipe",
      description: "Move a draft out of the work-in-progress folder into the main recipe collection.",
      inputSchema: {
        path: z.string().describe("Draft path, e.g. wip/hungarian-duck.md"),
        target: z.string().optional().describe("New path; defaults to the same filename at the top level."),
      },
    },
    async ({ path, target }) =>
      attempt(async () => {
        const r = await recipes.promote(path, target);
        return text(`Promoted to ${r.path}. Commit: ${r.commitUrl}`);
      }),
  );

  server.registerTool(
    "delete_recipe",
    {
      title: "Delete recipe",
      description:
        "Delete a recipe file (it stays in git history). Use to discard a draft, or only when the user explicitly asks to delete a finished recipe.",
      inputSchema: { path: z.string(), message: z.string().optional() },
      annotations: { destructiveHint: true },
    },
    async ({ path, message }) =>
      attempt(async () => {
        const r = await recipes.get(path);
        await recipes.remove(r.path, message ?? `Remove ${r.path}`);
        return text(`Deleted ${r.path}.`);
      }),
  );

  return server;
}
