import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { detectAuthPageLanguage } from "../core/auth-page.js";
import { createScopedDropP2pHandler } from "../core/file-transfer-p2p.js";
import {
  isPreviewableRasterImageMime,
  PERSONAL_TRANSFER_ROOM_ID,
  TRANSFER_CHUNK_BYTES,
} from "../core/file-transfer-store.js";
import { readJsonBody } from "../core/protocol.js";
import { extractRequestOrigin } from "../core/remote-links.js";
import { DROP_PAGE_CSP, renderDropRoomPageHtml, renderDropUnavailableHtml } from "./file-transfer-drop-page.js";
import { renderQrSvg } from "./qr.js";

const DROP_API_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Range, X-Drop-Offset",
  "Access-Control-Expose-Headers":
    "Accept-Ranges, Content-Range, Content-Length, X-Drop-Transport, X-Drop-Sha256",
});

function readRawBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        const err = new Error("Request body too large.");
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendRawJson(res, status, payload, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function clientIpKey(req) {
  return String(req.socket?.remoteAddress || "unknown").replace(/^::ffff:/, "");
}

function buildPublicDropUrl(req, config, token, transferStore) {
  const origin = extractRequestOrigin(req, config) || `http://127.0.0.1:${config?.state?.port || 0}`;
  const isLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin);
  if (isLoopback) {
    const lanUrls = transferStore.buildDropLanUrls(token);
    if (lanUrls.length > 0) return lanUrls[0];
  }
  return `${origin.replace(/\/+$/, "")}/drop/${encodeURIComponent(token)}`;
}

