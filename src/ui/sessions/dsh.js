import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { isUuid } from "../../agents/providers/bin-resolve.js";
import { sanitizeSensitiveText } from "../../agents/store.js";
import { decompressZstdSync } from "../../core/zstd-utils.js";
import { buildFastDshIndexEntries } from "../session-index.js";
import { convertDshExtraEvent, enrichToolStepWithOutput, extractExitCode } from "../tool-normalizer.js";
import { stripTimelineStepPayloads } from "../step-details.js";
import {
  ACTIVE_MTIME_WINDOW_MS,
  DAY_MS,
  MAX_SESSIONS_PER_ENGINE,
  buildSessionSummary,
  extractAttachmentsFromContentBlocks,
  extractAttachmentsFromTextMetadata,
  extractContentText,
  foldTimelineItems,
  mergeNormalizedAttachments,
  normalizeToolStep,
  streamBufferLines,
  stripInjectedXml,
  summarizeTitle,
  withSummaryCache,
} from "./io-cache.js";

const DSH_IGNORED_USER_SOURCES = new Set([
  "agent-instructions",
  "runtime-context",
  "skill-catalog",
  "time-context",
  "dsh-session-title-llm",
  "user-approval",
]);

const DSH_ARCHIVED_CACHE = new Map();

function readDshArchivedSessionIds(homeDir) {
  const wsPath = path.join(homeDir, ".dsh", "storages", "workspace.json");
  if (!existsSync(wsPath)) return new Set();
  try {
    const st = statSync(wsPath);
    const sig = `${st.mtimeMs}:${st.size}`;
    const hit = DSH_ARCHIVED_CACHE.get(wsPath);
    if (hit && hit.sig === sig) return hit.set;
    const data = JSON.parse(readFileSync(wsPath, "utf8"));
    const raw = Array.isArray(data?.global?.archivedSessionIds) ? data.global.archivedSessionIds : [];
    const set = new Set(raw.map((id) => String(id || "").trim()).filter(Boolean));
    if (DSH_ARCHIVED_CACHE.size > 8) DSH_ARCHIVED_CACHE.clear();
    DSH_ARCHIVED_CACHE.set(wsPath, { sig, set });
    return set;
  } catch {
    return new Set();
  }
}

function createDshEventParseState({ cwd = "", needFull = true, title = "" } = {}) {
  return {
    cwd,
    needFull,
    title,
    openTurn: false,
    preview: "",
    model: "",
    contextTokens: 0,
    contextWindow: 0,
    waitingApproval: false,
    sawAssistantMessage: false,
    lastErrorText: "",
    isSubagent: false,
    parentSessionId: "",
    rawItems: [],
    toolMap: new Map(),
    currentTurnStartMs: 0,
  };
}

