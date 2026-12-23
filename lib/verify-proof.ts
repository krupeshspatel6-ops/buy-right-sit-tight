import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { GITHUB_REPO_WEB } from "./repo";

// Runs the OpenTimestamps proof for a chapter and returns a plain-language,
// fully-transparent result — so the site can show a normal reader "yes, this is
// real" without them touching a CLI, while still printing every hash so a
// skeptic can re-check each step independently.
//
// The proof is two independent links, and we verify BOTH:
//   1. file  → its SHA-256 fingerprint == the hash the .ots commits to
//      (proves the proof is for THIS exact chapter, unchanged)
//   2. .ots  → resolves to a Bitcoin block's merkle root == the real block's
//      merkle root from a public explorer (proves it's anchored in that block)
//
// A chapter that has had add-ons appended keeps its ORIGINAL proof untouched.
// The original is then checked against a byte-exact kept copy of the chapter as
// first published ({slug}.sealed.md), and each add-on has its own proof file
// ({slug}.add-*.ots) covering the chapter as it stood after that add-on.

export type AddOnProof = {
  name: string; // proof file name
  otsUrl: string;
  stampedOn: string | null; // YYYY-MM-DD, from the file name
  otsFileHash: string | null; // fingerprint the add-on proof commits to
  matchesCurrent: boolean | null; // == today's chapter file? (null = couldn't fetch)
  block: number | null; // null = Bitcoin hasn't confirmed it yet
  blockHash: string | null;
  blockTime: number | null;
  rootMatches: boolean | null;
};

export type ProofVerification = {
  ok: boolean; // both checks passed
  fileMatches: boolean; // check 1
  rootMatches: boolean | null; // check 2 (null = explorer unreachable)
  fileHash: string | null; // sha256 of the chapter file
  otsFileHash: string | null; // hash the .ots commits to
  block: number | null;
  blockHash: string | null;
  blockTime: number | null; // unix seconds (UTC)
  otsMerkleRoot: string | null;
  blockMerkleRoot: string | null;
  rawFileUrl: string; // the file check 1 hashed
  otsUrl: string | null;
  sealedCopy: boolean; // true = chapter has add-ons; check 1 used the kept original
  currentFileUrl: string; // the chapter as it stands today
  addOns: AddOnProof[];
  error?: string;
};

type OtsLib = {
  DetachedTimestampFile: { deserialize: (b: Uint8Array) => unknown };
  info: (d: unknown) => string;
};

function reverseHex(h: string): string {
  return (h.match(/../g) || []).reverse().join("");
}

function rawUrl(slug: string): string {
  const raw = GITHUB_REPO_WEB.replace("github.com", "raw.githubusercontent.com");
  return `${raw}/main/chapters/${slug}.md`;
}

async function loadOts(): Promise<OtsLib> {
  const otsMod = await import("opentimestamps");
  return ((otsMod as unknown as { default?: unknown }).default ?? otsMod) as OtsLib;
}

// The committed file hash + the earliest confirmed Bitcoin block in a proof.
function parseOts(O: OtsLib, abs: string): { fileHash: string | null; block: number | null; root: string | null } {
  const detached = O.DetachedTimestampFile.deserialize(new Uint8Array(fs.readFileSync(abs)));
  const info = O.info(detached);
  const fileHash = (info.match(/File sha256 hash:\s*([0-9a-f]+)/i)?.[1] || null)?.toLowerCase() ?? null;
  const pairs = [
    ...info.matchAll(
      /BitcoinBlockHeaderAttestation\((\d+)\)\s*\n\s*#\s*Bitcoin block merkle root\s+([0-9a-f]+)/gi
    ),
  ].map((m) => ({ height: Number(m[1]), root: m[2].toLowerCase() }));
  if (!pairs.length) return { fileHash, block: null, root: null };
  pairs.sort((a, b) => a.height - b.height); // earliest = tightest bound
  return { fileHash, block: pairs[0].height, root: pairs[0].root };
}

// Confirm a proof's merkle root against the REAL block from a public explorer.
async function checkBlock(
  block: number,
  otsRoot: string | null
): Promise<{ blockHash: string | null; blockTime: number | null; blockMerkleRoot: string | null; rootMatches: boolean | null }> {
  try {
    const blockHash = (await (await fetch(`https://mempool.space/api/block-height/${block}`)).text()).trim();
    const blk = await (await fetch(`https://mempool.space/api/block/${blockHash}`)).json();
    const blockMerkleRoot = String(blk.merkle_root || "").toLowerCase();
    const blockTime = typeof blk.timestamp === "number" ? blk.timestamp : null;
    const rootMatches =
      otsRoot && blockMerkleRoot
        ? otsRoot === blockMerkleRoot || reverseHex(otsRoot) === blockMerkleRoot
        : null;
    return { blockHash, blockTime, blockMerkleRoot, rootMatches };
  } catch {
    // explorer unreachable; the file check still stands
    return { blockHash: null, blockTime: null, blockMerkleRoot: null, rootMatches: null };
  }
}

