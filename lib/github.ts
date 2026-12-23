// Publishing from the deployed admin can't write to disk (Vercel's FS is
// read-only), so we create the chapter file through the GitHub Contents API.
// That keeps every chapter a public, timestamped commit — the same record.

export type CommitResult =
  | { ok: true; sha?: string }
  | { ok: false; error: string; code: "exists" | "config" | "api" | "conflict" };

export async function createFileOnGitHub(
  relPath: string,
  content: string,
  message: string
): Promise<CommitResult> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || "krupeshspatel6-ops/buy-right-sit-tight";
  const branch = process.env.GITHUB_BRANCH || "main";
  if (!token) return { ok: false, error: "GITHUB_TOKEN is not set.", code: "config" };

  const encodedPath = relPath.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}`;

  // PUT with no `sha` creates the file, and fails (422) if it already exists —
  // which enforces the pledge that published chapters are never overwritten.
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "brst-admin",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({
      message,
      content: Buffer.from(content, "utf8").toString("base64"),
      branch,
    }),
  });

  if (res.status === 201) {
    const j = await res.json().catch(() => ({}));
    return { ok: true, sha: j?.commit?.sha };
  }
  if (res.status === 422) {
    return {
      ok: false,
      error: "That chapter already exists — published chapters are never overwritten.",
      code: "exists",
    };
  }
  if (res.status === 409) {
    return { ok: false, error: "GitHub was busy with another commit (409) — try again.", code: "conflict" };
  }
  const t = await res.text().catch(() => "");
  return {
    ok: false,
    error: `GitHub API ${res.status}: ${t.slice(0, 200)}`,
    code: res.status === 409 ? "conflict" : "api",
  };
}

// Read a file's current content + blob sha (needed to update it).
export async function getFileFromGitHub(
  relPath: string
): Promise<{ ok: true; content: string; sha: string } | { ok: false; error: string }> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || "krupeshspatel6-ops/buy-right-sit-tight";
  const branch = process.env.GITHUB_BRANCH || "main";
  if (!token) return { ok: false, error: "GITHUB_TOKEN is not set." };
  const encodedPath = relPath.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}?ref=${branch}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "brst-admin",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    cache: "no-store",
  });
  if (!res.ok) return { ok: false, error: `GitHub API ${res.status}` };
  const j = await res.json();
  const content = Buffer.from(String(j.content || ""), "base64").toString("utf8");
  return { ok: true, content, sha: j.sha };
}

// Update an existing file (append-only use: we only ever add content). Requires
// the current blob sha so we never clobber a concurrent change.
export async function updateFileOnGitHub(
  relPath: string,
  content: string,
  sha: string,
  message: string
): Promise<CommitResult> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || "krupeshspatel6-ops/buy-right-sit-tight";
  const branch = process.env.GITHUB_BRANCH || "main";
  if (!token) return { ok: false, error: "GITHUB_TOKEN is not set.", code: "config" };
  const encodedPath = relPath.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "brst-admin",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({
      message,
      content: Buffer.from(content, "utf8").toString("base64"),
      sha,
      branch,
    }),
  });
  if (res.status === 200) {
    const j = await res.json().catch(() => ({}));
    return { ok: true, sha: j?.commit?.sha };
  }
  const t = await res.text().catch(() => "");
  return {
    ok: false,
    error: `GitHub API ${res.status}: ${t.slice(0, 200)}`,
    code: res.status === 409 ? "conflict" : "api",
  };
}

// Commit an already-base64-encoded binary file (e.g. a proof screenshot) to the
// repo, so proof images live in the same public, timestamped record as chapters.
export async function createBinaryFileOnGitHub(
  relPath: string,
  base64: string,
  message: string
): Promise<CommitResult> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || "krupeshspatel6-ops/buy-right-sit-tight";
  const branch = process.env.GITHUB_BRANCH || "main";
  if (!token) return { ok: false, error: "GITHUB_TOKEN is not set.", code: "config" };

  const encodedPath = relPath.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "brst-admin",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ message, content: base64, branch }),
  });
  if (res.status === 201) {
    const j = await res.json().catch(() => ({}));
    return { ok: true, sha: j?.commit?.sha };
  }
  if (res.status === 422) {
    return { ok: false, error: "A file with that name already exists.", code: "exists" };
  }
  if (res.status === 409) {
    return { ok: false, error: "GitHub was busy with another commit (409) — try again.", code: "conflict" };
  }
  const t = await res.text().catch(() => "");
  return {
    ok: false,
    error: `GitHub API ${res.status}: ${t.slice(0, 200)}`,
    code: res.status === 409 ? "conflict" : "api",
  };
}

// Read a binary file's base64 content + blob sha (for upgrading .ots proofs).
export async function getBinaryFileFromGitHub(
  relPath: string
): Promise<{ ok: true; base64: string; sha: string } | { ok: false; error: string; missing?: boolean }> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || "krupeshspatel6-ops/buy-right-sit-tight";
  const branch = process.env.GITHUB_BRANCH || "main";
  if (!token) return { ok: false, error: "GITHUB_TOKEN is not set." };
  const encodedPath = relPath.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}?ref=${branch}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "brst-admin",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    cache: "no-store",
  });
  if (res.status === 404) return { ok: false, error: "not found", missing: true };
  if (!res.ok) return { ok: false, error: `GitHub API ${res.status}` };
  const j = await res.json();
  return { ok: true, base64: String(j.content || "").replace(/\n/g, ""), sha: j.sha };
}

// Update an existing binary file (base64) — requires the current blob sha.
export async function updateBinaryFileOnGitHub(
  relPath: string,
  base64: string,
  sha: string,
  message: string
): Promise<CommitResult> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || "krupeshspatel6-ops/buy-right-sit-tight";
  const branch = process.env.GITHUB_BRANCH || "main";
  if (!token) return { ok: false, error: "GITHUB_TOKEN is not set.", code: "config" };
  const encodedPath = relPath.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.github.com/repos/${repo}/contents/${encodedPath}`;
  const res = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "brst-admin",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({ message, content: base64, sha, branch }),
  });
  if (res.status === 200) {
    const j = await res.json().catch(() => ({}));
    return { ok: true, sha: j?.commit?.sha };
  }
  const t = await res.text().catch(() => "");
  return {
    ok: false,
    error: `GitHub API ${res.status}: ${t.slice(0, 200)}`,
    code: res.status === 409 ? "conflict" : "api",
  };
}

