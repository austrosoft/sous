import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { WebSocket } from "ws";

const TOKEN = "test-token-0123456789abcdef";
const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://localhost:${PORT}`;
let proc: ChildProcess;

before(async () => {
  proc = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    env: { ...process.env, SOUS_TOKEN: TOKEN, PORT: String(PORT), DATA_DIR: "", RECIPES_REPO: "" },
    stdio: "pipe",
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});

after(() => proc.kill());

async function call(name: string, args: object = {}, token = TOKEN) {
  const res = await fetch(`${BASE}/mcp/${token}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const auth = (token: string) => JSON.stringify({ type: "auth", token });

/** Connects, sends the given first message, and tells how the server closed it and what it said before. */
function refused(first?: string, headers = {}): Promise<{ code: number; heard: string[] }> {
  return new Promise((resolve) => {
    const heard: string[] = [];
    const ws = new WebSocket(`ws://localhost:${PORT}/ws?token=${TOKEN}`, { headers });
    ws.on("open", () => first && ws.send(first));
    ws.on("message", (raw) => heard.push(raw.toString()));
    ws.on("close", (code) => resolve({ code, heard }));
  });
}

function connect(): Promise<{ ws: WebSocket; messages: any[]; next: (type: string) => Promise<any> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
    const messages: any[] = [];
    const waiters: { type: string; fn: (m: any) => void }[] = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      messages.push(m);
      const i = waiters.findIndex((w) => w.type === m.type);
      if (i >= 0) waiters.splice(i, 1)[0].fn(m);
    });
    const next = (type: string) => new Promise<any>((fn) => waiters.push({ type, fn }));
    ws.on("open", () => {
      ws.send(auth(TOKEN));
      resolve({ ws, messages, next });
    });
    ws.on("error", reject);
  });
}

test("MCP rejects a wrong token", async () => {
  const { status } = await call("get_board", {}, "wrong-token-0123456789abcd");
  assert.equal(status, 401);
});

test("WebSocket rejects a wrong token", async () => {
  assert.deepEqual(await refused(auth("nope")), { code: 4001, heard: [] });
});

test("WebSocket tells nothing to a screen that has not signed in, and a key in the address does not count", async () => {
  const action = JSON.stringify({ type: "action", action: "addTimer", label: "Sneaky", seconds: 60 });
  const [early, silent] = await Promise.all([refused(action), refused()]);
  assert.deepEqual(early, { code: 4008, heard: [] });
  assert.deepEqual(silent, { code: 4008, heard: [] });
  assert.doesNotMatch((await call("get_board")).body.result.content[0].text, /Sneaky/);
});

