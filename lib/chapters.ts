import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { isEntryKind, type EntryKind } from "./entry-source";

export type Buy = {
  date: string; // ISO timestamp of the actual fill
  price: number;
  shares: number;
  note?: string;
  fx?: number; // native units per 1 USD at THIS buy (multi-buy foreign positions)
};

export type Sell = {
  date: string;
  price: number;
  note?: string;
};

export type Chapter = {
  slug: string;
  chapter: number;
  title: string;
  ticker: string;
  company?: string;
  logo?: string; // explicit logo image URL or /logos/x.png path
  domain?: string; // company domain, used for an auto logo fallback
  status: "open" | "closed";
  buys: Buy[];
  sell?: Sell;
  exitTest: string;
  proofs: string[]; // paths under /public — broker fill screenshots / statement excerpts
  entry?: EntryKind; // how the trade started: code signal / copycat / manual
  entryNote?: string; // refines a copycat ("Pabrai") or adds a short qualifier
  currency: string; // native trading currency, e.g. "USD" (default) or "TRY"
  fxAtBuy?: number; // for non-USD: native units per 1 USD at purchase (e.g. 50.62 TRY/USD)
  body: string;
};

const CHAPTERS_DIR = path.join(process.cwd(), "chapters");

// The first chapters were published BEFORE the entry-source field existed. We
// never edit a published, blockchain-stamped file — so their entry source lives
// here as read-only metadata, applied only when the file itself doesn't declare
// one. Every chapter published from now on carries `entry:` in its own sealed
// frontmatter, so this map does not grow.
const LEGACY_ENTRY: Record<string, { kind: EntryKind; note?: string }> = {
  "01-kspi": { kind: "copycat", note: "Pabrai" },
  "02-brkb": { kind: "code" },
  "03-msft": { kind: "code" },
};

