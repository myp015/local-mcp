import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { collectOpenCodeQuota } from "../../src/ui/engine-quota.js";
import { aggregateOpenCodeUsage } from "../../src/ui/sessions/opencode-usage.js";
import { clearOpenCodeUsageScanCache, scanOpenCodeUsage } from "../../src/ui/sessions/opencode-usage-db.js";
import { createOpenCodeUsageObserver } from "../../src/ui/sessions/opencode-usage-observer.js";
import { openUiDb } from "../../src/ui/ui-db.js";
import { removeUsageFixture } from "./helpers/usage-fixture.mjs";

test("OpenCode sums completed request components, including reasoning and cache", () => {
  const rows = [];
  for (let index = 0; index < 501; index++) {
    rows.push({ id: `m-${index}`, session_id: "s", source: "v1", time_updated: 1, data: { role: "assistant", providerID: "p", time: { created: index, completed: 1 }, tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 }, total: 9999 } } });
  }
  rows.push({ id: "m-0", session_id: "s", source: "v2", type: "assistant", time_updated: 2, data: { time: { created: 1 }, tokens: { input: 100 } } });
  rows.push({ id: "compact", session_id: "s", source: "v2", type: "compaction", time_updated: 2, data: { status: "completed", time: { created: 600 }, tokens: { input: 10, output: 2, cache: { read: 3 } } } });
  rows.push({ id: "user", session_id: "s", source: "v1", time_updated: 1, data: { role: "user", time: { completed: 1 }, tokens: { input: 99999 } } });
  const result = aggregateOpenCodeUsage(rows);
  assert.equal(result.requestCount, 501);
  assert.equal(result.inputTokens, 510);
  assert.equal(result.outputTokens, 2502);
  assert.equal(result.cacheReadTokens, 2003);
  assert.equal(result.cacheCreationTokens, 2500);
  assert.equal(result.totalTokens, 7515);
  assert.equal(result.cacheHitRate, 2003 / 5013);
  assert.equal(result.byProvider.p.calls, 500);
  assert.equal(result.bySession.s.totalTokens, 7515);
  assert.equal(result.bySession.s.usageVersion, 2);
  assert.equal(result.latestContextTokens, 13);
});

test("OpenCode scans mixed SQLite layouts and excludes orphan sessions", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "opencode-usage-"));
  const dbPath = path.join(home, "opencode.db");
  const db = new DatabaseSync(dbPath);
  t.after(() => { db.close(); removeUsageFixture(home, ["opencode-usage-"]); });
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY);
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY);
    CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
    INSERT INTO session VALUES ('s');
    INSERT INTO session_v2 VALUES ('s');
  `);
  const v1 = JSON.stringify({ role: "assistant", providerID: "p1", modelID: "m1", time: { completed: 1 }, tokens: { input: 3, cache: { read: 2 } } });
  const v2 = JSON.stringify({ providerID: "p1", modelID: "m2", time: { completed: 1 }, tokens: { input: 4, reasoning: 1 } });
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run("m", "s", v1, 1, 1);
  db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run("orphan", "missing", v1, 1, 1);
  db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)").run("m", "s", "assistant", v2, 1, 2);
  const result = scanOpenCodeUsage(home, { OPENCODE_DB: dbPath });
  assert.equal(result.schema, "mixed");
  assert.equal(result.complete, true);
  assert.equal(result.requestCount, 1);
  assert.equal(result.totalTokens, 5);

  const xdgDir = path.join(home, ".local", "share", "opencode");
  mkdirSync(xdgDir, { recursive: true });
  const quota = await collectOpenCodeQuota({ homeDir: home, env: { OPENCODE_DB: dbPath } });
  assert.equal(quota.localUsage.totalTokensObserved, 5);
  const quotaDefault = await collectOpenCodeQuota({ homeDir: home, env: { XDG_DATA_HOME: path.dirname(xdgDir) } });
  assert.equal(quotaDefault.localUsage.totalTokensObserved, null);
});

test("OpenCode mixed layouts prefer the latest copy and V2 on equal timestamps", () => {
  const base = { id: "m", session_id: "s", time_updated: 10 };
  const v1 = { ...base, source: "v1", data: { role: "assistant", time: { created: 1, completed: 2 }, tokens: { input: 1 } } };
  const v2 = { ...base, source: "v2", type: "assistant", data: { model: { providerID: "v2-provider" }, time: { created: 1, completed: 2 }, tokens: { input: 2 } } };
  assert.equal(aggregateOpenCodeUsage([v1, v2]).totalTokens, 2);
  assert.equal(aggregateOpenCodeUsage([v2, v1]).byProvider["v2-provider"].totalTokens, 2);
  assert.equal(aggregateOpenCodeUsage([v2, { ...v1, time_updated: 11 }]).totalTokens, 1);
  assert.equal(aggregateOpenCodeUsage([v1, { ...v2, type: "user", time_updated: 12 }]).totalTokens, 1);
  assert.equal(aggregateOpenCodeUsage([{ ...v1, data: { ...v1.data, time: { completed: null } } }]).totalTokens, 1);
});

test("OpenCode observer and uiDb replace unversioned totals cleanly", async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), "opencode-obs-"));
  const dataDir = path.join(home, ".local", "share", "opencode");
  mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "opencode.db");
  const ocDb = new DatabaseSync(dbPath);
  ocDb.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, model TEXT, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
    INSERT INTO session VALUES ('s1', 'claude-sonnet', 100, NULL);
  `);
  ocDb.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run(
    "m1",
    "s1",
    JSON.stringify({ role: "assistant", providerID: "anthropic", modelID: "claude-sonnet", time: { created: 10, completed: 20 }, tokens: { input: 10, output: 5, cache: { read: 5, write: 0 } } }),
    10,
    20
  );
  ocDb.close();

  const quota = await collectOpenCodeQuota({ homeDir: home, env: {} });
  assert.equal(quota.localUsage.totalTokensObserved, 20);
  assert.equal(quota.localUsage.inputTokens, 10);
  assert.equal(quota.localUsage.cacheReadTokens, 5);

  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const observer = createOpenCodeUsageObserver({ homeDir: home, env: {}, onUpdate: (v) => { if (v) resolveDone(v); } });
  t.after(async () => { await observer.close(); removeUsageFixture(home, ["opencode-obs-"]); });
  observer.getSnapshot();
  let timer;
  const result = await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("observer timeout")), 5000); })]).finally(() => clearTimeout(timer));
  assert.equal(result.totalTokens, 20);

  const uiDb = openUiDb(":memory:");
  try {
    uiDb.upsertSessions([{ id: "opencode:s1", sessionId: "s1", engine: "opencode", title: "OC", sourceMtimeMs: 10, usage: { contextTokens: 999, totalTokens: 999 } }]);
    assert.equal(uiDb.getEngineUsageSummary().get("opencode").totalTokensObserved, 0);
    assert.equal(uiDb.replaceObservedUsage("opencode", result.bySession), 1);
    assert.equal(uiDb.getSession("opencode:s1").usage.totalTokens, 20);
  } finally { uiDb.close(); }
});

