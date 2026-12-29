import { sanitizeSensitiveText } from "../store.js";
import { isDaemonToolArg } from "./antigravity-transcript.js";

export const ANTIGRAVITY_PERMISSION_PRESETS = Object.freeze([
  { id: "request_review", enumValue: "AGENT_PERMISSION_PRESET_REQUEST_REVIEW" },
  { id: "default", enumValue: "AGENT_PERMISSION_PRESET_DEFAULT" },
  { id: "auto", enumValue: "AGENT_PERMISSION_PRESET_AUTO" },
  { id: "turbo", enumValue: "AGENT_PERMISSION_PRESET_TURBO" },
]);

const PRESET_BY_ID = new Map(ANTIGRAVITY_PERMISSION_PRESETS.map((p) => [p.id, p.enumValue]));
const PRESET_BY_ENUM = new Map(ANTIGRAVITY_PERMISSION_PRESETS.map((p) => [p.enumValue, p.id]));

export function normalizeAntigravityPresetFromEnum(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  if (PRESET_BY_ENUM.has(clean)) return PRESET_BY_ENUM.get(clean);
  const low = clean.toLowerCase();
  if (PRESET_BY_ID.has(low)) return low;
  if (low.includes("request_review")) return "request_review";
  if (low.includes("turbo")) return "turbo";
  if (low.includes("auto")) return "auto";
  if (low.includes("default") || low.includes("legacy")) return "default";
  return "";
}

export function resolveAntigravityPresetToEnum(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  if (PRESET_BY_ENUM.has(clean)) return clean;
  const low = clean.toLowerCase();
  return PRESET_BY_ID.get(low) || "";
}

const LIVE_TOOL_ARG_KEYS = [
  "Path",
  "TargetFile",
  "file_path",
  "path",
  "AbsolutePath",
  "DirectoryPath",
  "SearchPath",
  "CommandLine",
  "command",
  "toolSummary",
  "Description",
  "description",
  "Role",
  "role",
  "Query",
  "query",
  "Pattern",
  "pattern",
  "Url",
  "url",
  "TaskName",
  "TaskStatus",
  "Action",
  "action",
  "TypeName",
  "Recipient",
];

function hashLiveStr(str) {
  let h = 2166136261;
  const s = String(str || "");
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `${(h >>> 0).toString(36)}:${s.length}`;
}

function normalizeLiveStepStatus(rawStatus) {
  return String(rawStatus || "")
    .trim()
    .toUpperCase()
    .replace(/^CORTEX_STEP_STATUS_/, "");
}

function summarizeLiveToolArgs(rawArgs) {
  if (!rawArgs) return "";
  const rawStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs);
  if (!rawStr) return "";
  const compact = {};
  let parsed = null;
  if (typeof rawArgs === "object" && rawArgs !== null) {
    parsed = rawArgs;
  } else if (rawStr.length <= 131_072) {
    try {
      const obj = JSON.parse(rawStr);
      if (obj && typeof obj === "object") parsed = obj;
    } catch {
      parsed = null;
    }
  }
  if (parsed) {
    for (const k of LIVE_TOOL_ARG_KEYS) {
      if (parsed[k] === undefined || parsed[k] === null || parsed[k] === "") continue;
      if (typeof parsed[k] === "string") {
        compact[k] = sanitizeSensitiveText(parsed[k]).slice(0, 512);
      } else if (typeof parsed[k] === "number" || typeof parsed[k] === "boolean") {
        compact[k] = parsed[k];
      }
    }
    if (Array.isArray(parsed.ConversationIds) && parsed.ConversationIds.length > 0) {
      compact.ConversationIds = parsed.ConversationIds.slice(0, 8).map((v) => String(v || "").slice(0, 80));
    }
  } else {
    // Partial mid-stream JSON fallback: extract scalar string preview fields safely.
    const head = rawStr.slice(0, 8192);
    for (const k of LIVE_TOOL_ARG_KEYS) {
      const re = new RegExp(`"${k}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`);
      const m = head.match(re);
      if (!m || !m[1]) continue;
      let val = m[1];
      try {
        val = JSON.parse(`"${val.replace(/\\$/, "")}"`);
      } catch {
        val = val.replace(/\\n/g, "\n").replace(/\\\\/g, "\\").replace(/\\"/g, "\"");
      }
      const clean = sanitizeSensitiveText(String(val || "")).trim();
      if (clean) compact[k] = clean.slice(0, 512);
    }
  }
  const keys = Object.keys(compact);
  if (keys.length === 0) return "";
  try {
    return JSON.stringify(compact);
  } catch {
    return "";
  }
}

