import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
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

function connect(): Promise<{ ws: WebSocket; messages: any[]; next: (type: string) => Promise<any> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws?token=${TOKEN}`);
    const messages: any[] = [];
    const waiters: { type: string; fn: (m: any) => void }[] = [];
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      messages.push(m);
      const i = waiters.findIndex((w) => w.type === m.type);
      if (i >= 0) waiters.splice(i, 1)[0].fn(m);
    });
    const next = (type: string) => new Promise<any>((fn) => waiters.push({ type, fn }));
    ws.on("open", () => resolve({ ws, messages, next }));
    ws.on("error", reject);
  });
}

test("MCP rejects a wrong token", async () => {
  const { status } = await call("get_board", {}, "wrong-token-0123456789abcd");
  assert.equal(status, 401);
});

test("WebSocket rejects a wrong token", async () => {
  const code = await new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://localhost:${PORT}/ws?token=nope`);
    ws.on("close", (c) => resolve(c));
  });
  assert.equal(code, 4001);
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
  assert.match(after.body.result.content[0].text, /No cameras/);
});

// Keep last: it locks this address out.
test("too many wrong keys lock the address out, even for the right key", async () => {
  for (let i = 0; i < 10; i++) await call("get_board", {}, `wrong-${i}-0123456789abcdef`);
  const { status } = await call("get_board");
  assert.equal(status, 429);
});
