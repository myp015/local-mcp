import { execFile, execFileSync, spawn } from "node:child_process";
import assert from "node:assert/strict";
import { randomUUID, createHash, createHmac } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { get as httpGet, createServer as createHttpServer } from "node:http";
import { existsSync, writeFileSync } from "node:fs";
import { chmod, cp, mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { PassThrough, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import test from "node:test";
import {
  RuntimeManager,
  MAX_TUNNEL_SUBDOMAIN_PREFIX_LENGTH,
  sanitizeDnsLabel,
  sanitizeCfAuthPrefixInput,
  generateTunnelSubdomainPrefix,
  parseCloudflaredMetricsOrigin,
  isCloudflaredClientCancelNoise,
  isCloudflaredProxyCancelBurstEvent,
  isCloudflaredFakeIpLog,
  classifyLogLineLevel,
  probeLoopbackHttpHealth,
  readLastNonEmptyLogLine,
} from "../../desktop/runtime-manager.cjs";
import {
  extractCpuTag,
  extractGpuTag,
  extractHardwareTag,
  extractCleanHostnameSlug,
  sanitizeTunnelSubdomainPrefix,
  detectLocalGpuNames,
} from "../../desktop/tunnel-subdomain.cjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import frp from "../../desktop/frp-helper.cjs";
import tsfunnel from "../../desktop/tsfunnel-helper.cjs";
import { root, temporary } from "./backend-test-helpers.mjs";

test("cloudflare_auth fast reconnect skips list/create/route, invalidates deleted tunnel cache, and protects http2 preference from control-plane errors", async (t) => {
  const dir = await temporary(t);
  const cfDir = path.join(dir, ".cloudflared");
  await mkdir(cfDir, { recursive: true });
  const initialTunnelId = "33333333-4444-4555-8666-777777777777";
  const recreatedTunnelId = "44444444-5555-4666-8777-888888888888";
  await writeFile(path.join(cfDir, "cert.pem"), "-----BEGIN ARGO TUNNEL TOKEN-----\ntest\n-----END ARGO TUNNEL TOKEN-----\n", "utf8");
  await writeFile(path.join(cfDir, `${initialTunnelId}.json`), `{"TunnelID":"${initialTunnelId}"}\n`, "utf8");
  await writeFile(path.join(cfDir, `${recreatedTunnelId}.json`), `{"TunnelID":"${recreatedTunnelId}"}\n`, "utf8");

  const cmdLogPath = path.join(dir, "cf-auth-cmds.jsonl");
  const preloadPath = path.join(dir, "fake-cf-fast-auth-preload.cjs");
  await writeFile(
    preloadPath,
    [
      '"use strict";',
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const Module = require("node:module");',
      'if (path.basename(process.argv[1] || "") === "tunnel") {',
      "  const args = process.argv.slice(1);",
      "  Module.runMain = () => {",
      '    const sub = args.includes("run") ? "run" : (args[1] || "unknown");',
      '    const protoIdx = args.indexOf("--protocol");',
      '    const proto = protoIdx >= 0 ? args[protoIdx + 1] : "";',
      '    const cfgIdx = args.indexOf("--config");',
      '    const cfgPath = cfgIdx >= 0 ? args[cfgIdx + 1] : "";',
      '    let cfgTunnelId = "";',
      '    if (cfgPath && fs.existsSync(cfgPath)) {',
      '      const yml = fs.readFileSync(cfgPath, "utf8");',
      '      const m = yml.match(/^tunnel:\\s*([^\\r\\n#]+)/m);',
      '      if (m) cfgTunnelId = m[1].trim();',
      "    }",
      '    if (process.env.__FAKE_CF_CMD_LOG) {',
      '      fs.appendFileSync(process.env.__FAKE_CF_CMD_LOG, JSON.stringify({ sub, proto, cfgTunnelId, args }) + "\\n", "utf8");',
      "    }",
      '    const mode = process.env.__FAKE_CF_FAST_MODE || "ok";',
      '    if (sub === "list") {',
      '      if (mode === "list_fail") {',
      '        process.stderr.write("failed to list tunnels: dial tcp api.cloudflare.com:443: i/o timeout\\n");',
      "        process.exit(1);",
      "      }",
      '      if (mode === "list_empty_create_exists") {',
      '        process.stdout.write("[]\\n");',
      "        process.exit(0);",
      "      }",
      '      if (mode === "stale_cache_recreate") {',
      '        process.stdout.write("[]\\n");',
      "        process.exit(0);",
      "      }",
      '      process.stdout.write(JSON.stringify([{ id: process.env.__FAKE_CF_TUNNEL_ID, name: "mcp-local-control" }]) + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (sub === "create") {',
      '      if (mode === "list_empty_create_exists") {',
      '        process.stderr.write("failed to create tunnel: tunnel with name already exists\\n");',
      "        process.exit(1);",
      "      }",
      '      const nextId = process.env.__FAKE_CF_CREATE_ID;',
      '      process.stdout.write("Created tunnel mcp-local-control with id " + nextId + "\\n");',
      "      process.exit(0);",
      "    }",
      '    if (sub === "route") {',
      "      process.exit(0);",
      "    }",
      '    if (sub === "run") {',
      '      if (mode === "stale_cache_recreate" && cfgTunnelId === process.env.__FAKE_CF_TUNNEL_ID) {',
      '        process.stderr.write("ERR Failed to serve tunnel connection error=\\"tunnel not found\\"\\n");',
      "        process.exit(1);",
      "      }",
      '      process.stderr.write("2026-12-11T10:00:01Z INF Registered tunnel connection connIndex=0\\n");',
      "      setInterval(() => {}, 1000);",
      "    }",
      "  };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );

  const readCmdLog = async () => {
    if (!existsSync(cmdLogPath)) return [];
    const raw = (await readFile(cmdLogPath, "utf8")).trim();
    return raw ? raw.split(/\r?\n/).map((l) => JSON.parse(l)) : [];
  };

  const prevNodeOptions = process.env.NODE_OPTIONS;
  const prevTunnelId = process.env.__FAKE_CF_TUNNEL_ID;
  const prevCreateId = process.env.__FAKE_CF_CREATE_ID;
  const prevCmdLog = process.env.__FAKE_CF_CMD_LOG;
  const prevFastMode = process.env.__FAKE_CF_FAST_MODE;

  const coordDir = path.join(dir, "coord");
  const manager1 = new RuntimeManager(root, { dataDir: dir, coordDir });
  manager1.cfConfigDir = cfDir;
  manager1.hasCloudflareCert = () => true;
  manager1.resolveCloudflaredBinary = () => process.execPath;
  manager1.settings.cfAuthHostname = "mcp-fast.example.com";
  manager1.settings.cfAuthTunnelName = "mcp-local-control";
  manager1.verifyPublicEndpoint = async () => true;
  manager1.rememberCloudflareProtocolPreference("http2", { reason: "test_seed" });

  let manager2 = null;
  let manager3 = null;
  try {
    const preloadOpt = `--require "${preloadPath.replace(/\\/g, "/")}"`;
    process.env.NODE_OPTIONS = prevNodeOptions ? `${prevNodeOptions} ${preloadOpt}` : preloadOpt;
    process.env.__FAKE_CF_TUNNEL_ID = initialTunnelId;
    process.env.__FAKE_CF_CREATE_ID = recreatedTunnelId;
    process.env.__FAKE_CF_CMD_LOG = cmdLogPath;

    // 1. Initial connect persists cloudflareAuth alongside remembered http2 preference
    process.env.__FAKE_CF_FAST_MODE = "ok";
    const origin1 = await manager1.connectAndVerifyTunnel("cloudflare_auth", manager1.generation, 14301, "sec-1");
    assert.equal(origin1, "https://mcp-fast.example.com");
    await manager1.killTunnelOnly();

    const state1 = JSON.parse(await readFile(manager1.tunnelStatePath, "utf8"));
    assert.equal(state1.preferredCloudflareProtocol, "http2");
    assert.equal(state1.cloudflareAuth.tunnelName, "mcp-local-control");
    assert.equal(state1.cloudflareAuth.tunnelId, initialTunnelId);
    assert.equal(state1.cloudflareAuth.hostname, "mcp-fast.example.com");
    assert.equal(state1.cloudflareAuth.credentialsFile, path.join(cfDir, `${initialTunnelId}.json`));
    const cmds1 = await readCmdLog();
    assert.deepEqual(cmds1.map((c) => c.sub), ["list", "route", "run"]);

    // 2. Fast Reconnect Path on restart/reconnect skips list/create/route completely and directly runs http2
    await rm(cmdLogPath, { force: true });
    manager2 = new RuntimeManager(root, { dataDir: dir, coordDir });
    manager2.cfConfigDir = cfDir;
    manager2.hasCloudflareCert = () => true;
    manager2.resolveCloudflaredBinary = () => process.execPath;
    manager2.settings.cfAuthHostname = "mcp-fast.example.com";
    manager2.settings.cfAuthTunnelName = "mcp-local-control";
    manager2.verifyPublicEndpoint = async () => true;

    const origin2 = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14302, "sec-2");
    assert.equal(origin2, "https://mcp-fast.example.com");
    await manager2.killTunnelOnly();
    const cmds2 = await readCmdLog();
    assert.deepEqual(cmds2.map((c) => c.sub), ["run"], "Fast reconnect must invoke only tunnel run");
    assert.equal(cmds2[0].proto, "http2");
    assert.equal(cmds2[0].cfgTunnelId, initialTunnelId);

    // 3. When hostname changes and tunnel list fails, local tunnelId + credentials for matching tunnelName are reused without calling tunnel create
    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "list_fail";
    manager2.settings.cfAuthHostname = "mcp-fast-v2.example.com";
    const origin2b = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14303, "sec-2b");
    assert.equal(origin2b, "https://mcp-fast-v2.example.com");
    await manager2.killTunnelOnly();
    const cmds2b = await readCmdLog();
    assert.equal(cmds2b.some((c) => c.sub === "create"), false, "Must NOT call tunnel create when tunnel list fails and local creds exist");
    assert.deepEqual(cmds2b.map((c) => c.sub), ["list", "route", "run"]);
    assert.equal(manager2.getPreferredCloudflareProtocol(), "http2");

    // 4. When cached tunnelId fails run because remote tunnel was deleted, clear stale cache, fall back to full list->create->route->run, and preserve http2
    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "stale_cache_recreate";
    const origin2c = await manager2.connectAndVerifyTunnel("cloudflare_auth", manager2.generation, 14304, "sec-2c");
    assert.equal(origin2c, "https://mcp-fast-v2.example.com");
    await manager2.killTunnelOnly();
    const cmds2c = await readCmdLog();
    assert.deepEqual(
      cmds2c.map((c) => `${c.sub}:${c.proto || ""}:${c.cfgTunnelId || ""}`),
      [
        `run:http2:${initialTunnelId}`,
        "list::",
        "create::",
        "route::",
        `run:http2:${recreatedTunnelId}`,
      ]
    );
    const state2c = JSON.parse(await readFile(manager2.tunnelStatePath, "utf8"));
    assert.equal(state2c.preferredCloudflareProtocol, "http2");
    assert.equal(state2c.cloudflareAuth.tunnelId, recreatedTunnelId);

    // 5. Fresh manager with NO local tunnel cache: tunnel list failure throws retryable network error without calling tunnel create and WITHOUT clearing http2
    const cleanDir = await temporary(t);
    manager3 = new RuntimeManager(root, { dataDir: cleanDir, coordDir: path.join(cleanDir, "coord") });
    manager3.cfConfigDir = cfDir;
    manager3.hasCloudflareCert = () => true;
    manager3.resolveCloudflaredBinary = () => process.execPath;
    manager3.settings.cfAuthHostname = "mcp-clean.example.com";
    manager3.settings.cfAuthTunnelName = "mcp-local-control";
    manager3.verifyPublicEndpoint = async () => true;
    manager3.rememberCloudflareProtocolPreference("http2", { reason: "test_protect" });

    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "list_fail";
    await assert.rejects(
      () => manager3.connectAndVerifyTunnel("cloudflare_auth", manager3.generation, 14305, "sec-3"),
      (err) => /列表失败/.test(err.message) && err.cfControlPlaneError === true && err.cfRetryable === true
    );
    const cmds3 = await readCmdLog();
    assert.deepEqual(cmds3.map((c) => c.sub), ["list"], "Must NOT call tunnel create or fallback to auto on tunnel list failure");
    assert.equal(manager3.getPreferredCloudflareProtocol(), "http2", "tunnel list failure must NOT clear remembered http2 preference");

    // 6. Control-plane "already exists" error during tunnel create must NOT clear remembered http2 preference or fall back to auto
    await rm(cmdLogPath, { force: true });
    process.env.__FAKE_CF_FAST_MODE = "list_empty_create_exists";
    await assert.rejects(
      () => manager3.connectAndVerifyTunnel("cloudflare_auth", manager3.generation, 14306, "sec-3"),
      /already exists/
    );
    const cmds3b = await readCmdLog();
    assert.deepEqual(cmds3b.map((c) => c.sub), ["list", "create"]);
    assert.equal(manager3.getPreferredCloudflareProtocol(), "http2", "tunnel create already exists must NOT clear remembered http2 preference");
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
    if (prevTunnelId === undefined) delete process.env.__FAKE_CF_TUNNEL_ID;
    else process.env.__FAKE_CF_TUNNEL_ID = prevTunnelId;
    if (prevCreateId === undefined) delete process.env.__FAKE_CF_CREATE_ID;
    else process.env.__FAKE_CF_CREATE_ID = prevCreateId;
    if (prevCmdLog === undefined) delete process.env.__FAKE_CF_CMD_LOG;
    else process.env.__FAKE_CF_CMD_LOG = prevCmdLog;
    if (prevFastMode === undefined) delete process.env.__FAKE_CF_FAST_MODE;
    else process.env.__FAKE_CF_FAST_MODE = prevFastMode;
    await manager1.dispose();
    if (manager2) await manager2.dispose();
    if (manager3) await manager3.dispose();
  }
});

test("tunnel reconnect exhaustion, unchanged-origin reload skip, hot-reload cancel grace, and loopback-first liveness keep local/LAN decoupled", async (t) => {
  const os = await import("node:os");
  t.mock.method(os.default || os, "networkInterfaces", () => ({
    "Wi-Fi": [{ address: "192.168.10.88", family: "IPv4", internal: false }],
  }));

  let localHealthStatus = 200;
  const localSrv = createHttpServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(localHealthStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: localHealthStatus === 200 }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => localSrv.listen(0, "127.0.0.1", resolve));
  const localPort = localSrv.address().port;
  t.after(() => new Promise((resolve) => localSrv.close(resolve)));

  const dir = await temporary(t);
  const mgr = new RuntimeManager(root, {
    dataDir: dir,
    reconnectDelaysMs: [20, 40],
    reconnectJitterRatio: 0,
    errorRecoveryIntervalMs: 60000,
    tunnelCancelBurstWindowMs: 5000,
    tunnelCancelBurstThreshold: 3,
    tunnelCancelBurstCooldownMs: 50,
    tunnelCancelBurstHotReloadGraceMs: 120,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgr.dispose());

  const makeLiveChild = (pid) => {
    const child = new EventEmitter();
    child.pid = pid;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    return child;
  };

  const liveBackend = makeLiveChild(888001);
  let cleanupCalls = 0;
  let killTunnelCalls = 0;
  let reloadCalls = 0;
  let spawnBackendCalls = 0;
  mgr.cleanupChildrenOnly = async () => {
    cleanupCalls += 1;
  };
  mgr.killTunnelOnly = async () => {
    killTunnelCalls += 1;
    mgr.tunnelChild = null;
  };
  mgr.notifyBackendReload = async () => {
    reloadCalls += 1;
    return true;
  };
  mgr.spawnBackend = async () => {
    spawnBackendCalls += 1;
  };
  mgr.ensureBackendSse = () => {};

  mgr.settings.connectionMode = "tunnel";
  mgr.settings.tunnelProvider = "cloudflare_auth";
  mgr.settings.allowLanAccess = true;
  mgr.activeProvider = "cloudflare_auth";
  mgr.backendChild = liveBackend;
  mgr.sessionPort = localPort;
  mgr.sessionSecret = "sec-decouple-test";
  mgr.publicOrigin = "https://mcp-stable.example.com";
  mgr.backendBindHost = "0.0.0.0";
  mgr.phase = "connected";
  mgr.generation = 1;

  // 1. Reconnect attempt while connecting keeps local & LAN webUiEndpoints available with tunnel_reconnecting
  mgr.connectAndVerifyTunnel = async () => "https://mcp-stable.example.com";
  mgr.scheduleTunnelReconnect(1, "cloudflare_auth", "transient drop");
  assert.equal(mgr.phase, "connecting");
  const snapReconnecting = mgr.getSnapshot();
  assert.equal(snapReconnecting.localBackendOnline, true);
  assert.equal(snapReconnecting.tunnelState, "reconnecting");
  assert.equal(snapReconnecting.webUiEndpoints.local.available, true);
  assert.equal(snapReconnecting.webUiEndpoints.lan.available, true);
  assert.equal(snapReconnecting.webUiEndpoints.public.available, false);
  assert.equal(snapReconnecting.webUiEndpoints.public.reason, "tunnel_reconnecting");

  // 2. Reconnect succeeding with unchanged publicOrigin & provider skips notifyBackendReload()
  await delay(60);
  assert.equal(mgr.phase, "connected");
  assert.equal(reloadCalls, 0, "unchanged publicOrigin + provider must skip notifyBackendReload");

  // 3. Reconnect succeeding with a NEW publicOrigin triggers notifyBackendReload() once
  mgr.connectAndVerifyTunnel = async () => "https://mcp-new-url.trycloudflare.com";
  mgr.scheduleTunnelReconnect(1, "cloudflare_auth", "rotated origin");
  await delay(60);
  assert.equal(mgr.phase, "connected");
  assert.equal(mgr.publicOrigin, "https://mcp-new-url.trycloudflare.com");
  assert.equal(reloadCalls, 1, "changed publicOrigin must call notifyBackendReload once");

  // 4. Exhausting reconnect (>maxAttempts) only calls killTunnelOnly(), NEVER cleanupChildrenOnly(), keeping local/LAN online
  mgr.reconnectAttempt = 2;
  mgr.scheduleTunnelReconnect(1, "cloudflare_auth", "isp outage");
  assert.equal(mgr.phase, "error");
  assert.equal(cleanupCalls, 0, "tunnel reconnect exhaustion must NEVER call cleanupChildrenOnly");
  assert.ok(killTunnelCalls >= 1, "tunnel reconnect exhaustion must call killTunnelOnly");
  assert.equal(mgr.backendChild, liveBackend, "live local backend child must stay attached");
  const snapOffline = mgr.getSnapshot();
  assert.equal(snapOffline.localBackendOnline, true);
  assert.equal(snapOffline.tunnelState, "offline");
  assert.equal(snapOffline.webUiEndpoints.local.available, true);
  assert.equal(snapOffline.webUiEndpoints.lan.available, true);
  assert.equal(snapOffline.webUiEndpoints.public.available, false);
  assert.equal(snapOffline.webUiEndpoints.public.reason, "tunnel_offline");
  mgr.clearErrorRecovery();

  // 5. Auto-recovery / retry reuses healthy live backend without spawning a new one, and keeps backend alive if tunnel still fails
  mgr.connectAndVerifyTunnel = async () => {
    throw new Error("still offline");
  };
  await mgr.startSession({ _autoRecover: true });
  assert.equal(mgr.phase, "error");
  assert.equal(spawnBackendCalls, 0, "auto-recovery must reuse live healthy local backend");
  assert.equal(cleanupCalls, 0, "failed tunnel auto-recovery must keep live local backend alive");
  assert.equal(mgr.backendChild, liveBackend);

  // When tunnel comes back on recovery with same origin/provider, reconnects cleanly without spawning backend
  mgr.connectAndVerifyTunnel = async () => {
    mgr.activeProvider = "cloudflare_auth";
    return "https://mcp-new-url.trycloudflare.com";
  };
  mgr.publicOrigin = "https://mcp-new-url.trycloudflare.com";
  mgr.activeProvider = "cloudflare_auth";
  await mgr.startSession({ _autoRecover: true });
  assert.equal(mgr.phase, "connected");
  assert.equal(spawnBackendCalls, 0);
  assert.equal(reloadCalls, 1, "auto-recovery reusing live backend with unchanged origin must skip notifyBackendReload");

  // 6. tunnelCancelBurst ignores hot-swap + post-hot-reload grace window, then logs redacted sample summary once grace ends
  const fakeTunnelChild = makeLiveChild(888002);
  mgr.tunnelChild = fakeTunnelChild;
  const noisyCancelLine =
    '2026-12-23T11:31:33Z ERR failed to proxy HTTP: Incoming request ended abruptly: context canceled originURL=http://127.0.0.1:24892/mcp?secret-key=SUPERSECRET123';
  mgr.backendHotSwapping = true;
  const duringSwap = mgr.recordTunnelProxyCancelEvent(fakeTunnelChild, noisyCancelLine, 10_000);
  assert.equal(duringSwap.triggered, false);
  assert.equal(duringSwap.reason, "hot_reload_grace");
  mgr.markBackendReloadCancelGrace(10_050);
  mgr.backendHotSwapping = false;
  const duringGrace = mgr.recordTunnelProxyCancelEvent(fakeTunnelChild, noisyCancelLine, 10_100);
  assert.equal(duringGrace.triggered, false);
  assert.equal(duringGrace.reason, "hot_reload_grace");

  mgr.triggerTunnelHealthCheck = async () => ({ checked: true, ok: true });
  let burstRes = null;
  for (let i = 0; i < 3; i += 1) {
    burstRes = mgr.recordTunnelProxyCancelEvent(fakeTunnelChild, noisyCancelLine, 10_300 + i * 10);
  }
  assert.equal(burstRes.triggered, true);
  assert.ok(burstRes.sample && burstRes.sample.includes("context canceled"));
  assert.equal(burstRes.sample.includes("SUPERSECRET123"), false, "cancel burst sample must redact secret-key");
  const tunnelLogText = await readFile(mgr.tunnelLogPath, "utf8");
  assert.match(tunnelLogText, /触发样本:.*context canceled/);
  assert.equal(tunnelLogText.includes("SUPERSECRET123"), false);

  // 7. Loopback-first probe: when real local backend loopback /health fails, Watchdog skips faulting public tunnel
  localHealthStatus = 503;
  let publicFetchCalled = false;
  mgr.fetchPublicUrl = async () => {
    publicFetchCalled = true;
    throw new Error("should not probe public when loopback is unhealthy");
  };
  const livenessWhenLocalDown = await mgr.probeTunnelLiveness({
    provider: "cloudflare_auth",
    origin: "https://mcp-stable.example.com",
  });
  assert.equal(livenessWhenLocalDown.ok, true);
  assert.equal(livenessWhenLocalDown.localUnhealthySkipped, true);
  assert.equal(livenessWhenLocalDown.reason, "local_backend_unhealthy_skipped");
  assert.equal(publicFetchCalled, false, "must skip public probe when local loopback health fails");

  // 8. Verify 9-locale copy keys for decoupled local/LAN vs tunnel status
  const { UI_LOCALES, getUiCopy } = await import("../../src/ui/copy.js");
  for (const lang of Object.keys(UI_LOCALES)) {
    const c = getUiCopy(lang);
    assert.ok(c.remoteModal.tunnelReconnecting, `${lang}: remoteModal.tunnelReconnecting`);
    assert.ok(c.remoteModal.tunnelOffline, `${lang}: remoteModal.tunnelOffline`);
    assert.ok(c.desktop.tray.localOnlineTunnelReconnecting, `${lang}: desktop.tray.localOnlineTunnelReconnecting`);
    assert.ok(c.desktop.tray.localOnlineTunnelOffline, `${lang}: desktop.tray.localOnlineTunnelOffline`);
    assert.ok(c.desktop.connect.localOnlineTag, `${lang}: desktop.connect.localOnlineTag`);
    assert.ok(c.desktop.connect.statusLocalTunnelReconnecting, `${lang}: desktop.connect.statusLocalTunnelReconnecting`);
    assert.ok(c.desktop.connect.statusLocalTunnelOffline, `${lang}: desktop.connect.statusLocalTunnelOffline`);
    assert.ok(c.desktop.connect.tunnelOfflineHint, `${lang}: desktop.connect.tunnelOfflineHint`);
  }
});

test("Windows inspectProcessIdentity falls back to tasklist on PowerShell timeout and defaultKillOrphanedChildPid waits for exit", async (t) => {
  const coordMod = await import("../../src/core/instance-coordination.cjs");
  const coord = coordMod.default || coordMod;
  const tmpRoot = await temporary(t);
  const coordDir = path.join(tmpRoot, "coord");
  const dataDir = path.join(tmpRoot, "data-default");

  const aliveProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(() => {
    try { aliveProc.kill("SIGKILL"); } catch {}
  });

  // 1. PowerShell timeout -> tasklist.exe reports unrelated process -> owner_pid_reused_name reclaims lease
  const calls = [];
  const reused = coord.inspectProcessIdentity(aliveProc.pid, {
    platform: "win32",
    execFileSyncFn: (bin) => {
      calls.push(path.basename(String(bin)).toLowerCase());
      if (/powershell/i.test(String(bin))) {
        const err = new Error("ETIMEDOUT");
        err.code = "ETIMEDOUT";
        throw err;
      }
      return `"notepad.exe","${aliveProc.pid}","Console","1","10,240 K"\r\n`;
    },
  });
  assert.deepEqual(reused, { alive: true, name: "notepad", startTimeMs: 0 });
  assert.deepEqual(calls, ["powershell.exe", "tasklist.exe"]);

  const cfMeta = coord.buildFixedTunnelResourceKeys({
    provider: "cloudflare_auth",
    hostname: "fallback.example.test",
    cfTunnelId: "11111111-2222-4333-8444-555555555555",
  });
  const leasePath = coord.buildTunnelLeaseFilePath(coordDir, cfMeta.keys[0]);
  await mkdir(path.dirname(leasePath), { recursive: true });
  await writeFile(
    leasePath,
    JSON.stringify({
      resourceKey: cfMeta.keys[0],
      provider: "cloudflare_auth",
      displayTarget: "fallback.example.test",
      ownerPid: aliveProc.pid,
      ownerProcName: "localmcp",
      ownerChildPid: 0,
      ownerInstanceId: "desktop:default",
      ownerMode: "desktop",
      ownerDataDir: dataDir,
      token: "stale-timeout-tok",
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
      heartbeatAt: new Date(Date.now() - 120_000).toISOString(),
    }),
    "utf8"
  );
  const reclaimed = coord.acquireTunnelLease({
    coordDir,
    provider: "cloudflare_auth",
    displayTarget: "fallback.example.test",
    keys: cfMeta.keys,
    owner: { pid: process.pid, instanceId: "desktop:default", dataDir, mode: "desktop" },
    inspectProcessFn: (pid) =>
      pid === aliveProc.pid
        ? coord.inspectProcessIdentity(pid, {
            platform: "win32",
            execFileSyncFn: (bin) => {
              if (/powershell/i.test(String(bin))) throw new Error("timeout");
              return `"notepad.exe","${aliveProc.pid}","Console","1","10,240 K"\r\n`;
            },
          })
        : { alive: true, name: "localmcp", startTimeMs: Date.now() - 1000 },
  });
  assert.equal(reclaimed.ok, true, "tasklist fallback must reclaim lease held by reused unrelated PID");
  reclaimed.lease.release();

  // 2. PowerShell timeout -> tasklist.exe reports INFO: No tasks -> alive: false
  const dead = coord.inspectProcessIdentity(aliveProc.pid, {
    platform: "win32",
    execFileSyncFn: (bin) => {
      if (/powershell/i.test(String(bin))) throw new Error("timeout");
      return "INFO: No tasks are running which match the specified criteria.\r\n";
    },
  });
  assert.deepEqual(dead, { alive: false, name: "", startTimeMs: 0 });

  // 3. defaultKillOrphanedChildPid waits for bounded exit lag after taskkill instead of failing immediately
  let checks = 0;
  let taskkillCalled = false;
  const killed = coord.defaultKillOrphanedChildPid(424242, {
    platform: "win32",
    waitMs: 400,
    pollIntervalMs: 15,
    isPidAliveFn: () => {
      checks += 1;
      return checks <= 3;
    },
    execFileSyncFn: (bin) => {
      if (/taskkill/i.test(String(bin))) taskkillCalled = true;
    },
  });
  assert.equal(taskkillCalled, true);
  assert.equal(killed, true, "must wait for Windows handle teardown lag after taskkill");
  assert.ok(checks >= 4, `expected polling checks >= 4, got ${checks}`);
});

test("fixed-tunnel conflict fallback to local suppresses bogus quick watchdog and auto-recovers once lease clears", async (t) => {
  const coordMod = await import("../../src/core/instance-coordination.cjs");
  const coord = coordMod.default || coordMod;
  const tmpRoot = await temporary(t);
  const coordDir = path.join(tmpRoot, "coord");
  const dirA = path.join(tmpRoot, "holder");
  const dirB = path.join(tmpRoot, "desktop");

  const holderProc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(() => {
    try { holderProc.kill("SIGKILL"); } catch {}
  });

  const hostname = "fixed-reconnect.example.test";
  const keysMeta = coord.buildFixedTunnelResourceKeys({
    provider: "cloudflare_auth",
    hostname,
  });
  const holderLeaseRes = coord.acquireTunnelLease({
    coordDir,
    provider: "cloudflare_auth",
    displayTarget: hostname,
    keys: keysMeta.keys,
    owner: {
      pid: holderProc.pid,
      instanceId: "desktop:default",
      dataDir: dirA,
      port: 24892,
      mode: "desktop",
    },
  });
  assert.equal(holderLeaseRes.ok, true);
  t.after(() => holderLeaseRes.lease.release());

  const mgr = new RuntimeManager(root, {
    dataDir: dirB,
    coordDir,
    instanceId: "desktop:default",
    reconnectDelaysMs: [15, 30],
    reconnectJitterRatio: 0,
    tunnelConflictRecoveryDelaysMs: [30, 50],
    tunnelConflictRecoveryMaxAttempts: 10,
    allowQuickFallbackOnConflict: true,
    hasActiveTunInterface: () => false,
  });
  t.after(() => mgr.dispose());

  let reloadCalls = 0;
  let quickAttempts = 0;
  let fixedSuccesses = 0;
  mgr.settings.connectionMode = "tunnel";
  mgr.settings.tunnelProvider = "cloudflare_auth";
  mgr.settings.cfAuthHostname = hostname;
  mgr.settings.cfAuthTunnelName = "mcp-local-control";
  mgr.activeProvider = "cloudflare_auth";
  mgr.sessionPort = 24892;
  mgr.sessionSecret = "sec-lease-recover";
  mgr.publicOrigin = `https://${hostname}`;
  mgr.phase = "connected";
  mgr.generation = 1;
  mgr.resolveCloudflaredBinary = () => process.execPath;
  mgr.killTunnelOnly = async () => {
    mgr.releaseActiveTunnelLease();
    mgr.tunnelChild = null;
  };
  mgr.notifyBackendReload = async () => {
    reloadCalls += 1;
    return true;
  };
  mgr._connectSingleTunnelProvider = async (candidate) => {
    if (candidate === "cloudflare_quick") {
      quickAttempts += 1;
      throw new Error('Streamable HTTP error: Error POSTing to endpoint: {"success":false,"result":null,"errors":[{"code":10005,"message":"Method Not Allowed"}]}');
    }
    const lease = mgr.acquireFixedTunnelLease("cloudflare_auth", { hostname, cfTunnelName: "mcp-local-control" }, mgr.sessionPort);
    assert.ok(lease);
    fixedSuccesses += 1;
    return `https://${hostname}`;
  };

  // Trigger reconnect while live holder holds the fixed-tunnel lease and quick fallback fails with 10005
  mgr.scheduleTunnelReconnect(1, "cloudflare_auth", "ready_connections_zero");
  await delay(100);

  assert.equal(quickAttempts, 1);
  assert.equal(mgr.phase, "connected");
  assert.equal(mgr.activeProvider, "local");
  assert.equal(mgr.sessionForcedLocal, true);
  assert.equal(mgr.tunnelWatchdogTimer, null, "local conflict fallback must NOT start bogus cloudflare_quick watchdog");
  assert.equal(existsSync(holderLeaseRes.lease.files[0]), true, "live holder lease must stay untouched");
  assert.equal(fixedSuccesses, 0);
  assert.ok(mgr.tunnelConflictRecoveryTimer || mgr.tunnelConflictRecoveryInFlight, "conflict recovery timer must be armed");

  // Once holder releases its fixed-tunnel lease, recovery timer automatically exits local-only and restores cloudflare_auth
  holderLeaseRes.lease.release();
  for (let i = 0; i < 40 && mgr.activeProvider !== "cloudflare_auth"; i += 1) {
    await delay(25);
  }
  assert.equal(mgr.sessionForcedLocal, false, "sessionForcedLocal must clear after lease recovery");
  assert.equal(mgr.tunnelConflictNotice, null, "tunnelConflictNotice must clear after lease recovery");
  assert.equal(mgr.activeProvider, "cloudflare_auth");
  assert.equal(mgr.publicOrigin, `https://${hostname}`);
  assert.equal(fixedSuccesses, 1);
  assert.ok(reloadCalls >= 2, "must reload backend on downgrade to local and on recovery to cloudflare_auth");
  assert.ok(mgr.tunnelWatchdogTimer, "cloudflare_auth watchdog must resume after recovery");
});