export function extractAntigravityLiveSteps(steps, stepOffset = 0, { maxSteps = 16 } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const startIdx = Math.max(0, steps.length - Math.max(1, Number(maxSteps) || 16));
  const out = [];
  for (let i = startIdx; i < steps.length; i += 1) {
    const st = steps[i];
    if (!st || typeof st !== "object") continue;
    const stepIndex = stepOffset + i;
    const stType = String(st.type || "").trim().toUpperCase();
    const status = normalizeLiveStepStatus(st.status);
    const meta = st.metadata && typeof st.metadata === "object" ? st.metadata : {};
    const time = String(meta.viewableAt || meta.createdAt || meta.startedAt || "").trim();

    if (stType === "CORTEX_STEP_TYPE_USER_INPUT") {
      const ui = st.userInput && typeof st.userInput === "object" ? st.userInput : {};
      const itemsText = Array.isArray(ui.items)
        ? ui.items
            .map((it) => (typeof it === "string" ? it : String(it?.text || "")))
            .filter(Boolean)
            .join("\n")
        : "";
      const content = sanitizeSensitiveText(String(ui.userResponse || itemsText || "")).slice(0, 16_000);
      const media = Array.isArray(ui.media) ? ui.media.slice(0, 12) : [];
      if (content || media.length > 0) {
        out.push({
          stepIndex,
          type: "USER_INPUT",
          status: status || "DONE",
          time: String(meta.createdAt || time || "").trim(),
          content,
          ...(media.length > 0 ? { media } : {}),
        });
      }
      continue;
    }

    if (stType === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
      const pr = st.plannerResponse && typeof st.plannerResponse === "object" ? st.plannerResponse : {};
      const thought = sanitizeSensitiveText(String(pr.thinking || "")).slice(0, 16_000);
      const content = sanitizeSensitiveText(String(pr.modifiedResponse || pr.response || "")).slice(0, 64_000);
      const isGenerating = status === "GENERATING" || status === "RUNNING" || status === "PENDING";
      const rawCalls = Array.isArray(pr.toolCalls) ? pr.toolCalls : [];
      const toolCalls = [];
      for (const tc of rawCalls.slice(0, 24)) {
        if (!tc || typeof tc !== "object") continue;
        const name = String(tc.name || tc.toolName || "").trim();
        if (!name) continue;
        toolCalls.push({
          id: String(tc.id || tc.callId || "").trim(),
          name,
          args: summarizeLiveToolArgs(tc.argumentsJson ?? tc.args ?? tc.arguments),
          status: isGenerating ? "RUNNING" : "DONE",
        });
      }
      if (thought || content || toolCalls.length > 0) {
        out.push({
          stepIndex,
          type: "PLANNER_RESPONSE",
          status: status || "DONE",
          time,
          thought,
          content,
          toolCalls,
        });
      }
      continue;
    }

    const toolCall = meta.toolCall && typeof meta.toolCall === "object" ? meta.toolCall : null;
    if (toolCall && (toolCall.id || toolCall.name)) {
      const rawCmdOut =
        st.runCommand?.combinedOutput?.full ??
        st.runCommand?.output ??
        st.generic?.output ??
        st.errorDetails?.message ??
        "";
      const outStr = String(rawCmdOut || "");
      const outputPreview = outStr
        ? sanitizeSensitiveText(outStr.length > 2000 ? outStr.slice(-2000) : outStr)
        : "";
      const exitCode = Number.isInteger(st.runCommand?.exitCode) ? st.runCommand.exitCode : null;
      out.push({
        stepIndex,
        type: "TOOL_STEP",
        rawType: stType,
        status: status || "DONE",
        time,
        toolCallId: String(toolCall.id || "").trim(),
        toolName: String(toolCall.name || "").trim() || "tool",
        args: summarizeLiveToolArgs(toolCall.argumentsJson),
        ...(outputPreview ? { outputPreview } : {}),
        ...(exitCode !== null ? { exitCode } : {}),
      });
    }
  }
  return out;
}

