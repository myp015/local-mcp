import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createAgentHub } from "../../src/agents/hub.js";
import { normalizeCanonicalKey } from "../../src/agents/project-grouping.js";
import { createAuditLogger } from "../../src/core/audit.js";
import { createAuthService } from "../../src/core/auth.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { getSqliteSync } from "../../src/core/sqlite.js";
import { createUiRouter } from "../../src/ui/api.js";
import { createSessionController } from "../../src/ui/sessions.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

async function createSeededCodexHome(rootDir) {
  const projA = path.join(rootDir, "projects", "alpha");
  const projB = path.join(rootDir, "projects", "beta");
  await mkdir(path.join(projA, ".git"), { recursive: true });
  await mkdir(path.join(projB, ".git"), { recursive: true });

  const codexDir = path.join(rootDir, ".codex", "sessions", "2026", "12", "29");
  await mkdir(codexDir, { recursive: true });

  const s1Id = "11111111-1111-4111-8111-111111111111";
  const s2Id = "22222222-2222-4222-8222-222222222222";
  const s1Path = path.join(codexDir, `rollout-2026-12-29T08-00-00-${s1Id}.jsonl`);
  const s2Path = path.join(codexDir, `rollout-2026-12-29T08-05-00-${s2Id}.jsonl`);

  const mkLines = (sid, cwd, prompt) =>
    [
      JSON.stringify({ timestamp: "2026-12-29T08:00:00.000Z", type: "session_meta", payload: { id: sid, cwd } }),
      JSON.stringify({
        timestamp: "2026-12-29T08:00:01.000Z",
        type: "event_msg",
        payload: { type: "user_message", message: prompt },
      }),
    ].join("\n") + "\n";

  await writeFile(s1Path, mkLines(s1Id, projA, "Alpha task one"), "utf8");
  await writeFile(s2Path, mkLines(s2Id, projA, "Alpha task two"), "utf8");

  return {
    projA,
    projB,
    s1Key: `codex:${s1Id}`,
    s2Key: `codex:${s2Id}`,
    s1Path,
    s2Path,
  };
}

