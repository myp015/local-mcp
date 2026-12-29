import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(MODULE_DIR, "..", "..");

export const MAC_DESKTOP_STATES = Object.freeze(["locked", "unlocked", "inactive", "unknown"]);
export const MAC_SCREEN_LOCKED_CODE = "MAC_SCREEN_LOCKED";
export const SCREENSAVER_AUTH_RIGHT = "system.login.screensaver";
export const SCREENSAVER_FALLBACK_RULE = "use-login-window-ui";
export const SCREENSAVER_OWNER_RULE = "authenticate-session-owner-or-admin";
export const LOCALMCP_AUTH_PLUGIN_BUNDLE_NAME = "LocalMcpLockedUseAuthorizationPlugin.bundle";
export const LOCALMCP_AUTH_PLUGIN_RIGHT = "dev.localmcp.locked-use.screen-unlock";
export const LOCALMCP_AUTH_PLUGIN_MECHANISM = "LocalMcpLockedUseAuthorizationPlugin:deny";

export const DEFAULT_GUARD_TTL_MS = 60_000;
export const MIN_GUARD_TTL_MS = 1_000;
export const MAX_GUARD_TTL_MS = 300_000;

export const MAC_LOCKED_USE_POLICY = Object.freeze({
  automaticUnlock: false,
  authPluginMode: "fail_closed_deny_only",
  allowAuthDbMutation: false,
});

const MAC_DESKTOP_STATE_SET = new Set(MAC_DESKTOP_STATES);
const GUARD_RELOCK_REASONS = Object.freeze([
  "local_physical_input",
  "ttl_expired",
  "turn_completed",
  "parent_exit",
  "guard_exit_fail_closed",
  "manual_lock",
]);

function toNullableBool(value) {
  if (value === true || value === 1 || value === "1" || value === "true") return true;
  if (value === false || value === 0 || value === "0" || value === "false") return false;
  return null;
}

/**
 * Normalize macOS desktop session status into the shared contract with src/tools:
 * { state: "locked"|"unlocked"|"inactive"|"unknown", automaticUnlock: false, ... }.
 */
export function normalizeMacDesktopStatus(raw = null) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const screenLocked = toNullableBool(
    obj.screenLocked !== undefined ? obj.screenLocked : obj.CGSSessionScreenIsLocked
  );
  const onConsole = toNullableBool(
    obj.onConsole !== undefined ? obj.onConsole : obj.kCGSSessionOnConsoleKey
  );
  const loginDone = toNullableBool(
    obj.loginDone !== undefined ? obj.loginDone : obj.kCGSessionLoginDoneKey
  );

  let state = "unknown";
  if (typeof obj.state === "string" && MAC_DESKTOP_STATE_SET.has(obj.state)) {
    state = obj.state;
  } else if (screenLocked === true) {
    state = "locked";
  } else if (onConsole === false || loginDone === false) {
    state = "inactive";
  } else if (screenLocked === false && (onConsole === true || loginDone === true || (onConsole === null && loginDone === null))) {
    state = "unlocked";
  } else if (onConsole === true && loginDone === true && screenLocked === null) {
    state = "unlocked";
  }

  return {
    state,
    automaticUnlock: false,
    screenLocked,
    onConsole,
    loginDone,
    errorCode: state === "locked" ? MAC_SCREEN_LOCKED_CODE : null,
  };
}

