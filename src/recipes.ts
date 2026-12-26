/**
 * Recipes live as Markdown files in a GitHub repository. Finished recipes sit
 * anywhere in the repo; drafts Claude is still working on go in a
 * work-in-progress folder (default "wip/") until they are promoted.
 */

export interface RecipeConfig {
  repo: string; // "owner/name"
  token?: string;
  branch?: string;
  wipDir: string;
}

export interface RecipeEntry {
  path: string;
  title: string;
  wip: boolean;
}

export interface CatalogEntry extends RecipeEntry {
  /** From the README's recipe table, when the recipe is listed there. */
  lastMade?: string;
  /** Epoch ms of lastMade, for sorting. */
  lastMadeAt?: number;
  verdict?: string;
}

interface TreeItem {
  path: string;
  type: string;
  sha: string;
}

const API = "https://api.github.com";
const TIMEOUT_MS = 15_000;
const MAX_CACHED = 500;

export class RecipeStore {
  /** File contents by blob sha; blobs are immutable so this never goes stale. Oldest first. */
  private blobCache = new Map<string, string>();

  constructor(private readonly cfg: RecipeConfig) {}

  get wipDir(): string {
    return this.cfg.wipDir.replace(/^\/+|\/+$/g, "");
  }

  private async gh(path: string, init: RequestInit = {}): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "sous",
    };
    if (this.cfg.token) headers.Authorization = `Bearer ${this.cfg.token}`;
    if (init.body) headers["Content-Type"] = "application/json";
    return fetch(`${API}${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers as object) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((err) => {
      throw err?.name === "TimeoutError" ? new Error("GitHub took too long to answer. Try again in a moment.") : err;
    });
  }

  private async ghJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.gh(path, init);
    if (!res.ok) {
      const body = await res.text();
      if (res.status === 404 || res.status === 401) {
        throw new Error(
          `GitHub returned ${res.status} for ${this.cfg.repo}. Check RECIPES_REPO and that GITHUB_TOKEN can read it.`,
        );
      }
      throw new Error(`GitHub ${res.status}: ${body.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  private async branch(): Promise<string> {
    if (this.cfg.branch) return this.cfg.branch;
    const repo = await this.ghJson<{ default_branch: string }>(`/repos/${this.cfg.repo}`);
    this.cfg.branch = repo.default_branch;
    return repo.default_branch;
  }

  private async fullTree(): Promise<TreeItem[]> {
    const branch = await this.branch();
    const tree = await this.ghJson<{ tree: TreeItem[] }>(
      `/repos/${this.cfg.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    );
    return tree.tree.filter((t) => t.type === "blob" && t.path.toLowerCase().endsWith(".md"));
  }

  private async tree(): Promise<TreeItem[]> {
    return (await this.fullTree()).filter((t) => !/(^|\/)readme\.md$/i.test(t.path));
  }

  private async blob(sha: string): Promise<string> {
    const cached = this.blobCache.get(sha);
    if (cached !== undefined) return cached;
    const blob = await this.ghJson<{ content: string; encoding: string }>(`/repos/${this.cfg.repo}/git/blobs/${sha}`);
    const text = Buffer.from(blob.content, blob.encoding === "base64" ? "base64" : "utf8").toString("utf8");
    if (this.blobCache.size >= MAX_CACHED) this.blobCache.delete(this.blobCache.keys().next().value!);
    this.blobCache.set(sha, text);
    return text;
  }

  private isWip(path: string): boolean {
    return path.startsWith(`${this.wipDir}/`);
  }

  /** List recipes, optionally filtered by a loose search over titles, paths and text. */
  async list(query?: string): Promise<RecipeEntry[]> {
    const items = await this.tree();
    const files = await Promise.all(
      items.map(async (item) => {
        const text = await this.blob(item.sha);
        return { item, text, title: titleOf(text, item.path) };
      }),
    );
    let results = files;
    if (query?.trim()) {
      results = files
        .map((f) => ({ ...f, score: score(query, f.title, f.item.path, f.text) }))
        .filter((f) => f.score > 0)
        .sort((a, b) => b.score - a.score);
    }
    return results.map((f) => ({ path: f.item.path, title: f.title, wip: this.isWip(f.item.path) }));
  }

  /**
   * Everything the board's recipe browser shows: drafts first, then recipes
   * by when they were last made (from the README's table), newest first.
   */
  async catalog(): Promise<CatalogEntry[]> {
    const [list, all] = await Promise.all([this.list(), this.fullTree()]);
    const readme = all.find((t) => /^readme\.md$/i.test(t.path));
    const rows = readme ? readmeRows(await this.blob(readme.sha)) : new Map<string, ReadmeRow>();
    const entries: CatalogEntry[] = list.map((r) => {
      const row = rows.get(r.path);
      const at = row?.lastMade ? Date.parse(row.lastMade) : NaN;
      return {
        ...r,
        ...(row?.lastMade ? { lastMade: row.lastMade } : {}),
        ...(Number.isFinite(at) ? { lastMadeAt: at } : {}),
        ...(row?.verdict ? { verdict: row.verdict } : {}),
      };
    });
    return entries.sort(
      (a, b) =>
        Number(b.wip) - Number(a.wip) ||
        (b.lastMadeAt ?? -Infinity) - (a.lastMadeAt ?? -Infinity) ||
        a.title.localeCompare(b.title),
    );
  }

  async get(path: string): Promise<{ path: string; content: string; sha: string }> {
    const clean = normalisePath(path);
    const items = await this.tree();
    const item =
      items.find((i) => i.path === clean) ??
      items.find((i) => i.path === `${clean}.md`) ??
      items.find((i) => i.path === `${this.wipDir}/${clean}`) ??
      items.find((i) => i.path === `${this.wipDir}/${clean}.md`);
    if (!item) throw new Error(`No recipe at "${path}". Use list_recipes to find the path.`);
    return { path: item.path, content: await this.blob(item.sha), sha: item.sha };
  }

  private async currentSha(path: string): Promise<string | undefined> {
    const branch = await this.branch();
    const res = await this.gh(`/repos/${this.cfg.repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`);
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { sha?: string };
    return body.sha;
  }

  /** Create or update a file and commit it. Returns the commit URL. */
  async save(path: string, content: string, message: string): Promise<{ path: string; commitUrl: string }> {
    const clean = recipePath(path);
    const branch = await this.branch();
    const sha = await this.currentSha(clean);
    const res = await this.ghJson<{ commit: { html_url: string } }>(
      `/repos/${this.cfg.repo}/contents/${encodePath(clean)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          message,
          content: Buffer.from(content, "utf8").toString("base64"),
          branch,
          ...(sha ? { sha } : {}),
        }),
      },
    );
    return { path: clean, commitUrl: res.commit.html_url };
  }

  async remove(path: string, message: string): Promise<void> {
    const clean = recipePath(path);
    const branch = await this.branch();
    const sha = await this.currentSha(clean);
    if (!sha) return;
    await this.ghJson(`/repos/${this.cfg.repo}/contents/${encodePath(clean)}`, {
      method: "DELETE",
      body: JSON.stringify({ message, sha, branch }),
    });
  }

  /** Move a draft out of the WIP folder. Two commits: add new file, delete draft. */
  async promote(wipPath: string, targetPath?: string): Promise<{ path: string; commitUrl: string }> {
    const draft = await this.get(wipPath);
    if (!this.isWip(draft.path)) throw new Error(`${draft.path} is not in ${this.wipDir}/.`);
    const target = normalisePath(targetPath ?? draft.path.slice(this.wipDir.length + 1));
    if (this.isWip(target)) throw new Error("The target path must be outside the WIP folder.");
    const saved = await this.save(target, draft.content, `Add ${target} (promoted from ${draft.path})`);
    await this.remove(draft.path, `Remove draft ${draft.path} (promoted to ${target})`);
    return saved;
  }
}

