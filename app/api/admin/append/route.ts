import { NextResponse } from "next/server";
import matter from "gray-matter";
import { appendBuyToFile, appendNoteToFile, appendProofToFile } from "@/lib/chapter-file";
import {
  getFileFromGitHub,
  updateFileOnGitHub,
  createFileOnGitHub,
  createBinaryFileOnGitHub,
  triggerVercelDeploy,
} from "@/lib/github";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

// Stamp the chapter-with-add-on as an ADDITIONAL OpenTimestamps proof. The
// original seal is left exactly as it is; the add-on just gets its own.
async function restampOts(slug: string, fileText: string): Promise<boolean> {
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
    const b64 = Buffer.from(detached.serializeToBytes()).toString("base64");
    // A NEW proof file for this add-on. The chapter's original {slug}.ots and
    // its Bitcoin sidecar are never touched.
    const otsPath = `public/proofs/ots/${slug}.add-${Date.now().toString(36)}.ots`;
    const res = await createBinaryFileOnGitHub(
      otsPath,
      b64,
      `Blockchain timestamp (OpenTimestamps) for add-on to ${slug}`
    );
    return res.ok;
  } catch {
    return false;
  }
}

// Auth is enforced by proxy.ts. APPEND-ONLY: this route can only ADD an add-on
// buy and/or a dated note to an existing chapter. It never rewrites the original
// content — the server does the appending, so the published text can't be edited.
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

  const commit = await updateFileOnGitHub(
    relPath,
    content,
    file.sha,
    `Append to ${slug}: ${summary.join(" + ")}`
  );
  if (!commit.ok) {
    return NextResponse.json({ ok: false, error: commit.error }, { status: 502 });
  }

  // Keep a byte-exact copy of the chapter as it was before its first append, so
  // the original seal can still be checked against the exact text it sealed.
  // Created once; a later append finds it already there and leaves it alone.
  await createFileOnGitHub(
    `public/proofs/ots/${slug}.sealed.md`,
    file.content,
    `Keep the sealed original of ${slug} (before its first add-on)`
  ).catch(() => null);

  // Re-stamp when a buy or a proof changed the evidentiary record; a prose-only
  // note still changes the file, but the git commit time is proof enough for it.
  const restamped = hasBuy || proofPaths.length ? await restampOts(slug, content) : false;

  const deployed = body.deploy !== false ? await triggerVercelDeploy() : false;
  return NextResponse.json({ ok: true, slug, appended: summary, restamped, deployed });
}
