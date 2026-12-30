import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  getCuaClient,
  isCuaDriverAvailable,
  pickTopmostUserWindow,
  shouldAutoRestoreCuaFocus,
} from "../../tools/desktop-cua.js";
import { listAllDesktopWindows, matchDesktopWindow } from "../cua-push.js";
import { isResultVerificationOnlyTask, sanitizeSensitiveText } from "../store.js";
import { isUuid } from "./bin-resolve.js";
import { execCliCommand } from "./cli-runner.js";
import { createJsonlRpcProcess } from "./jsonl-rpc.js";

export const DESKTOP_WAKE = "codex_desktop_wake";
const CLAIM_TIMEOUT_MS = 90_000;
const VSCODE_WAKE_DELAY_MS = 15_000;
const VSCODE_WAKE_WINDOW_MS = 5_000;
const STOP_HINT = "The original Codex client owns this turn. Stop it there; LocalMCP cannot confirm remote interruption. Tracking continues.";
const PAUSED_QUEUE_HINT = "The original Codex client pauses queued follow-ups after an interrupted turn. Send a new message in that client first; opening the thread link alone does not resume the queue.";

async function desktopRunning(platform) {
  if (platform === "darwin") {
    const { stdout } = await execCliCommand("/bin/ps", ["-ax", "-o", "comm="]);
    return /\/(?:Codex|ChatGPT)\.app\/Contents\/MacOS\/(?:Codex|ChatGPT)$/m.test(stdout);
  }
  if (platform !== "win32") return false;
  const command = [
    "$session = (Get-Process -Id $PID).SessionId",
    "Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue |",
    "Where-Object { $_.SessionId -eq $session -and $_.Path -match '\\\\(?:OpenAI\\.Codex_[^\\\\]+\\\\app|Codex)\\\\(?:ChatGPT|Codex)\\.exe$' } |",
    "Select-Object -First 1 -ExpandProperty Id",
  ].join("\n");
  const { stdout } = await execCliCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { timeoutMs: 5000 });
  return /^\d+$/.test(stdout.trim());
}

async function vscodeCodexRunning(platform) {
  if (platform !== "win32") return false;
  const command = [
    "$session = (Get-Process -Id $PID).SessionId",
    "$extensionInstalled = @(Get-ChildItem (Join-Path $env:USERPROFILE '.vscode\\extensions') -Directory -Filter 'openai.chatgpt-*' -ErrorAction SilentlyContinue).Count -gt 0",
    "if (-not $extensionInstalled) { exit 0 }",
    "Get-Process -Name Code -ErrorAction SilentlyContinue |",
    "Where-Object { $_.SessionId -eq $session } |",
    "Select-Object -First 1 -ExpandProperty Id",
  ].join("\n");
  const { stdout } = await execCliCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { timeoutMs: 5000 });
  return /^\d+$/.test(stdout.trim());
}

export async function wakeDesktopThread(threadId, platform, config) {
  if (!isUuid(threadId)) throw new Error("Invalid Codex thread id");
  const target = "codex://threads/wake/" + threadId;
  if (platform === "darwin") return execCliCommand("/usr/bin/open", ["-g", target]);
  if (platform !== "win32") throw new Error("Unsupported desktop platform");
  const { openWin32TargetBackground } = await import("../../tools/window-capture.js");
  const { runPowerShell } = await import("../../tools/system.js");
  return openWin32TargetBackground({ target, isUrl: true, config, runPowerShellFn: runPowerShell });
}

export async function openDesktopThread(threadId, platform, config) {
  if (!isUuid(threadId)) throw new Error("Invalid Codex thread id");
  const target = "codex://threads/" + threadId;
  if (platform === "darwin") return execCliCommand("/usr/bin/open", ["-g", target]);
  if (platform !== "win32") throw new Error("Unsupported desktop platform");
  const { openWin32TargetBackground } = await import("../../tools/window-capture.js");
  const { runPowerShell } = await import("../../tools/system.js");
  return openWin32TargetBackground({ target, isUrl: true, config, runPowerShellFn: runPowerShell });
}

async function openWindowsUrl(target, config) {
  const { openWin32TargetBackground } = await import("../../tools/window-capture.js");
  const { runPowerShell } = await import("../../tools/system.js");
  await openWin32TargetBackground({
    target,
    isUrl: true,
    config,
    runPowerShellFn: runPowerShell,
  });
}

export async function wakeVSCodeCodexThread(threadId, platform, config, {
  online = vscodeCodexRunning, open = openWindowsUrl,
} = {}) {
  if (!isUuid(threadId) || platform !== "win32" || !await online(platform)) return false;
  await open(`vscode://openai.chatgpt/local/${threadId}`, config);
  return true;
}