export function computeAntigravityLiveStepsSig(liveSteps) {
  if (!Array.isArray(liveSteps) || liveSteps.length === 0) return "";
  const parts = [];
  for (const st of liveSteps) {
    if (!st) continue;
    if (st.type === "PLANNER_RESPONSE") {
      const tcSig = Array.isArray(st.toolCalls)
        ? st.toolCalls.map((t) => `${t.id || ""}:${t.name || ""}:${t.status || ""}:${hashLiveStr(t.args || "")}`).join(",")
        : "";
      parts.push(
        `${st.stepIndex}:P:${st.status}:${hashLiveStr(st.thought || "")}:${hashLiveStr(st.content || "")}:${tcSig}`
      );
    } else if (st.type === "USER_INPUT") {
      parts.push(`${st.stepIndex}:U:${st.status}:${hashLiveStr(st.content || "")}`);
    } else if (st.type === "TOOL_STEP") {
      parts.push(
        `${st.stepIndex}:T:${st.status}:${st.toolCallId || ""}:${st.toolName || ""}:${st.exitCode ?? ""}:${hashLiveStr(st.outputPreview || "")}`
      );
    }
  }
  return parts.length > 0 ? hashLiveStr(parts.join("|")) : "";
}

function parseJsonSafe(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function buildPermissionOptions(persistScope = "PERMISSION_SCOPE_GLOBAL") {
  return [
    {
      optionId: "allow_once",
      kind: "allow_once",
      scope: "PERMISSION_SCOPE_ONCE",
      allow: true,
      labelKey: "agAllowOnce",
      name: "Yes, allow this time",
    },
    {
      optionId: "allow_conversation",
      kind: "allow_always",
      scope: "PERMISSION_SCOPE_CONVERSATION",
      allow: true,
      labelKey: "agAllowConversation",
      name: "Yes, and always allow in this conversation",
    },
    {
      optionId: "allow_always",
      kind: "allow_always",
      scope: persistScope,
      allow: true,
      labelKey: "agAllowAlways",
      name: "Yes, and always allow",
    },
    {
      optionId: "deny",
      kind: "reject_once",
      scope: "PERMISSION_SCOPE_ONCE",
      allow: false,
      labelKey: "agDeny",
      name: "No",
    },
  ];
}

function buildConfirmOptions() {
  return [
    {
      optionId: "allow_once",
      kind: "allow_once",
      allow: true,
      labelKey: "permissionAllowOnce",
      name: "Allow Once",
    },
    {
      optionId: "deny",
      kind: "reject_once",
      allow: false,
      labelKey: "permissionRejectOnce",
      name: "Reject",
    },
  ];
}

function formatPermissionTitle(action, actionDescription, target) {
  const cleanAction = String(action || "").trim().toLowerCase();
  if (cleanAction === "read_file" || cleanAction === "view_file") {
    return "Allow read access to this path?";
  }
  if (cleanAction === "write_file" || cleanAction === "edit_file" || cleanAction === "write_to_file") {
    return "Allow write access to this path?";
  }
  if (cleanAction === "run_command" || cleanAction === "execute_command") {
    return "Allow running this command?";
  }
  if (actionDescription) return actionDescription;
  if (cleanAction) return `Allow ${cleanAction}?`;
  return target ? "Allow this operation?" : "Permission Request";
}

function collectLiveAsyncWorkFromSteps(steps, stepOffset) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return { activeBackgroundTasks: [], pendingSubagentIds: [] };
  }
  let turnStartIdx = 0;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const stType = String(steps[i]?.type || "").trim().toUpperCase();
    if (stType === "CORTEX_STEP_TYPE_USER_INPUT") {
      turnStartIdx = i;
      break;
    }
  }
  const activeBackgroundTasks = [];
  const pendingSubagents = new Set();
  for (let i = turnStartIdx; i < steps.length; i += 1) {
    const st = steps[i];
    if (!st || typeof st !== "object") continue;
    const stStatus = String(st.status || "").trim().toUpperCase();
    const stType = String(st.type || "").trim().toUpperCase();
    const toolCall = st.metadata?.toolCall && typeof st.metadata.toolCall === "object" ? st.metadata.toolCall : null;
    const toolName = String(toolCall?.name || "").trim().toLowerCase();
    const toolArgs = parseJsonSafe(toolCall?.argumentsJson);

    if (stStatus === "CORTEX_STEP_STATUS_RUNNING") {
      const hasTaskDetails = Boolean(st.taskDetails && typeof st.taskDetails === "object");
      const isAsyncToolStep =
        hasTaskDetails ||
        stType === "CORTEX_STEP_TYPE_RUN_COMMAND" ||
        toolName === "run_command" ||
        toolName === "schedule" ||
        toolName === "run_workflow";
      const isDaemon =
        st.taskDetails?.isDaemon === true ||
        isDaemonToolArg(toolArgs.IsDaemon ?? toolArgs.isDaemon);
      if (isAsyncToolStep && !isDaemon) {
        activeBackgroundTasks.push({
          stepIndex: stepOffset + i,
          taskId: String(st.taskDetails?.id || "").trim(),
          title: sanitizeSensitiveText(String(st.taskDetails?.title || toolName || "background_task")).trim(),
          type: stType,
        });
      }
    }

    if (stType === "CORTEX_STEP_TYPE_INVOKE_SUBAGENT" || toolName === "invoke_subagent") {
      const results = Array.isArray(st.invokeSubagent?.results) ? st.invokeSubagent.results : [];
      for (const r of results) {
        const subId = String(r?.conversationId || "").trim();
        if (subId) pendingSubagents.add(subId);
      }
    } else if (toolName === "manage_subagents") {
      const action = String(toolArgs.Action || toolArgs.action || "").trim().toLowerCase();
      if (action === "kill_all") {
        pendingSubagents.clear();
      } else if (action === "kill") {
        const ids = Array.isArray(toolArgs.ConversationIds || toolArgs.conversationIds)
          ? toolArgs.ConversationIds || toolArgs.conversationIds
          : [];
        for (const id of ids) {
          pendingSubagents.delete(String(id || "").trim());
        }
      }
    } else if (stType === "CORTEX_STEP_TYPE_SYSTEM_MESSAGE") {
      const rawSys = st.systemMessage && typeof st.systemMessage === "object" ? JSON.stringify(st.systemMessage) : "";
      if (/All your subagents|Interrupted subagents/i.test(rawSys)) {
        pendingSubagents.clear();
      } else if (rawSys && pendingSubagents.size > 0) {
        for (const subId of Array.from(pendingSubagents)) {
          if (rawSys.includes(subId)) {
            pendingSubagents.delete(subId);
          }
        }
      }
    }
  }
  return {
    activeBackgroundTasks,
    pendingSubagentIds: Array.from(pendingSubagents),
  };
}