export function createFileTransferRoutes({
  config,
  transferStore,
  transferCoordinator,
  webrtcMgr,
  getBrowserIceServers,
  sendSsrHtml,
  getAssetVersion,
  resolveUiAuth,
  resolveStrictLivePermission,
  securityHeaders = {},
} = {}) {
  const dropSseClients = new Map(); // roomId -> Set<res>

  function broadcastDropRoomEvent(roomId, payload) {
    const set = dropSseClients.get(roomId);
    if (!set || set.size === 0) return;
    const msg = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(set)) {
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.write(msg);
        } else {
          set.delete(res);
        }
      } catch {
        set.delete(res);
      }
    }
  }

  function handleStoreEvent(ev) {
    if (!ev || !ev.roomId) return;
    if (ev.type === "transfer_item_added" && ev.item) {
      const dropItem = transferStore.getItem(ev.item.itemId);
      if (dropItem) {
        broadcastDropRoomEvent(ev.roomId, {
          type: "item_added",
          item: transferStore.serializeItemForDrop(dropItem),
        });
      }
    } else if (ev.type === "transfer_item_deleted") {
      broadcastDropRoomEvent(ev.roomId, { type: "item_deleted", itemId: ev.itemId });
    } else if (ev.type === "transfer_rooms_updated") {
      const room = transferStore.getRoom(ev.roomId);
      if (!room) {
        const set = dropSseClients.get(ev.roomId);
        if (set) {
          for (const res of set) {
            try {
              res.write(`data: ${JSON.stringify({ type: "room_closed" })}\n\n`);
              res.end();
            } catch {}
          }
          dropSseClients.delete(ev.roomId);
        }
      }
    }
  }

  function requireFullWrite(authState, res) {
    const perm = resolveStrictLivePermission({
      isOwner: Boolean(authState?.isOwner),
      peerAuth: authState?.peerAuth || null,
      peerRecord: authState?.peerRecord || null,
    });
    if (!perm.canWrite) {
      sendRawJson(
        res,
        403,
        { ok: false, code: "PERMISSION_DENIED", permission: perm.permission, error: "Full permission required." },
        { ...securityHeaders, "Cache-Control": "no-store" }
      );
      return false;
    }
    return true;
  }

  async function handlePublicDropPage(req, res, url) {
    const rawToken = url.pathname.slice("/drop/".length).replace(/\/+$/, "");
    let token = "";
    try {
      token = decodeURIComponent(rawToken).trim();
    } catch {
      token = "";
    }
    const { lang } = detectAuthPageLanguage(req, url.searchParams.get("lang") || "", config?.state?.uiLanguage || "auto");
    const pageHeaders = { "Content-Security-Policy": DROP_PAGE_CSP, "X-Robots-Tag": "noindex, nofollow" };

    if (config?.state?.allowPublicShare === false) {
      return sendSsrHtml(req, res, renderDropUnavailableHtml({ reason: "disabled", lang, assetVersion: getAssetVersion() }), pageHeaders, 403);
    }
    const room = transferStore.resolveRoomByToken(token);
    if (!room) {
      return sendSsrHtml(req, res, renderDropUnavailableHtml({ reason: "not_found", lang, assetVersion: getAssetVersion() }), pageHeaders, 404);
    }
    const html = renderDropRoomPageHtml({
      token,
      room: transferStore.serializeRoomForDrop(room),
      items: transferStore.listItems(room.roomId, { forDrop: true }),
      lanApiBases: transferStore.buildDropLanApiBases(token),
      iceServers: getBrowserIceServers(),
      lang,
      serverName: config?.state?.serverName || "LocalMCP",
      assetVersion: getAssetVersion(),
    });
    return sendSsrHtml(req, res, html, pageHeaders, 200);
  }

  async function handlePublicDropApi(req, res, url) {
    const headers = { ...securityHeaders, ...DROP_API_HEADERS };
    if (req.method === "OPTIONS") {
      res.writeHead(204, headers);
      res.end();
      return true;
    }
    if (config?.state?.allowPublicShare === false) {
      sendRawJson(res, 403, { ok: false, code: "PUBLIC_SHARE_DISABLED", error: "Public sharing is disabled." }, headers);
      return true;
    }
    const rest = url.pathname.slice("/api/drop/".length);
    const parts = rest.split("/").filter(Boolean);
    let token = "";
    try {
      token = parts.length >= 1 ? decodeURIComponent(parts[0]).trim() : "";
    } catch {
      token = "";
    }
    const room = transferStore.resolveRoomByToken(token);
    if (!room) {
      sendRawJson(res, 404, { ok: false, code: "DROP_NOT_FOUND", error: "Drop room not found or expired." }, headers);
      return true;
    }

    const ip = clientIpKey(req);

    // GET /api/drop/<token>/state
    if ((req.method === "GET" || req.method === "HEAD") && parts.length === 2 && parts[1] === "state") {
      if (req.method === "HEAD") {
        res.writeHead(200, { ...headers, "Content-Type": "application/json; charset=utf-8" });
        res.end();
        return true;
      }
      sendRawJson(res, 200, {
        ok: true,
        room: transferStore.serializeRoomForDrop(room),
        items: transferStore.listItems(room.roomId, { forDrop: true }),
        lanApiBases: transferStore.buildDropLanApiBases(token),
        iceServers: getBrowserIceServers(),
      }, headers);
      return true;
    }

    // GET /api/drop/<token>/events (SSE)
    if (req.method === "GET" && parts.length === 2 && parts[1] === "events") {
      res.writeHead(200, {
        ...headers,
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      });
      res.write(`data: ${JSON.stringify({ type: "ready", roomId: room.roomId })}\n\n`);
      let set = dropSseClients.get(room.roomId);
      if (!set) {
        set = new Set();
        dropSseClients.set(room.roomId, set);
      }
      set.add(res);
      const keepAlive = setInterval(() => {
        try {
          if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
        } catch {}
      }, 20_000);
      keepAlive.unref?.();
      req.on("close", () => {
        clearInterval(keepAlive);
        set.delete(res);
        if (set.size === 0) dropSseClients.delete(room.roomId);
      });
      return true;
    }

    // POST /api/drop/<token>/text
    if (req.method === "POST" && parts.length === 2 && parts[1] === "text") {
      if (!transferStore.checkRateLimit(`drop:text:${ip}:${room.roomId}`, 30, 60_000)) {
        sendRawJson(res, 429, { ok: false, error: "Too many messages. Please slow down." }, headers);
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, 320 * 1024);
      } catch {
        sendRawJson(res, 400, { ok: false, error: "Invalid JSON body." }, headers);
        return true;
      }
      try {
        const item = transferStore.addTextItem(room.roomId, body.text || "", {
          senderName: String(body.senderName || "Guest").slice(0, 40),
        });
        if (room.roomId === PERSONAL_TRANSFER_ROOM_ID) {
          void transferCoordinator?.broadcastPersonalItem?.(item);
        }
        sendRawJson(res, 200, { ok: true, item: transferStore.serializeItemForDrop(item) }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Failed to send text." }, headers);
      }
      return true;
    }

    // POST /api/drop/<token>/upload/init
    if (req.method === "POST" && parts.length === 3 && parts[1] === "upload" && parts[2] === "init") {
      if (!transferStore.checkRateLimit(`drop:upinit:${ip}:${room.roomId}`, 40, 60_000)) {
        sendRawJson(res, 429, { ok: false, error: "Upload rate limit exceeded." }, headers);
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, 32 * 1024);
      } catch {
        sendRawJson(res, 400, { ok: false, error: "Invalid JSON body." }, headers);
        return true;
      }
      try {
        const init = await transferStore.initUpload(room.roomId, {
          fileName: body.name || "file",
          size: Number(body.size) || 0,
          mime: body.mime || "",
          senderName: String(body.senderName || "Guest").slice(0, 40),
          sha256: body.sha256 || "",
        });
        sendRawJson(res, 200, { ok: true, ...init }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Upload init failed." }, headers);
      }
      return true;
    }

    // POST /api/drop/<token>/upload/chunk?uploadId=...&offset=...
    if (req.method === "POST" && parts.length === 3 && parts[1] === "upload" && parts[2] === "chunk") {
      const uploadId = String(url.searchParams.get("uploadId") || "").trim();
      const offsetRaw = req.headers["x-drop-offset"] ?? url.searchParams.get("offset");
      const offset = offsetRaw !== null && offsetRaw !== undefined && offsetRaw !== "" ? Number(offsetRaw) : null;
      let rawBuf;
      try {
        rawBuf = await readRawBody(req, 4 * 1024 * 1024);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Invalid chunk." }, headers);
        return true;
      }
      try {
        const result = await transferStore.writeUploadChunk(uploadId, rawBuf, offset, { roomId: room.roomId });
        sendRawJson(res, 200, { ok: true, ...result }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, {
          ok: false,
          error: err?.message || "Chunk write failed.",
          ...(err?.expectedOffset !== undefined ? { expectedOffset: err.expectedOffset } : {}),
        }, headers);
      }
      return true;
    }

    // POST /api/drop/<token>/upload/complete
    if (req.method === "POST" && parts.length === 3 && parts[1] === "upload" && parts[2] === "complete") {
      let body;
      try {
        body = await readJsonBody(req, 16 * 1024);
      } catch {
        sendRawJson(res, 400, { ok: false, error: "Invalid JSON body." }, headers);
        return true;
      }
      try {
        const item = await transferStore.completeUpload(String(body.uploadId || ""), {
          roomId: room.roomId,
          expectedSha256: body.sha256 || "",
        });
        if (room.roomId === PERSONAL_TRANSFER_ROOM_ID) {
          void transferCoordinator?.broadcastPersonalItem?.(item);
        }
        sendRawJson(res, 200, { ok: true, item: transferStore.serializeItemForDrop(item) }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Upload complete failed." }, headers);
      }
      return true;
    }

    // GET/HEAD /api/drop/<token>/items/<itemId>/download | thumb
    if ((req.method === "GET" || req.method === "HEAD") && parts.length === 4 && parts[1] === "items") {
      const itemId = decodeURIComponent(parts[2] || "").trim();
      const action = parts[3];
      if (action !== "download" && action !== "thumb") {
        sendRawJson(res, 404, { ok: false, error: "Not found" }, headers);
        return true;
      }
      let opened;
      try {
        opened = await transferStore.openItemReadStream(itemId, {
          roomId: room.roomId,
          rangeHeader: action === "download" ? req.headers.range : "",
        });
      } catch (err) {
        sendRawJson(res, err?.statusCode || 404, { ok: false, error: err?.message || "File unavailable." }, headers);
        return true;
      }
      if (opened.range?.kind === "unsatisfiable") {
        res.writeHead(416, { ...headers, "Accept-Ranges": "bytes", "Content-Range": `bytes */${opened.totalSize}` });
        res.end();
        return true;
      }
      const isThumb = action === "thumb";
      if (isThumb && !isPreviewableRasterImageMime(opened.item.mime, opened.item.fileName)) {
        sendRawJson(res, 415, { ok: false, error: "Not a raster image." }, headers);
        return true;
      }
      const isPartial = opened.range?.kind === "range";
      const remoteAddr = clientIpKey(req);
      const via = String(url.searchParams.get("via") || "").toLowerCase();
      const transportTag =
        via === "lan" || via === "tunnel"
          ? via
          : /^(?:127\.|::1|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(remoteAddr)
            ? "lan"
            : "tunnel";

      const respHeaders = {
        ...headers,
        "Content-Type": isThumb ? opened.item.mime : "application/octet-stream",
        "Content-Disposition": isThumb ? "inline" : opened.contentDisposition,
        "Accept-Ranges": "bytes",
        "Content-Length": String(opened.contentLength),
        "X-Drop-Transport": transportTag,
        ...(opened.item.sha256 ? { "X-Drop-Sha256": opened.item.sha256 } : {}),
        ...(isPartial ? { "Content-Range": `bytes ${opened.start}-${opened.end}/${opened.totalSize}` } : {}),
      };
      res.writeHead(isPartial ? 206 : 200, respHeaders);
      if (req.method === "HEAD" || !opened.stream) {
        res.end();
        return true;
      }
      opened.stream.on("error", () => {
        try { if (!res.writableEnded) res.destroy(); } catch {}
      });
      res.on("close", () => {
        try { opened.stream.destroy(); } catch {}
      });
      opened.stream.pipe(res);
      return true;
    }

    // POST /api/drop/<token>/webrtc/signal
    if (req.method === "POST" && parts.length === 3 && parts[1] === "webrtc" && parts[2] === "signal") {
      let body;
      try {
        body = await readJsonBody(req, 128 * 1024);
      } catch {
        sendRawJson(res, 400, { ok: false, error: "Invalid signaling payload." }, headers);
        return true;
      }
      const action = String(body.action || "offer").trim().toLowerCase();
      const scopePrefix = `drop:${room.roomId}:`;
      if (action === "offer") {
        const sdp = String(body.sdp || "");
        if (!sdp.trim()) {
          sendRawJson(res, 400, { ok: false, error: "Missing SDP offer." }, headers);
          return true;
        }
        let peer = null;
        try {
          const p2pHandler = createScopedDropP2pHandler({
            roomId: room.roomId,
            transferStore,
          });
          peer = webrtcMgr.createPeer({
            clientId: `${scopePrefix}${randomUUID()}`,
            replaceExisting: false,
            onMessage: (ev) => {
              void p2pHandler.handleMessage(peer, ev);
            },
            onClose: () => {
              p2pHandler.abortActive();
            },
          });
          const ans = await peer.acceptOffer(sdp);
          sendRawJson(res, 200, {
            ok: true,
            peerId: ans.peerId,
            sdp: ans.sdp,
            candidates: ans.candidates,
            iceServers: getBrowserIceServers(),
          }, headers);
        } catch (err) {
          if (peer) { try { peer.close("drop_offer_failed"); } catch {} }
          sendRawJson(res, Number(err?.statusCode) === 429 ? 429 : 400, { ok: false, error: err?.message || "WebRTC offer failed." }, headers);
        }
        return true;
      }
      if (action === "candidate") {
        const peer = webrtcMgr.getPeer(String(body.peerId || "").trim());
        if (!peer || !String(peer.clientId || "").startsWith(scopePrefix)) {
          sendRawJson(res, 404, { ok: false, error: "WebRTC peer not found." }, headers);
          return true;
        }
        if (body.candidate) peer.addRemoteCandidate(String(body.candidate));
        sendRawJson(res, 200, { ok: true }, headers);
        return true;
      }
      if (action === "close") {
        const peer = webrtcMgr.getPeer(String(body.peerId || "").trim());
        if (peer && String(peer.clientId || "").startsWith(scopePrefix)) {
          peer.close("client_signal_close");
        }
        sendRawJson(res, 200, { ok: true }, headers);
        return true;
      }
      sendRawJson(res, 400, { ok: false, error: "Unsupported signaling action." }, headers);
      return true;
    }

    sendRawJson(res, 404, { ok: false, error: "Not found" }, headers);
    return true;
  }

  async function handleAuthenticatedApi(req, res, url, authState) {
    const pathname = url.pathname;
    if (!pathname.startsWith("/api/ui/transfer")) return false;
    const headers = { ...securityHeaders, "Cache-Control": "no-store" };

    // GET /api/ui/transfer/summary
    if (req.method === "GET" && pathname === "/api/ui/transfer/summary") {
      sendRawJson(res, 200, { ok: true, ...transferStore.getSummary() }, headers);
      return true;
    }

    // POST /api/ui/transfer/settings
    if (req.method === "POST" && pathname === "/api/ui/transfer/settings") {
      if (!requireFullWrite(authState, res)) return true;
      const body = await readJsonBody(req, 16 * 1024);
      try {
        const receiveDir = await transferStore.setReceiveDir(body.receiveDir || "");
        sendRawJson(res, 200, { ok: true, receiveDir }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Invalid receiveDir." }, headers);
      }
      return true;
    }

    // GET /api/ui/transfer/rooms
    if (req.method === "GET" && pathname === "/api/ui/transfer/rooms") {
      sendRawJson(res, 200, {
        ok: true,
        rooms: transferStore.listRooms(),
        receiveDir: transferStore.getReceiveDir(),
        peers: transferCoordinator.listOwnPeerDevices(),
      }, headers);
      return true;
    }

    // POST /api/ui/transfer/rooms (create temp drop room)
    if (req.method === "POST" && pathname === "/api/ui/transfer/rooms") {
      if (!requireFullWrite(authState, res)) return true;
      const body = await readJsonBody(req, 16 * 1024);
      try {
        const room = transferStore.createDropRoom({
          ttlKey: body.ttlKey || "1h",
          ttlMinutes: body.ttlMinutes || null,
          title: body.title || "",
        });
        const dropUrl = buildPublicDropUrl(req, config, room.token, transferStore);
        const lanUrls = transferStore.buildDropLanUrls(room.token);
        sendRawJson(res, 200, {
          ok: true,
          room,
          dropUrl,
          lanUrls,
          qrSvg: renderQrSvg(dropUrl, { size: 180, margin: 2 }),
        }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Create room failed." }, headers);
      }
      return true;
    }

    // Room subroutes: /api/ui/transfer/rooms/<roomId>/...
    const roomMatch = pathname.match(/^\/api\/ui\/transfer\/rooms\/([^/]+)(?:\/(.*))?$/);
    if (roomMatch) {
      const roomId = decodeURIComponent(roomMatch[1]);
      const sub = roomMatch[2] || "";

      if (req.method === "DELETE" && !sub) {
        if (!requireFullWrite(authState, res)) return true;
        const ok = transferStore.revokeDropRoom(roomId);
        sendRawJson(res, ok ? 200 : 404, { ok }, headers);
        return true;
      }

      if (req.method === "GET" && sub === "qr") {
        const room = transferStore.getRoom(roomId);
        if (!room) {
          sendRawJson(res, 404, { ok: false, error: "Room not found." }, headers);
          return true;
        }
        const dropUrl = buildPublicDropUrl(req, config, room.token, transferStore);
        const lanUrls = transferStore.buildDropLanUrls(room.token);
        sendRawJson(res, 200, {
          ok: true,
          roomId: room.roomId,
          dropUrl,
          lanUrls,
          qrSvg: renderQrSvg(dropUrl, { size: 180, margin: 2 }),
        }, headers);
        return true;
      }

      if (req.method === "POST" && sub === "rotate-token") {
        if (!requireFullWrite(authState, res)) return true;
        if (roomId !== PERSONAL_TRANSFER_ROOM_ID) {
          sendRawJson(res, 400, { ok: false, error: "Only personal room token can rotate." }, headers);
          return true;
        }
        const room = transferStore.rotatePersonalToken();
        const dropUrl = buildPublicDropUrl(req, config, room.token, transferStore);
        sendRawJson(res, 200, { ok: true, room, dropUrl, qrSvg: renderQrSvg(dropUrl, { size: 180, margin: 2 }) }, headers);
        return true;
      }

      if (req.method === "POST" && sub === "extend") {
        if (!requireFullWrite(authState, res)) return true;
        const body = await readJsonBody(req, 8 * 1024);
        const room = transferStore.extendDropRoom(roomId, { ttlKey: body.ttlKey || "1h" });
        if (!room) {
          sendRawJson(res, 404, { ok: false, error: "Drop room not found." }, headers);
          return true;
        }
        sendRawJson(res, 200, { ok: true, room }, headers);
        return true;
      }

      if (req.method === "GET" && sub === "items") {
        if (url.searchParams.get("sync") === "1" && roomId === PERSONAL_TRANSFER_ROOM_ID) {
          const peers = transferCoordinator.listOwnPeerDevices();
          await Promise.allSettled(peers.map((p) => transferCoordinator.syncPersonalFromPeer(p.deviceId)));
        }
        const items = transferStore.listItems(roomId, { limit: Number(url.searchParams.get("limit")) || 200 });
        sendRawJson(res, 200, { ok: true, roomId, items }, headers);
        return true;
      }

      if (req.method === "POST" && sub === "items/text") {
        if (!requireFullWrite(authState, res)) return true;
        const body = await readJsonBody(req, 320 * 1024);
        try {
          const item = transferStore.addTextItem(roomId, body.text || "", {
            senderDeviceId: "self",
            senderName: config?.state?.serverName || "LocalMCP",
          });
          if (roomId === PERSONAL_TRANSFER_ROOM_ID) {
            void transferCoordinator.broadcastPersonalItem(item);
          }
          sendRawJson(res, 200, { ok: true, item: transferStore.serializeItemForOwner(item) }, headers);
        } catch (err) {
          sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Send text failed." }, headers);
        }
        return true;
      }

      if (req.method === "POST" && sub === "items/local-files") {
        if (!requireFullWrite(authState, res)) return true;
        const body = await readJsonBody(req, 64 * 1024);
        try {
          const items = await transferStore.registerLocalFiles(roomId, body.paths || [], {
            senderDeviceId: "self",
            senderName: config?.state?.serverName || "LocalMCP",
          });
          if (roomId === PERSONAL_TRANSFER_ROOM_ID) {
            for (const item of items) {
              void transferCoordinator.broadcastPersonalItem(item);
            }
          }
          sendRawJson(res, 200, {
            ok: true,
            items: items.map((it) => transferStore.serializeItemForOwner(it)),
          }, headers);
        } catch (err) {
          sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Register files failed." }, headers);
        }
        return true;
      }

      if (req.method === "POST" && sub === "items/upload/init") {
        if (!requireFullWrite(authState, res)) return true;
        const body = await readJsonBody(req, 32 * 1024);
        try {
          const init = await transferStore.initUpload(roomId, {
            fileName: body.name || "file",
            size: Number(body.size) || 0,
            mime: body.mime || "",
            senderDeviceId: "self",
            senderName: String(body.senderName || config?.state?.serverName || "Web").slice(0, 60),
            sha256: body.sha256 || "",
          });
          sendRawJson(res, 200, { ok: true, ...init, chunkBytes: TRANSFER_CHUNK_BYTES }, headers);
        } catch (err) {
          sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Init upload failed." }, headers);
        }
        return true;
      }

      if (req.method === "POST" && sub === "items/upload/chunk") {
        if (!requireFullWrite(authState, res)) return true;
        const uploadId = String(url.searchParams.get("uploadId") || "").trim();
        const offsetRaw = req.headers["x-drop-offset"] ?? url.searchParams.get("offset");
        const offset = offsetRaw !== null && offsetRaw !== undefined && offsetRaw !== "" ? Number(offsetRaw) : null;
        try {
          const buf = await readRawBody(req, 4 * 1024 * 1024);
          const result = await transferStore.writeUploadChunk(uploadId, buf, offset, { roomId });
          sendRawJson(res, 200, { ok: true, ...result }, headers);
        } catch (err) {
          sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Chunk failed." }, headers);
        }
        return true;
      }

      if (req.method === "POST" && sub === "items/upload/complete") {
        if (!requireFullWrite(authState, res)) return true;
        const body = await readJsonBody(req, 16 * 1024);
        try {
          const item = await transferStore.completeUpload(String(body.uploadId || ""), {
            roomId,
            expectedSha256: body.sha256 || "",
          });
          if (roomId === PERSONAL_TRANSFER_ROOM_ID) {
            void transferCoordinator.broadcastPersonalItem(item);
          }
          sendRawJson(res, 200, { ok: true, item: transferStore.serializeItemForOwner(item) }, headers);
        } catch (err) {
          sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Complete failed." }, headers);
        }
        return true;
      }

      const itemMatch = sub.match(/^items\/([^/]+)(?:\/(receive|download|thumb))?$/);
      if (itemMatch) {
        const itemId = decodeURIComponent(itemMatch[1]);
        const itemAct = itemMatch[2] || "";
        if (req.method === "DELETE" && !itemAct) {
          if (!requireFullWrite(authState, res)) return true;
          const ok = transferStore.deleteItem(itemId);
          sendRawJson(res, ok ? 200 : 404, { ok }, headers);
          return true;
        }
        if (req.method === "POST" && itemAct === "receive") {
          if (!requireFullWrite(authState, res)) return true;
          const body = await readJsonBody(req, 16 * 1024).catch(() => ({}));
          try {
            const result = await transferCoordinator.receiveRoomItem(itemId, {
              destPath: String(body?.destPath || ""),
            });
            sendRawJson(res, 200, result, headers);
          } catch (err) {
            sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Receive failed." }, headers);
          }
          return true;
        }
        if ((req.method === "GET" || req.method === "HEAD") && (itemAct === "download" || itemAct === "thumb")) {
          try {
            const opened = await transferStore.openItemReadStream(itemId, {
              roomId,
              rangeHeader: itemAct === "download" ? req.headers.range : "",
            });
            if (opened.range?.kind === "unsatisfiable") {
              res.writeHead(416, { ...headers, "Accept-Ranges": "bytes", "Content-Range": `bytes */${opened.totalSize}` });
              res.end();
              return true;
            }
            const isThumb = itemAct === "thumb";
            const respHeaders = {
              ...headers,
              "X-Content-Type-Options": "nosniff",
              "Content-Security-Policy": "sandbox",
              "Content-Type": isThumb ? opened.item.mime : "application/octet-stream",
              "Content-Disposition": isThumb ? "inline" : opened.contentDisposition,
              "Accept-Ranges": "bytes",
              "Content-Length": String(opened.contentLength),
              ...(opened.range?.kind === "range" ? { "Content-Range": `bytes ${opened.start}-${opened.end}/${opened.totalSize}` } : {}),
            };
            res.writeHead(opened.range?.kind === "range" ? 206 : 200, respHeaders);
            if (req.method === "HEAD" || !opened.stream) {
              res.end();
              return true;
            }
            opened.stream.on("error", () => { try { if (!res.writableEnded) res.destroy(); } catch {} });
            res.on("close", () => { try { opened.stream.destroy(); } catch {} });
            opened.stream.pipe(res);
          } catch (err) {
            sendRawJson(res, err?.statusCode || 404, { ok: false, error: err?.message || "Download failed." }, headers);
          }
          return true;
        }
      }
    }

    // Dual-pane FS routes (strict full/owner permission required)
    if (req.method === "GET" && pathname === "/api/ui/transfer/fs/roots") {
      if (!requireFullWrite(authState, res)) return true;
      try {
        const deviceId = String(url.searchParams.get("deviceId") || "local");
        const result = await transferCoordinator.listFsRoots(deviceId);
        sendRawJson(res, 200, { ok: true, ...result }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Failed to list roots." }, headers);
      }
      return true;
    }

    if (req.method === "GET" && pathname === "/api/ui/transfer/fs/list") {
      if (!requireFullWrite(authState, res)) return true;
      try {
        const deviceId = String(url.searchParams.get("deviceId") || "local");
        const dirPath = String(url.searchParams.get("path") || "");
        const result = await transferCoordinator.listFsDir(deviceId, dirPath);
        sendRawJson(res, 200, { ok: true, ...result }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Failed to list directory." }, headers);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/transfer/fs/mkdir") {
      if (!requireFullWrite(authState, res)) return true;
      const body = await readJsonBody(req, 16 * 1024);
      try {
        const result = await transferCoordinator.mkdirFs(body.deviceId || "local", body.parentPath || "", body.name || "");
        sendRawJson(res, 200, { ok: true, ...result }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Failed to create folder." }, headers);
      }
      return true;
    }

    // Transfer queue job routes
    if (req.method === "GET" && pathname === "/api/ui/transfer/jobs") {
      sendRawJson(res, 200, { ok: true, jobs: transferStore.listJobs() }, headers);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/transfer/jobs/start") {
      if (!requireFullWrite(authState, res)) return true;
      const body = await readJsonBody(req, 32 * 1024);
      try {
        const items = Array.isArray(body.items) && body.items.length > 0
          ? body.items
          : [{ sourcePath: body.sourcePath, fileName: body.fileName, totalBytes: body.totalBytes }];
        const created = [];
        for (const it of items.slice(0, 50)) {
          if (!it?.sourcePath) continue;
          const job = await transferCoordinator.startDeviceJob({
            direction: body.direction === "push" ? "push" : "pull",
            peerDeviceId: body.peerDeviceId || "",
            sourcePath: it.sourcePath,
            destDir: body.destDir || "",
            fileName: it.fileName || path.basename(String(it.sourcePath)),
            totalBytes: Number(it.totalBytes) || 0,
          });
          created.push(job);
        }
        sendRawJson(res, 200, { ok: true, jobs: created }, headers);
      } catch (err) {
        sendRawJson(res, err?.statusCode || 400, { ok: false, error: err?.message || "Failed to start job." }, headers);
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/ui/transfer/jobs/clear-finished") {
      if (!requireFullWrite(authState, res)) return true;
      sendRawJson(res, 200, { ok: true, ...transferStore.clearFinishedJobs() }, headers);
      return true;
    }

    const jobMatch = pathname.match(/^\/api\/ui\/transfer\/jobs\/([^/]+)\/(pause|resume|cancel)$/);
    if (req.method === "POST" && jobMatch) {
      if (!requireFullWrite(authState, res)) return true;
      const jobId = decodeURIComponent(jobMatch[1]);
      const act = jobMatch[2];
      const ok =
        act === "pause"
          ? transferCoordinator.pauseJob(jobId)
          : act === "resume"
            ? transferCoordinator.resumeJob(jobId)
            : transferCoordinator.cancelJob(jobId);
      sendRawJson(res, ok ? 200 : 404, { ok }, headers);
      return true;
    }

    sendRawJson(res, 404, { ok: false, error: "Not found" }, headers);
    return true;
  }

  return {
    handleStoreEvent,
    handlePublicDropPage,
    handlePublicDropApi,
    handleAuthenticatedApi,
    dispose() {
      for (const set of dropSseClients.values()) {
        for (const res of set) {
          try { res.end(); } catch {}
        }
      }
      dropSseClients.clear();
    },
  };
}
