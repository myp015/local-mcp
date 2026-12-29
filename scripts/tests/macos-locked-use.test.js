import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  LOCALMCP_AUTH_PLUGIN_MECHANISM,
  LOCALMCP_AUTH_PLUGIN_RIGHT,
  MAC_DESKTOP_STATES,
  MAC_LOCKED_USE_POLICY,
  MAC_SCREEN_LOCKED_CODE,
  SCREENSAVER_FALLBACK_RULE,
  auditScreensaverAuthDb,
  createLocalInputGuardController,
  diagnoseMacLockedUseReadiness,
  normalizeMacDesktopStatus,
  parseAuthDbPlistXml,
  parseGuardEventLine,
  planScreensaverAuthDbDryRun,
  renderAuthDbPlistXml,
  verifyScreensaverAuthDbRollback,
} from "../../src/core/macos-locked-use.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Real-world macOS 26.3.1 system.login.screensaver plist fixture with third-party plugin + native fallback.
const MACOS_26_SCREENSAVER_WITH_CODEX_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>class</key>
\t<string>rule</string>
\t<key>comment</key>
\t<string>The owner or any administrator can unlock the screensaver, set rule to "authenticate-session-owner-or-admin" to enable SecurityAgent.</string>
\t<key>created</key>
\t<real>795166604.90019798</real>
\t<key>k-of-n</key>
\t<integer>1</integer>
\t<key>modified</key>
\t<real>803966186.08137298</real>
\t<key>rule</key>
\t<array>
\t\t<string>com.openai.sky.CUAService.AuthorizationPlugin.remote</string>
\t\t<string>use-login-window-ui</string>
\t</array>
\t<key>version</key>
\t<integer>1</integer>
</dict>
</plist>
`;

const STOCK_SCREENSAVER_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>class</key>
\t<string>rule</string>
\t<key>rule</key>
\t<array>
\t\t<string>use-login-window-ui</string>
\t</array>
\t<key>version</key>
\t<integer>1</integer>
</dict>
</plist>
`;

