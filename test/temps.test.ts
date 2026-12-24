import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board.ts";
import { Store } from "../src/store.ts";

const MIN = 60_000;
const start = Date.now() - 10 * MIN;
/** Log readings as [minute, value]. */
function log(b: Board, readings: [number, number][], target?: number) {
  let last!: ReturnType<Board["logTemp"]>;
  readings.forEach(([m, v], i) => (last = b.logTemp("Monkfish", v, undefined, i ? undefined : target, start + m * MIN)));
  return last.text;
}

test("the finish is estimated from the third reading, with an earlier start to the range", () => {
  const b = new Board();
  assert.match(log(b, [[0, 100], [2, 110]], 135), /^Monkfish 110°F \(43°C\)\. Target 135°F\. Not enough readings/);
  assert.match(log(b, [[4, 120]]), /^Monkfish 120°F \(49°C\), \+5°F\/min\. Target 135°F around \d\d:\d\d/);
  const eta = b.snapshot.temps![0].eta!;
  assert.equal(Math.round(eta.to - start), 7 * MIN);
  assert.equal(Math.round(eta.from - start), 6.25 * MIN);
});

test("only the last minutes count, but always at least three readings", () => {
  const b = new Board();
  log(b, [[0, 50], [10, 100], [12, 110], [14, 120]], 135);
  assert.equal(Math.round((b.snapshot.temps![0].eta!.to - start) / MIN), 17);
  const sparse = new Board();
  log(sparse, [[0, 90], [5, 100], [10, 110]], 120);
  assert.equal(Math.round((sparse.snapshot.temps![0].eta!.to - start) / MIN), 15);
});

test("no estimate when it is flat, falling or measured too quickly", () => {
  assert.match(log(new Board(), [[0, 120], [2, 120], [4, 120]], 135), /Not rising, so no estimate/);
  assert.match(log(new Board(), [[0, 125], [2, 120], [4, 110]], 135), /-3\.8°F\/min.*Not rising/);
  assert.match(log(new Board(), [[0, 100], [0.3, 104], [0.6, 108]], 135), /Not enough readings/);
});

test("reaching the target rings once, and again only for a higher target", () => {
  const b = new Board();
  let rang = 0;
  b.on("alert", () => rang++);
  assert.match(log(b, [[0, 131]], 135), /Almost there, stay close/);
  assert.match(log(b, [[1, 135]]), /TARGET REACHED/);
  log(b, [[2, 136], [3, 134], [4, 137]]);
  b.logTemp("monkfish", 138, "F", 135, start + 5 * MIN);
  assert.equal(rang, 1);
  assert.equal(b.snapshot.alerts![0].detail, "135°F (57°C)");
  assert.match(b.describe(), /Monkfish: target reached \(135°F \(57°C\)\), rang/);
  b.acknowledge("Monkfish", "board");
  b.logTemp("Monkfish", 139, "F", 145, start + 6 * MIN);
  b.logTemp("Monkfish", 146, "F", undefined, start + 7 * MIN);
  assert.equal(rang, 2);
  b.clearTemp("monk");
  assert.equal(b.unacknowledged().length, 0);
  assert.equal(b.snapshot.temps!.length, 0);
});

test("Celsius works, the unit and target stick, and odd values are refused", () => {
  const b = new Board();
  b.logTemp("Roast", 40, "C", 57);
  assert.match(b.logTemp("roast", 45).text, /^Roast 45°C \(113°F\)\. Target 57°C/);
  assert.equal(b.snapshot.temps!.length, 1);
  assert.throws(() => b.logTemp("Roast", 5000), /cooking temperature/);
  assert.throws(() => b.logTemp("Roast", Number.NaN), /cooking temperature/);
});

test("readings survive a restart, and yesterday's don't count", () => {
  const dir = mkdtempSync(join(tmpdir(), "sous-"));
  const store = new Store(join(dir, "sous.db"));
  log(new Board(undefined, store), [[0, 100], [2, 110]], 135);
  store.close();
  const b = new Board(undefined, new Store(join(dir, "sous.db")));
  assert.match(log(b, [[4, 120]]), /Target 135°F around/);
  assert.match(b.logTemp("Monkfish", 90, undefined, undefined, start + 300 * MIN).text, /^Monkfish 90°F \(32°C\)\. No target set/);
});
