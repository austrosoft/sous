import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { RecipeStore, recipePath } from "../src/recipes.js";
import { Cameras } from "../src/cameras.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("recipes can't be written over the README or into hidden folders", async () => {
  assert.equal(recipePath("wip/duck.md"), "wip/duck.md");
  for (const path of ["README.md", "wip/readme.md", ".github/x.md", "wip/.hidden.md", "../x.md", "notes.txt"]) {
    assert.throws(() => recipePath(path), path);
  }
  globalThis.fetch = () => assert.fail("GitHub must not be asked");
  const store = new RecipeStore({ repo: "a/b", branch: "main", wipDir: "wip" });
  await assert.rejects(store.save("README.md", "x", "m"), /README/);
  await assert.rejects(store.remove(".github/x.md", "m"), /hidden/);
});

test("GitHub requests have a time limit, with a readable error", async () => {
  let signal: AbortSignal | null | undefined;
  globalThis.fetch = async (_url, init) => {
    signal = init?.signal;
    throw new DOMException("timed out", "TimeoutError");
  };
  const store = new RecipeStore({ repo: "a/b", branch: "main", wipDir: "wip" });
  await assert.rejects(store.list(), /GitHub took too long/);
  assert.ok(signal instanceof AbortSignal);
});

test("the recipe cache is capped", async () => {
  let sha = 0;
  globalThis.fetch = async (url) =>
    String(url).includes("/git/trees/")
      ? Response.json({ tree: Array.from({ length: 300 }, () => ({ path: `r${++sha}.md`, type: "blob", sha: `s${sha}` })) })
      : Response.json({ content: "# x", encoding: "utf8" });
  const store = new RecipeStore({ repo: "a/b", branch: "main", wipDir: "wip" });
  await store.list();
  await store.list();
  assert.equal((store as unknown as { blobCache: Map<string, string> }).blobCache.size, 500);
});

test("an eye can only send a JPEG, PNG or WebP", async () => {
  const sent: string[] = [];
  const cameras = new Cameras();
  const eye = cameras.register({ send: (m: string) => sent.push(m) } as never, "Stove");
  const answer = (data: unknown) => {
    const photo = cameras.capture("Stove");
    cameras.deliver(eye.id, { reqId: JSON.parse(sent.at(-1)!).reqId, data });
    return photo;
  };
  assert.equal((await answer("data:image/webp;base64,AAAA")).mimeType, "image/webp");
  for (const bad of ["data:image/svg+xml;base64,AAAA", "data:image/gif;base64,AAAA", "data:image/jpeg;base64,", "AAAA", 5]) {
    await assert.rejects(answer(bad), /not a JPEG, PNG or WebP/);
  }
});