interface ReadmeRow {
  lastMade?: string;
  verdict?: string;
}

/**
 * Reads rows like `| [Taco bowl](taco-bowl.md) | 5 Dec 2026 | Very good |`
 * from the README, keyed by the linked file path.
 */
export function readmeRows(text: string): Map<string, ReadmeRow> {
  const rows = new Map<string, ReadmeRow>();
  for (const line of text.split("\n")) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    const link = /\]\(([^)]+\.md)\)/i.exec(cells[0] ?? "");
    if (!link) continue;
    const clean = (c?: string) => (c && c !== "–" && c !== "-" ? c : undefined);
    rows.set(link[1].replace(/^\.\//, ""), { lastMade: clean(cells[1]), verdict: clean(cells[2]) });
  }
  return rows;
}

export function normalisePath(path: string): string {
  const clean = path.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean || clean.split("/").some((part) => part === ".." || part === "." || part === "")) {
    throw new Error(`Invalid path "${path}".`);
  }
  return clean;
}

/** A path that recipes may be written to: never the README, and nothing hidden such as .github/. */
export function recipePath(path: string): string {
  const clean = normalisePath(path);
  if (!clean.toLowerCase().endsWith(".md")) throw new Error("Recipe paths must end in .md");
  if (/(^|\/)readme\.md$/i.test(clean)) throw new Error("The README is not a recipe, so it can't be changed from here.");
  if (clean.split("/").some((part) => part.startsWith("."))) throw new Error(`Recipes can't go in hidden files or folders ("${clean}").`);
  return clean;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export function titleOf(text: string, path: string): string {
  const heading = /^#\s+(.+)$/m.exec(text);
  if (heading) return heading[1].trim();
  return path.replace(/^.*\//, "").replace(/\.md$/i, "").replace(/[-_]+/g, " ");
}

function fold(s: string): string {
  // NFD strips most accents; a few letters (ł, ø, ß…) have no decomposition.
  return s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/ł/g, "l")
    .replace(/ø/g, "o")
    .replace(/ß/g, "ss")
    .replace(/đ/g, "d");
}

/**
 * Loose match: each query word scores if it (or its first 4+ letters) appears
 * in the title, path or body. Title hits weigh most.
 */
export function score(query: string, title: string, path: string, body: string): number {
  const t = fold(title);
  const p = fold(path).replace(/[-_/]/g, " ");
  const b = fold(body);
  let total = 0;
  for (const word of fold(query).split(/\W+/).filter((w) => w.length > 1)) {
    const stem = word.length > 5 ? word.slice(0, Math.max(4, word.length - 2)) : word;
    if (t.includes(stem)) total += 5;
    else if (p.includes(stem)) total += 3;
    else if (b.includes(stem)) total += 1;
    else return 0; // every word has to appear somewhere
  }
  return total;
}