const BROKEN_NO_FALLBACK_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>class</key>
\t<string>rule</string>
\t<key>rule</key>
\t<array>
\t\t<string>com.example.untrusted.only</string>
\t</array>
\t<key>version</key>
\t<integer>1</integer>
</dict>
</plist>
`;

function createMockGuardProcess() {
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = false;
  proc.killCalls = [];
  proc.kill = (sig) => {
    proc.killed = true;
    proc.killCalls.push(sig);
    return true;
  };
  return proc;
}

test("normalizeMacDesktopStatus honors shared computer_status.macDesktop contract and enforces automaticUnlock=false", () => {
  assert.deepEqual(MAC_DESKTOP_STATES, ["locked", "unlocked", "inactive", "unknown"]);
  assert.equal(MAC_SCREEN_LOCKED_CODE, "MAC_SCREEN_LOCKED");
  assert.equal(MAC_LOCKED_USE_POLICY.automaticUnlock, false);
  assert.equal(MAC_LOCKED_USE_POLICY.allowAuthDbMutation, false);

  const locked = normalizeMacDesktopStatus({
    CGSSessionScreenIsLocked: 1,
    kCGSSessionOnConsoleKey: 1,
    kCGSessionLoginDoneKey: 1,
    automaticUnlock: true,
  });
  assert.equal(locked.state, "locked");
  assert.equal(locked.automaticUnlock, false);
  assert.equal(locked.errorCode, "MAC_SCREEN_LOCKED");

  const unlocked = normalizeMacDesktopStatus({
    CGSSessionScreenIsLocked: false,
    kCGSSessionOnConsoleKey: true,
    kCGSessionLoginDoneKey: true,
  });
  assert.equal(unlocked.state, "unlocked");
  assert.equal(unlocked.automaticUnlock, false);
  assert.equal(unlocked.errorCode, null);

  const inactive = normalizeMacDesktopStatus({
    CGSSessionScreenIsLocked: false,
    kCGSSessionOnConsoleKey: false,
    kCGSessionLoginDoneKey: true,
  });
  assert.equal(inactive.state, "inactive");
  assert.equal(inactive.automaticUnlock, false);

  const unknown = normalizeMacDesktopStatus({});
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.automaticUnlock, false);

  const explicitLocked = normalizeMacDesktopStatus({ state: "locked", automaticUnlock: true });
  assert.equal(explicitLocked.state, "locked");
  assert.equal(explicitLocked.automaticUnlock, false);
  assert.equal(explicitLocked.errorCode, "MAC_SCREEN_LOCKED");
});

test("parseAuthDbPlistXml and renderAuthDbPlistXml round-trip real macOS 26.3.1 screensaver plist", () => {
  const parsed = parseAuthDbPlistXml(MACOS_26_SCREENSAVER_WITH_CODEX_XML);
  assert.equal(parsed.class, "rule");
  assert.equal(parsed["k-of-n"], 1);
  assert.deepEqual(parsed.rule, [
    "com.openai.sky.CUAService.AuthorizationPlugin.remote",
    "use-login-window-ui",
  ]);
  assert.equal(parsed.version, 1);

  const rendered = renderAuthDbPlistXml(parsed);
  const reparsed = parseAuthDbPlistXml(rendered);
  assert.deepEqual(reparsed, parsed);
});

test("auditScreensaverAuthDb and planScreensaverAuthDbDryRun preserve Codex + native fallback and remain strictly dry-run", () => {
  const audit = auditScreensaverAuthDb(MACOS_26_SCREENSAVER_WITH_CODEX_XML);
  assert.equal(audit.valid, true);
  assert.equal(audit.lockoutRisk, false);
  assert.equal(audit.hasLoginWindowFallback, true);
  assert.deepEqual(audit.thirdPartyRules, ["com.openai.sky.CUAService.AuthorizationPlugin.remote"]);

  const plan = planScreensaverAuthDbDryRun(MACOS_26_SCREENSAVER_WITH_CODEX_XML);
  assert.equal(plan.dryRunOnly, true);
  assert.equal(plan.executable, false);
  assert.equal(plan.automaticUnlock, false);
  assert.equal(plan.canInstall, false);
  assert.deepEqual(plan.proposedScreensaverDict.rule, [
    LOCALMCP_AUTH_PLUGIN_RIGHT,
    "com.openai.sky.CUAService.AuthorizationPlugin.remote",
    SCREENSAVER_FALLBACK_RULE,
  ]);
  assert.equal(plan.proposedScreensaverDict["k-of-n"], 1);
  assert.deepEqual(plan.proposedSubRight.mechanisms, [LOCALMCP_AUTH_PLUGIN_MECHANISM]);
  assert.ok(plan.blockers.some((b) => b.code === "NO_DEVELOPER_ID_SIGNING"));
  assert.ok(plan.blockers.some((b) => b.code === "NO_APPLE_NOTARIZATION"));
  assert.ok(plan.blockers.some((b) => b.code === "REQUIRES_ADMIN_AUTHDB_CONSENT"));
  assert.ok(plan.blockers.some((b) => b.code === "PROTOTYPE_FAIL_CLOSED_DENY_ONLY"));

  const rollbackCheck = verifyScreensaverAuthDbRollback(plan.proposedScreensaverXml, plan.rollbackXml);
  assert.equal(rollbackCheck.ok, true);
  assert.deepEqual(rollbackCheck.actualRules, [
    "com.openai.sky.CUAService.AuthorizationPlugin.remote",
    SCREENSAVER_FALLBACK_RULE,
  ]);

  const stockPlan = planScreensaverAuthDbDryRun(STOCK_SCREENSAVER_XML);
  assert.deepEqual(stockPlan.proposedScreensaverDict.rule, [LOCALMCP_AUTH_PLUGIN_RIGHT, SCREENSAVER_FALLBACK_RULE]);
  assert.equal(verifyScreensaverAuthDbRollback(stockPlan.proposedScreensaverXml, stockPlan.rollbackXml).ok, true);
});

test("auditScreensaverAuthDb flags lockout risk when native fallback is missing", () => {
  const brokenAudit = auditScreensaverAuthDb(BROKEN_NO_FALLBACK_XML);
  assert.equal(brokenAudit.valid, false);
  assert.equal(brokenAudit.lockoutRisk, true);
  assert.equal(brokenAudit.hasNativeFallback, false);

  const plan = planScreensaverAuthDbDryRun(BROKEN_NO_FALLBACK_XML);
  assert.ok(plan.blockers.some((b) => b.code === "AUTHDB_LOCKOUT_RISK"));
  assert.deepEqual(plan.proposedScreensaverDict.rule, ["com.example.untrusted.only"]);

  const badRollback = verifyScreensaverAuthDbRollback(MACOS_26_SCREENSAVER_WITH_CODEX_XML, BROKEN_NO_FALLBACK_XML);
  assert.equal(badRollback.ok, false);
  assert.ok(badRollback.issues.length > 0);
});

test("LocalInputGuardController ignores synthetic events and relocks immediately on physical input", async () => {
  const proc = createMockGuardProcess();
  const lockCalls = [];
  const relockSnapshots = [];
  const controller = createLocalInputGuardController({
    platform: "darwin",
    binaryPath: "/tmp/localmcp-input-guard",
    spawnFn: () => proc,
    lockFn: async (ctx) => {
      lockCalls.push(ctx);
    },
    onRelock: (snap) => {
      relockSnapshots.push(snap);
    },
    ttlMs: 30_000,
  });

  const armPromise = controller.arm({ turnId: "turn-physical-test" });
  proc.stdout.write(`${JSON.stringify({ type: "ready", ttlMs: 30000, dryRun: false })}\n`);
  const armed = await armPromise;
  assert.equal(armed.state, "armed");
  assert.equal(armed.automaticUnlock, false);

  // Synthetic event must be ignored and must not relock.
  proc.stdout.write(`${JSON.stringify({ type: "local_input", deviceKind: "keyboard", synthetic: true })}\n`);
  await new Promise((r) => setImmediate(r));
  assert.equal(controller.getState().state, "armed");
  assert.equal(lockCalls.length, 0);

  // Real physical keyboard input must trigger immediate relock and abort the turn.
  proc.stdout.write(`${JSON.stringify({ type: "local_input", deviceKind: "keyboard", synthetic: false })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  const finalState = controller.getState();
  assert.equal(finalState.state, "relocked");
  assert.equal(finalState.relockReason, "local_physical_input");
  assert.equal(finalState.turnAborted, true);
  assert.equal(lockCalls.length, 1);
  assert.equal(lockCalls[0].reason, "local_physical_input");
  assert.equal(relockSnapshots.length, 1);
  assert.equal(proc.killed, true);
});

