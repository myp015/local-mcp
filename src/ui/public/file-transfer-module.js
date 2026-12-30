// Web / Android shared File Transfer workbench module (compact, zero-dependency).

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

export function renderFileTransferEntryCardMarkup({ copy = {}, unreadCount = 0, lastPreview = "", icons = {} } = {}) {
  const badge =
    unreadCount > 0
      ? `<span class="ft-entry-badge">${esc(String(copy.cardBadgeNew || "{n} new").replace("{n}", String(unreadCount)))}</span>`
      : "";
  const sub = lastPreview || copy.cardSub || "My Drop · Drop files or images to send";
  return `
    <button type="button" class="ft-entry-card" data-action="ft-open-view" data-file-transfer-entry="true">
      <span class="ft-entry-icon">${icons.arrowLeftRight || icons.share || ""}</span>
      <span class="ft-entry-body">
        <span class="ft-entry-title-row">
          <span class="ft-entry-title">${esc(copy.title || "File Transfer")}</span>
          ${badge}
        </span>
        <span class="ft-entry-sub">${esc(sub)}</span>
      </span>
      <span class="ft-entry-chev">${icons.chevronRight || ""}</span>
    </button>
  `;
}

export function renderFileTransferViewMarkup({
  ftState = {},
  peers = [],
  copy = {},
  icons = {},
} = {}) {
  const selected = ftState.selected || { kind: "room", id: "personal" };
  const rooms = Array.isArray(ftState.rooms) ? ftState.rooms : [];
  const items = Array.isArray(ftState.items) ? ftState.items : [];
  const jobs = Array.isArray(ftState.jobs) ? ftState.jobs : [];
  const qrOpen = ftState.qrOpen !== false;
  const qrInfo = ftState.qrInfo || {};
  const ownPeers = (Array.isArray(peers) ? peers : []).filter((d) => d && !d.isSelf && d.contactType !== "contact");
  const dropRooms = rooms.filter((r) => r.kind === "drop");

  const activeRoom = selected.kind === "room" ? rooms.find((r) => r.roomId === selected.id) : null;
  const activePeer = selected.kind === "device" ? ownPeers.find((p) => p.deviceId === selected.id) : null;

  const navHtml = `
    <aside class="ft-sidebar">
      <div class="ft-sidebar-head hg-hatch">
        <button type="button" class="btn btn-compact" data-action="ft-close-view">${icons.chevronLeft || ""}<span>${esc(copy.backBtn || "Back")}</span></button>
        <button type="button" class="btn btn-gold btn-compact" data-action="ft-new-qr">${icons.qrCode || ""}<span>${esc(copy.newQrBtn || "+ QR")}</span></button>
      </div>
      <div class="ft-sidebar-body">
        <button type="button" class="ft-nav-item${selected.kind === "room" && selected.id === "personal" ? " is-active" : ""}" data-action="ft-select-room" data-room-id="personal">
          <span class="ft-nav-title">${esc(copy.personalRoom || "My Drop")}</span>
          <span class="ft-nav-sub">${esc(copy.personalSub || "Synced across devices")}</span>
        </button>
        <div class="ft-nav-label">${esc(copy.devicePullGroup || "Browse Devices")}</div>
        ${ownPeers.map((p) => {
          const online = Boolean(p.online || p.status === "online");
          const isAct = selected.kind === "device" && selected.id === p.deviceId;
          return `
            <button type="button" class="ft-nav-item${isAct ? " is-active" : ""}" data-action="ft-select-device" data-device-id="${esc(p.deviceId)}">
              <span class="ft-nav-title"><span class="status-dot ${online ? "tone-ok" : "tone-gold"}"></span>${esc(p.alias || p.hostname || p.deviceId)}</span>
              <span class="ft-nav-sub">${esc(online ? (p.directLan ? copy.onlineDirect || "Direct" : copy.onlineRelay || "Relay") : copy.offlineLabel || "Offline")}</span>
            </button>`;
        }).join("")}
        ${dropRooms.length > 0 ? `
          <div class="ft-nav-label">${esc(copy.dropRoomsGroup || "Temporary QR Rooms")}</div>
          ${dropRooms.map((r) => `
            <button type="button" class="ft-nav-item${selected.kind === "room" && selected.id === r.roomId ? " is-active" : ""}" data-action="ft-select-room" data-room-id="${esc(r.roomId)}">
              <span class="ft-nav-title">${esc(r.title)}</span>
              <span class="ft-nav-sub">${esc(r.itemCount || 0)}</span>
            </button>`).join("")}
        ` : ""}
      </div>
    </aside>
  `;

  let mainHtml = "";
  if (selected.kind === "room") {
    const feedHtml = items.length === 0
      ? `<div class="ft-empty">${esc(copy.emptyRoom || "Drop files, paste images, or send text.")}</div>`
      : items.map((it) => {
          if (it.kind === "text") {
            return `
              <article class="ft-item is-text">
                <div class="ft-item-meta">${esc(fmtTime(it.createdAtMs))} · ${esc(it.senderName || "Local")}</div>
                <div class="ft-item-text-row">
                  <pre class="ft-item-text">${esc(it.textContent)}</pre>
                  <button type="button" class="btn btn-compact" data-action="ft-copy-text" data-text="${esc(it.textContent)}">${esc(copy.copyTextBtn || "Copy")}</button>
                </div>
              </article>`;
          }
          const dlUrl = `/api/ui/transfer/rooms/${encodeURIComponent(it.roomId)}/items/${encodeURIComponent(it.itemId)}/download`;
          return `
            <article class="ft-item is-file">
              <div class="ft-item-meta">${esc(fmtTime(it.createdAtMs))} · ${esc(it.senderName || "Local")} · ${esc(it.receiveStatus || "ready")}</div>
              <div class="ft-item-file-row">
                <div class="ft-item-file-info">
                  <div class="ft-item-name">${esc(it.fileName)}</div>
                  <div class="ft-item-size">${esc(fmtBytes(it.fileSize))}</div>
                </div>
                ${it.hasLocalFile
                  ? `<a class="btn btn-gold btn-compact" href="${esc(dlUrl)}" download="${esc(it.fileName)}">${esc(copy.receiveBtn || "Receive")}</a>`
                  : `<button type="button" class="btn btn-gold btn-compact" data-action="ft-receive-item" data-room-id="${esc(it.roomId)}" data-item-id="${esc(it.itemId)}">${esc(copy.receiveBtn || "Receive")}</button>`}
              </div>
            </article>`;
        }).join("");

    const qrCard = qrOpen && qrInfo.qrSvg
      ? `<div class="ft-qr-card">
          <div class="ft-qr-head"><span>${esc(copy.qrTitle || "Scan to share")}</span><button type="button" class="ft-qr-close" data-action="ft-toggle-qr">x</button></div>
          <div class="ft-qr-box">${qrInfo.qrSvg}</div>
          <button type="button" class="btn btn-compact" data-action="ft-copy-qr-url">${esc(copy.qrCopyBtn || "Copy Link")}</button>
        </div>`
      : "";

    mainHtml = `
      <div class="ft-main" data-ft-drop-zone="true">
        <header class="ft-main-head hg-hatch">
          <button type="button" class="btn btn-compact ft-mobile-back" data-action="ft-mobile-list">${icons.chevronLeft || ""}<span>${esc(copy.backBtn || "Back")}</span></button>
          <span class="ft-main-title">${esc(selected.id === "personal" ? copy.personalRoom || "My Drop" : activeRoom?.title || "Drop")}</span>
          <div class="ft-main-actions">
            ${selected.id !== "personal" ? `<button type="button" class="btn btn-compact" data-action="ft-revoke-room" data-room-id="${esc(selected.id)}">${esc(copy.revokeRoomBtn || "Revoke")}</button>` : ""}
            <button type="button" class="btn btn-compact" data-action="ft-toggle-qr">${esc(copy.qrToggleBtn || "QR")}</button>
          </div>
        </header>
        <div class="ft-room-body">
          <div class="ft-feed" id="ft-feed">${feedHtml}</div>
          ${qrCard}
        </div>
        <footer class="ft-composer">
          <input type="file" id="ft-file-input" multiple hidden />
          <button type="button" class="btn btn-compact" data-action="ft-pick-file">${icons.plus || "+"}<span>${esc(copy.pickFilesBtn || "Files")}</span></button>
          <input type="text" id="ft-text-input" class="ft-text-input" placeholder="${esc(copy.inputPlaceholder || "Paste or type text...")}" autocomplete="off" />
          <button type="button" class="btn btn-gold btn-compact" data-action="ft-send-text">${esc(copy.sendBtn || "Send")}</button>
        </footer>
      </div>`;
  } else {
    const localEntries = Array.isArray(ftState.localEntries) ? ftState.localEntries : [];
    const remoteEntries = Array.isArray(ftState.remoteEntries) ? ftState.remoteEntries : [];
    const renderPane = (side, label, entries, curPath, parentPath, selSet, actionAttr, actionLabel) => `
      <div class="ft-pane">
        <div class="ft-pane-head">
          <span class="ft-pane-badge">${esc(label)}</span>
          <div class="ft-pane-btns">
            <button type="button" class="btn btn-compact" data-action="ft-fs-up" data-side="${side}" data-path="${esc(parentPath)}" ${parentPath ? "" : "disabled"}>..</button>
            <button type="button" class="btn btn-gold btn-compact" data-action="${actionAttr}">${esc(actionLabel)}</button>
          </div>
        </div>
        <div class="ft-pane-path">${esc(curPath || "/")}</div>
        <div class="ft-pane-list">
          ${entries.length === 0 ? `<div class="ft-empty">${esc(copy.emptyDir || "Empty")}</div>` : entries.map((en) => {
            const checked = selSet instanceof Set && selSet.has(en.path);
            return `
              <div class="ft-fs-row${checked ? " is-selected" : ""}">
                ${en.isDir ? `<span class="ft-fs-chk"></span>` : `<input type="checkbox" data-ft-sel-side="${side}" data-ft-sel-path="${esc(en.path)}" ${checked ? "checked" : ""} />`}
                <button type="button" class="ft-fs-name" data-action="${en.isDir ? "ft-fs-open" : "ft-fs-toggle"}" data-side="${side}" data-path="${esc(en.path)}">${esc(en.isDir ? `[D] ${en.name}` : en.name)}</button>
                <span class="ft-fs-size">${esc(en.isDir ? "--" : fmtBytes(en.size))}</span>
              </div>`;
          }).join("")}
        </div>
      </div>`;

    const queueHtml = jobs.length === 0 ? "" : `
      <div class="ft-queue">
        <div class="ft-queue-head">
          <span>${esc(copy.queueTitle || "Queue")} (${jobs.length})</span>
          <button type="button" class="btn btn-compact" data-action="ft-clear-done">${esc(copy.clearDoneBtn || "Clear Done")}</button>
        </div>
        <div class="ft-queue-list">
          ${jobs.slice(0, 8).map((j) => {
            const pct = j.totalBytes > 0 ? Math.min(100, Math.round((j.transferredBytes / j.totalBytes) * 100)) : j.status === "done" ? 100 : 0;
            return `<div class="ft-job-row"><span class="ft-job-name">${esc(j.fileName)}</span><span class="ft-job-tier">${esc(j.transport || "--")}</span><span class="ft-job-pct">${pct}%</span></div>`;
          }).join("")}
        </div>
      </div>`;

    mainHtml = `
      <div class="ft-main">
        <header class="ft-main-head hg-hatch">
          <button type="button" class="btn btn-compact ft-mobile-back" data-action="ft-mobile-list">${icons.chevronLeft || ""}<span>${esc(copy.backBtn || "Back")}</span></button>
          <span class="ft-main-title">${esc(activePeer?.alias || activePeer?.hostname || selected.id)}</span>
          <button type="button" class="btn btn-compact" data-action="ft-select-room" data-room-id="personal">${esc(copy.sendToDropBtn || "My Drop")}</button>
        </header>
        <div class="ft-dual-grid">
          ${renderPane("local", copy.localBadge || "Local", localEntries, ftState.localPath, ftState.localParent, ftState.localSelected, "ft-dual-push", copy.pushBtn || "Send")}
          ${renderPane("remote", copy.remoteBadge || "Remote", remoteEntries, ftState.remotePath, ftState.remoteParent, ftState.remoteSelected, "ft-dual-pull", copy.pullBtn || "Pull")}
        </div>
        ${queueHtml}
      </div>`;
  }

  return `
    <div class="ft-workbench${ftState.mobileDetailOpen ? " is-detail-open" : ""}" data-file-transfer-workbench="true">
      ${navHtml}
      ${mainHtml}
    </div>
  `;
}
