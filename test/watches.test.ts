import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Board } from "../src/board.ts";
import { Store } from "../src/store.ts";
import { type CheckInput, type CheckResult, GeminiUnavailable } from "../src/vision.ts";
import { describeWatch, Watches } from "../src/watches.ts";

type Answer = CheckResult | Error;
const keep = (sees: string): CheckResult => ({ sees, verdict: "keep_watching", confidence: "high" });

function setup(answers: Answer[], store = new Store()) {
  const board = new Board(undefined, store);
  const seen: CheckInput[] = [];
  const camera = { up: true, shots: 0 };
  const cameras = {
    resolveEye: () => ({ name: "Stove" }) as never,
    capture: async () => {
      if (!camera.up) throw new Error("The camera disconnected.");
      const n = ++camera.shots;
      return { data: `full${n}`, small: `small${n}`, mimeType: "image/jpeg", width: 4, height: 3, capturedAt: Date.now(), camera: "Stove" };
    },
  };
  const watches = new Watches(board, cameras, store, async (c) => {
    seen.push(c);
    const a = answers.shift() ?? keep("Same");
    if (a instanceof Error) throw a;
    return a;
  });
  const start = (over = {}) =>
    watches.start({
      brief: "Onions in butter",
      doneWhen: "golden",
      warnWhen: "black edges",
      intervalSec: 60,
      startAfterSec: 0,
      maxSec: 300,
      light: false,
      ...over,
    });
  /** Run the check that is due at the watch's next slot. */
  const step = async (id: string) => {
    const w = (watches as unknown as { find(id: string): never }).find(id);
    const at = watches.get(id).nextAt;
    await watches.runCheck(w, at);
    return watches.get(id);
  };
  return { board, watches, seen, camera, start, step };
}

test("every check leaves a note, compared with the first and previous photo", async () => {
  const { watches, seen, start, step, board } = setup([keep("Pale"), keep("Softer"), keep("Light gold")]);
  const { id } = start();
  await step(id);
  await step(id);
  const w = await step(id);
  assert.deepEqual(w.notes.map((n) => n.text), ["Pale", "Softer", "Light gold"]);
  assert.equal(seen[0].first, undefined);
  assert.equal(seen[2].first?.data, "small1");
  assert.equal(seen[2].previous?.data, "small2");
  assert.equal(seen[2].current.data, "full3");
  assert.equal(watches.latestPhoto(id)?.data, "full3");
  assert.equal(board.unacknowledged().length, 0, "ordinary notes don't ring");
  assert.match(describeWatch(w), /Latest verdict: keep watching, high confidence[\s\S]*Light gold/);
});

test("done ends the watch early with its own alert; an unsure done keeps watching", async () => {
  const { start, step, board } = setup([
    { sees: "Maybe golden, steam", verdict: "done", confidence: "low" },
    { sees: "Evenly golden", verdict: "done", confidence: "high" },
  ]);
  const { id } = start();
  assert.equal((await step(id)).status, "active");
  assert.equal((await step(id)).status, "done");
  const [alert] = board.unacknowledged();
  assert.equal(alert.kind, "done");
  assert.equal(board.snapshot.alerts?.[0].detail, "Evenly golden");
  assert.match(board.describe(), /Stove: done \(watch w1: Evenly golden\), rang/);
});

test("a warning rings once and the watch carries on", async () => {
  const burn: CheckResult = { sees: "Edges going black", verdict: "warn", confidence: "high" };
  const { start, step, board } = setup([keep("Fine"), burn, burn, keep("Better"), burn]);
  const { id } = start({ maxSec: 3600 });
  await step(id);
  await step(id);
  assert.equal(board.unacknowledged()[0].kind, "warn");
  board.acknowledge("all", "board");
  await step(id);
  assert.equal(board.unacknowledged().length, 0);
  await step(id);
  await step(id);
  assert.equal(board.unacknowledged().length, 1);
});

test("it checks once more at the end, then says time ran out", async () => {
  const { start, step, board } = setup([]);
  const w0 = start({ intervalSec: 60, maxSec: 90 });
  await step(w0.id);
  assert.equal((await step(w0.id)).nextAt, w0.endsAt);
  const w = await step(w0.id);
  assert.equal(w.status, "ended");
  assert.equal(w.notes.length, 3);
  assert.equal(board.unacknowledged()[0].kind, "ended");
});

test("three failures in a row ring once", async () => {
  const { start, step, board, camera } = setup([keep("Fine"), new Error("overloaded")]);
  const { id } = start({ maxSec: 3600 });
  await step(id);
  await step(id);
  camera.up = false;
  await step(id);
  assert.equal(board.unacknowledged().length, 0);
  await step(id);
  assert.equal(board.unacknowledged()[0].kind, "lost");
  board.acknowledge("all", "board");
  const w = await step(id);
  assert.equal(board.unacknowledged().length, 0);
  assert.match(w.notes.at(-1)!.text, /No picture.*disconnected/);
});

