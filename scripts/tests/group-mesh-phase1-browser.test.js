import { skipOrFailPlaywright } from "./helpers/playwright-gate.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

import { createAgentHub } from "../../src/agents/hub.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { buildMeshSkillFiles } from "../../src/core/mesh.js";
import { createPeerStore } from "../../src/peers/store.js";
import {
  computeDispatchHash,
  evaluateChainBudget,
  parseArbitrationVerdict,
} from "../../src/rooms/arbitration.js";
import { createRoomService, shouldSuppressTerminalPostAfterRoomPost } from "../../src/rooms/service.js";
import { BUILTIN_TRIGGER_KEYS } from "../../src/rooms/triggers.js";
import { createAgentTools } from "../../src/tools/agents.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createUiRouter } from "../../src/ui/api.js";
import { buildAcpHandoffPromptBlocks, readHandoffSnapshot, supportsProtocolContextHook } from "../../src/ui/handoff.js";
import { createSessionController } from "../../src/ui/sessions.js";
import { openUiDb } from "../../src/ui/ui-db.js";

function createMockAgentProvider(engineName, onDispatch) {
  let seq = 0;
  return {
    probe: () => ({
      engine: engineName,
      installed: true,
      available: true,
      running: true,
      supportsPush: true,
      foregroundPush: false,
      queueSupported: true,
      transport: "mock",
    }),
    async dispatch(params) {
      seq += 1;
      const sessionId = `${engineName}-sess-${seq}`;
      const res = (await onDispatch?.({ ...params, mode: "dispatch", sessionId })) || {};
      return {
        sessionId: res.sessionId || sessionId,
        status: res.status || "working",
        statusMessage: res.statusMessage || "running",
        initialOutput: res.initialOutput || "",
        transport: "mock",
        remoteStopSupported: true,
      };
    },
    async pushMessage(params) {
      const res = (await onDispatch?.({ ...params, mode: "push", sessionId: params.targetId })) || {};
      if (res.completeImmediately && params.taskId && params.store) {
        params.store.updateTask(params.taskId, {
          status: res.status || "completed",
          statusMessage: res.summary || "done",
          result: { summary: res.summary || "done", sessionId: params.targetId },
        });
      }
      return {
        sessionId: params.targetId || `${engineName}-push`,
        transport: "mock",
        remoteStopSupported: true,
      };
    },
    async cancel() {
      return { processKilled: true, remoteStopSupported: true };
    },
  };
}

function resolvePythonPlaywrightBin() {
  const candidates = process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
  for (const bin of candidates) {
    const probeArgs =
      bin === "py"
        ? ["-3", "-c", "import playwright; print('ok')"]
        : ["-c", "import playwright; print('ok')"];
    const probe = spawnSync(bin, probeArgs, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    });
    if (probe.status === 0 && String(probe.stdout || "").includes("ok")) {
      return bin;
    }
  }
  return "";
}

