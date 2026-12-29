#!/usr/bin/env node
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_API_BASE = "https://api.github.com";

export function guessAssetContentType(fileName) {
  const lower = String(fileName || "").toLowerCase();
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".msi")) return "application/x-msi";
  if (lower.endsWith(".dmg")) return "application/x-apple-diskimage";
  if (lower.endsWith(".apk")) return "application/vnd.android.package-archive";
  if (lower.endsWith(".deb")) return "application/vnd.debian.binary-package";
  if (lower.endsWith(".tgz") || lower.endsWith(".tar.gz")) return "application/gzip";
  return "application/octet-stream";
}

export function stripUploadUrlTemplate(uploadUrl) {
  return String(uploadUrl || "").replace(/\{[^{}]*\}$/, "");
}

export function computeAssetUploadTimeoutMs(sizeBytes, overrideMs = 0) {
  const override = Number(overrideMs);
  if (Number.isFinite(override) && override > 0) {
    return Math.floor(override);
  }
  const safeSize = Math.max(0, Number(sizeBytes) || 0);
  return Math.max(45000, Math.min(180000, Math.ceil(safeSize / 1048576) * 500));
}

export function parseCliArgs(argv) {
  const opts = {
    prerelease: false,
    latest: false,
    concurrency: 6,
    "upload-timeout-ms": 0,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--prerelease") {
      opts.prerelease = true;
    } else if (tok === "--latest") {
      opts.latest = true;
    } else if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("--")) {
        throw new Error(`Missing value for flag ${tok}`);
      }
      opts[key] = val;
      i += 1;
    } else {
      throw new Error(`Unexpected positional argument: ${tok}`);
    }
  }
  opts.concurrency = Math.max(1, Math.min(10, Number.parseInt(String(opts.concurrency || "6"), 10) || 6));
  const parsedTimeout = Number.parseInt(String(opts["upload-timeout-ms"] || "0"), 10);
  opts["upload-timeout-ms"] = Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 0;
  return opts;
}

async function runPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(10, Number(concurrency) || 1));
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = idx;
      idx += 1;
      if (current >= items.length) break;
      await worker(items[current], current);
    }
  });
  await Promise.all(workers);
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

async function fetchJsonWithRetry(
  fetchImpl,
  url,
  init,
  { retries = 4, baseDelayMs = 800, timeoutMs = 30000, sleepImpl = sleep } = {}
) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const reqInit = init && init.signal ? init : { ...init, signal: AbortSignal.timeout(timeoutMs) };
      const res = await fetchImpl(url, reqInit);
      const raw = await res.text();
      if (res.ok || res.status === 404) {
        let data = null;
        if (raw.trim()) {
          try {
            data = JSON.parse(raw);
          } catch {
            data = raw;
          }
        }
        return { status: res.status, ok: res.ok, data, raw };
      }
      if (!isRetryableStatus(res.status) || attempt === retries) {
        throw new Error(`GitHub API ${init.method || "GET"} ${url} failed (HTTP ${res.status}): ${raw.slice(0, 400)}`);
      }
      lastErr = new Error(`GitHub API HTTP ${res.status}: ${raw.slice(0, 200)}`);
    } catch (err) {
      lastErr = err;
      if (attempt === retries) throw err;
    }
    await sleepImpl(Math.min(15000, baseDelayMs * 2 ** (attempt - 1)));
  }
  throw lastErr || new Error(`GitHub API request failed: ${url}`);
}