function decodeXmlEntities(text) {
  return String(text || "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function escapeXmlEntities(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Pure offline parser for Apple XML plist documents returned by `security authorizationdb read`.
 */
export function parseAuthDbPlistXml(xmlText) {
  const raw = String(xmlText || "");
  const plistStart = raw.indexOf("<plist");
  const plistEnd = raw.lastIndexOf("</plist>");
  if (plistStart < 0 || plistEnd < 0 || plistEnd <= plistStart) {
    throw new Error("Invalid plist XML: missing <plist> root element.");
  }
  const openEnd = raw.indexOf(">", plistStart);
  if (openEnd < 0 || openEnd >= plistEnd) {
    throw new Error("Invalid plist XML: malformed <plist> opening tag.");
  }
  const body = raw.slice(openEnd + 1, plistEnd);
  const tokenRe = /<(\/?)([A-Za-z0-9_-]+)(?:\s[^>]*)?(\/?)>|([^<]+)/g;
  const tokens = [];
  let match;
  while ((match = tokenRe.exec(body)) !== null) {
    if (match[4] !== undefined) {
      tokens.push({ kind: "text", value: match[4] });
    } else {
      tokens.push({
        kind: match[3] === "/" ? "self" : match[1] === "/" ? "close" : "open",
        tag: match[2],
      });
    }
  }

  let idx = 0;
  function skipWhitespace() {
    while (idx < tokens.length && tokens[idx].kind === "text" && !tokens[idx].value.trim()) {
      idx += 1;
    }
  }

  function readSimpleText(tagName) {
    let acc = "";
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.kind === "close" && tok.tag === tagName) {
        idx += 1;
        return decodeXmlEntities(acc);
      }
      if (tok.kind === "text") {
        acc += tok.value;
        idx += 1;
        continue;
      }
      throw new Error(`Unexpected nested tag <${tok.tag}> inside <${tagName}>.`);
    }
    throw new Error(`Unclosed <${tagName}> element in plist XML.`);
  }

  function parseValue() {
    skipWhitespace();
    if (idx >= tokens.length) {
      throw new Error("Unexpected end of plist XML while parsing value.");
    }
    const tok = tokens[idx++];
    if (tok.kind === "self") {
      if (tok.tag === "true") return true;
      if (tok.tag === "false") return false;
      if (tok.tag === "string") return "";
      if (tok.tag === "array") return [];
      if (tok.tag === "dict") return {};
      throw new Error(`Unsupported self-closing plist tag <${tok.tag}/>.`);
    }
    if (tok.kind !== "open") {
      throw new Error(`Unexpected plist token while parsing value: ${JSON.stringify(tok)}`);
    }
    if (tok.tag === "string" || tok.tag === "data" || tok.tag === "date") {
      return readSimpleText(tok.tag);
    }
    if (tok.tag === "integer") {
      const text = readSimpleText("integer").trim();
      const num = Number.parseInt(text, 10);
      if (!Number.isFinite(num)) throw new Error(`Invalid plist integer: ${text}`);
      return num;
    }
    if (tok.tag === "real") {
      const text = readSimpleText("real").trim();
      const num = Number.parseFloat(text);
      if (!Number.isFinite(num)) throw new Error(`Invalid plist real: ${text}`);
      return num;
    }
    if (tok.tag === "array") {
      const arr = [];
      while (true) {
        skipWhitespace();
        if (idx >= tokens.length) throw new Error("Unclosed <array> in plist XML.");
        if (tokens[idx].kind === "close" && tokens[idx].tag === "array") {
          idx += 1;
          return arr;
        }
        arr.push(parseValue());
      }
    }
    if (tok.tag === "dict") {
      const dict = {};
      while (true) {
        skipWhitespace();
        if (idx >= tokens.length) throw new Error("Unclosed <dict> in plist XML.");
        if (tokens[idx].kind === "close" && tokens[idx].tag === "dict") {
          idx += 1;
          return dict;
        }
        const keyTok = tokens[idx++];
        if (keyTok.kind !== "open" || keyTok.tag !== "key") {
          throw new Error(`Expected <key> in plist <dict>, got ${JSON.stringify(keyTok)}`);
        }
        const key = readSimpleText("key");
        dict[key] = parseValue();
      }
    }
    throw new Error(`Unsupported plist element <${tok.tag}>.`);
  }

  const root = parseValue();
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    throw new Error("Expected top-level <dict> in authorizationdb plist.");
  }
  return root;
}

