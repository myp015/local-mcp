import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  RuntimeManager,
  DEFAULT_BACKEND_MAX_OLD_SPACE_MB,
  resolveBackendMaxOldSpaceMb,
} = require("../../desktop/runtime-manager.cjs");

function createTestManager(t, extraOptions = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "lmcp-backend-recover-"));
  const mgr = new RuntimeManager(process.cwd(), {
    dataDir,
    autoDiscoverAgents: false,
    ...extraOptions,
  });
  t.after(async () => {
    mgr.disposed = true;
    mgr.clearBackendRestartTimer?.();
    mgr.clearErrorRecovery?.();
    try { rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });
  return mgr;
}

test("Issue #149: backend max-old-space-size defaults to 512 MB and clamps env overrides safely", (t) => {
  assert.equal(DEFAULT_BACKEND_MAX_OLD_SPACE_MB, 512);
  assert.equal(resolveBackendMaxOldSpaceMb({}), 512);
  assert.equal(resolveBackendMaxOldSpaceMb({ LOCALMCP_BACKEND_MAX_OLD_SPACE_MB: "768" }), 768);
  assert.equal(resolveBackendMaxOldSpaceMb({ LOCALMCP_BACKEND_MAX_OLD_SPACE_MB: "64" }), 192);
  assert.equal(resolveBackendMaxOldSpaceMb({ LOCALMCP_BACKEND_MAX_OLD_SPACE_MB: "99999" }), 4096);
  assert.equal(resolveBackendMaxOldSpaceMb({ LOCALMCP_BACKEND_MAX_OLD_SPACE_MB: "bad" }), 512);

  const mgr = createTestManager(t);
  const args = mgr.buildBackendServerArgs({});
  assert.equal(args[0], "--optimize-for-size");
  assert.equal(args[1], "--max-old-space-size=512");
  assert.ok(args[2].endsWith(path.join("src", "server.js")));
});

test("Issue #149: unexpected backend SIGABRT auto-restarts while preserving tunnel, then trips circuit breaker", async (t) => {
  const mgr = createTestManager(t, {
    backendCrashRestartDelaysMs: [20, 30],
    backendCrashMaxRestarts: 2,
    backendCrashWindowMs: 60_000,
  });
  mgr.generation = 7;
  mgr.phase = "connected";
  mgr.sessionPort = 24999;
  mgr.sessionSecret = "secret123456";
  mgr.publicOrigin = "https://demo.localmcp.test";
  mgr.activeProvider = "cloudflare_named";
  mgr.settings.connectionMode = "cloudflare";

  let spawnCount = 0;
  let sseStarts = 0;
  let watchdogStarts = 0;
  let cleanupCalls = 0;
  let errorRecoveryCalls = 0;

  mgr.writeSessionEnvFile = () => {};
  mgr.stopBackendSse = () => {};
  mgr.ensureBackendSse = () => { sseStarts += 1; };
  mgr.startTunnelWatchdog = () => { watchdogStarts += 1; };
  mgr.spawnBackend = async () => {
    spawnCount += 1;
    mgr.backendChild = { pid: 9000 + spawnCount, exitCode: null, signalCode: null };
  };
  mgr.cleanupChildrenOnly = async () => {
    cleanupCalls += 1;
    mgr.clearBackendRestartTimer();
  };
  mgr.scheduleErrorRecovery = () => { errorRecoveryCalls += 1; };

  // First crash: recovers without killing tunnel
  mgr.handleUnexpectedBackendExit(7, "signal=SIGABRT");
  assert.equal(mgr.phase, "connecting");
  assert.equal(cleanupCalls, 0);
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(spawnCount, 1);
  assert.equal(sseStarts, 1);
  assert.equal(watchdogStarts, 1);
  assert.equal(mgr.phase, "connected");
  assert.equal(cleanupCalls, 0);

  // Hot-swap and stale generation are ignored
  mgr.backendHotSwapping = true;
  mgr.handleUnexpectedBackendExit(7, "signal=SIGABRT");
  mgr.backendHotSwapping = false;
  mgr.handleUnexpectedBackendExit(6, "signal=SIGABRT");
  assert.equal(mgr.phase, "connected");
  assert.equal(cleanupCalls, 0);

  // Second crash: recovers (2/2)
  mgr.handleUnexpectedBackendExit(7, "signal=SIGABRT");
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(spawnCount, 2);
  assert.equal(mgr.phase, "connected");
  assert.equal(cleanupCalls, 0);

  // Third crash within window: trips circuit breaker
  mgr.handleUnexpectedBackendExit(7, "signal=SIGABRT");
  assert.equal(mgr.phase, "error");
  assert.match(mgr.errorMessage, /signal=SIGABRT/);
  assert.match(mgr.errorMessage, /2\/2/);
  assert.equal(cleanupCalls, 1);
  assert.equal(errorRecoveryCalls, 1);
});

test("Issue #149: stopSession clears pending backend restart timer and crash history", async (t) => {
  const mgr = createTestManager(t, {
    backendCrashRestartDelaysMs: [500],
    backendCrashMaxRestarts: 2,
  });
  mgr.generation = 1;
  mgr.phase = "connected";
  mgr.sessionPort = 24998;
  mgr.sessionSecret = "secret123456";
  mgr.stopBackendSse = () => {};
  let spawnCalls = 0;
  mgr.spawnBackend = async () => { spawnCalls += 1; };

  mgr.handleUnexpectedBackendExit(1, "signal=SIGABRT");
  assert.ok(mgr.backendRestartTimer);
  assert.equal(mgr.backendCrashRestartTimestamps.length, 1);

  await mgr.stopSession();
  assert.equal(mgr.backendRestartTimer, null);
  assert.equal(mgr.backendCrashRestartTimestamps.length, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(spawnCalls, 0);
});