export async function publishGitHubReleaseParallel({
  repo,
  tag,
  title = "",
  notes = "",
  notesFile = "",
  assetsDir = "",
  target = "",
  prerelease = false,
  latest = false,
  concurrency = 6,
  uploadTimeoutMs = 0,
  apiTimeoutMs = 30000,
  token = "",
  apiBase = DEFAULT_API_BASE,
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  log = console.log,
} = {}) {
  const cleanRepo = String(repo || "").trim();
  const cleanTag = String(tag || "").trim();
  const authToken = String(token || "").trim();
  if (!cleanRepo || !cleanRepo.includes("/")) {
    throw new Error(`Invalid GitHub repository "${cleanRepo}" (expected owner/repo)`);
  }
  if (!cleanTag) {
    throw new Error("Missing required --tag");
  }
  if (!authToken) {
    throw new Error("Missing GH_TOKEN / GITHUB_TOKEN for GitHub Release upload");
  }
  if (prerelease && latest) {
    throw new Error("Refusing to combine --prerelease with --latest");
  }

  const body = notesFile ? await fsp.readFile(path.resolve(notesFile), "utf8") : String(notes || "");
  const releaseName = String(title || `LocalMCP ${cleanTag}`).trim();
  const baseApi = String(apiBase || DEFAULT_API_BASE).replace(/\/+$/, "");
  const commonHeaders = {
    authorization: `Bearer ${authToken}`,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": "LocalMCP-Release-Uploader",
  };

  // Discover all local assets and schedule largest-first (LPT) so 190MB binaries start at t=0.
  const localAssets = [];
  if (assetsDir) {
    const absDir = path.resolve(assetsDir);
    const entries = await fsp.readdir(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const filePath = path.join(absDir, ent.name);
      const stat = await fsp.stat(filePath);
      localAssets.push({ name: ent.name, filePath, size: stat.size });
    }
    localAssets.sort((a, b) => (b.size - a.size) || a.name.localeCompare(b.name));
  }

  // 1. Look up existing published release by tag, or fall back to matching draft release.
  const tagUrl = `${baseApi}/repos/${cleanRepo}/releases/tags/${encodeURIComponent(cleanTag)}`;
  let existing = null;
  const byTag = await fetchJsonWithRetry(
    fetchImpl,
    tagUrl,
    { method: "GET", headers: commonHeaders },
    { timeoutMs: apiTimeoutMs, sleepImpl }
  );
  if (byTag.ok && byTag.data && typeof byTag.data === "object") {
    existing = byTag.data;
  } else {
    const listRes = await fetchJsonWithRetry(
      fetchImpl,
      `${baseApi}/repos/${cleanRepo}/releases?per_page=100`,
      { method: "GET", headers: commonHeaders },
      { timeoutMs: apiTimeoutMs, sleepImpl }
    );
    if (listRes.ok && Array.isArray(listRes.data)) {
      existing = listRes.data.find((r) => r && r.tag_name === cleanTag) || null;
    }
  }

  let release = existing;
  const createdAsDraft = !release;
  if (!release) {
    const createPayload = {
      tag_name: cleanTag,
      name: releaseName,
      body,
      draft: true,
      prerelease: Boolean(prerelease),
      ...(target ? { target_commitish: target } : {}),
    };
    const createRes = await fetchJsonWithRetry(
      fetchImpl,
      `${baseApi}/repos/${cleanRepo}/releases`,
      {
        method: "POST",
        headers: { ...commonHeaders, "content-type": "application/json" },
        body: JSON.stringify(createPayload),
      },
      { timeoutMs: apiTimeoutMs, sleepImpl }
    );
    release = createRes.data;
    log(`[gh-release] Created draft release ${cleanTag} (id=${release.id})`);
  } else {
    log(`[gh-release] Updating existing release ${cleanTag} (id=${release.id}, draft=${Boolean(release.draft)})`);
  }

  const uploadBase = stripUploadUrlTemplate(release.upload_url);
  if (!uploadBase) {
    throw new Error(`Release ${cleanTag} (id=${release.id}) missing upload_url`);
  }

  async function listReleaseAssets() {
    const res = await fetchJsonWithRetry(
      fetchImpl,
      `${baseApi}/repos/${cleanRepo}/releases/${release.id}/assets?per_page=100`,
      { method: "GET", headers: commonHeaders },
      { timeoutMs: apiTimeoutMs, sleepImpl }
    );
    return Array.isArray(res.data) ? res.data : [];
  }

  async function deleteAssetById(assetId) {
    const res = await fetchJsonWithRetry(
      fetchImpl,
      `${baseApi}/repos/${cleanRepo}/releases/assets/${assetId}`,
      { method: "DELETE", headers: commonHeaders },
      { timeoutMs: apiTimeoutMs, sleepImpl }
    );
    if (!res.ok && res.status !== 404) {
      throw new Error(`Failed deleting release asset ${assetId} (HTTP ${res.status})`);
    }
  }

  // 2. Delete conflicting existing assets in parallel before uploading replacements.
  const localNames = new Set(localAssets.map((a) => a.name));
  const currentAssets =
    Array.isArray(release.assets) && release.assets.length < 30 ? release.assets : await listReleaseAssets();
  const toDelete = currentAssets.filter((a) => a && localNames.has(a.name));
  if (toDelete.length > 0) {
    await runPool(toDelete, Math.min(concurrency, 8), async (asset) => {
      await deleteAssetById(asset.id);
      log(`[gh-release] Deleted existing asset: ${asset.name}`);
    });
  }

  // 3. Upload all assets concurrently with LPT scheduling & retry cleanup.
  const uploaded = [];
  const startedAll = Date.now();
  await runPool(localAssets, concurrency, async (asset) => {
    const uploadUrl = `${uploadBase}?name=${encodeURIComponent(asset.name)}`;
    const contentType = guessAssetContentType(asset.name);
    const perAssetTimeoutMs = computeAssetUploadTimeoutMs(asset.size, uploadTimeoutMs);
    const t0 = Date.now();
    let lastErr = null;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      let stream = null;
      try {
        stream = fs.createReadStream(asset.filePath);
        const res = await fetchImpl(uploadUrl, {
          method: "POST",
          headers: {
            ...commonHeaders,
            "content-type": contentType,
            "content-length": String(asset.size),
          },
          body: stream,
          duplex: "half",
          signal: AbortSignal.timeout(perAssetTimeoutMs),
        });
        const raw = await res.text().catch(() => "");
        if (res.ok) {
          const sec = ((Date.now() - t0) / 1000).toFixed(1);
          const mb = (asset.size / 1048576).toFixed(1);
          log(`[gh-release] UPLOADED: ${asset.name} (${mb} MB in ${sec}s)`);
          uploaded.push(asset.name);
          return;
        }
        // GitHub returns 422 already_exists if a previous attempt partially created an asset.
        if ((res.status === 422 || isRetryableStatus(res.status)) && attempt < 4) {
          log(`[gh-release] Retry ${attempt}/4 for ${asset.name}: HTTP ${res.status}`);
          const freshAssets = await listReleaseAssets().catch(() => []);
          const stuck = freshAssets.find((a) => a && a.name === asset.name);
          if (stuck) {
            await deleteAssetById(stuck.id).catch(() => {});
          }
          lastErr = new Error(`Upload ${asset.name} failed (HTTP ${res.status}): ${raw.slice(0, 300)}`);
        } else {
          throw new Error(`Upload ${asset.name} failed (HTTP ${res.status}): ${raw.slice(0, 400)}`);
        }
      } catch (err) {
        lastErr = err;
        if (attempt === 4) throw err;
        log(`[gh-release] Retry ${attempt}/4 for ${asset.name}: ${err && err.message ? err.message : String(err)}`);
        const freshAssets = await listReleaseAssets().catch(() => []);
        const stuck = freshAssets.find((a) => a && a.name === asset.name);
        if (stuck) {
          await deleteAssetById(stuck.id).catch(() => {});
        }
      } finally {
        if (stream && !stream.destroyed) {
          try {
            stream.destroy();
          } catch {}
        }
      }
      await sleepImpl(Math.min(15000, 1000 * 2 ** (attempt - 1)));
    }
    throw lastErr || new Error(`Failed uploading asset ${asset.name}`);
  });

  // 4. Atomically finalize release (draft=false, title, notes, prerelease / make_latest).
  const patchPayload = {
    name: releaseName,
    body,
    draft: false,
    prerelease: Boolean(prerelease),
    make_latest: prerelease ? "false" : latest ? "true" : "false",
  };
  const patched = await fetchJsonWithRetry(
    fetchImpl,
    `${baseApi}/repos/${cleanRepo}/releases/${release.id}`,
    {
      method: "PATCH",
      headers: { ...commonHeaders, "content-type": "application/json" },
      body: JSON.stringify(patchPayload),
    },
    { timeoutMs: apiTimeoutMs, sleepImpl }
  );
  const totalSec = ((Date.now() - startedAll) / 1000).toFixed(1);
  log(
    `[gh-release] Published ${cleanTag}: ${uploaded.length} asset(s) uploaded in ${totalSec}s (concurrency=${concurrency}, prerelease=${Boolean(prerelease)}, latest=${patchPayload.make_latest})`
  );
  return {
    ok: true,
    id: patched.data?.id ?? release.id,
    tag: cleanTag,
    createdAsDraft,
    uploaded: uploaded.sort(),
    deletedCount: toDelete.length,
    prerelease: Boolean(prerelease),
    makeLatest: patchPayload.make_latest,
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const repo = String(opts.repo || process.env.GITHUB_REPOSITORY || "").trim();
  const token = String(process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "").trim();
  await publishGitHubReleaseParallel({
    repo,
    tag: opts.tag,
    title: opts.title,
    notesFile: opts["notes-file"],
    assetsDir: opts["assets-dir"],
    target: opts.target || "",
    prerelease: opts.prerelease,
    latest: opts.latest,
    concurrency: opts.concurrency,
    uploadTimeoutMs: opts["upload-timeout-ms"],
    token,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(`[gh-release] ERROR: ${err?.stack || err?.message || err}`);
    process.exit(1);
  });
}
