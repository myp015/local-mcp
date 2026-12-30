import { escHtml as esc } from "/assets/markdown.js";

const DOC_BUFFER_CACHE_MAX = 4;
const DOC_BUFFER_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const docBufferCache = new Map(); // url -> { buffer, bytes }
let docBufferCacheBytes = 0;

let activeDocFetchCtrl = null;
let activeDocMount = null; // { key, type, stageNode, controller, meta, scrollTop }

function getUiAssetVersionSuffix() {
  try {
    const v = document.querySelector('meta[name="lmcp-ui-version"]')?.getAttribute("content") || "";
    return v ? `?v=${encodeURIComponent(v)}` : "";
  } catch {
    return "";
  }
}

let cachedCrossOriginPdfWorkerUrl = "";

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

function getViewerAssetCandidates(fileName) {
  const localUrl = `/assets/viewers/${fileName}${getUiAssetVersionSuffix()}`;
  const remoteOrigin = getRemoteViewerOrigin();
  const urls = [localUrl];
  if (remoteOrigin) {
    urls.push(`${remoteOrigin}/assets/viewers/${fileName}`);
  }
  return urls;
}

async function importViewerModule(fileName) {
  const candidates = getViewerAssetCandidates(fileName);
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

async function resolvePdfWorkerUrl() {
  const candidates = getViewerAssetCandidates("pdf-worker.js");
  const localUrl = candidates[0];
  const remoteUrl = candidates[1] || "";
  if (!remoteUrl) {
    return localUrl;
  }
  try {
    const localRes = await fetch(localUrl);
    if (localRes.ok) {
      return localUrl;
    }
  } catch {}
  if (cachedCrossOriginPdfWorkerUrl) return cachedCrossOriginPdfWorkerUrl;
  try {
    const res = await fetch(remoteUrl);
    if (res.ok) {
      const code = await res.text();
      cachedCrossOriginPdfWorkerUrl = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
      return cachedCrossOriginPdfWorkerUrl;
    }
  } catch {}
  return localUrl;
}

function getCachedDocBuffer(url) {
  if (!url || !docBufferCache.has(url)) return null;
  const entry = docBufferCache.get(url);
  docBufferCache.delete(url);
  docBufferCache.set(url, entry);
  return entry.buffer;
}

function putCachedDocBuffer(url, buffer) {
  if (!url || !(buffer instanceof ArrayBuffer)) return;
  const bytes = buffer.byteLength || 0;
  if (bytes > DOC_BUFFER_CACHE_MAX_BYTES) return;
  if (docBufferCache.has(url)) {
    const prev = docBufferCache.get(url);
    docBufferCacheBytes -= prev?.bytes || 0;
    docBufferCache.delete(url);
  }
  docBufferCache.set(url, { buffer, bytes });
  docBufferCacheBytes += bytes;
  while (docBufferCache.size > DOC_BUFFER_CACHE_MAX || docBufferCacheBytes > DOC_BUFFER_CACHE_MAX_BYTES) {
    const oldest = docBufferCache.keys().next().value;
    if (!oldest) break;
    const evicted = docBufferCache.get(oldest);
    docBufferCache.delete(oldest);
    docBufferCacheBytes = Math.max(0, docBufferCacheBytes - (evicted?.bytes || 0));
  }
}

export async function fetchWorkspaceBinary(targetUrl, { signal } = {}) {
  if (!targetUrl) throw new Error("Missing file URL");
  const cached = getCachedDocBuffer(targetUrl);
  if (cached) return cached;

  const p2pFetch = typeof globalThis.__lmcpP2pFetch === "function" ? globalThis.__lmcpP2pFetch : null;
  const mobileFetch = typeof globalThis.__lmcpMobileFetch === "function" ? globalThis.__lmcpMobileFetch : null;
  const resolveUrl = typeof globalThis.__lmcpResolveApiUrl === "function" ? globalThis.__lmcpResolveApiUrl : (u) => u;
  const fetchImpl = p2pFetch || mobileFetch;

  const res = fetchImpl
    ? await fetchImpl(targetUrl, { signal })
    : await fetch(resolveUrl(targetUrl), {
        credentials: "same-origin",
        signal,
      });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const buf =
    typeof res.arrayBuffer === "function"
      ? await res.arrayBuffer()
      : await (await res.blob()).arrayBuffer();
  putCachedDocBuffer(targetUrl, buf);
  return buf;
}

export function getDocumentMountKey(file) {
  if (!file) return "";
  return `${file.path || ""}|${file.mtimeMs || 0}|${file.size || 0}|${file.documentType || ""}`;
}

export function snapshotActiveDocumentScroll() {
  if (!activeDocMount?.stageNode) return;
  try {
    activeDocMount.scrollTop = activeDocMount.stageNode.scrollTop || 0;
  } catch {}
}

export function disposeWorkspaceDocumentState({ keepBufferCache = true } = {}) {
  if (activeDocFetchCtrl) {
    try {
      activeDocFetchCtrl.abort();
    } catch {}
    activeDocFetchCtrl = null;
  }
  if (activeDocMount) {
    try {
      activeDocMount.controller?.destroy?.();
    } catch {}
    activeDocMount = null;
  }
  if (!keepBufferCache) {
    docBufferCache.clear();
    docBufferCacheBytes = 0;
  }
}

export function getWorkspaceDocumentHeaderMeta(file, { wb, formatBytes }) {
  if (!file || file.kind !== "document") return null;
  const resolveUrl = typeof globalThis.__lmcpResolveApiUrl === "function" ? globalThis.__lmcpResolveApiUrl : (u) => u;
  const fmt = String(file.mediaFormat || file.documentType || "DOC").toUpperCase();
  const sizeText = formatBytes(file.size || 0);
  const badge = `${fmt} · ${sizeText}`;
  return {
    compactBadge: badge,
    fullSummary: badge,
    canToggleRaw: false,
    mode: "document",
    loading: false,
    downloadUrl: resolveUrl(file.downloadUrl),
    downloadLabel: wb.filesDownload || "Download File",
    toggleLabel: "",
  };
}

function decodeRtfToBlocks(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const raw = new TextDecoder("latin1").decode(bytes);
  const cpgMatch = raw.match(/\\ansicpg(\d+)/);
  const codePage = cpgMatch ? Number(cpgMatch[1]) : 1252;
  const charset = codePage === 936 || codePage === 54936 ? "gb18030" : codePage === 950 ? "big5" : codePage === 932 ? "shift-jis" : "windows-1252";
  let byteDecoder;
  try {
    byteDecoder = new TextDecoder(charset);
  } catch {
    byteDecoder = new TextDecoder("utf-8");
  }

  const skipGroups = new Set([
    "fonttbl",
    "colortbl",
    "stylesheet",
    "info",
    "pict",
    "object",
    "header",
    "footer",
    "headerl",
    "headerr",
    "footerl",
    "footerr",
    "listtable",
    "listoverridetable",
    "rsidtbl",
    "generator",
    "themedata",
    "colorschememapping",
    "latentstyles",
  ]);

  let out = "";
  let ucCount = 1;
  const stack = [];
  let skipDepth = 0;
  const hexBuf = [];

  const flushHex = () => {
    if (hexBuf.length === 0) return;
    out += byteDecoder.decode(new Uint8Array(hexBuf));
    hexBuf.length = 0;
  };

  let i = 0;
  const len = raw.length;
  while (i < len) {
    const ch = raw[i];
    if (ch === "{") {
      flushHex();
      stack.push({ ucCount, skipped: skipDepth > 0 });
      if (skipDepth > 0) {
        skipDepth += 1;
      } else {
        const ahead = raw.slice(i + 1, i + 40);
        if (ahead.startsWith("\\*")) {
          skipDepth = 1;
        } else {
          const gm = ahead.match(/^\\([a-z]+)/i);
          if (gm && skipGroups.has(gm[1].toLowerCase())) {
            skipDepth = 1;
          }
        }
      }
      i += 1;
      continue;
    }
    if (ch === "}") {
      flushHex();
      const prev = stack.pop();
      if (skipDepth > 0) skipDepth -= 1;
      if (prev) ucCount = prev.ucCount;
      i += 1;
      continue;
    }
    if (skipDepth > 0) {
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      if (i >= len) break;
      const next = raw[i];
      if (next === "\\" || next === "{" || next === "}") {
        flushHex();
        out += next;
        i += 1;
        continue;
      }
      if (next === "~") {
        flushHex();
        out += "\u00a0";
        i += 1;
        continue;
      }
      if (next === "'" && i + 2 < len) {
        const hex = raw.slice(i + 1, i + 3);
        const val = parseInt(hex, 16);
        if (!Number.isNaN(val)) hexBuf.push(val);
        i += 3;
        continue;
      }
      flushHex();
      if (next === "\r" || next === "\n") {
        out += "\n";
        i += 1;
        continue;
      }
      const wm = raw.slice(i).match(/^([a-z]+)(-?\d+)? ?/i);
      if (wm) {
        const word = wm[1].toLowerCase();
        const param = wm[2] !== undefined ? Number(wm[2]) : null;
        i += wm[0].length;
        if (word === "par" || word === "line") {
          out += "\n";
        } else if (word === "tab") {
          out += "\t";
        } else if (word === "uc" && param !== null) {
          ucCount = Math.max(0, param);
        } else if (word === "u" && param !== null) {
          const code = param < 0 ? param + 65536 : param;
          out += String.fromCharCode(code);
          // Skip replacement chars following \uN
          let skipped = 0;
          while (skipped < ucCount && i < len) {
            if (raw[i] === "\\" && raw[i + 1] === "'" && i + 3 < len) {
              i += 4;
            } else if (raw[i] === "{" || raw[i] === "}") {
              break;
            } else {
              i += 1;
            }
            skipped += 1;
          }
        }
        continue;
      }
      i += 1;
      continue;
    }
    flushHex();
    out += ch;
    i += 1;
  }
  flushHex();

  return out
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function renderDocToolbarHtml(docType, meta, wb) {
  const safeMeta = meta || {};
  if (docType === "pdf") {
    const pagesText =
      safeMeta.numPages > 0
        ? (wb.docPageProgress || "{cur} / {total}")
            .replace("{cur}", String(safeMeta.currentPage || 1))
            .replace("{total}", String(safeMeta.numPages))
        : wb.docLoading || "Loading...";
    const zoomText = safeMeta.zoomPercent ? `${safeMeta.zoomPercent}%` : "100%";
    return `
      <div class="wb-doc-bar-group">
        <span class="wb-file-meta">${esc(pagesText)}</span>
      </div>
      <div class="wb-doc-bar-group">
        <button type="button" class="btn btn-compact" data-doc-action="zoom-out" title="${esc(wb.docZoomOut || "Zoom out")}" aria-label="${esc(wb.docZoomOut || "Zoom out")}">-</button>
        <span class="wb-file-meta wb-doc-zoom-label">${esc(zoomText)}</span>
        <button type="button" class="btn btn-compact" data-doc-action="zoom-in" title="${esc(wb.docZoomIn || "Zoom in")}" aria-label="${esc(wb.docZoomIn || "Zoom in")}">+</button>
        <button type="button" class="btn btn-compact${safeMeta.zoomMode === "fit" ? " is-active" : ""}" data-doc-action="fit-width">${esc(wb.docFitWidth || "Fit")}</button>
      </div>
    `;
  }

  if (docType === "docx") {
    const pageText =
      safeMeta.pageCount > 0
        ? (wb.docPageCount || "{count} pages").replace("{count}", String(safeMeta.pageCount))
        : wb.docLoading || "Loading...";
    const zoomText = safeMeta.zoomPercent ? `${safeMeta.zoomPercent}%` : "100%";
    const changesBtn = safeMeta.hasChanges
      ? `<button type="button" class="btn btn-compact${safeMeta.showChanges ? " btn-gold" : ""}" data-doc-action="toggle-changes">${esc(
          safeMeta.showChanges
            ? wb.docHideChanges || "Clean View"
            : wb.docShowChanges || "Show Revisions"
        )}</button>`
      : "";
    const changesBadge = safeMeta.hasChanges
      ? `<span class="wb-doc-rev-badge" title="${esc(wb.docRevisionsHint || "Tracked changes")}">+${Number(safeMeta.insCount || 0)} / -${Number(safeMeta.delCount || 0)}</span>`
      : "";
    return `
      <div class="wb-doc-bar-group">
        <span class="wb-file-meta">${esc(pageText)}</span>
        ${changesBadge}
      </div>
      <div class="wb-doc-bar-group">
        ${changesBtn}
        <button type="button" class="btn btn-compact" data-doc-action="zoom-out" title="${esc(wb.docZoomOut || "Zoom out")}" aria-label="${esc(wb.docZoomOut || "Zoom out")}">-</button>
        <span class="wb-file-meta wb-doc-zoom-label">${esc(zoomText)}</span>
        <button type="button" class="btn btn-compact" data-doc-action="zoom-in" title="${esc(wb.docZoomIn || "Zoom in")}" aria-label="${esc(wb.docZoomIn || "Zoom in")}">+</button>
        <button type="button" class="btn btn-compact${safeMeta.zoomMode === "fit" ? " is-active" : ""}" data-doc-action="fit-width">${esc(wb.docFitWidth || "Fit")}</button>
      </div>
    `;
  }

  if (docType === "xlsx" || docType === "xls" || docType === "ods") {
    const sheets = Array.isArray(safeMeta.sheetNames) ? safeMeta.sheetNames.length : 0;
    const summary =
      sheets > 0
        ? (wb.docSheetSummary || "{sheets} sheets · {rows} × {cols}")
            .replace("{sheets}", String(sheets))
            .replace("{rows}", String(safeMeta.totalRows || 0))
            .replace("{cols}", String(safeMeta.totalCols || 0))
        : wb.docLoading || "Loading...";
    return `
      <div class="wb-doc-bar-group">
        <span class="wb-file-meta">${esc(summary)}</span>
      </div>
      <div class="wb-doc-bar-group"></div>
    `;
  }

  if (docType === "pptx") {
    const slideText =
      safeMeta.slideCount > 0
        ? (wb.docSlideProgress || "{cur} / {total}")
            .replace("{cur}", String(safeMeta.currentSlide || 1))
            .replace("{total}", String(safeMeta.slideCount))
        : wb.docLoading || "Loading...";
    const isSingle = safeMeta.viewMode === "single";
    return `
      <div class="wb-doc-bar-group">
        <span class="wb-file-meta">${esc(slideText)}</span>
      </div>
      <div class="wb-doc-bar-group">
        <button type="button" class="btn btn-compact" data-doc-action="prev-slide" ${!safeMeta.slideCount || safeMeta.currentSlide <= 1 ? "disabled" : ""}>${esc(wb.docPrevSlide || "Prev")}</button>
        <button type="button" class="btn btn-compact" data-doc-action="next-slide" ${!safeMeta.slideCount || safeMeta.currentSlide >= safeMeta.slideCount ? "disabled" : ""}>${esc(wb.docNextSlide || "Next")}</button>
        <button type="button" class="btn btn-compact${isSingle ? " is-active" : ""}" data-doc-action="toggle-slide-mode">${esc(
          isSingle ? wb.docSlideModeAll || "All Slides" : wb.docSlideModeSingle || "Single"
        )}</button>
      </div>
    `;
  }

  if (docType === "zip") {
    const infoText =
      typeof safeMeta.fileCount === "number"
        ? (wb.docZipSummary || "{files} files · {dirs} folders")
            .replace("{files}", String(safeMeta.fileCount))
            .replace("{dirs}", String(safeMeta.dirCount || 0))
        : wb.docLoading || "Loading...";
    return `
      <div class="wb-doc-bar-group">
        <span class="wb-file-meta">${esc(infoText)}</span>
      </div>
      <div class="wb-doc-bar-group"></div>
    `;
  }

  return "";
}

export function renderWorkspaceDocumentBody(file, { wb }) {
  if (!file || file.kind !== "document") return "";
  const docKey = getDocumentMountKey(file);
  const docType = String(file.documentType || "").toLowerCase();
  const hasToolbar = ["pdf", "docx", "xlsx", "xls", "ods", "pptx", "zip"].includes(docType);
  const loadingText = wb.docLoading || "Loading document preview...";
  const existingMeta = activeDocMount?.key === docKey ? activeDocMount.meta : null;

  return `
    <div class="wb-doc-shell" id="wb-doc-shell" data-doc-key="${esc(docKey)}" data-doc-type="${esc(docType)}">
      ${
        hasToolbar
          ? `<div class="wb-subbar wb-doc-toolbar" id="wb-doc-toolbar">${renderDocToolbarHtml(docType, existingMeta, wb)}</div>`
          : ""
      }
      <div class="wb-doc-stage wb-doc-type-${esc(docType)}" id="wb-doc-stage" data-doc-key="${esc(docKey)}">
        <div class="skel-wb-media-stage" aria-busy="true" aria-label="${esc(loadingText)}">
          <div class="lmcp-skel skel-wb-media-box"></div>
          <div class="skel-wb-media-caption">${esc(loadingText)}</div>
        </div>
      </div>
    </div>
  `;
}

function bindDocToolbarEvents(toolbarEl, docType, wb) {
  if (!toolbarEl) return;
  toolbarEl.querySelectorAll("[data-doc-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const act = btn.getAttribute("data-doc-action");
      const ctl = activeDocMount?.controller;
      if (!ctl) return;
      if (act === "zoom-in") ctl.zoomIn?.();
      else if (act === "zoom-out") ctl.zoomOut?.();
      else if (act === "fit-width") ctl.fitWidth?.();
      else if (act === "toggle-changes") {
        const cur = Boolean(activeDocMount?.meta?.showChanges);
        ctl.setShowChanges?.(!cur);
      } else if (act === "prev-slide") ctl.prevSlide?.();
      else if (act === "next-slide") ctl.nextSlide?.();
      else if (act === "toggle-slide-mode") {
        const cur = activeDocMount?.meta?.viewMode === "single" ? "all" : "single";
        ctl.setViewMode?.(cur);
      }
    });
  });
}

