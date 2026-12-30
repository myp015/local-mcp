import { escHtml as esc } from "/assets/markdown.js";

const ICON_ATTR =
  'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"';

export const MEDIA_ICONS = {
  image: `<svg width="14" height="14" ${ICON_ATTR}><rect x="3" y="3" width="18" height="18" rx="2"></rect><circle cx="8.5" cy="8.5" r="1.5"></circle><polyline points="21 15 16 10 5 21"></polyline></svg>`,
  video: `<svg width="14" height="14" ${ICON_ATTR}><rect x="2" y="5" width="15" height="14" rx="2"></rect><polygon points="23 7 17 12 23 17 23 7"></polygon></svg>`,
  audio: `<svg width="14" height="14" ${ICON_ATTR}><path d="M9 18V5l12-2v13"></path><circle cx="6" cy="18" r="3"></circle><circle cx="18" cy="16" r="3"></circle></svg>`,
  document: `<svg width="14" height="14" ${ICON_ATTR}><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line></svg>`,
};

const activeImageLoads = new Map();
const imageBlobCache = new Map(); // targetUrl -> { blobUrl, meta }
const MAX_IMAGE_BLOB_CACHE = 8;
const MAX_P2P_MEDIA_BLOB_BYTES = 64 * 1024 * 1024;
let activeMediaPlayerHandle = null;
let activeMediaBlobUrl = "";
let activeMediaFetchCtrl = null;