function renderPlistValue(value, indent) {
  const pad = "\t".repeat(indent);
  if (typeof value === "boolean") {
    return `${pad}<${value ? "true" : "false"}/>`;
  }
  if (typeof value === "number") {
    const tag = Number.isInteger(value) ? "integer" : "real";
    return `${pad}<${tag}>${String(value)}</${tag}>`;
  }
  if (typeof value === "string") {
    return `${pad}<string>${escapeXmlEntities(value)}</string>`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return `${pad}<array/>`;
    const inner = value.map((item) => renderPlistValue(item, indent + 1)).join("\n");
    return `${pad}<array>\n${inner}\n${pad}</array>`;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    if (keys.length === 0) return `${pad}<dict/>`;
    const inner = keys
      .map((k) => `${"\t".repeat(indent + 1)}<key>${escapeXmlEntities(k)}</key>\n${renderPlistValue(value[k], indent + 1)}`)
      .join("\n");
    return `${pad}<dict>\n${inner}\n${pad}</dict>`;
  }
  throw new Error(`Unsupported plist value type: ${typeof value}`);
}

export function renderAuthDbPlistXml(dict) {
  if (!dict || typeof dict !== "object" || Array.isArray(dict)) {
    throw new Error("renderAuthDbPlistXml expects a plain object.");
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    renderPlistValue(dict, 0),
    "</plist>",
    "",
  ].join("\n");
}

function normalizeRuleArray(dict) {
  if (!dict || typeof dict !== "object") return [];
  if (Array.isArray(dict.rule)) {
    return dict.rule.map((item) => String(item || "").trim()).filter(Boolean);
  }
  if (typeof dict.rule === "string" && dict.rule.trim()) {
    return [dict.rule.trim()];
  }
  return [];
}

/**
 * Audit a system.login.screensaver plist (XML string or parsed dict) offline.
 */
export function auditScreensaverAuthDb(input, { localMcpRight = LOCALMCP_AUTH_PLUGIN_RIGHT } = {}) {
  const dict = typeof input === "string" ? parseAuthDbPlistXml(input) : input;
  if (!dict || typeof dict !== "object" || Array.isArray(dict)) {
    throw new Error("auditScreensaverAuthDb expects plist XML or a parsed dict.");
  }
  const className = String(dict.class || "");
  const rules = normalizeRuleArray(dict);
  const mechanisms = Array.isArray(dict.mechanisms)
    ? dict.mechanisms.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const kOfN = Number.isInteger(dict["k-of-n"]) ? dict["k-of-n"] : null;
  const hasLoginWindowFallback = rules.includes(SCREENSAVER_FALLBACK_RULE);
  const hasSessionOwnerFallback = rules.includes(SCREENSAVER_OWNER_RULE);
  const hasNativeFallback = hasLoginWindowFallback || hasSessionOwnerFallback;
  const hasLocalMcpRule = rules.includes(localMcpRight);
  const thirdPartyRules = rules.filter(
    (r) => r !== SCREENSAVER_FALLBACK_RULE && r !== SCREENSAVER_OWNER_RULE && r !== localMcpRight
  );

  const warnings = [];
  if (className !== "rule") {
    warnings.push(`Unexpected class '${className || "(missing)"}' for ${SCREENSAVER_AUTH_RIGHT}; expected 'rule'.`);
  }
  if (!hasNativeFallback) {
    warnings.push(
      `Missing native lock-screen fallback ('${SCREENSAVER_FALLBACK_RULE}' or '${SCREENSAVER_OWNER_RULE}'); modifying this database risks local lockout.`
    );
  }
  if (rules.length > 1 && kOfN !== 1) {
    warnings.push(
      `Multiple rules (${rules.length}) configured with k-of-n=${String(kOfN)}; expected k-of-n=1 so native unlock remains reachable.`
    );
  }
  if (thirdPartyRules.length > 0) {
    warnings.push(`Detected existing third-party unlock rule(s): ${thirdPartyRules.join(", ")}.`);
  }

  const lockoutRisk = !hasNativeFallback || (rules.length > 1 && kOfN !== 1);
  return {
    valid: className === "rule" && !lockoutRisk,
    className,
    kOfN,
    rules,
    mechanisms,
    hasLoginWindowFallback,
    hasSessionOwnerFallback,
    hasNativeFallback,
    hasLocalMcpRule,
    thirdPartyRules,
    lockoutRisk,
    warnings,
  };
}

