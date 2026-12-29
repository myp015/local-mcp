import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildAndroidNodeSidecars,
  computeGoModuleSourceDigest,
} from "../build-android-node-sidecars.mjs";

test("buildAndroidNodeSidecars builds Go binaries in parallel, reuses verified digest cache, and invalidates on source change", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lmcp-sidecar-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const mobileDir = path.join(root, "tools", "mobile-node");
  const tsDir = path.join(root, "tools", "tsfunnel");
  mkdirSync(mobileDir, { recursive: true });
  mkdirSync(tsDir, { recursive: true });
  writeFileSync(path.join(mobileDir, "main.go"), "package main\nfunc main() {}\n", "utf8");
  writeFileSync(path.join(tsDir, "main.go"), "package main\nfunc main() { println(1) }\n", "utf8");

  const digestBefore = computeGoModuleSourceDigest(mobileDir, { goarch: "arm64", goVersion: "go1.27.5" });

  let buildCalls = 0;
  let activeBuilds = 0;
  let maxConcurrentBuilds = 0;
  const mockBuild = async ({ srcDir, outFile }) => {
    buildCalls += 1;
    activeBuilds += 1;
    maxConcurrentBuilds = Math.max(maxConcurrentBuilds, activeBuilds);
    await new Promise((r) => setTimeout(r, 30));
    const src = readFileSync(path.join(srcDir, "main.go"), "utf8");
    writeFileSync(outFile, `ELF-MOCK:${path.basename(srcDir)}:${src}`, "utf8");
    activeBuilds -= 1;
  };

  // 1. Cold build compiles both sidecars in parallel and populates compiled cache
  const run1 = await buildAndroidNodeSidecars({
    rootDir: root,
    includeTsfunnel: true,
    includeCloudflared: false,
    includeFrpc: false,
    goVersion: "go1.27.5",
    buildGoImpl: mockBuild,
  });
  assert.equal(buildCalls, 2);
  assert.equal(maxConcurrentBuilds, 2, "mobile-node and tsfunnel should compile concurrently");
  assert.equal(run1.built.every((item) => item.cached === false), true);
  assert.equal(existsSync(path.join(run1.jniDir, "liblocalmcp-node.so")), true);
  assert.equal(existsSync(path.join(run1.jniDir, "libtsfunnel.so")), true);

  // 2. Warm rebuild with identical source hits cache with 0 Go invocations
  const run2 = await buildAndroidNodeSidecars({
    rootDir: root,
    includeTsfunnel: true,
    includeCloudflared: false,
    includeFrpc: false,
    goVersion: "go1.27.5",
    buildGoImpl: mockBuild,
  });
  assert.equal(buildCalls, 2, "Expected 0 Go builds on warm source digest cache hit");
  assert.equal(run2.built.every((item) => item.cached === true), true);
  assert.equal(run2.built[0].sha256, run1.built[0].sha256);

  // 3. Modifying only mobile-node invalidates ONLY mobile-node and prunes stale cache entry
  writeFileSync(path.join(mobileDir, "main.go"), "package main\nfunc main() { println(2) }\n", "utf8");
  const digestAfter = computeGoModuleSourceDigest(mobileDir, { goarch: "arm64", goVersion: "go1.27.5" });
  assert.notEqual(digestAfter, digestBefore);

  const run3 = await buildAndroidNodeSidecars({
    rootDir: root,
    includeTsfunnel: true,
    includeCloudflared: false,
    includeFrpc: false,
    goVersion: "go1.27.5",
    buildGoImpl: mockBuild,
  });
  assert.equal(buildCalls, 3, "Only changed Go module should rebuild");
  const nodeItem = run3.built.find((i) => i.name === "liblocalmcp-node.so");
  const tsItem = run3.built.find((i) => i.name === "libtsfunnel.so");
  assert.equal(nodeItem.cached, false);
  assert.equal(tsItem.cached, true);

  const compiledCacheDir = path.join(root, "dist-android-sidecars", "compiled-arm64-v8a");
  const cachedNodeSos = readdirSync(compiledCacheDir).filter((f) => f.startsWith("liblocalmcp-node-") && f.endsWith(".so"));
  assert.equal(cachedNodeSos.length, 1, "Superseded cached .so files should be pruned");

  // 4. Corrupted cached .so fails SHA-256 verification and triggers clean rebuild
  writeFileSync(path.join(compiledCacheDir, cachedNodeSos[0]), "corrupted-bytes", "utf8");
  const run4 = await buildAndroidNodeSidecars({
    rootDir: root,
    includeTsfunnel: false,
    includeCloudflared: false,
    includeFrpc: false,
    goVersion: "go1.27.5",
    buildGoImpl: mockBuild,
  });
  assert.equal(buildCalls, 4, "Corrupted cache entry must be rejected and rebuilt");
  assert.equal(run4.built[0].cached, false);
  assert.equal(run4.built[0].sha256, nodeItem.sha256);
});
