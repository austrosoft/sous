import { test } from "node:test";
import assert from "node:assert/strict";
import { Board, ringingText } from "../src/board.ts";
import { clockTime, KITCHEN_TZ, nextClockTime } from "../src/clock.ts";

const minutesTo = (time: string, now: string) => (nextClockTime(time, Date.parse(now)) - Date.parse(now)) / 60_000;

test("a clock time means the next time the kitchen clock shows it", () => {
  assert.equal(KITCHEN_TZ, "Europe/Zurich");
  assert.equal(clockTime(Date.parse("2026-12-24T18:13:00Z")), "19:13");
  assert.equal(minutesTo("19:45", "2026-12-24T19:13:00+01:00"), 32);
  assert.equal(minutesTo("00:10", "2026-12-24T23:50:00+01:00"), 20);
  assert.equal(minutesTo("9:05", "2026-12-24T09:00:30+01:00"), 4.5);
  assert.equal(minutesTo("19:13", "2026-12-24T19:13:00+01:00"), 24 * 60);
  for (const bad of ["24:00", "19:60", "7pm", ""]) assert.throws(() => nextClockTime(bad), /not a clock time/);
});

test("clock times stay right when the clocks change", () => {
  // 29 March 2026: 02:00 jumps to 03:00. 25 October 2026: 03:00 falls back to 02:00.
  assert.equal(minutesTo("08:00", "2026-03-29T00:00:00+01:00"), 7 * 60);
  assert.equal(minutesTo("08:00", "2026-10-25T00:00:00+02:00"), 9 * 60);
});

test("a timer set for a clock time rings on the minute", () => {
  const now = Date.now();
  const at = nextClockTime("19:45", now);
  const t = new Board().addTimer("Barszcz", (at - now) / 1000, at);
  assert.equal(t.endsAt, at);
  assert.equal(clockTime(t.endsAt), "19:45");
});

test("the ringing line says what a camera watch saw", () => {
  const b = new Board();
  assert.equal(ringingText(b.unacknowledged()), "");
  b.raiseWatchAlert("done", "w2", "Stove", "Evenly golden.");
  assert.match(ringingText(b.unacknowledged()), /tell the user: a1 "Stove: done" \(camera watch w2\), rang 0s ago\. It saw: Evenly golden\.$/);
});
