import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");

function readRepo(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("1. Collapsible release notes are consistent across Desktop, Web, and Android", () => {
  const desktopApp = readRepo("desktop/renderer-src/App.jsx");
  assert.match(desktopApp, /useState\(false\).*releaseNotesExpanded|const \[releaseNotesExpanded, setReleaseNotesExpanded\] = useState\(false\)/);
  assert.match(desktopApp, /data-release-notes-toggle="true"/);
  assert.match(desktopApp, /data-release-notes-body="true"/);

  const webApp = readRepo("src/ui/public/app.js");
  assert.match(webApp, /meReleaseNotesExpanded:\s*false/);
  assert.match(webApp, /data-action="toggle-release-notes"/);
  assert.match(webApp, /data-release-notes-body="true"/);

  const mobileTabs = readRepo("src/ui/public/mobile-tabs-module.js");
  assert.match(mobileTabs, /releaseNotesExpanded\s*=\s*false/);
  assert.match(mobileTabs, /data-action="toggle-release-notes"/);
  assert.match(mobileTabs, /data-release-notes-body="true"/);
});

test("2. Desktop and Mobile/Web render unified Device Detail view on device click", () => {
  const desktopApp = readRepo("desktop/renderer-src/App.jsx");
  assert.match(desktopApp, /import\("\.\/DeviceDetailModal\.jsx"\)/);
  assert.match(desktopApp, /setDetailDeviceId\(devId\)/);
  assert.match(desktopApp, /<DeviceDetailModal/);

  const detailModal = readRepo("desktop/renderer-src/DeviceDetailModal.jsx");
  assert.match(detailModal, /data-device-detail-dialog="true"/);
  assert.match(detailModal, /data-device-detail-name-input="true"/);
  assert.match(detailModal, /data-device-detail-note-input="true"/);
  assert.match(detailModal, /data-device-detail-copy-url="true"/);
  assert.match(detailModal, /data-device-detail-copy-key="true"/);
  assert.match(detailModal, /data-device-detail-perm=\{val\}/);
  assert.match(detailModal, /data-device-detail-owner-access="true"/);
  assert.match(detailModal, /data-device-detail-owner-confirm="true"/);
  assert.doesNotMatch(detailModal, /\bwindow\.(?:confirm|alert|prompt)\b/);
  assert.match(detailModal, /data-device-detail-remove="true"/);

  const mobileTabs = readRepo("src/ui/public/mobile-tabs-module.js");
  assert.match(mobileTabs, /data-connect-subview="device"/);
  assert.match(mobileTabs, /data-action="connect-probe-device"/);
  assert.match(mobileTabs, /data-action="peer-toggle-permission"/);
});

test("2b. Desktop 02 // Devices row avoids clipping and DeviceDetailModal exposes real self/remote controls", () => {
  const desktopApp = readRepo("desktop/renderer-src/App.jsx");
  const rowStart = desktopApp.indexOf("data-devices-panel-row={devId}");
  assert.ok(rowStart > 0);
  const rowEnd = desktopApp.indexOf("</button>", rowStart);
  assert.ok(rowEnd > rowStart);
  const rowSlice = desktopApp.slice(rowStart, rowEnd);
  assert.match(rowSlice, /flex w-full shrink-0 cursor-pointer flex-col gap-1\.5 rounded-\[2px\] border border-border bg-card\/75 px-2\.5 py-2\.5/);
  assert.match(rowSlice, /pl-\[36px\] font-mono text-\[13px\] leading-\[1\.35\] tabular-nums/);
  assert.doesNotMatch(rowSlice, /pl-\[36px\] font-mono text-\[13px\] leading-none/);

  // Real App.jsx wiring into DeviceDetailModal
  const modalStart = desktopApp.indexOf("<DeviceDetailModal");
  assert.ok(modalStart > 0);
  const modalEnd = desktopApp.indexOf("/>", modalStart);
  assert.ok(modalEnd > modalStart);
  const modalSlice = desktopApp.slice(modalStart, modalEnd);
  assert.match(modalSlice, /selfPermissions=\{state\.permissions \|\| null\}/);
  assert.match(modalSlice, /permDefs=\{permDefs\}/);
  assert.match(modalSlice, /onSetPermissionTier=\{setPermissionTier\}/);
  assert.match(modalSlice, /onTogglePermission=\{toggleSinglePerm\}/);
  assert.match(modalSlice, /api\.invoke\("copyConnectorUrl"\)/);
  assert.match(modalSlice, /openWorkbench\(\)/);
  assert.match(modalSlice, /setView\("perms"\)/);
  assert.match(modalSlice, /setPeerModalOpen\(true\)/);
  assert.match(modalSlice, /api\.invoke\("openExternalUrl", \{ url: targetUrl \}\)/);

  const detailModal = readRepo("desktop/renderer-src/DeviceDetailModal.jsx");
  assert.match(detailModal, /data-device-detail-self-manage="true"/);
  assert.match(detailModal, /data-device-detail-self-perm="readonly"/);
  assert.match(detailModal, /data-device-detail-self-perm="full"/);
  assert.match(detailModal, /data-device-detail-perm-switch=\{item\.key\}/);
  assert.match(detailModal, /key:\s*"FS_READ"/);
  assert.match(detailModal, /key:\s*"SENSITIVE_PATH_GUARD"/);
  assert.match(detailModal, /data-device-detail-all-perms="true"/);
  assert.match(detailModal, /data-device-detail-open-workbench="true"/);
  assert.match(detailModal, /data-device-detail-peer-summary="true"/);
  assert.match(detailModal, /data-device-detail-open-remote-workbench="true"/);
  assert.match(detailModal, /data-device-detail-open-peer-manager="true"/);
  assert.match(detailModal, /data-device-detail-version-section="true"/);
  assert.match(detailModal, /data-device-detail-check-update="true"/);
  assert.doesNotMatch(detailModal, /\bwindow\.(?:confirm|alert|prompt)\b/);

  // Desktop restrained top update banner & unified UpdatePromptModal
  assert.match(desktopApp, /data-desktop-update-banner="true"/);
  assert.match(desktopApp, /data-desktop-update-banner-close="true"/);
  assert.match(desktopApp, /import\("\.\/UpdatePromptModal\.jsx"\)/);
  const updateModal = readRepo("desktop/renderer-src/UpdatePromptModal.jsx");
  assert.match(updateModal, /data-desktop-update-modal="true"/);
  assert.match(updateModal, /data-desktop-update-skip="true"/);
  assert.match(updateModal, /data-desktop-update-later="true"/);
  assert.match(updateModal, /data-desktop-update-now="true"/);
  assert.doesNotMatch(updateModal, /\bwindow\.(?:confirm|alert|prompt)\b/);
});

test("3. resolveEffectiveDeviceLatency distinguishes client-direct vs via-master combined latency", async () => {
  const { resolveEffectiveDeviceLatency, probeOriginWithLatency, probeBestDeviceClientLatency } = await import(
    "../../src/ui/public/mobile-connect-helpers.js"
  );

  // Direct client probe overrides host->peer rtt
  const direct = resolveEffectiveDeviceLatency(
    { deviceId: "peer-1", online: true, rttMs: 95 },
    { clientProbe: { ok: true, rttMs: 6, kind: "lan" }, activeHostRttMs: 22, copy: { latencyClientDirect: "Direct", latencyViaMaster: "Via host" } }
  );
  assert.equal(direct.mode, "direct");
  assert.equal(direct.rttMs, 6);
  assert.equal(direct.label, "6 ms · Direct");

  // Without direct probe, combine viewer->host RTT + host->peer RTT
  const viaMaster = resolveEffectiveDeviceLatency(
    { deviceId: "peer-1", online: true, rttMs: 30 },
    { clientProbe: null, activeHostRttMs: 18, copy: { latencyClientDirect: "Direct", latencyViaMaster: "Via host" } }
  );
  assert.equal(viaMaster.mode, "via_master");
  assert.equal(viaMaster.rttMs, 48);
  assert.equal(viaMaster.label, "~48 ms · Via host");

  // probeOriginWithLatency rejects mismatched deviceId
  const fakeFetchMismatch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, deviceId: "other-device" }),
  });
  const mismatchRes = await probeOriginWithLatency("https://a.example.com", "expected-dev", 1000, fakeFetchMismatch);
  assert.equal(mismatchRes.ok, false);
  assert.equal(mismatchRes.mismatch, true);

  // probeBestDeviceClientLatency picks fastest reachable candidate
  const fakeFetchRace = async (url) => {
    const isLan = url.startsWith("http://192.168.");
    await new Promise((r) => setTimeout(r, isLan ? 5 : 40));
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, deviceId: "dev-fast" }),
    };
  };
  const best = await probeBestDeviceClientLatency(
    ["https://slow.example.com", "http://192.168.1.10:3456"],
    "dev-fast",
    1500,
    fakeFetchRace
  );
  assert.equal(best.ok, true);
  assert.equal(best.origin, "http://192.168.1.10:3456");
  assert.equal(best.kind, "lan");
});

