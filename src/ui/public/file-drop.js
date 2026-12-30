import { downloadDropItem, uploadDropFile } from "./file-drop-transport.js";

function esc(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fmtBytes(n) {
  const num = Math.max(0, Number(n) || 0);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtTime(ms) {
  try {
    return new Date(Number(ms) || Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function routeLabel(code, copy) {
  if (code === "lan") return copy.transportLan || "LAN";
  if (code === "p2p") return copy.transportP2p || "P2P";
  return copy.transportTunnel || "Tunnel";
}

function boot() {
  const el = document.getElementById("lmcp-drop-bootstrap");
  if (!el) return;
  let data;
  try { data = JSON.parse(el.textContent || "null"); } catch { return; }
  if (!data || !data.token) return;

  const { token, copy = {}, lanApiBases = [], iceServers = [] } = data;
  const items = Array.isArray(data.items) ? [...data.items] : [];
  const itemIds = new Set(items.map((it) => it.itemId));

  const feedEl = document.getElementById("drop-feed");
  const routePill = document.getElementById("drop-route-pill");
  const dropZone = document.getElementById("drop-zone-card");
  const fileInput = document.getElementById("drop-file-input");
  const pickBtn = document.getElementById("drop-pick-btn");
  const textInput = document.getElementById("drop-text-input");
  const sendBtn = document.getElementById("drop-send-btn");
  const activeBar = document.getElementById("drop-active-bar");

  const setRoute = (code) => {
    if (!routePill) return;
    routePill.textContent = routeLabel(code, copy);
    routePill.dataset.transport = code;
  };

  const renderFeed = () => {
    if (!feedEl) return;
    if (items.length === 0) {
      feedEl.innerHTML = `<div class="drop-empty">${esc(copy.emptyState || "No items yet.")}</div>`;
      return;
    }
    feedEl.innerHTML = items.map((it) => {
      const meta = `<div class="drop-item-meta">${esc(fmtTime(it.createdAtMs))} · ${esc(it.senderName || "Host")}</div>`;
      if (it.kind === "text") {
        return `
          <article class="drop-item is-text" data-item-id="${esc(it.itemId)}">
            ${meta}
            <div class="drop-text-body">${esc(it.textContent)}</div>
            <div class="drop-item-actions">
              <button type="button" class="btn btn-compact" data-act="copy" data-item-id="${esc(it.itemId)}">${esc(copy.copyBtn || "Copy")}</button>
            </div>
          </article>`;
      }
      const thumbUrl = it.isImage
        ? `/api/drop/${encodeURIComponent(token)}/items/${encodeURIComponent(it.itemId)}/thumb`
        : "";
      return `
        <article class="drop-item is-file" data-item-id="${esc(it.itemId)}">
          ${meta}
          <div class="drop-file-row">
            ${thumbUrl ? `<img class="drop-file-thumb" src="${esc(thumbUrl)}" alt="${esc(it.fileName)}" loading="lazy" />` : `<span class="drop-file-badge">FILE</span>`}
            <div class="drop-file-info">
              <div class="drop-file-name">${esc(it.fileName)}</div>
              <div class="drop-file-sub">${esc(fmtBytes(it.fileSize))}</div>
            </div>
            ${it.downloadable !== false ? `<button type="button" class="btn btn-gold btn-compact" data-act="dl" data-item-id="${esc(it.itemId)}">${esc(copy.downloadBtn || "Download")}</button>` : ""}
          </div>
        </article>`;
    }).join("");
    feedEl.scrollTop = feedEl.scrollHeight;
  };

  const upsertItem = (it) => {
    if (!it || !it.itemId) return;
    if (itemIds.has(it.itemId)) return;
    itemIds.add(it.itemId);
    items.push(it);
    renderFeed();
  };

  const showActiveStatus = (text, pct = 0, show = true) => {
    if (!activeBar) return;
    activeBar.hidden = !show;
    if (show) {
      activeBar.innerHTML = `<div class="drop-progress-label">${esc(text)}</div><div class="drop-progress-track"><div class="drop-progress-fill" style="width:${Math.min(100, Math.max(0, pct))}%"></div></div>`;
    }
  };

  const uploadFiles = async (fileList) => {
    const files = Array.from(fileList || []).filter(Boolean);
    for (const file of files) {
      showActiveStatus(`${copy.uploading || "Uploading"} ${file.name}...`, 0, true);
      try {
        const res = await uploadDropFile({
          file,
          token,
          origin: window.location.origin,
          pageProtocol: window.location.protocol,
          pageHostname: window.location.hostname,
          lanApiBases,
          iceServers,
          senderName: /Mobile|Android|iPhone/i.test(navigator.userAgent) ? "Mobile" : "Browser",
          onTransport: (t) => setRoute(t),
          onProgress: ({ sent, total, transport }) => {
            setRoute(transport);
            const pct = total > 0 ? Math.round((sent / total) * 100) : 100;
            showActiveStatus(`${copy.uploading || "Uploading"} ${file.name} (${pct}%)`, pct, true);
          },
        });
        if (res?.item) upsertItem(res.item);
        showActiveStatus("", 0, false);
      } catch (err) {
        showActiveStatus(err?.message || "Upload failed", 0, true);
      }
    }
  };

  const sendText = async () => {
    const txt = String(textInput?.value || "").trim();
    if (!txt) return;
    if (textInput) textInput.value = "";
    try {
      const res = await fetch(`/api/drop/${encodeURIComponent(token)}/text`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: txt,
          senderName: /Mobile|Android|iPhone/i.test(navigator.userAgent) ? "Mobile" : "Browser",
        }),
      });
      const json = await res.json();
      if (res.ok && json?.item) upsertItem(json.item);
    } catch {}
  };

  feedEl?.addEventListener("click", async (ev) => {
    const btn = ev.target.closest("button[data-act]");
    if (!btn) return;
    const id = btn.dataset.itemId;
    const item = items.find((x) => x.itemId === id);
    if (!item) return;
    if (btn.dataset.act === "copy") {
      try {
        await navigator.clipboard.writeText(item.textContent || "");
        btn.textContent = copy.copiedToast || "Copied";
        setTimeout(() => { btn.textContent = copy.copyBtn || "Copy"; }, 1200);
      } catch {}
      return;
    }
    if (btn.dataset.act === "dl") {
      btn.disabled = true;
      showActiveStatus(`${copy.downloading || "Downloading"} ${item.fileName}...`, 0, true);
      try {
        const res = await downloadDropItem({
          item,
          token,
          origin: window.location.origin,
          pageProtocol: window.location.protocol,
          pageHostname: window.location.hostname,
          lanApiBases,
          iceServers,
          onTransport: (t) => setRoute(t),
          onProgress: ({ received, total, transport }) => {
            setRoute(transport);
            const pct = total > 0 ? Math.round((received / total) * 100) : 100;
            showActiveStatus(`${copy.downloading || "Downloading"} ${item.fileName} (${pct}%)`, pct, true);
          },
        });
        if (res?.transport) setRoute(res.transport);
        showActiveStatus("", 0, false);
      } catch (err) {
        showActiveStatus(err?.message || "Download failed", 0, true);
      } finally {
        btn.disabled = false;
      }
    }
  });

  pickBtn?.addEventListener("click", () => fileInput?.click());
  dropZone?.addEventListener("click", () => fileInput?.click());
  dropZone?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); fileInput?.click(); }
  });
  fileInput?.addEventListener("change", () => {
    if (fileInput.files?.length) void uploadFiles(fileInput.files);
    fileInput.value = "";
  });

  ["dragenter", "dragover"].forEach((evName) => {
    document.addEventListener(evName, (ev) => {
      ev.preventDefault();
      dropZone?.classList.add("is-dragover");
    });
  });
  ["dragleave", "drop"].forEach((evName) => {
    document.addEventListener(evName, (ev) => {
      ev.preventDefault();
      if (evName === "drop") {
        dropZone?.classList.remove("is-dragover");
        if (ev.dataTransfer?.files?.length) void uploadFiles(ev.dataTransfer.files);
      } else if (!ev.relatedTarget) {
        dropZone?.classList.remove("is-dragover");
      }
    });
  });

  document.addEventListener("paste", (ev) => {
    const dt = ev.clipboardData;
    if (!dt) return;
    if (dt.files && dt.files.length > 0) {
      ev.preventDefault();
      void uploadFiles(dt.files);
    }
  });

  sendBtn?.addEventListener("click", () => void sendText());
  textInput?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); void sendText(); }
  });

  renderFeed();

  // Live SSE sync
  try {
    const es = new EventSource(`/api/drop/${encodeURIComponent(token)}/events`);
    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data || "{}");
        if (msg.type === "item_added" && msg.item) upsertItem(msg.item);
        else if (msg.type === "item_deleted" && msg.itemId) {
          const idx = items.findIndex((x) => x.itemId === msg.itemId);
          if (idx >= 0) { items.splice(idx, 1); itemIds.delete(msg.itemId); renderFeed(); }
        } else if (msg.type === "room_closed") {
          es.close();
          showActiveStatus(copy.unavailableDesc || "Room closed", 0, true);
        }
      } catch {}
    };
  } catch {}
}

boot();
