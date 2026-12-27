import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { chooseChecker, createDescriber, createGeminiChecker, Gemini, geminiKeys, GeminiUnavailable, tryChecker } from "../src/vision.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const verdict = { sees: "Light gold", verdict: "keep_watching", confidence: "high" };
const answer = (text: string, status = "completed") =>
  Response.json({
    status,
    steps: [{ type: "thought" }, { type: "model_output", content: [{ type: "text", text }] }],
    usage: { total_input_tokens: 10, total_output_tokens: 5 },
  });

/** Answers Gemini calls in turn and keeps what was sent. */
function fakeGemini(...answers: Response[]) {
  const sent: { headers: Record<string, string>; body: any }[] = [];
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    sent.push({ headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    return answers.shift()!;
  }) as typeof fetch;
  return { sent, check: createGeminiChecker(new Gemini([{ name: "A", key: "k" }], 0), "gemini-4-hydrogen") };
}

const photo = (data: string) => ({ data, mimeType: "image/jpeg" });
const input = { camera: "Stove", brief: "Onions", doneWhen: "golden", warnWhen: "black", elapsedSec: 90 };

test("Gemini gets the photos in order, the new one in detail, and nothing is stored", async () => {
  const { sent, check } = fakeGemini(answer(JSON.stringify(verdict)));
  assert.deepEqual(await check({ ...input, first: photo("a"), previous: photo("b"), current: photo("c") }), verdict);
  const { headers, body } = sent[0];
  assert.equal(headers["x-goog-api-key"], "k");
  assert.equal(body.store, false);
  const images = body.input.filter((p: any) => p.type === "image");
  assert.deepEqual(images.map((p: any) => [p.data, p.resolution]), [["a", "medium"], ["b", "medium"], ["c", "high"]]);
  assert.match(body.input.at(-1).text, /Done when: golden\nWarn when: black\nTime since the first photo: 1 min 30 s/);
  assert.deepEqual(body.response_format.schema.required, ["sees", "verdict", "confidence"]);
});

test("a busy Gemini is asked once more", async () => {
  const { sent, check } = fakeGemini(new Response("busy", { status: 503 }), answer(JSON.stringify(verdict)));
  assert.equal((await tryChecker(check)).sees, "Light gold");
  assert.equal(sent.length, 2);
});

test("a refused key, a cut-off answer or a made-up verdict is a failed check", async () => {
  await assert.rejects(tryChecker(fakeGemini(new Response("API key not valid", { status: 400 })).check), /doesn't accept the key/);
  await assert.rejects(tryChecker(fakeGemini(answer("{", "incomplete")).check), /incomplete/);
  await assert.rejects(tryChecker(fakeGemini(answer(JSON.stringify({ ...verdict, verdict: "burnt" }))).check));
});

test("Gemini is used when its key is set, Claude when asked for or the only key", () => {
  const both = { GEMINI_API_KEY: "g", ANTHROPIC_API_KEY: "a" };
  assert.equal(chooseChecker(both).model, "gemini-4-hydrogen");
  assert.equal(chooseChecker({ ANTHROPIC_API_KEY: "a" }).model, "claude-opus-5-6");
  assert.ok(chooseChecker({ ...both, SOUS_VISION_MODEL: "claude-haiku-5-5" }).check);
  assert.equal(chooseChecker({ GEMINI_API_KEY: "g", SOUS_VISION_MODEL: "claude-haiku-5-5" }).missingKey, "ANTHROPIC_API_KEY");
  assert.equal(chooseChecker({}).missingKey, "GEMINI_API_KEY");
  assert.equal(chooseChecker({}).check, undefined);
});

test("a description sends one photo with the question, and stores nothing", async () => {
  const { sent } = fakeGemini(answer(" Pale onions. "));
  const describe = createDescriber(new Gemini([{ name: "A", key: "k" }]), "gemini-helium");
  assert.equal(await describe(photo("a"), "Golden yet?"), "Pale onions.");
  const { body } = sent[0];
  assert.equal(body.store, false);
  assert.deepEqual(body.input.map((p: any) => p.text ?? p.data), ["a", "Golden yet?"]);
});

test("the primary key goes first, and the other takes over when it is out of credits or removed", async () => {
  const env = { GEMINI_API_KEY: "old", GEMINI_API_KEY_PRIMARY: "new" };
  assert.deepEqual(geminiKeys(env).map((k) => k.key), ["new", "old"]);
  assert.deepEqual(geminiKeys({ GEMINI_API_KEY: "old" }).map((k) => k.key), ["old"]);
  assert.ok(chooseChecker({ GEMINI_API_KEY_PRIMARY: "new" }).check);

  const broke = () => new Response("Your prepayment credits are depleted.", { status: 402 });
  const { sent } = fakeGemini(answer("one"), broke(), answer("two"), broke(), broke(), broke(), broke(), answer("three"));
  const gemini = new Gemini(geminiKeys(env), 0);
  const problems: (string | undefined)[] = [];
  gemini.onProblem = (p) => problems.push(p);
  const ask = () => gemini.ask("m", "test", {});
  assert.equal(await ask(), "one");
  assert.equal(await ask(), "two");
  assert.deepEqual(problems, []);
  await assert.rejects(ask(), GeminiUnavailable);
  await assert.rejects(ask(), /out of credits/);
  assert.deepEqual(problems, ["Gemini is out of credits"]);
  assert.equal(await ask(), "three");
  assert.deepEqual(problems, ["Gemini is out of credits", undefined]);
  assert.deepEqual(sent.map((s) => s.headers["x-goog-api-key"]), ["new", "new", "old", "new", "old", "new", "old", "new"]);
});
