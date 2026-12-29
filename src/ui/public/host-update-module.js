/**
 * Controlled-host version detection, one-click update prompt, and loading screen helpers
 * shared across Web Remote Workbench and Android thin shell.
 */

import { getTechnicalDetailsLabel, pickTechnicalDetails, renderReleaseNotesHtml } from "./release-notes.js";
import { escHtml } from "./html-escape.js";

export const UPDATE_SNOOZE_MS = 24 * 60 * 60 * 1000;
export const UPDATE_SUPPRESSION_STORAGE_KEY = "lmcp_update_suppression_v2";

function parseSemverParts(raw) {
  const clean = String(raw || "0.0.0")
    .trim()
    .replace(/^v/i, "")
    .split("+")[0];
  const dashIdx = clean.indexOf("-");
  const coreStr = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
  const preStr = dashIdx >= 0 ? clean.slice(dashIdx + 1) : "";
  const core = coreStr.split(".").map((n) => parseInt(n, 10) || 0);
  const pre = preStr
    ? preStr
        .split(".")
        .map((part) => part.trim())
        .filter(Boolean)
    : [];
  return { core, pre };
}

export function compareSemverSimple(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < 3; i += 1) {
    if ((pa.core[i] || 0) !== (pb.core[i] || 0)) {
      return (pa.core[i] || 0) > (pb.core[i] || 0) ? 1 : -1;
    }
  }
  const aHasPre = pa.pre.length > 0;
  const bHasPre = pb.pre.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === ib) continue;
    const aNum = /^\d+$/.test(ia);
    const bNum = /^\d+$/.test(ib);
    if (aNum && bNum) {
      const na = Number(ia);
      const nb = Number(ib);
      if (na !== nb) return na > nb ? 1 : -1;
      continue;
    }
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

export function cleanVersionString(raw) {
  return String(raw || "")
    .trim()
    .replace(/^v/i, "");
}

export function getHostUpdateVersions(updateStatus, fallbackCurrentVersion = "") {
  const info = updateStatus?.updateInfo || updateStatus || {};
  const currentVersion = cleanVersionString(
    info.currentVersion || updateStatus?.currentVersion || fallbackCurrentVersion || ""
  );
  const latestVersion = cleanVersionString(
    info.latestVersion || updateStatus?.latestVersion || currentVersion || ""
  );
  return { currentVersion, latestVersion };
}

export function hasHostUpdateAvailable(updateStatus, fallbackCurrentVersion = "") {
  if (!updateStatus || typeof updateStatus !== "object") return false;
  const policy = String(updateStatus.policy || updateStatus.updateInfo?.policy || "").trim().toLowerCase();
  if (policy === "disabled") return false;
  const info = updateStatus.updateInfo || updateStatus;
  if (info.killSwitch) return false;
  const { currentVersion, latestVersion } = getHostUpdateVersions(updateStatus, fallbackCurrentVersion);
  if (!currentVersion || !latestVersion) return false;
  if (compareSemverSimple(latestVersion, currentVersion) <= 0) return false;
  if (info.hasUpdate === false) return false;
  const st = String(updateStatus.state || info.state || "").trim().toLowerCase();
  if (st === "disabled") return false;
  return true;
}

export function isHostUpdateInProgress(updateStatus) {
  if (!updateStatus || typeof updateStatus !== "object") return false;
  const info = updateStatus.updateInfo || updateStatus;
  if (String(updateStatus.policy || info.policy || "").trim().toLowerCase() === "disabled") return false;
  const st = String(updateStatus.state || info.state || "").trim().toLowerCase();
  return Boolean(
    info.downloading ||
      info.verifying ||
      info.retrying ||
      info.applying ||
      updateStatus.applying ||
      st === "downloading" ||
      st === "verifying"
  );
}

export function isUpdateCheckStale(updateStatus, nowMs = Date.now(), maxAgeMs = 15 * 60 * 1000) {
  const info = updateStatus?.updateInfo || updateStatus || {};
  const checkedAtRaw = String(info.checkedAt || updateStatus?.checkedAt || "").trim();
  if (!checkedAtRaw) return true;
  const ts = Date.parse(checkedAtRaw);
  if (!Number.isFinite(ts) || ts <= 0) return true;
  return nowMs - ts > Math.max(0, Number(maxAgeMs) || 0);
}