function history(home, read) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const db = new DatabaseSync(path.join(home, "thread_history_1.sqlite"), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

export function readDesktopLatestTurn(home, threadId) {
  return history(home, (db) => db.prepare(
    "SELECT turn_id AS id, status FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1"
  ).get(threadId) || null);
}

// Another server's thread/turns/list can report "interrupted" for a live turn.
// Read the desktop's persisted turn and match our message, never the latest turn.
export function readDesktopTurn(home, threadId, clientId) {
  return history(home, (db) => {
    const row = db.prepare(
      "SELECT t.turn_id, t.status, t.error_json FROM thread_turns t JOIN thread_items i " +
      "ON t.thread_id=i.thread_id AND t.turn_id=i.turn_id WHERE i.thread_id=? AND i.item_type='userMessage' " +
      "AND json_extract(i.item_json, '$.clientId')=? LIMIT 1"
    ).get(threadId, clientId);
    if (!row) return null;
    const result = { id: row.turn_id, status: row.status };
    if (row.status === "failed" && row.error_json) result.error = JSON.parse(row.error_json)?.message;
    if (row.status === "completed") {
      const messages = db.prepare(
        "SELECT item_json FROM thread_items WHERE thread_id=? AND turn_id=? AND item_type='agentMessage' ORDER BY rollout_ordinal DESC"
      ).all(threadId, row.turn_id).map((item) => JSON.parse(item.item_json));
      result.text = (messages.find((item) => item.phase === "final_answer") || messages[0])?.text;
    }
    return result;
  });
}

async function withServer(options, fn) {
  const rpc = createJsonlRpcProcess({ ...options, args: ["app-server"], defaultTimeoutMs: 12_000 });
  try {
    await rpc.request("initialize", {
      clientInfo: { name: "local_mcp_desktop", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    rpc.notify("initialized", {});
    return await fn(rpc);
  } finally {
    await rpc.close();
  }
}

async function supportsQueue(rpc) {
  // Intentionally omit all required parameters. This cannot enqueue a message.
  try {
    await rpc.request("thread/queue/add", {});
  } catch (err) {
    return [-32600, -32602].includes(err.code) && /missing field .threadId./i.test(err.message);
  }
  return false;
}

function failure(message) {
  const statusMessage = sanitizeSensitiveText(message);
  return { status: "failed", statusMessage, error: { code: -32000, message: statusMessage } };
}

const CODEX_STEER_BUTTON_RE = /^(?:steer|引导|引導|今すぐ反映|현재 작업 조정|steuern|redirigir|r[eé]orienter|orienter|redirecionar|orientar)$/i;
const CODEX_DELETE_QUEUED_POS_RES = [
  /delete\s+queued\s+message\s+(\d+)/i,
  /删除队列中第\s*(\d+)\s*条消息/,
  /刪除佇列中的第\s*(\d+)\s*則訊息/,
  /送信待ちの\s*(\d+)\s*番目のメッセージを削除/,
  /대기열의\s*(\d+)\s*번째\s*메시지\s*삭제/,
  /nachricht\s+(\d+)\s+in\s+der\s+warteschlange\s+l[öo]schen/i,
  /eliminar\s+el\s+mensaje\s+(\d+)\s+de\s+la\s+cola/i,
  /supprimer\s+le\s+message\s+(?:n[°o]\s*)?(\d+)\s+en\s+file/i,
  /excluir\s+mensagem\s+(\d+)\s+da\s+fila/i,
  /eliminar\s+a\s+mensagem\s+(\d+)\s+da\s+fila/i,
];
const CODEX_UIA_STEER_BASE_QUERY = [
  "steer",
  "引导",
  "引導",
  "今すぐ反映",
  "현재 작업 조정",
  "steuern",
  "redirigir",
  "réorienter",
  "orienter",
  "redirecionar",
  "orientar",
  "delete queued message",
  "删除队列中第",
  "刪除佇列中的第",
  "送信待ちの",
  "대기열의",
  "warteschlange",
  "de la cola",
  "en file",
  "da fila",
].join("|");

function escapeRegExp(text) {
  return String(text || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getElementLabel(el) {
  return String(el?.name || el?.title || el?.label || "").trim();
}

function getElementText(el) {
  return String(el?.name || el?.title || el?.label || el?.value || "").trim();
}

function getElementCenter(el) {
  const f = el?.frame || el?.bounds || null;
  if (!f) return null;
  const x = Number(f.x);
  const y = Number(f.y);
  const w = Number(f.w ?? f.width ?? 0);
  const h = Number(f.h ?? f.height ?? 0);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const nw = Number.isFinite(w) ? w : 0;
  const nh = Number.isFinite(h) ? h : 0;
  return { x, y, w: nw, h: nh, cx: x + nw / 2, cy: y + nh / 2 };
}

function extractDeleteQueuePosition(label) {
  const text = String(label || "").trim();
  if (!text) return 0;
  for (const re of CODEX_DELETE_QUEUED_POS_RES) {
    const m = re.exec(text);
    if (m && m[1]) {
      const pos = Number.parseInt(m[1], 10);
      if (Number.isInteger(pos) && pos > 0) return pos;
    }
  }
  return 0;
}

function matchesPromptNeedle(text, needle) {
  if (!text || !needle) return false;
  if (/^[\x20-\x7e]+$/.test(needle)) {
    return text.toLowerCase().includes(needle.toLowerCase());
  }
  return text.includes(needle);
}

export function readDesktopFollowUpMode(home) {
  if (!home) return "";
  try {
    const configPath = path.join(home, "config.toml");
    if (existsSync(configPath)) {
      const raw = readFileSync(configPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const m = /^\s*followUpQueueMode\s*=\s*["'](steer|queue)["']/i.exec(trimmed);
        if (m && m[1]) {
          return m[1].toLowerCase();
        }
      }
    }
  } catch {
    // Ignore config read errors and try global state fallback.
  }
  try {
    const statePath = path.join(home, ".codex-global-state.json");
    if (existsSync(statePath)) {
      const parsed = JSON.parse(readFileSync(statePath, "utf8"));
      const mode = String(parsed?.["electron-initial-follow-up-queue-mode"] || "").trim().toLowerCase();
      if (mode === "steer" || mode === "queue") return mode;
    }
  } catch {
    // Ignore global state read errors.
  }
  return "";
}

export function readDesktopQueuePosition(home, threadId, queueId = "", clientId = "") {
  if (!home || !threadId) return { present: false, position: 0, total: 0 };
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const dbPath = path.join(home, "queue_1.sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(
      "SELECT id, payload_json FROM queued_items WHERE thread_id=? ORDER BY queue_order ASC, created_at_ms ASC"
    ).all(threadId);
    let idx = -1;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (queueId && row.id === queueId) {
        idx = i;
        break;
      }
      if (clientId && row.payload_json) {
        try {
          const payload = JSON.parse(row.payload_json);
          if (payload?.UserInput?.client_id === clientId) {
            idx = i;
            break;
          }
        } catch {
          // Skip malformed payload row.
        }
      }
    }
    return {
      present: idx >= 0,
      position: idx >= 0 ? idx + 1 : 0,
      total: rows.length,
    };
  } finally {
    db.close();
  }
}

export function extractPromptNeedles(prompt) {
  const raw = String(prompt || "").trim();
  if (!raw) return [];
  const needles = [];
  const add = (value) => {
    const clean = String(value || "").trim().slice(0, 24).trim();
    if (clean.length < 4) return;
    if (!needles.includes(clean)) needles.push(clean);
  };
  const taskToken = /\btsk_[a-z0-9]{6,}\b/i.exec(raw);
  if (taskToken) add(taskToken[0]);
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 0) {
    add(lines[0]);
    if (lines[0].startsWith("[Task ")) {
      const bodyLine = lines.find((line) => !line.startsWith("[Task ") && !line.startsWith("[/Task]"));
      if (bodyLine) add(bodyLine);
    }
  }
  return needles.slice(0, 3);
}

function findPairedQueuedSteerButtons(elements = []) {
  const list = Array.isArray(elements) ? elements : [];
  const steerButtons = [];
  const deleteButtons = [];

  for (const el of list) {
    const role = String(el?.role || el?.control_type || "").toLowerCase();
    if (!/button|axbutton/.test(role)) continue;
    const label = getElementLabel(el);
    if (!label) continue;
    const pos = getElementCenter(el);
    if (!pos) continue;
    if (el?.disabled !== true && el?.enabled !== false && el?.element_token && CODEX_STEER_BUTTON_RE.test(label)) {
      steerButtons.push({ el, pos, label });
      continue;
    }
    const delPos = extractDeleteQueuePosition(label);
    if (delPos > 0) {
      deleteButtons.push({ el, pos, position: delPos });
    }
  }

  const paired = [];
  for (const sb of steerButtons) {
    let best = null;
    let bestDy = Infinity;
    let bestDx = Infinity;
    for (const db of deleteButtons) {
      const dy = Math.abs(sb.pos.cy - db.pos.cy);
      if (dy > 28) continue;
      if (sb.pos.cx > db.pos.cx + 12) continue;
      const dx = Math.max(0, db.pos.cx - sb.pos.cx);
      if (dy < bestDy || (dy === bestDy && dx < bestDx)) {
        best = db;
        bestDy = dy;
        bestDx = dx;
      }
    }
    if (best) {
      paired.push({ steerBtn: sb.el, steerPos: sb.pos, deleteBtn: best.el, position: best.position });
    }
  }
  return paired;
}

function snapshotQueuedRows(elements = []) {
  const list = Array.isArray(elements) ? elements : [];
  const paired = findPairedQueuedSteerButtons(list);
  if (paired.length === 0) {
    return { hasPaired: false, signature: "" };
  }
  const docEl = list.find((el) => /document/.test(String(el?.role || el?.control_type || "").toLowerCase()));
  const docName = docEl ? getElementLabel(docEl) : "";
  const rows = paired.map((item) => {
    const rowTexts = list
      .filter((el) => {
        if (el === item.steerBtn || el === item.deleteBtn) return false;
        const role = String(el?.role || el?.control_type || "").toLowerCase();
        if (/button|axbutton/.test(role)) return false;
        const p = getElementCenter(el);
        return p && Math.abs(p.cy - item.steerPos.cy) <= 40;
      })
      .map((el) => getElementText(el))
      .filter(Boolean)
      .sort();
    return `${item.position}:${rowTexts.join("|")}`;
  });
  return {
    hasPaired: true,
    signature: `${docName}::${rows.sort().join(";;")}`,
  };
}

export function findQueuedSteerButton(
  elements = [],
  { promptNeedles = [], queuePosition = 0, queueCount = 0, windowBounds = null, requirePromptMatch = true } = {}
) {
  void windowBounds;
  const list = Array.isArray(elements) ? elements : [];
  const paired = findPairedQueuedSteerButtons(list);

  if (paired.length === 0) return null;

  const needles = Array.isArray(promptNeedles) ? promptNeedles.filter(Boolean) : [];
  const promptMatchedEls = needles.length > 0
    ? list.filter((el) => {
        const text = getElementText(el);
        return text && needles.some((needle) => matchesPromptNeedle(text, needle));
      })
    : [];

  const annotated = paired.map((item) => {
    const rowHasPrompt = promptMatchedEls.some((el) => {
      const p = getElementCenter(el);
      return p && Math.abs(p.cy - item.steerPos.cy) <= 40;
    });
    return { ...item, rowHasPrompt };
  });

  if (queuePosition > 0) {
    const exact = annotated.find((item) => item.rowHasPrompt && item.position === queuePosition);
    if (exact) return { button: exact.steerBtn, position: exact.position, matchedBy: "prompt_and_position" };
  }
  const byPrompt = annotated.find((item) => item.rowHasPrompt);
  if (byPrompt) return { button: byPrompt.steerBtn, position: byPrompt.position, matchedBy: "prompt_row" };

  if (requirePromptMatch) return null;

  if (queuePosition > 0) {
    const byPos = annotated.find((item) => item.position === queuePosition);
    if (byPos) return { button: byPos.steerBtn, position: byPos.position, matchedBy: "position" };
  }
  if (queueCount === 1 && annotated.length === 1) {
    return { button: annotated[0].steerBtn, position: annotated[0].position, matchedBy: "single_queued_item" };
  }
  return null;
}

function extractElementsFromCuaResult(raw) {
  if (Array.isArray(raw?.structuredContent?.elements)) {
    return raw.structuredContent.elements;
  }
  const textPart = Array.isArray(raw?.content)
    ? raw.content.find((item) => item?.type === "text" && typeof item.text === "string")
    : null;
  if (textPart?.text) {
    try {
      const parsed = JSON.parse(textPart.text);
      if (Array.isArray(parsed?.elements)) return parsed.elements;
    } catch {
      // Non-JSON text payload.
    }
  }
  return [];
}

export async function steerQueuedCodexDesktopMessage({
  threadId,
  clientId,
  queueId = "",
  prompt = "",
  home,
  platform = process.platform,
  config,
  cuaClient,
  openThread = openDesktopThread,
  readTurn = readDesktopTurn,
  readQueuePos = readDesktopQueuePosition,
  waitFn,
  autoRestoreFocus,
} = {}) {
  const sleep = typeof waitFn === "function" ? waitFn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  if (!cuaClient && !isCuaDriverAvailable()) {
    return { steered: false, reason: "cua_unavailable" };
  }
  const client = cuaClient || getCuaClient();
  const windows = await listAllDesktopWindows({ cuaClient: client, force: true });
  let win = matchDesktopWindow("codex", windows, {});
  if (!win) {
    return { steered: false, reason: "window_not_found" };
  }
  const topWin = pickTopmostUserWindow(windows);
  const priorTopWin =
    topWin && Number(topWin.window_id) !== Number(win.window_id) ? topWin : null;
  const shouldRestore = autoRestoreFocus ?? shouldAutoRestoreCuaFocus();
  const promptNeedles = extractPromptNeedles(prompt);
  const queryParts = [CODEX_UIA_STEER_BASE_QUERY, ...promptNeedles.map((n) => escapeRegExp(n))];
  const query = queryParts.join("|");

  const isClaimedOrConsumed = () => {
    try {
      if (readTurn(home, threadId, clientId)) {
        return { done: true, claimed: true, position: 0, total: 0 };
      }
    } catch {
      // Ignore transient history read errors.
    }
    try {
      const q = readQueuePos(home, threadId, queueId, clientId);
      if (q && q.present === false) {
        return { done: true, claimed: false, position: 0, total: 0 };
      }
      return { done: false, claimed: false, position: Number(q?.position || 0), total: Number(q?.total || 0) };
    } catch {
      return { done: false, claimed: false, position: 0, total: 0 };
    }
  };

  const queryWindowElements = async (targetWin) => {
    const raw = await client.callTool(
      "get_window_state",
      {
        pid: targetWin.pid,
        window_id: targetWin.window_id,
        tree_format: "elements",
        include_screenshot: false,
        max_elements: 400,
        timeout_ms: 3500,
        query,
      },
      8000
    );
    if (raw?.isError) return [];
    return extractElementsFromCuaResult(raw);
  };

  let matched = null;
  let didNavigate = false;
  let usedForeground = false;
  let preNavSnapshot = { hasPaired: false, signature: "" };

  try {
    // Phase 1: Zero-disruption background scan requiring prompt row match.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await sleep(300);
      const status = isClaimedOrConsumed();
      if (status.done) {
        return { steered: true, steerStrategy: "codex_desktop_ui_steer", alreadyClaimed: status.claimed };
      }
      if (!win.minimized) {
        const elements = await queryWindowElements(win).catch(() => []);
        matched = findQueuedSteerButton(elements, {
          promptNeedles,
          queuePosition: status.position,
          queueCount: status.total,
          windowBounds: win.bounds,
          requirePromptMatch: true,
        });
        if (matched) break;
        const snap = snapshotQueuedRows(elements);
        if (snap.hasPaired) preNavSnapshot = snap;
      }
    }

    // Phase 2: Navigate directly to the target thread if not visible in Phase 1.
    if (!matched) {
      const statusBeforeNav = isClaimedOrConsumed();
      if (statusBeforeNav.done) {
        return { steered: true, steerStrategy: "codex_desktop_ui_steer", alreadyClaimed: statusBeforeNav.claimed };
      }
      try {
        await openThread(threadId, platform, config);
        didNavigate = true;
      } catch {
        return { steered: false, reason: "open_thread_failed" };
      }
      for (let attempt = 0; attempt < 8; attempt += 1) {
        await sleep(300);
        const status = isClaimedOrConsumed();
        if (status.done) {
          return { steered: true, steerStrategy: "codex_desktop_ui_steer", alreadyClaimed: status.claimed };
        }
        if (win.minimized) {
          const refreshedWindows = await listAllDesktopWindows({ cuaClient: client, force: true }).catch(() => []);
          const refreshedWin = matchDesktopWindow("codex", refreshedWindows, {});
          if (refreshedWin) win = refreshedWin;
        }
        const elements = await queryWindowElements(win).catch(() => []);
        const canRelaxFallback = promptNeedles.length === 0 || attempt >= 5;
        let allowFallback = canRelaxFallback;
        if (allowFallback && preNavSnapshot.hasPaired) {
          const currentSnapshot = snapshotQueuedRows(elements);
          if (currentSnapshot.hasPaired && currentSnapshot.signature === preNavSnapshot.signature) {
            allowFallback = false;
          }
        }
        matched = findQueuedSteerButton(elements, {
          promptNeedles,
          queuePosition: status.position,
          queueCount: status.total,
          windowBounds: win.bounds,
          requirePromptMatch: !allowFallback,
        });
        if (matched) break;
      }
    }

    // Phase 3: Click matched queued-item Steer button and deterministically verify.
    if (!matched) {
      return { steered: false, reason: "steer_button_not_found" };
    }

    await client.callTool(
      "click",
      {
        element_token: matched.button.element_token,
        delivery_mode: "background",
      },
      8000
    ).catch(() => ({ isError: true }));

    for (let i = 0; i < 3; i += 1) {
      await sleep(150);
      if (isClaimedOrConsumed().done) {
        return { steered: true, steerStrategy: "codex_desktop_ui_steer" };
      }
    }

    usedForeground = true;
    await client.callTool(
      "click",
      {
        element_token: matched.button.element_token,
        delivery_mode: "foreground",
      },
      8000
    ).catch(() => ({ isError: true }));

    for (let i = 0; i < 5; i += 1) {
      await sleep(200);
      if (isClaimedOrConsumed().done) {
        return { steered: true, steerStrategy: "codex_desktop_ui_steer" };
      }
    }
    return { steered: false, reason: "steer_not_confirmed" };
  } finally {
    if (
      (didNavigate || usedForeground) &&
      priorTopWin &&
      Number(priorTopWin.window_id) !== Number(win.window_id) &&
      shouldRestore
    ) {
      await client.callTool(
        "bring_to_front",
        {
          pid: Number(priorTopWin.pid),
          window_id: Number(priorTopWin.window_id),
        },
        4000
      ).catch(() => {});
    }
  }
}

export function createDesktopDispatch({
  config, env, homeDir, findBin, platform = process.platform, online = desktopRunning,
  wake = wakeDesktopThread, wakeVSCode = wakeVSCodeCodexThread, vscodeOnline = vscodeCodexRunning,
  server = withServer, read = readDesktopTurn,
  readLatest = readDesktopLatestTurn, now = Date.now,
  cuaClient,
  readFollowUpMode = readDesktopFollowUpMode,
  readQueuePosition = readDesktopQueuePosition,
  steerQueued,
  openThread = openDesktopThread,
  settleDelayMs = 180,
}) {
  const home = path.resolve(homeDir, ".codex");
  const options = () => ({ bin: findBin(), cwd: homeDir, env });
  const active = new Map();
  let lastLiveStatusReadAt = -Infinity;
  const vscodeWakeAttempted = new Set();
  const canUseDefaultUiSteer = Boolean(
    typeof steerQueued === "function" ||
      cuaClient ||
      (wake === wakeDesktopThread && server === withServer && online === desktopRunning)
  );
  function prefersSteer() {
    try {
      return readFollowUpMode(home) === "steer";
    } catch {
      return false;
    }
  }
  function queuePaused(threadId) {
    try {
      return readLatest(home, threadId)?.status === "interrupted";
    } catch {
      // Older clients may not expose the paginated history projection.
      return false;
    }
  }
  function track(task, taskId) {
    const until = task?.ttlMs && task.createdAt ? Date.parse(task.createdAt) + task.ttlMs : Infinity;
    active.set(task.sessionId, { taskId, until, messageId: task.desktopMessageId });
  }

  function untrack(task) {
    // An old task receipt must not clear a newer task in the same conversation.
    if (active.get(task.sessionId)?.taskId === task.taskId) active.delete(task.sessionId);
    vscodeWakeAttempted.delete(task.taskId || task.desktopMessageId);
  }

  function terminalReceipt(task, turn) {
    if (!turn || !["completed", "failed", "interrupted", "cancelled"].includes(turn.status)) return null;
    untrack(task);
    const receipt = { desktopTurnId: turn.id, desktopTurnStatus: turn.status, inputRequests: null, remoteStopSupported: false };
    if (turn.status === "interrupted" || turn.status === "cancelled") {
      return { ...receipt, status: "cancelled", statusMessage: "Interrupted in the original Codex client" };
    }
    if (turn.status === "failed") return { ...receipt, ...failure(turn.error || "Codex Desktop turn failed") };
    const summary = sanitizeSensitiveText(turn.text || "").trim();
    if (!summary) return { ...receipt, ...failure("Codex Desktop completed without an agent response") };
    return { ...receipt, status: "completed", statusMessage: "Codex Desktop completed", result: { summary, sessionId: task.sessionId } };
  }

  function sessions() {
    // A UI snapshot asks for live statuses once per conversation. Read SQLite
    // once per refresh window, not hundreds of times on the HTTP event loop.
    const checkedAt = now();
    if (checkedAt - lastLiveStatusReadAt < 1000) return active;
    lastLiveStatusReadAt = checkedAt;
    for (const [id, { until, messageId, taskId }] of active) {
      try {
        const turn = messageId ? read(home, id, messageId) : null;
        if (turn && ["completed", "failed", "interrupted", "cancelled"].includes(turn.status)) {
          active.delete(id);
          vscodeWakeAttempted.delete(taskId || messageId);
        } else if (!turn && now() >= until) {
          active.delete(id);
          vscodeWakeAttempted.delete(taskId || messageId);
        }
      } catch {
        if (now() >= until) {
          active.delete(id);
          vscodeWakeAttempted.delete(taskId || messageId);
        }
      }
    }
    return active;
  }

  async function enqueueAndWake({ threadId, opts, prompt, taskId, store, checkQueueSupport = false, vscodeOnly = false }) {
    const clientId = randomUUID();
    const meta = {
      sessionId: threadId, transport: DESKTOP_WAKE, foregroundVisible: false, remoteStopSupported: false,
      desktopMessageId: clientId, desktopQueuedAt: Date.now(),
      ...(vscodeOnly ? { desktopVSCodeWakeAttemptedAt: Date.now() } : {}),
    };
    let statusMessage = vscodeOnly ? "Waiting for the original thread's reply" : "Waiting for Codex Desktop";
    let submitted = false;
    let unsupported = false;
    try {
      await server(opts, async (rpc) => {
        if (checkQueueSupport && !await supportsQueue(rpc)) {
          unsupported = true;
          return;
        }
        // Once submission starts, neither exec nor turn/start is a safe fallback.
        store?.updateTask(taskId, meta);
        submitted = true;
        const { queuedSubmission } = await rpc.request("thread/queue/add", {
          threadId, clientUserMessageId: clientId, input: [{ type: "text", text: prompt }],
        });
        meta.desktopQueueId = queuedSubmission.id;
        store?.updateTask(taskId, { desktopQueueId: meta.desktopQueueId });
      });
    } catch (err) {
      if (!submitted || typeof err.code === "number") throw err;
      statusMessage = "Queue acknowledgement unknown. Tracking the original message without resending.";
    }
    if (unsupported) return { fallbackReason: "queue_unsupported" };
    track(store?.getTask?.(taskId) || meta, taskId);
    try {
      const requested = vscodeOnly
        ? await wakeVSCode(threadId, platform, config)
        : await wake(threadId, platform, config);
      if (vscodeOnly) {
        meta.desktopVSCodeWakeStatus = requested ? "requested" : "not_running";
        store?.updateTask(taskId, { desktopVSCodeWakeStatus: meta.desktopVSCodeWakeStatus });
        if (!requested) statusMessage = "Queued in the original thread; VS Code could not be opened. Waiting for its reply.";
      }
    } catch (err) {
      if (vscodeOnly) {
        meta.desktopVSCodeWakeStatus = "failed";
        meta.desktopVSCodeWakeError = sanitizeSensitiveText(String(err?.message || err)).slice(0, 500);
        store?.updateTask(taskId, {
          desktopVSCodeWakeStatus: meta.desktopVSCodeWakeStatus,
          desktopVSCodeWakeError: meta.desktopVSCodeWakeError,
        });
        statusMessage = "Queued in the original thread; VS Code wake failed. Waiting for its reply.";
      } else {
        statusMessage = sanitizeSensitiveText("Wake failed. Checking desktop queue: " + err.message);
      }
    }
    store?.updateTask(taskId, { status: "working", statusMessage });
    return { ...meta, delivered: Boolean(meta.desktopQueueId), queued: true, status: "working", statusMessage };
  }

  async function checkDesktopReady() {
    if (!["darwin", "win32"].includes(platform)) return "unsupported_platform";
    if (homeDir !== os.homedir() || (env.CODEX_HOME && path.resolve(env.CODEX_HOME) !== home)) {
      return "custom_codex_home";
    }
    if (!await online(platform).catch(() => false)) return "desktop_offline";
    try {
      read(home, randomUUID(), randomUUID());
    } catch {
      return "desktop_history_unavailable";
    }
    return "";
  }

  async function dispatch({ cwd, title, prompt, taskId, store }) {
    const notReady = await checkDesktopReady();
    if (notReady) return { fallbackReason: notReady };
    const opts = { ...options(), cwd: cwd || homeDir };
    // A loaded thread consumes its own queue. Close its creator before enqueueing.
    const threadId = await server(opts, async (rpc) => {
      if (!await supportsQueue(rpc)) return null;
      const { thread } = await rpc.request("thread/start", {
        cwd: opts.cwd, ephemeral: false, threadSource: "user", historyMode: "paginated",
      });
      if (!isUuid(thread?.id)) throw new Error("Invalid Codex desktop thread id");
      await rpc.request("thread/name/set", { threadId: thread.id, name: title.trim() || "LocalMCP" });
      return thread.id;
    });
    if (!threadId) return { fallbackReason: "queue_unsupported" };
    return enqueueAndWake({ threadId, opts, prompt, taskId, store, checkQueueSupport: false });
  }

  async function pushExisting({ threadId, cwd, prompt, taskId, store, deliveryMode = "auto", headless = false }) {
    if (!isUuid(threadId)) return { fallbackReason: "invalid_thread_id" };
    const notReady = await checkDesktopReady();
    let vscodeOnly = false;
    if (notReady === "desktop_offline") {
      if (platform !== "win32") return { fallbackReason: notReady };
      let vscodeAvailable = false;
      try { vscodeAvailable = await vscodeOnline(platform); } catch {}
      if (!vscodeAvailable) return { fallbackReason: notReady };
      try {
        read(home, randomUUID(), randomUUID());
      } catch {
        return { fallbackReason: "desktop_history_unavailable" };
      }
      vscodeOnly = true;
    } else if (notReady) {
      return { fallbackReason: notReady };
    }
    // The first-party queue intentionally pauses after an interrupted turn.
    // A deep link navigates but cannot acknowledge that pause. Fail before
    // enqueueing or opening another permission dialog, never replay via exec.
    if (queuePaused(threadId)) {
      throw Object.assign(new Error(PAUSED_QUEUE_HINT), {
        code: "CODEX_QUEUE_PAUSED_AFTER_INTERRUPT",
        issue: "session_input_required",
        nextStep: "Send a new message in the original Codex client, then retry this same session.",
      });
    }
    const opts = { ...options(), cwd: cwd || homeDir };
    const res = await enqueueAndWake({ threadId, opts, prompt, taskId, store, checkQueueSupport: true, vscodeOnly });
    const cleanMode = String(deliveryMode || "auto").trim().toLowerCase();
    const wantSteer = Boolean(
      !headless &&
        !vscodeOnly &&
        canUseDefaultUiSteer &&
        (cleanMode === "steer" || (cleanMode !== "queue" && prefersSteer()))
    );
    if (wantSteer && res?.delivered && res?.desktopQueueId) {
      const safeRead = () => {
        try { return read(home, threadId, res.desktopMessageId); } catch { return null; }
      };
      const safeReadLatest = () => {
        try { return readLatest(home, threadId); } catch { return null; }
      };
      if (settleDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, settleDelayMs));
      }
      let ownTurn = safeRead();
      let latest = safeReadLatest();
      if (!ownTurn && latest?.status !== "inProgress") {
        const extraDelay = settleDelayMs > 0 ? Math.min(220, settleDelayMs + 40) : 0;
        if (extraDelay > 0) {
          await new Promise((resolve) => setTimeout(resolve, extraDelay));
        }
        ownTurn = safeRead();
        latest = safeReadLatest();
      }
      if (!ownTurn && latest?.status === "inProgress") {
        const steerFn = typeof steerQueued === "function" ? steerQueued : steerQueuedCodexDesktopMessage;
        const promoted = await steerFn({
          threadId,
          clientId: res.desktopMessageId,
          queueId: res.desktopQueueId,
          prompt,
          home,
          platform,
          config,
          ...(cuaClient ? { cuaClient } : {}),
          openThread,
          readTurn: read,
          readQueuePos: readQueuePosition,
        }).catch(() => ({ steered: false, reason: "steer_error" }));
        if (promoted?.steered) {
          const steerStatusMessage = "Steered active turn in Codex Desktop";
          store?.updateTask(taskId, { status: "working", statusMessage: steerStatusMessage });
          return {
            ...res,
            steered: true,
            queued: false,
            steerStrategy: promoted.steerStrategy || "codex_desktop_ui_steer",
            statusMessage: steerStatusMessage,
          };
        }
      }
    }
    return res;
  }

  async function inspect(task) {
    const elapsed = now() - task.desktopQueuedAt;
    const claimDeadline = Math.min(CLAIM_TIMEOUT_MS, (task.ttlMs || Infinity) / 2);
    const wakeKey = task.taskId || task.desktopMessageId;
    let turn;
    try {
      turn = read(home, task.sessionId, task.desktopMessageId);
    } catch (err) {
      if (elapsed < CLAIM_TIMEOUT_MS) return null;
      untrack(task);
      return failure("Cannot read Codex desktop history: " + err.message);
    }
    // Recover historical receipts before applying tracking timeouts. Exact native
    // completion is still valid after a reload or a stale UI verification marker.
    const settled = terminalReceipt(task, turn);
    if (settled) return settled;
    if (!turn && task.desktopQueueRemovalUnconfirmed) {
      return { statusMessage: "Queue removal outcome is unknown; do not resend this message yet." };
    }
    if (!turn && task.ttlMs && now() + 2000 >= Date.parse(task.createdAt) + task.ttlMs) {
      untrack(task);
      return failure("Desktop tracking timed out. Check the original thread before retrying.");
    }
    if (!turn && queuePaused(task.sessionId)) {
      if (task.desktopQueuePauseReason === "previous_turn_interrupted") return null;
      const cancelled = await cancel(task, { queueOnly: true });
      // A matching turn may have started while the queue was being checked.
      try {
        turn = read(home, task.sessionId, task.desktopMessageId);
      } catch {
        return {
          desktopQueuePauseReason: "queue_removal_unconfirmed",
          desktopQueueRemovalUnconfirmed: true,
          statusMessage: "Queue removal outcome is unknown; do not resend this message yet.",
        };
      }
      const completedDuringCheck = terminalReceipt(task, turn);
      if (completedDuringCheck) return completedDuringCheck;
      if (cancelled.ok && !turn) return failure(PAUSED_QUEUE_HINT + " This queued message was removed without sending.");
      if (!turn) {
        return {
          desktopQueuePauseReason: "previous_turn_interrupted",
          statusMessage: PAUSED_QUEUE_HINT + " Queue removal is unconfirmed; do not resend this message yet.",
        };
      }
    }
    let wakePatch = null;
    const wakeDelay = Math.min(VSCODE_WAKE_DELAY_MS, Math.max(0, claimDeadline - VSCODE_WAKE_WINDOW_MS));
    if (!turn && platform === "win32" && elapsed >= wakeDelay && elapsed + VSCODE_WAKE_WINDOW_MS <= claimDeadline &&
      !task.desktopVSCodeWakeAttemptedAt && !vscodeWakeAttempted.has(wakeKey)) {
      const desktopAvailable = await online(platform).catch(() => false);
      if (!desktopAvailable) {
        const vscodeAvailable = await vscodeOnline(platform).catch(() => false);
        if (vscodeAvailable) {
          vscodeWakeAttempted.add(wakeKey);
          wakePatch = { desktopVSCodeWakeAttemptedAt: now() };
          try {
            const requested = await wakeVSCode(task.sessionId, platform, config);
            wakePatch.desktopVSCodeWakeStatus = requested ? "requested" : "not_running";
            if (requested) wakePatch.statusMessage = "Waiting for the original Codex client; VS Code may require permission to open the thread link.";
          } catch (err) {
            wakePatch.desktopVSCodeWakeStatus = "failed";
            wakePatch.desktopVSCodeWakeError = sanitizeSensitiveText(String(err?.message || err)).slice(0, 500);
            wakePatch.statusMessage = "VS Code wake failed; still checking the original queued message.";
          }
        }
      }
    }
    if (!turn && elapsed < claimDeadline) return wakePatch;
    if (turn?.status === "inProgress") {
      track(task, task.taskId);
      if (isResultVerificationOnlyTask(task)) return {
        desktopTurnId: turn.id, desktopTurnStatus: turn.status, status: "working", inputRequests: null,
        statusMessage: "Running in the original Codex client", remoteStopSupported: false,
      };
      return task.desktopTurnId ? null : {
        desktopTurnId: turn.id, statusMessage: "Running in Codex Desktop", remoteStopSupported: false,
      };
    }
    untrack(task);
    if (!turn) {
      const cancelled = await cancel(task, { queueOnly: true });
      let claimed;
      try {
        claimed = read(home, task.sessionId, task.desktopMessageId);
      } catch {
        return {
          desktopQueueRemovalUnconfirmed: true,
          statusMessage: "Queue removal outcome is unknown; do not resend this message yet.",
        };
      }
      const completedDuringCheck = terminalReceipt(task, claimed);
      if (completedDuringCheck) return completedDuringCheck;
      if (claimed) { track(task, task.taskId); return null; }
      if (cancelled.ok) return failure("Desktop did not claim the queued message. Removed from queue.");
      return failure("Desktop did not acknowledge the message. Check the queue before retrying.");
    }
    return failure(turn.error || "Unknown Codex Desktop turn status");
  }

  async function cancel(task, { queueOnly = false } = {}) {
    const threadId = task.sessionId;
    const current = () => read(home, threadId, task.desktopMessageId);
    let stopped = false;
    try {
      if (["completed", "failed", "interrupted", "cancelled"].includes(current()?.status)) {
        untrack(task);
        return { ok: true, alreadySettled: true, processKilled: false, remoteStopSupported: false };
      }
      stopped = await server(options(), async (rpc) => {
        const turn = current();
        if (!turn && task.desktopMessageId) {
          const { data } = await rpc.request("thread/queue/list", { threadId });
          const queued = data.find((q) => q.clientUserMessageId === task.desktopMessageId);
          if (!queued || (task.desktopQueueId && queued.id !== task.desktopQueueId)) return false;
          const { deleted } = await rpc.request("thread/queue/delete", { threadId, queuedSubmissionId: queued.id });
          return deleted === true && !current();
        }
        if (queueOnly) return false;
        if (turn?.status === "inProgress") await rpc.request("turn/interrupt", { threadId, turnId: turn.id });
        return ["interrupted", "cancelled"].includes(current()?.status);
      });
    } catch {
      // An independent server may not own the desktop turn.
    }
    if (stopped) {
      untrack(task);
    }
    return { ok: stopped, processKilled: false, remoteStopSupported: false, ...(!stopped ? { warning: STOP_HINT } : {}) };
  }

  return { dispatch, pushExisting, inspect, cancel, sessions, prefersSteer };
}