test("controller moves sessions across projects, supports ungrouped & reset, and persists across restart", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-move-proj-"));
  const dbPath = path.join(tmpDir, "ui-cache.sqlite");
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(tmpDir, ".codex");
  let ctl1 = null;
  let ctl2 = null;
  t.after(async () => {
    try { ctl1?.close(); } catch {}
    try { ctl2?.close(); } catch {}
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    await rm(tmpDir, { recursive: true, force: true });
  });

  const seeded = await createSeededCodexHome(tmpDir);
  const cfg = createRuntimeConfig({
    cwd: seeded.projA,
    env: { SECRET_KEY: randomUUID(), ALLOWED_ROOTS: `${seeded.projA}${path.delimiter}${seeded.projB}` },
  });
  const agentHub = createAgentHub({ baseDir: path.join(tmpDir, "tasks"), defaultCwd: seeded.projA, providers: new Map() });
  ctl1 = createSessionController({ config: cfg, agentHub, homeDir: tmpDir, dbPath, enableTurnIndexer: false });

  const initial = ctl1.listSessions({ view: "projects", force: true });
  const initS1 = initial.sessions.find((s) => s.id === seeded.s1Key);
  assert.ok(initS1, "s1 should be discovered initially");
  assert.equal(initS1.projectKey, normalizeCanonicalKey(seeded.projA));

  // Move s1 from alpha -> beta (without mutating its underlying cwd)
  const moved = ctl1.moveSessionToProject(seeded.s1Key, { projectPath: seeded.projB, projectName: "beta" });
  assert.equal(moved.ok, true);
  assert.equal(moved.projectKey, normalizeCanonicalKey(seeded.projB));
  assert.equal(moved.projectName, "beta");
  assert.equal(moved.hasProjectOverride, true);

  const afterMove = ctl1.listSessions({ view: "projects" });
  const s1After = afterMove.sessions.find((s) => s.id === seeded.s1Key);
  assert.equal(s1After?.projectKey, normalizeCanonicalKey(seeded.projB));
  assert.equal(s1After?.projectName, "beta");
  assert.equal(s1After?.hasProjectOverride, true);
  assert.equal(normalizeCanonicalKey(s1After?.cwd || ""), normalizeCanonicalKey(seeded.projA));
  const betaGroup = afterMove.stats.projectGroups.find((g) => g.key === normalizeCanonicalKey(seeded.projB));
  assert.equal(betaGroup?.totalCount, 1);

  // Pin s1 in project, then move to ungrouped -> pin promotes to global & DB project_key clears
  ctl1.setSessionPinned(seeded.s1Key, true, "project");
  const ungrouped = ctl1.moveSessionToProject(seeded.s1Key, { ungrouped: true });
  assert.equal(ungrouped.ok, true);
  assert.equal(ungrouped.projectKey, "");
  assert.equal(ungrouped.pinned, true);
  assert.equal(ungrouped.pinScope, "global");

  const afterUngrouped = ctl1.listSessions({ view: "projects" });
  const s1Ungrouped = afterUngrouped.sessions.find((s) => s.id === seeded.s1Key);
  assert.equal(s1Ungrouped?.projectKey, "");
  assert.equal(s1Ungrouped?.hasProjectOverride, true);

  // Verify SQLite table persists override independently of session-prefs.json
  ctl1.close();
  ctl1 = null;
  const { DatabaseSync } = getSqliteSync();
  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  const ovRow = checkDb.prepare("SELECT * FROM session_project_overrides WHERE id = ?").get(seeded.s1Key);
  checkDb.close();
  assert.ok(ovRow, "SQLite session_project_overrides must persist row");
  assert.equal(Number(ovRow.ungrouped), 1);

  // Persist across fresh controller restart even if session-prefs.json is missing
  await rm(path.join(tmpDir, "session-prefs.json"), { force: true });
  ctl2 = createSessionController({ config: cfg, agentHub, homeDir: tmpDir, dbPath, enableTurnIndexer: false });

  const afterRestart = ctl2.listSessions({ view: "projects", force: true });
  const s1Restarted = afterRestart.sessions.find((s) => s.id === seeded.s1Key);
  assert.equal(s1Restarted?.projectKey, "");
  assert.equal(s1Restarted?.hasProjectOverride, true);

  // Reset restores natural project from cwd (alpha)
  const resetRes = ctl2.moveSessionToProject(seeded.s1Key, { reset: true });
  assert.equal(resetRes.ok, true);
  assert.equal(resetRes.hasProjectOverride, false);
  assert.equal(resetRes.projectKey, normalizeCanonicalKey(seeded.projA));

  // Batch move both sessions to beta
  const batchRes = ctl2.moveSessionsToProject([seeded.s1Key, seeded.s2Key], { projectPath: seeded.projB });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.count, 2);
  const afterBatch = ctl2.listSessions({ view: "projects" });
  assert.equal(
    afterBatch.sessions.filter((s) => s.projectKey === normalizeCanonicalKey(seeded.projB)).length,
    2
  );
});

