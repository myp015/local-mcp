import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";

import { createFileTransferStore } from "../../src/core/file-transfer-store.js";
import { createFileTransferRoutes } from "../../src/ui/file-transfer-routes.js";
import { renderFileTransferEntryCardMarkup, renderFileTransferViewMarkup } from "../../src/ui/public/file-transfer-module.js";
import { getUiCopy } from "../../src/ui/copy.js";

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

test("Playwright verifies /drop/<token> live sync across PC & mobile viewports plus workbench markup", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "lmcp-ft-pw-"));
  const recvDir = path.join(root, "recv");
  const pcFile = path.join(root, "host-demo.txt");
  const pcContent = Buffer.from("Live drop from Windows PC!");
  writeFileSync(pcFile, pcContent);

  const staticDir = path.resolve("src/ui/public");
  let routesRef = null;
  const store = createFileTransferStore({
    config: { state: { port: 0, serverName: "WinPC", allowPublicShare: true, readOnly: false } },
    receiveDir: recvDir,
    onEvent: (ev) => routesRef?.handleStoreEvent?.(ev),
  });
  const room = store.createDropRoom({ ttlKey: "1h", title: "SyncRoom" });
  await store.registerLocalFiles(room.roomId, [pcFile], { senderName: "WinPC" });

  const routes = createFileTransferRoutes({
    config: { state: { port: 0, serverName: "WinPC", allowPublicShare: true, readOnly: false } },
    transferStore: store,
    transferCoordinator: {
      listOwnPeerDevices: () => [{ deviceId: "mac1", alias: "MacBook-Air", online: true, directLan: true }],
      broadcastPersonalItem: async () => {},
      syncPersonalFromPeer: async () => 0,
    },
    webrtcMgr: { createPeer: () => { throw new Error("stub"); }, getPeer: () => null },
    getBrowserIceServers: () => [],
    sendSsrHtml: (req, res, html, headers, status = 200) => {
      res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", ...headers });
      res.end(html);
    },
    getAssetVersion: () => "pw",
    resolveUiAuth: () => ({ authenticated: true, isOwner: true }),
    resolveStrictLivePermission: () => ({ permission: "owner", canWrite: true }),
    securityHeaders: { "X-Frame-Options": "DENY" },
  });
  routesRef = routes;

  const mimeMap = { ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff2": "font/woff2" };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.startsWith("/drop/")) return void routes.handlePublicDropPage(req, res, url);
    if (url.pathname.startsWith("/api/drop/")) return void routes.handlePublicDropApi(req, res, url);
    if (url.pathname === "/wb-mock") {
      const zh = getUiCopy("zh").transfer;
      const html = `<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/styles.css"></head><body style="margin:0;height:100vh;background:#111110;color:#f2efe9">
        <div style="padding:12px;max-width:340px">${renderFileTransferEntryCardMarkup({ copy: zh, unreadCount: 2 })}</div>
        <div style="height:calc(100vh - 90px)">${renderFileTransferViewMarkup({
          ftState: { selected: { kind: "room", id: "personal" }, rooms: store.listRooms(), items: store.listItems(room.roomId), qrOpen: true, qrInfo: { qrSvg: "<svg viewBox='0 0 10 10'><rect width='10' height='10'/></svg>" } },
          peers: [{ deviceId: "mac1", alias: "MacBook-Air", online: true, directLan: true }],
          copy: zh,
        })}</div>
      </body></html>`;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (url.pathname.startsWith("/assets/")) {
      const rel = url.pathname.slice("/assets/".length);
      const fp = path.join(staticDir, rel);
      try {
        const buf = readFileSync(fp);
        res.writeHead(200, { "Content-Type": mimeMap[path.extname(fp)] || "application/octet-stream" });
        res.end(buf);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });

  try {
    // 1. Check workbench mock layout across viewports (1440, 1024, 375)
    for (const vp of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 375, height: 812 }]) {
      const ctx = await browser.newContext({ viewport: vp });
      const page = await ctx.newPage();
      const errs = [];
      page.on("pageerror", (e) => errs.push(e.message));
      await page.goto(`${origin}/wb-mock`, { waitUntil: "domcontentloaded" });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false, `Horizontal overflow at ${vp.width}x${vp.height}`);
      assert.equal(errs.length, 0, `Page errors at ${vp.width}x${vp.height}: ${errs.join("; ")}`);
      await ctx.close();
    }

    // 2. Two independent browser contexts (PC desktop + Mobile phone) open /drop/<token> and sync live
    const pcCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const phoneCtx = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true });
    const pcPage = await pcCtx.newPage();
    const phonePage = await phoneCtx.newPage();
    const errs = [];
    pcPage.on("pageerror", (e) => errs.push(`pc:${e.message}`));
    phonePage.on("pageerror", (e) => errs.push(`phone:${e.message}`));

    await pcPage.goto(`${origin}/drop/${room.token}`, { waitUntil: "domcontentloaded" });
    await phonePage.goto(`${origin}/drop/${room.token}`, { waitUntil: "domcontentloaded" });

    await pcPage.waitForSelector('text=host-demo.txt');
    await phonePage.waitForSelector('text=host-demo.txt');

    // Phone checks zero horizontal overflow
    const phoneOverflow = await phonePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(phoneOverflow, false, "Phone /drop overflow detected");

    // Phone sends text -> PC receives live via SSE
    await phonePage.fill("#drop-text-input", "SYNC_FROM_PHONE_42");
    await phonePage.click("#drop-send-btn");
    await pcPage.waitForSelector('text=SYNC_FROM_PHONE_42', { timeout: 5000 });

    // Phone uploads a file -> PC receives live via SSE and saved file matches SHA-256
    const phoneUploadPath = path.join(root, "phone-pic.bin");
    const phonePayload = Buffer.alloc(96_000, 0x5a);
    writeFileSync(phoneUploadPath, phonePayload);
    await phonePage.setInputFiles("#drop-file-input", phoneUploadPath);
    await pcPage.waitForSelector('text=phone-pic.bin', { timeout: 8000 });

    const uploadedItem = store.listItems(room.roomId).find((i) => i.fileName === "phone-pic.bin");
    assert.ok(uploadedItem, "uploaded item missing in store");
    assert.equal(sha256(readFileSync(uploadedItem.savedPath)), sha256(phonePayload));
    assert.equal(errs.length, 0, errs.join("; "));

    await pcCtx.close();
    await phoneCtx.close();
  } finally {
    await browser.close();
    routes.dispose();
    store.dispose();
    await new Promise((r) => server.close(r));
    rmSync(root, { recursive: true, force: true });
  }
});
