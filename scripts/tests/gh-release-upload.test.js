import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  computeAssetUploadTimeoutMs,
  guessAssetContentType,
  parseCliArgs,
  publishGitHubReleaseParallel,
  stripUploadUrlTemplate,
} from "../gh-release-upload.mjs";

async function readBodyBuffer(body) {
  if (!body) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (Buffer.isBuffer(body)) return body;
  const chunks = [];
  for await (const chunk of body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

test("gh-release-upload helpers parse flags, strip upload URL templates, and detect content types", () => {
  assert.equal(
    stripUploadUrlTemplate("https://uploads.github.com/repos/o/r/releases/1/assets{?name,label}"),
    "https://uploads.github.com/repos/o/r/releases/1/assets"
  );
  assert.equal(guessAssetContentType("LocalMCP-0.3.2-win-x64.msi"), "application/x-msi");
  assert.equal(guessAssetContentType("LocalMCP-android.apk"), "application/vnd.android.package-archive");
  assert.equal(guessAssetContentType("version.json"), "application/json");
  assert.equal(guessAssetContentType("SHA256SUMS.txt"), "text/plain; charset=utf-8");

  const parsed = parseCliArgs([
    "--tag",
    "v0.3.3",
    "--assets-dir",
    "publish-assets",
    "--prerelease",
    "--concurrency",
    "8",
    "--upload-timeout-ms",
    "90000",
  ]);
  assert.equal(parsed.tag, "v0.3.3");
  assert.equal(parsed.prerelease, true);
  assert.equal(parsed.latest, false);
  assert.equal(parsed.concurrency, 8);
  assert.equal(parsed["upload-timeout-ms"], 90000);
});

test("publishGitHubReleaseParallel creates draft release, uploads assets largest-first in parallel, and publishes atomically", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-gh-upload-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const notesPath = path.join(dir, "notes.md");
  const assetsDir = path.join(dir, "assets");
  const fsMod = await import("node:fs/promises");
  await fsMod.mkdir(assetsDir, { recursive: true });
  await writeFile(notesPath, "# Release v0.3.3\n", "utf8");
  await writeFile(path.join(assetsDir, "small.txt"), "ok\n");
  await writeFile(path.join(assetsDir, "medium.zip"), Buffer.alloc(4096, 0x41));
  await writeFile(path.join(assetsDir, "large.msi"), Buffer.alloc(16384, 0x42));

  const apiCalls = [];
  const uploadOrder = [];
  const uploadedPayloads = new Map();
  let inFlightUploads = 0;
  let maxConcurrentUploads = 0;

  const mockFetch = async (url, init = {}) => {
    const method = String(init.method || "GET").toUpperCase();
    const u = new URL(url);
    apiCalls.push({ method, path: u.pathname + u.search });

    if (method === "GET" && u.pathname.endsWith("/releases/tags/v0.3.3")) {
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }
    if (method === "GET" && u.pathname.endsWith("/releases")) {
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (method === "POST" && u.pathname.endsWith("/releases")) {
      const body = JSON.parse(String(init.body || "{}"));
      assert.equal(body.draft, true, "New release must be created as draft before uploading assets");
      assert.equal(body.prerelease, false);
      return new Response(
        JSON.stringify({
          id: 901,
          tag_name: "v0.3.3",
          draft: true,
          upload_url: "https://uploads.github.com/repos/ssesweb/local-mcp/releases/901/assets{?name,label}",
          assets: [],
        }),
        { status: 201 }
      );
    }
    if (method === "POST" && u.hostname === "uploads.github.com") {
      const name = u.searchParams.get("name");
      uploadOrder.push(name);
      inFlightUploads += 1;
      maxConcurrentUploads = Math.max(maxConcurrentUploads, inFlightUploads);
      const buf = await readBodyBuffer(init.body);
      await new Promise((r) => setTimeout(r, 25));
      inFlightUploads -= 1;
      uploadedPayloads.set(name, buf.length);
      return new Response(JSON.stringify({ id: uploadedPayloads.size, name }), { status: 201 });
    }
    if (method === "PATCH" && u.pathname.endsWith("/releases/901")) {
      const body = JSON.parse(String(init.body || "{}"));
      assert.equal(body.draft, false);
      assert.equal(body.make_latest, "true");
      assert.equal(uploadedPayloads.size, 3, "All assets must finish uploading before release is published");
      return new Response(JSON.stringify({ id: 901, draft: false }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };

  const res = await publishGitHubReleaseParallel({
    repo: "ssesweb/local-mcp",
    tag: "v0.3.3",
    title: "LocalMCP v0.3.3",
    notesFile: notesPath,
    assetsDir,
    latest: true,
    concurrency: 3,
    token: "ghs_test",
    fetchImpl: mockFetch,
    sleepImpl: async () => {},
    log: () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(res.createdAsDraft, true);
  assert.equal(res.makeLatest, "true");
  assert.deepEqual(uploadOrder, ["large.msi", "medium.zip", "small.txt"]);
  assert.ok(maxConcurrentUploads >= 2, `Expected parallel uploads, saw max concurrency ${maxConcurrentUploads}`);
  assert.equal(uploadedPayloads.get("large.msi"), 16384);
  assert.equal(uploadedPayloads.get("medium.zip"), 4096);
  assert.equal(uploadedPayloads.get("small.txt"), 3);
});

test("publishGitHubReleaseParallel clobbers conflicting assets, retries 502 cleanly, and forbids prerelease+latest", async (t) => {
  await assert.rejects(
    () =>
      publishGitHubReleaseParallel({
        repo: "ssesweb/local-mcp",
        tag: "preview",
        prerelease: true,
        latest: true,
        token: "ghs_test",
      }),
    /Refusing to combine --prerelease with --latest/
  );

  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-gh-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "app.apk"), "apk-bytes");

  const deletedIds = [];
  let uploadAttempts = 0;

  const mockFetch = async (url, init = {}) => {
    const method = String(init.method || "GET").toUpperCase();
    const u = new URL(url);
    if (method === "GET" && u.pathname.endsWith("/releases/tags/preview")) {
      return new Response(
        JSON.stringify({
          id: 42,
          tag_name: "preview",
          draft: false,
          upload_url: "https://uploads.github.com/repos/ssesweb/local-mcp/releases/42/assets{?name,label}",
          assets: [
            { id: 777, name: "app.apk" },
            { id: 778, name: "untouched-mac.dmg" },
          ],
        }),
        { status: 200 }
      );
    }
    if (method === "GET" && u.pathname.endsWith("/releases/42/assets")) {
      return new Response(JSON.stringify([{ id: 779, name: "app.apk" }]), { status: 200 });
    }
    if (method === "DELETE" && u.pathname.includes("/releases/assets/")) {
      deletedIds.push(Number(u.pathname.split("/").pop()));
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && u.hostname === "uploads.github.com") {
      await readBodyBuffer(init.body);
      uploadAttempts += 1;
      if (uploadAttempts === 1) {
        return new Response("Bad Gateway", { status: 502 });
      }
      return new Response(JSON.stringify({ id: 780, name: "app.apk" }), { status: 201 });
    }
    if (method === "PATCH" && u.pathname.endsWith("/releases/42")) {
      const body = JSON.parse(String(init.body || "{}"));
      assert.equal(body.prerelease, true);
      assert.equal(body.make_latest, "false");
      return new Response(JSON.stringify({ id: 42, prerelease: true }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };

  const res = await publishGitHubReleaseParallel({
    repo: "ssesweb/local-mcp",
    tag: "preview",
    notes: "Preview notes",
    assetsDir: dir,
    prerelease: true,
    token: "ghs_test",
    fetchImpl: mockFetch,
    sleepImpl: async () => {},
    log: () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(res.prerelease, true);
  assert.equal(res.makeLatest, "false");
  assert.equal(uploadAttempts, 2);
  assert.deepEqual(deletedIds, [777, 779]);
});

test("publishGitHubReleaseParallel bounds upload timeouts, cleans stuck partial assets, and retries with a fresh AbortSignal", async (t) => {
  assert.equal(computeAssetUploadTimeoutMs(1024), 45000);
  assert.equal(computeAssetUploadTimeoutMs(Math.round(178.9 * 1048576)), 89500);
  assert.equal(computeAssetUploadTimeoutMs(500 * 1048576), 180000);
  assert.equal(computeAssetUploadTimeoutMs(1024, 1234.9), 1234);

  const dir = await mkdtemp(path.join(os.tmpdir(), "lmcp-gh-timeout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "stalled.AppImage"), "appimage-bytes");

  const deletedIds = [];
  const apiSignals = [];
  const logs = [];
  let uploadAttempts = 0;

  const mockFetch = async (url, init = {}) => {
    const method = String(init.method || "GET").toUpperCase();
    const u = new URL(url);
    if (u.hostname !== "uploads.github.com") {
      apiSignals.push(Boolean(init.signal && typeof init.signal.aborted === "boolean"));
    }
    if (method === "GET" && u.pathname.endsWith("/releases/tags/v0.3.3-beta.4")) {
      return new Response(
        JSON.stringify({
          id: 88,
          tag_name: "v0.3.3-beta.4",
          draft: true,
          upload_url: "https://uploads.github.com/repos/ssesweb/local-mcp/releases/88/assets{?name,label}",
          assets: [],
        }),
        { status: 200 }
      );
    }
    if (method === "GET" && u.pathname.endsWith("/releases/88/assets")) {
      return new Response(JSON.stringify([{ id: 881, name: "stalled.AppImage" }]), { status: 200 });
    }
    if (method === "DELETE" && u.pathname.includes("/releases/assets/")) {
      deletedIds.push(Number(u.pathname.split("/").pop()));
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && u.hostname === "uploads.github.com") {
      uploadAttempts += 1;
      assert.ok(init.signal, "Upload fetch must pass AbortSignal");
      assert.equal(init.signal.aborted, false, "Each attempt must receive a fresh AbortSignal");
      if (uploadAttempts === 1) {
        await new Promise((_, reject) => {
          init.signal.addEventListener(
            "abort",
            () => reject(init.signal.reason || new DOMException("Timed out", "TimeoutError")),
            { once: true }
          );
        });
      }
      await readBodyBuffer(init.body);
      return new Response(JSON.stringify({ id: 882, name: "stalled.AppImage" }), { status: 201 });
    }
    if (method === "PATCH" && u.pathname.endsWith("/releases/88")) {
      return new Response(JSON.stringify({ id: 88, draft: false }), { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };

  const res = await publishGitHubReleaseParallel({
    repo: "ssesweb/local-mcp",
    tag: "v0.3.3-beta.4",
    notes: "Timeout retry test",
    assetsDir: dir,
    prerelease: true,
    uploadTimeoutMs: 40,
    token: "ghs_test",
    fetchImpl: mockFetch,
    sleepImpl: async () => {},
    log: (msg) => logs.push(msg),
  });

  assert.equal(res.ok, true);
  assert.equal(uploadAttempts, 2);
  assert.deepEqual(deletedIds, [881]);
  assert.ok(apiSignals.length >= 3 && apiSignals.every(Boolean), "Metadata API calls must pass AbortSignal");
  assert.ok(logs.some((m) => m.includes("Retry 1/4 for stalled.AppImage")));
});