test("controller deletes sessions safely without touching disk transcripts and hides across restarts", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-del-sess-"));
  const dbPath = path.join(tmpDir, "ui-cache.sqlite");
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(tmpDir, ".codex");
  let ctl1 = null;
  let ctl2 = null;
  t.after(async () => {
    try { ctl1?.close(); } catch {}
    try { ctl2?.close(); } catch {}
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    await rm(tmpDir, { recursive: true, force: true });
  });

  const seeded = await createSeededCodexHome(tmpDir);
  const cfg = createRuntimeConfig({
    cwd: seeded.projA,
    env: { SECRET_KEY: randomUUID(), ALLOWED_ROOTS: `${seeded.projA}${path.delimiter}${seeded.projB}` },
  });
  const agentHub = createAgentHub({ baseDir: path.join(tmpDir, "tasks"), defaultCwd: seeded.projA, providers: new Map() });
  ctl1 = createSessionController({ config: cfg, agentHub, homeDir: tmpDir, dbPath, enableTurnIndexer: false });

  const initial = ctl1.listSessions({ view: "projects", force: true });
  assert.ok(initial.sessions.some((s) => s.id === seeded.s1Key));
  assert.ok(initial.sessions.some((s) => s.id === seeded.s2Key));

  ctl1.renameSession(seeded.s1Key, "Custom Title");
  ctl1.setSessionPinned(seeded.s1Key, true, "global");
  ctl1.moveSessionToProject(seeded.s1Key, { projectPath: seeded.projB });

  const deletedEvents = [];
  ctl1.events.on("change", (ev) => {
    if (ev?.kind === "session-deleted") deletedEvents.push(ev);
  });

  const delRes = await ctl1.deleteSession(seeded.s1Key);
  assert.equal(delRes.ok, true);
  assert.equal(delRes.deleted, true);
  assert.equal(deletedEvents.length, 1);
  assert.equal(deletedEvents[0].id, seeded.s1Key);

  // Original Codex transcript file on disk must remain untouched
  assert.equal(existsSync(seeded.s1Path), true);

  // Deleted session disappears from list, detail, and resolveSessionTarget
  const afterDel = ctl1.listSessions({ view: "projects", force: true });
  assert.equal(afterDel.sessions.some((s) => s.id === seeded.s1Key), false);
  assert.equal(afterDel.sessions.some((s) => s.id === seeded.s2Key), true);
  assert.equal(ctl1.resolveSessionTarget(seeded.s1Key).session, null);
  assert.equal(ctl1.getSessionDetail(seeded.s1Key).session, null);

  // Related prefs cleaned up and tombstone persisted in both JSON and SQLite
  const prefs = JSON.parse(await readFile(path.join(tmpDir, "session-prefs.json"), "utf8"));
  assert.ok(prefs.deleted[seeded.s1Key] > 0);
  assert.equal(prefs.pinned[seeded.s1Key], undefined);
  assert.equal(prefs.projectOverrides[seeded.s1Key], undefined);

  ctl1.close();
  ctl1 = null;
  const { DatabaseSync } = getSqliteSync();
  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  const delRow = checkDb.prepare("SELECT * FROM session_deleted WHERE id = ?").get(seeded.s1Key);
  const ovRow = checkDb.prepare("SELECT * FROM session_project_overrides WHERE id = ?").get(seeded.s1Key);
  checkDb.close();
  assert.ok(delRow && Number(delRow.deleted_at) > 0, "SQLite session_deleted tombstone must persist");
  assert.equal(ovRow, undefined, "deleted session override must be cleaned from SQLite");

  // Survives fresh controller restart & forced rescan even without session-prefs.json
  await rm(path.join(tmpDir, "session-prefs.json"), { force: true });
  ctl2 = createSessionController({ config: cfg, agentHub, homeDir: tmpDir, dbPath, enableTurnIndexer: false });
  const afterRestart = ctl2.listSessions({ view: "projects", force: true });
  assert.equal(afterRestart.sessions.some((s) => s.id === seeded.s1Key), false);
  assert.equal(afterRestart.sessions.some((s) => s.id === seeded.s2Key), true);
});

