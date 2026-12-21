import { test } from "node:test";
import assert from "node:assert/strict";
import { Board } from "../src/board.ts";
import { normalisePath, readmeRows, score, titleOf } from "../src/recipes.ts";

function sample() {
  const b = new Board();
  b.load({
    title: "Pasta",
    prep: [{ text: "Dice shallots" }, { text: "Grate pecorino", detail: "40 g" }],
    cook: [{ text: "Boil water" }, { text: "Render guanciale", detail: "hob 6, ~7 min" }],
  });
  return b;
}

test("current step is the first undone step, prep before cook", () => {
  const b = sample();
  assert.equal(b.currentStep()?.text, "Dice shallots");
  b.setDone("current", true);
  b.setDone("current", true);
  assert.equal(b.currentStep()?.text, "Boil water");
});

test("steps can be referenced by id, position or 'current'", () => {
  const b = sample();
  const [, second] = b.orderedSteps();
  assert.equal(b.setDone(second.id, true).text, "Grate pecorino");
  assert.equal(b.setDone("3", true).text, "Boil water");
  assert.throws(() => b.setDone("nope", true), /No step/);
});

test("undo reopens the most recently ticked step", () => {
  const b = sample();
  b.setDone("3", true);
  b.setDone("1", true);
  assert.equal(b.undoLast()?.text, "Dice shallots");
  assert.equal(b.undoLast()?.text, "Boil water");
  assert.equal(b.undoLast(), undefined);
});

test("added steps land at the end of their section or after a step", () => {
  const b = sample();
  b.addSteps("prep", [{ text: "Halve tomatoes" }]);
  assert.deepEqual(
    b.orderedSteps().map((s) => s.text),
    ["Dice shallots", "Grate pecorino", "Halve tomatoes", "Boil water", "Render guanciale"],
  );
  b.addSteps("cook", [{ text: "Add wine" }], b.orderedSteps()[4].id);
  assert.equal(b.orderedSteps()[5].text, "Add wine");
});

test("timers: add, adjust, dismiss, cancel by label", () => {
  const b = sample();
  const t = b.addTimer("Pasta", 600);
  assert.ok(t.endsAt > Date.now() + 599_000);
  const adj = b.adjustTimer("pasta", 60);
  assert.equal(adj.durationSec, 660);
  b.dismissTimer(t.id);
  b.cancelTimer("Pas");
  assert.equal(b.snapshot.timers.length, 0);
});

test("every change emits a snapshot with a new version", () => {
  const b = sample();
  const seen: number[] = [];
  b.on("change", (s) => seen.push(s.version));
  b.setDone("current", true);
  b.addTimer("x", 5);
  assert.equal(seen.length, 2);
  assert.ok(seen[1] > seen[0]);
});

test("describe marks current and done steps", () => {
  const b = sample();
  b.setDone("current", true);
  const text = b.describe();
  assert.match(text, /\[x\] s\d+: Dice shallots/);
  assert.match(text, /\[>\] s\d+: Grate pecorino — 40 g/);
});

test("recipe search needs every word and ranks titles first", () => {
  assert.equal(score("hungarian duck", "Experiment with Hungarian duck", "x.md", ""), 10);
  assert.ok(score("duck", "Turkey schnitzel", "t.md", "duck-fat wedges") > 0);
  assert.equal(score("duck soup", "Duck breast", "d.md", "orange"), 0);
  assert.ok(score("rosol", "Rosół (Polish chicken soup)", "r.md", "") > 0, "ignores diacritics");
});

test("paths are normalised and cannot escape the repo", () => {
  assert.equal(normalisePath("/wip/a.md"), "wip/a.md");
  assert.throws(() => normalisePath("../secrets.md"));
  assert.throws(() => normalisePath("wip//a.md"));
  assert.equal(titleOf("no heading", "wip/my-new_dish.md"), "my new dish");
});

test("say shows a note until a new recipe is loaded", () => {
  const b = sample();
  b.say("  Keep the heat high  ");
  assert.equal(b.snapshot.note?.text, "Keep the heat high");
  assert.throws(() => b.say("   "), /Nothing/);
  b.load({ title: "Soup", prep: [], cook: [{ text: "Heat stock" }] });
  assert.equal(b.snapshot.note, null);
});

test("picking a recipe shows in describe and clears when a recipe loads", () => {
  const b = new Board();
  b.pick("taco-bowl.md", "Taco bowl");
  assert.equal(b.snapshot.picked?.path, "taco-bowl.md");
  assert.match(b.describe(), /Picked to cook next.*Taco bowl — taco-bowl\.md/);
  b.load({ title: "Taco bowl", recipePath: "taco-bowl.md", prep: [{ text: "Chop" }], cook: [] });
  assert.equal(b.snapshot.picked, null);
  assert.doesNotMatch(b.describe(), /Picked/);
});

test("README table rows give last made and verdict by file", () => {
  const rows = readmeRows(
    [
      "| Dish | Last made | Verdict |",
      "|---|---|---|",
      "| [Taco bowl](taco-bowl.md) | 5 Dec 2026 | Very good, nothing to change |",
      "| [Duck](duck.md) | 16 Nov 2026 | – |",
    ].join("\n"),
  );
  assert.deepEqual(rows.get("taco-bowl.md"), { lastMade: "5 Dec 2026", verdict: "Very good, nothing to change" });
  assert.deepEqual(rows.get("duck.md"), { lastMade: "16 Nov 2026", verdict: undefined });
  assert.equal(rows.size, 2);
});

test("ingredients and tools load with the recipe and can be ticked", () => {
  const b = new Board();
  b.load({
    title: "Steak",
    prep: [{ text: "Oven on" }],
    cook: [],
    ingredients: [{ text: "Ribeye", amount: "1 kg", group: "Steak" }, { text: "Butter", amount: "40 g" }],
    tools: [{ text: "Probe thermometer" }],
  });
  const { ingredients, tools } = b.snapshot;
  assert.equal(ingredients?.length, 2);
  assert.equal(ingredients?.[0].group, "Steak");
  assert.equal(tools?.[0].text, "Probe thermometer");
  b.setHave("ingredients", ingredients![1].id, true);
  assert.equal(b.snapshot.ingredients?.[1].have, true);
  assert.match(b.describe(), /Ingredients \(1\/2 ready\)/);
  assert.throws(() => b.setHave("tools", "nope", true), /No tool/);
});

test("setItems replaces lists without touching step progress", () => {
  const b = sample();
  b.setDone("1", true);
  assert.match(b.describe(), /No ingredients listed/);
  b.setItems({ ingredients: [{ text: "Pecorino", amount: "40 g" }] });
  assert.equal(b.snapshot.ingredients?.length, 1);
  assert.equal(b.snapshot.tools?.length, 0);
  assert.equal(b.currentStep()?.text, "Grate pecorino");
});