test("start_after delays the first check, and stopping silences the watch", async () => {
  const { watches, start, board, seen } = setup([]);
  const { id } = start({ startAfterSec: 600 });
  watches.tick(Date.now() + 599_000);
  assert.equal(seen.length, 0);
  watches.tick(Date.now() + 601_000);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(seen.length, 1);
  board.raiseWatchAlert("warn", id, "Stove", "Smoke");
  assert.equal(watches.stop(id, "claude").status, "stopped");
  assert.equal(board.unacknowledged().length, 0);
});

test("watches survive a restart, and need a key", () => {
  const db = join(mkdtempSync(join(tmpdir(), "sous-")), "sous.db");
  const store = new Store(db);
  setup([], store).start();
  store.close();
  const again = setup([], new Store(db));
  assert.equal(again.watches.current()[0].status, "active");
  assert.equal(again.start().id, "w2");
  const noKey = new Watches(again.board, { resolveEye: () => ({}) as never, capture: async () => ({}) as never }, new Store());
  assert.throws(
    () => noKey.start({ brief: "x", doneWhen: "x", warnWhen: "x", intervalSec: 60, startAfterSec: 0, maxSec: 60, light: false }),
    /GEMINI_API_KEY/,
  );
});

test("a finished watch leaves the boards once someone acknowledges it", async () => {
  const { watches, board, start, step } = setup([
    { sees: "Golden", verdict: "done", confidence: "high" },
    { sees: "Golden", verdict: "done", confidence: "high" },
  ]);
  const first = start().id;
  const second = start().id;
  await step(first);
  await step(second);
  assert.deepEqual(watches.forBoards().map((w) => w.id), [first, second], "still ringing");
  board.acknowledge(first, "board");
  assert.deepEqual(watches.forBoards().map((w) => w.id), [second]);
  watches.stop(second, "claude");
  assert.deepEqual(watches.forBoards(), []);
  assert.equal(watches.get(first).notes.length, 1, "Claude can still read it");

  const running = start().id;
  assert.deepEqual(watches.forBoards().map((w) => w.id), [running]);
  watches.stop(running, "board");
  assert.deepEqual(watches.forBoards(), [], "stopping clears it at once");
});

test("ingredients and tools can be ticked by name", () => {
  const { board } = setup([]);
  board.setItems({ ingredients: [{ text: "Sugar" }, { text: "Brown sugar" }, { text: "Large eggs" }], tools: [{ text: "Spatula" }] });
  assert.deepEqual(board.setHaveByName(["sugar", "eggs", "whisk"], true), { ticked: ["Sugar", "Large eggs"], missing: ["whisk"] });
  assert.equal(board.setHaveByName(["all"], false).ticked.length, 4);
  assert.ok(board.snapshot.ingredients!.every((i) => !i.have));
});

test("a finished watch can be extended, by the same length or a new one", async () => {
  const { watches, board, seen, start, step } = setup([keep("Lid fogged"), { sees: "Steam", verdict: "done", confidence: "high" }, keep("Not boiling")]);
  const { id } = start({ maxSec: 0.001 });
  assert.equal((await step(id)).status, "active");
  assert.equal((await step(id)).status, "done");
  const before = Date.now();
  const same = watches.extend(id, "board", 300);
  assert.equal(same.status, "active");
  assert.ok(same.endsAt >= before + 300_000 && same.nextAt >= before + 60_000);
  assert.equal(board.unacknowledged().length, 0, "it stops ringing");
  await step(id);
  assert.equal(seen[2].first?.data, "small1", "still compares with the first photo");
  assert.equal(watches.extend(id, "claude", 60).endsAt, same.endsAt + 60_000, "a running watch just gets longer");

  const other = start().id;
  watches.stop(other, "board");
  const again = watches.extend(other, "claude");
  assert.ok(Math.abs(again.endsAt - Date.now() - 300_000) < 1000, "same length by default");
});

test("a timer can run the same again after small extensions", () => {
  const { board } = setup([]);
  const t = board.addTimer("Lid", 240);
  board.extendTimer(t.id, 60);
  const again = board.extendTimer("lid");
  assert.equal(again.setSec, 240);
  assert.ok(Math.abs(again.endsAt - Date.now() - 540_000) < 1000);
});

test("boards learn when the last photo was taken, never the photo itself", async () => {
  const { watches, start, step } = setup([keep("Pale")]);
  const { id } = start();
  assert.equal(watches.forBoards()[0].photoAt, undefined);
  await step(id);
  const shown = watches.forBoards()[0];
  assert.equal(shown.photoAt, watches.latestPhoto(id)?.capturedAt);
  assert.doesNotMatch(JSON.stringify(shown), /full1|small1/);
});

test("a watch rings at once when Gemini is out of credits, and only once", async () => {
  const broke = () => new GeminiUnavailable("out of credits", true);
  const { board, start, step } = setup([keep("Pale"), broke(), broke(), broke()]);
  const { id } = start();
  await step(id);
  assert.equal(board.unacknowledged().length, 0);
  await step(id);
  const [alert] = board.unacknowledged();
  assert.match(alert.detail!, /Gemini isn't working \(out of credits\)/);
  board.acknowledge(alert.id, "board");
  await step(id);
  await step(id);
  assert.equal(board.unacknowledged().length, 0);
});