/**
 * Pure offline dry-run planner for evaluating authorizationdb coexistence and rollback.
 * Never mutates the OS authorization database and never produces an unlock-bypassing plugin rule.
 */
export function planScreensaverAuthDbDryRun(
  currentXml,
  {
    rightName = LOCALMCP_AUTH_PLUGIN_RIGHT,
    mechanismName = LOCALMCP_AUTH_PLUGIN_MECHANISM,
    hasDeveloperIdSigning = false,
    hasAppleNotarization = false,
    hasAdminConsent = false,
  } = {}
) {
  const currentDict = typeof currentXml === "string" ? parseAuthDbPlistXml(currentXml) : currentXml;
  const currentAudit = auditScreensaverAuthDb(currentDict, { localMcpRight: rightName });
  const blockers = [];

  if (!hasDeveloperIdSigning) {
    blockers.push({
      code: "NO_DEVELOPER_ID_SIGNING",
      summary: "LocalMCP macOS builds use identity:null and no Developer ID Application certificate is configured.",
      requiredAction: "Provision an Apple Developer ID Application certificate and enable Hardened Runtime signing.",
    });
  }
  if (!hasAppleNotarization) {
    blockers.push({
      code: "NO_APPLE_NOTARIZATION",
      summary: "SecurityAgentHelper / authorizationhost enforce strict code signing and notarization checks on plugins.",
      requiredAction: "Notarize and staple the authorization plugin bundle via Apple notarytool before any real installation.",
    });
  }
  if (!hasAdminConsent) {
    blockers.push({
      code: "REQUIRES_ADMIN_AUTHDB_CONSENT",
      summary: "Installing into /Library/Security/SecurityAgentPlugins and writing system.login.screensaver require explicit administrator privileges.",
      requiredAction: "Obtain explicit local administrator consent; LocalMCP must never modify authorizationdb silently.",
    });
  }
  blockers.push({
    code: "PROTOTYPE_FAIL_CLOSED_DENY_ONLY",
    summary: "The bundled AuthorizationPlugin prototype intentionally returns kAuthorizationResultDeny and never bypasses login.",
    requiredAction: "Keep automaticUnlock=false until a signed, audited, user-enrolled unlock architecture exists.",
  });

  if (currentAudit.lockoutRisk) {
    blockers.push({
      code: "AUTHDB_LOCKOUT_RISK",
      summary: "Current system.login.screensaver rule lacks a safe native fallback or k-of-n=1 policy.",
      requiredAction: "Inspect and restore a valid native system.login.screensaver policy before planning any change.",
    });
  }

  const preservedRules = currentAudit.rules.filter((r) => r !== rightName);
  const nextRules = currentAudit.lockoutRisk ? [...currentAudit.rules] : [rightName, ...preservedRules];

  const proposedSubRight = {
    class: "evaluate-mechanisms",
    comment: "Offline dry-run prototype right (fail-closed deny-only; never grants automatic screen unlock).",
    mechanisms: [mechanismName],
    shared: true,
    tries: 1,
    version: 1,
  };

  const proposedScreensaverDict = currentAudit.lockoutRisk
    ? { ...currentDict }
    : {
        ...currentDict,
        class: "rule",
        "k-of-n": 1,
        rule: nextRules,
      };

  const rollbackDict = {
    ...currentDict,
    class: currentDict.class || "rule",
    rule: preservedRules,
    ...(preservedRules.length > 1 ? { "k-of-n": 1 } : {}),
  };
  if (preservedRules.length <= 1 && !("k-of-n" in currentDict)) {
    delete rollbackDict["k-of-n"];
  }

  return {
    dryRunOnly: true,
    executable: false,
    automaticUnlock: false,
    canInstall: false,
    currentAudit,
    rightName,
    mechanismName,
    preservedRules,
    proposedSubRight,
    proposedSubRightXml: renderAuthDbPlistXml(proposedSubRight),
    proposedScreensaverDict,
    proposedScreensaverXml: renderAuthDbPlistXml(proposedScreensaverDict),
    rollbackDict,
    rollbackXml: renderAuthDbPlistXml(rollbackDict),
    blockers,
    risks: [
      "KEYCHAIN_DESYNC: Programmatic screensaver unlock does not unlock the macOS login keychain with the user's password.",
      "TOUCH_ID_DELAY_OR_STALL: Any blocking IPC inside system.login.screensaver can delay or stall normal Touch ID / password unlock.",
      "CURTAIN_CAPTURE_DIVERGENCE: NSWindow.sharingType=.none behaves differently across full-screen screencapture and ScreenCaptureKit on macOS 15+.",
    ],
  };
}