// YAML parses ISO timestamps into Date objects; normalize back to strings.
function isoString(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

// Files starting with "_" (templates) or "00-" (preface) are not stock chapters.
function isChapterFile(f: string): boolean {
  return f.endsWith(".md") && !f.startsWith("_") && !f.startsWith("00-");
}

export function loadChapters(): Chapter[] {
  if (!fs.existsSync(CHAPTERS_DIR)) return [];
  const chapters = fs
    .readdirSync(CHAPTERS_DIR)
    .filter(isChapterFile)
    .map((file) => {
      const raw = fs.readFileSync(path.join(CHAPTERS_DIR, file), "utf8");
      const { data, content } = matter(raw);
      const slug = file.replace(/\.md$/, "");
      const legacy = LEGACY_ENTRY[slug];
      const entry: EntryKind | undefined = isEntryKind(data.entry) ? data.entry : legacy?.kind;
      const entryNote = data.entryNote ? String(data.entryNote) : legacy?.note;
      const c: Chapter = {
        slug,
        chapter: Number(data.chapter),
        title: String(data.title ?? ""),
        ticker: String(data.ticker ?? "").toUpperCase(),
        company: data.company ? String(data.company) : undefined,
        logo: data.logo ? String(data.logo) : undefined,
        domain: data.domain ? String(data.domain) : undefined,
        proofs: ((data.proofs ?? []) as unknown[]).map(String),
        status: data.sell ? "closed" : "open",
        buys: ((data.buys ?? []) as Buy[]).map((b) => ({
          ...b,
          date: isoString(b.date),
        })),
        sell: data.sell
          ? { ...(data.sell as Sell), date: isoString((data.sell as Sell).date) }
          : undefined,
        exitTest: String(data.exitTest ?? ""),
        entry,
        entryNote,
        currency: data.currency ? String(data.currency).toUpperCase() : "USD",
        fxAtBuy:
          data.fxAtBuy != null && Number.isFinite(Number(data.fxAtBuy))
            ? Number(data.fxAtBuy)
            : undefined,
        body: content.trim(),
      };
      return c;
    })
    .filter((c) => Number.isFinite(c.chapter) && c.ticker && c.buys.length > 0);
  return chapters.sort((a, b) => a.chapter - b.chapter);
}

export function getChapter(slug: string): Chapter | undefined {
  return loadChapters().find((c) => c.slug === slug);
}

export function loadPreface(): string | null {
  const p = path.join(CHAPTERS_DIR, "00-preface.md");
  if (!fs.existsSync(p)) return null;
  const { content } = matter(fs.readFileSync(p, "utf8"));
  return content.trim();
}

export function costBasis(c: Chapter): number {
  return c.buys.reduce((sum, b) => sum + b.price * b.shares, 0);
}

export function totalShares(c: Chapter): number {
  return c.buys.reduce((sum, b) => sum + b.shares, 0);
}

// ---- Currency helpers ---------------------------------------------------
// Positions can trade in a non-USD currency (e.g. Gimat on Borsa Istanbul, in
// TRY). We store the native price + the FX rate at purchase, show both, and
// convert to USD so the ledger stays in one currency.

export function isForeign(c: Chapter): boolean {
  return c.currency !== "USD";
}

// Yahoo symbol: Borsa Istanbul (TRY) tickers need the ".IS" suffix.
export function yahooSymbol(c: Chapter): string {
  if (c.currency === "TRY") return `${c.ticker}.IS`;
  return c.ticker;
}

// Convert a native-currency amount to USD at the (fixed) purchase FX rate.
export function toUsdAtBuy(c: Chapter, nativeAmount: number): number {
  if (!isForeign(c) || !c.fxAtBuy) return nativeAmount;
  return nativeAmount / c.fxAtBuy;
}

// Cost basis in USD. For a foreign position each buy converts at its own FX
// rate (buy.fx, falling back to the chapter rate), so a position built up over
// time at different exchange rates stays exact.
export function costBasisUsd(c: Chapter): number {
  if (!isForeign(c)) return costBasis(c);
  return c.buys.reduce((sum, b) => {
    const rate = b.fx && b.fx > 0 ? b.fx : c.fxAtBuy;
    return sum + (rate ? (b.price * b.shares) / rate : b.price * b.shares);
  }, 0);
}

// USD per share for ONE buy (for the dual-currency buy row); undefined for USD.
export function buyUsdPerShare(c: Chapter, b: Buy): number | undefined {
  if (!isForeign(c)) return undefined;
  const rate = b.fx && b.fx > 0 ? b.fx : c.fxAtBuy;
  return rate ? b.price / rate : undefined;
}

// Format a native price, with the USD equivalent in parentheses for foreign
// positions. `usd` lets the caller pass a live-rate conversion (e.g. the
// current price); otherwise it falls back to the purchase rate.
export function fmtPrice(c: Chapter, native: number, usd?: number): string {
  if (!isForeign(c)) return `$${native.toFixed(2)}`;
  const inUsd = usd ?? toUsdAtBuy(c, native);
  const nat = native.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${nat} ${c.currency} ($${inUsd.toFixed(2)})`;
}

export function firstBuyDate(c: Chapter): string {
  return c.buys.map((b) => b.date).sort()[0];
}

// The site path to a chapter's OpenTimestamps (.ots) blockchain proof, if one
// was created at publish time; null otherwise.
export function chapterOtsUrl(slug: string): string | null {
  const rel = path.join("public", "proofs", "ots", `${slug}.ots`);
  return fs.existsSync(path.join(process.cwd(), rel)) ? `/proofs/ots/${slug}.ots` : null;
}

// A chapter that has had an add-on appended keeps a byte-exact copy of itself as
// first published; the original timestamp proof is checked against that copy.
// Present = the chapter has add-ons; null = it is still exactly as published.
export function chapterSealedUrl(slug: string): string | null {
  const rel = path.join("public", "proofs", "ots", `${slug}.sealed.md`);
  return fs.existsSync(path.join(process.cwd(), rel)) ? `/proofs/ots/${slug}.sealed.md` : null;
}

// Once a chapter's timestamp confirms on Bitcoin, a small sidecar records the
// block it landed in (written by the OTS upgrade job). Present = confirmed;
// absent = still pending (settles ~a day after publishing).
export type BitcoinProof = { block: number; hash: string; time: number };
export function chapterBitcoinProof(slug: string): BitcoinProof | null {
  const rel = path.join("public", "proofs", "ots", `${slug}.btc.json`);
  const abs = path.join(process.cwd(), rel);
  if (!fs.existsSync(abs)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(abs, "utf8"));
    if (typeof j.block === "number" && typeof j.hash === "string" && typeof j.time === "number") {
      return j as BitcoinProof;
    }
  } catch {
    /* fall through */
  }
  return null;
}