export function extractAntigravityLiveInteraction(
  trajectoryRes,
  sessionId = "",
  stepOffset = 0,
  { includeLiveSteps = false } = {}
) {
  const runStatus = String(trajectoryRes?.status || "").trim();
  const trajectory = trajectoryRes?.trajectory && typeof trajectoryRes.trajectory === "object"
    ? trajectoryRes.trajectory
    : {};
  const trajectoryId = String(trajectory.trajectoryId || "").trim();
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps : [];
  const liveSteps = includeLiveSteps ? extractAntigravityLiveSteps(steps, stepOffset) : null;
  const liveStepsSig = liveSteps ? computeAntigravityLiveStepsSig(liveSteps) : "";
  const liveStepFields = includeLiveSteps
    ? {
        liveSteps,
        liveStepsSig,
        liveStepOffset: stepOffset,
        liveStepCount: stepOffset + steps.length,
      }
    : {};

  const isTerminalRunStatus =
    !/WAITING|RUNNING|IN_PROGRESS/i.test(runStatus) &&
    /IDLE|COMPLETED|DONE|CANCEL/i.test(runStatus);

  let waitingStep = null;
  let waitingIndex = -1;
  if (!isTerminalRunStatus) {
    for (let i = 0; i < steps.length; i += 1) {
      const st = steps[i];
      if (!st || typeof st !== "object") continue;
      const stStatus = String(st.status || "").trim().toUpperCase();
      if (stStatus === "CORTEX_STEP_STATUS_WAITING" && st.requestedInteraction && typeof st.requestedInteraction === "object") {
        waitingStep = st;
        waitingIndex = stepOffset + i;
        break;
      }
    }
  }

  if (!waitingStep || waitingIndex < 0) {
    const { activeBackgroundTasks, pendingSubagentIds } = collectLiveAsyncWorkFromSteps(steps, stepOffset);
    const isCancelled = /CANCEL/i.test(runStatus);
    const hasActiveBackgroundTasks = !isCancelled && activeBackgroundTasks.length > 0;
    const isWaiting = /WAITING/i.test(runStatus);
    const isRunning = !isWaiting && (/RUNNING|IN_PROGRESS/i.test(runStatus) || hasActiveBackgroundTasks);
    const isIdle = !isWaiting && !isRunning && /IDLE|COMPLETED|DONE/i.test(runStatus);
    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: isRunning,
      waiting: isWaiting,
      idle: isIdle,
      stepIndex: -1,
      pendingPermission: null,
      pendingQuestion: null,
      activeBackgroundTasks,
      pendingSubagentIds,
      ...liveStepFields,
    };
  }

  const req = waitingStep.requestedInteraction;
  const meta = waitingStep.metadata && typeof waitingStep.metadata === "object" ? waitingStep.metadata : {};
  const toolCall = meta.toolCall && typeof meta.toolCall === "object" ? meta.toolCall : {};
  const toolArgs = parseJsonSafe(toolCall.argumentsJson);
  const requestId = `${trajectoryId || sessionId || "ag"}:${waitingIndex}`;
  const createdAt = String(meta.createdAt || "").trim();

  if (req.askQuestion && typeof req.askQuestion === "object") {
    const rawQs = Array.isArray(req.askQuestion.questions) ? req.askQuestion.questions : [];
    const questions = rawQs
      .map((q) => {
        if (!q || typeof q !== "object") return null;
        const qText = sanitizeSensitiveText(String(q.question || "").trim());
        const opts = (Array.isArray(q.options) ? q.options : [])
          .map((opt, idx) => {
            if (typeof opt === "string") {
              return { id: String(idx), label: sanitizeSensitiveText(opt.trim()) };
            }
            const label = sanitizeSensitiveText(String(opt?.text || opt?.label || "").trim());
            if (!label) return null;
            return {
              id: String(opt?.id || idx),
              label,
            };
          })
          .filter(Boolean);
        if (!qText && opts.length === 0) return null;
        return {
          question: qText,
          multiSelect: Boolean(q.isMultiSelect),
          options: opts,
        };
      })
      .filter(Boolean);

    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: false,
      waiting: true,
      stepIndex: waitingIndex,
      pendingPermission: null,
      pendingQuestion: {
        engine: "antigravity",
        requestId,
        trajectoryId,
        stepIndex: waitingIndex,
        stepId: String(waitingIndex),
        toolName: "ask_question",
        time: createdAt,
        questions,
      },
      ...liveStepFields,
    };
  }

  if (req.permission && typeof req.permission === "object") {
    const spec = req.permission;
    const res = spec.resource && typeof spec.resource === "object" ? spec.resource : {};
    const action = sanitizeSensitiveText(String(res.action || toolCall.name || "permission").trim());
    const target = sanitizeSensitiveText(
      String(res.target || toolArgs.Path || toolArgs.TargetFile || toolArgs.CommandLine || toolArgs.command || "").trim()
    );
    const actionDescription = sanitizeSensitiveText(String(spec.actionDescription || "").trim());
    const reason = sanitizeSensitiveText(String(spec.reason || "").trim());
    const persistHint = String(spec.persistSuggestionType || "").toUpperCase();
    const persistScope = persistHint.includes("WORKSPACE")
      ? "PERMISSION_SCOPE_WORKSPACE"
      : persistHint.includes("PROJECT")
      ? "PERMISSION_SCOPE_PROJECT"
      : "PERMISSION_SCOPE_GLOBAL";
    const isCommand = /(?:command|shell|bash|exec|terminal)/i.test(action);
    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: false,
      waiting: true,
      stepIndex: waitingIndex,
      pendingQuestion: null,
      pendingPermission: {
        engine: "antigravity",
        requestId,
        trajectoryId,
        stepIndex: waitingIndex,
        interactionType: "permission",
        kind: action || "permission",
        title: formatPermissionTitle(action, actionDescription, target),
        actionDescription,
        reason,
        command: isCommand ? target : "",
        locations: !isCommand && target ? [target] : [],
        allowDenyInstruction: true,
        options: buildPermissionOptions(persistScope),
      },
      ...liveStepFields,
    };
  }

  if (req.filePermission && typeof req.filePermission === "object") {
    const spec = req.filePermission;
    const uri = sanitizeSensitiveText(String(spec.absolutePathUri || toolArgs.Path || toolArgs.TargetFile || "").trim());
    const blockReason = sanitizeSensitiveText(String(spec.blockReason || "").trim());
    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: false,
      waiting: true,
      stepIndex: waitingIndex,
      pendingQuestion: null,
      pendingPermission: {
        engine: "antigravity",
        requestId,
        trajectoryId,
        stepIndex: waitingIndex,
        interactionType: "file_permission",
        kind: "file_permission",
        title: "Allow file access to this path?",
        reason: blockReason,
        absolutePathUri: uri,
        locations: uri ? [uri] : [],
        allowDenyInstruction: false,
        options: buildPermissionOptions("PERMISSION_SCOPE_GLOBAL"),
      },
      ...liveStepFields,
    };
  }

  if (req.runCommand && typeof req.runCommand === "object") {
    const cmd = sanitizeSensitiveText(
      String(req.runCommand.proposedCommandLine || toolArgs.CommandLine || toolArgs.command || "").trim()
    );
    return {
      sessionId: String(sessionId || "").trim(),
      trajectoryId,
      runStatus,
      running: false,
      waiting: true,
      stepIndex: waitingIndex,
      pendingQuestion: null,
      pendingPermission: {
        engine: "antigravity",
        requestId,
        trajectoryId,
        stepIndex: waitingIndex,
        interactionType: "run_command",
        kind: "run_command",
        title: "Allow running this command?",
        proposedCommandLine: cmd,
        command: cmd,
        locations: [],
        allowDenyInstruction: false,
        options: buildConfirmOptions(),
      },
      ...liveStepFields,
    };
  }

  const confirmTypeMap = [
    ["approvalInteraction", "approval_interaction", "Approval Request"],
    ["mcp", "mcp", "Allow MCP tool call?"],
    ["openBrowserUrl", "open_browser_url", "Allow opening browser URL?"],
    ["readUrlContent", "read_url_content", "Allow reading URL content?"],
    ["browserAction", "browser_action", "Allow browser action?"],
    ["executeBrowserJavascript", "execute_browser_javascript", "Allow browser script execution?"],
    ["captureBrowserScreenshot", "capture_browser_screenshot", "Allow browser screenshot?"],
    ["clickBrowserPixel", "click_browser_pixel", "Allow browser click?"],
    ["runExtensionCode", "run_extension_code", "Allow running extension code?"],
    ["openBrowserSetup", "open_browser_setup", "Allow opening browser setup?"],
    ["confirmBrowserSetup", "confirm_browser_setup", "Confirm browser setup?"],
    ["sendCommandInput", "send_command_input", "Allow sending terminal input?"],
    ["deploy", "deploy", "Allow deployment?"],
    ["elicitation", "elicitation", "Input Confirmation"],
  ];

  for (const [reqKey, interactionType, fallbackTitle] of confirmTypeMap) {
    if (req[reqKey] && typeof req[reqKey] === "object") {
      const target = sanitizeSensitiveText(
        String(toolArgs.Url || toolArgs.url || toolArgs.Path || toolCall.name || "").trim()
      );
      return {
        sessionId: String(sessionId || "").trim(),
        trajectoryId,
        runStatus,
        running: false,
        waiting: true,
        stepIndex: waitingIndex,
        pendingQuestion: null,
        pendingPermission: {
          engine: "antigravity",
          requestId,
          trajectoryId,
          stepIndex: waitingIndex,
          interactionType,
          kind: toolCall.name || interactionType,
          title: fallbackTitle,
          command: "",
          locations: target ? [target] : [],
          allowDenyInstruction: false,
          options: buildConfirmOptions(),
        },
        ...liveStepFields,
      };
    }
  }

  return {
    sessionId: String(sessionId || "").trim(),
    trajectoryId,
    runStatus,
    running: false,
    waiting: true,
    stepIndex: waitingIndex,
    pendingQuestion: null,
    pendingPermission: {
      engine: "antigravity",
      requestId,
      trajectoryId,
      stepIndex: waitingIndex,
      interactionType: "approval_interaction",
      kind: toolCall.name || "approval",
      title: "Waiting for confirmation",
      command: "",
      locations: [],
      allowDenyInstruction: false,
      options: buildConfirmOptions(),
    },
    ...liveStepFields,
  };
}