function renderDocErrorCard(stageEl, file, errMsg, { wb, icons, formatBytes }) {
  const resolveUrl = typeof globalThis.__lmcpResolveApiUrl === "function" ? globalThis.__lmcpResolveApiUrl : (u) => u;
  const downloadUrl = resolveUrl(file.downloadUrl);
  const fmt = String(file.mediaFormat || file.documentType || "").toUpperCase();
  const metaLine = `${fmt ? `${fmt} · ` : ""}${formatBytes(file.size || 0)}`;
  stageEl.innerHTML = `
    <div class="wb-download-card">
      <div style="font-weight:600;word-break:break-all;">${esc(file.name)}</div>
      <div class="wb-file-meta">${esc(metaLine)}</div>
      <div class="field-hint">${esc(wb.docPreviewFailed || "Document preview failed. You can open it locally or download it.")}${errMsg ? ` (${esc(errMsg)})` : ""}</div>
      <div class="wb-download-card-actions">
        <button type="button" class="btn btn-compact" data-action="file-menu-open-os" data-path="${esc(file.path)}" data-name="${esc(file.name)}">
          <span>${esc(wb.fileActionOpenOs || "Open with Default App")}</span>
        </button>
        <a class="btn btn-gold btn-compact" href="${esc(downloadUrl)}" download="${esc(file.name)}" data-p2p-file-download="1" data-file-size="${Number(file.size || 0)}" data-download-name="${esc(file.name)}" data-download-mime="${esc(file.mime || "")}">
          ${icons.download || ""}
          <span>${esc(wb.filesDownload || "Download")}</span>
        </a>
      </div>
    </div>
  `;
}