/**
 * Offline verification that a rollback plist cleanly removes LocalMCP while preserving native and third-party rules.
 */
export function verifyScreensaverAuthDbRollback(
  beforeXml,
  afterXml,
  { rightName = LOCALMCP_AUTH_PLUGIN_RIGHT } = {}
) {
  const beforeAudit = auditScreensaverAuthDb(beforeXml, { localMcpRight: rightName });
  const afterAudit = auditScreensaverAuthDb(afterXml, { localMcpRight: rightName });
  const expectedRules = beforeAudit.rules.filter((r) => r !== rightName);
  const preservedExactOrder =
    expectedRules.length === afterAudit.rules.length &&
    expectedRules.every((rule, idx) => afterAudit.rules[idx] === rule);
  const issues = [];
  if (afterAudit.hasLocalMcpRule) {
    issues.push(`Target right '${rightName}' is still present after rollback.`);
  }
  if (!afterAudit.hasNativeFallback) {
    issues.push("Rollback plist lost native login-window fallback rule.");
  }
  if (afterAudit.lockoutRisk) {
    issues.push("Rollback plist has lockout risk.");
  }
  if (!preservedExactOrder) {
    issues.push(
      `Rule order mismatch after rollback: expected [${expectedRules.join(", ")}], got [${afterAudit.rules.join(", ")}].`
    );
  }
  return {
    ok: issues.length === 0,
    issues,
    expectedRules,
    actualRules: afterAudit.rules,
    beforeAudit,
    afterAudit,
  };
}