function runPythonAsync(bin, args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const finalArgs = bin === "py" ? ["-3", ...args] : args;
    const child = spawn(bin, finalArgs, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    child.stdout?.on("data", (d) => out.push(d));
    child.stderr?.on("data", (d) => err.push(d));
    child.once("error", (e) => {
      clearTimeout(timer);
      resolve({ status: 1, stdout: "", stderr: String(e?.message || e) });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        status: killed ? 124 : Number(code ?? 1),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

test("Group Mesh Playwright 7-viewport real browser layout, zero overflow, >=13px font, <=3px radius, and tri-column interaction", async (t) => {
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) {
    skipOrFailPlaywright(t, "Python playwright package is unavailable in this environment");
    return;
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-gm-e2e-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "dddd1111-2222-4333-8444-eeeeeeeeeeee";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const roomCwd = path.join(repo, "room-workspace");
  mkdirSync(roomCwd, { recursive: true });
  const roomPreviewPath = path.join(roomCwd, "room-preview-test.md");
  writeFileSync(roomPreviewPath, "ROOM_PREVIEW_84_CONTENT\n", "utf8");
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Inspect group mesh drilldown" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Native single-chat tool stream ready. HTTP 429 quota exhausted on current provider.",
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  const secret = "gm-e2e-secret-998877";
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: secret,
      CONNECTION_MODE: "tunnel",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
      MCP_SERVER_NAME: "GroupMeshHost",
    },
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      [
        "antigravity",
        createMockAgentProvider("antigravity", () => ({
          completeImmediately: true,
          summary: "Master acknowledged and reviewed.",
        })),
      ],
      [
        "codex",
        createMockAgentProvider("codex", () => ({
          completeImmediately: true,
          summary: "Codex took over cleanly with full context.",
        })),
      ],
    ]),
  });

  const router = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(tmpRoot, "ui.sqlite"),
    enableRoomScheduleTimer: false,
  });

  const agProvider = hub.providers.get("antigravity");
  agProvider.getAllLiveStatuses = async () => ({ bySessionId: new Map([[agSid, { idle: true }]]) });
  agProvider.getLiveInteraction = async (sessionId) => ({ sessionId, runStatus: "IDLE", idle: true, activeBackgroundTasks: [], pendingSubagentIds: [] });

  // Pre-seed a room with Master + Worker bound to real Antigravity session + 1 sample Bot message for drilldown test
  const seeded = router.roomService.createRoom({ title: "Mesh Squad", cwd: roomCwd });
  const m1 = router.roomService.bindExistingSessionMember(seeded.room.id, {
    alias: "lead",
    engine: "antigravity",
    sessionId: agSid,
    role: "master",
  });
  router.roomService.bindExistingSessionMember(seeded.room.id, {
    alias: "coder",
    engine: "antigravity",
    sessionId: agSid,
    role: "worker",
  });
  await router.roomService.postAgentMessage(seeded.room.id, {
    memberId: m1.id,
    content: `Stage 1 complete. Click telemetry strip to inspect full tool stream. [Preview file](${pathToFileURL(roomPreviewPath).href}) [Relative preview](./room-preview-test.md)`,
    telemetry: { toolCount: 3, durationMs: 1420 },
  });
  await router.roomService.createPendingQuestion({
    roomId: seeded.room.id,
    callerAgent: "lead",
    sessionKey: `antigravity:${agSid}`,
    title: "Select deploy target",
    contextSummary: "Ready to push build to preview.",
    options: ["Preview", "Staging"],
    multiSelect: false,
  });

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void router.handle(req, res, u);
  });
  srv.on("upgrade", (req, socket, head) => {
    router.handleUpgrade(req, socket, head);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(async () => {
    router.close();
    await hub.close();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const origin = `http://127.0.0.1:${srv.address().port}`;
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: secret }),
  });
  assert.equal(loginRes.status, 200);
  const cookiePair = (loginRes.headers.get("set-cookie") || "").split(";", 1)[0];

  const pyScript = `
import sys
from playwright.sync_api import sync_playwright

origin = sys.argv[1]
cookie_pair = sys.argv[2]
room_id = sys.argv[3]
ck_name, ck_val = cookie_pair.split("=", 1)

with sync_playwright() as p:
    browser = None
    for ch in (None, "msedge", "chrome"):
        try:
            browser = p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)

    def inspect_floor(page, label):
        res = page.evaluate("""() => {
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            const smallFonts = [];
            const badRadii = [];
            const circularClasses = ['status-dot', 'theme-dot', 'tool-sep', 'composer-mode-dot', 'composer-plus-dot', 'project-running-dot', 'timeline-running-dot', 'ask-card-dot', 'toast-dot', 'desktop-rail-dot', 'mobile-tab-dot'];
            for (const el of document.querySelectorAll('*')) {
                const st = getComputedStyle(el);
                if (st.display === 'none' || st.visibility === 'hidden') continue;
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const hasDirectText = Array.from(el.childNodes).some(n => n.nodeType === 3 && n.textContent.trim().length > 0);
                if (hasDirectText) {
                    const fs = parseFloat(st.fontSize);
                    if (fs < 12.9) smallFonts.push([el.tagName, el.className, fs, el.textContent.trim().slice(0, 30)]);
                }
                const isDot = circularClasses.some((c) => el.classList.contains(c));
                if (!isDot && String(st.borderTopLeftRadius || '').endsWith('px')) {
                    const rad = parseFloat(st.borderTopLeftRadius || '0');
                    if (rad > 3.1) badRadii.push([el.tagName, el.className, rad]);
                }
            }
            return { overflow, smallFonts, badRadii };
        }""")
        assert res["overflow"] <= 1, f"{label}: horizontal overflow {res['overflow']}px"
        assert len(res["smallFonts"]) == 0, f"{label}: sub-13px fonts: {res['smallFonts'][:5]}"
        assert len(res["badRadii"]) == 0, f"{label}: border-radius > 3px: {res['badRadii'][:5]}"

    ctx = browser.new_context(viewport={"width": 1440, "height": 900})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": origin + "/"}])
    page = ctx.new_page()
    errors = []
    http_errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("response", lambda r: http_errors.append(f"{r.status} {r.request.method} {r.url}") if r.status >= 400 else None)

    page.goto(origin + "/remote/chat", wait_until="networkidle")
    page.evaluate("() => { localStorage.setItem('lmcp_ui_lang', 'zh'); localStorage.setItem('lmcp_ui_right_open', '1'); }")
    page.reload(wait_until="networkidle")
    # Preview hides group room scope strip and room list items across desktop & mobile
    assert page.locator("#room-scope-strip").count() == 0, "room-scope-strip must stay hidden in preview"
    assert page.locator(".room-list-item").count() == 0, "room-list-item must stay hidden in preview"
    inspect_floor(page, "preview-chats-1440")

    # Desktop 1440x900 & 2560x1080 Left Vertical 4-Tab Navigation Rail verification (with 3-column live layout + Connect + Settings drill-downs)
    for vw, vh in ((1440, 900), (2560, 1080)):
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(120)
        rail_diag = page.evaluate("""() => {
            const rail = document.getElementById('desktop-left-rail');
            const bot = document.getElementById('mobile-bottom-nav');
            return {
                railVisible: Boolean(rail && getComputedStyle(rail).display !== 'none' && rail.getBoundingClientRect().width >= 48),
                railTabs: rail ? rail.querySelectorAll('.desktop-rail-tab').length : 0,
                hasThemeBtn: Boolean(rail && rail.querySelector('.desktop-rail-theme-btn')),
                bottomHidden: Boolean(bot && getComputedStyle(bot).display === 'none'),
                detailVisible: Boolean(document.getElementById('detail-pane-region')?.getBoundingClientRect().width > 300),
            };
        }""")
        assert rail_diag["railVisible"] and rail_diag["railTabs"] == 4 and rail_diag["hasThemeBtn"] and rail_diag["bottomHidden"] and rail_diag["detailVisible"], (
            f"Desktop {vw}x{vh} left 4-tab rail + 3-column check failed: {rail_diag}"
        )
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="connect"]')
        page.wait_for_selector('[data-tab-panel="connect"]', timeout=4000)
        inspect_floor(page, f"desktop-rail-connect-{vw}x{vh}")
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="contacts"]')
        page.wait_for_selector('[data-tab-panel="contacts"]', timeout=4000)
        inspect_floor(page, f"desktop-rail-contacts-{vw}x{vh}")
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="me"]')
        page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]', timeout=4000)
        inspect_floor(page, f"desktop-rail-me-{vw}x{vh}")
        page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]')
        page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
        inspect_floor(page, f"desktop-rail-me-policy-{vw}x{vh}")
        page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]', timeout=4000)
        page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]')
        page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card', timeout=4000)
        inspect_floor(page, f"desktop-rail-me-automation-{vw}x{vh}")
        page.click('[data-action="me-subview-back"]')
        page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
        page.click('[data-action="me-subview-back"]')
        page.click('#desktop-left-rail .desktop-rail-tab[data-mobile-tab="messages"]')
        page.wait_for_timeout(100)

    # Check ALL 7 viewports for zero overflow, >=13px font, <=3px border-radius
    for vw, vh in ((375, 812), (768, 1024), (1024, 768), (1180, 820), (1440, 900), (2560, 1080), (812, 375)):
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(120)
        inspect_floor(page, f"room-view-{vw}x{vh}")

    # Mobile 375x812 UX verification: slim 2-row header, .brand-home-link zero black-screen guard, 4-tab bottom nav & async ask_user answer
    page.set_viewport_size({"width": 375, "height": 812})
    page.wait_for_timeout(150)
    # Close right-pane drawer first if open from desktop test
    if page.evaluate("() => document.getElementById('cockpit-body')?.classList.contains('right-panel-open')"):
        page.click('#right-pane-region [data-action="toggle-right-panel"]')
        page.wait_for_timeout(200)
    if page.locator('#detail-header-region [data-action="back-list"]').is_visible():
        page.click('#detail-header-region [data-action="back-list"]')
        page.wait_for_timeout(150)

    mobile_diag = page.evaluate("""() => ({
        bottomNavVisible: getComputedStyle(document.getElementById('mobile-bottom-nav')).display !== 'none',
        desktopRailHidden: getComputedStyle(document.getElementById('desktop-left-rail')).display === 'none',
        tabCount: document.querySelectorAll('#mobile-bottom-nav .mobile-bottom-tab').length,
        kickerHidden: getComputedStyle(document.querySelector('.session-pane .pane-kicker')).display === 'none',
        scopeHidden: !document.querySelector('.session-pane .room-scope-strip') || getComputedStyle(document.querySelector('.session-pane .room-scope-strip')).display === 'none',
        quickAddVisible: getComputedStyle(document.querySelector('.mobile-quick-add-wrap')).display !== 'none',
        pathBefore: window.location.pathname,
    })""")
    assert mobile_diag["bottomNavVisible"] and mobile_diag["desktopRailHidden"] and mobile_diag["tabCount"] == 4, (
        f"Expected 4-tab bottom nav (and hidden desktop rail) on 375px: {mobile_diag}"
    )
    assert mobile_diag["kickerHidden"] and mobile_diag["scopeHidden"] and mobile_diag["quickAddVisible"], (
        f"Expected slim 2-row header on 375px: {mobile_diag}"
    )

    # Clicking top-left brand-home-link MUST NOT navigate away to '/' or blank screen
    page.click('a.brand-home-link')
    page.wait_for_timeout(120)
    assert "/remote/chat" in page.url, f"brand-home-link must stay on /remote/chat, navigated to {page.url}"
    assert page.locator('#cockpit-shell').is_visible(), "cockpit-shell must remain visible (no black screen)"

    # Switch across all 4 mobile tabs (connect -> contacts -> me -> automation drill-down & answer ask_user -> policy drill-down -> messages)
    page.click('.mobile-bottom-tab[data-mobile-tab="connect"]')
    page.wait_for_selector('[data-tab-panel="connect"]', timeout=4000)
    inspect_floor(page, "mobile-tab-connect-375")

    page.click('.mobile-bottom-tab[data-mobile-tab="contacts"]')
    page.wait_for_selector('[data-tab-panel="contacts"]', timeout=4000)
    inspect_floor(page, "mobile-tab-contacts-375")

    page.click('.mobile-bottom-tab[data-mobile-tab="me"]')
    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]', timeout=4000)
    inspect_floor(page, "mobile-tab-me-375")

    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="policy"]')
    page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
    inspect_floor(page, "mobile-tab-me-policy-375")

    page.wait_for_selector('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]', timeout=4000)
    page.click('[data-tab-panel="me"] [data-action="me-open-subview"][data-me-subview="automation"]')
    page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card.is-pending', timeout=5000)
    inspect_floor(page, "mobile-tab-me-automation-375")
    page.click('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-opt-btn >> nth=0')
    page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-opt-btn.is-selected', timeout=3000)
    page.click('[data-tab-panel="me"][data-me-subview="automation"] [data-action="ask-submit"]')
    try:
        page.wait_for_selector('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card.is-settled', timeout=5000)
    except Exception as exc:
        diag = page.evaluate("""() => ({
            cards: Array.from(document.querySelectorAll('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-card')).map(c => ({ cls: c.className, qid: c.dataset.questionId })),
            toasts: Array.from(document.querySelectorAll('.toast, .toast-item')).map(t => t.textContent.trim()),
            selectedCount: document.querySelectorAll('[data-tab-panel="me"][data-me-subview="automation"] .ask-durable-opt-btn.is-selected').length,
        })""")
        raise AssertionError(f"ask-submit did not settle card: {diag}; errors={errors}; http_errors={http_errors}") from exc

    page.click('[data-action="me-subview-back"]')
    page.wait_for_selector('[data-tab-panel="me"] #me-policy-md-input', timeout=4000)
    page.click('[data-action="me-subview-back"]')

    page.click('.mobile-bottom-tab[data-mobile-tab="messages"]')
    page.wait_for_timeout(100)
    inspect_floor(page, "mobile-tab-messages-375")

    assert len(errors) == 0, f"Browser console/page errors: {errors}"
    browser.close()
    print("GROUP_MESH_7VP_OK")
`;

  const pyRes = await runPythonAsync(pyBin, ["-c", pyScript, origin, cookiePair, seeded.room.id], 120000);
  if (String(pyRes.stdout || "").includes("NO_BROWSER")) {
    skipOrFailPlaywright(t, "Playwright Chromium/Edge/Chrome browser binary is unavailable in this environment");
    return;
  }
  assert.equal(pyRes.status, 0, `Group Mesh 7-viewport Playwright gate failed:\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`);
  assert.ok(String(pyRes.stdout || "").includes("GROUP_MESH_7VP_OK"));
});

