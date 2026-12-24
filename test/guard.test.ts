import { test } from "node:test";
import assert from "node:assert/strict";
import { Board } from "../src/board.ts";
import { Cameras } from "../src/cameras.ts";
import { CameraGuard } from "../src/guard.ts";
import type { Push } from "../src/notify.ts";
import { Store } from "../src/store.ts";

function setup(cooking = true) {
  const store = new Store();
  const board = new Board(undefined, store);
  const sent: Push[] = [];
  const make = () => new CameraGuard(board, store, () => cooking, async (p) => (sent.push(p), true));
  const guard = make();
  const cameras = new Cameras();
  cameras.onConnected = (n) => guard.connected(n);
  cameras.onLeft = (n, p) => guard.left(n, p);
  const socket = () => ({ send() {}, terminate() {} }) as never;
  const texts = () => board.snapshot.notices!.map((n) => n.text);
  return { board, sent, guard, make, cameras, socket, texts };
}
const later = (sec: number) => Date.now() + sec * 1000;

test("a camera that drops off is reported once after 30 seconds, until it returns", () => {
  const { guard, cameras, socket, texts, sent } = setup();
  const eye = cameras.register(socket(), "stove");
  cameras.unregister(eye.id, false);
  guard.tick(later(25));
  assert.deepEqual(texts(), []);
  assert.equal(guard.lostLately()[0].name, "stove");
  guard.tick(later(31));
  guard.tick(later(90));
  assert.deepEqual(texts(), ["Stove camera is gone"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].priority, 3);
  cameras.register(socket(), "Stove");
  assert.deepEqual(texts(), []);
  assert.deepEqual(guard.lostLately(), []);
});

test("no warning when turned off on purpose, back in time, or nobody is cooking", () => {
  const { guard, cameras, socket, texts } = setup();
  cameras.unregister(cameras.register(socket(), "Stove").id, true);
  cameras.unregister(cameras.register(socket(), "Counter").id, false);
  cameras.register(socket(), "Counter");
  guard.tick(later(60));
  assert.deepEqual(texts(), []);

  const idle = setup(false);
  idle.cameras.unregister(idle.cameras.register(idle.socket(), "Stove").id, false);
  idle.guard.tick(later(60));
  assert.deepEqual(idle.texts(), []);
  assert.equal(idle.guard.lostLately().length, 1);
});

test("a page that reconnects before its old connection dies keeps its name", () => {
  const { guard, cameras, socket, texts } = setup();
  const old = cameras.register(socket(), "Stove", "d1");
  assert.equal(cameras.register(socket(), "Stove", "d1").name, "Stove");
  cameras.unregister(old.id, false);
  guard.tick(later(60));
  assert.deepEqual(texts(), []);
});

test("quiet when a watch already said that camera is lost", () => {
  const { board, guard, cameras, socket, texts } = setup();
  const eye = cameras.register(socket(), "Stove");
  board.raiseWatchAlert("lost", "w1", "Stove", "I can't see.");
  cameras.unregister(eye.id, false);
  guard.tick(later(60));
  assert.deepEqual(texts(), []);
});

test("a camera that doesn't come back after a restart is reported", () => {
  const { make, cameras, socket, texts } = setup();
  cameras.register(socket(), "Stove");
  make().tick(later(31));
  assert.deepEqual(texts(), ["Stove camera is gone"]);
});

test("battery warnings: every 30 minutes at most, and again at 10%", () => {
  const { board, guard, texts, sent } = setup();
  assert.equal(guard.battery("stove", 50), false);
  assert.equal(guard.battery("stove", 20), true);
  assert.deepEqual(texts(), ["Stove camera: 20% battery"]);
  assert.equal(guard.battery("Stove", 15, false, later(600)), false);
  assert.deepEqual(texts(), ["Stove camera: 15% battery"]);
  board.dismissNotices("all");
  assert.equal(guard.battery("stove", 14, false, later(660)), false);
  assert.deepEqual(texts(), [], "stays dismissed");
  assert.equal(guard.battery("stove", 10, false, later(720)), true);
  assert.equal(guard.battery("stove", 8, false, later(780)), false);
  assert.equal(guard.battery("stove", 8, false, later(2600)), true);
  assert.equal(sent.length, 3);
  guard.battery("stove", 9, true);
  assert.deepEqual(texts(), [], "charging");
  assert.throws(() => guard.battery("stove", 200), /0 to 100/);
  assert.throws(() => guard.battery("", 5), /name/);
});