export function buildAntigravityInteractionPayload({
  trajectoryId,
  stepIndex,
  interactionType = "permission",
  optionId = "",
  allow,
  scope = "",
  cancelled = false,
  userDenyInstruction = "",
  absolutePathUri = "",
  proposedCommandLine = "",
  responses = null,
} = {}) {
  const cleanTraj = String(trajectoryId || "").trim();
  const idx = Number(stepIndex);
  if (!cleanTraj || !Number.isInteger(idx) || idx < 0) {
    throw new Error("Missing valid Antigravity trajectoryId or stepIndex.");
  }

  const base = {
    trajectoryId: cleanTraj,
    stepIndex: idx,
  };

  const type = String(interactionType || "permission").trim().toLowerCase();

  if (type === "ask_question") {
    if (cancelled) {
      return {
        ...base,
        askQuestion: { cancelled: true },
      };
    }
    const entries = (Array.isArray(responses) ? responses : []).map((entry) => ({
      question: String(entry?.question || ""),
      options: (Array.isArray(entry?.options) ? entry.options : []).map((opt, oIdx) => ({
        id: String(opt?.id ?? oIdx),
        text: String(opt?.text ?? opt?.label ?? ""),
      })),
      isMultiSelect: Boolean(entry?.isMultiSelect || entry?.multiSelect),
      selectedOptionIds: (Array.isArray(entry?.selectedOptionIds) ? entry.selectedOptionIds : [])
        .map((id) => String(id))
        .filter(Boolean),
      writeInResponse: String(entry?.writeInResponse || ""),
      skipped: Boolean(entry?.skipped),
    }));
    return {
      ...base,
      askQuestion: {
        responses: entries,
        cancelled: false,
      },
    };
  }

  const cleanOpt = String(optionId || "").trim().toLowerCase();
  const isAllow = cancelled
    ? false
    : typeof allow === "boolean"
    ? allow
    : cleanOpt !== "deny" && !cleanOpt.startsWith("reject");

  const resolvedScope =
    String(scope || "").trim() ||
    (cleanOpt === "allow_conversation"
      ? "PERMISSION_SCOPE_CONVERSATION"
      : cleanOpt === "allow_always"
      ? "PERMISSION_SCOPE_GLOBAL"
      : "PERMISSION_SCOPE_ONCE");

  if (type === "permission") {
    const denyText = String(userDenyInstruction || "").trim();
    return {
      ...base,
      permission: {
        allow: isAllow,
        scope: isAllow ? resolvedScope : "PERMISSION_SCOPE_ONCE",
        ...(!isAllow && denyText ? { userDenyInstruction: denyText } : {}),
      },
    };
  }

  if (type === "file_permission") {
    return {
      ...base,
      filePermission: {
        allow: isAllow,
        scope: isAllow ? resolvedScope : "PERMISSION_SCOPE_ONCE",
        ...(absolutePathUri ? { absolutePathUri: String(absolutePathUri) } : {}),
      },
    };
  }

  if (type === "run_command") {
    const cmd = String(proposedCommandLine || "");
    return {
      ...base,
      runCommand: {
        confirm: isAllow,
        ...(cmd ? { proposedCommandLine: cmd, submittedCommandLine: cmd } : {}),
      },
    };
  }

  const camelFieldMap = {
    approval_interaction: "approvalInteraction",
    mcp: "mcp",
    open_browser_url: "openBrowserUrl",
    read_url_content: "readUrlContent",
    browser_action: "browserAction",
    execute_browser_javascript: "executeBrowserJavascript",
    capture_browser_screenshot: "captureBrowserScreenshot",
    click_browser_pixel: "clickBrowserPixel",
    run_extension_code: "runExtensionCode",
    open_browser_setup: "openBrowserSetup",
    confirm_browser_setup: "confirmBrowserSetup",
    send_command_input: "sendCommandInput",
    deploy: "deploy",
    elicitation: "elicitation",
  };
  const fieldName = camelFieldMap[type] || "approvalInteraction";
  return {
    ...base,
    [fieldName]: { confirm: isAllow },
  };
}

export function isAntigravityInputNotRegisteredError(err) {
  const raw = err instanceof Error ? err.message : String(err || "");
  return /input\s+not\s+registered/i.test(raw);
}

export function formatAntigravityRpcErrorMessage(err, fallback = "Antigravity interaction failed") {
  const raw = String(err instanceof Error ? err.message : err || "").trim();
  if (!raw) return fallback;
  const jsonStart = raw.indexOf("{");
  if (jsonStart >= 0) {
    const candidate = raw.slice(jsonStart);
    try {
      const parsed = JSON.parse(candidate);
      const msg = String(parsed?.message || parsed?.error || "").trim();
      if (msg) {
        const cleaned = msg.replace(/\s*\(error\s+ID:\s*[^)]+\)\s*$/i, "").trim();
        if (cleaned) return sanitizeSensitiveText(cleaned);
      }
    } catch {
      // Fall through to plain message sanitization below.
    }
  }
  const cleanedRaw = raw
    .replace(/^ConnectRPC\s+\w+\s+HTTP\s+\d+:\s*/i, "")
    .replace(/\s*\(error\s+ID:\s*[^)]+\)\s*$/i, "")
    .trim();
  return sanitizeSensitiveText(cleanedRaw || fallback);
}