export function resolveLocalInputGuardBinary({ binDir = process.env.LOCAL_MCP_BIN_DIR || "", env = process.env } = {}) {
  const explicit = String(env?.LOCAL_MCP_INPUT_GUARD_BIN || "").trim();
  const candidates = [
    explicit,
    binDir ? path.join(binDir, "localmcp-input-guard") : "",
    path.join(PROJECT_ROOT, "tools", "macos-locked-use", "build", "localmcp-input-guard"),
    path.join(PROJECT_ROOT, "bin", "localmcp-input-guard"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "";
}

/**
 * Parse one JSONL event emitted by tools/macos-locked-use/guard/LocalInputGuard.swift.
 */
export function parseGuardEventLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const type = String(parsed.type || "").trim();
  if (!type) return null;
  return {
    type,
    deviceKind: typeof parsed.deviceKind === "string" ? parsed.deviceKind : null,
    synthetic: parsed.synthetic === true,
    reason: typeof parsed.reason === "string" ? parsed.reason : null,
    code: typeof parsed.code === "string" ? parsed.code : null,
    message: typeof parsed.message === "string" ? parsed.message : null,
    dryRun: parsed.dryRun === true,
    ts: Number.isFinite(Number(parsed.ts)) ? Number(parsed.ts) : Date.now(),
    raw: parsed,
  };
}

function validateGuardTtlMs(ttlMs) {
  const value = ttlMs === undefined || ttlMs === null ? DEFAULT_GUARD_TTL_MS : Number(ttlMs);
  if (!Number.isInteger(value) || value < MIN_GUARD_TTL_MS || value > MAX_GUARD_TTL_MS) {
    throw new Error(`ttlMs must be an integer between ${MIN_GUARD_TTL_MS} and ${MAX_GUARD_TTL_MS}.`);
  }
  return value;
}

/**
 * Defensive local physical input monitor and immediate relock state machine.
 * Never unlocks macOS; only monitors for physical input / timeout / parent crash to relock safely.
 */
export function createLocalInputGuardController({
  platform = process.platform,
  binaryPath = "",
  spawnFn = spawn,
  lockFn = null,
  dryRun = false,
  ttlMs = DEFAULT_GUARD_TTL_MS,
  curtain = false,
  onEvent = null,
  onRelock = null,
  nowFn = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const defaultTtlMs = validateGuardTtlMs(ttlMs);
  let state = "idle";
  let activeTurnId = null;
  let armedAt = null;
  let relockedAt = null;
  let relockReason = null;
  let turnAborted = false;
  let activeDryRun = Boolean(dryRun);
  let eventsCount = 0;
  let lastError = null;
  let child = null;
  let rl = null;
  let watchdogTimer = null;
  let relockPromise = null;
  let intentionalStop = false;

  function clearWatchdog() {
    if (watchdogTimer !== null) {
      clearTimer(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function cleanupChild() {
    clearWatchdog();
    const currentRl = rl;
    const currentChild = child;
    rl = null;
    child = null;
    if (currentRl) {
      try {
        currentRl.close();
      } catch {}
    }
    if (currentChild && !currentChild.killed) {
      try {
        currentChild.kill("SIGTERM");
      } catch {}
    }
  }

  async function triggerRelock(reason, { alreadyLockedByNative = false, event = null } = {}) {
    if (!GUARD_RELOCK_REASONS.includes(reason)) {
      reason = "manual_lock";
    }
    if (relockPromise) return await relockPromise;
    if (state === "relocked") {
      return getState();
    }
    state = "relocking";
    turnAborted = reason !== "turn_completed";
    relockReason = reason;
    intentionalStop = true;
    clearWatchdog();

    relockPromise = (async () => {
      try {
        if (!alreadyLockedByNative && !activeDryRun && typeof lockFn === "function") {
          await lockFn({ reason, turnId: activeTurnId, event });
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      } finally {
        cleanupChild();
        state = "relocked";
        relockedAt = nowFn();
        const snapshot = getState();
        if (typeof onRelock === "function") {
          try {
            await onRelock(snapshot, event);
          } catch {}
        }
      }
      return getState();
    })();
    return await relockPromise;
  }

  function getState() {
    return {
      state,
      turnId: activeTurnId,
      armedAt,
      relockedAt,
      relockReason,
      turnAborted,
      dryRun: activeDryRun,
      eventsCount,
      lastError,
      automaticUnlock: false,
    };
  }

  async function arm(options = {}) {
    if (state === "arming" || state === "armed") {
      throw new Error(`LocalInputGuard is already ${state}.`);
    }
    if (platform !== "darwin" && spawnFn === spawn) {
      throw new Error("LocalInputGuard native execution is only supported on macOS (darwin).");
    }
    const effectiveTtlMs = validateGuardTtlMs(options.ttlMs ?? defaultTtlMs);
    const effectiveDryRun = options.dryRun !== undefined ? Boolean(options.dryRun) : Boolean(dryRun);
    const effectiveCurtain = options.curtain !== undefined ? Boolean(options.curtain) : Boolean(curtain);
    const resolvedBin = String(options.binaryPath || binaryPath || "").trim() || resolveLocalInputGuardBinary();
    if (!resolvedBin && spawnFn === spawn) {
      throw new Error(
        "localmcp-input-guard binary not found. Build offline via tools/macos-locked-use/scripts/build-offline.sh on macOS."
      );
    }

    state = "arming";
    activeTurnId = options.turnId ? String(options.turnId) : `turn-${nowFn()}`;
    armedAt = null;
    relockedAt = null;
    relockReason = null;
    turnAborted = false;
    activeDryRun = effectiveDryRun;
    eventsCount = 0;
    lastError = null;
    relockPromise = null;
    intentionalStop = false;

    const argv = ["--mode", "monitor", "--ttl-ms", String(effectiveTtlMs), "--stdin-eof-relock"];
    if (effectiveDryRun) argv.push("--dry-run");
    if (effectiveCurtain) argv.push("--curtain");

    const proc = spawnFn(resolvedBin || "localmcp-input-guard", argv, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child = proc;

    let readyResolved = false;
    let resolveReady;
    let rejectReady;
    const readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    const handleEvent = (ev) => {
      eventsCount += 1;
      if (typeof onEvent === "function") {
        try {
          onEvent(ev);
        } catch {}
      }
      if (ev.type === "ready" && !readyResolved) {
        readyResolved = true;
        state = "armed";
        armedAt = nowFn();
        watchdogTimer = setTimer(() => {
          if (state === "armed") {
            void triggerRelock("ttl_expired");
          }
        }, effectiveTtlMs);
        watchdogTimer?.unref?.();
        resolveReady(getState());
        return;
      }
      if (ev.type === "local_input") {
        if (ev.synthetic) return;
        void triggerRelock("local_physical_input", {
          alreadyLockedByNative: false,
          event: ev,
        });
        return;
      }
      if (ev.type === "relocked") {
        const mappedReason = GUARD_RELOCK_REASONS.includes(ev.reason) ? ev.reason : "local_physical_input";
        void triggerRelock(mappedReason, {
          alreadyLockedByNative: true,
          event: ev,
        });
        return;
      }
      if (ev.type === "error") {
        lastError = ev.message || ev.code || "LocalInputGuard reported an error.";
        if (!readyResolved) {
          readyResolved = true;
          cleanupChild();
          state = "idle";
          rejectReady(new Error(lastError));
        } else if (state === "armed") {
          void triggerRelock("guard_exit_fail_closed", { event: ev });
        }
      }
    };

    if (proc.stdout) {
      rl = readline.createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        const ev = parseGuardEventLine(line);
        if (ev) handleEvent(ev);
      });
      rl.on("error", () => {});
    }

    proc.once("error", (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = msg;
      if (!readyResolved) {
        readyResolved = true;
        cleanupChild();
        state = "idle";
        rejectReady(new Error(msg));
      } else if (!intentionalStop && state === "armed") {
        void triggerRelock("guard_exit_fail_closed");
      }
    });

    proc.once("exit", (code, signal) => {
      if (!readyResolved) {
        readyResolved = true;
        cleanupChild();
        state = "idle";
        rejectReady(new Error(`LocalInputGuard exited before ready (code=${code}, signal=${signal}).`));
        return;
      }
      if (!intentionalStop && state === "armed") {
        lastError = `LocalInputGuard exited unexpectedly (code=${code}, signal=${signal}).`;
        void triggerRelock("guard_exit_fail_closed");
      }
    });

    return await readyPromise;
  }

  async function disarm({ relockOnEnd = false } = {}) {
    if (state === "idle" || state === "disarmed" || state === "relocked") {
      return getState();
    }
    if (relockOnEnd) {
      return await triggerRelock("turn_completed");
    }
    intentionalStop = true;
    cleanupChild();
    state = "disarmed";
    return getState();
  }

  return {
    arm,
    disarm,
    triggerRelock,
    getState,
  };
}

/**
 * Diagnose macOS locked-use readiness while honoring the shared contract:
 * - automaticScreenUnlock is always false (fail-closed)
 * - localInputRelockGuard reports defensive relock readiness independently
 */
export function diagnoseMacLockedUseReadiness({
  platform = process.platform,
  macDesktop = null,
  permissions = {},
  signing = {},
  authDbXml = "",
  guardBinaryPath = "",
} = {}) {
  const normalizedDesktop = normalizeMacDesktopStatus(macDesktop);
  const isDarwin = platform === "darwin";
  const resolvedGuardBin = String(guardBinaryPath || "").trim();
  const hasGuardBinary = Boolean(resolvedGuardBin);
  const inputMonitoringGranted = permissions.inputMonitoring === true;
  const screenRecordingGranted = permissions.screenRecording === true;
  const accessibilityGranted = permissions.accessibility === true;
  const hasDeveloperIdSigning = signing.hasDeveloperIdIdentity === true;
  const hasNotarization = signing.notarized === true;
  const hasAdminConsent = permissions.adminAuthDbConsent === true;

  let authDbAudit = null;
  let authDbParseError = null;
  if (typeof authDbXml === "string" && authDbXml.trim()) {
    try {
      authDbAudit = auditScreensaverAuthDb(authDbXml);
    } catch (err) {
      authDbParseError = err instanceof Error ? err.message : String(err);
    }
  }

  const guardMissing = [];
  if (!isDarwin) {
    guardMissing.push("MACOS_PLATFORM_REQUIRED");
  } else {
    if (!hasGuardBinary) guardMissing.push("GUARD_BINARY_NOT_BUILT");
    if (!inputMonitoringGranted) guardMissing.push("INPUT_MONITORING_PERMISSION_REQUIRED");
  }

  const unlockBlockedBy = [];
  if (!isDarwin) unlockBlockedBy.push("MACOS_PLATFORM_REQUIRED");
  if (!hasDeveloperIdSigning) unlockBlockedBy.push("NO_DEVELOPER_ID_SIGNING");
  if (!hasNotarization) unlockBlockedBy.push("NO_APPLE_NOTARIZATION");
  if (!hasAdminConsent) unlockBlockedBy.push("REQUIRES_ADMIN_AUTHDB_CONSENT");
  unlockBlockedBy.push("PROTOTYPE_FAIL_CLOSED_DENY_ONLY");
  if (authDbAudit?.lockoutRisk) unlockBlockedBy.push("AUTHDB_LOCKOUT_RISK");

  return {
    platform,
    macDesktop: normalizedDesktop,
    errorCode: normalizedDesktop.state === "locked" ? MAC_SCREEN_LOCKED_CODE : null,
    permissions: {
      screenRecording: screenRecordingGranted,
      accessibility: accessibilityGranted,
      inputMonitoring: inputMonitoringGranted,
      adminAuthDbConsent: hasAdminConsent,
    },
    localInputRelockGuard: {
      supported: isDarwin,
      ready: isDarwin && guardMissing.length === 0,
      binaryPath: resolvedGuardBin || null,
      missingRequirements: guardMissing,
      requiresAuthDbMutation: false,
      requiresRoot: false,
    },
    automaticScreenUnlock: {
      supported: false,
      automaticUnlock: false,
      authPluginMode: MAC_LOCKED_USE_POLICY.authPluginMode,
      blockedBy: unlockBlockedBy,
      requiredAuthorizations: [
        "Apple Developer ID Application certificate + Hardened Runtime signing",
        "Apple Notarization for SecurityAgentPlugin bundle",
        "Explicit local macOS administrator consent to install plugin and update system.login.screensaver",
        "macOS Input Monitoring + Screen Recording + Accessibility permissions",
      ],
    },
    authDbAudit,
    ...(authDbParseError ? { authDbParseError } : {}),
  };
}