function getRemoteViewerOrigin() {
  try {
    const rawOrigin =
      typeof globalThis.__lmcpResolveApiOrigin === "function"
        ? String(globalThis.__lmcpResolveApiOrigin() || "").trim().replace(/\/+$/, "")
        : "";
    if (!rawOrigin || !/^https?:\/\//i.test(rawOrigin)) return "";
    if (typeof window !== "undefined" && window.location?.origin && rawOrigin === window.location.origin) {
      return "";
    }
    return rawOrigin;
  } catch {
    return "";
  }
}

function getScopedRemoteAuthOptions(targetUrl) {
  const remoteOrigin = getRemoteViewerOrigin();
  if (!remoteOrigin || !targetUrl) return {};
  try {
    const baseHref =
      typeof window !== "undefined" && window.location?.href ? window.location.href : "http://127.0.0.1/";
    const parsed = new URL(String(targetUrl), baseHref);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return {};
    if (parsed.origin !== remoteOrigin) return {};
  } catch {
    return {};
  }
  const authHeaders =
    typeof globalThis.__lmcpGetMobileAuthHeaders === "function"
      ? globalThis.__lmcpGetMobileAuthHeaders()
      : undefined;
  return authHeaders && typeof authHeaders === "object"
    ? { headers: authHeaders, authOrigin: remoteOrigin }
    : { authOrigin: remoteOrigin };
}

async function importViewerModule(fileName) {
  let verSuffix = "";
  try {
    const v = document.querySelector('meta[name="lmcp-ui-version"]')?.getAttribute("content") || "";
    verSuffix = v ? `?v=${encodeURIComponent(v)}` : "";
  } catch {}
  const candidates = [`/assets/viewers/${fileName}${verSuffix}`];
  const remoteOrigin = getRemoteViewerOrigin();
  if (remoteOrigin) {
    candidates.push(`${remoteOrigin}/assets/viewers/${fileName}`);
  }
  let lastErr = null;
  for (const url of candidates) {
    try {
      return await import(/* @vite-ignore */ url);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Failed to load viewer module: ${fileName}`);
}

function formatDurationSec(seconds) {
  const sec = Number(seconds);
  if (!Number.isFinite(sec) || sec <= 0) return "";
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function disposeWorkspaceMediaPlayer() {
  if (activeMediaFetchCtrl) {
    try {
      activeMediaFetchCtrl.abort();
    } catch {}
    activeMediaFetchCtrl = null;
  }
  if (activeMediaPlayerHandle) {
    try {
      activeMediaPlayerHandle.destroy?.();
    } catch {}
    activeMediaPlayerHandle = null;
  }
  if (activeMediaBlobUrl) {
    try {
      URL.revokeObjectURL(activeMediaBlobUrl);
    } catch {}
    activeMediaBlobUrl = "";
  }
}

export function clearWorkspaceImageBlobCache() {
  for (const entry of imageBlobCache.values()) {
    if (entry?.blobUrl) {
      try {
        URL.revokeObjectURL(entry.blobUrl);
      } catch {}
    }
  }
  imageBlobCache.clear();
}

function getCachedImageBlob(targetUrl) {
  if (!targetUrl || !imageBlobCache.has(targetUrl)) return null;
  const entry = imageBlobCache.get(targetUrl);
  imageBlobCache.delete(targetUrl);
  imageBlobCache.set(targetUrl, entry);
  return entry;
}

function putCachedImageBlob(targetUrl, entry) {
  if (!targetUrl || !entry?.blobUrl) return;
  if (imageBlobCache.has(targetUrl)) {
    const prev = imageBlobCache.get(targetUrl);
    if (prev?.blobUrl && prev.blobUrl !== entry.blobUrl) {
      try {
        URL.revokeObjectURL(prev.blobUrl);
      } catch {}
    }
    imageBlobCache.delete(targetUrl);
  }
  imageBlobCache.set(targetUrl, entry);
  while (imageBlobCache.size > MAX_IMAGE_BLOB_CACHE) {
    const oldestKey = imageBlobCache.keys().next().value;
    if (!oldestKey) break;
    const evicted = imageBlobCache.get(oldestKey);
    imageBlobCache.delete(oldestKey);
    if (evicted?.blobUrl) {
      try {
        URL.revokeObjectURL(evicted.blobUrl);
      } catch {}
    }
  }
}

function formatShortType(mime, fileName) {
  const m = String(mime || "").toLowerCase();
  if (m === "image/png") return "PNG";
  if (m === "image/jpeg" || m === "image/jpg") return "JPG";
  if (m === "image/webp") return "WEBP";
  if (m === "image/gif") return "GIF";
  if (m === "image/svg+xml") return "SVG";
  if (m === "image/bmp") return "BMP";
  if (m === "image/x-icon") return "ICO";
  const dot = String(fileName || "").lastIndexOf(".");
  if (dot >= 0 && dot < String(fileName).length - 1) {
    return String(fileName).slice(dot + 1).toUpperCase();
  }
  return "IMG";
}

function formatTemplate(tpl, vars) {
  let out = String(tpl || "");
  for (const [k, v] of Object.entries(vars || {})) {
    out = out.replaceAll(`{${k}}`, String(v ?? ""));
  }
  return out;
}

/**
 * Resolve an appropriate icon for a workspace file-list entry.
 */
export function renderWorkspaceEntryIcon(ent, defaultIcons) {
  if (ent.kind === "dir") return defaultIcons.folder;
  if (ent.mediaKind === "image") return MEDIA_ICONS.image;
  if (ent.mediaKind === "video" || ent.mediaKind === "unsupported_media") return MEDIA_ICONS.video;
  if (ent.mediaKind === "audio") return MEDIA_ICONS.audio;
  if (ent.mediaKind === "document") return MEDIA_ICONS.document;
  return defaultIcons.fileRead;
}

/**
 * Release all cached object URLs and cancel any pending media fetches.
 */
export function disposeWorkspaceMediaState(file, { clearCache = false } = {}) {
  disposeWorkspaceMediaPlayer();
  for (const ctrl of activeImageLoads.values()) {
    try {
      ctrl.abort();
    } catch {}
  }
  activeImageLoads.clear();

  if (clearCache) {
    clearWorkspaceImageBlobCache();
  }
  if (file?.mediaState) {
    const ms = file.mediaState;
    for (const url of [ms.previewBlobUrl, ms.rawBlobUrl]) {
      if (!url) continue;
      let stillCached = false;
      for (const cached of imageBlobCache.values()) {
        if (cached?.blobUrl === url) {
          stillCached = true;
          break;
        }
      }
      if (!stillCached) {
        try {
          URL.revokeObjectURL(url);
        } catch {}
      }
    }
    ms.loading = false;
  }
}

/**
 * Initialize media preview state for an opened file and kick off image fetch if needed.
 */
export function initWorkspaceMediaPreview(file, { onUpdate, preferOriginal = false } = {}) {
  disposeWorkspaceMediaState(null);
  if (!file) return;
  if (file.kind === "image") {
    const p2pFetch = typeof globalThis.__lmcpP2pFetch === "function" ? globalThis.__lmcpP2pFetch : null;
    const mobileFetch = typeof globalThis.__lmcpMobileFetch === "function" ? globalThis.__lmcpMobileFetch : null;
    const useOriginal = Boolean(preferOriginal && file.rawUrl);
    const initialMode = useOriginal ? "raw" : "preview";
    const directUrl = useOriginal ? file.rawUrl : file.previewUrl;
    const canDirectImg = Boolean(!p2pFetch && !mobileFetch && (useOriginal || !file.willTranscodePreview) && directUrl);
    file.mediaState = {
      mode: initialMode,
      preferOriginal: useOriginal,
      loading: !canDirectImg,
      error: "",
      previewBlobUrl: "",
      rawBlobUrl: "",
      previewFormat: !useOriginal && canDirectImg ? formatShortType(file.mime, file.name).toLowerCase() : "",
      previewSize: !useOriginal && canDirectImg ? Number(file.size || 0) : 0,
      originalSize: Number(file.size || 0),
      originalType: String(file.mime || ""),
      previewWidth: 0,
      previewHeight: 0,
      originalWidth: 0,
      originalHeight: 0,
      cacheStatus: canDirectImg ? "DIRECT" : "",
    };
    if (canDirectImg) {
      onUpdate?.();
    } else {
      void fetchImageChannel(file, initialMode, { onUpdate });
    }
  } else if (file.kind === "video" || file.kind === "audio") {
    const prepareFn =
      typeof globalThis.__lmcpPrepareMediaStreamUrl === "function"
        ? globalThis.__lmcpPrepareMediaStreamUrl
        : null;
    const prepared = prepareFn && file.streamUrl ? prepareFn(file.streamUrl) : null;
    if (prepared && typeof prepared.then === "function") {
      file.mediaState = {
        playbackError: false,
        loading: true,
        resolvedStreamUrl: "",
        ticketRetried: false,
        transcodeActive: false,
        playbackRate: 1,
        loop: false,
      };
      prepared
        .then((nextUrl) => {
          if (!file.mediaState) return;
          file.mediaState.loading = false;
          file.mediaState.resolvedStreamUrl = typeof nextUrl === "string" ? nextUrl : "";
          onUpdate?.();
        })
        .catch(() => {
          if (!file.mediaState) return;
          file.mediaState.loading = false;
          file.mediaState.resolvedStreamUrl = "";
          onUpdate?.();
        });
    } else {
      file.mediaState = {
        playbackError: false,
        loading: false,
        resolvedStreamUrl: typeof prepared === "string" ? prepared : "",
        ticketRetried: false,
        transcodeActive: false,
        playbackRate: 1,
        loop: false,
      };
    }
  }
}

/**
 * Fetch either the lightweight preview channel or the original raw image channel.
 */
export async function fetchImageChannel(file, mode, { onUpdate } = {}) {
  if (!file || file.kind !== "image") return;
  const ms = file.mediaState || {};
  file.mediaState = ms;
  ms.mode = mode === "raw" ? "raw" : "preview";
  ms.error = "";

  const existingUrl = ms.mode === "raw" ? ms.rawBlobUrl : ms.previewBlobUrl;
  if (existingUrl) {
    ms.loading = false;
    onUpdate?.();
    return;
  }

  const targetUrl = ms.mode === "raw" ? file.rawUrl || file.previewUrl : file.previewUrl;
  if (!targetUrl) {
    ms.loading = false;
    ms.error = "Missing preview URL";
    onUpdate?.();
    return;
  }

  const cached = getCachedImageBlob(targetUrl);
  if (cached?.blobUrl) {
    const meta = cached.meta || {};
    if (meta.originalSize > 0) ms.originalSize = meta.originalSize;
    if (meta.originalType) ms.originalType = meta.originalType;
    if (ms.mode === "preview") {
      ms.previewBlobUrl = cached.blobUrl;
      ms.previewFormat = meta.previewFormat || ms.previewFormat;
      if (meta.previewSize > 0) ms.previewSize = meta.previewSize;
      if (meta.previewWidth > 0 && meta.previewHeight > 0) {
        ms.previewWidth = meta.previewWidth;
        ms.previewHeight = meta.previewHeight;
      }
      if (meta.originalWidth > 0 && meta.originalHeight > 0) {
        ms.originalWidth = meta.originalWidth;
        ms.originalHeight = meta.originalHeight;
      }
      ms.cacheStatus = "MEM";
    } else {
      ms.rawBlobUrl = cached.blobUrl;
    }
    ms.loading = false;
    ms.error = "";
    onUpdate?.();
    return;
  }

  const reqKey = `${file.path}:${ms.mode}`;
  if (activeImageLoads.has(reqKey)) return;

  const ctrl = new AbortController();
  activeImageLoads.set(reqKey, ctrl);
  ms.loading = true;
  onUpdate?.();

  try {
    const p2pFetch = typeof globalThis.__lmcpP2pFetch === "function" ? globalThis.__lmcpP2pFetch : null;
    const mobileFetch = typeof globalThis.__lmcpMobileFetch === "function" ? globalThis.__lmcpMobileFetch : null;
    const fetchImpl = p2pFetch || mobileFetch;
    const res = fetchImpl
      ? await fetchImpl(targetUrl, { signal: ctrl.signal })
      : await fetch(targetUrl, {
          credentials: "same-origin",
          signal: ctrl.signal,
        });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const origSizeHdr = Number(res.headers.get("x-original-size") || 0);
    const origTypeHdr = String(res.headers.get("x-original-type") || "");
    const previewFmtHdr = String(res.headers.get("x-preview-format") || "").toLowerCase();
    const previewSizeHdr = Number(res.headers.get("x-preview-size") || 0);
    const pwHdr = Number(res.headers.get("x-preview-width") || 0);
    const phHdr = Number(res.headers.get("x-preview-height") || 0);
    const owHdr = Number(res.headers.get("x-original-width") || 0);
    const ohHdr = Number(res.headers.get("x-original-height") || 0);
    const cacheHdr = String(res.headers.get("x-cache-status") || "");

    const blob = await res.blob();
    if (ctrl.signal.aborted) return;

    const blobUrl = URL.createObjectURL(blob);

    if (origSizeHdr > 0) ms.originalSize = origSizeHdr;
    if (origTypeHdr) ms.originalType = origTypeHdr;
    if (ms.mode === "preview") {
      ms.previewBlobUrl = blobUrl;
      ms.previewFormat = previewFmtHdr || formatShortType(blob.type || file.mime, file.name).toLowerCase();
      ms.previewSize = previewSizeHdr > 0 ? previewSizeHdr : blob.size;
      if (pwHdr > 0 && phHdr > 0) {
        ms.previewWidth = pwHdr;
        ms.previewHeight = phHdr;
      }
      if (owHdr > 0 && ohHdr > 0) {
        ms.originalWidth = owHdr;
        ms.originalHeight = ohHdr;
      }
      ms.cacheStatus = cacheHdr;
    } else {
      ms.rawBlobUrl = blobUrl;
      if (origSizeHdr <= 0 && blob.size > 0) ms.originalSize = blob.size;
    }
    putCachedImageBlob(targetUrl, {
      blobUrl,
      meta: {
        originalSize: ms.originalSize,
        originalType: ms.originalType,
        previewFormat: ms.previewFormat,
        previewSize: ms.previewSize,
        previewWidth: ms.previewWidth,
        previewHeight: ms.previewHeight,
        originalWidth: ms.originalWidth,
        originalHeight: ms.originalHeight,
      },
    });
    ms.loading = false;
    ms.error = "";
    onUpdate?.();
  } catch (err) {
    if (ctrl.signal.aborted) return;
    ms.loading = false;
    ms.error = err?.message || "Failed to load image";
    onUpdate?.();
  } finally {
    activeImageLoads.delete(reqKey);
  }
}

/**
 * Toggle between WebP preview and full original image.
 */
export function toggleImagePreviewChannel(file, { onUpdate } = {}) {
  if (!file || file.kind !== "image" || !file.mediaState) return;
  const nextMode = file.mediaState.mode === "raw" ? "preview" : "raw";
  void fetchImageChannel(file, nextMode, { onUpdate });
}

/**
 * Compute compact header metadata and controls for media previews (single-row IDE header).
 */
export function getWorkspaceMediaHeaderMeta(file, { wb, formatBytes }) {
  if (!file) return null;
  const resolveUrl = typeof globalThis.__lmcpResolveApiUrl === "function" ? globalThis.__lmcpResolveApiUrl : (u) => u;
  const downloadUrl = resolveUrl(file.downloadUrl);

  if (file.kind === "image") {
    const ms = file.mediaState || {};
    const mode = ms.mode === "raw" ? "raw" : "preview";
    const origFmt = formatShortType(ms.originalType || file.mime, file.name);
    const origSize = formatBytes(ms.originalSize || file.size || 0);
    const previewSizeNum = Number(ms.previewSize || 0);
    const previewSize = previewSizeNum > 0 ? formatBytes(previewSizeNum) : "";
    const isWebpPreview = ms.previewFormat === "webp";
    const preferOriginal = Boolean(ms.preferOriginal);
    const canToggleRaw = Boolean(!preferOriginal && file.rawUrl && (isWebpPreview || file.willTranscodePreview || mode === "raw"));

    let fullSummary = `${origFmt} · ${origSize}`;
    let compactBadge = `${origFmt} · ${origSize}`;
    if (mode === "preview" && isWebpPreview && previewSize) {
      fullSummary = formatTemplate(
        wb.filesPreviewWebpLabel || "WebP {previewSize} · Original {origFmt} {origSize}",
        { previewSize, origFmt, origSize }
      );
      if (ms.previewWidth > 0 && ms.previewHeight > 0) {
        fullSummary += ` (${ms.previewWidth}x${ms.previewHeight})`;
      }
      compactBadge = `WEBP · ${previewSize}`;
    } else if (mode === "raw" && !preferOriginal) {
      fullSummary = formatTemplate(wb.filesOriginalLabel || "Original {origFmt} {origSize}", {
        origFmt,
        origSize,
      });
      if (ms.originalWidth > 0 && ms.originalHeight > 0) {
        fullSummary += ` (${ms.originalWidth}x${ms.originalHeight})`;
      }
    }

    return {
      compactBadge,
      fullSummary,
      canToggleRaw,
      mode,
      loading: Boolean(ms.loading),
      downloadUrl,
      downloadLabel: wb.filesDownloadOriginal || wb.filesDownload || "Download Original",
      toggleLabel:
        mode === "raw"
          ? wb.filesViewPreview || "WebP Preview"
          : wb.filesViewOriginal || "View Original",
    };
  }

  if (file.kind === "video" || file.kind === "audio") {
    const extFmt = formatShortType(file.mime, file.name);
    const sizeText = formatBytes(file.size || 0);
    const badge = `${extFmt} · ${sizeText}`;
    return {
      compactBadge: badge,
      fullSummary: badge,
      canToggleRaw: false,
      mode: "stream",
      loading: false,
      downloadUrl,
      downloadLabel: wb.filesDownload || wb.filesDownloadOriginal || "Download File",
      toggleLabel: "",
    };
  }

  return null;
}

/**
 * Render the body and comparison toolbar for image, video, audio, or unsupported media files.
 */
export function renderWorkspaceMediaBody(file, { wb, icons, formatBytes, hideBar = false }) {
  if (!file) return "";
  const resolveUrl = typeof globalThis.__lmcpResolveApiUrl === "function" ? globalThis.__lmcpResolveApiUrl : (u) => u;
  const downloadUrl = resolveUrl(file.downloadUrl);
  const streamUrl = resolveUrl(file.streamUrl);
  const previewUrl = resolveUrl(file.previewUrl);
  const rawUrl = resolveUrl(file.rawUrl);

  if (file.kind === "image") {
    const ms = file.mediaState || {};
    const mode = ms.mode === "raw" ? "raw" : "preview";
    const meta = getWorkspaceMediaHeaderMeta(file, { wb, formatBytes });
    const summaryText = meta?.fullSummary || "";
    const canToggleRaw = Boolean(meta?.canToggleRaw);

    const activeSrc = mode === "raw" ? ms.rawBlobUrl : ms.previewBlobUrl;
    const loadingText =
      mode === "raw"
        ? wb.filesRawLoading || "Loading original..."
        : wb.filesImageLoading || "Loading preview...";

    let stageHtml = "";
    if (ms.loading && !activeSrc) {
      stageHtml = `
        <div class="skel-wb-media-stage" aria-busy="true" aria-label="${esc(loadingText)}">
          <div class="lmcp-skel skel-wb-media-box"></div>
          <div class="skel-wb-media-caption">${esc(loadingText)}</div>
        </div>
      `;
    } else if (ms.error && !activeSrc) {
      stageHtml = `
        <div class="wb-download-card" style="width:100%;max-width:440px;">
          <div style="font-weight:600;word-break:break-all;">${esc(file.name)}</div>
          <div class="field-hint">${esc(ms.error)}</div>
          <div>
            <a class="btn btn-gold" href="${esc(downloadUrl)}" download="${esc(file.name)}" data-download-name="${esc(file.name)}" data-download-mime="${esc(file.mime || "")}">
              ${icons.download}
              <span>${esc(wb.filesDownloadOriginal || wb.filesDownload || "Download Original")}</span>
            </a>
          </div>
        </div>
      `;
    } else {
      const imgSrc = activeSrc || (mode === "raw" ? rawUrl : previewUrl);
      stageHtml = `
        <div class="wb-image-checker" data-img-state="loading">
          <img src="${esc(imgSrc)}" alt="${esc(file.name)}" decoding="async" data-img-state="loading" />
        </div>
      `;
    }

    const mediaBarHtml = hideBar
      ? ""
      : `
      <div class="wb-media-bar" id="wb-media-bar">
        <span class="wb-media-stats">${esc(summaryText)}</span>
        <div class="wb-media-actions">
          ${
            canToggleRaw
              ? `<button type="button" class="btn btn-compact${mode === "raw" ? " btn-gold" : ""}" data-action="file-toggle-raw" ${ms.loading ? "disabled" : ""}>${esc(mode === "raw" ? wb.filesViewPreview || "WebP Preview" : wb.filesViewOriginal || "View Original")}</button>`
              : ""
          }
          <a class="btn btn-compact" href="${esc(downloadUrl)}" download="${esc(file.name)}" data-download-name="${esc(file.name)}" data-download-mime="${esc(file.mime || "")}">
            ${icons.download}
            <span>${esc(wb.filesDownloadOriginal || wb.filesDownload || "Download Original")}</span>
          </a>
        </div>
      </div>
    `;

    return `
      ${mediaBarHtml}
      <div class="wb-image-wrap" id="wb-media-stage">
        ${stageHtml}
      </div>
    `;
  }

  const isTranscodeMedia =
    file.kind === "download" &&
    file.reason === "unsupported_media" &&
    Boolean(file.mediaState?.transcodeActive && file.transcodeUrl);
  const effectiveMediaKind = isTranscodeMedia
    ? file.transcodeKind === "audio"
      ? "audio"
      : "video"
    : file.kind;

  if (effectiveMediaKind === "video" || effectiveMediaKind === "audio") {
    const extFmt = String(file.mediaFormat || formatShortType(file.mime, file.name)).toUpperCase();
    const sizeText = formatBytes(file.size || 0);
    const ms = file.mediaState || {};
    const downloadLabel = wb.filesDownload || wb.filesDownloadOriginal || "Download File";
    const engine = ms.transcodeActive ? "transcode" : String(file.playerEngine || "native");
    const effectiveStreamUrl = ms.resolvedStreamUrl || streamUrl;
    const activeStreamUrl = ms.transcodeActive
      ? ms.resolvedTranscodeUrl || resolveUrl(file.transcodeUrl)
      : effectiveStreamUrl;
    const isMobileCrossOrigin = typeof globalThis.__lmcpIsMobileBridge === "function" && globalThis.__lmcpIsMobileBridge();
    const hasPreparedTicket = Boolean(ms.resolvedStreamUrl && /[?&]mt=/.test(ms.resolvedStreamUrl));
    const useDirectSrc = engine === "native" && (!isMobileCrossOrigin || hasPreparedTicket);
    const rateVal = Number(ms.playbackRate || 1);
    const isLoop = Boolean(ms.loop);
    const rates = [0.5, 0.75, 1, 1.25, 1.5, 2];

    const dlAttrs = `href="${esc(downloadUrl)}" download="${esc(file.name)}" data-download-name="${esc(file.name)}" data-download-mime="${esc(file.mime || "")}"`;

    if (ms.loading) {
      const mediaBarHtml = hideBar
        ? ""
        : `
        <div class="wb-media-bar" id="wb-media-bar">
          <span class="wb-media-stats">${esc(`${extFmt} · ${sizeText}`)}</span>
          <div class="wb-media-actions">
            <a class="btn btn-compact" ${dlAttrs}>
              ${icons.download}
              <span>${esc(downloadLabel)}</span>
            </a>
          </div>
        </div>
      `;
      return `
        ${mediaBarHtml}
        <div class="wb-media-stage" id="wb-media-stage" aria-busy="true">
          <div class="skel-wb-media-stage">
            <div class="lmcp-skel skel-wb-media-box"></div>
            <div class="skel-wb-media-caption">${esc(wb.filesMediaLoading || wb.loading || "Loading...")}</div>
          </div>
        </div>
      `;
    }

    if (ms.playbackError) {
      const errBarHtml = hideBar
        ? ""
        : `
        <div class="wb-media-bar" id="wb-media-bar">
          <span class="wb-media-stats">${esc(`${extFmt} · ${sizeText}`)}</span>
          <div class="wb-media-actions">
            <a class="btn btn-gold btn-compact" ${dlAttrs}>
              ${icons.download}
              <span>${esc(downloadLabel)}</span>
            </a>
          </div>
        </div>
      `;
      return `
        ${errBarHtml}
        <div class="wb-scroll">
          <div class="wb-download-card">
            <div style="font-weight:600;word-break:break-all;">${esc(file.name)}</div>
            <div class="wb-file-meta">${esc(`${extFmt} · ${sizeText}`)}</div>
            <div class="field-hint">${esc(wb.filesMediaPlaybackError || "Browser playback failed; download the original file instead.")}</div>
            <div class="wb-download-card-actions">
              <button type="button" class="btn btn-compact" data-action="file-menu-open-os" data-path="${esc(file.path)}" data-name="${esc(file.name)}">
                <span>${esc(wb.fileActionOpenOs || "Open with Default App")}</span>
              </button>
              <a class="btn btn-gold btn-compact" ${dlAttrs}>
                ${icons.download}
                <span>${esc(downloadLabel)}</span>
              </a>
            </div>
          </div>
        </div>
      `;
    }

    const controlsStripHtml = `
      <div class="wb-media-controls-strip">
        <span class="wb-file-meta" id="wb-media-live-meta">${esc(`${extFmt} · ${sizeText}`)}${
          ms.transcodeActive ? ` · ${esc(wb.mediaTranscodeBadge || "Compat Stream")}` : ""
        }</span>
        <div class="wb-media-controls-right">
          <select class="wb-media-speed-select" data-media-ctrl="speed" aria-label="${esc(wb.mediaSpeed || "Playback speed")}">
            ${rates
              .map((r) => `<option value="${r}"${Math.abs(rateVal - r) < 0.01 ? " selected" : ""}>${r}x</option>`)
              .join("")}
          </select>
          <button type="button" class="btn btn-compact${isLoop ? " is-active" : ""}" data-media-ctrl="loop" aria-pressed="${isLoop ? "true" : "false"}">${esc(wb.mediaLoop || "Loop")}</button>
          ${
            effectiveMediaKind === "video"
              ? `<button type="button" class="btn btn-compact" data-media-ctrl="pip">${esc(wb.mediaPip || "PiP")}</button>`
              : ""
          }
        </div>
      </div>
    `;

    const srcAttr = useDirectSrc && activeStreamUrl ? ` src="${esc(activeStreamUrl)}"` : "";
    const playerHtml =
      effectiveMediaKind === "video"
        ? `
          <div class="wb-media-stage" id="wb-media-stage" data-media-engine="${esc(engine)}" data-media-url="${esc(activeStreamUrl)}">
            <video
              class="wb-video-player"
              controls
              preload="metadata"
              playsinline
              webkit-playsinline
              ${isLoop ? "loop" : ""}
              ${srcAttr}
              data-media-player="video"
            ></video>
            ${controlsStripHtml}
          </div>
        `
        : `
          <div class="wb-media-stage" id="wb-media-stage" data-media-engine="${esc(engine)}" data-media-url="${esc(activeStreamUrl)}">
            <div class="wb-audio-card">
              <div class="wb-audio-header">
                <span class="wb-audio-icon">${MEDIA_ICONS.audio}</span>
                <div class="wb-audio-meta">
                  <div class="wb-audio-title">${esc(file.name)}</div>
                  <div class="wb-file-meta">${esc(`${extFmt} · ${sizeText}`)}</div>
                </div>
              </div>
              <audio
                class="wb-audio-player"
                controls
                preload="metadata"
                ${isLoop ? "loop" : ""}
                ${srcAttr}
                data-media-player="audio"
              ></audio>
              ${controlsStripHtml}
            </div>
          </div>
        `;

    const mediaBarHtml = hideBar
      ? ""
      : `
      <div class="wb-media-bar" id="wb-media-bar">
        <span class="wb-media-stats">${esc(`${extFmt} · ${sizeText}`)}</span>
        <div class="wb-media-actions">
          <a class="btn btn-compact" ${dlAttrs}>
            ${icons.download}
            <span>${esc(downloadLabel)}</span>
          </a>
        </div>
      </div>
    `;

    return `
      ${mediaBarHtml}
      ${playerHtml}
    `;
  }

  return "";
}

/**
 * Attach MSE/HLS/P2P/transcode playback and interactive controls to a rendered media stage.
 */
export async function mountWorkspaceMediaPlayer(stageEl, file, { wb = {}, onError } = {}) {
  if (!stageEl || !file) return;
  const mediaEl = stageEl.querySelector("[data-media-player]");
  if (!mediaEl || mediaEl.dataset.mediaMounted === "1") return;
  mediaEl.dataset.mediaMounted = "1";

  disposeWorkspaceMediaPlayer();

  const ms = file.mediaState || (file.mediaState = {});
  const engine = stageEl.dataset.mediaEngine || "native";
  const targetUrl = stageEl.dataset.mediaUrl || "";
  const speedEl = stageEl.querySelector('[data-media-ctrl="speed"]');
  const loopBtn = stageEl.querySelector('[data-media-ctrl="loop"]');
  const pipBtn = stageEl.querySelector('[data-media-ctrl="pip"]');
  const liveMetaEl = stageEl.querySelector("#wb-media-live-meta");

  if (Number(ms.playbackRate) > 0) {
    try {
      mediaEl.playbackRate = Number(ms.playbackRate);
    } catch {}
  }

  if (speedEl) {
    speedEl.addEventListener("change", () => {
      const rate = Number(speedEl.value || 1);
      if (Number.isFinite(rate) && rate > 0) {
        ms.playbackRate = rate;
        mediaEl.playbackRate = rate;
      }
    });
  }

  if (loopBtn) {
    loopBtn.addEventListener("click", () => {
      const next = !mediaEl.loop;
      mediaEl.loop = next;
      ms.loop = next;
      loopBtn.classList.toggle("is-active", next);
      loopBtn.setAttribute("aria-pressed", next ? "true" : "false");
    });
  }

  if (pipBtn) {
    const canPip =
      mediaEl instanceof HTMLVideoElement &&
      typeof document.pictureInPictureEnabled === "boolean" &&
      document.pictureInPictureEnabled &&
      typeof mediaEl.requestPictureInPicture === "function";
    if (!canPip) {
      pipBtn.hidden = true;
    } else {
      pipBtn.addEventListener("click", async () => {
        try {
          if (document.pictureInPictureElement === mediaEl) {
            await document.exitPictureInPicture();
          } else {
            await mediaEl.requestPictureInPicture();
          }
        } catch {}
      });
    }
  }

  mediaEl.addEventListener("loadedmetadata", () => {
    if (!liveMetaEl) return;
    const parts = [];
    if (mediaEl instanceof HTMLVideoElement && mediaEl.videoWidth > 0 && mediaEl.videoHeight > 0) {
      parts.push(`${mediaEl.videoWidth}x${mediaEl.videoHeight}`);
    }
    const dur = formatDurationSec(mediaEl.duration);
    if (dur) parts.push(dur);
    if (ms.transcodeActive) {
      parts.push(wb.mediaTranscodeBadge || "Compat Stream");
    }
    if (parts.length > 0) {
      liveMetaEl.textContent = parts.join(" · ");
    }
  });

  const handleEngineError = () => {
    onError?.();
  };

  if (engine === "transcode" && targetUrl) {
    mediaEl.src = targetUrl;
    return;
  }

  if ((engine === "mpegts-flv" || engine === "mpegts-ts") && targetUrl) {
    try {
      const mod = await importViewerModule("mpegts-player.js");
      if (!mediaEl.isConnected) return;
      activeMediaPlayerHandle = mod.attachMpegtsPlayer(mediaEl, {
        url: targetUrl,
        type: engine === "mpegts-flv" ? "flv" : "mpegts",
        ...getScopedRemoteAuthOptions(targetUrl),
        onError: handleEngineError,
      });
    } catch {
      handleEngineError();
    }
    return;
  }

  if (engine === "hls" && targetUrl) {
    try {
      const mod = await importViewerModule("hls-player.js");
      if (!mediaEl.isConnected) return;
      activeMediaPlayerHandle = mod.attachHlsPlayer(mediaEl, {
        url: targetUrl,
        ...getScopedRemoteAuthOptions(targetUrl),
        onError: handleEngineError,
      });
    } catch {
      handleEngineError();
    }
    return;
  }

  // Mobile cross-origin bridge fallback (when cookies are not sent on <video>/<audio> tags)
  const isMobileCrossOrigin = typeof globalThis.__lmcpIsMobileBridge === "function" && globalThis.__lmcpIsMobileBridge();
  const mobileFetch = typeof globalThis.__lmcpMobileFetch === "function" ? globalThis.__lmcpMobileFetch : null;
  if (isMobileCrossOrigin && mobileFetch && !mediaEl.getAttribute("src") && file.streamUrl) {
    if (Number(file.size || 0) > MAX_P2P_MEDIA_BLOB_BYTES) {
      mediaEl.src = targetUrl;
      return;
    }
    const ctrl = new AbortController();
    activeMediaFetchCtrl = ctrl;
    try {
      const res = await mobileFetch(file.streamUrl, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (ctrl.signal.aborted || !mediaEl.isConnected) return;
      activeMediaBlobUrl = URL.createObjectURL(blob);
      mediaEl.src = activeMediaBlobUrl;
    } catch {
      if (!ctrl.signal.aborted) handleEngineError();
    } finally {
      if (activeMediaFetchCtrl === ctrl) activeMediaFetchCtrl = null;
    }
  }
}
