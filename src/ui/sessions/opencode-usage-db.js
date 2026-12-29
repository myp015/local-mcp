import { existsSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { discoverMiMoLocations, discoverOpenCodeLocations } from "../../agents/embedded-runtimes.js";
import { aggregateOpenCodeUsage } from "./opencode-usage.js";

const MAX_USAGE_CACHE_ENTRIES = 8;
const MAX_FALLBACK_RAW_DATA_BYTES = 2 * 1024 * 1024;
const usageScanCache = new Map();

function signature(file) {
  try {
    const stat = statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch { return "missing"; }
}

function buildScanCacheKey(dbPaths, { includeRequests = false } = {}) {
  return JSON.stringify([
    Boolean(includeRequests),
    ...dbPaths.map((dbPath) => `${dbPath}=${signature(dbPath)}|${signature(`${dbPath}-wal`)}`),
  ]);
}

function cloneOpenCodeScanResult(result) {
  if (!result || typeof result !== "object") return result;
  const bySession = Object.create(null);
  if (result.bySession && typeof result.bySession === "object") {
    for (const [k, v] of Object.entries(result.bySession)) {
      bySession[k] = v && typeof v === "object" ? { ...v } : v;
    }
  }
  const byProvider = Object.create(null);
  if (result.byProvider && typeof result.byProvider === "object") {
    for (const [k, v] of Object.entries(result.byProvider)) {
      byProvider[k] = v && typeof v === "object" ? { ...v } : v;
    }
  }
  const cloned = {
    ...result,
    bySession,
    byProvider,
  };
  if (result.requests instanceof Map) {
    const requests = new Map();
    for (const [k, v] of result.requests.entries()) {
      requests.set(k, v && typeof v === "object" ? { ...v } : v);
    }
    cloned.requests = requests;
  }
  return cloned;
}

function getCachedScan(cacheKey) {
  if (!usageScanCache.has(cacheKey)) return null;
  const entry = usageScanCache.get(cacheKey);
  usageScanCache.delete(cacheKey);
  usageScanCache.set(cacheKey, entry);
  return cloneOpenCodeScanResult(entry);
}

function setCachedScan(cacheKey, result) {
  if (!result?.complete) return;
  if (usageScanCache.has(cacheKey)) usageScanCache.delete(cacheKey);
  usageScanCache.set(cacheKey, cloneOpenCodeScanResult(result));
  while (usageScanCache.size > MAX_USAGE_CACHE_ENTRIES) {
    const oldest = usageScanCache.keys().next().value;
    if (oldest === undefined) break;
    usageScanCache.delete(oldest);
  }
}

export function clearOpenCodeUsageScanCache() {
  usageScanCache.clear();
}

function firstTruthy(a, b, c) {
  return a || b || c || "";
}

function buildProjectedUsageMessageSql({ table, hasType }) {
  const typeSelect = hasType ? "type" : "NULL AS type";
  const typeWhere = hasType ? "type IN ('assistant', 'compaction') AND " : "";
  return `
    SELECT
      id,
      session_id,
      ${typeSelect},
      time_created,
      time_updated,
      json_type(data, '$.time') AS time_type,
      json_type(data, '$.time.completed') AS time_completed_type,
      json_extract(
        data,
        '$.role',
        '$.status',
        '$.time.created',
        '$.tokens.input',
        '$.tokens.output',
        '$.tokens.reasoning',
        '$.tokens.cache.read',
        '$.tokens.cache.write',
        '$.providerID',
        '$.model.providerID',
        '$.provider.id',
        '$.modelID',
        '$.model.modelID',
        '$.model.id'
      ) AS projected
    FROM ${table}
    WHERE ${typeWhere}(
      CASE WHEN json_valid(data) = 1 THEN json_type(data, '$.tokens') ELSE NULL END
    ) = 'object'
  `;
}

function buildCompactUsageRow(row, source) {
  if (!row || typeof row.projected !== "string") return null;
  let arr;
  try { arr = JSON.parse(row.projected); } catch { return null; }
  if (!Array.isArray(arr)) return null;
  const data = {
    role: arr[0],
    status: arr[1],
    tokens: {
      input: arr[3],
      output: arr[4],
      reasoning: arr[5],
      cache: {
        read: arr[6],
        write: arr[7],
      },
    },
    providerID: firstTruthy(arr[8], arr[9], arr[10]),
    modelID: firstTruthy(arr[11], arr[12], arr[13]),
  };
  if (row.time_type === "object") {
    data.time = {};
    if (arr[2] !== null && arr[2] !== undefined) data.time.created = arr[2];
    if (row.time_completed_type !== null && row.time_completed_type !== undefined) {
      data.time.completed = true;
    }
  }
  return {
    id: row.id,
    session_id: row.session_id,
    ...(source === "v2" ? { type: row.type } : {}),
    time_created: row.time_created,
    time_updated: row.time_updated,
    source,
    data,
  };
}

function upsertLatestRow(latestRows, row) {
  if (!row?.id || !row?.session_id) return;
  if (row.source === "v2" && row.type !== "assistant" && row.type !== "compaction") return;
  const key = JSON.stringify([String(row.session_id), String(row.id)]);
  const previous = latestRows.get(key);
  const nextUpdated = Number(row.time_updated || 0);
  const prevUpdated = Number(previous?.time_updated || 0);
  const newer = nextUpdated > prevUpdated;
  const v2Tie = nextUpdated === prevUpdated && row.source === "v2" && previous?.source !== "v2";
  if (!previous || newer || v2Tie) latestRows.set(key, row);
}

function isMissingJsonFunctionError(err) {
  return /no such function:\s*json_/i.test(String(err?.message || err || ""));
}

function streamUsageRowsFromTable(db, { table, source, hasType, sessionIds, latestRows }) {
  const projectedSql = buildProjectedUsageMessageSql({ table, hasType });
  try {
    const stmt = db.prepare(projectedSql);
    for (const row of stmt.iterate()) {
      if (!sessionIds.has(String(row.session_id))) continue;
      const compact = buildCompactUsageRow(row, source);
      if (compact) upsertLatestRow(latestRows, compact);
    }
    return;
  } catch (err) {
    if (!isMissingJsonFunctionError(err)) throw err;
  }

  // Fallback for stripped SQLite builds without JSON1: stream rows and cap raw JSON size.
  const typeSelect = hasType ? "type, " : "";
  const typeWhere = hasType ? " AND type IN ('assistant', 'compaction')" : "";
  const fallbackSql = `
    SELECT id, session_id, ${typeSelect}data, time_created, time_updated
    FROM ${table}
    WHERE data IS NOT NULL AND LENGTH(CAST(data AS BLOB)) <= ${MAX_FALLBACK_RAW_DATA_BYTES}${typeWhere}
  `;
  const fallbackStmt = db.prepare(fallbackSql);
  for (const row of fallbackStmt.iterate()) {
    if (!sessionIds.has(String(row.session_id))) continue;
    upsertLatestRow(latestRows, { ...row, source });
  }
}

export function resolveOpenCodeDbPaths(homeDir, env = {}) {
  const candidates = [];
  if (env?.OPENCODE_DB) candidates.push(env.OPENCODE_DB);
  if (env?.XDG_DATA_HOME) candidates.push(path.join(env.XDG_DATA_HOME, "opencode", "opencode.db"));
  if (homeDir) candidates.push(path.join(homeDir, ".local", "share", "opencode", "opencode.db"));
  for (const loc of discoverOpenCodeLocations({ home: homeDir, env })) {
    if (loc?.dbPath) candidates.push(loc.dbPath);
  }
  const out = [];
  const seen = new Set();
  const isWin = os.platform() === "win32";
  for (const item of candidates) {
    if (!item || typeof item !== "string") continue;
    const resolved = path.resolve(item);
    const key = isWin ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function resolveMiMoDbPaths(homeDir, env = {}) {
  const candidates = [];
  if (env?.MIMOCODE_DB) candidates.push(env.MIMOCODE_DB);
  if (env?.XDG_DATA_HOME) candidates.push(path.join(env.XDG_DATA_HOME, "mimocode", "mimocode.db"));
  if (homeDir) candidates.push(path.join(homeDir, ".local", "share", "mimocode", "mimocode.db"));
  for (const loc of discoverMiMoLocations({ home: homeDir, env })) {
    if (loc?.dbPath) candidates.push(loc.dbPath);
  }
  const out = [];
  const seen = new Set();
  const isWin = os.platform() === "win32";
  for (const item of candidates) {
    if (!item || typeof item !== "string") continue;
    const resolved = path.resolve(item);
    const key = isWin ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function scanMiMoUsage(homeDir, env = {}, options = {}) {
  const dbPaths = (Array.isArray(options.dbPaths) ? options.dbPaths : resolveMiMoDbPaths(homeDir, env))
    .filter((dbPath) => dbPath && existsSync(dbPath));
  return scanOpenCodeUsage(homeDir, env, { ...options, dbPaths });
}

export function scanOpenCodeUsage(homeDir, env = {}, options = {}) {
  const dbPaths = (Array.isArray(options.dbPaths) ? options.dbPaths : resolveOpenCodeDbPaths(homeDir, env))
    .filter((dbPath) => dbPath && existsSync(dbPath));
  if (dbPaths.length === 0) return { available: false, complete: false, hasUsage: false };

  const cacheKey = buildScanCacheKey(dbPaths, options);
  if (!options?.bypassCache) {
    const cached = getCachedScan(cacheKey);
    if (cached) return cached;
  }

  const latestRows = new Map();
  let hasV1 = false;
  let hasV2 = false;
  let sessionCount = 0;
  let changedDuringRead = false;
  let readError = false;
  let accountLoggedIn = false;
  let accountHost = "";
  let fallbackLatestModel = "";
  let fallbackLatestUpdatedMs = 0;

  for (const dbPath of dbPaths) {
    const before = `${signature(dbPath)}|${signature(`${dbPath}-wal`)}`;
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec("BEGIN");
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
      const v1 = tables.has("session") && tables.has("message");
      const v2 = tables.has("session_v2") && tables.has("session_message");
      if (!v1 && !v2) {
        db.exec("COMMIT");
        readError = true;
        continue;
      }
      if (v1) hasV1 = true;
      if (v2) hasV2 = true;

      if (tables.has("control_account")) {
        try {
          const ctrl = db.prepare("SELECT url FROM control_account WHERE active = 1 LIMIT 1").get();
          if (ctrl && !accountLoggedIn) {
            accountLoggedIn = true;
            try { accountHost = new URL(ctrl.url).host; } catch {}
          }
        } catch {}
      }
      if (!accountLoggedIn && tables.has("account")) {
        try {
          const acct = db.prepare("SELECT url FROM account LIMIT 1").get();
          if (acct) {
            accountLoggedIn = true;
            try { accountHost = new URL(acct.url).host; } catch {}
          }
        } catch {}
      }

      const sessionIds = new Set();
      if (v1) {
        const cols = new Set(db.prepare("PRAGMA table_info(session)").all().map((c) => c.name));
        const selectFields = [
          "id",
          cols.has("model") ? "model" : "NULL AS model",
          cols.has("time_updated") ? "time_updated" : "0 AS time_updated",
          cols.has("time_archived") ? "time_archived" : "NULL AS time_archived",
        ].join(", ");
        for (const row of db.prepare(`SELECT ${selectFields} FROM session`).iterate()) {
          sessionIds.add(String(row.id));
          if (row.time_archived == null || Number(row.time_archived) === 0) {
            sessionCount += 1;
            const upd = Number(row.time_updated || 0);
            let m = String(row.model || "").trim();
            if (m.startsWith("{")) {
              try {
                const parsed = JSON.parse(m);
                m = String(parsed?.modelID || parsed?.id || "").trim();
              } catch { m = ""; }
            }
            if (m && upd >= fallbackLatestUpdatedMs) {
              fallbackLatestUpdatedMs = upd;
              fallbackLatestModel = m;
            }
          }
        }
      }
      if (v2) {
        const cols = new Set(db.prepare("PRAGMA table_info(session_v2)").all().map((c) => c.name));
        const selectFields = [
          "id",
          cols.has("time_archived") ? "time_archived" : "NULL AS time_archived",
        ].join(", ");
        for (const row of db.prepare(`SELECT ${selectFields} FROM session_v2`).iterate()) {
          sessionIds.add(String(row.id));
          if (row.time_archived == null || Number(row.time_archived) === 0) sessionCount += 1;
        }
      }
      if (v1) {
        streamUsageRowsFromTable(db, {
          table: "message",
          source: "v1",
          hasType: false,
          sessionIds,
          latestRows,
        });
      }
      if (v2) {
        streamUsageRowsFromTable(db, {
          table: "session_message",
          source: "v2",
          hasType: true,
          sessionIds,
          latestRows,
        });
      }
      db.exec("COMMIT");
      const after = `${signature(dbPath)}|${signature(`${dbPath}-wal`)}`;
      if (before !== after) changedDuringRead = true;
    } catch {
      readError = true;
    } finally {
      try { db?.close(); } catch {}
    }
  }

  const schema = hasV1 && hasV2 ? "mixed" : hasV1 ? "v1" : hasV2 ? "v2" : "unknown";
  if (readError && latestRows.size === 0) {
    return {
      available: true,
      complete: false,
      hasUsage: false,
      sessionCount,
      accountLoggedIn,
      accountHost,
      latestModel: fallbackLatestModel,
      schema,
      changedDuringRead,
    };
  }

  const usage = aggregateOpenCodeUsage(latestRows.values(), options);
  const resolvedModel = usage.latestModel || fallbackLatestModel;
  const resolvedUpdatedAt = usage.latestUpdatedAt || (fallbackLatestUpdatedMs > 0 ? new Date(fallbackLatestUpdatedMs).toISOString() : "");
  const complete = !readError && !changedDuringRead && usage.requestCount > 0;

  const result = complete
    ? {
        ...usage,
        latestModel: resolvedModel,
        latestUpdatedAt: resolvedUpdatedAt,
        sessionCount,
        accountLoggedIn,
        accountHost,
        available: true,
        complete: true,
        hasUsage: true,
        schema,
      }
    : {
        totalTokens: null,
        partialUsage: usage,
        latestModel: resolvedModel,
        latestUpdatedAt: resolvedUpdatedAt,
        sessionCount,
        accountLoggedIn,
        accountHost,
        available: true,
        complete: false,
        hasUsage: usage.requestCount > 0,
        changedDuringRead,
        schema,
      };
  if (complete) setCachedScan(cacheKey, result);
  return result;
}