test("4. Backend direct-session endpoint and Android/Web failover wiring exist", () => {
  const apiJs = readRepo("src/ui/api.js");
  assert.match(apiJs, /pathname === "\/api\/ui\/direct-session"/);
  assert.match(apiJs, /\/ui\\\/direct-session/);

  const bridgeKt = readRepo("android/app/src/main/java/net/localmcp/mobile/MobileBridge.kt");
  assert.match(bridgeKt, /fun upsertStandbyDevice\(recordJson: String\): Boolean/);
  assert.match(
    bridgeKt,
    /fun upsertStandbyDevice[\s\S]*?setActive\s*=\s*false[\s\S]*?allowAutoActivate\s*=\s*false[\s\S]*?preserveExistingMeta\s*=\s*true/
  );

  const deviceStoreKt = readRepo("android/app/src/main/java/net/localmcp/mobile/SecureDeviceStore.kt");
  assert.match(deviceStoreKt, /preserveExistingMeta:\s*Boolean\s*=\s*false/);
  assert.match(deviceStoreKt, /existing\?\.lastActiveAt\s*\?:\s*0L/);
  assert.match(deviceStoreKt, /existing\.alias\.isNotBlank\(\)\s*&&\s*existing\.alias\s*!=\s*existing\.deviceId/);

  const bridgeJs = readRepo("src/ui/public/mobile-bridge.js");
  assert.match(bridgeJs, /export function upsertStandbyMobileDevice/);

  const transportJs = readRepo("src/peers/transport.js");
  assert.match(transportJs, /directSessionReady:\s*Boolean\(peer\?\.config\?\.ownerAccessGranted\)/);

  const gatewayJs = readRepo("src/peers/mcp-gateway.js");
  assert.match(gatewayJs, /directSessionReady:\s*Boolean\(live\?\.directSessionReady\)/);

  const webApp = readRepo("src/ui/public/app.js");
  assert.match(webApp, /syncOwnPeersForFailover/);
  assert.match(webApp, /d\.directSessionReady === true/);
  const syncStart = webApp.indexOf("async function syncOwnPeersForFailover");
  const syncEnd = webApp.indexOf("async function tryFailoverToOnlineDevice", syncStart);
  assert.ok(syncStart >= 0 && syncEnd > syncStart);
  assert.doesNotMatch(webApp.slice(syncStart, syncEnd), /\/ui\/connection-info/);
  assert.match(webApp, /tryFailoverToOnlineDevice/);
});

