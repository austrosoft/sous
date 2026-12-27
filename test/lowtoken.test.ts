import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Board } from "../src/board.ts";
import { createMcpServer } from "../src/mcp.ts";
import { Store } from "../src/store.ts";
import type { Describer } from "../src/vision.ts";
import { Watches } from "../src/watches.ts";

async function setup(describe?: Describer) {
  const store = new Store();
  const board = new Board(undefined, store);
  const frame = { data: "AAAA", mimeType: "image/jpeg", width: 4, height: 3, capturedAt: Date.now(), camera: "Stove" };
  const cameras = { capture: async () => frame, resolveEye: () => ({ name: "Stove" }) } as never;
  const server = createMcpServer({ board, cameras, watches: new Watches(board, cameras, store), describe });
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args = {}) => (await client.callTool({ name, arguments: args })) as { content: any[]; isError?: boolean };
  return { board, call };
}

test("low token mode answers the question in words, and Claude can still see the photo", async () => {
  const asked: (string | undefined)[] = [];
  const { board, call } = await setup(async (photo, question) => {
    asked.push(question);
    assert.equal(photo.data, "AAAA");
    return "Pale onions.";
  });
  assert.equal((await call("look")).content[0].type, "image");

  await call("low_token_mode", { on: true });
  const words = await call("look", { question: "Golden yet?" });
  assert.deepEqual(asked, ["Golden yet?"]);
  assert.deepEqual(words.content.map((c) => c.type), ["text"]);
  assert.match(words.content[0].text, /not seen the photo\. From Stove[\s\S]*Pale onions\./);
  assert.equal((await call("look", { answer_as: "photo" })).content[0].type, "image");

  board.clear();
  assert.equal(board.lowToken, true);
  assert.match((await call("get_board")).content[0].text, /Low token mode is on/);

  await call("low_token_mode", { on: false });
  assert.equal((await call("look")).content[0].type, "image");
  assert.equal((await call("look", { answer_as: "text" })).content[0].type, "text");
});

test("without Gemini there is no low token mode, and a failed description says how to go on", async () => {
  const plain = await setup();
  assert.match((await plain.call("low_token_mode", { on: true })).content[0].text, /GEMINI_API_KEY/);
  assert.equal(plain.board.lowToken, false);
  const broken = await setup(async () => {
    throw new Error("Gemini answered 503");
  });
  const res = await broken.call("look", { answer_as: "text" });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /answer_as photo/);
});
