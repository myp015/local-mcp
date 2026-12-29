import { sanitizeSensitiveText } from "../../agents/store.js";
import { stripTimelineStepPayloads } from "../step-details.js";
import { foldTimelineItems, normalizeToolStep } from "./io-cache.js";

function normPrompt(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim();
}

export function parseLiveTaskOutputToRawItems(
  rawOutText,
  { prompt = "", createdAt = "", updatedAt = "", cwd = "" } = {}
) {
  const items = [];
  const cleanPrompt = String(prompt || "").trim();
  if (cleanPrompt) {
    items.push({ kind: "user", text: cleanPrompt, time: createdAt || "" });
  }
  const cleanOut = String(rawOutText || "");
  if (!cleanOut.trim()) return items;

  const lines = cleanOut.split(/\r?\n/);
  let textBuf = [];
  const flushText = () => {
    const joined = textBuf.join("\n").trim();
    textBuf = [];
    if (joined) {
      items.push({ kind: "assistant", text: joined, time: updatedAt || "" });
    }
  };

  for (const line of lines) {
    const thinkMatch = line.match(/^\[thinking\]\s*(.+)$/i);
    if (thinkMatch) {
      flushText();
      items.push({ kind: "thinking", text: thinkMatch[1].trim(), time: updatedAt || "" });
      continue;
    }
    const cmdMatch = line.match(/^\[cmd\]\s*(.+)$/i);
    if (cmdMatch) {
      flushText();
      items.push({
        kind: "tool",
        ...normalizeToolStep(
          { name: "run_command", arguments: { CommandLine: cmdMatch[1].trim() }, time: updatedAt || "" },
          cwd
        ),
        status: "running",
      });
      continue;
    }
    const fileMatch = line.match(/^\[file\]\s*(.+)$/i);
    if (fileMatch) {
      flushText();
      items.push({
        kind: "tool",
        ...normalizeToolStep(
          { name: "edit_file", arguments: { Path: fileMatch[1].trim() }, time: updatedAt || "" },
          cwd
        ),
        status: "running",
      });
      continue;
    }
    const toolMatch = line.match(/^\[tool(?::([^\]]+))?\]\s*(.*)$/i);
    if (toolMatch) {
      flushText();
      const tName = String(toolMatch[1] || toolMatch[2] || "tool").trim() || "tool";
      items.push({
        kind: "tool",
        ...normalizeToolStep({ name: tName, time: updatedAt || "" }, cwd),
        status: "running",
      });
      continue;
    }
    textBuf.push(line);
  }
  flushText();
  return items;
}

