import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { WebSocketServer, type WebSocket } from "ws";
import { Alarms } from "./alarms.js";
import { Board } from "./board.js";
import { Cameras } from "./cameras.js";
import { CameraGuard } from "./guard.js";
import { KITCHEN_TZ } from "./clock.js";
import { Lockout, clientAddress, proxyTrust } from "./lockout.js";
import { createMcpServer, fillMissingItems } from "./mcp.js";
import { createNotifier } from "./notify.js";
import { ON_TIME_MS } from "./plan.js";
import { RecipeStore } from "./recipes.js";
import { Store } from "./store.js";
import { chooseChecker, createDescriber, Gemini, geminiKeys, tryChecker } from "./vision.js";
import { Watches } from "./watches.js";

const env = process.env;
const PORT = Number(env.PORT ?? 3000);
const TOKEN = env.SOUS_TOKEN ?? "";
if (TOKEN.length < 6) {
  console.error("SOUS_TOKEN must be set (at least 6 characters). See .env.example.");
  process.exit(1);
}
if (TOKEN.length < 16) {
  console.warn("SOUS_TOKEN is short. Wrong guesses are rate limited, but a long random key is safer.");
}
const PUBLIC_URL =
  env.PUBLIC_URL?.replace(/\/+$/, "") ?? (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : undefined);

function openStore(): Store {
  if (!env.DATA_DIR) return new Store();
  try {
    return new Store(join(env.DATA_DIR, "sous.db"));
  } catch (err) {
    // A board with timers in memory beats no board in the middle of cooking.
    console.error("Could not open the timer database, timers will not survive a restart:", err);
    return new Store();
  }
}

const store = openStore();
const board = new Board(env.DATA_DIR ? join(env.DATA_DIR, "board.json") : undefined, store);
const notify = env.NOTIFY_URL
  ? createNotifier({ url: env.NOTIFY_URL, token: env.NOTIFY_TOKEN || undefined, clickUrl: PUBLIC_URL })
  : undefined;
const cameras = new Cameras();
const gemini = new Gemini(geminiKeys(env));
gemini.onProblem = (problem) => {
  if (problem) board.addNotice("gemini", "gemini", `${problem}: camera watches and low token mode need it`);
  else board.clearNotice("gemini", "gemini");
};
const vision = chooseChecker(env, gemini);
// Low token mode: Gemini looks at the photo and Claude gets the words.
const describe = geminiKeys(env).length ? createDescriber(gemini, "gemini-helium") : undefined;
const watches = new Watches(
  board,
  cameras,
  store,
  vision.check,
);
const recipes = env.RECIPES_REPO
  ? new RecipeStore({
      repo: env.RECIPES_REPO,
      token: env.GITHUB_TOKEN || undefined,
      branch: env.RECIPES_BRANCH || undefined,
      wipDir: env.RECIPES_WIP_DIR || "wip",
    })
  : undefined;
const guard = new CameraGuard(
  board,
  store,
  () => board.isCooking() || watches.forBoards().some((w) => w.status === "active"),
  notify,
);
cameras.onConnected = (name) => guard.connected(name);
cameras.onLeft = (name, onPurpose) => guard.left(name, onPurpose);
// A board that went up before ingredient lists existed gets them from the recipe file.
void fillMissingItems(board, recipes);

const lockout = new Lockout();
const trust = proxyTrust(env);

/** Checks a key from the caller's address, counting failures. */
function authorize(req: IncomingMessage, ...candidates: unknown[]): "ok" | "bad" | "locked" {
  const address = clientAddress(req, trust);
  if (lockout.locked(address)) return "locked";
  if (candidates.some(tokenOk)) return "ok";
  lockout.fail(address);
  return "bad";
}

const sha256 = (text: string) => createHash("sha256").update(text).digest();
const TOKEN_HASH = sha256(TOKEN);

/** Compares hashes, which are always the same length, so the time taken says nothing about the key. */
function tokenOk(candidate: unknown): boolean {
  return typeof candidate === "string" && timingSafeEqual(sha256(candidate), TOKEN_HASH);
}