test("Slow Cross-Engine Handoff: backend prewarm, clientMsgId idempotency, progress event, inline session, and 0ms Playwright optimistic UX", async (t) => {
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "lmcp-handoff-opt-"));
  const home = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const agSid = "aaaa9999-2222-4333-8444-cccccccccccc";
  const agLogs = path.join(home, ".gemini", "antigravity", "brain", agSid, ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  const agSid2 = "bbbb9999-2222-4333-8444-dddddddddddd";
  const agLogs2 = path.join(home, ".gemini", "antigravity", "brain", agSid2, ".system_generated", "logs");
  mkdirSync(agLogs2, { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(agLogs, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Initial crop refactor" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Refactored smart crop modal." }),
    ].join("\n") + "\n",
    "utf8"
  );
  writeFileSync(
    path.join(agLogs2, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", source: "USER", status: "DONE", content: "Browser handoff source" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", content: "Ready to switch engines." }),
    ].join("\n") + "\n",
    "utf8"
  );

  let prewarmCount = 0;
  let codexDispatchCount = 0;
  const progressEvents = [];
  const config = createRuntimeConfig({
    cwd: repo,
    env: {
      SECRET_KEY: "handoff-opt-secret",
      LOCAL_CONTROL_ROOTS: repo,
      ALLOW_AGENTS: "1",
      ALLOW_WRITES: "1",
      ALLOW_SHELL: "1",
    },
  });
  const codexProvider = createMockAgentProvider("codex", async () => {
    codexDispatchCount += 1;
    await delay(900);
    return { completeImmediately: false, summary: "Codex started slow handoff." };
  });
  codexProvider.prewarm = async () => {
    prewarmCount += 1;
    return { ok: true, warmed: true };
  };
  const agProvider = createMockAgentProvider("antigravity", () => ({ completeImmediately: true, summary: "ag ok" }));
  let sourceBusy = false;
  agProvider.getAllLiveStatuses = async () => ({
    bySessionId: new Map([[agSid, sourceBusy ? { running: true } : { idle: true }], [agSid2, { idle: true }]]),
  });
  agProvider.getLiveInteraction = async (sessionId) => ({ sessionId, runStatus: "IDLE", idle: true, activeBackgroundTasks: [], pendingSubagentIds: [] });
  const hub = createAgentHub({
    baseDir: config.state.artifactDir,
    homeDir: home,
    defaultCwd: repo,
    getAllowedRoots: () => [repo],
    resolveAllowedCwd: async (p) => p || repo,
    audit: async () => {},
    providers: new Map([
      ["antigravity", agProvider],
      ["codex", codexProvider],
    ]),
  });
  const auth = createAuthService({ config });
  const audit = createAuditLogger({ auditDir: config.state.auditDir });
  const uiRouter = createUiRouter({
    config,
    auth,
    audit,
    agentHub: hub,
    homeDir: home,
    dbPath: path.join(tmpRoot, "ui.sqlite"),
    enableRoomScheduleTimer: false,
  });
  uiRouter.sessionCtl.events.on("change", (ev) => {
    if (ev?.type === "session_handoff_progress") progressEvents.push(ev);
  });

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    void uiRouter.handle(req, res, u);
  });
  server.on("upgrade", (req, socket, head) => {
    uiRouter.handleUpgrade(req, socket, head);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    uiRouter.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await hub.close();
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  });

  // Authenticate via /api/ui/login
  const loginRes = await fetch(`${baseUrl}/api/ui/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ key: "handoff-opt-secret" }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = String(loginRes.headers.get("set-cookie") || "").split(";")[0];

  // Both handoff entry points expose the same stable code and legacy Chinese message.
  sourceBusy = true;
  for (const [endpoint, payload] of [
    ["handoff", { fromSessionId: `antigravity:${agSid}`, targetEngine: "codex", prompt: "Continue", clientMsgId: "busy-handoff" }],
    ["send", { id: `antigravity:${agSid}`, targetEngine: "codex", prompt: "Continue", clientMsgId: "busy-send" }],
  ]) {
    const response = await fetch(`${baseUrl}/api/ui/sessions/${endpoint}`, {
      method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(payload),
    });
    const data = await response.json();
    assert.equal(response.status, 400);
    assert.equal(data.code, "HANDOFF_SOURCE_BUSY");
    assert.match(data.error, /源会话/);
  }
  sourceBusy = false;

  // 1. Prewarm endpoint queues provider.prewarm immediately
  const pwRes = await fetch(`${baseUrl}/api/ui/engines/prewarm`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ engine: "codex", cwd: repo }),
  });
  assert.equal(pwRes.status, 200);
  await delay(30);
  assert.ok(prewarmCount >= 1, "POST /api/ui/engines/prewarm should invoke provider.prewarm");

  // 2. Concurrent POST /api/ui/sessions/handoff with same clientMsgId deduplicates and returns inline merged session
  const bodyJson = JSON.stringify({
    fromSessionId: `antigravity:${agSid}`,
    targetEngine: "codex",
    targetModel: "gpt-6.3-astra",
    clientMsgId: "cmid-dedup-001",
    prompt: "Give me concrete UX suggestions",
  });
  const [h1, h2] = await Promise.all([
    fetch(`${baseUrl}/api/ui/sessions/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: bodyJson,
    }).then((r) => r.json()),
    fetch(`${baseUrl}/api/ui/sessions/handoff`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: bodyJson,
    }).then((r) => r.json()),
  ]);
  assert.equal(h1.ok, true);
  assert.equal(h2.ok, true);
  assert.equal(codexDispatchCount, 1, "duplicate clientMsgId handoff must be deduplicated");
  assert.equal(h1.nextSessionKey, h2.nextSessionKey);
  assert.ok(h1.session && Array.isArray(h1.session.timeline), "handoff response must include inline merged session");
  assert.ok(
    h1.session.timeline.some((it) => it.kind === "handoff_divider"),
    "inline merged session must already contain handoff_divider"
  );
  assert.ok(progressEvents.length >= 1 && progressEvents[0].stage === "starting_engine");
  assert.equal(progressEvents[0].shortId, h1.handoff.shortId);

  // 3. Real Chromium E2E: verify 0ms optimistic handoff UI while backend is slow (~900ms) and clean confirm without stale draft
  const pyBin = resolvePythonPlaywrightBin();
  if (!pyBin) return skipOrFailPlaywright(t, "Python Playwright not available for handoff E2E");

  const pyScript = path.join(tmpRoot, "verify_optimistic_handoff.py");
  writeFileSync(
    pyScript,
    `
import sys
from playwright.sync_api import sync_playwright

base_url = sys.argv[1]
cookie_pair = sys.argv[2]
sid2 = sys.argv[3]
ck_name, ck_val = cookie_pair.split("=", 1)

with sync_playwright() as p:
    browser = None
    for ch in (None, "msedge", "chrome"):
        try:
            browser = p.chromium.launch(channel=ch, headless=True) if ch else p.chromium.launch(headless=True)
            break
        except Exception:
            continue
    if browser is None:
        print("NO_BROWSER")
        sys.exit(0)
    ctx = browser.new_context(viewport={"width": 375, "height": 812})
    ctx.add_cookies([{"name": ck_name, "value": ck_val, "url": base_url}])
    page = ctx.new_page()
    page.add_init_script("localStorage.setItem('lmcp_ui_lang', 'en')")
    errors = []
    prewarm_hits = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("request", lambda r: prewarm_hits.append(r.url) if "/api/ui/engines/prewarm" in r.url else None)

    page.goto(f"{base_url}/remote/chat/antigravity/session/{sid2}", wait_until="networkidle")
    page.wait_for_selector('#composer-input', timeout=8000)

    # Open model switcher and pick Codex handoff -> triggers prewarm immediately
    page.click('#composer-form [data-combo="composer-model"]')
    page.wait_for_selector('[data-action="pick-handoff-engine"][data-engine="codex"]', timeout=5000)
    for vw, vh in ((375, 812), (768, 1024), (1024, 768), (1180, 820), (1440, 900), (2560, 1080), (812, 375)):
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(150)
        notice = page.locator('.composer-cross-engine-notice')
        assert notice.count() == 1 and notice.inner_text().strip(), f"Missing handoff warning at {vw}x{vh}"
        bounds = page.locator('[data-combo-popover="composer-model"]').bounding_box()
        assert bounds and bounds["x"] >= -1 and bounds["y"] >= -1 and bounds["x"] + bounds["width"] <= vw + 1 and bounds["y"] + bounds["height"] <= vh + 1, f"Handoff menu out of bounds at {vw}x{vh}: {bounds}"
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1"), f"Horizontal overflow at {vw}x{vh}"
    page.set_viewport_size({"width": 375, "height": 812})
    page.click('[data-action="pick-handoff-engine"][data-engine="codex"]')
    page.wait_for_selector('.composer-model-btn.is-handoff-armed', timeout=4000)
    page.wait_for_timeout(120)
    assert len(prewarm_hits) >= 1, "Expected prewarm request when arming handoff engine"

    # A rejected handoff restores the prompt for a safe retry.
    page.route('**/api/ui/sessions/handoff', lambda route: route.fulfill(status=409, content_type='application/json', body='{"ok":false,"code":"HANDOFF_SOURCE_UNVERIFIED","error":"无法确认源会话状态"}'))
    page.fill('#composer-input', 'Please review my crop UX now')
    page.click('#composer-form button[type="submit"]')
    page.wait_for_function("() => document.getElementById('composer-input')?.value === 'Please review my crop UX now'", timeout=5000)
    page.get_by_text("The source conversation's idle state could not be confirmed. Handoff was stopped.").wait_for(timeout=5000)
    page.unroute('**/api/ui/sessions/handoff')
    page.route('**/api/ui/sessions/handoff', lambda route: route.fulfill(status=409, content_type='application/json', body='{"ok":false,"code":"HANDOFF_FUTURE","error":"Original fallback"}'))
    page.click('#composer-form button[type="submit"]')
    page.wait_for_function("() => document.getElementById('composer-input')?.value === 'Please review my crop UX now'", timeout=5000)
    page.get_by_text('Something went wrong; please try again').wait_for(timeout=5000)
    page.unroute('**/api/ui/sessions/handoff')

    # Submit prompt and assert INSTANT optimistic UI (<400ms, while 900ms backend handoff is still inflight!)
    page.click('#composer-form button[type="submit"]')
    page.wait_for_selector('.handoff-divider-btn.is-optimistic', timeout=400)
    opt_state = page.evaluate("""() => ({
        inputVal: document.getElementById('composer-input')?.value || '',
        optDivider: document.querySelector('.handoff-divider-btn.is-optimistic')?.innerText || '',
        optUserCount: document.querySelectorAll('.turn-user.is-optimistic').length,
        runningPhase: document.querySelector('.timeline-running-bar')?.dataset?.phase || '',
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    })""")
    assert opt_state["inputVal"] == "", f"Composer must clear immediately on handoff: {opt_state}"
    assert "Codex" in opt_state["optDivider"], f"Optimistic divider must show target engine: {opt_state}"
    assert opt_state["optUserCount"] == 1, f"Expected 1 optimistic user bubble: {opt_state}"
    assert opt_state["runningPhase"] == "handoff", f"Expected handoff running phase: {opt_state}"
    assert not opt_state["overflow"], f"Unexpected mobile horizontal overflow during optimistic handoff: {opt_state}"

    # Wait for slow backend handoff (~900ms) to confirm -> optimistic divider upgrades cleanly & draft stays empty
    page.wait_for_selector('.handoff-divider-btn:not(.is-optimistic)', timeout=8000)
    page.locator('#toast-stack').get_by_text('Background tasks may still run, and another client may wake the previous conversation.').wait_for(timeout=5000)
    confirmed_state = page.evaluate("""() => {
        const users = Array.from(document.querySelectorAll('.turn-user .turn-user-bubble')).map((el) => el.innerText.trim());
        return {
            inputVal: document.getElementById('composer-input')?.value || '',
            matchingUsers: users.filter((t) => t.includes('Please review my crop UX now')).length,
            dividerText: document.querySelector('.handoff-divider-btn:not(.is-optimistic)')?.innerText || '',
            overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
    }""")
    assert confirmed_state["inputVal"] == "", f"Draft must stay cleared after handoff confirm: {confirmed_state}"
    assert confirmed_state["matchingUsers"] == 1, f"Expected single deduplicated user bubble after confirm: {confirmed_state}"
    assert "Codex" in confirmed_state["dividerText"], f"Expected confirmed Codex divider: {confirmed_state}"
    assert not confirmed_state["overflow"], f"Unexpected mobile overflow after confirm: {confirmed_state}"
    assert len(errors) == 0, f"Unexpected page errors: {errors}"
    browser.close()
print("OPTIMISTIC_HANDOFF_E2E_OK")
`,
    "utf8"
  );

  const runPy = await runPythonAsync(pyBin, [pyScript, baseUrl, cookie, agSid2], 60000);
  if (String(runPy.stdout || "").includes("NO_BROWSER")) {
    return skipOrFailPlaywright(t, "No Chromium/Edge/Chrome browser binary available for handoff E2E");
  }
  assert.equal(runPy.status, 0, `Playwright optimistic handoff E2E failed:\nSTDOUT:\n${runPy.stdout}\nSTDERR:\n${runPy.stderr}`);
  assert.ok(String(runPy.stdout || "").includes("OPTIMISTIC_HANDOFF_E2E_OK"));
});
