import { NextResponse } from "next/server";
import { loadChapters } from "@/lib/chapters";
import {
  getBinaryFileFromGitHub,
  updateBinaryFileOnGitHub,
  getFileFromGitHub,
  createFileOnGitHub,
  updateFileOnGitHub,
  listDirOnGitHub,
  retryCommit,
  triggerVercelDeploy,
} from "@/lib/github";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type OtsLib = {
  DetachedTimestampFile: { deserialize: (b: Uint8Array) => unknown };
  info: (d: unknown) => string;
  upgrade: (d: unknown) => Promise<boolean>;
};

type UpgradeResult =
  | { ok: false; status: string }
  | { ok: true; upgraded: boolean; block: number | null };

// Upgrade one pending .ots file in the repo to a complete Bitcoin proof, if
// Bitcoin has confirmed it. Only commits when the proof actually changed.
async function upgradeOts(O: OtsLib, otsPath: string, label: string): Promise<UpgradeResult> {
  const got = await getBinaryFileFromGitHub(otsPath);
  if (!got.ok) return { ok: false, status: got.missing ? "no .ots" : `read error: ${got.error}` };
  const detached = O.DetachedTimestampFile.deserialize(
    new Uint8Array(Buffer.from(got.base64, "base64"))
  );

  let upgraded = false;
  try {
    upgraded = await O.upgrade(detached);
  } catch {
    /* calendars unreachable — try again next run */
  }

  if (upgraded) {
    const newB64 = Buffer.from(
      (detached as { serializeToBytes: () => Uint8Array }).serializeToBytes()
    ).toString("base64");
    const up = await retryCommit(() =>
      updateBinaryFileOnGitHub(
        otsPath,
        newB64,
        got.sha,
        `Upgrade OpenTimestamps proof for ${label} (Bitcoin attestation)`
      )
    );
    if (!up.ok) return { ok: false, status: `upgrade commit failed: ${up.error}` };
  }

  const heights = [...O.info(detached).matchAll(/BitcoinBlockHeaderAttestation\((\d+)\)/g)].map(
    (m) => Number(m[1])
  );
  return { ok: true, upgraded, block: heights.length ? Math.min(...heights) : null };
}

// Daily job: a freshly made OpenTimestamps proof is "pending" (calendar-only)
// until Bitcoin confirms it ~a day later. This upgrades any pending proof to a
// complete, self-contained Bitcoin proof:
//   - each chapter's original proof ({slug}.ots), plus a small {slug}.btc.json
//     sidecar (block height/hash/time) that the proof panel reads;
//   - each add-on proof ({slug}.add-*.ots), made when something was appended.
// Idempotent: it only commits when something changed.
export async function POST(req: Request) {
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.get("authorization") || "";
  const url = new URL(req.url);
  const provided = auth.replace(/^Bearer\s+/i, "") || url.searchParams.get("secret") || "";
  if (!secret || provided !== secret) {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }

  const otsMod = await import("opentimestamps");
  const O = ((otsMod as unknown as { default?: unknown }).default ?? otsMod) as OtsLib;

  const chapters = loadChapters();
  const results: Record<string, string> = {};
  let anyChange = false;

  for (const c of chapters) {
    const slug = c.slug;
    try {
      const r = await upgradeOts(O, `public/proofs/ots/${slug}.ots`, slug);
      if (!r.ok) {
        results[slug] = r.status;
        continue;
      }
      if (r.upgraded) anyChange = true;
      if (r.block == null) {
        results[slug] = r.upgraded ? "upgraded (no block yet?)" : "still pending";
        continue;
      }
      const block = r.block;

      // Whether we just upgraded or it was already confirmed, make sure the
      // sidecar reflects the earliest Bitcoin block.
      const sidecarPath = `public/proofs/ots/${slug}.btc.json`;
      const existing = await getFileFromGitHub(sidecarPath);
      const alreadyCorrect =
        existing.ok && (() => {
          try {
            return JSON.parse(existing.content).block === block;
          } catch {
            return false;
          }
        })();
      if (alreadyCorrect) {
        results[slug] = r.upgraded ? `upgraded; block ${block}` : `ok; block ${block}`;
        continue;
      }

      const hash = (
        await (await fetch(`https://mempool.space/api/block-height/${block}`)).text()
      ).trim();
      const blk = await (await fetch(`https://mempool.space/api/block/${hash}`)).json();
      const sidecar = JSON.stringify({ block, hash, time: blk.timestamp }, null, 2) + "\n";
      const msg = `Record Bitcoin block for ${slug} proof (#${block})`;
      const wrote = existing.ok
        ? await updateFileOnGitHub(sidecarPath, sidecar, existing.sha, msg)
        : await createFileOnGitHub(sidecarPath, sidecar, msg);
      if (!wrote.ok) {
        results[slug] = `sidecar failed: ${wrote.error}`;
        continue;
      }
      anyChange = true;
      results[slug] = `block ${block} recorded`;
    } catch (e) {
      results[slug] = `error: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  // Add-on proofs. Listed from the repo itself, so one made by the admin since
  // the last deploy is still found. No sidecar: the proof page reads the block
  // straight out of the upgraded .ots.
  const dir = await listDirOnGitHub("public/proofs/ots");
  if (!dir.ok) {
    results["add-ons"] = `could not list proofs: ${dir.error}`;
  } else {
    for (const name of dir.names.filter((n) => /\.add-[\w-]+\.ots$/.test(n)).sort()) {
      try {
        const r = await upgradeOts(O, `public/proofs/ots/${name}`, name.replace(/\.ots$/, ""));
        if (!r.ok) {
          results[name] = r.status;
          continue;
        }
        if (r.upgraded) anyChange = true;
        results[name] =
          r.block == null
            ? "still pending"
            : r.upgraded
              ? `upgraded; block ${r.block}`
              : `ok; block ${r.block}`;
      } catch (e) {
        results[name] = `error: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
  }

  const deployed = anyChange ? await triggerVercelDeploy() : false;
  return NextResponse.json({ ok: true, changed: anyChange, deployed, results });
}

// Allow GET too, so a Vercel Cron (which issues GET) can trigger it.
export const GET = POST;