const app = express();
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "frame-ancestors 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex",
  });
  next();
});

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

// ---- MCP (stateless Streamable HTTP) --------------------------------------
// The Claude app's custom connectors take a URL, so the token can ride in the
// path: https://host/mcp/<token>. A Bearer header on /mcp also works.

async function handleMcp(req: Request, res: Response) {
  const server = createMcpServer({ board, cameras, guard, watches, recipes, describe, publicUrl: PUBLIC_URL, closePanels, pushEnabled: !!notify });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP error:", err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  }
}

function bearerOf(req: Request): string | undefined {
  const header = req.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice(7) : undefined;
}

function mcpAuth(req: Request, res: Response): boolean {
  const result = authorize(req, req.params.token, bearerOf(req));
  if (result === "ok") return true;
  const locked = result === "locked";
  res
    .status(locked ? 429 : 401)
    .json({ jsonrpc: "2.0", error: { code: -32001, message: locked ? "Too many attempts" : "Unauthorized" }, id: null });
  return false;
}

const mcpJson = express.json({ limit: "2mb" });
for (const path of ["/mcp", "/mcp/:token"]) {
  app.post(path, mcpJson, (req, res) => {
    if (mcpAuth(req, res)) void handleMcp(req, res);
  });
  app.all(path, (req, res) => {
    if (!mcpAuth(req, res)) return;
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
  });
}

// ---- Battery reports --------------------------------------------------------
// Safari can't read the battery, so an iPhone or iPad sends it from Shortcuts.