test("HTTP /api/ui/sessions/move-project and /api/ui/sessions/delete work end-to-end", async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "localmcp-http-move-del-"));
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = path.join(tmpDir, ".codex");
  let router = null;
  let server = null;
  t.after(async () => {
    try { router?.close(); } catch {}
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    await rm(tmpDir, { recursive: true, force: true });
  });

  const seeded = await createSeededCodexHome(tmpDir);
  const secretKey = randomUUID();
  const cfg = createRuntimeConfig({
    cwd: seeded.projA,
    env: { SECRET_KEY: secretKey, ALLOWED_ROOTS: `${seeded.projA}${path.delimiter}${seeded.projB}` },
  });
  const auth = createAuthService({ config: cfg });
  const audit = createAuditLogger({ auditDir: path.join(tmpDir, "audit") });
  const agentHub = createAgentHub({ baseDir: path.join(tmpDir, "tasks"), defaultCwd: seeded.projA, providers: new Map() });
  router = createUiRouter({
    config: cfg,
    auth,
    audit,
    agentHub,
    homeDir: tmpDir,
    dbPath: path.join(tmpDir, "ui-cache.sqlite"),
  });

  server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const handled = await router.handle(req, res, url);
    if (!handled) {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  // Login to obtain HttpOnly session cookie + CSRF token
  const loginRes = await fetch(`${origin}/api/ui/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ key: secretKey }),
  });
  assert.equal(loginRes.status, 200);
  const setCookies = loginRes.headers.getSetCookie?.() || [loginRes.headers.get("set-cookie") || ""];
  const cookieHeader = setCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
  const headers = {
    "Content-Type": "application/json",
    Cookie: cookieHeader,
    Origin: origin,
    "Sec-Fetch-Site": "same-origin",
  };

  // Seed list
  const list1 = await fetch(`${origin}/api/ui/sessions?view=projects`, { headers }).then((r) => r.json());
  assert.equal(list1.ok, true);
  assert.ok(list1.sessions.some((s) => s.id === seeded.s1Key));

  // Move s1 to beta via HTTP
  const moveRes = await fetch(`${origin}/api/ui/sessions/move-project`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: seeded.s1Key, projectPath: seeded.projB, projectName: "beta" }),
  });
  assert.equal(moveRes.status, 200);
  const moveData = await moveRes.json();
  assert.equal(moveData.ok, true);
  assert.equal(moveData.projectKey, normalizeCanonicalKey(seeded.projB));

  // Verify via GET /api/ui/sessions
  const list2 = await fetch(`${origin}/api/ui/sessions?view=projects`, { headers }).then((r) => r.json());
  assert.equal(list2.sessions.find((s) => s.id === seeded.s1Key)?.projectKey, normalizeCanonicalKey(seeded.projB));

  // Delete s2 via HTTP
  const delRes = await fetch(`${origin}/api/ui/sessions/delete`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: seeded.s2Key }),
  });
  assert.equal(delRes.status, 200);
  const delData = await delRes.json();
  assert.equal(delData.ok, true);
  assert.equal(delData.deleted, true);

  const list3 = await fetch(`${origin}/api/ui/sessions?view=projects`, { headers }).then((r) => r.json());
  assert.equal(list3.sessions.some((s) => s.id === seeded.s2Key), false);
  assert.equal(list3.sessions.some((s) => s.id === seeded.s1Key), true);
  assert.equal(existsSync(seeded.s2Path), true);
});

test("frontend UI exposes move-to-project and delete actions in session menu, batch bar, and modals", async () => {
  const appSource = await readFile(path.join(REPO_ROOT, "src", "ui", "public", "app.js"), "utf8");
  assert.match(appSource, /data-action="session-menu-move-project"/);
  assert.match(appSource, /data-action="session-menu-delete"/);
  assert.match(appSource, /data-action="batch-move-project"/);
  assert.match(appSource, /data-action="batch-delete"/);
  assert.match(appSource, /\/api\/ui\/sessions\/move-project/);
  assert.match(appSource, /\/api\/ui\/sessions\/delete/);
  assert.match(appSource, /id="session-move-modal"/);
  assert.match(appSource, /id="session-delete-modal"/);
  assert.match(appSource, /msg\.kind === "session-moved"/);
  assert.match(appSource, /msg\.kind === "session-deleted"/);
});
