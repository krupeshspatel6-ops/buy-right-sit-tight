// Builds a chapter markdown file from structured input — the same format as
// chapters/_TEMPLATE.md. Shared by the admin publish route.

import type { EntryKind } from "./entry-source";

export type ChapterFileInput = {
  chapter: number;
  title: string;
  ticker: string;
  company?: string;
  logo?: string;
  domain?: string;
  date: string; // ISO 8601 with offset
  price: number;
  shares: number;
  note?: string;
  proofs?: string[];
  exitTest: string;
  entry?: EntryKind; // how this trade started
  entryNote?: string; // e.g. who was copied
  currency?: string; // native currency (default USD); e.g. "TRY"
  fxAtBuy?: number; // native units per 1 USD at purchase (non-USD only)
  body: string;
};

export function chapterSlug(chapter: number, ticker: string): string {
  const t = ticker.toLowerCase().replace(/[^a-z0-9]/g, "");
  return `${String(chapter).padStart(2, "0")}-${t}`;
}

export type AddOnBuy = { date: string; price: number; shares: number; note?: string; fx?: number };

// Insert an add-on buy into the `buys:` list WITHOUT touching any existing line
// — the original entries stay byte-identical; we only add new indented lines.
export function appendBuyToFile(original: string, buy: AddOnBuy): string {
  const lines = original.split("\n");
  const buysIdx = lines.findIndex((l) => l.trimEnd() === "buys:");
  if (buysIdx === -1) return original;
  // The buys block runs until the next non-indented, non-blank line (proofs:/exitTest:).
  let end = buysIdx + 1;
  while (end < lines.length && (lines[end].startsWith("  ") || lines[end].trim() === "")) end++;
  // Skip back over any trailing blank lines so the entry sits with the others.
  while (end > buysIdx + 1 && lines[end - 1].trim() === "") end--;
  const entry = [
    `  - date: "${buy.date}"`,
    `    price: ${buy.price}`,
    `    shares: ${buy.shares}`,
    ...(buy.fx ? [`    fx: ${buy.fx}`] : []),
    ...(buy.note ? [`    note: ${JSON.stringify(buy.note)}`] : []),
  ];
  lines.splice(end, 0, ...entry);
  return lines.join("\n");
}

// Append a proof-image path to the `proofs:` block WITHOUT touching existing
// lines. If the chapter has no proofs block yet, create one just before the
// exitTest: line (still inside the frontmatter).
export function appendProofToFile(original: string, proofPath: string): string {
  const p = proofPath.trim();
  if (!p) return original;
  const lines = original.split("\n");
  const entry = `  - ${p}`;
  const proofsIdx = lines.findIndex((l) => l.trimEnd() === "proofs:");
  if (proofsIdx !== -1) {
    let end = proofsIdx + 1;
    while (end < lines.length && (lines[end].startsWith("  ") || lines[end].trim() === "")) end++;
    while (end > proofsIdx + 1 && lines[end - 1].trim() === "") end--;
    lines.splice(end, 0, entry);
    return lines.join("\n");
  }
  const exitIdx = lines.findIndex((l) => l.trimStart().startsWith("exitTest:"));
  const closeIdx = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  const insertAt = exitIdx !== -1 ? exitIdx : closeIdx !== -1 ? closeIdx : lines.length;
  lines.splice(insertAt, 0, "proofs:", entry);
  return lines.join("\n");
}

// Append a dated update to the bottom of the record — never edits what's above.
export function appendNoteToFile(original: string, note: string, dateLabel: string): string {
  const block = `\n**${dateLabel}** — ${note.trim()}\n`;
  return `${original.replace(/\s+$/, "")}\n${block}`;
}

export function buildChapterFile(i: ChapterFileInput): string {
  const proofs = (i.proofs ?? []).filter(Boolean);
  return [
    "---",
    `chapter: ${i.chapter}`,
    `title: ${JSON.stringify(i.title || "Untitled")}`,
    `ticker: ${i.ticker.toUpperCase()}`,
    ...(i.company ? [`company: ${JSON.stringify(i.company)}`] : []),
    ...(i.logo ? [`logo: ${JSON.stringify(i.logo)}`] : []),
    ...(i.domain ? [`domain: ${JSON.stringify(i.domain)}`] : []),
    ...(i.entry ? [`entry: ${i.entry}`] : []),
    ...(i.entry === "copycat" && i.entryNote ? [`entryNote: ${JSON.stringify(i.entryNote)}`] : []),
    ...(i.currency && i.currency.toUpperCase() !== "USD"
      ? [`currency: ${i.currency.toUpperCase()}`, ...(i.fxAtBuy ? [`fxAtBuy: ${i.fxAtBuy}`] : [])]
      : []),
    "buys:",
    `  - date: "${i.date}"`,
    `    price: ${i.price}`,
    `    shares: ${i.shares}`,
    ...(i.note ? [`    note: ${JSON.stringify(i.note)}`] : []),
    ...(proofs.length ? ["proofs:", ...proofs.map((p) => `  - ${p}`)] : []),
    `exitTest: ${JSON.stringify(i.exitTest || "TODO: write what would make you sell.")}`,
    "---",
    "",
    i.body.trim() || "TODO: write why you bought this.",
    "",
    "> The record continues below this line — append-only, each entry dated.",
    "> The original text above is never touched. Quarterly checks, splits,",
    "> dividends, and any options hedge on this position go here.",
    "",
  ].join("\n");
}