test("5. Desktop workbenchApiRequest allows GET /api/peers/:id/ui/connection-info and rejects unsafe paths/methods", async () => {
  const { createRequire } = await import("node:module");
  const http = await import("node:http");
  const require = createRequire(import.meta.url);
  const { RuntimeManager } = require("../../desktop/runtime-manager.cjs");

  const calls = [];
  const stubServer = http.createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    res.writeHead(200, {
      "content-type": "application/json",
      "x-localmcp-peer-device": "and_v2359a",
    });
    res.end(JSON.stringify({ ok: true, deviceId: "and_v2359a", url: "https://phone.example/mcp?secret-key=k1", secretKey: "k1" }));
  });
  await new Promise((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
  const { port } = stubServer.address();

  try {
    const fakeRuntime = {
      ensureDesktopWorkbench: async () => ({ ready: true, port, uiToken: "owner_tok_test" }),
    };
    const invoke = (payload) => RuntimeManager.prototype.workbenchApiRequest.call(fakeRuntime, payload);

    const okRes = await invoke({ method: "GET", pathname: "/api/peers/and_v2359a/ui/connection-info" });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.deviceId, "and_v2359a");
    assert.equal(okRes.peerDeviceId, "and_v2359a");
    assert.equal(okRes.secretKey, "k1");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].auth, "Bearer owner_tok_test");

    // Peer update proxy endpoints (GET update-status, POST update/check, POST update/apply) are allowed
    const updStatusRes = await invoke({ method: "GET", pathname: "/api/peers/mac_air_1/ui/update-status" });
    assert.equal(updStatusRes.ok, true);
    const updCheckRes = await invoke({ method: "POST", pathname: "/api/peers/mac_air_1/ui/update/check", body: { force: true } });
    assert.equal(updCheckRes.ok, true);
    const updApplyRes = await invoke({ method: "POST", pathname: "/api/peers/mac_air_1/ui/update/apply", body: { force: true } });
    assert.equal(updApplyRes.ok, true);
    assert.equal(calls.length, 4);

    // Unsafe methods and traversal/query paths must be rejected before hitting backend
    for (const bad of [
      { method: "POST", pathname: "/api/peers/and_v2359a/ui/connection-info" },
      { method: "PUT", pathname: "/api/peers/and_v2359a/ui/connection-info" },
      { method: "POST", pathname: "/api/peers/mac_air_1/ui/update-status" },
      { method: "GET", pathname: "/api/peers/mac_air_1/ui/update/check" },
      { method: "GET", pathname: "/api/peers/mac_air_1/ui/update/apply" },
      { method: "GET", pathname: "/api/peers/../ui/connection-info" },
      { method: "GET", pathname: "/api/peers/%2e%2e/ui/connection-info" },
      { method: "GET", pathname: "/api/peers/a%2Fb/ui/connection-info" },
      { method: "GET", pathname: "/api/peers/and_v2359a/ui/connection-info?x=1" },
      { method: "GET", pathname: "/api/peers/and_v2359a/ui/sessions" },
    ]) {
      const rejected = await invoke(bad);
      assert.equal(rejected.ok, false, `expected rejection for ${JSON.stringify(bad)}`);
      assert.equal(rejected.error, "Unsupported workbench API path");
    }
    assert.equal(calls.length, 4);
  } finally {
    await new Promise((resolve) => stubServer.close(resolve));
  }
});
