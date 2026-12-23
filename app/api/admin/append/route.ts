import { NextResponse } from "next/server";
import matter from "gray-matter";
import { appendBuyToFile, appendNoteToFile, appendProofToFile } from "@/lib/chapter-file";
import {
  getFileFromGitHub,
  updateFileOnGitHub,
  createFileOnGitHub,
  createBinaryFileOnGitHub,
  retryCommit,
  triggerVercelDeploy,
} from "@/lib/github";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Several GitHub commits plus a round trip to the timestamp calendars.
export const maxDuration = 60;

// Fetch the live USD/{currency} rate (native units per 1 USD).
async function liveFx(currency: string): Promise<number | undefined> {
  try {
    const r = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/USD${currency}=X?range=5d&interval=1d`,
      { headers: { "User-Agent": "Mozilla/5.0" }, cache: "no-store" }
    );
    const j = await r.json();
    const p = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
    return Number(p) > 0 ? Number(p) : undefined;
  } catch {
    return undefined;
  }
}

// Make an OpenTimestamps proof for the given text. Returns the proof as base64.
async function makeStamp(fileText: string): Promise<{ ok: true; b64: string } | { ok: false; error: string }> {
  try {
    const otsMod = await import("opentimestamps");
    const OTS = (otsMod as unknown as { default?: unknown }).default ?? otsMod;
    const { createHash } = await import("node:crypto");
    const O = OTS as {
      DetachedTimestampFile: { fromHash: (op: unknown, hash: Buffer) => { serializeToBytes: () => Uint8Array } };
      Ops: { OpSHA256: new () => unknown };
      stamp: (d: unknown) => Promise<void>;
    };
    const digest = createHash("sha256").update(Buffer.from(fileText, "utf8")).digest();
    const detached = O.DetachedTimestampFile.fromHash(new O.Ops.OpSHA256(), digest);
    await O.stamp(detached);
    return { ok: true, b64: Buffer.from(detached.serializeToBytes()).toString("base64") };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// YYYYMMDD in UTC, for the add-on proof's file name.
function utcDay(): string {
  return new Date().toISOString().slice(0, 10).replace(/-/g, "");
}

// Auth is enforced by proxy.ts. APPEND-ONLY: this route can only ADD an add-on
// buy, proof screenshots and/or a dated note to an existing chapter. It never
// rewrites the original content, and it never touches the chapter's original
// timestamp proof ({slug}.ots) or its Bitcoin sidecar. The add-on gets its own
// separate proof file instead.
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as {
    slug?: string;
    buy?: { date?: string; price?: number; shares?: number; note?: string; fx?: number };
    note?: string;
    proofs?: string[];
    deploy?: boolean;
  };
  const slug = String(body.slug || "").replace(/[^a-z0-9-]/g, "");
  if (!slug) return NextResponse.json({ ok: false, error: "Pick a chapter." }, { status: 400 });

  const hasBuy =
    body.buy &&
    Number.isFinite(Number(body.buy.price)) &&
    Number(body.buy.price) > 0 &&
    Number.isFinite(Number(body.buy.shares)) &&
    Number(body.buy.shares) > 0 &&
    String(body.buy.date || "").trim();
  const noteText = String(body.note || "").trim();
  const proofPaths = (Array.isArray(body.proofs) ? body.proofs : [])
    .map((p) => String(p || "").trim())
    .filter((p) => p.startsWith("/proofs/"));
  if (!hasBuy && !noteText && !proofPaths.length) {
    return NextResponse.json(
      { ok: false, error: "Add an add-on buy, a note, or a screenshot." },
      { status: 400 }
    );
  }

  const relPath = `chapters/${slug}.md`;
  const file = await getFileFromGitHub(relPath);
  if (!file.ok) {
    return NextResponse.json(
      { ok: false, error: `Couldn't load that chapter (${file.error}).` },
      { status: 404 }
    );
  }

  // A foreign chapter's add-on buy converts USD→native at a DIFFERENT rate than
  // the first buy, so each buy records its own fx. Read the chapter's currency
  // from its frontmatter; if non-USD, use the supplied fx or fetch it live.
  const currency = String((matter(file.content).data?.currency as string) || "USD")
    .toUpperCase()
    .replace(/[^A-Z]/g, "");
  let buyFx: number | undefined;
  if (hasBuy && currency && currency !== "USD") {
    buyFx = Number(body.buy?.fx) > 0 ? Number(body.buy?.fx) : await liveFx(currency);
    if (!buyFx) {
      return NextResponse.json(
        { ok: false, error: `Couldn't get the USD/${currency} rate — enter it in the FX field and retry.` },
        { status: 400 }
      );
    }
  }

  let content = file.content;
  const summary: string[] = [];
  if (hasBuy && body.buy) {
    content = appendBuyToFile(content, {
      date: String(body.buy.date),
      price: Number(body.buy.price),
      shares: Number(body.buy.shares),
      fx: buyFx,
      note: body.buy.note ? String(body.buy.note) : "added on",
    });
    const priceLabel = currency && currency !== "USD" ? `${body.buy.price} ${currency}` : `$${body.buy.price}`;
    summary.push(`add-on buy ${body.buy.shares} @ ${priceLabel}`);
  }
  for (const p of proofPaths) content = appendProofToFile(content, p);
  if (proofPaths.length) {
    summary.push(proofPaths.length === 1 ? "a screenshot" : `${proofPaths.length} screenshots`);
  }
  if (noteText) {
    const label = new Date(hasBuy ? String(body.buy!.date) : Date.now()).toLocaleDateString(
      "en-US",
      { year: "numeric", month: "short", day: "numeric" }
    );
    content = appendNoteToFile(content, noteText, label);
    summary.push("a dated note");
  }

  // The add-on's own timestamp. Made BEFORE any commit, so the slow calendar
  // round trip also spaces out the GitHub writes that follow.
  const wantStamp = Boolean(hasBuy || proofPaths.length);
  const stamp = wantStamp ? await makeStamp(content) : null;

  // 1 · The chapter itself (only ever longer than before).
  const commit = await retryCommit(() =>
    updateFileOnGitHub(relPath, content, file.sha, `Append to ${slug}: ${summary.join(" + ")}`)
  );
  if (!commit.ok) {
    return NextResponse.json({ ok: false, error: commit.error }, { status: 502 });
  }

  // 2 · A byte-exact copy of the chapter as it was before its FIRST append, so
  // the original seal can still be checked against the exact text it sealed.
  // Created once; later appends find it there and leave it alone.
  const sealedPath = `public/proofs/ots/${slug}.sealed.md`;
  const sealedRes = await retryCommit(() =>
    createFileOnGitHub(sealedPath, file.content, `Keep the sealed original of ${slug} (before its first add-on)`)
  );
  const sealedCopy = sealedRes.ok ? "kept" : sealedRes.code === "exists" ? "already kept" : `failed: ${sealedRes.error}`;
  if (!sealedRes.ok && sealedRes.code !== "exists") {
    console.error(`[append] sealed copy for ${slug} failed:`, sealedRes.error);
  }

  // 3 · The add-on's own proof file. The original {slug}.ots is never touched.
  let addOnStamp = "not needed";
  if (wantStamp && stamp) {
    if (!stamp.ok) {
      addOnStamp = `failed: ${stamp.error}`;
    } else {
      const otsPath = `public/proofs/ots/${slug}.add-${utcDay()}-${Date.now().toString(36)}.ots`;
      const otsRes = await retryCommit(() =>
        createBinaryFileOnGitHub(otsPath, stamp.b64, `Blockchain timestamp (OpenTimestamps) for add-on to ${slug}`)
      );
      addOnStamp = otsRes.ok ? "created" : `failed: ${otsRes.error}`;
    }
    if (addOnStamp.startsWith("failed")) console.error(`[append] add-on stamp for ${slug}`, addOnStamp);
  }

  const warnings: string[] = [];
  if (sealedCopy.startsWith("failed")) warnings.push(`Sealed copy of the original was not saved (${sealedCopy.slice(8)}).`);
  if (addOnStamp.startsWith("failed")) warnings.push(`The add-on's timestamp was not created (${addOnStamp.slice(8)}).`);

  const deployed = body.deploy !== false ? await triggerVercelDeploy() : false;
  return NextResponse.json({
    ok: true,
    slug,
    appended: summary,
    sealedCopy,
    addOnStamp,
    warnings,
    deployed,
  });
}
