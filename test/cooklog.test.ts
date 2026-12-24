import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board.ts";
import { clockTime, pastMoment } from "../src/clock.ts";
import { Store } from "../src/store.ts";

const HOUR = 3600_000;

test("a cook reads back as a timeline, and survives clearing the board and a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "sous-"));
  const store = new Store(join(dir, "sous.db"));
  const b = new Board(undefined, store);
  b.load({ title: "Monkfish", recipePath: "monkfish.md", prep: [{ text: "Dry the fish" }], cook: [] });
  b.setDone("current", true);
  const flip = b.addTimer("Flip monkfish", 150, undefined, [{ label: "Out", durationSec: 60 }]);
  b.adjustTimer(flip.id, 30);
  b.adjustTimer(flip.id, -180);
  b.fireDueTimers(Date.now() + 1);
  b.acknowledge("all", "board");
  b.cancelTimer("Out");
  b.logTemp("Monkfish", 122);
  b.log({ kind: "note", text: "hob at 8 took 12 min to char the onion" });
  b.clear();
  store.close();

  const log = new Board(undefined, new Store(join(dir, "sous.db"))).cookLog();
  const lines = log.split("\n").map((l) => l.replace(/^\d\d:\d\d /, ""));
  assert.match(lines[0], /^\w{3},? \d+ \w+ \d{4}:$/);
  assert.deepEqual(lines.slice(1, 4), ["Recipe on the board: Monkfish (monkfish.md)", "Step done: Dry the fish", 'Timer "Flip monkfish" 2m 30s']);
  assert.match(lines[4], /^Timer "Flip monkfish" \+30s, rings at \d\d:\d\d$/);
  assert.match(lines[5], /-3m/);
  assert.match(log, /\d\d:\d\d "Flip monkfish" rang, acknowledged after 0s/);
  assert.match(log, /Timer "Out" 1m\n.*Timer "Out" cancelled, 1m left/);
  assert.match(log, /Monkfish 122°F \(50°C\)\n.*Note: hob at 8 took 12 min/);
});

test("the current cook starts after the last long gap; since reaches further back", () => {
  const b = new Board();
  const now = Date.now();
  b.log({ kind: "note", text: "yesterday" }, now - 20 * HOUR);
  b.log({ kind: "note", text: "start" }, now - 5 * HOUR);
  b.log({ kind: "note", text: "end" }, now - 1.5 * HOUR);
  assert.match(b.cookLog(), /start[^]*end/);
  assert.doesNotMatch(b.cookLog(), /yesterday/);
  assert.match(b.cookLog(now - 24 * HOUR), /yesterday[^]*end/);
  assert.doesNotMatch(b.cookLog(now - 24 * HOUR, now - 10 * HOUR), /start/);
  assert.equal(new Board().cookLog(), "Nothing logged for that time.");
});

test("entries older than 90 days go", () => {
  const b = new Board();
  b.log({ kind: "note", text: "old" }, Date.now() - 91 * 24 * HOUR);
  b.log({ kind: "note", text: "new" });
  assert.doesNotMatch(b.cookLog(0), /old/);
});

test("past times are read in kitchen time", () => {
  const now = Date.parse("2026-12-24T20:30:00+01:00");
  assert.equal(pastMoment("19:30", { now }), Date.parse("2026-12-24T19:30:00+01:00"));
  assert.equal(pastMoment("21:00", { now }), Date.parse("2026-12-23T21:00:00+01:00"));
  assert.equal(pastMoment("2026-07-01 19:30"), Date.parse("2026-07-01T19:30:00+02:00"));
  assert.equal(pastMoment("2026-12-24"), Date.parse("2026-12-24T00:00:00+01:00"));
  assert.equal(clockTime(pastMoment("2026-12-24", { endOfDay: true })), "23:59");
  assert.throws(() => pastMoment("yesterday"), /is not a time/);
  assert.throws(() => pastMoment("2026-13-40"), /is not a time/);
});