test("every page asks not to be framed, sniffed or indexed", async () => {
  for (const path of ["/", "/app.js", "/health"]) {
    const { headers } = await fetch(BASE + path);
    assert.equal(headers.get("x-frame-options"), "DENY");
    assert.equal(headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(headers.get("x-content-type-options"), "nosniff");
    assert.equal(headers.get("referrer-policy"), "no-referrer");
    assert.equal(headers.get("x-robots-tag"), "noindex");
  }
});

test("Claude's board changes reach screens, and taps reach Claude", async () => {
  const screen = await connect();
  await screen.next("state");
  const update = screen.next("state");
  await call("show_recipe", {
    title: "Test dish",
    prep: [{ text: "Chop onion" }],
    cook: [{ text: "Fry onion", detail: "hob 6" }],
  });
  const s = await update;
  assert.equal(s.board.title, "Test dish");
  assert.equal(s.board.steps.length, 2);

  const ticked = screen.next("state");
  screen.ws.send(JSON.stringify({ type: "action", action: "done", step: s.board.steps[0].id }));
  await ticked;
  const { body } = await call("get_board");
  assert.match(body.result.content[0].text, /\[x\] s\d+: Chop onion/);
  assert.match(body.result.content[0].text, /\[>\] s\d+: Fry onion — hob 6/);

  const timer = screen.next("state");
  await call("set_timer", { label: "Onion", minutes: 5 });
  assert.equal((await timer).board.timers[0].label, "Onion");
  screen.ws.close();
});

test("picking a recipe on the board reaches Claude; browsing without a repo says so", async () => {
  const screen = await connect();
  await screen.next("state");
  const picked = screen.next("state");
  screen.ws.send(JSON.stringify({ type: "action", action: "pick", path: "taco-bowl.md", title: "Taco bowl" }));
  assert.equal((await picked).board.picked.path, "taco-bowl.md");
  const { body } = await call("get_board");
  assert.match(body.result.content[0].text, /Picked to cook next.*Taco bowl/);

  const err = screen.next("recipeError");
  screen.ws.send(JSON.stringify({ type: "listRecipes" }));
  assert.match((await err).message, /RECIPES_REPO/);
  screen.ws.close();
});

test("look asks the eye for a picture and returns it as an image", async () => {
  const none = await call("look");
  assert.equal(none.body.result.isError, true);

  const eye = await connect();
  await eye.next("state");
  eye.ws.send(JSON.stringify({ type: "becomeEye", name: "Stove" }));
  assert.equal((await eye.next("eye")).name, "Stove");

  const cams = await call("list_cameras");
  assert.match(cams.body.result.content[0].text, /Stove/);

  eye.next("capture").then((m) =>
    eye.ws.send(
      JSON.stringify({ type: "frame", reqId: m.reqId, data: "data:image/jpeg;base64,/9j/AAAA", width: 4, height: 3 }),
    ),
  );
  const look = await call("look", { camera: "stove" });
  const [img, caption] = look.body.result.content;
  assert.equal(img.type, "image");
  assert.equal(img.mimeType, "image/jpeg");
  assert.equal(img.data, "/9j/AAAA");
  assert.match(caption.text, /From Stove/);

  eye.next("capture").then((m) =>
    eye.ws.send(
      JSON.stringify({
        type: "frame",
        reqId: m.reqId,
        data: "data:image/jpeg;base64,/9j/BBBB",
        width: 4,
        height: 3,
        source: JSON.stringify(m.region) + ` light=${m.light}` + " photo 4032x3024",
        lens: "Back Camera",
      }),
    ),
  );
  const zoom = await call("look", { camera: "stove", region: { x: 0.25, y: 0.5, width: 0.5, height: 0.25 }, light: true });
  const zoomCaption = zoom.body.result.content[1].text;
  assert.match(zoomCaption, /"x":0.25,"y":0.5,"width":0.5,"height":0.25/);
  assert.match(zoomCaption, /Back Camera/);
  assert.match(zoomCaption, /light=true/);
  assert.match(zoomCaption, /photo 4032x3024/);

  eye.ws.close();
  await new Promise((r) => setTimeout(r, 100));
  const after = await call("list_cameras");
  assert.match(after.body.result.content[0].text, /No cameras[^]*Lost: Stove, at \d\d:\d\d/);
});

test("every reply says what is ringing until it is acknowledged", async () => {
  const texts = (r: any) => r.body.result.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
  const set = await call("set_timer", { label: "Flip smelts", seconds: 1 });
  assert.match(texts(set), /set for 1s, rings at \d\d:\d\d\./);
  assert.doesNotMatch(texts(set), /RINGING/);
  await new Promise((r) => setTimeout(r, 1500));

  const eye = await connect();
  await eye.next("state");
  eye.ws.send(JSON.stringify({ type: "becomeEye", name: "Stove" }));
  await eye.next("eye");
  eye.next("capture").then((m) =>
    eye.ws.send(JSON.stringify({ type: "frame", reqId: m.reqId, data: "data:image/jpeg;base64,/9j/AAAA", width: 4, height: 3 })),
  );
  const look = await call("look");
  assert.equal(look.body.result.content[0].type, "image");
  assert.match(texts(look), /RINGING NOW, tell the user: a\d+ "Flip smelts" \(timer\), rang \ds ago\./);
  eye.ws.close();

  assert.match(texts(await call("complete_step", { step: "nope" })), /No step[^]*RINGING NOW/);
  assert.doesNotMatch(texts(await call("get_board")), /RINGING NOW, tell/);
  assert.match(texts(await call("get_board")), /^The time is \d\d:\d\d\./);
  assert.doesNotMatch(texts(await call("acknowledge_alert")), /RINGING/);
  assert.doesNotMatch(texts(await call("list_cameras")), /RINGING/);
});

test("set_timer takes a clock time or a duration, and cancel_timer needs no name for the only timer", async () => {
  const both = await call("set_timer", { label: "Barszcz", at: "19:45", minutes: 5 });
  assert.equal(both.body.result.isError, true);
  assert.equal((await call("set_timer", { label: "Barszcz", at: "25:00" })).body.result.isError, true);
  await call("cancel_timer", { timer: "Onion" });
  const none = await call("cancel_timer");
  assert.match(none.body.result.content[0].text, /No timer is running/);
  const at = await call("set_timer", { label: "Barszcz", at: "19:45" });
  assert.match(at.body.result.content[0].text, /rings at 19:45\./);
  assert.match((await call("adjust_timer", { minutes: 1 })).body.result.content[0].text, /left, rings at 19:46\./);
  assert.match((await call("cancel_timer")).body.result.content[0].text, /Cancelled "Barszcz"/);
});

test("a flip and out chain runs from the board alone", async () => {
  const screen = await connect();
  await screen.next("state");
  const set = await call("set_timer", { label: "Flip smelts", seconds: 1, then: [{ label: "Smelts out", minutes: 3 }] });
  assert.match(set.body.result.content[0].text, /Then: "Smelts out" 3m, once acknowledged\./);
  await new Promise((r) => setTimeout(r, 1500));
  const flip = screen.messages.at(-1).board.timers.find((t: any) => t.label === "Flip smelts" && !t.dismissed);
  const tap = JSON.stringify({ type: "action", action: "dismissTimer", timer: flip.id });
  screen.ws.send(tap);
  screen.ws.send(tap);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(screen.messages.at(-1).board.timers.filter((t: any) => t.label === "Smelts out").length, 1);
  await call("cancel_timer", { timer: "Smelts out" });

  await call("set_timer", { label: "Flip", minutes: 3, then: [{ label: "Out", minutes: 2 }, { label: "Rest", minutes: 5 }] });
  const early = (await call("next_timer")).body.result.content[0].text;
  assert.match(early, /^Ended "Flip"\. Started "Out", 2m, rings at \d\d:\d\d\. Then: "Rest" 5m/);
  assert.match((await call("cancel_timer")).body.result.content[0].text, /^Cancelled "Out"\. Also dropped: "Rest"\.$/);
  assert.equal((await call("next_timer")).body.result.isError, true);
  assert.equal((await call("set_timer", { label: "x", minutes: 1, then: [{ label: "y" }] })).body.result.isError, true);
  screen.ws.close();
});

test("wait_for_alert returns when something rings, without blocking other calls", async () => {
  await call("acknowledge_alert");
  await call("set_timer", { label: "Eggs", seconds: 2 });
  const started = Date.now();
  const waiting = call("wait_for_alert", { max_seconds: 20 });
  await call("get_board");
  assert.ok(Date.now() - started < 1000);
  const [only, ...rest] = (await waiting).body.result.content;
  assert.match(only.text, /RINGING NOW, tell the user: a\d+ "Eggs" \(timer\), rang 0s ago/);
  assert.equal(rest.length, 0, "says it once");
  assert.ok(Date.now() - started < 4000);
  assert.match((await call("wait_for_alert")).body.result.content[0].text, /"Eggs"/, "still ringing");
  await call("acknowledge_alert");
});

test("a battery report shows on the board, and can be dismissed by hand or by Claude", async () => {
  const post = (body: object, token = TOKEN) =>
    fetch(`${BASE}/api/eye-battery`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ camera: "stove", level: 20 }, "wrong-token-0123")).status, 401);
  assert.equal((await post({ camera: "stove" })).status, 400);
  const screen = await connect();
  await screen.next("state");
  const shown = screen.next("state");
  assert.equal((await post({ camera: "stove", level: "20%" })).status, 200);
  const { notices } = (await shown).board;
  assert.equal(notices[0].text, "Stove camera: 20% battery");
  assert.match((await call("get_board")).body.result.content[0].text, /Stove camera: 20% battery/);
  const gone = screen.next("state");
  screen.ws.send(JSON.stringify({ type: "action", action: "dismissNotice", notice: notices[0].id }));
  assert.equal((await gone).board.notices.length, 0);
  await post({ camera: "stove", level: 9 });
  assert.match((await call("acknowledge_alert")).body.result.content[0].text, /Dismissed: Stove camera: 9% battery/);
  screen.ws.close();
});