export function formatBytesCompact(bytes) {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num >= 1024 * 1024 * 1024) return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  if (num >= 1024) return `${Math.round(num / 1024)} KB`;
  return `${Math.round(num)} B`;
}

export function formatSpeedCompact(bytesPerSec) {
  const num = Number(bytesPerSec || 0);
  if (!Number.isFinite(num) || num <= 0) return "";
  return `${formatBytesCompact(num)}/s`;
}

export function pickLocalizedHostReleaseNotes(updateStatus, locale = "zh") {
  const info = updateStatus?.updateInfo || updateStatus || {};
  const activeLocale = String(locale || "zh").trim() || "zh";
  const pickI18n = (map, fallback) => {
    if (map && typeof map === "object") {
      const val =
        map[activeLocale] ??
        (activeLocale === "zh-Hant" ? map.zh : undefined) ??
        map[activeLocale.split("-")[0]] ??
        map.en ??
        map.zh;
      if (Array.isArray(val) && val.length > 0) return val;
      if (typeof val === "string" && val.trim()) return val.trim();
    }
    return fallback;
  };
  const summary = String(pickI18n(info.summaryI18n, info.summary) || "").trim();
  const rawNotes = pickI18n(
    info.notesI18n,
    Array.isArray(info.highlights) && info.highlights.length > 0 ? info.highlights : info.notes
  );
  const notes = Array.isArray(rawNotes)
    ? rawNotes
        .map((item) => String(item || "").trim())
        .filter(Boolean)
    : [];
  const dedupNotes = summary
    ? notes.filter((item) => item.toLowerCase() !== summary.toLowerCase())
    : notes;
  const technicalDetails = pickTechnicalDetails(updateStatus);
  return { summary, notes: dedupNotes, technicalDetails };
}

export function resolveHostUpdateStepIndex(phase) {
  switch (String(phase || "").trim().toLowerCase()) {
    case "starting":
    case "checking":
    case "downloading":
    case "verifying":
      return 0;
    case "installing":
      return 1;
    case "restarting":
      return 2;
    case "reconnecting":
      return 3;
    case "completed":
      return 4;
    default:
      return 0;
  }
}

export function normalizeUpdateTargetKey(kind = "host", deviceId = "") {
  const cleanKind = String(kind || "host").trim().toLowerCase();
  if (cleanKind === "android-app" || cleanKind === "app") return "app:android";
  if (cleanKind === "desktop-self" || cleanKind === "desktop") return "desktop:self";
  const cleanDev = String(deviceId || "self").trim() || "self";
  return `host:${cleanDev}`;
}

