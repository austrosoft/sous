import { test } from "node:test";
import assert from "node:assert/strict";
import { Board } from "../src/board.ts";
import type { Push } from "../src/notify.ts";
import { outageReporter } from "../src/outage.ts";
import { Store } from "../src/store.ts";

test("each Gemini outage shows on the board and pushes once, and clears when it works again", () => {
  const board = new Board(undefined, new Store());
  const pushes: Push[] = [];
  const notify = async (p: Push) => pushes.push(p) > 0;
  const report = outageReporter(board, notify);
  const texts = () => board.snapshot.notices!.map((n) => n.text);
  const min = 60_000;

  report({ down: false, reason: "out of credits" }, 0);
  assert.deepEqual(texts(), ["Gemini's primary key failed (out of credits), using the second key"]);
  assert.match(pushes[0].body, /Camera watches keep working/);
  report({ down: true, reason: "out of credits" }, min);
  assert.deepEqual(texts(), ["Gemini isn't working (out of credits)"]);
  assert.equal(pushes.length, 2);

  // After a restart the notice is still up, so it doesn't push again.
  outageReporter(board, notify)({ down: true, reason: "out of credits" }, 2 * min);
  assert.equal(pushes.length, 2);

  report(undefined, 3 * min);
  assert.deepEqual(texts(), []);
  // A key that comes and goes: on the board each time, on the phone every half hour.
  report({ down: false, reason: "error 503" }, 5 * min);
  assert.equal(texts().length, 1);
  assert.equal(pushes.length, 2);
  report(undefined, 6 * min);
  report({ down: false, reason: "error 503" }, 40 * min);
  assert.equal(pushes.length, 3);
});