app.post(
  "/api/eye-battery",
  (req, res, next) => {
    const result = authorize(req, bearerOf(req));
    if (result === "ok") return next();
    res.status(result === "locked" ? 429 : 401).json({ error: result === "locked" ? "Too many attempts" : "Unauthorized" });
  },
  express.json({ limit: "2kb" }),
  (req, res) => {
    const { camera, level } = (req.body ?? {}) as { camera?: unknown; level?: unknown };
    // Shortcuts may send the level as text, with or without a percent sign.
    const percent = level === undefined || level === null || level === "" ? NaN : Number(String(level).replace(/\s*%$/, ""));
    try {
      res.json({ ok: true, warned: guard.battery(String(camera ?? ""), percent) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  },
);

// ---- Web UI ---------------------------------------------------------------
// The page itself holds no data; everything comes over the authenticated
// WebSocket.

const publicDir = fileURLToPath(new URL("../public", import.meta.url));
app.use(
  express.static(publicDir, {
    setHeaders: (res) => res.setHeader("Cache-Control", "no-cache"),
  }),
);

// ---- WebSocket sync -------------------------------------------------------

const http = createServer(app);
const wss = new WebSocketServer({ server: http, path: "/ws", maxPayload: 10 * 1024 * 1024 });
const clients = new Set<WebSocket>();
const AUTH_TIMEOUT_MS = 5000;

function stateMessage(): string {
  return JSON.stringify({
    type: "state",
    board: board.snapshot,
    cameras: cameras.list().map((c) => c.name),
    watches: watches.forBoards(),
    lowTokenReady: !!describe,
    serverNow: Date.now(),
    timeZone: KITCHEN_TZ,
  });
}

function sendAll(msg: string): void {
  for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(msg);
}

function broadcast(): void {
  sendAll(stateMessage());
}

function closePanels(): void {
  sendAll(JSON.stringify({ type: "closePanels" }));
}

board.on("change", broadcast);
cameras.onChange = broadcast;
watches.on("change", broadcast);

// Screens reconnect when these stop arriving, so a silently dead connection
// can't leave a board showing old timers.
setInterval(() => sendAll(JSON.stringify({ type: "heartbeat" })), 10_000);

type Action =
  | { action: "done"; step: string }
  | { action: "reopen"; step: string }
  | { action: "undo" }
  | { action: "addTimer"; label: string; seconds: number }
  | { action: "adjustTimer"; timer: string; seconds: number }
  | { action: "dismissTimer"; timer: string }
  | { action: "cancelTimer"; timer: string }
  | { action: "nextTimer"; timer: string }
  | { action: "ackAlert"; alert: string }
  | { action: "shiftPlan"; minutes: number }
  | { action: "dismissNotice"; notice: string }
  | { action: "logTemp"; temp: string; value: number }
  | { action: "clearTemp"; temp: string }
  | { action: "extendTimer"; timer: string; seconds?: number }
  | { action: "extendWatch"; watch: string; seconds?: number }
  | { action: "stopWatch"; watch: string }
  | { action: "pick"; path: string; title: string }
  | { action: "unpick" }
  | { action: "lowToken"; on: boolean }
  | { action: "have"; kind: string; item: string; have: boolean };

/** Undefined means "the same again". */
function extraSeconds(value: unknown): number | undefined {
  const sec = Number(value);
  return sec >= 1 && sec <= 4 * 3600 ? sec : undefined;
}

function applyAction(a: Action): void {
  switch (a.action) {
    case "done":
      board.setDone(String(a.step), true);
      break;
    case "reopen":
      board.setDone(String(a.step), false);
      break;
    case "undo":
      board.undoLast();
      break;
    case "addTimer": {
      const sec = Number(a.seconds);
      if (sec >= 1 && sec <= 24 * 3600) board.addTimer(String(a.label ?? ""), sec);
      break;
    }
    case "adjustTimer":
      board.adjustTimer(String(a.timer), Number(a.seconds) || 0);
      break;
    case "dismissTimer":
      board.dismissTimer(String(a.timer));
      break;
    case "cancelTimer":
      board.cancelTimer(String(a.timer));
      break;
    case "nextTimer":
      board.nextTimer(String(a.timer), "board");
      break;
    case "ackAlert":
      board.acknowledge(String(a.alert), "board");
      break;
    case "shiftPlan": {
      const minutes = Number(a.minutes);
      // Two screens can tap at once: the second finds the plan already moved.
      if (minutes >= 1 && minutes <= 600 && board.behind() > ON_TIME_MS) board.shiftPlan(minutes);
      break;
    }
    case "dismissNotice":
      board.dismissNotices(String(a.notice));
      break;
    case "logTemp":
      board.logTemp(String(a.temp), Number(a.value));
      break;
    case "clearTemp":
      board.clearTemp(String(a.temp));
      break;
    case "extendTimer":
      board.extendTimer(String(a.timer), extraSeconds(a.seconds));
      break;
    case "extendWatch":
      watches.extend(String(a.watch), "board", extraSeconds(a.seconds));
      break;
    case "stopWatch":
      watches.stop(String(a.watch), "board");
      break;
    case "pick":
      board.pick(String(a.path ?? ""), String(a.title ?? ""));
      break;
    case "have":
      board.setHave(a.kind === "tools" ? "tools" : "ingredients", String(a.item), !!a.have);
      break;
    case "lowToken":
      if (describe || !a.on) board.setLowToken(!!a.on);
      break;
    case "unpick":
      board.unpick();
      break;
  }
}

/** Recipe browser requests from the board. Replies go to the asking screen only. */
async function recipeRequest(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
  const reply = (m: object) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(m));
  if (!recipes) {
    reply({ type: "recipeError", message: "No recipes repo is set up (RECIPES_REPO)." });
    return;
  }
  try {
    if (msg.type === "listRecipes") {
      reply({ type: "recipes", list: await recipes.catalog() });
    } else {
      const r = await recipes.get(String(msg.path ?? ""));
      reply({ type: "recipe", path: r.path, content: r.content });
    }
  } catch (err) {
    reply({ type: "recipeError", message: err instanceof Error ? err.message : String(err) });
  }
}

wss.on("connection", (ws, req) => {
  // First of all, because a broken frame raises an error even on a refused
  // connection, and an error nobody listens for stops the whole server. The
  // socket closes itself, so there is nothing else to do.
  ws.on("error", (err) => console.warn("WebSocket error:", err.message));
  // The key comes in the first message, not in the address, which ends up in
  // proxy logs. Until then this connection gets nothing. No key
  // is not a wrong key: with its own code, a page on a bad connection, or one
  // loaded before an update, keeps its key and retries.
  const timeout = setTimeout(() => ws.close(4008, "Sign-in timed out"), AUTH_TIMEOUT_MS);
  ws.once("close", () => clearTimeout(timeout));
  ws.once("message", (raw) => {
    clearTimeout(timeout);
    if (ws.readyState !== ws.OPEN) return;
    const key = keyFrom(raw.toString());
    if (key === undefined) return ws.close(4008, "Sign in first");
    const result = authorize(req, key);
    if (result === "ok") serve(ws);
    else ws.close(result === "locked" ? 4029 : 4001, result === "locked" ? "Too many attempts" : "Unauthorized");
  });
});

function keyFrom(raw: string): unknown {
  try {
    const msg = JSON.parse(raw) as { type?: unknown; token?: unknown } | null;
    return msg?.type === "auth" ? msg.token : undefined;
  } catch {
    return undefined;
  }
}

/** A signed-in screen or eye. */
function serve(ws: WebSocket): void {
  let eyeId: string | undefined;
  let eyeName = "";
  let alive = true;
  ws.on("pong", () => (alive = true));
  const ping = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 20_000);

  clients.add(ws);
  ws.send(stateMessage());

  ws.on("message", (raw) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    try {
      switch (msg.type) {
        case "action":
          applyAction(msg as unknown as Action);
          break;
        case "becomeEye": {
          if (eyeId) cameras.unregister(eyeId, true);
          const eye = cameras.register(ws, String(msg.name ?? ""), typeof msg.device === "string" ? msg.device : undefined);
          eyeId = eye.id;
          eyeName = eye.name;
          ws.send(JSON.stringify({ type: "eye", name: eye.name }));
          break;
        }
        case "renameEye":
          if (eyeId) {
            const name = cameras.rename(eyeId, String(msg.name ?? ""));
            eyeName = name ?? eyeName;
            ws.send(JSON.stringify({ type: "eye", name }));
          }
          break;
        case "stopEye":
          if (eyeId) cameras.unregister(eyeId, true);
          eyeId = undefined;
          break;
        case "battery":
          if (eyeId) guard.battery(eyeName, Number(msg.level), !!msg.charging);
          break;
        case "frame":
          if (eyeId) cameras.deliver(eyeId, msg);
          break;
        // The last photo a watch took, for the screen that asks. Only the latest exists, in memory.
        case "getWatchPhoto": {
          const id = String(msg.watch ?? "");
          const photo = watches.latestPhoto(id);
          if (photo) {
            const data = `data:${photo.mimeType};base64,${photo.small ?? photo.data}`;
            ws.send(JSON.stringify({ type: "watchPhoto", watch: id, at: photo.capturedAt, data }));
          }
          break;
        }
        case "listRecipes":
        case "getRecipe":
          void recipeRequest(ws, msg);
          break;
      }
    } catch (err) {
      ws.send(JSON.stringify({ type: "error", message: err instanceof Error ? err.message : String(err) }));
    }
  });

  ws.on("close", () => {
    clearInterval(ping);
    clients.delete(ws);
    if (eyeId) cameras.unregister(eyeId, false);
  });
}

new Alarms(board, notify).start();
watches.run();
guard.run();

http.listen(PORT, () => {
  console.log(`Sous listening on :${PORT}`);
  if (PUBLIC_URL) console.log(`Board: ${PUBLIC_URL}`);
  if (!recipes) console.log("RECIPES_REPO not set: recipe tools are disabled.");
  if (!notify) console.log("NOTIFY_URL not set: no phone pushes when a timer ends.");
  if (vision.missingKey) console.log(`${vision.missingKey} not set: the camera watcher is off.`);
  if (vision.check) {
    // Find a bad key or model now, not in the middle of cooking.
    tryChecker(vision.check).then(
      (r) => console.log(`Camera watcher ready: ${vision.model} said "${r.sees}" (${r.verdict})`),
      (err) => console.error(`Camera watcher NOT working with ${vision.model}:`, err instanceof Error ? err.message : err),
    );
  }
});