// SHA-256 of the canonical committed chapter file (GitHub raw = LF bytes).
async function hashOfUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { next: { revalidate: 3600 } });
    if (!res.ok) return null;
    return createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex");
  } catch {
    return null;
  }
}

export async function verifyChapterProof(slug: string): Promise<ProofVerification> {
  const currentFileUrl = rawUrl(slug);
  const otsDir = path.join(process.cwd(), "public", "proofs", "ots");
  const otsAbs = path.join(otsDir, `${slug}.ots`);
  const sealedAbs = path.join(otsDir, `${slug}.sealed.md`);
  const sealedCopy = fs.existsSync(sealedAbs);
  const base: ProofVerification = {
    ok: false,
    fileMatches: false,
    rootMatches: null,
    fileHash: null,
    otsFileHash: null,
    block: null,
    blockHash: null,
    blockTime: null,
    otsMerkleRoot: null,
    blockMerkleRoot: null,
    rawFileUrl: sealedCopy ? `/proofs/ots/${slug}.sealed.md` : currentFileUrl,
    otsUrl: fs.existsSync(otsAbs) ? `/proofs/ots/${slug}.ots` : null,
    sealedCopy,
    currentFileUrl,
    addOns: [],
  };

  if (!fs.existsSync(otsAbs)) return { ...base, error: "No timestamp proof for this chapter yet." };

  let O: OtsLib;
  let parsed: { fileHash: string | null; block: number | null; root: string | null };
  try {
    O = await loadOts();
    parsed = parseOts(O, otsAbs);
  } catch (e) {
    return { ...base, error: `Couldn't read the proof: ${e instanceof Error ? e.message : e}` };
  }
  const { fileHash: otsFileHash, block, root: otsMerkleRoot } = parsed;

  // Check 1: hash the exact bytes that were stamped and compare to the .ots.
  // With add-ons, that is the kept original; otherwise the live chapter file.
  let fileHash: string | null = null;
  if (sealedCopy) {
    // The sealed bytes use LF; a Windows checkout may hand us CRLF, so normalize.
    const sealedText = fs.readFileSync(sealedAbs, "utf8").replace(/\r\n/g, "\n");
    fileHash = createHash("sha256").update(Buffer.from(sealedText, "utf8")).digest("hex");
  } else {
    fileHash = await hashOfUrl(currentFileUrl);
  }
  const fileMatches = Boolean(fileHash && otsFileHash && fileHash === otsFileHash);

  // Check 2: the .ots's block merkle root matches the real block's.
  const blk =
    block != null
      ? await checkBlock(block, otsMerkleRoot)
      : { blockHash: null, blockTime: null, blockMerkleRoot: null, rootMatches: null };

  // Add-on proofs: each covers the chapter as it stood right after that add-on,
  // so only the newest one matches today's file.
  const addOns: AddOnProof[] = [];
  let addOnNames: string[] = [];
  try {
    addOnNames = fs
      .readdirSync(otsDir)
      .filter((n) => n.startsWith(`${slug}.add-`) && n.endsWith(".ots"))
      .sort();
  } catch {
    /* no add-ons readable */
  }
  if (addOnNames.length) {
    const currentHash = await hashOfUrl(currentFileUrl);
    for (const name of addOnNames) {
      const d = name.match(/\.add-(\d{4})(\d{2})(\d{2})/);
      const item: AddOnProof = {
        name,
        otsUrl: `/proofs/ots/${name}`,
        stampedOn: d ? `${d[1]}-${d[2]}-${d[3]}` : null,
        otsFileHash: null,
        matchesCurrent: null,
        block: null,
        blockHash: null,
        blockTime: null,
        rootMatches: null,
      };
      try {
        const p = parseOts(O, path.join(otsDir, name));
        item.otsFileHash = p.fileHash;
        item.matchesCurrent = currentHash && p.fileHash ? currentHash === p.fileHash : null;
        if (p.block != null) {
          const b = await checkBlock(p.block, p.root);
          item.block = p.block;
          item.blockHash = b.blockHash;
          item.blockTime = b.blockTime;
          item.rootMatches = b.rootMatches;
        }
      } catch {
        /* unreadable add-on proof — shown with blanks */
      }
      addOns.push(item);
    }
  }

  return {
    ...base,
    ok: fileMatches && blk.rootMatches === true,
    fileMatches,
    rootMatches: blk.rootMatches,
    fileHash,
    otsFileHash,
    block,
    blockHash: blk.blockHash,
    blockTime: blk.blockTime,
    otsMerkleRoot,
    blockMerkleRoot: blk.blockMerkleRoot,
    addOns,
  };
}
