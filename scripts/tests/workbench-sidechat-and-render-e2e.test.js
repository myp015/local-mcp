import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createUiRouter } from "../../src/ui/api.js";

test("Playwright E2E: Side Chat context/isolation, Browser tab coexistence, Mermaid/LaTeX DOM, and Bot internal block hiding", { timeout: 90_000 }, async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-wb-5items-"));
  const projDir = path.join(tmpDir, "proj");
  await mkdir(path.join(projDir, ".git"), { recursive: true });

  const secretKey = randomUUID();
  const cfg = createRuntimeConfig({
    cwd: projDir,
    env: {
      SECRET_KEY: secretKey,
      ALLOWED_ROOTS: projDir,
      LOCAL_CONTROL_ALLOW_AGENTS: "true",
    },
  });
  const auth = createAuthService({ config: cfg });
  const audit = createAuditLogger({ auditDir: path.join(tmpDir, "audit") });
  const agentHub = createAgentHub({ baseDir: path.join(tmpDir, "tasks"), defaultCwd: projDir, providers: new Map() });
  const router = createUiRouter({
    config: cfg,
    auth,
    audit,
    agentHub,
    homeDir: tmpDir,
    dbPath: path.join(tmpDir, "ui-cache.sqlite"),
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/embed-demo") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body><h1 id='demo-ok'>BrowserTabReady</h1></body></html>");
      return;
    }
    const handled = await router.handle(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end("not found");
    }
  });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (!router.handleUpgrade?.(req, socket, head, url)) {
      socket.destroy();
    }
  });

  let browser = null;
  t.after(async () => {
    try { await browser?.close(); } catch {}
    try { router.close(); } catch {}
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ key: secretKey }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = loginRes.headers.get("set-cookie").split(";", 1)[0].split("=");

  const normProj = projDir.replaceAll("\\", "/").toLowerCase();
  const sessionA = {
    id: "codex:sess-a",
    engine: "codex",
    sessionId: "sess-a",
    cwd: projDir,
    projectKey: normProj,
    projectPath: projDir,
    projectName: "proj",
    title: "[Bot CONTEXT] Hidden Title Leak",
    preview: "[Bot SOUL] Hidden preview\n[Owner Message]\nClean preview text",
    status: "ready",
    canReply: true,
    updatedAt: new Date().toISOString(),
    timeline: [
      {
        kind: "user",
        seq: 1,
        text: "[Bot CONTEXT]\nYou are secret.\n[Bot Auto Start]\nGreet briefly.",
        time: new Date().toISOString(),
      },
      {
        kind: "user",
        seq: 2,
        text: "[Bot SOUL]\nInternal persona\n[Owner Message]\nExplain Alpha architecture",
        time: new Date().toISOString(),
      },
      {
        kind: "user",
        seq: 3,
        text: "[Auto First Greeting]\nInternal kickoff",
        quotes: [{ text: "Kept Quote Snippet", source: "Alpha" }],
        time: new Date().toISOString(),
      },
      {
        kind: "assistant",
        seq: 4,
        text: [
          "Price is $29.99 and inline math is $O(n \\log n)$.",
          "",
          "$$",
          "\\frac{a + b}{c}",
          "$$",
          "",
          "```mermaid",
          "flowchart TD",
          '  Start["Alpha Start"] --> End["Alpha Done"]',
          "```",
        ].join("\n"),
        time: new Date().toISOString(),
      },
    ],
  };

  const sessionB = {
    id: "codex:sess-b",
    engine: "codex",
    sessionId: "sess-b",
    cwd: projDir,
    projectKey: normProj,
    projectPath: projDir,
    projectName: "proj",
    title: "Session B Clean",
    preview: "Independent beta conversation",
    status: "ready",
    canReply: true,
    updatedAt: new Date(Date.now() - 10_000).toISOString(),
    timeline: [
      { kind: "user", seq: 1, text: "Beta question", time: new Date().toISOString() },
      { kind: "assistant", seq: 2, text: "Beta reply", time: new Date().toISOString() },
    ],
  };

  const sideChatState = {
    createdPayload: null,
    childSession: null,
  };

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => {
    try {
      localStorage.setItem("lmcp_ui_lang", "zh");
      localStorage.setItem("lmcp_ui_session_view", "recent");
    } catch {}
  });
  await context.addCookies([{ name: cookiePair[0], value: cookiePair.slice(1).join("="), url: origin }]);
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.routeWebSocket("**/api/ui/ws*", (ws) => {
    ws.close({ code: 1000, reason: "mock-http-only" });
  });
  await page.route("**/api/ui/sessions?*", async (route) => {
    const u = new URL(route.request().url());
    const detailId = u.searchParams.get("detail");
    if (detailId) {
      const target =
        detailId === sessionA.id
          ? sessionA
          : detailId === sessionB.id
          ? sessionB
          : sideChatState.childSession && detailId === sideChatState.childSession.id
          ? sideChatState.childSession
          : null;
      if (target) {
        return route.fulfill({ json: { ok: true, session: target, engines: [{ id: "codex", name: "Codex", available: true }] } });
      }
      return route.continue();
    }
    const reqHeaders = Object.fromEntries(
      Object.entries(route.request().headers()).filter(([k]) => !["if-none-match", "if-modified-since"].includes(k.toLowerCase()))
    );
    const res = await route.fetch({ headers: reqHeaders });
    const body = await res.json();
    const sessions = [sessionA, sessionB];
    if (sideChatState.childSession) sessions.push(sideChatState.childSession);
    body.ok = true;
    body.sessions = sessions;
    body.stats = {
      ...(body.stats || {}),
      totalCount: sessions.length,
      projectGroups: [
        { key: normProj, path: projDir, name: "proj", isUngrouped: false, totalCount: sessions.length, runningCount: 0, waitingCount: 0, activeCount: 0 },
      ],
    };
    await route.fulfill({ response: res, json: body });
  });

  await page.route("**/api/ui/sessions/create", async (route) => {
    const body = route.request().postDataJSON();
    sideChatState.createdPayload = body;
    sideChatState.childSession = {
      id: "codex:side-child-a",
      engine: "codex",
      sessionId: "side-child-a",
      cwd: projDir,
      projectKey: normProj,
      projectPath: projDir,
      projectName: "proj",
      title: "Side chat reply",
      preview: "Side answer",
      status: "ready",
      canReply: true,
      updatedAt: new Date().toISOString(),
      timeline: [
        { kind: "user", seq: 1, text: body.prompt, time: new Date().toISOString() },
        { kind: "assistant", seq: 2, text: "SideAnswer: Alpha explained cleanly", time: new Date().toISOString() },
      ],
    };
    await route.fulfill({
      json: { ok: true, sessionKey: sideChatState.childSession.id, session: sideChatState.childSession },
    });
  });

  await page.goto(`${origin}/remote/chat`, { waitUntil: "domcontentloaded" });
  await page.locator(`.session-item[data-id="${sessionA.id}"]`).waitFor({ timeout: 10_000 });

  // Verify sidebar preview & title stripped bot internal blocks
  const itemAText = await page.locator(`.session-item[data-id="${sessionA.id}"]`).innerText();
  assert.equal(/\[Bot\s+(?:CONTEXT|SOUL|MEMORY|AGENTS|First Run|Auto Start)\]/i.test(itemAText), false, itemAText);
  assert.match(itemAText, /Clean preview text/);

  // Open Session A
  await page.locator(`.session-item[data-id="${sessionA.id}"]`).click();
  await page.locator("#timeline-region .md-mermaid-card").waitFor({ timeout: 10_000 });

  // Item 5: verify internal prompt tags hidden while real message & quote preserved
  const timelineText = await page.locator("#timeline-region").innerText();
  assert.equal(/\[Bot\s+(?:CONTEXT|SOUL|MEMORY|AGENTS|First Run|Memory Topics|Auto Start)\]|\[Auto First Greeting\]/i.test(timelineText), false, timelineText);
  assert.equal(timelineText.includes("You are secret."), false, "bare bot auto-start message must be hidden");
  assert.equal(timelineText.includes("Internal persona"), false, "bot context header before [Owner Message] must be stripped");
  assert.ok(timelineText.includes("Explain Alpha architecture"), "real user text after [Owner Message] must remain visible");
  assert.ok(timelineText.includes("Kept Quote Snippet"), "quotes must remain visible even when bot text is hidden");
  const headerTitle = await page.locator(".detail-title").first().innerText();
  assert.equal(/\[Bot\s+CONTEXT\]/i.test(headerTitle), false, headerTitle);

  // Item 4: verify live Mermaid SVG + source toggle + LaTeX MathML + currency preservation
  const svgCount = await page.locator('#timeline-region .md-mermaid-card svg.mmd-svg').count();
  assert.equal(svgCount, 1, "Mermaid flowchart must render live SVG");
  const toggleBtn = page.locator('#timeline-region [data-action="toggle-mermaid-view"]').first();
  await toggleBtn.click();
  assert.equal(await toggleBtn.getAttribute("aria-pressed"), "true");
  await toggleBtn.click();
  assert.equal(await toggleBtn.getAttribute("aria-pressed"), "false");

  const mathCount = await page.locator("#timeline-region math").count();
  assert.ok(mathCount >= 2, `expected inline and block MathML nodes, got ${mathCount}`);
  assert.equal(await page.locator("#timeline-region mfrac").count(), 1, "fraction must render as MathML <mfrac>");
  assert.ok(timelineText.includes("$29.99"), "currency text must remain untouched");
  assert.equal(timelineText.includes("\\frac"), false, "raw LaTeX fraction must not leak");

  // Item 2a: open Right Pane -> Side Chat -> send contextual side question
  await page.locator('.detail-header-actions [data-action="toggle-right-panel"]').click();
  await page.locator('[data-action="set-right-tab"][data-tab="sidechat"]').waitFor({ timeout: 5000 });
  await page.locator('[data-action="set-right-tab"][data-tab="sidechat"]').click();
  await page.locator("#sidechat-input").waitFor({ timeout: 5000 });
  await page.locator("#sidechat-input").fill("Summarize Alpha side question");
  await page.locator('[data-action="send-sidechat-message"]').click();
  await page.locator(".subagent-drawer-feed").getByText("SideAnswer: Alpha explained cleanly").waitFor({ timeout: 8000 });

  assert.ok(sideChatState.createdPayload, "Side Chat must call /api/ui/sessions/create");
  assert.match(sideChatState.createdPayload.prompt, /\[SIDE_CHAT_CONTEXT\]/);
  assert.match(sideChatState.createdPayload.prompt, /Explain Alpha architecture/);
  assert.match(sideChatState.createdPayload.prompt, /Summarize Alpha side question/);
  assert.equal(
    /\[Bot\s+(?:CONTEXT|SOUL|Auto Start)\]/i.test(sideChatState.createdPayload.prompt),
    false,
    "Side Chat context must strip internal Bot prompt blocks"
  );
  // Side chat feed must strip the [SIDE_CHAT_CONTEXT] wrapper from user turn
  const sideFeedText = await page.locator(".subagent-drawer-feed").innerText();
  assert.equal(sideFeedText.includes("[SIDE_CHAT_CONTEXT]"), false, sideFeedText);
  assert.ok(sideFeedText.includes("Summarize Alpha side question"));

  // Item 2b: open Browser tab alongside Side Chat via launcher URL
  await page.locator('[data-action="open-right-launcher"]').click();
  await page.locator("#wb-launcher-search").waitFor({ timeout: 5000 });
  await page.locator("#wb-launcher-search").fill(`${origin}/embed-demo`);
  await page.locator('[data-action="launcher-open-url"]').click();
  await page.locator("iframe.wb-b-fr").waitFor({ timeout: 5000 });
  // Switch back to Side Chat tab on Session A
  await page.locator('.right-tab-btn[data-tab="sidechat"]').click();
  await page.locator(".subagent-drawer-feed").getByText("SideAnswer: Alpha explained cleanly").waitFor({ timeout: 5000 });

  // Switch to Session B -> both Side Chat and Browser tab must be isolated per session
  await page.locator(`.session-item[data-id="${sessionB.id}"]`).click();
  await page.locator("#timeline-region").getByText("Beta reply").waitFor({ timeout: 5000 });
  assert.equal(
    await page.locator('.right-tab-item[data-tab-id^="b:"]').count(),
    0,
    "Session A browser tab must not leak into Session B"
  );
  if (await page.locator('.detail-header-actions [data-action="toggle-right-panel"]').count() > 0) {
    const rightOpen = await page.locator("#cockpit-body").evaluate((el) => el.classList.contains("right-panel-open"));
    if (!rightOpen) {
      await page.locator('.detail-header-actions [data-action="toggle-right-panel"]').click();
    }
  }
  await page.locator('[data-action="set-right-tab"][data-tab="sidechat"]').click();
  await page.locator(".sidechat-empty-state").waitFor({ timeout: 5000 });
  assert.equal(
    (await page.locator(".subagent-drawer-feed").innerText()).includes("SideAnswer"),
    false,
    "Session A side chat must not leak into Session B"
  );

  // Switch back to Session A -> Side Chat history is restored!
  await page.locator(`.session-item[data-id="${sessionA.id}"]`).click();
  await page.locator(".subagent-drawer-feed").getByText("SideAnswer: Alpha explained cleanly").waitFor({ timeout: 5000 });

  assert.deepEqual(pageErrors, [], `unexpected pageerrors: ${pageErrors.join("; ")}`);
  assert.deepEqual(consoleErrors, [], `unexpected console errors: ${consoleErrors.join("; ")}`);
});
