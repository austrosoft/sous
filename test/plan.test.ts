import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board.ts";
import { clockTime, plannedTime } from "../src/clock.ts";
import { backFrom } from "../src/plan.ts";
// @ts-expect-error plain JS for the browser
import * as ui from "../public/plan.js";

const MIN = 60_000;
const now = Date.now();
const at = (min: number) => now + min * MIN;
const texts = (b: Board) => b.orderedSteps().map((s) => s.text);

function dinner(path?: string) {
  const b = new Board(path);
  b.addDish({ title: "Smelts", serveAt: at(20), prep: [{ text: "Flour smelts", startAt: at(-10) }], cook: [{ text: "Fry smelts", startAt: at(5) }] });
  b.addDish({ title: "Barszcz", prep: [], cook: [{ text: "Heat barszcz", startAt: at(-4) }, { text: "Taste" }], ingredients: [{ text: "Uszka" }] });
  b.addDish({ title: "Monkfish", serveAt: at(40), prep: [{ text: "Dry fish", startAt: at(0) }], cook: [{ text: "Sear fish", startAt: at(12) }] });
  return b;
}

test("dishes are added side by side, and steps go by planned start", () => {
  const b = dinner();
  assert.deepEqual(texts(b), ["Flour smelts", "Heat barszcz", "Dry fish", "Fry smelts", "Sear fish", "Taste"]);
  assert.equal(b.snapshot.title, "Smelts + Barszcz + Monkfish");
  assert.deepEqual(ui.byPlan(b.snapshot.steps.filter((s) => s.section === "prep").concat(b.snapshot.steps.filter((s) => s.section === "cook"))).map((s: any) => s.text), texts(b));
  b.setDone("current", true);
  assert.deepEqual(b.snapshot.steps.filter((s) => s.done).map((s) => s.text), ["Flour smelts"]);
  assert.equal(b.currentStep()?.text, "Heat barszcz");
  assert.throws(() => b.addDish({ title: "smelts", prep: [], cook: [] }), /already on the board/);
});

test("removing a dish takes only its own things", () => {
  const b = dinner();
  b.addTimer("Smelts out", 60);
  b.removeDish("barszcz");
  assert.deepEqual(texts(b), ["Flour smelts", "Dry fish", "Fry smelts", "Sear fish"]);
  assert.equal(b.snapshot.ingredients!.length, 0);
  assert.equal(b.snapshot.timers.length, 1);
  assert.throws(() => b.removeDish("pizza"), /On the board: Smelts, Monkfish/);
  b.removeDish("Smelts");
  b.removeDish("Monkfish");
  assert.equal(b.snapshot.title, null);
});

test("shifting moves undone steps and serving times, not done steps or timers", () => {
  const b = dinner();
  const t = b.addTimer("Rice", 600);
  b.setDone("current", true);
  const before = b.snapshot;
  assert.equal(b.shiftPlan(10).steps, 4);
  const after = b.snapshot;
  for (const [i, s] of after.steps.entries()) {
    const was = before.steps[i].startAt;
    assert.equal(s.startAt, was === undefined ? undefined : s.done ? was : was + 10 * MIN);
  }
  assert.deepEqual(after.dishes!.map((d) => d.serveAt), [at(30), undefined, at(50)]);
  assert.equal(after.timers[0].endsAt, t.endsAt);
  assert.equal(b.shiftPlan(-5, "monk").steps, 2);
  assert.equal(b.snapshot.dishes![0].serveAt, at(30));
  assert.equal(b.snapshot.dishes![2].serveAt, at(45));
});

test("get_board begins with where things stand", () => {
  const b = dinner();
  const first = () => b.describe(now).split("\n")[0];
  assert.equal(first(), `${clockTime(now)}. Running 10 min behind. Now: Flour smelts. Next: Heat barszcz ${clockTime(at(-4))}.`);
  b.shiftPlan(10);
  assert.match(first(), /On time\. Now: Flour smelts\./);
  assert.match(b.describe(now), /\[>\] s\d+: \d\d:\d\d \[Smelts\] Flour smelts/);
  b.setDone("current", true);
  assert.match(first(), /On time\. Nothing due yet\. Next: Heat barszcz/);
  for (let i = 0; i < 5; i++) b.setDone("current", true);
  assert.match(first(), /On time\. All steps done\./);
});

test("starts are worked back from the serving time only when every step has its minutes", () => {
  const steps = [{ text: "a", durationSec: 600 }, { text: "b", durationSec: 300 }];
  assert.deepEqual(backFrom(at(30), steps).map((s) => s.startAt), [at(15), at(25)]);
  assert.equal(backFrom(at(30), [...steps, { text: "c" }])[0].startAt, undefined);
  assert.equal(backFrom(undefined, steps)[0].startAt, undefined);
});

test("a recipe already on the board becomes the first dish", () => {
  const b = new Board();
  b.load({ title: "Smelts", recipePath: "smelts.md", prep: [], cook: [{ text: "Fry" }], ingredients: [{ text: "Flour" }] });
  assert.match(b.describe(now), /^The time is/);
  b.addDish({ title: "Fish", prep: [], cook: [{ text: "Sear", startAt: at(5) }] });
  assert.deepEqual(b.snapshot.dishes!.map((d) => d.title), ["Smelts", "Fish"]);
  assert.deepEqual(texts(b), ["Sear", "Fry"]);
  b.addSteps("cook", [{ text: "Baste" }], b.orderedSteps()[0].id);
  assert.deepEqual(texts(b), ["Sear", "Baste", "Fry"]);
  b.removeDish("Fish");
  assert.equal(b.snapshot.recipePath, "smelts.md");
  b.load({ title: "Soup", prep: [], cook: [{ text: "Boil" }] });
  assert.equal(b.snapshot.dishes!.length, 0);
});

test("dishes survive a restart", () => {
  const path = join(mkdtempSync(join(tmpdir(), "sous-")), "board.json");
  dinner(path);
  const b = new Board(path);
  assert.equal(b.snapshot.dishes!.length, 3);
  const { id } = b.addDish({ title: "Sauce", prep: [], cook: [{ text: "Reduce" }] });
  assert.equal(new Set([...b.snapshot.dishes!.map((d) => d.id.slice(1)), ...b.snapshot.steps.map((s) => s.id.slice(1))]).size, 4 + 7, id);
});

test("a planned time can lie a little in the past", () => {
  const evening = Date.parse("2026-12-24T20:05:00+01:00");
  assert.equal(plannedTime("20:00", evening), evening - 5 * MIN);
  assert.equal(plannedTime("20:30", evening), evening + 25 * MIN);
  assert.equal(plannedTime("00:15", evening), evening + 250 * MIN);
});