test("Claude can note things and read the cook log", async () => {
  assert.match((await call("log_note", { text: "onion took 12 min" })).body.result.content[0].text, /^Noted at \d\d:\d\d/);
  const log = (await call("get_cook_log")).body.result.content[0].text;
  assert.match(log, /Recipe on the board: Test dish[^]*Step done: Chop onion[^]*"Eggs" rang, acknowledged[^]*Note: onion took 12 min/);
  assert.equal((await call("get_cook_log", { since: "soon" })).body.result.isError, true);
});

test("a dinner is planned back from serving, and two taps shift it once", async () => {
  const say = async (name: string, args = {}) => (await call(name, args)).body.result.content[0].text as string;
  await say("clear_board");
  const clock = (min: number) => new Date(Date.now() + min * 60_000).toLocaleTimeString("en-GB", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit" });
  const added = await say("add_dish", {
    title: "Monkfish",
    serve_at: clock(30),
    prep: [{ text: "Dry the fish", minutes: 5 }],
    cook: [{ text: "Sear", minutes: 10 }],
  });
  assert.match(added, new RegExp(`${clock(15)} Dry the fish \\(5m\\)[^]*${clock(20)} Sear \\(10m\\)`));
  await say("add_dish", { title: "Spinach", cook: [{ text: "Wash spinach", start_at: clock(-20) }] });
  assert.match(await say("get_board"), /^\d\d:\d\d\. Running 2[01] min behind\. Now: Wash spinach\. Next: Dry the fish/);
  const screen = await connect();
  await screen.next("state");
  const tap = JSON.stringify({ type: "action", action: "shiftPlan", minutes: 20 });
  screen.ws.send(tap);
  screen.ws.send(tap);
  await new Promise((r) => setTimeout(r, 100));
  assert.match(await say("get_board"), /^\d\d:\d\d\. On time\. Now: Wash spinach/);
  assert.match(await say("shift_plan", { minutes: 5, dish: "Monkfish" }), /Moved "Monkfish" by 5 min \(steps moved: 2\)/);
  assert.match(await say("remove_dish", { dish: "Spinach" }), /Removed "Spinach"/);
  screen.ws.close();
});

/** Opens a raw connection to the server, sends the upgrade request and any extra bytes. */
function rawUpgrade(path: string, extra?: Buffer): Promise<string> {
  return new Promise((resolve) => {
    let reply = "";
    const socket = net.connect(PORT, "localhost", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
      );
      if (extra) socket.write(extra);
    });
    socket.on("data", (d) => (reply += d.toString("latin1")));
    socket.on("error", () => {});
    socket.on("close", () => resolve(reply));
    setTimeout(() => socket.destroy(), 500);
  });
}