function feedDshEventObject(obj, state) {
  if (!obj || typeof obj !== "object") return;
  const { needFull, toolMap, rawItems } = state;
  const t = obj.time ? new Date(obj.time).toISOString() : "";
  if (obj.type === "session") {
    if (!state.cwd && obj.cwd) state.cwd = String(obj.cwd);
    const parentRef = String(obj.parentSession || obj.parentSessionId || obj.parentId || "").trim();
    if (parentRef) {
      state.parentSessionId = parentRef.startsWith("dsh:") ? parentRef : `dsh:${parentRef}`;
      state.isSubagent = true;
    } else if (obj.origin === "subagent" || Number(obj.delegationDepth) > 0) {
      state.isSubagent = true;
    }
  } else if (obj.type === "subagent/descriptor") {
    state.isSubagent = true;
    if (!state.title && obj.data?.label) state.title = summarizeTitle(obj.data.label);
  } else if (obj.type === "session/title" && obj.data?.title) {
    state.title = summarizeTitle(obj.data.title);
  } else if (obj.type === "turn/start") {
    state.openTurn = true;
    state.lastErrorText = "";
    state.currentTurnStartMs = Number(obj.time) || 0;
  } else if (obj.type === "turn/end") {
    state.openTurn = false;
    state.waitingApproval = false;
    if (obj.data?.model) state.model = String(obj.data.model);
    const tu = obj.data?.usage;
    if (tu && typeof tu === "object") {
      const tok = Number(tu.inputTokens || tu.input_tokens || tu.totalTokens || tu.total_tokens || 0);
      if (tok > 0) state.contextTokens = tok;
      const cw = Number(tu.contextWindow || tu.context_window || 0);
      if (cw > 0) state.contextWindow = cw;
    }
    const reason = obj.data?.reason;
    if (reason && typeof reason === "object" && reason.kind === "error") {
      const errObj = reason.error && typeof reason.error === "object" ? reason.error : reason;
      const errCode = typeof errObj.code === "string" ? errObj.code.trim() : "";
      const errMsg = typeof errObj.message === "string" ? errObj.message.trim() : "";
      const combined = errCode && errMsg ? `${errCode}: ${errMsg}` : errMsg || errCode || "DSH turn failed";
      state.lastErrorText = sanitizeSensitiveText(combined).slice(0, 400);
      if (!state.preview && state.lastErrorText) state.preview = state.lastErrorText.replace(/\s+/g, " ").slice(0, 140);
      if (needFull && state.lastErrorText) {
        rawItems.push({ kind: "assistant", text: `[error] ${state.lastErrorText}`, isError: true, time: t });
      }
    } else {
      state.lastErrorText = "";
    }
    if (needFull && state.currentTurnStartMs > 0 && Number(obj.time) > state.currentTurnStartMs) {
      rawItems.push({
        kind: "turn_duration",
        durationMs: Number(obj.time) - state.currentTurnStartMs,
        time: t,
      });
    }
    state.currentTurnStartMs = 0;
  } else if (obj.type === "approval/asked") {
    state.waitingApproval = true;
    if (needFull) {
      const evItem = convertDshExtraEvent(obj, { cwd: state.cwd, toolMap, sanitize: sanitizeSensitiveText });
      if (evItem) rawItems.push(evItem);
    }
  } else if (obj.type === "approval/decided") {
    state.waitingApproval = false;
    if (needFull) convertDshExtraEvent(obj, { cwd: state.cwd, toolMap, sanitize: sanitizeSensitiveText });
  } else if ((obj.type === "command/run" || obj.type === "command/done" || obj.type === "todo/write") && needFull) {
    const evItem = convertDshExtraEvent(obj, { cwd: state.cwd, toolMap, sanitize: sanitizeSensitiveText });
    if (evItem) rawItems.push(evItem);
  } else if (obj.type === "user/message" && obj.data) {
    const srcKind = String(obj.data?.source?.kind || "user");
    if (DSH_IGNORED_USER_SOURCES.has(srcKind)) return;
    const txt = extractContentText(obj.data.content) || String(obj.data.content || "");
    const clean = stripInjectedXml(txt);
    const attachments = mergeNormalizedAttachments(
      extractAttachmentsFromContentBlocks(obj.data.content),
      extractAttachmentsFromContentBlocks(obj.data.attachments || obj.data.media),
      extractAttachmentsFromTextMetadata(txt)
    );
    if (clean || attachments.length > 0) {
      if (!state.title) state.title = summarizeTitle(clean || attachments.map((a) => a.name).join(", "));
      state.preview = (clean || attachments.map((a) => a.name).join(", ")).replace(/\s+/g, " ").slice(0, 140);
      if (needFull) {
        rawItems.push({
          kind: "user",
          text: clean,
          ...(attachments.length > 0 ? { attachments } : {}),
          time: t,
        });
      }
    }
  } else if (obj.type === "assistant/message" && obj.data?.message) {
    state.sawAssistantMessage = true;
    if (obj.data.message.model) state.model = String(obj.data.message.model);
    const mu = obj.data.message.usage || obj.data.message?.source?.replayState?.response?.usage;
    if (mu && typeof mu === "object") {
      const tok = Number(mu.inputTokens || mu.input_tokens || mu.prompt_tokens || mu.totalTokens || 0);
      if (tok > 0) state.contextTokens = tok;
    }
    const content = obj.data.message.content ?? obj.data.message;
    if (Array.isArray(content)) {
      const isInlineToolBlock = (b) =>
        b?.type === "tool-call" ||
        b?.type === "tool_use" ||
        b?.type === "tool_call" ||
        b?.type === "function_call" ||
        b?.type === "function-call" ||
        b?.type === "server_tool_use" ||
        b?.type === "mcp_tool_use" ||
        (typeof b?.type === "string" && /(?:tool[-_]call|tool[-_]use|function[-_]call)$/i.test(b.type));
      const hasToolCalls =
        obj.data.message?.source?.replayState?.response?.stopReason === "toolUse" ||
        content.some(isInlineToolBlock);
      for (const block of content) {
        if ((block?.type === "thinking" || block?.type === "reasoning") && needFull) {
          const th = block.thinking || block.text || "";
          if (th) rawItems.push({ kind: "thinking", text: th, time: t });
        } else if (block?.type === "text" && typeof block.text === "string") {
          const clean = stripInjectedXml(block.text);
          if (clean) {
            state.preview = clean.replace(/\s+/g, " ").slice(0, 140);
            if (needFull) {
              rawItems.push({
                kind: "assistant",
                text: clean,
                isStageReply: hasToolCalls,
                time: t,
              });
            }
          }
        } else if (needFull && isInlineToolBlock(block)) {
          const callId = String(block.callId || block.toolCallId || block.id || "");
          if (!callId || !toolMap.has(callId)) {
            const step = normalizeToolStep(
              {
                id: callId,
                name: block.name || block.toolName || block.function?.name || block.type || "tool",
                arguments: block.arguments ?? block.args ?? block.input ?? block.function?.arguments ?? "",
                time: t,
              },
              state.cwd
            );
            const toolItem = { kind: "tool", ...step };
            rawItems.push(toolItem);
            if (callId) toolMap.set(callId, toolItem);
          }
        }
      }
    } else {
      const txt = extractContentText(content);
      const clean = stripInjectedXml(txt);
      if (clean) {
        state.preview = clean.replace(/\s+/g, " ").slice(0, 140);
        if (needFull) rawItems.push({ kind: "assistant", text: clean, time: t });
      }
    }
  } else if (obj.type === "tool/call" && needFull) {
    const callId = String(obj.data?.callId || "");
    if (!callId || !toolMap.has(callId)) {
      const step = normalizeToolStep(
        {
          id: callId,
          name: obj.data?.name || "tool",
          arguments: obj.data?.arguments || "",
          time: t,
        },
        state.cwd
      );
      const toolItem = { kind: "tool", ...step };
      rawItems.push(toolItem);
      if (callId) toolMap.set(callId, toolItem);
    }
  } else if (obj.type === "job/settled" && needFull) {
    const callId = String(obj.data?.toolCall?.callId || obj.data?.toolCall?.rootCallId || "");
    const target = callId ? toolMap.get(callId) : null;
    if (target) {
      const dur =
        Number(obj.data?.finishedAt) > Number(obj.data?.startedAt)
          ? Math.round(Number(obj.data.finishedAt) - Number(obj.data.startedAt))
          : 0;
      const code = extractExitCode("", String(obj.data?.detail || ""));
      if (dur > 0) target.durationMs = dur;
      if (code !== null) {
        target.exitCode = code;
        target.stats = { ...(target.stats || {}), exitCode: code };
        if (code !== 0) target.status = "error";
      }
    }
  } else if (obj.type === "tool/result" && needFull) {
    const callId = String(obj.data?.message?.toolCallId || obj.data?.message?.source?.callId || "");
    const target = callId ? toolMap.get(callId) : null;
    if (target) {
      const outTxt = extractContentText(obj.data?.message?.content);
      enrichToolStepWithOutput(target, outTxt, {
        isError: Boolean(obj.data?.message?.isError),
        sanitize: sanitizeSensitiveText,
      });
    }
  }
}