test("LocalInputGuardController triggers fail-closed relock on unexpected guard exit and TTL expiry", async () => {
  // 1. Unexpected crash while armed -> fail-closed relock
  const proc1 = createMockGuardProcess();
  const locks1 = [];
  const ctrl1 = createLocalInputGuardController({
    platform: "darwin",
    binaryPath: "/tmp/localmcp-input-guard",
    spawnFn: () => proc1,
    lockFn: async (ctx) => locks1.push(ctx),
    ttlMs: 30_000,
  });
  const arm1 = ctrl1.arm({ turnId: "turn-crash" });
  proc1.stdout.write(`${JSON.stringify({ type: "ready" })}\n`);
  await arm1;
  proc1.emit("exit", 137, null);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctrl1.getState().state, "relocked");
  assert.equal(ctrl1.getState().relockReason, "guard_exit_fail_closed");
  assert.equal(ctrl1.getState().turnAborted, true);
  assert.equal(locks1.length, 1);

  // 2. Watchdog TTL expiry -> automatic relock
  const proc2 = createMockGuardProcess();
  const locks2 = [];
  let scheduledCb = null;
  const ctrl2 = createLocalInputGuardController({
    platform: "darwin",
    binaryPath: "/tmp/localmcp-input-guard",
    spawnFn: () => proc2,
    lockFn: async (ctx) => locks2.push(ctx),
    ttlMs: 5_000,
    setTimer: (cb) => {
      scheduledCb = cb;
      return { unref() {} };
    },
    clearTimer: () => {},
  });
  const arm2 = ctrl2.arm({ turnId: "turn-ttl" });
  proc2.stdout.write(`${JSON.stringify({ type: "ready" })}\n`);
  await arm2;
  assert.equal(typeof scheduledCb, "function");
  scheduledCb();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(ctrl2.getState().state, "relocked");
  assert.equal(ctrl2.getState().relockReason, "ttl_expired");
  assert.equal(locks2.length, 1);

  // 3. Invalid TTL bounds rejected
  assert.throws(() => createLocalInputGuardController({ ttlMs: 500 }), /ttlMs/);
  assert.throws(() => createLocalInputGuardController({ ttlMs: 999_999 }), /ttlMs/);

  // 4. Dry-run mode skips actual lockFn execution
  const proc3 = createMockGuardProcess();
  const locks3 = [];
  const ctrl3 = createLocalInputGuardController({
    platform: "darwin",
    binaryPath: "/tmp/localmcp-input-guard",
    spawnFn: () => proc3,
    lockFn: async (ctx) => locks3.push(ctx),
    dryRun: true,
    ttlMs: 10_000,
  });
  const arm3 = ctrl3.arm({ turnId: "turn-dry" });
  proc3.stdout.write(`${JSON.stringify({ type: "ready", dryRun: true })}\n`);
  await arm3;
  await ctrl3.disarm({ relockOnEnd: true });
  assert.equal(ctrl3.getState().state, "relocked");
  assert.equal(ctrl3.getState().relockReason, "turn_completed");
  assert.equal(ctrl3.getState().turnAborted, false);
  assert.equal(locks3.length, 0);
});