test("a malformed WebSocket address does not stop the server", async () => {
  for (const path of ["//", "//[", "http://["]) assert.match(await rawUpgrade(path), /^HTTP\/1\.1 400/);
  assert.match(await rawUpgrade("/ws?token=%&http://[::"), /^HTTP\/1\.1 101/);
  assert.equal((await fetch(`${BASE}/health`)).status, 200);
});

test("a broken WebSocket frame does not stop the server, signed in or not", async () => {
  const broken = Buffer.from([0xff, 0x80, 0, 0, 0, 0]);
  await rawUpgrade("/ws", broken);
  const { ws, next } = await connect();
  await next("state");
  const closed = new Promise((resolve) => ws.on("close", resolve));
  (ws as unknown as { _socket: net.Socket })._socket.write(broken);
  await closed;
  assert.equal((await fetch(`${BASE}/health`)).status, 200);
});

// Keep last: it locks this address out.
test("too many wrong keys lock the address out, even for the right key or a faked address", async () => {
  const from = (i: number) => ({ "x-forwarded-for": `198.51.100.${i}` });
  for (let i = 0; i < 10; i++) {
    await fetch(`${BASE}/mcp`, { method: "POST", headers: { ...from(i), authorization: `Bearer wrong-${i}` } });
  }
  assert.equal((await call("get_board")).status, 429);
  const battery = await fetch(`${BASE}/api/eye-battery`, {
    method: "POST",
    headers: { ...from(50), authorization: `Bearer ${TOKEN}` },
  });
  assert.equal(battery.status, 429);
  assert.equal((await refused(auth(TOKEN), from(51))).code, 4029);
});