export function parseDshEventRecords(records, { cwd = "", needFull = true, title = "" } = {}) {
  const state = createDshEventParseState({ cwd, needFull, title });
  for (const obj of Array.isArray(records) ? records : []) {
    feedDshEventObject(obj, state);
  }
  return state;
}

export function parseSingleDshZstd(homeDir, candidate, { needFull = false, collabCtx = null } = {}) {
  const cacheRoot = path.join(homeDir, ".dsh", "storages", "session_projcache", "sessions");
  const fullId = `dsh:${candidate.sessionId}`;
  const canDecompress = typeof zlib.zstdDecompressSync === "function";
  return withSummaryCache(`dsh:${candidate.zstdFile}`, candidate.mtimeMs, needFull, () => {
    let cwd = "";
    let openTurn = false;
    let title = "";
    for (const cacheName of [`${candidate.sessionId}.json`, `${candidate.dirName || candidate.sessionId}.json`]) {
      const cacheFile = path.join(cacheRoot, cacheName);
      if (existsSync(cacheFile)) {
        try {
          const meta = JSON.parse(readFileSync(cacheFile, "utf8"));
          const rows = meta?.record?.rows || {};
          cwd = String(meta?.record?.identity?.cwd || cwd || "");
          openTurn = rows?.turnBoundary?.val?.openTurnStartSeq != null;
          // 兼容新版 DSH 将 rows.title.val 存为纯字符串，以及 titleSnapshot.val.title 结构
          const cachedTitle =
            (typeof rows?.title?.val === "string" ? rows.title.val : rows?.title?.val?.title) ||
            rows?.titleSnapshot?.val?.title ||
            (typeof rows?.sessionTitle?.val === "string" ? rows.sessionTitle.val : rows?.sessionTitle?.val?.title) ||
            "";
          if (cachedTitle) title = summarizeTitle(cachedTitle);
          break;
        } catch {}
      }
    }

    const state = createDshEventParseState({ cwd, needFull, title });
    state.openTurn = openTurn;

    const sizeLimit = needFull ? 64 * 1024 * 1024 : 3 * 1024 * 1024;
    let sizeLimitExceeded = false;
    let parseError = null;
    if (canDecompress && candidate.size > sizeLimit) {
      sizeLimitExceeded = true;
    } else if (canDecompress && candidate.size > 0 && candidate.size <= sizeLimit) {
      try {
        const rawBuf = decompressZstdSync(readFileSync(candidate.zstdFile), {
          maxOutputLength: needFull ? 128 * 1024 * 1024 : 8 * 1024 * 1024,
        });
        streamBufferLines(rawBuf, (line) => {
          try {
            const obj = JSON.parse(line);
            feedDshEventObject(obj, state);
          } catch {}
        });
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
    }

    const ageMs = Date.now() - candidate.mtimeMs;
    const dshTerminalDone =
      !state.openTurn && !state.waitingApproval && Boolean(state.preview || state.sawAssistantMessage || state.lastErrorText);
    const status =
      state.waitingApproval && ageMs < DAY_MS
        ? "waiting"
        : state.openTurn && ageMs < ACTIVE_MTIME_WINDOW_MS
        ? "running"
        : !state.openTurn && state.lastErrorText
        ? "error"
        : "ready";
    if (!state.title) {
      const shortId = (candidate.sessionId.startsWith("session-") ? candidate.sessionId.slice("session-".length) : candidate.sessionId).slice(0, 8);
      state.title = state.cwd ? `${path.basename(state.cwd)} · ${shortId}` : `DSH ${shortId}`;
    }

    const usage =
      state.model || state.contextTokens > 0 || state.contextWindow > 0
        ? {
            ...(state.model ? { model: state.model } : {}),
            ...(state.contextTokens > 0 ? { contextTokens: state.contextTokens } : {}),
            ...(state.contextWindow > 0 ? { contextWindow: state.contextWindow } : {}),
          }
        : undefined;

    return buildSessionSummary({
      engine: "dsh",
      sessionId: candidate.sessionId,
      title: state.title,
      cwd: state.cwd,
      status,
      mtimeMs: candidate.mtimeMs,
      sourcePath: candidate.zstdFile,
      sourceMtimeMs: candidate.mtimeMs,
      sourceSize: candidate.size || 0,
      preview: state.preview,
      usage,
      canReply: false,
      canStop: status === "running",
      timeline: needFull
        ? foldTimelineItems(state.rawItems, { maxItems: 0, sessionStatus: status, cwd: state.cwd, collabCtx, currentSessionId: fullId })
        : undefined,
      extra: {
        ...(dshTerminalDone ? { _logTerminalDone: true } : {}),
        ...(state.lastErrorText && status === "error" ? { lastError: state.lastErrorText } : {}),
        ...(state.isSubagent ? { isSubagent: true } : {}),
        ...(state.parentSessionId ? { parentSessionId: state.parentSessionId, parentEngine: "dsh" } : {}),
        ...(sizeLimitExceeded ? { sizeLimitExceeded: true } : {}),
        ...(parseError ? { parseError } : {}),
      },
    });
  });
}

function normTurnText(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim();
}

export function mergeDshLiveRecordsIntoSession(
  session,
  liveRecord,
  { collabCtx = null, stepDetailStore = null } = {}
) {
  if (!session || !Array.isArray(session.timeline)) return session;
  const records = Array.isArray(liveRecord?.liveRecords) ? liveRecord.liveRecords : [];
  if (records.length === 0) return session;

  const effStatus = liveRecord.waiting ? "waiting" : liveRecord.running ? "running" : session.status || "ready";
  const parsed = parseDshEventRecords(records, {
    cwd: session.cwd || "",
    needFull: true,
    title: session.title || "",
  });
  if (parsed.rawItems.length === 0) return session;

  const foldedLive = foldTimelineItems(parsed.rawItems, {
    maxItems: 0,
    sessionStatus: effStatus,
    cwd: parsed.cwd || session.cwd || "",
    collabCtx,
    currentSessionId: session.id || `dsh:${session.sessionId}`,
  });
  const { timeline: slimLive, detailsByStepId } = stripTimelineStepPayloads(foldedLive);
  if (slimLive.length === 0) return session;

  if (stepDetailStore && session.id && detailsByStepId.size > 0) {
    const stepVer = String(session.version || "");
    if (stepVer) {
      stepDetailStore.saveSessionSteps?.(session.id, stepVer, detailsByStepId, { coalesceMs: 15_000 });
    }
  }

  const baseTimeline = session.timeline.map((item) => (item ? { ...item } : item));

  let matchedBaseStart = -1;
  let matchedLiveStart = -1;

  for (let li = slimLive.length - 1; li >= 0; li -= 1) {
    const lItem = slimLive[li];
    if (!lItem || lItem.kind !== "user") continue;
    const lTxt = normTurnText(lItem.text);
    for (let bi = baseTimeline.length - 1; bi >= 0; bi -= 1) {
      const bItem = baseTimeline[bi];
      if (!bItem || bItem.kind !== "user") continue;
      if (normTurnText(bItem.text) === lTxt && (!lItem.time || !bItem.time || lItem.time === bItem.time)) {
        matchedBaseStart = bi;
        matchedLiveStart = li;
        break;
      }
    }
    if (matchedBaseStart >= 0) break;
  }

  let nextTimeline;
  if (matchedBaseStart >= 0) {
    const baseTail = baseTimeline.slice(matchedBaseStart);
    const liveTail = slimLive.slice(matchedLiveStart);
    const baseStepsCount = baseTail.reduce((acc, it) => acc + (it?.kind === "process_group" ? it.stepCount || it.count || 0 : 1), 0);
    const liveStepsCount = liveTail.reduce((acc, it) => acc + (it?.kind === "process_group" ? it.stepCount || it.count || 0 : 1), 0);
    const baseReplyLen = baseTail.filter((it) => it?.kind === "assistant").reduce((acc, it) => acc + String(it.text || "").length, 0);
    const liveReplyLen = liveTail.filter((it) => it?.kind === "assistant").reduce((acc, it) => acc + String(it.text || "").length, 0);
    if (liveTail.length < baseTail.length || (liveTail.length === baseTail.length && liveStepsCount <= baseStepsCount && liveReplyLen <= baseReplyLen)) {
      return session;
    }
    const prefix = baseTimeline.slice(0, matchedBaseStart);
    let seq = prefix.length > 0 ? Number(prefix[prefix.length - 1]?.seq || 0) : Number(session.oldestSeq || 1) - 1;
    const patchedTail = liveTail.map((it, idx) => {
      const existingSeq = Number(baseTail[idx]?.seq || 0);
      seq = existingSeq > seq ? existingSeq : seq + 1;
      return { ...it, seq };
    });
    nextTimeline = [...prefix, ...patchedTail];
  } else if (baseTimeline.length > 0 && slimLive[0]?.kind !== "user" && baseTimeline[baseTimeline.length - 1]?.kind === "process_group" && slimLive[0]?.kind === "process_group") {
    const tailPg = baseTimeline[baseTimeline.length - 1];
    const livePg = slimLive[0];
    if ((livePg.stepCount || livePg.count || 0) <= (tailPg.stepCount || tailPg.count || 0) && slimLive.length === 1) {
      return session;
    }
    const prefix = baseTimeline.slice(0, -1);
    let seq = Number(tailPg.seq || prefix.length + 1) - 1;
    const patchedTail = slimLive.map((it) => {
      seq += 1;
      return { ...it, seq };
    });
    nextTimeline = [...prefix, ...patchedTail];
  } else {
    let maxSeq = Number(session.newestSeq || 0);
    for (const it of baseTimeline) {
      const sq = Number(it?.seq || 0);
      if (sq > maxSeq) maxSeq = sq;
    }
    nextTimeline = [...baseTimeline];
    for (const it of slimLive) {
      maxSeq += 1;
      nextTimeline.push({ ...it, seq: maxSeq });
    }
  }

  const deltaTurns = nextTimeline.length - baseTimeline.length;
  const nextOldestSeq = Number(session.oldestSeq || nextTimeline[0]?.seq || 0);
  const nextNewestSeq = Number(nextTimeline[nextTimeline.length - 1]?.seq || session.newestSeq || 0);
  const nextTotalTurns = Math.max(nextTimeline.length, Number(session.totalTurns || baseTimeline.length) + Math.max(0, deltaTurns));

  return {
    ...session,
    ...(parsed.preview ? { preview: parsed.preview } : {}),
    timeline: nextTimeline,
    totalTurns: nextTotalTurns,
    oldestSeq: nextOldestSeq,
    newestSeq: nextNewestSeq,
  };
}

export function loadDshSessionDetail(homeDir, sessionId, existingMeta = null, { collabCtx = null } = {}) {
  let zstdFile = existingMeta?._dshMeta?.zstdFile || existingMeta?.sourcePath || "";
  let size = existingMeta?._dshMeta?.size || existingMeta?.sourceSize || 0;
  let mtimeMs = existingMeta?.mtimeMs || 0;
  let resolvedSid = sessionId;
  if (!zstdFile || !existsSync(zstdFile)) {
    const found = buildFastDshIndexEntries(homeDir, { limit: MAX_SESSIONS_PER_ENGINE }).find(
      (x) => x.sessionId === sessionId || x.sessionId === `session-${sessionId}` || `session-${x.sessionId}` === sessionId
    );
    if (!found?._dshMeta?.zstdFile) return existingMeta || null;
    resolvedSid = found.sessionId;
    zstdFile = found._dshMeta.zstdFile;
    size = found._dshMeta.size;
    mtimeMs = found.mtimeMs;
  } else {
    try {
      const st = statSync(zstdFile);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {}
  }
  return parseSingleDshZstd(homeDir, { sessionId: resolvedSid, dirName: resolvedSid, zstdFile, size, mtimeMs }, { needFull: true, collabCtx });
}

export function scanDshSessions(homeDir, detailTargetId = "", { collabCtx = null } = {}) {
  const entries = buildFastDshIndexEntries(homeDir, { limit: MAX_SESSIONS_PER_ENGINE });
  if (!entries.length) return [];
  const archivedIds = readDshArchivedSessionIds(homeDir);

  const out = [];
  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    if (archivedIds.has(entry.sessionId)) continue;
    const needFull = detailTargetId === entry.id;
    const missingCache = !entry._dshMeta?.hasCache;
    const needSubagentParent = Boolean(entry.isSubagent && !entry.parentSessionId);
    if (needFull || needSubagentParent || (missingCache && idx < 16)) {
      const parsed = parseSingleDshZstd(
        homeDir,
        {
          sessionId: entry.sessionId,
          dirName: entry._dshMeta?.dirName || entry.sessionId,
          zstdFile: entry._dshMeta.zstdFile,
          size: entry._dshMeta.size,
          mtimeMs: entry.mtimeMs,
        },
        { needFull, collabCtx }
      );
      if (parsed) {
        out.push({ ...parsed, _dshMeta: entry._dshMeta });
        continue;
      }
    }
    out.push(entry);
  }
  return out;
}

export function scanDshSessionIds(homeDir, maxItems) {
  const sessRoot = path.join(homeDir, ".dsh", "sessions");
  if (!existsSync(sessRoot)) return [];
  const archivedIds = readDshArchivedSessionIds(homeDir);
  const items = [];
  try {
    for (const wsSlug of readdirSync(sessRoot)) {
      const wsDir = path.join(sessRoot, wsSlug);
      let wst;
      try { wst = statSync(wsDir); } catch { continue; }
      if (!wst.isDirectory()) continue;
      for (const sDirName of readdirSync(wsDir)) {
        if (!sDirName.startsWith("session-") && !isUuid(sDirName)) continue;
        if (archivedIds.has(sDirName)) continue;
        const zstdFile = path.join(wsDir, sDirName, "session.v4.jsonl.zstd");
        try {
          const zst = statSync(zstdFile);
          items.push({ sessionId: sDirName, mtimeMs: zst.mtimeMs });
        } catch {}
      }
    }
  } catch {
    return [];
  }
  return items
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, maxItems)
    .map((item) => ({ engine: "dsh", sessionId: item.sessionId, updatedAt: new Date(item.mtimeMs).toISOString() }));
}
