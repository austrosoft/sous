import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Alarms } from "../src/alarms.ts";
import { Board } from "../src/board.ts";
import { createNotifier, type Push } from "../src/notify.ts";
import { Store } from "../src/store.ts";

const settle = () => new Promise((r) => setImmediate(r));
const files = () => {
  const dir = mkdtempSync(join(tmpdir(), "sous-"));
  return { json: join(dir, "board.json"), db: join(dir, "sous.db") };
};

test("a timer that ended raises one alert, which rings until acknowledged", () => {
  const b = new Board();
  const t = b.addTimer("Pasta", 60);
  assert.equal(b.fireDueTimers().length, 0);
  const end = t.endsAt + 1;
  assert.equal(b.fireDueTimers(end).length, 1);
  assert.equal(b.fireDueTimers(end + 1000).length, 0);
  assert.match(b.describe(end), /Pasta, RINGING/);
  assert.match(b.describe(end), /a1: Pasta, rang 0s ago, NOT ACKNOWLEDGED/);
  assert.equal(b.acknowledge("pasta", "claude").length, 1);
  assert.equal(b.unacknowledged().length, 0);
  assert.equal(b.snapshot.timers[0].dismissed, true);
  assert.match(b.describe(end), /acknowledged through Claude/);
  assert.equal(b.acknowledge("all", "claude").length, 0);
  assert.throws(() => b.acknowledge("rice", "claude"), /No alert/);
});

test("dismissing leaves a running timer alone and acknowledges a ringing one", () => {
  const b = new Board();
  const t = b.addTimer("Rice", 60);
  assert.equal(b.dismissTimer(t.id).dismissed, undefined);
  b.adjustTimer(t.id, -61);
  assert.ok(b.dismissTimer(t.id).dismissed);
  assert.match(b.describe(), /Rice, rang 0s ago, acknowledged on the board/);
});

test("adding time to a ringing timer stops the alert, and it rings again later", () => {
  const b = new Board();
  const t = b.addTimer("Cake", 1);
  b.fireDueTimers(t.endsAt);
  const again = b.adjustTimer("cake", 120);
  assert.equal(b.unacknowledged().length, 0);
  assert.equal(b.fireDueTimers(again.endsAt).length, 1);
  b.cancelTimer("cake");
  assert.equal(b.unacknowledged().length, 0);
});

const flipThenOut = (b: Board) => b.addTimer("Flip smelts", 1, undefined, [{ label: "Smelts out", durationSec: 180 }]);
const labels = (b: Board) => b.snapshot.timers.filter((t) => !t.dismissed).map((t) => t.label);

test("a follow-up starts when its timer is acknowledged, and only once", () => {
  const b = new Board();
  const t = flipThenOut(b);
  b.fireDueTimers(t.endsAt);
  assert.deepEqual(labels(b), ["Flip smelts"], "ringing alone starts nothing");
  const before = Date.now();
  const [done] = b.acknowledge("all", "claude");
  assert.equal(done.started?.label, "Smelts out");
  assert.ok(done.started!.endsAt >= before + 180_000);
  b.dismissTimer(t.id);
  b.acknowledge("all", "claude");
  assert.deepEqual(labels(b), ["Smelts out"]);
});

test("extending a ringing timer keeps its follow-up waiting", () => {
  const b = new Board();
  const t = flipThenOut(b);
  b.fireDueTimers(t.endsAt);
  const more = b.extendTimer(t.id, 60);
  assert.deepEqual(labels(b), ["Flip smelts"]);
  assert.equal(more.then?.[0].label, "Smelts out");
});

test("doing it early starts the follow-up without ringing", () => {
  const b = new Board();
  b.addTimer("Rice", 600);
  b.addTimer("Flip", 600, undefined, [{ label: "Out", durationSec: 60 }, { label: "Rest", durationSec: 300 }]);
  const { started } = b.nextTimer(undefined, "claude");
  assert.deepEqual(started.then, [{ label: "Rest", durationSec: 300 }]);
  assert.deepEqual(labels(b), ["Rice", "Out"]);
  assert.equal(b.unacknowledged().length, 0);
  assert.throws(() => b.nextTimer("Rice", "claude"), /Nothing follows/);
});

test("a restart while ringing keeps the follow-up", () => {
  const { json, db } = files();
  const store = new Store(db);
  const first = new Board(json, store);
  first.fireDueTimers(flipThenOut(first).endsAt);
  store.close();
  const second = new Board(json, new Store(db));
  second.acknowledge("all", "board");
  assert.deepEqual(labels(second), ["Smelts out"]);
});

