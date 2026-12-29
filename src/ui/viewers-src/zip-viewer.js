import JSZip from "jszip";

const MAX_INLINE_TEXT_BYTES = 256 * 1024;
const MAX_INLINE_IMG_BYTES = 4 * 1024 * 1024;
const TEXT_EXT_RE = /\.(?:txt|md|markdown|json|yaml|yml|toml|ini|conf|cfg|xml|csv|tsv|js|mjs|cjs|ts|tsx|jsx|css|html|htm|py|go|rs|java|c|cpp|h|hpp|sh|ps1|sql|log|svg)$/i;
const IMG_EXT_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

function escHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fmtBytes(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return "0 B";
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB`;
}

function getExt(name) {
  const base = String(name || "").split("/").pop() || "";
  const idx = base.lastIndexOf(".");
  return idx > 0 ? base.slice(idx).toLowerCase() : "";
}

export async function mountOdtViewer(container, arrayBuffer, { onMeta } = {}) {
  if (!container) return { destroy() {} };
  const zip = await JSZip.loadAsync(arrayBuffer);
  const contentFile = zip.file("content.xml");
  if (!contentFile) {
    throw new Error("Invalid ODT archive: missing content.xml");
  }
  const xmlText = await contentFile.async("string");
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlText, "application/xml");
  const body = doc.getElementsByTagNameNS("*", "text")[0] || doc.documentElement;
  const blocks = [];

  const walk = (node) => {
    if (!node || node.nodeType !== 1) return;
    const local = String(node.localName || "").toLowerCase();
    if (local === "h") {
      const level = Math.max(1, Math.min(4, Number(node.getAttribute("text:outline-level") || 2)));
      const text = (node.textContent || "").trim();
      if (text) blocks.push(`<h${level}>${escHtml(text)}</h${level}>`);
      return;
    }
    if (local === "p") {
      const text = (node.textContent || "").trim();
      if (text) blocks.push(`<p>${escHtml(text)}</p>`);
      return;
    }
    if (local === "table") {
      const rows = Array.from(node.getElementsByTagNameNS("*", "table-row"));
      const rowHtml = rows
        .map((tr) => {
          const cells = Array.from(tr.getElementsByTagNameNS("*", "table-cell"));
          return `<tr>${cells.map((td) => `<td>${escHtml((td.textContent || "").trim())}</td>`).join("")}</tr>`;
        })
        .join("");
      if (rowHtml) blocks.push(`<div class="wb-csv-wrap"><table class="wb-csv-table"><tbody>${rowHtml}</tbody></table></div>`);
      return;
    }
    for (const child of Array.from(node.childNodes)) {
      walk(child);
    }
  };
  walk(body);

  container.innerHTML = `<div class="wb-doc-prose">${blocks.join("") || "<p>(Empty document)</p>"}</div>`;
  onMeta?.({ type: "odt", blockCount: blocks.length });
  return {
    destroy() {
      container.innerHTML = "";
    },
  };
}

export async function mountZipViewer(container, arrayBuffer, { labels = {}, onMeta } = {}) {
  if (!container) return { destroy() {} };

  const zip = await JSZip.loadAsync(arrayBuffer);
  const blobUrls = [];
  const entries = [];
  let totalUncompressed = 0;

  zip.forEach((relPath, entry) => {
    const cleanPath = String(relPath || "").replace(/\\/g, "/");
    if (!cleanPath) return;
    const size = Number(entry?._data?.uncompressedSize || 0);
    const compSize = Number(entry?._data?.compressedSize || 0);
    if (!entry.dir) totalUncompressed += size;
    entries.push({
      path: cleanPath,
      dir: Boolean(entry.dir),
      size,
      compSize,
      entry,
    });
  });

  entries.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    return a.path.localeCompare(b.path, undefined, { sensitivity: "base" });
  });

  const fileCount = entries.filter((e) => !e.dir).length;
  const dirCount = entries.filter((e) => e.dir).length;
  onMeta?.({ type: "zip", fileCount, dirCount, totalUncompressed });

  const renderList = (previewState = null) => {
    const listHtml = entries
      .slice(0, 1000)
      .map((item, idx) => {
        const ext = getExt(item.path);
        const canPreview =
          !item.dir &&
          ((TEXT_EXT_RE.test(item.path) && item.size <= MAX_INLINE_TEXT_BYTES) ||
            (Boolean(IMG_EXT_MIME[ext]) && item.size <= MAX_INLINE_IMG_BYTES));
        const activeCls = previewState && previewState.idx === idx ? " is-selected" : "";
        return `
          <div class="wb-zip-row${activeCls}">
            <button type="button" class="wb-zip-entry-btn" data-zip-idx="${idx}" data-zip-action="${canPreview ? "preview" : "extract"}" title="${escHtml(item.path)}"${item.dir ? " disabled" : ""}>
              <span class="wb-zip-name">${escHtml(item.path)}</span>
              <span class="wb-zip-size">${item.dir ? "/" : escHtml(fmtBytes(item.size))}</span>
            </button>
            ${
              !item.dir
                ? `<button type="button" class="btn btn-compact wb-zip-dl-btn" data-zip-idx="${idx}" data-zip-action="extract">${escHtml(labels.extract || "Extract")}</button>`
                : ""
            }
          </div>
        `;
      })
      .join("");

    let previewHtml = "";
    if (previewState) {
      previewHtml = `
        <div class="wb-zip-preview-pane">
          <div class="wb-subbar">
            <span class="wb-file-meta">${escHtml(previewState.path)}</span>
            <button type="button" class="btn btn-compact" data-zip-close-preview="1">${escHtml(labels.closePreview || "Close")}</button>
          </div>
          ${
            previewState.kind === "image"
              ? `<div class="wb-image-wrap"><img src="${escHtml(previewState.src)}" alt="${escHtml(previewState.path)}" /></div>`
              : `<pre class="wb-zip-text-pre">${escHtml(previewState.text)}</pre>`
          }
        </div>
      `;
    }

    container.innerHTML = `
      <div class="wb-zip-shell">
        <div class="wb-zip-list">
          ${listHtml || `<div class="empty-state"><div class="empty-hint">${escHtml(labels.emptyArchive || "Empty archive")}</div></div>`}
        </div>
        ${previewHtml}
      </div>
    `;

    container.querySelectorAll("[data-zip-action]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.getAttribute("data-zip-idx") || -1);
        const action = btn.getAttribute("data-zip-action");
        const target = entries[idx];
        if (!target || target.dir) return;
        if (action === "extract") {
          const blob = await target.entry.async("blob");
          const url = URL.createObjectURL(blob);
          blobUrls.push(url);
          const a = document.createElement("a");
          a.href = url;
          a.download = target.path.split("/").pop() || "entry";
          document.body.appendChild(a);
          a.click();
          a.remove();
          return;
        }
        const ext = getExt(target.path);
        if (IMG_EXT_MIME[ext]) {
          const buf = await target.entry.async("arraybuffer");
          const blob = new Blob([buf], { type: IMG_EXT_MIME[ext] });
          const url = URL.createObjectURL(blob);
          blobUrls.push(url);
          renderList({ idx, path: target.path, kind: "image", src: url });
        } else {
          const text = await target.entry.async("string");
          renderList({ idx, path: target.path, kind: "text", text });
        }
      });
    });

    const closeBtn = container.querySelector("[data-zip-close-preview]");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => renderList(null));
    }
  };

  renderList(null);

  return {
    destroy() {
      for (const u of blobUrls) {
        try {
          URL.revokeObjectURL(u);
        } catch {}
      }
      container.innerHTML = "";
    },
  };
}