export function readUpdateSuppressionMap(storage) {
  try {
    const raw = storage?.getItem?.(UPDATE_SUPPRESSION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

export function writeUpdateSuppressionMap(storage, map) {
  try {
    if (!storage?.setItem) return;
    const entries = Object.entries(map && typeof map === "object" ? map : {}).slice(-48);
    storage.setItem(UPDATE_SUPPRESSION_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {}
}

export function getUpdateSuppression(map, targetKey, version, nowMs = Date.now()) {
  const cleanTarget = String(targetKey || "").trim();
  const cleanVer = cleanVersionString(version);
  if (!cleanTarget || !cleanVer || !map || typeof map !== "object") {
    return { suppressed: false, mode: "", untilMs: 0 };
  }
  const entry = map[cleanTarget];
  if (!entry || typeof entry !== "object") {
    return { suppressed: false, mode: "", untilMs: 0 };
  }
  if (cleanVersionString(entry.version) !== cleanVer) {
    return { suppressed: false, mode: "", untilMs: 0 };
  }
  const mode = String(entry.mode || "").trim().toLowerCase();
  if (mode === "skip") {
    return { suppressed: true, mode: "skip", untilMs: 0 };
  }
  if (mode === "snooze") {
    const untilMs = Number(entry.untilMs || 0);
    if (Number.isFinite(untilMs) && nowMs < untilMs) {
      return { suppressed: true, mode: "snooze", untilMs };
    }
  }
  return { suppressed: false, mode: "", untilMs: 0 };
}

export function setUpdateSnooze(map, targetKey, version, nowMs = Date.now(), ttlMs = UPDATE_SNOOZE_MS) {
  const cleanTarget = String(targetKey || "").trim();
  const cleanVer = cleanVersionString(version);
  const next = { ...(map && typeof map === "object" ? map : {}) };
  if (!cleanTarget || !cleanVer) return next;
  next[cleanTarget] = {
    version: cleanVer,
    mode: "snooze",
    untilMs: Number(nowMs || Date.now()) + Math.max(1000, Number(ttlMs) || UPDATE_SNOOZE_MS),
  };
  return next;
}

export function setUpdateSkip(map, targetKey, version) {
  const cleanTarget = String(targetKey || "").trim();
  const cleanVer = cleanVersionString(version);
  const next = { ...(map && typeof map === "object" ? map : {}) };
  if (!cleanTarget || !cleanVer) return next;
  next[cleanTarget] = {
    version: cleanVer,
    mode: "skip",
    untilMs: 0,
  };
  return next;
}

export function clearUpdateSuppression(map, targetKey) {
  const cleanTarget = String(targetKey || "").trim();
  const next = { ...(map && typeof map === "object" ? map : {}) };
  if (cleanTarget) {
    delete next[cleanTarget];
  }
  return next;
}

export function formatUpdateBannerSummary({
  targetLabel = "",
  fromVersion = "",
  toVersion = "",
  sizeBytes = 0,
  fallbackTitle = "Update available",
} = {}) {
  const cleanTarget = String(targetLabel || "").trim();
  const fromVer = cleanVersionString(fromVersion);
  const toVer = cleanVersionString(toVersion);
  const sizeText = formatBytesCompact(sizeBytes);
  const verSpan =
    fromVer && toVer && fromVer !== toVer
      ? `v${fromVer} → v${toVer}`
      : toVer
        ? `v${toVer}`
        : "";
  const body = verSpan || String(fallbackTitle || "Update available").trim();
  const prefix = cleanTarget ? `${cleanTarget} · ` : "";
  return `${prefix}${body}${sizeText ? ` (${sizeText})` : ""}`;
}

export function isAndroidAppUpdateInProgress(appUpdateState) {
  if (!appUpdateState || typeof appUpdateState !== "object") return false;
  const st = String(appUpdateState.status || "idle").trim().toLowerCase();
  if (st === "downloading" || st === "verifying" || st === "permission_required" || st === "installing") {
    return true;
  }
  if (st === "error") {
    const code = String(appUpdateState.errorCode || "").trim().toLowerCase();
    return code === "sha256_mismatch" || code === "download_failed";
  }
  return false;
}

export function hasAndroidAppUpdateAvailable(appUpdateState) {
  if (!appUpdateState || typeof appUpdateState !== "object") return false;
  const st = String(appUpdateState.status || "idle").trim().toLowerCase();
  const latestCode = Number(appUpdateState.latestVersionCode || 0);
  const curCode = Number(appUpdateState.currentVersionCode || 0);
  if (latestCode > 0 && curCode > 0 && latestCode <= curCode) return false;
  if (st === "available" || st === "installing" || st === "permission_required") {
    return latestCode > curCode || Boolean(cleanVersionString(appUpdateState.latestVersionName));
  }
  if (st === "error" && latestCode > curCode) return true;
  return false;
}

export function selectActiveTopUpdateBanner({
  isAndroid = false,
  isDesktopEmbed = false,
  appUpdateState = null,
  hostUpdateStatus = null,
  hostCurrentVersion = "",
  hostDeviceKey = "self",
  hostUpdateFlow = null,
  suppressionMap = null,
  nowMs = Date.now(),
} = {}) {
  if (hostUpdateFlow?.active) return null;
  if (isAndroid && appUpdateState && typeof appUpdateState === "object") {
    if (isAndroidAppUpdateInProgress(appUpdateState)) {
      return "android-app";
    }
    const st = String(appUpdateState.status || "idle").trim().toLowerCase();
    if (st === "available") {
      const nativeSuppressed = Boolean(appUpdateState.dismissed || appUpdateState.skipped || appUpdateState.snoozed);
      const jsSuppressed = getUpdateSuppression(
        suppressionMap,
        normalizeUpdateTargetKey("android-app"),
        appUpdateState.latestVersionName || String(appUpdateState.latestVersionCode || ""),
        nowMs
      ).suppressed;
      if (!nativeSuppressed && !jsSuppressed) {
        return "android-app";
      }
    }
  }
  if (!isDesktopEmbed && hasHostUpdateAvailable(hostUpdateStatus, hostCurrentVersion)) {
    const { latestVersion } = getHostUpdateVersions(hostUpdateStatus, hostCurrentVersion);
    const hostSuppressed = getUpdateSuppression(
      suppressionMap,
      normalizeUpdateTargetKey("host", hostDeviceKey),
      latestVersion,
      nowMs
    ).suppressed;
    if (!hostSuppressed) {
      return "host";
    }
  }
  return null;
}

export function renderHostUpdateBannerMarkup({
  updateStatus = null,
  currentVersion = "",
  deviceName = "",
  deviceId = "",
  suppressed = false,
  flow = null,
  isDesktopEmbed = false,
  copy = {},
  icons = {},
} = {}) {
  if (isDesktopEmbed) return "";
  if (flow?.active) return "";
  if (suppressed) return "";
  if (!hasHostUpdateAvailable(updateStatus, currentVersion)) return "";
  const { currentVersion: fromVer, latestVersion: toVer } = getHostUpdateVersions(updateStatus, currentVersion);
  const info = updateStatus?.updateInfo || updateStatus || {};
  const label = formatUpdateBannerSummary({
    targetLabel: deviceName,
    fromVersion: fromVer,
    toVersion: toVer,
    sizeBytes: info.expectedBytes,
    fallbackTitle: copy.hostUpdatePromptTitle || "Update Available",
  });
  return `
    <div class="host-update-bar" data-host-update-banner="true" role="status" aria-live="polite">
      <button
        type="button"
        class="host-update-bar-main"
        data-action="open-host-update-prompt"
        ${deviceId ? `data-device-id="${escHtml(deviceId)}"` : ""}
      >
        ${icons.download || ""}
        <span class="host-update-bar-text">${escHtml(label)}</span>
      </button>
      <div class="host-update-bar-ops">
        <button
          type="button"
          class="btn btn-gold host-update-bar-cta"
          data-action="start-host-update"
          ${deviceId ? `data-device-id="${escHtml(deviceId)}"` : ""}
        >
          ${escHtml(copy.hostUpdateNowBtn || "Update Now")}
        </button>
        <button
          type="button"
          class="btn btn-icon host-update-bar-close"
          data-action="dismiss-host-update-banner"
          ${deviceId ? `data-device-id="${escHtml(deviceId)}"` : ""}
          aria-label="${escHtml(copy.hostUpdateLaterBtn || "Later")}"
        >${icons.close || ""}</button>
      </div>
    </div>
  `;
}

export function renderHostUpdatePromptModalMarkup({
  open = false,
  targetKind = "host",
  deviceId = "",
  updateStatus = null,
  appUpdateState = null,
  currentVersion = "",
  deviceName = "",
  locale = "zh",
  copy = {},
  icons = {},
} = {}) {
  if (!open) return "";
  const isAppTarget = String(targetKind || "host").trim().toLowerCase() === "android-app";
  let fromVer = "";
  let toVer = "";
  let sizeText = "";
  let channelLabel = "";
  let subText = "";
  let summary = "";
  let notes = [];
  let technicalDetails = [];
  let primaryAction = "start-host-update";

  if (isAppTarget) {
    if (!hasAndroidAppUpdateAvailable(appUpdateState)) return "";
    fromVer = cleanVersionString(appUpdateState?.currentVersionName || currentVersion);
    toVer = cleanVersionString(appUpdateState?.latestVersionName || "");
    sizeText = formatBytesCompact(appUpdateState?.sizeBytes);
    const ch = String(appUpdateState?.channel || "").trim().toLowerCase();
    channelLabel =
      ch === "stable"
        ? copy.appUpdateChannelStable || "Stable"
        : ch === "preview"
          ? copy.appUpdateChannelPreview || "Preview"
          : "";
    subText = copy.appUpdatePromptSub || "A verified update package is ready to download and install on this phone.";
    const picked = pickLocalizedHostReleaseNotes(appUpdateState, locale);
    summary = picked.summary;
    notes = picked.notes;
    technicalDetails = picked.technicalDetails;
    primaryAction = "start-app-update";
  } else {
    if (!hasHostUpdateAvailable(updateStatus, currentVersion)) return "";
    const versions = getHostUpdateVersions(updateStatus, currentVersion);
    fromVer = versions.currentVersion;
    toVer = versions.latestVersion;
    const info = updateStatus?.updateInfo || updateStatus || {};
    sizeText = formatBytesCompact(info.expectedBytes);
    const ch = String(updateStatus?.channel || info.channel || "").trim().toLowerCase();
    channelLabel =
      ch === "stable"
        ? copy.appUpdateChannelStable || "Stable"
        : ch === "preview"
          ? copy.appUpdateChannelPreview || "Preview"
          : "";
    subText = copy.hostUpdatePromptSub || "A newer version is ready on this host. Reconnects automatically after update.";
    const picked = pickLocalizedHostReleaseNotes(updateStatus, locale);
    summary = picked.summary;
    notes = picked.notes;
    technicalDetails = picked.technicalDetails;
    primaryAction = "start-host-update";
  }

  const notesBodyHtml =
    notes.length > 0 || technicalDetails.length > 0
      ? renderReleaseNotesHtml(notes, {
          technicalDetails,
          technicalSummary: getTechnicalDetailsLabel(locale),
          locale,
          classPrefix: "rn",
        })
      : "";
  const notesHtml =
    summary || notesBodyHtml
      ? `<div class="host-update-notes" data-release-notes-scroll="true">
          ${summary ? `<p class="host-update-notes-summary">${escHtml(summary)}</p>` : ""}
          ${notesBodyHtml}
        </div>`
      : "";
  const pillIcon = isAppTarget ? icons.smartphone || icons.laptop || "" : icons.laptop || "";
  const resolvedDeviceName =
    String(deviceName || "").trim() || (isAppTarget ? copy.appUpdateTargetLabel || "This App" : "");
  return `
    <div
      class="modal-backdrop is-host-update-backdrop"
      data-host-update-prompt="true"
      data-update-target-kind="${escHtml(isAppTarget ? "android-app" : "host")}"
      data-action="dismiss-host-update-prompt-backdrop"
    >
      <div class="modal-card host-update-prompt-card" role="dialog" aria-modal="true" aria-labelledby="host-update-prompt-title">
        <div class="modal-head">
          <div class="modal-head-left">
            <span class="modal-tag">[ ${escHtml(copy.hostUpdateTag || "UPDATE")} ]</span>
            <h2 class="modal-title" id="host-update-prompt-title">${escHtml(copy.hostUpdatePromptTitle || "Update Available")}</h2>
          </div>
          <button
            type="button"
            class="btn btn-icon"
            data-action="dismiss-host-update-prompt"
            aria-label="${escHtml(copy.hostUpdateLaterBtn || "Later")}"
          >${icons.close || ""}</button>
        </div>
        <div class="modal-body host-update-prompt-body">
          ${
            resolvedDeviceName
              ? `<div class="host-update-device-pill">${pillIcon}<span class="host-update-device-name">${escHtml(resolvedDeviceName)}</span>${channelLabel ? `<span class="host-update-channel-tag">${escHtml(channelLabel)}</span>` : ""}</div>`
              : ""
          }
          <div class="host-update-ver-row" data-host-update-versions="true">
            ${fromVer ? `<span class="host-update-ver-chip is-old">v${escHtml(fromVer)}</span><span class="host-update-ver-arrow" aria-hidden="true">→</span>` : ""}
            <span class="host-update-ver-chip is-new">v${escHtml(toVer)}</span>
            ${sizeText ? `<span class="host-update-size-chip">${escHtml(sizeText)}</span>` : ""}
          </div>
          <p class="host-update-prompt-sub">${escHtml(subText)}</p>
          ${notesHtml}
        </div>
        <div class="modal-foot host-update-prompt-foot">
          <button
            type="button"
            class="btn host-update-skip-btn"
            data-action="skip-update-version"
            data-target-kind="${escHtml(isAppTarget ? "android-app" : "host")}"
            data-device-id="${escHtml(deviceId)}"
            data-version="${escHtml(toVer)}"
          >
            ${escHtml(copy.hostUpdateSkipBtn || "Skip Version")}
          </button>
          <div class="host-update-prompt-foot-right">
            <button type="button" class="btn host-update-later-btn" data-action="dismiss-host-update-prompt">
              ${escHtml(copy.hostUpdateLaterBtn || "Later")}
            </button>
            <button
              type="button"
              class="btn btn-gold host-update-now-btn"
              data-action="${escHtml(primaryAction)}"
              ${!isAppTarget && deviceId ? `data-device-id="${escHtml(deviceId)}"` : ""}
            >
              ${icons.download || ""}
              <span>${escHtml(copy.hostUpdateNowBtn || "Update Now")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  `;
}

export function renderHostUpdateLoadingOverlayMarkup({
  flow = null,
  copy = {},
  icons = {},
} = {}) {
  if (!flow || !flow.active) return "";
  const phase = String(flow.phase || "starting").toLowerCase();
  const isError = phase === "error";
  const isCompleted = phase === "completed";
  const fromVer = cleanVersionString(flow.fromVersion || "");
  const toVer = cleanVersionString(flow.toVersion || "");
  const pct = Math.max(0, Math.min(100, Math.round(Number(flow.percent || 0))));
  const dlBytes = formatBytesCompact(flow.downloadedBytes);
  const totBytes = formatBytesCompact(flow.totalBytes);
  const speedText = formatSpeedCompact(flow.speedBytesPerSec);

  let stageLabel = copy.hostUpdateStageChecking || "Checking version...";
  let detailText = "";
  let determinate = false;

  if (isCompleted) {
    stageLabel = (copy.hostUpdateStageCompleted || "Updated to v{ver}").replace("{ver}", toVer || fromVer);
    determinate = true;
  } else if (isError) {
    stageLabel = copy.hostUpdateStageFailed || "Update Failed";
  } else if (phase === "downloading") {
    stageLabel =
      pct > 0
        ? (copy.hostUpdateStageDownloadingPct || "Downloading update {pct}%").replace("{pct}", String(pct))
        : copy.hostUpdateStageDownloading || "Downloading update...";
    const parts = [];
    if (dlBytes && totBytes) parts.push(`${dlBytes} / ${totBytes}`);
    else if (dlBytes) parts.push(dlBytes);
    if (speedText) parts.push(speedText);
    detailText = parts.join(" · ");
    determinate = pct > 0;
  } else if (phase === "verifying") {
    stageLabel = copy.hostUpdateStageVerifying || "Verifying package...";
  } else if (phase === "installing") {
    stageLabel = copy.hostUpdateStageInstalling || "Installing update...";
  } else if (phase === "restarting") {
    stageLabel = copy.hostUpdateStageRestarting || "Restarting host...";
  } else if (phase === "reconnecting") {
    stageLabel = copy.hostUpdateStageReconnecting || "Reconnecting to workbench...";
  }

  const titleVer = toVer || fromVer;
  const headingText = isError
    ? copy.hostUpdateStageFailed || "Update Failed"
    : isCompleted
      ? (copy.hostUpdateStageCompleted || "Updated to v{ver}").replace("{ver}", titleVer)
      : titleVer
        ? (copy.hostUpdateLoadingTitle || "Updating to v{ver}").replace("{ver}", titleVer)
        : stageLabel;

  const activeStep = isError ? resolveHostUpdateStepIndex(flow.failedPhase || flow.lastActivePhase || "downloading") : resolveHostUpdateStepIndex(phase);
  const steps = [
    copy.hostUpdateStepDownload || "Download",
    copy.hostUpdateStepInstall || "Install",
    copy.hostUpdateStepRestart || "Restart",
    copy.hostUpdateStepReconnect || "Reconnect",
  ];

  const stepperHtml = `
    <ol class="host-update-steps" aria-label="${escHtml(copy.hostUpdateTag || "UPDATE")}">
      ${steps
        .map((label, idx) => {
          const done = isCompleted || idx < activeStep;
          const active = !isCompleted && !isError && idx === activeStep;
          const failed = isError && idx === activeStep;
          const cls = [
            "host-update-step",
            done ? "is-done" : "",
            active ? "is-active" : "",
            failed ? "is-error" : "",
          ]
            .filter(Boolean)
            .join(" ");
          return `
            <li class="${cls}" data-step-index="${idx}">
              <span class="host-update-step-dot" aria-hidden="true">${done ? icons.check || "" : ""}</span>
              <span class="host-update-step-label">${escHtml(label)}</span>
            </li>
          `;
        })
        .join("")}
    </ol>
  `;

  const visualHtml = isCompleted
    ? `<div class="host-update-orb is-done" aria-hidden="true">${icons.check || ""}</div>`
    : isError
      ? `<div class="host-update-orb is-error" aria-hidden="true">${icons.statusError || icons.close || ""}</div>`
      : `<div class="host-update-orb is-spinning" aria-hidden="true"><span class="host-update-spinner-ring"></span></div>`;

  const progressHtml = isError
    ? ""
    : `<div class="host-update-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100"${determinate || isCompleted ? ` aria-valuenow="${isCompleted ? 100 : pct}"` : ""}>
        <div class="host-update-progress-fill${determinate || isCompleted ? "" : " is-indeterminate"}"${determinate || isCompleted ? ` style="width:${isCompleted ? 100 : pct}%"` : ""}></div>
      </div>`;

  const safeManualUrl = /^https?:\/\//i.test(String(flow.manualFallbackUrl || "").trim())
    ? String(flow.manualFallbackUrl).trim()
    : "";
  const errorBoxHtml = isError
    ? `
      <div class="host-update-error-box" data-host-update-error-reason="true" role="alert">
        <p class="host-update-error-text">${escHtml(flow.error || copy.hostUpdateStageFailed || "Update Failed")}</p>
        ${flow.upgradeCommand ? `<code class="host-update-error-cmd">${escHtml(flow.upgradeCommand)}</code>` : ""}
      </div>
      <div class="host-update-error-actions">
        ${
          flow.retryable !== false
            ? `<button type="button" class="btn btn-gold host-update-retry-btn" data-action="retry-host-update">
                ${icons.refresh || ""}
                <span>${escHtml(copy.hostUpdateRetryBtn || "Retry Update")}</span>
              </button>`
            : safeManualUrl
              ? `<a class="btn btn-gold host-update-retry-btn" href="${escHtml(safeManualUrl)}" target="_blank" rel="noopener noreferrer">
                  ${icons.externalLink || ""}
                  <span>${escHtml(copy.hostUpdateManualLink || "Open Downloads")}</span>
                </a>`
              : ""
        }
        <button type="button" class="btn host-update-back-btn" data-action="close-host-update-overlay">
          ${escHtml(copy.hostUpdateBackBtn || "Back to Workbench")}
        </button>
      </div>
    `
    : "";

  return `
    <div
      class="host-update-overlay${isError ? " is-error" : ""}${isCompleted ? " is-completed" : ""}"
      data-host-update-overlay="true"
      data-host-update-phase="${escHtml(phase)}"
      role="dialog"
      aria-modal="true"
      aria-live="polite"
      aria-labelledby="host-update-overlay-title"
    >
      <div class="host-update-loading-card">
        <div class="host-update-loading-head">
          <span class="modal-tag">[ ${escHtml(copy.hostUpdateTag || "UPDATE")} ]</span>
          ${flow.deviceName ? `<span class="host-update-loading-device">${escHtml(flow.deviceName)}</span>` : ""}
        </div>
        <div class="host-update-loading-center">
          ${visualHtml}
          <h2 class="host-update-loading-title" id="host-update-overlay-title">${escHtml(headingText)}</h2>
          ${
            fromVer && toVer && fromVer !== toVer
              ? `<div class="host-update-ver-row is-compact">
                  <span class="host-update-ver-chip is-old">v${escHtml(fromVer)}</span>
                  <span class="host-update-ver-arrow" aria-hidden="true">→</span>
                  <span class="host-update-ver-chip is-new">v${escHtml(toVer)}</span>
                </div>`
              : ""
          }
          ${!isError && !isCompleted ? `<div class="host-update-stage-text" data-host-update-stage-text="true">${escHtml(stageLabel)}</div>` : ""}
          ${detailText && !isError && !isCompleted ? `<div class="host-update-stage-detail">${escHtml(detailText)}</div>` : ""}
        </div>
        ${progressHtml}
        ${stepperHtml}
        ${errorBoxHtml}
      </div>
    </div>
  `;
}