test("parseGuardEventLine ignores malformed input and parses valid JSONL", () => {
  assert.equal(parseGuardEventLine(""), null);
  assert.equal(parseGuardEventLine("not-json"), null);
  assert.equal(parseGuardEventLine("{}"), null);
  const parsed = parseGuardEventLine('{"type":"local_input","deviceKind":"pointer","synthetic":false,"ts":123}');
  assert.equal(parsed.type, "local_input");
  assert.equal(parsed.deviceKind, "pointer");
  assert.equal(parsed.synthetic, false);
  assert.equal(parsed.ts, 123);
});

test("diagnoseMacLockedUseReadiness aligns with MAC_SCREEN_LOCKED and separates guard vs unlock blockers", () => {
  const lockedReport = diagnoseMacLockedUseReadiness({
    platform: "darwin",
    macDesktop: { state: "locked", automaticUnlock: true },
    permissions: { screenRecording: true, accessibility: true, inputMonitoring: false },
    signing: { hasDeveloperIdIdentity: false, notarized: false },
    authDbXml: MACOS_26_SCREENSAVER_WITH_CODEX_XML,
    guardBinaryPath: "",
  });
  assert.equal(lockedReport.macDesktop.state, "locked");
  assert.equal(lockedReport.macDesktop.automaticUnlock, false);
  assert.equal(lockedReport.errorCode, "MAC_SCREEN_LOCKED");
  assert.equal(lockedReport.localInputRelockGuard.supported, true);
  assert.equal(lockedReport.localInputRelockGuard.ready, false);
  assert.deepEqual(lockedReport.localInputRelockGuard.missingRequirements, [
    "GUARD_BINARY_NOT_BUILT",
    "INPUT_MONITORING_PERMISSION_REQUIRED",
  ]);
  assert.equal(lockedReport.automaticScreenUnlock.supported, false);
  assert.equal(lockedReport.automaticScreenUnlock.automaticUnlock, false);
  assert.ok(lockedReport.automaticScreenUnlock.blockedBy.includes("NO_DEVELOPER_ID_SIGNING"));
  assert.ok(lockedReport.automaticScreenUnlock.blockedBy.includes("PROTOTYPE_FAIL_CLOSED_DENY_ONLY"));
  assert.equal(lockedReport.authDbAudit.valid, true);

  const guardReadyReport = diagnoseMacLockedUseReadiness({
    platform: "darwin",
    macDesktop: { state: "unlocked" },
    permissions: { inputMonitoring: true, screenRecording: true, accessibility: true },
    guardBinaryPath: "/tmp/localmcp-input-guard",
  });
  assert.equal(guardReadyReport.errorCode, null);
  assert.equal(guardReadyReport.localInputRelockGuard.ready, true);
  assert.equal(guardReadyReport.automaticScreenUnlock.supported, false);
});

test("security invariants: AuthorizationPlugin prototype is strictly fail-closed and build script never mutates authdb", () => {
  const pluginSrc = readFileSync(
    path.join(REPO_ROOT, "tools", "macos-locked-use", "plugin", "LocalMcpAuthPlugin.c"),
    "utf8"
  );
  assert.match(pluginSrc, /\bkAuthorizationResultDeny\b/);
  assert.doesNotMatch(pluginSrc, /\bkAuthorizationResultAllow\b/);
  assert.doesNotMatch(pluginSrc, /\bkAuthorizationResultUserCanceled\b/);

  const buildScript = readFileSync(
    path.join(REPO_ROOT, "tools", "macos-locked-use", "scripts", "build-offline.sh"),
    "utf8"
  );
  assert.doesNotMatch(buildScript, /\bauthorizationdb\s+write\b/i);
  assert.doesNotMatch(buildScript, /\bsudo\b/i);
  assert.doesNotMatch(buildScript, /\/Library\/Security\/SecurityAgentPlugins/);

  const swiftGuard = readFileSync(
    path.join(REPO_ROOT, "tools", "macos-locked-use", "guard", "LocalInputGuard.swift"),
    "utf8"
  );
  assert.match(swiftGuard, /\bIOHIDManagerCreate\b/);
  assert.match(swiftGuard, /\bSACLockScreenImmediate\b/);
  assert.match(swiftGuard, /"automaticUnlock":\s*false/);
});