export async function mountWorkspaceDocumentPreview(stageEl, toolbarEl, file, { wb, icons, formatBytes } = {}) {
  if (!stageEl || !file || file.kind !== "document") return;
  const docKey = getDocumentMountKey(file);
  const docType = String(file.documentType || "").toLowerCase();

  // Re-attach live mounted stage if patchRightPane re-rendered around the same open document
  if (activeDocMount && activeDocMount.key === docKey && activeDocMount.stageNode) {
    const liveNode = activeDocMount.stageNode;
    if (liveNode !== stageEl) {
      stageEl.replaceWith(liveNode);
      if (Number.isFinite(activeDocMount.scrollTop) && activeDocMount.scrollTop > 0) {
        liveNode.scrollTop = activeDocMount.scrollTop;
      }
    }
    if (toolbarEl && activeDocMount.meta) {
      toolbarEl.hidden = false;
      toolbarEl.innerHTML = renderDocToolbarHtml(docType, activeDocMount.meta, wb);
      bindDocToolbarEvents(toolbarEl, docType, wb);
    }
    return;
  }

  disposeWorkspaceDocumentState({ keepBufferCache: true });
  if (toolbarEl) {
    toolbarEl.hidden = false;
  }

  const ctrl = new AbortController();
  activeDocFetchCtrl = ctrl;

  let latestMeta = null;
  const updateToolbar = (meta) => {
    if (ctrl.signal.aborted) return;
    latestMeta = meta;
    if (activeDocMount && activeDocMount.key === docKey) {
      activeDocMount.meta = meta;
    }
    const bar = document.getElementById("wb-doc-toolbar");
    if (bar && bar.closest("#wb-doc-shell")?.dataset?.docKey === docKey) {
      bar.innerHTML = renderDocToolbarHtml(docType, meta, wb);
      bindDocToolbarEvents(bar, docType, wb);
    }
  };

  try {
    const arrayBuffer = await fetchWorkspaceBinary(file.rawUrl || file.downloadUrl, { signal: ctrl.signal });
    if (ctrl.signal.aborted || !stageEl.isConnected) return;

    let controller = null;
    if (docType === "pdf") {
      const [mod, workerUrl] = await Promise.all([
        importViewerModule("pdf-viewer.js"),
        resolvePdfWorkerUrl(),
      ]);
      if (ctrl.signal.aborted || !stageEl.isConnected) return;
      controller = await mod.mountPdfViewer(stageEl, arrayBuffer, {
        workerUrl,
        labels: { empty: wb.docEmpty || "Empty document" },
        onMeta: updateToolbar,
      });
    } else if (docType === "docx") {
      const mod = await importViewerModule("docx-viewer.js");
      if (ctrl.signal.aborted || !stageEl.isConnected) return;
      controller = await mod.mountDocxViewer(stageEl, arrayBuffer, {
        showChanges: true,
        onMeta: updateToolbar,
      });
    } else if (docType === "xlsx" || docType === "xls" || docType === "ods") {
      const mod = await importViewerModule("xlsx-viewer.js");
      if (ctrl.signal.aborted || !stageEl.isConnected) return;
      controller = await mod.mountXlsxViewer(stageEl, arrayBuffer, {
        labels: {
          emptySheet: wb.docEmptySheet || "Empty sheet",
          loadMoreRows: wb.docLoadMoreRows || "Load more rows ({shown} / {total})",
        },
        onMeta: updateToolbar,
      });
    } else if (docType === "pptx") {
      const mod = await importViewerModule("pptx-viewer.js");
      if (ctrl.signal.aborted || !stageEl.isConnected) return;
      controller = await mod.mountPptxViewer(stageEl, arrayBuffer, {
        onMeta: updateToolbar,
      });
    } else if (docType === "zip") {
      const mod = await importViewerModule("zip-viewer.js");
      if (ctrl.signal.aborted || !stageEl.isConnected) return;
      controller = await mod.mountZipViewer(stageEl, arrayBuffer, {
        labels: {
          extract: wb.docZipExtract || "Download",
          closePreview: wb.toolsClose || "Close",
          emptyArchive: wb.docEmptyArchive || "Empty archive",
        },
        onMeta: updateToolbar,
      });
    } else if (docType === "odt") {
      const mod = await importViewerModule("zip-viewer.js");
      if (ctrl.signal.aborted || !stageEl.isConnected) return;
      controller = await mod.mountOdtViewer(stageEl, arrayBuffer, { onMeta: updateToolbar });
    } else if (docType === "rtf") {
      const blocks = decodeRtfToBlocks(arrayBuffer);
      stageEl.innerHTML = `<div class="wb-doc-prose">${
        blocks.length > 0
          ? blocks.map((p) => `<p>${esc(p)}</p>`).join("")
          : `<p class="field-hint">${esc(wb.docEmpty || "Empty document")}</p>`
      }</div>`;
      controller = {
        destroy() {
          stageEl.innerHTML = "";
        },
      };
    } else {
      throw new Error(`Unsupported document type: ${docType}`);
    }

    if (ctrl.signal.aborted) {
      controller?.destroy?.();
      return;
    }

    activeDocMount = {
      key: docKey,
      type: docType,
      stageNode: stageEl,
      controller,
      meta: latestMeta,
      scrollTop: 0,
    };
    if (latestMeta) {
      updateToolbar(latestMeta);
    }
  } catch (err) {
    if (ctrl.signal.aborted) return;
    if (stageEl.isConnected) {
      const bar = document.getElementById("wb-doc-toolbar");
      if (bar && bar.closest("#wb-doc-shell")?.dataset?.docKey === docKey) {
        bar.hidden = true;
      }
      renderDocErrorCard(stageEl, file, err?.message || "", { wb: wb || {}, icons: icons || {}, formatBytes });
    }
  } finally {
    if (activeDocFetchCtrl === ctrl) {
      activeDocFetchCtrl = null;
    }
  }
}