test("Issue #149: OpenCode streams JSON1 projections on multi-MB rows, handles malformed JSON and caches unchanged DBs", (t) => {
  clearOpenCodeUsageScanCache();
  const home = mkdtempSync(path.join(os.tmpdir(), "opencode-big-"));
  const dbPath = path.join(home, "opencode.db");
  const db = new DatabaseSync(dbPath);
  t.after(() => {
    clearOpenCodeUsageScanCache();
    db.close();
    removeUsageFixture(home, ["opencode-big-"]);
  });
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, model TEXT, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_archived INTEGER);
    CREATE TABLE message (id TEXT, session_id TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, data TEXT, time_created INTEGER, time_updated INTEGER);
    INSERT INTO session VALUES ('s1', 'claude-sonnet', 100, NULL);
    INSERT INTO session_v2 VALUES ('s2', NULL);
  `);

  // 6 rows * ~6 MB raw JSON padding (~36 MB raw payload)
  const bloat = "x".repeat(6 * 1024 * 1024);
  const insertV1 = db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)");
  const insertV2 = db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)");
  for (let i = 0; i < 3; i += 1) {
    insertV1.run(
      `v1-${i}`,
      "s1",
      JSON.stringify({
        role: "assistant",
        providerID: "",
        model: { providerID: "p-v1", modelID: "m-v1" },
        time: { created: 100 + i, completed: null },
        tokens: { input: 10, output: 5, reasoning: true, cache: { read: 2, write: 1 } },
        bloat,
      }),
      100 + i,
      200 + i
    );
    insertV2.run(
      `v2-${i}`,
      "s2",
      "assistant",
      JSON.stringify({
        providerID: "p-v2",
        modelID: "m-v2",
        time: { created: 300 + i, completed: 400 + i },
        tokens: { input: 20, output: 2.5, reasoning: 3, cache: { read: 4, write: 0 } },
        bloat,
      }),
      300 + i,
      400 + i
    );
  }
  insertV1.run("bad-json", "s1", "{broken", 1, 1);
  insertV1.run("null-data", "s1", null, 1, 1);

  globalThis.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const first = scanOpenCodeUsage(home, { OPENCODE_DB: dbPath }, { includeRequests: true });
  const heapDelta = process.memoryUsage().heapUsed - heapBefore;
  assert.equal(first.complete, true);
  assert.equal(first.requestCount, 6);
  // v1: 3 * (10 + 5 + 2 + 1) = 54 (reasoning:true ignored), v2: 3 * (20 + 3 + 4) = 81 (output:2.5 ignored)
  assert.equal(first.inputTokens, 90);
  assert.equal(first.outputTokens, 24);
  assert.equal(first.cacheReadTokens, 18);
  assert.equal(first.cacheCreationTokens, 3);
  assert.equal(first.totalTokens, 135);
  assert.equal(first.byProvider["p-v1"].calls, 3);
  assert.equal(first.byProvider["p-v2"].calls, 3);
  assert.equal(first.latestModel, "m-v2");
  assert.equal(first.requests.size, 6);
  assert.ok(heapDelta < 24 * 1024 * 1024, `expected bounded heap delta < 24 MB, got ${heapDelta} bytes`);

  // Mutating returned object must not pollute the signature cache
  first.byProvider["p-v1"].calls = 999;
  const second = scanOpenCodeUsage(home, { OPENCODE_DB: dbPath }, { includeRequests: true });
  assert.equal(second.totalTokens, 135);
  assert.equal(second.byProvider["p-v1"].calls, 3);
  assert.equal(second.requests.size, 6);

  // Writing a new completed row invalidates the signature cache cleanly
  insertV2.run(
    "v2-extra",
    "s2",
    "assistant",
    JSON.stringify({
      providerID: "p-v2",
      modelID: "m-v2-new",
      time: { created: 500, completed: 600 },
      tokens: { input: 5, output: 5 },
    }),
    500,
    600
  );
  const third = scanOpenCodeUsage(home, { OPENCODE_DB: dbPath });
  assert.equal(third.complete, true);
  assert.equal(third.requestCount, 7);
  assert.equal(third.totalTokens, 145);
  assert.equal(third.latestModel, "m-v2-new");
});
