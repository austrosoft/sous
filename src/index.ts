import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { WebSocketServer, type WebSocket } from "ws";
import { Board } from "./board.js";
import { Cameras } from "./cameras.js";
import { createMcpServer } from "./mcp.js";
import { RecipeStore } from "./recipes.js";

const env = process.env;
const PORT = Number(env.PORT ?? 3000);
const TOKEN = env.SOUS_TOKEN ?? "";
if (TOKEN.length < 16) {
  console.error("SOUS_TOKEN must be set to a random string of at least 16 characters. See .env.example.");
  process.exit(1);
}
const PUBLIC_URL =
  env.PUBLIC_URL?.replace(/\/+$/, "") ?? (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : undefined);

const board = new Board(env.DATA_DIR ? join(env.DATA_DIR, "board.json") : undefined);
const cameras = new Cameras();
const recipes = env.RECIPES_REPO
  ? new RecipeStore({
      repo: env.RECIPES_REPO,
      token: env.GITHUB_TOKEN || undefined,
      branch: env.RECIPES_BRANCH || undefined,
      wipDir: env.RECIPES_WIP_DIR || "wip",
    })
  : undefined;

function tokenOk(candidate: unknown): boolean {
  if (typeof candidate !== "string") return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

// ---- MCP (stateless Streamable HTTP) --------------------------------------
// The Claude app's custom connectors take a URL, so the token can ride in the
// path: https://host/mcp/<token>. A Bearer header on /mcp also works.

async function handleMcp(req: Request, res: Response) {
  const server = createMcpServer({ board, cameras, recipes, publicUrl: PUBLIC_URL });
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

function mcpAuth(req: Request, res: Response): boolean {
  const header = req.headers.authorization;
  const bearer = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
  if (tokenOk(req.params.token) || tokenOk(bearer)) return true;
  res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized" }, id: null });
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

function stateMessage(): string {
  return JSON.stringify({
    type: "state",
    board: board.snapshot,
    cameras: cameras.list().map((c) => c.name),
    serverNow: Date.now(),
  });
}

function broadcast(): void {
  const msg = stateMessage();
  for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(msg);
}

board.on("change", broadcast);
cameras.onChange = broadcast;

type Action =
  | { action: "done"; step: string }
  | { action: "reopen"; step: string }
  | { action: "undo" }
  | { action: "addTimer"; label: string; seconds: number }
  | { action: "adjustTimer"; timer: string; seconds: number }
  | { action: "dismissTimer"; timer: string }
  | { action: "cancelTimer"; timer: string };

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
  }
}

wss.on("connection", (ws, req) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!tokenOk(url.searchParams.get("token"))) {
    ws.close(4001, "Unauthorized");
    return;
  }
  let eyeId: string | undefined;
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
          if (eyeId) cameras.unregister(eyeId);
          const eye = cameras.register(ws, String(msg.name ?? ""));
          eyeId = eye.id;
          ws.send(JSON.stringify({ type: "eye", name: eye.name }));
          break;
        }
        case "renameEye":
          if (eyeId) {
            const name = cameras.rename(eyeId, String(msg.name ?? ""));
            ws.send(JSON.stringify({ type: "eye", name }));
          }
          break;
        case "stopEye":
          if (eyeId) cameras.unregister(eyeId);
          eyeId = undefined;
          break;
        case "frame":
          if (eyeId) cameras.deliver(eyeId, msg);
          break;
      }
    } catch (err) {
      ws.send(JSON.stringify({ type: "error", message: err instanceof Error ? err.message : String(err) }));
    }
  });

  ws.on("close", () => {
    clearInterval(ping);
    clients.delete(ws);
    if (eyeId) cameras.unregister(eyeId);
  });
});

http.listen(PORT, () => {
  console.log(`Sous listening on :${PORT}`);
  if (PUBLIC_URL) console.log(`Board: ${PUBLIC_URL}`);
  if (!recipes) console.log("RECIPES_REPO not set: recipe tools are disabled.");
});