test("waiting for an alert ends on a ring, a timeout or a disconnect, and cleans up", async () => {
  const b = new Board();
  assert.equal(await b.waitForAlert(5), false);
  const gone = new AbortController();
  const left = b.waitForAlert(60_000, gone.signal);
  gone.abort();
  assert.equal(await left, false);
  const waiting = b.waitForAlert(60_000);
  b.raiseWatchAlert("warn", "w1", "Stove", "Smoke");
  assert.equal(await waiting, true);
  assert.equal(await b.waitForAlert(60_000), true, "already ringing");
  assert.equal(b.unacknowledged().length, 1);
  assert.equal(b.listenerCount("alert"), 0);
});

test("timers and alerts survive a restart, including one that ended while down", () => {
  const { json, db } = files();
  let store = new Store(db);
  const first = new Board(json, store);
  const short = first.addTimer("Eggs", 60);
  const long = first.addTimer("Roast", 3600);
  store.close();

  store = new Store(db);
  const second = new Board(json, store);
  assert.deepEqual(second.snapshot.timers.map((t) => t.endsAt), [short.endsAt, long.endsAt]);
  second.fireDueTimers(short.endsAt + 90_000);
  assert.match(second.describe(short.endsAt + 90_000), /Eggs, rang 0s ago, 1m 30s late because/);
  store.close();

  const third = new Board(json, new Store(db));
  assert.equal(third.unacknowledged()[0].label, "Eggs");
  assert.equal(third.fireDueTimers(short.endsAt + 95_000).length, 0, "does not raise it twice");
  assert.notEqual(third.addTimer("New", 60).id, long.id);
});

test("timers from a board.json saved by an older version move to the database", () => {
  const { json, db } = files();
  const timer = { id: "t7", label: "Stock", durationSec: 600, endsAt: Date.now() + 600_000 };
  writeFileSync(json, JSON.stringify({ title: "Soup", recipePath: null, steps: [], timers: [timer], version: 3 }));
  const b = new Board(json, new Store(db));
  assert.equal(b.snapshot.title, "Soup");
  assert.equal(b.snapshot.timers[0].label, "Stock");
  assert.deepEqual(JSON.parse(readFileSync(json, "utf8")).timers, []);
  assert.equal(new Board(json, new Store(db)).snapshot.timers.length, 1);
});

test("pushes once, repeats once after a minute, then stops", async () => {
  const b = new Board();
  const sent: Push[] = [];
  const alarms = new Alarms(b, async (p) => (sent.push(p), true));
  const end = b.addTimer("Rösti", 1).endsAt;
  alarms.tick(end);
  alarms.tick(end + 250);
  await settle();
  assert.equal(sent.length, 1);
  assert.match(sent[0].body, /Time's up: Rösti/);
  alarms.tick(Date.now() + 59_000);
  await settle();
  assert.equal(sent.length, 1);
  alarms.tick(Date.now() + 61_000);
  await settle();
  assert.equal(sent.length, 2);
  alarms.tick(Date.now() + 600_000);
  await settle();
  assert.equal(sent.length, 2);
  assert.match(b.describe(), /phone push sent twice/);
});

test("no repeat push once acknowledged", async () => {
  const b = new Board();
  let sent = 0;
  const alarms = new Alarms(b, async () => (sent++, true));
  const t = b.addTimer("Tea", 1);
  alarms.tick(t.endsAt);
  await settle();
  b.acknowledge("all", "board");
  alarms.tick(Date.now() + 120_000);
  await settle();
  assert.equal(sent, 1);
});

test("the notifier posts like ntfy expects, retries, and reports failure", async () => {
  const seen: { headers: Record<string, unknown>; body: string }[] = [];
  let failures = 1;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ headers: req.headers, body });
      res.statusCode = failures-- > 0 ? 500 : 200;
      res.end();
    });
  }).listen(0);
  const url = `http://localhost:${(server.address() as AddressInfo).port}/topic`;
  const push = createNotifier({ url, token: "tk", clickUrl: "https://board.example", retryDelayMs: 1 });
  assert.equal(await push({ title: "Done", body: "Rösti is done" }), true);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].body, "Rösti is done");
  assert.equal(seen[1].headers.title, "Done");
  assert.equal(seen[1].headers.priority, "5");
  assert.equal(seen[1].headers.click, "https://board.example");
  assert.equal(seen[1].headers.authorization, "Bearer tk");
  failures = 99;
  assert.equal(await push({ title: "Done", body: "x" }), false);
  server.close();
});