export function mergeLiveTaskOverlayIntoSession(
  session,
  { task, out, status = "running", cwd = "", collabCtx = null, stepDetailStore = null } = {}
) {
  if (!session || !Array.isArray(session.timeline) || !task) {
    return { session, applied: false, liveSize: 0, liveMtimeMs: 0 };
  }
  if (status !== "running" && status !== "waiting") {
    return { session, applied: false, liveSize: 0, liveMtimeMs: 0 };
  }

  const prompt = String(task.prompt || "").trim();
  const rawOut = String(out?.text || out?.chunk || task.result?.summary || "");
  const headTruncated = Boolean(rawOut && out?.truncated && Number(out?.cursor || 0) > 0);
  const outText = headTruncated ? `... (earlier output omitted; showing latest)\n\n${rawOut}` : rawOut;
  const rawItems = parseLiveTaskOutputToRawItems(sanitizeSensitiveText(outText), {
    prompt,
    createdAt: task.createdAt || "",
    updatedAt: task.lastUpdatedAt || "",
    cwd: cwd || session.cwd || "",
  });
  if (rawItems.length === 0) {
    return { session, applied: false, liveSize: 0, liveMtimeMs: 0 };
  }

  const foldedLive = foldTimelineItems(rawItems, {
    maxItems: 0,
    sessionStatus: status,
    cwd: cwd || session.cwd || "",
    collabCtx,
    currentSessionId: session.id || "",
  });
  const { timeline: slimLive, detailsByStepId } = stripTimelineStepPayloads(foldedLive);
  if (slimLive.length === 0) {
    return { session, applied: false, liveSize: 0, liveMtimeMs: 0 };
  }

  const baseTimeline = session.timeline.map((it) => (it ? { ...it } : it));
  let lastUserIdx = -1;
  for (let i = baseTimeline.length - 1; i >= 0; i -= 1) {
    if (baseTimeline[i]?.kind === "user") {
      lastUserIdx = i;
      break;
    }
  }

  const normTaskPrompt = normPrompt(prompt);
  const diskMatchesPrompt = Boolean(
    lastUserIdx >= 0 && normTaskPrompt && normPrompt(baseTimeline[lastUserIdx]?.text) === normTaskPrompt
  );

  let nextTimeline;
  if (diskMatchesPrompt) {
    const diskAfterUser = baseTimeline.slice(lastUserIdx + 1);
    const liveAfterUser = slimLive.filter((it) => it && it.kind !== "user");
    if (liveAfterUser.length === 0) {
      return { session, applied: false, liveSize: 0, liveMtimeMs: 0, detailsByStepId: null };
    }
    const diskReplyLen = diskAfterUser
      .filter((it) => it?.kind === "assistant")
      .reduce((acc, it) => acc + String(it.text || "").length, 0);
    const liveReplyLen = liveAfterUser
      .filter((it) => it?.kind === "assistant")
      .reduce((acc, it) => acc + String(it.text || "").length, 0);
    const diskStepsCount = diskAfterUser.reduce(
      (acc, it) => acc + (it?.kind === "process_group" ? it.stepCount || it.count || 0 : 1),
      0
    );
    const liveStepsCount = liveAfterUser.reduce(
      (acc, it) => acc + (it?.kind === "process_group" ? it.stepCount || it.count || 0 : 1),
      0
    );
    const diskHasRicherProcessGroup =
      diskAfterUser.some((it) => it?.kind === "process_group") && diskStepsCount > liveStepsCount;
    if (diskHasRicherProcessGroup) {
      // Preserve structured disk process_group steps instead of overwriting them with sparser stdout.
      if (liveReplyLen <= diskReplyLen) {
        return { session, applied: false, liveSize: 0, liveMtimeMs: 0, detailsByStepId: null };
      }
      const trailingAssistant = [...liveAfterUser].reverse().find((it) => it?.kind === "assistant");
      if (!trailingAssistant) {
        return { session, applied: false, liveSize: 0, liveMtimeMs: 0, detailsByStepId: null };
      }
      const lastDiskIdx = diskAfterUser.length - 1;
      const prefixAll = baseTimeline.slice(0, lastUserIdx + 1);
      if (lastDiskIdx >= 0 && diskAfterUser[lastDiskIdx]?.kind === "assistant") {
        const updatedDiskTail = diskAfterUser.slice(0, lastDiskIdx);
        const existingSeq = Number(diskAfterUser[lastDiskIdx]?.seq || 0);
        const prevSeq =
          updatedDiskTail.length > 0
            ? Number(updatedDiskTail[updatedDiskTail.length - 1]?.seq || 0)
            : Number(baseTimeline[lastUserIdx]?.seq || prefixAll.length);
        const nextSeq = existingSeq > prevSeq ? existingSeq : prevSeq + 1;
        nextTimeline = [...prefixAll, ...updatedDiskTail, { ...trailingAssistant, seq: nextSeq }];
      } else {
        const prevSeq =
          diskAfterUser.length > 0
            ? Number(diskAfterUser[diskAfterUser.length - 1]?.seq || 0)
            : Number(baseTimeline[lastUserIdx]?.seq || prefixAll.length);
        nextTimeline = [...prefixAll, ...diskAfterUser, { ...trailingAssistant, seq: prevSeq + 1 }];
      }
    } else {
      if (diskAfterUser.length > 0 && liveReplyLen <= diskReplyLen && liveStepsCount <= diskStepsCount) {
        return { session, applied: false, liveSize: 0, liveMtimeMs: 0, detailsByStepId: null };
      }
      const prefix = baseTimeline.slice(0, lastUserIdx + 1);
      let seq = Number(baseTimeline[lastUserIdx]?.seq || prefix.length);
      const patchedTail = liveAfterUser.map((it, idx) => {
        const existingSeq = Number(diskAfterUser[idx]?.seq || 0);
        seq = existingSeq > seq ? existingSeq : seq + 1;
        return { ...it, seq };
      });
      nextTimeline = [...prefix, ...patchedTail];
    }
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

  if (stepDetailStore && session.id && detailsByStepId.size > 0 && session.version) {
    stepDetailStore.saveSessionSteps?.(session.id, session.version, detailsByStepId, { coalesceMs: 15_000 });
  }

  const liveSize = Number(out?.totalChars || 0) || outText.length || rawItems.length;
  const liveMtimeMs = Math.max(Date.parse(task.lastUpdatedAt || "") || 0, Number(out?.mtimeMs || 0));
  const deltaTurns = nextTimeline.length - baseTimeline.length;
  const nextOldestSeq = Number(session.oldestSeq || nextTimeline[0]?.seq || 0);
  const nextNewestSeq = Number(nextTimeline[nextTimeline.length - 1]?.seq || session.newestSeq || 0);
  const nextTotalTurns = Math.max(
    nextTimeline.length,
    Number(session.totalTurns || baseTimeline.length) + Math.max(0, deltaTurns)
  );

  return {
    session: {
      ...session,
      timeline: nextTimeline,
      totalTurns: nextTotalTurns,
      oldestSeq: nextOldestSeq,
      newestSeq: nextNewestSeq,
    },
    applied: true,
    liveSize,
    liveMtimeMs,
    detailsByStepId,
  };
}
