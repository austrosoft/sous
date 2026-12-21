import type { ItemInput } from "./board.js";

/**
 * Pull the ingredient and tool lists out of a free-form Markdown recipe, so a
 * recipe from the repo lands on the board complete even if Claude leaves them
 * out. Best effort: recipes have no fixed format, so this only reads sections
 * that are clearly lists ("## Ingredients", "## Shopping list", "## Tools",
 * "**Equipment:** a, b, c").
 */
export function extractItems(markdown: string): { ingredients: ItemInput[]; tools: ItemInput[] } {
  const ingredients: ItemInput[] = [];
  const tools: ItemInput[] = [];
  let mode: "ingredients" | "tools" | null = null;
  let sectionLevel = 0;
  let group: string | undefined;

  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = clean(heading[2]);
      if (mode && level > sectionLevel) {
        group = title; // a sub-heading inside an ingredients section
        continue;
      }
      group = undefined;
      sectionLevel = level;
      mode = INGREDIENTS.test(title) ? "ingredients" : TOOLS.test(title) && !/quirk|note/i.test(title) ? "tools" : null;
      continue;
    }

    // "**Equipment:** pan, tray, probe" anywhere in the recipe.
    const inline = /^\*\*\s*(equipment|tools?|you(?:'|’)ll need)\s*:?\s*\*\*\s*:?\s*(.+)$/i.exec(line);
    if (inline) {
      for (const t of splitList(inline[2])) tools.push({ text: t });
      continue;
    }
    if (!mode) continue;

    // "**Duck**" or "**Duck:**" on its own line starts a group.
    const bold = /^\*\*([^*]+?):?\*\*:?$/.exec(line);
    if (bold) {
      group = clean(bold[1]);
      continue;
    }
    const item = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (item) {
      const text = clean(item[1]);
      if (!text) continue;
      (mode === "tools" ? tools : ingredients).push(group && mode === "ingredients" ? { text, group } : { text });
    }
  }
  return { ingredients: ingredients.slice(0, 80), tools: dedupe(tools).slice(0, 40) };
}

const INGREDIENTS = /ingredient|zutaten|shopping list|einkauf|what you need|you(?:'|’)ll need/i;
const TOOLS = /tools|equipment|gear|utensil/i;

function clean(s: string): string {
  return s
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // links
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|\s)[*_](\S[^*_]*?)[*_](?=\s|$|[.,;:])/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
}

/** Split "a, b (c, d), e." on commas outside brackets. */
function splitList(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if ((ch === "," || ch === ";") && !depth) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out
    .map((x) => clean(x).replace(/\.$/, "").replace(/^(and|or)\s+/i, ""))
    .filter(Boolean)
    .map((x) => x[0].toUpperCase() + x.slice(1));
}

function dedupe(items: ItemInput[]): ItemInput[] {
  const seen = new Set<string>();
  return items.filter((i) => {
    const k = i.text.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