// After committing, trigger a production deploy so the change goes live.
export async function triggerVercelDeploy(): Promise<boolean> {
  const hook = process.env.VERCEL_DEPLOY_HOOK_URL;
  if (!hook) return false;
  try {
    await fetch(hook, { method: "POST" });
    return true;
  } catch {
    return false;
  }
}

// Run a GitHub write, retrying when GitHub is briefly busy (409 conflict, 5xx,
// or a network error). "exists" and "config" are final answers, not retried.
export async function retryCommit(
  fn: () => Promise<CommitResult>,
  tries = 4
): Promise<CommitResult> {
  let last: CommitResult = { ok: false, error: "not run", code: "api" };
  for (let i = 0; i < tries; i++) {
    try {
      last = await fn();
    } catch (e) {
      last = { ok: false, error: e instanceof Error ? e.message : String(e), code: "api" };
    }
    if (last.ok || last.code === "exists" || last.code === "config") return last;
    if (i < tries - 1) await new Promise((r) => setTimeout(r, 800 * (i + 1)));
  }
  return last;
}

// List the file names in a repo folder (used to find add-on proof files).
export async function listDirOnGitHub(
  relDir: string
): Promise<{ ok: true; names: string[] } | { ok: false; error: string }> {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPO || "krupeshspatel6-ops/buy-right-sit-tight";
  const branch = process.env.GITHUB_BRANCH || "main";
  if (!token) return { ok: false, error: "GITHUB_TOKEN is not set." };
  const encodedPath = relDir.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(
    `https://api.github.com/repos/${repo}/contents/${encodedPath}?ref=${branch}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "brst-admin",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      cache: "no-store",
    }
  );
  if (!res.ok) return { ok: false, error: `GitHub API ${res.status}` };
  const j = await res.json();
  if (!Array.isArray(j)) return { ok: false, error: "not a folder" };
  return { ok: true, names: j.map((e: { name?: string }) => String(e.name || "")).filter(Boolean) };
}
