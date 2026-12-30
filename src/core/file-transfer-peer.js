import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isSensitiveReadOnlyPath } from "./config.js";
import {
  PERSONAL_TRANSFER_ROOM_ID,
  resolveUniqueTargetPath,
  sanitizeDropFilename,
  stripWindowsVerbatimPrefix,
  TRANSFER_CHUNK_BYTES,
} from "./file-transfer-store.js";
import { CROSS_DEVICE_CHUNK_BYTES, extractPhoneToolPayload } from "../peers/phone-file-bridge.js";
import { hasDirectOwnDeviceTrust } from "../peers/store.js";

const STREAM_PULL_KIND = "file_transfer_pull";
const STREAM_PUSH_KIND = "file_transfer_push";

const HEADER_PREFIX = "LMCP_FT_HDR ";
const SHA_PREFIX = "LMCP_FT_END ";
const ERR_PREFIX = "LMCP_FT_ERR ";

function makeErr(code, message, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function getCommonLocalRoots(config) {
  const home = os.homedir();
  const candidates = [
    { id: "downloads", label: "Downloads", path: path.join(home, "Downloads") },
    { id: "desktop", label: "Desktop", path: path.join(home, "Desktop") },
    { id: "documents", label: "Documents", path: path.join(home, "Documents") },
  ];
  const allowed = Array.isArray(config?.state?.allowedRoots) ? config.state.allowedRoots : [];
  for (const r of allowed) {
    const abs = path.resolve(String(r || ""));
    if (abs && !candidates.some((c) => path.resolve(c.path).toLowerCase() === abs.toLowerCase())) {
      candidates.push({ id: `root_${candidates.length}`, label: path.basename(abs) || abs, path: abs });
    }
  }
  candidates.push({ id: "home", label: "Home", path: home });
  return candidates;
}

async function listLocalFsRoots(config) {
  const out = [];
  for (const item of getCommonLocalRoots(config)) {
    try {
      const real = stripWindowsVerbatimPrefix(await realpath(item.path));
      if (isSensitiveReadOnlyPath(real)) continue;
      const st = await stat(real);
      if (!st.isDirectory()) continue;
      out.push({ id: item.id, label: item.label, path: real });
    } catch {}
  }
  if (process.platform === "win32") {
    for (let code = 67; code <= 90; code += 1) {
      const drive = `${String.fromCharCode(code)}:\\`;
      try {
        const st = await stat(drive);
        if (st.isDirectory()) {
          out.push({ id: `drive_${String.fromCharCode(code)}`, label: `${String.fromCharCode(code)}:`, path: drive });
        }
      } catch {}
    }
  } else {
    out.push({ id: "root_fs", label: "/", path: "/" });
  }
  return out;
}

async function assertSafeLocalFsDir(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw makeErr("INVALID_PATH", "Directory path is required.", 400);
  }
  if (rawPath.includes("\0")) {
    throw makeErr("INVALID_PATH", "Invalid path.", 400);
  }
  const abs = path.resolve(rawPath.trim());
  const real = stripWindowsVerbatimPrefix(await realpath(abs));
  if (isSensitiveReadOnlyPath(abs) || isSensitiveReadOnlyPath(real)) {
    throw makeErr("SENSITIVE_PATH_BLOCKED", "Sensitive path blocked by sensitive path guard.", 403);
  }
  const st = await stat(real);
  if (!st.isDirectory()) {
    throw makeErr("NOT_A_DIRECTORY", "Target path is not a directory.", 400);
  }
  return real;
}

async function listLocalFsDir(rawPath) {
  const dir = await assertSafeLocalFsDir(rawPath);
  const dirents = await readdir(dir, { withFileTypes: true });
  const entries = [];
  for (const d of dirents) {
    if (d.name === "." || d.name === "..") continue;
    const fullPath = path.join(dir, d.name);
    if (isSensitiveReadOnlyPath(fullPath)) continue;
    let isDir = d.isDirectory();
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = await stat(fullPath);
      isDir = st.isDirectory();
      size = isDir ? 0 : st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    entries.push({
      name: d.name,
      path: fullPath,
      isDir,
      size,
      mtimeMs,
    });
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const parent = path.dirname(dir);
  return {
    path: dir,
    parent: parent !== dir ? parent : "",
    entries: entries.slice(0, 600),
    truncated: entries.length > 600,
  };
}

async function mkdirLocalFs(parentDir, folderName) {
  const base = await assertSafeLocalFsDir(parentDir);
  const safe = sanitizeDropFilename(folderName, "");
  if (!safe || safe === "." || safe === "..") {
    throw makeErr("INVALID_NAME", "Invalid folder name.", 400);
  }
  const target = path.join(base, safe);
  if (isSensitiveReadOnlyPath(target)) {
    throw makeErr("SENSITIVE_PATH_BLOCKED", "Sensitive path blocked by sensitive path guard.", 403);
  }
  await mkdir(target, { recursive: false });
  return { path: stripWindowsVerbatimPrefix(await realpath(target)), name: safe };
}

function readStreamControlLine(stream, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let acc = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => {
      cleanup();
      reject(makeErr("STREAM_HEADER_TIMEOUT", "Timed out waiting for stream header.", 504));
    }, timeoutMs);
    timer.unref?.();

    const cleanup = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.off?.("data", onData);
      stream.off?.("error", onErr);
      stream.off?.("close", onClose);
      stream.off?.("end", onClose);
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      acc = acc.length ? Buffer.concat([acc, buf]) : buf;
      const idx = acc.indexOf(0x0a); // '\n'
      if (idx >= 0) {
        const line = acc.subarray(0, idx).toString("utf8");
        const rest = acc.subarray(idx + 1);
        stream.pause?.();
        cleanup();
        resolve({ line, rest });
      } else if (acc.length > 64 * 1024) {
        cleanup();
        reject(makeErr("STREAM_HEADER_TOO_LARGE", "Stream header exceeded limit.", 400));
      }
    };
    const onErr = (err) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      reject(makeErr("STREAM_CLOSED", "Stream closed before header.", 502));
    };

    stream.on("data", onData);
    stream.once("error", onErr);
    stream.once("close", onClose);
    stream.once("end", onClose);
  });
}

function createLineAndBinaryReader(stream, initialRest = Buffer.alloc(0)) {
  const queue = [];
  let ended = Boolean(stream?.readableEnded || stream?.destroyed);
  let streamErr = null;
  let waiter = null;

  if (initialRest && initialRest.length > 0) queue.push(initialRest);

  const wake = () => {
    if (!waiter) return;
    const fn = waiter;
    waiter = null;
    fn();
  };

  const onData = (chunk) => {
    queue.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    wake();
  };
  const onEnd = () => {
    ended = true;
    wake();
  };
  const onErr = (err) => {
    streamErr = err;
    ended = true;
    wake();
  };

  stream.on("data", onData);
  stream.once("end", onEnd);
  stream.once("error", onErr);

  return {
    async next() {
      while (queue.length === 0 && !ended) {
        await new Promise((r) => {
          waiter = r;
        });
      }
      if (queue.length > 0) return queue.shift();
      if (streamErr) throw streamErr;
      return null;
    },
    dispose() {
      stream.off?.("data", onData);
      stream.off?.("end", onEnd);
      stream.off?.("error", onErr);
    },
  };
}

function isPhonePeerRecord(peer) {
  if (!peer) return false;
  const osName = String(peer.os || peer.platform || peer.deviceType || "").toLowerCase();
  if (osName === "android" && peer.contactType !== "contact") return true;
  if (Array.isArray(peer.capabilities) && peer.capabilities.includes("phone_files")) return true;
  return false;
}

function computeSpeed(prevBytes, nextBytes, dtMs) {
  if (dtMs <= 0) return 0;
  return Math.max(0, Math.round(((nextBytes - prevBytes) * 1000) / dtMs));
}

function waitWritable(stream) {
  if (typeof stream.write !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    stream.once?.("drain", finish);
    setTimeout(finish, 15).unref?.();
  });
}

function parsePeerTier(transportMgr, peerDeviceId) {
  try {
    const link = transportMgr?.getPeerLinkState?.(peerDeviceId);
    const tier = String(link?.tier || "").trim().toLowerCase();
    if (tier === "lan" || tier === "ipv6" || tier === "p2p_udp" || tier === "relay") return tier;
    return link?.routeMode === "direct" ? "lan" : "relay";
  } catch {
    return "relay";
  }
}

export function createFileTransferCoordinator({
  config,
  transferStore,
  peerStore = null,
  peerTransport = null,
  peerGateway = null,
} = {}) {
  const activeJobControllers = new Map(); // jobId -> { abort: () => void, mode: "pause"|"cancel" }

  function resolveOwnPeer(deviceId) {
    if (!peerStore) return null;
    const clean = String(deviceId || "").trim();
    if (!clean) return null;
    const dev = peerStore.getDevice?.(clean) || peerStore.listDevices?.().find((d) => d.deviceId === clean) || null;
    if (!dev || dev.contactType === "contact") return null;
    return dev;
  }

  function listOwnPeerDevices() {
    if (!peerStore?.listDevices) return [];
    return peerStore.listDevices().filter((d) => d && d.contactType !== "contact" && d.deviceId !== peerStore.getSelfDeviceId?.());
  }

  function isPeerReadOnly(peer) {
    const perm = String(peer?.permission || "").toLowerCase();
    return Boolean(config?.state?.readOnly || perm === "readonly");
  }

  async function broadcastPersonalItem(item) {
    if (!item || item.roomId !== PERSONAL_TRANSFER_ROOM_ID) return;
    if (!peerTransport?.sendRpc) return;
    const peers = listOwnPeerDevices();
    const payload = {
      jsonrpc: "2.0",
      id: `ft_${item.itemId}`,
      method: "transfer/item_announce",
      params: {
        itemId: item.itemId,
        kind: item.kind,
        senderName: item.senderName,
        textContent: item.textContent,
        fileName: item.fileName,
        fileSize: item.fileSize,
        mime: item.mime,
        sha256: item.sha256,
        createdAtMs: item.createdAtMs,
      },
    };
    await Promise.allSettled(
      peers.map(async (peer) => {
        if (isPhonePeerRecord(peer)) return;
        const link = peerTransport.getPeerLinkState?.(peer.deviceId);
        if (!link?.connected) return;
        try {
          await peerTransport.sendRpc(peer.deviceId, payload, 5000);
        } catch {}
      })
    );
  }

  async function syncPersonalFromPeer(peerDeviceId) {
    const peer = resolveOwnPeer(peerDeviceId);
    if (!peer || isPhonePeerRecord(peer) || !peerTransport?.sendRpc) return 0;
    try {
      const res = await peerTransport.sendRpc(
        peer.deviceId,
        { jsonrpc: "2.0", id: `ftsync_${Date.now()}`, method: "transfer/list_items", params: { limit: 80 } },
        8000
      );
      const items = Array.isArray(res?.items) ? res.items : [];
      let added = 0;
      for (const it of items) {
        if (!it?.itemId) continue;
        const before = transferStore.listItems(PERSONAL_TRANSFER_ROOM_ID).length;
        transferStore.registerPeerAnnouncedItem(it, {
          fromPeerId: peer.deviceId,
          fromAlias: peer.alias || peer.hostname || peer.deviceId,
        });
        const after = transferStore.listItems(PERSONAL_TRANSFER_ROOM_ID).length;
        if (after > before) added += 1;
      }
      return added;
    } catch {
      return 0;
    }
  }

  /**
   * Inbound RPC handler invoked from peer mcp-gateway for transfer/* methods.
   */
  async function handleInboundTransferRpc(method, params = {}, context = {}) {
    const peerId = String(context.peerDeviceId || "").trim();
    const peerRecord = context.localRecord || resolveOwnPeer(peerId);
    if (!peerRecord || peerRecord.contactType === "contact") {
      throw makeErr("PEER_PERMISSION_DENIED", "External contacts cannot access device file transfer.", 403);
    }
    const trust = hasDirectOwnDeviceTrust(peerRecord);
    if (!trust && context.permission === "readonly" && method !== "transfer/list_items" && method !== "transfer/item_announce") {
      throw makeErr("PEER_PERMISSION_DENIED", "Readonly peer cannot invoke this transfer method.", 403);
    }

    if (method === "transfer/item_announce") {
      const item = transferStore.registerPeerAnnouncedItem(params, {
        fromPeerId: peerId,
        fromAlias: peerRecord.alias || peerRecord.hostname || peerId,
      });
      return { ok: true, itemId: item.itemId };
    }
    if (method === "transfer/list_items") {
      const raw = transferStore.listItems(PERSONAL_TRANSFER_ROOM_ID, { limit: Number(params.limit) || 80 });
      const items = raw
        .filter((it) => it.sourceMode !== "peer_ref")
        .map((it) => ({
          itemId: it.itemId,
          kind: it.kind,
          senderName: it.senderName,
          textContent: it.textContent,
          fileName: it.fileName,
          fileSize: it.fileSize,
          mime: it.mime,
          sha256: it.sha256,
          createdAtMs: it.createdAtMs,
        }));
      return { ok: true, items };
    }

    if (method === "transfer/fs_roots") {
      if (isPeerReadOnly(peerRecord) || config?.state?.readOnly) {
        throw makeErr("PEER_PERMISSION_DENIED", "Filesystem browse blocked in readonly mode.", 403);
      }
      return { ok: true, roots: await listLocalFsRoots(config) };
    }
    if (method === "transfer/fs_list") {
      if (isPeerReadOnly(peerRecord) || config?.state?.readOnly) {
        throw makeErr("PEER_PERMISSION_DENIED", "Filesystem browse blocked in readonly mode.", 403);
      }
      return { ok: true, ...(await listLocalFsDir(params.path || "")) };
    }
    if (method === "transfer/fs_mkdir") {
      if (isPeerReadOnly(peerRecord) || config?.state?.readOnly) {
        throw makeErr("PEER_PERMISSION_DENIED", "mkdir blocked in readonly mode.", 403);
      }
      return { ok: true, ...(await mkdirLocalFs(params.parentPath || "", params.name || "")) };
    }
    throw makeErr("METHOD_NOT_FOUND", `Unknown transfer RPC method: ${method}`, 404);
  }

  /**
   * Inbound PeerStream handler for zero-copy streaming pull & push.
   */
  async function handleInboundTransferStream(stream, { deviceId = "", meta = {}, peerRecord = null } = {}) {
    const kind = String(meta?.kind || "").trim();
    if (kind !== STREAM_PULL_KIND && kind !== STREAM_PUSH_KIND) return false;

    const record = peerRecord || resolveOwnPeer(deviceId);
    if (!record || record.contactType === "contact") {
      stream.write(`${ERR_PREFIX}${JSON.stringify({ code: "PEER_PERMISSION_DENIED", message: "Forbidden." })}\n`);
      stream.end();
      return true;
    }

    if (kind === STREAM_PULL_KIND) {
      let opened = null;
      let fileStream = null;
      try {
        const startOffset = Math.max(0, Math.floor(Number(meta.offset) || 0));
        if (meta.itemId) {
          opened = await transferStore.openItemReadStream(String(meta.itemId), {
            roomId: PERSONAL_TRANSFER_ROOM_ID,
            startOffset,
          });
          if (opened.range?.kind === "unsatisfiable") {
            throw makeErr("INVALID_OFFSET", "Offset exceeds file size.", 416);
          }
          fileStream = opened.stream;
          const hdr = {
            ok: true,
            fileName: opened.item.fileName,
            totalBytes: opened.totalSize,
            offset: startOffset,
            mime: opened.item.mime,
          };
          stream.write(`${HEADER_PREFIX}${JSON.stringify(hdr)}\n`);
        } else if (meta.path) {
          if (isPeerReadOnly(record) || config?.state?.readOnly) {
            throw makeErr("PEER_PERMISSION_DENIED", "Pulling arbitrary path blocked in readonly mode.", 403);
          }
          const checked = await transferStore.assertSafeLocalReadableFile(String(meta.path));
          if (startOffset > checked.stat.size) {
            throw makeErr("INVALID_OFFSET", "Offset exceeds file size.", 416);
          }
          const hdr = {
            ok: true,
            fileName: sanitizeDropFilename(path.basename(checked.realPath)),
            totalBytes: checked.stat.size,
            offset: startOffset,
            mime: "application/octet-stream",
          };
          stream.write(`${HEADER_PREFIX}${JSON.stringify(hdr)}\n`);
          fileStream =
            checked.stat.size === 0 || startOffset === checked.stat.size
              ? null
              : createReadStream(checked.realPath, {
                  start: startOffset,
                  end: checked.stat.size - 1,
                  highWaterMark: TRANSFER_CHUNK_BYTES,
                });
        } else {
          throw makeErr("INVALID_ARGS", "itemId or path is required.", 400);
        }

        const hash = createHash("sha256");
        let sent = 0;
        if (fileStream) {
            if (fileStream) {
          for await (const rawChunk of fileStream) {
            if (stream.destroyed || stream.closed) break;
            const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            hash.update(buf);
            sent += buf.length;
            if (!stream.write(buf)) {
              await waitWritable(stream);
            }
          }
        }
        }
        stream.write(`${SHA_PREFIX}${JSON.stringify({ sentBytes: sent, chunkSha256: hash.digest("hex") })}\n`);
        stream.end();
      } catch (err) {
        try { fileStream?.destroy?.(); } catch {}
        stream.write(`${ERR_PREFIX}${JSON.stringify({ code: err?.code || "PULL_FAILED", message: err?.message || "Pull failed." })}\n`);
        stream.end();
      }
      return true;
    }

    if (kind === STREAM_PUSH_KIND) {
      if (isPeerReadOnly(record) || config?.state?.readOnly) {
        stream.write(`${ERR_PREFIX}${JSON.stringify({ code: "PEER_PERMISSION_DENIED", message: "Push blocked in readonly mode." })}\n`);
        stream.end();
        return true;
      }
      let partPath = "";
      let ws = null;
      const reader = createLineAndBinaryReader(stream);
      try {
        const destDir = meta.destDir
          ? await assertSafeLocalFsDir(String(meta.destDir))
          : transferStore.getReceiveDir();
        await mkdir(destDir, { recursive: true });
        const safeName = sanitizeDropFilename(meta.fileName || "file");
        const { targetPath, fileName } = await resolveUniqueTargetPath(destDir, safeName);
        partPath = `${targetPath}.lmcp-${Date.now().toString(36)}.part`;
        ws = createWriteStream(partPath, { flags: "w" });
        const hash = createHash("sha256");
        let received = 0;
        const maxBytes = 4 * 1024 * 1024 * 1024;
        const expectedTotal = Math.max(0, Number(meta.totalBytes) || 0);
        let remainingExpected = expectedTotal;
        stream.resume?.();
        try {
          while (true) {
            const chunk = await reader.next();
            if (chunk === null) break;
            if (received + chunk.length > maxBytes) {
              throw makeErr("FILE_TOO_LARGE", "Push file exceeds 4 GiB limit.", 413);
            }
            const take = expectedTotal > 0 ? Math.min(chunk.length, remainingExpected) : chunk.length;
            if (take > 0) {
              const part = take < chunk.length ? chunk.subarray(0, take) : chunk;
              hash.update(part);
              received += part.length;
              if (expectedTotal > 0) remainingExpected -= part.length;
              if (!ws.write(part)) {
                await new Promise((r) => ws.once("drain", r));
              }
            }
            if (expectedTotal > 0 && remainingExpected <= 0) break;
          }
        } finally {
          reader.dispose();
        }
        await new Promise((resolve, reject) => {
          ws.end((err) => (err ? reject(err) : resolve(true)));
        });
        ws = null;
        if (expectedTotal > 0 && received < expectedTotal) {
          throw makeErr("INCOMPLETE_UPLOAD", `Push stream ended early (${received}/${expectedTotal}).`, 502);
        }
        await rename(partPath, targetPath);
        partPath = "";
        const actualSha = hash.digest("hex");
        stream.write(`${SHA_PREFIX}${JSON.stringify({ ok: true, targetPath, fileName, receivedBytes: received, sha256: actualSha })}\n`);
        stream.end();
      } catch (err) {
        try { ws?.destroy?.(); } catch {}
        if (partPath) await rm(partPath, { force: true }).catch(() => {});
        stream.write(`${ERR_PREFIX}${JSON.stringify({ code: err?.code || "PUSH_FAILED", message: err?.message || "Push failed." })}\n`);
        stream.end();
      }
      return true;
    }
    return false;
  }

  /**
   * Call Android phone_files tool via gateway for backward compatibility with 0.3.2 / 0.3.3-beta.4 APK.
   */
  async function callPhoneFiles(peerDeviceId, args) {
    if (!peerGateway?.executeToolCall) {
      throw makeErr("PHONE_BRIDGE_UNAVAILABLE", "Peer gateway is unavailable for phone_files.", 503);
    }
    const raw = await peerGateway.executeToolCall({
      name: "phone_files",
      arguments: args,
      device: peerDeviceId,
    });
    const parsed = extractPhoneToolPayload(raw);
    if (!parsed.ok) {
      throw makeErr(parsed.errorCode || "PHONE_FILES_ERROR", parsed.error || "phone_files call failed.", 502);
    }
    return parsed.data;
  }

  async function listFsRoots(deviceId = "local") {
    if (!deviceId || deviceId === "local") {
      return { deviceId: "local", isPhone: false, roots: await listLocalFsRoots(config) };
    }
    const peer = resolveOwnPeer(deviceId);
    if (!peer) throw makeErr("PEER_NOT_FOUND", "Peer device not found or forbidden.", 404);
    if (isPhonePeerRecord(peer)) {
      return {
        deviceId: peer.deviceId,
        isPhone: true,
        roots: [
          { id: "inbox", label: "Inbox", path: "inbox:" },
          { id: "storage", label: "Storage", path: "storage:" },
        ],
      };
    }
    const res = await peerTransport.sendRpc(
      peer.deviceId,
      { jsonrpc: "2.0", id: `fsr_${Date.now()}`, method: "transfer/fs_roots", params: {} },
      10_000
    );
    return { deviceId: peer.deviceId, isPhone: false, roots: Array.isArray(res?.roots) ? res.roots : [] };
  }

  async function listFsDir(deviceId = "local", targetPath = "") {
    if (!deviceId || deviceId === "local") {
      return { deviceId: "local", isPhone: false, ...(await listLocalFsDir(targetPath)) };
    }
    const peer = resolveOwnPeer(deviceId);
    if (!peer) throw makeErr("PEER_NOT_FOUND", "Peer device not found or forbidden.", 404);
    if (isPhonePeerRecord(peer)) {
      const raw = String(targetPath || "inbox:");
      const location = raw.startsWith("storage:") ? "storage" : "inbox";
      const relPath = raw.replace(/^(?:storage|inbox):\/?/, "");
      const data = await callPhoneFiles(peer.deviceId, { action: "list", location, path: relPath || "" });
      const items = Array.isArray(data.entries) ? data.entries : Array.isArray(data.items) ? data.items : [];
      const mapped = items.map((e) => {
        const name = String(e.name || path.basename(String(e.path || "")));
        const subRel = relPath ? `${relPath}/${name}` : name;
        return {
          name,
          path: `${location}:${subRel}`,
          isDir: Boolean(e.is_dir || e.isDir || e.type === "dir" || e.type === "directory"),
          size: Number(e.size || 0),
          mtimeMs: Number(e.mtime_ms || e.mtimeMs || 0),
        };
      });
      const parentRel = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "";
      return {
        deviceId: peer.deviceId,
        isPhone: true,
        path: `${location}:${relPath}`,
        parent: relPath ? `${location}:${parentRel}` : "",
        entries: mapped,
      };
    }
    const res = await peerTransport.sendRpc(
      peer.deviceId,
      { jsonrpc: "2.0", id: `fsl_${Date.now()}`, method: "transfer/fs_list", params: { path: targetPath } },
      15_000
    );
    return {
      deviceId: peer.deviceId,
      isPhone: false,
      path: res?.path || targetPath,
      parent: res?.parent || "",
      entries: Array.isArray(res?.entries) ? res.entries : [],
      truncated: Boolean(res?.truncated),
    };
  }

  async function mkdirFs(deviceId = "local", parentPath = "", name = "") {
    if (!deviceId || deviceId === "local") {
      return await mkdirLocalFs(parentPath, name);
    }
    const peer = resolveOwnPeer(deviceId);
    if (!peer) throw makeErr("PEER_NOT_FOUND", "Peer device not found or forbidden.", 404);
    if (isPhonePeerRecord(peer)) {
      const raw = String(parentPath || "inbox:");
      const location = raw.startsWith("storage:") ? "storage" : "inbox";
      const rel = raw.replace(/^(?:storage|inbox):\/?/, "");
      const safe = sanitizeDropFilename(name, "");
      const targetRel = rel ? `${rel}/${safe}` : safe;
      await callPhoneFiles(peer.deviceId, { action: "mkdir", location, path: targetRel });
      return { path: `${location}:${targetRel}`, name: safe };
    }
    return await peerTransport.sendRpc(
      peer.deviceId,
      { jsonrpc: "2.0", id: `fsm_${Date.now()}`, method: "transfer/fs_mkdir", params: { parentPath, name } },
      10_000
    );
  }

  async function runPullJob(job, { remoteItemId = "", remotePath = "", destPath = "", onDone = null } = {}) {
    const peer = resolveOwnPeer(job.peerDeviceId);
    if (!peer) {
      transferStore.updateJob(job.jobId, { status: "error", error: "Peer not found." });
      return;
    }

    const ctrl = { abort: () => {}, mode: "" };
    activeJobControllers.set(job.jobId, ctrl);
    let aborted = false;

    const baseDir = destPath ? path.dirname(path.resolve(destPath)) : transferStore.getReceiveDir();
    let finalTarget = destPath ? path.resolve(destPath) : job.targetPath;
    if (!finalTarget) {
      const unique = await resolveUniqueTargetPath(baseDir, job.fileName);
      finalTarget = unique.targetPath;
    }
    const partPath = `${finalTarget}.lmcp.part`;

    let existingOffset = 0;
    try {
      const st = await stat(partPath);
      if (st.isFile() && st.size > 0) existingOffset = st.size;
    } catch {}

    const tier = parsePeerTier(peerTransport, peer.deviceId);
    transferStore.updateJob(job.jobId, {
      status: "running",
      targetPath: finalTarget,
      transferredBytes: existingOffset,
      transport: tier,
      error: "",
    });

    if (isPhonePeerRecord(peer)) {
      try {
        const raw = String(remotePath || "inbox:");
        const location = raw.startsWith("storage:") ? "storage" : "inbox";
        const rel = raw.replace(/^(?:storage|inbox):\/?/, "");
        await mkdir(path.dirname(finalTarget), { recursive: true });
        const fh = await open(partPath, existingOffset > 0 ? "a" : "w");
        let offset = existingOffset;
        const hash = createHash("sha256");
        const startTime = Date.now();
        ctrl.abort = () => { aborted = true; };
        try {
          while (!aborted) {
            const data = await callPhoneFiles(peer.deviceId, {
              action: "read",
              location,
              path: rel,
              offset,
              max_bytes: CROSS_DEVICE_CHUNK_BYTES,
              encoding: "base64",
            });
            const chunk = Buffer.from(String(data.content || ""), "base64");
            if (chunk.length > 0) {
              await fh.write(chunk, 0, chunk.length, null);
              hash.update(chunk);
              offset += chunk.length;
              transferStore.updateJob(job.jobId, {
                transferredBytes: offset,
                totalBytes: Number(data.total_size || data.size || job.totalBytes || offset),
                speedBps: computeSpeed(existingOffset, offset, Date.now() - startTime),
              });
            }
            if (data.eof || chunk.length === 0) break;
          }
        } finally {
          await fh.close();
        }
        if (aborted) {
          if (ctrl.mode === "cancel") await rm(partPath, { force: true }).catch(() => {});
          transferStore.updateJob(job.jobId, {
            status: ctrl.mode === "cancel" ? "canceled" : "paused",
            transferredBytes: offset,
            speedBps: 0,
          });
          return;
        }
        await rename(partPath, finalTarget);
        const sha = hash.digest("hex");
        transferStore.updateJob(job.jobId, {
          status: "done",
          transferredBytes: offset,
          totalBytes: offset,
          speedBps: 0,
          sha256: sha,
        });
        onDone?.({ targetPath: finalTarget, sha256: sha, size: offset });
      } catch (err) {
        transferStore.updateJob(job.jobId, { status: "error", speedBps: 0, error: err?.message || "Phone pull failed." });
      } finally {
        activeJobControllers.delete(job.jobId);
      }
      return;
    }

    let stream = null;
    let fh = null;
    try {
      await mkdir(path.dirname(finalTarget), { recursive: true });
      stream = await peerTransport.openStream(peer.deviceId, {
        kind: STREAM_PULL_KIND,
        ...(remoteItemId ? { itemId: remoteItemId } : { path: remotePath }),
        offset: existingOffset,
      });
      ctrl.abort = () => {
        aborted = true;
        try { stream.destroy?.(); } catch {}
      };
      const marker = Buffer.from(HEADER_PREFIX, "utf8");
      const { line, rest } = await readStreamControlLine(stream);
      if (line.startsWith(ERR_PREFIX)) {
        const errInfo = JSON.parse(line.slice(ERR_PREFIX.length));
        throw makeErr(errInfo.code || "PULL_FAILED", errInfo.message || "Remote rejected pull.", 502);
      }
      if (!line.startsWith(HEADER_PREFIX)) {
        throw makeErr("BAD_STREAM_HEADER", "Unexpected stream header from peer.", 502);
      }
      const hdr = JSON.parse(line.slice(HEADER_PREFIX.length));
      const totalBytes = Math.max(0, Number(hdr.totalBytes) || job.totalBytes || 0);
      transferStore.updateJob(job.jobId, { totalBytes, transport: parsePeerTier(peerTransport, peer.deviceId) });

      fh = await open(partPath, existingOffset > 0 ? "a" : "w");
      const reader = createLineAndBinaryReader(stream, rest);
      const expectedPayloadBytes = Math.max(0, totalBytes - existingOffset);
      let remainingFileBytes = expectedPayloadBytes;
      let received = existingOffset;
      let lastEmitAt = Date.now();
      let lastEmitBytes = received;
      let trailerBuf = Buffer.alloc(0);
      let trailer = null;
      stream.resume?.();

      try {
        while (!aborted) {
          const chunk = await reader.next();
          if (chunk === null) break;
          if (totalBytes > 0) {
            if (remainingFileBytes > 0) {
              const take = Math.min(chunk.length, remainingFileBytes);
              await fh.write(chunk, 0, take, null);
              received += take;
              remainingFileBytes -= take;
              if (take < chunk.length) {
                trailerBuf = Buffer.concat([trailerBuf, chunk.subarray(take)]);
              }
            } else {
              trailerBuf = Buffer.concat([trailerBuf, chunk]);
            }
          } else {
            await fh.write(chunk, 0, chunk.length, null);
            received += chunk.length;
          }

          const nowMs = Date.now();
          if (nowMs - lastEmitAt >= 180) {
            transferStore.updateJob(job.jobId, {
              transferredBytes: received,
              totalBytes,
              speedBps: computeSpeed(lastEmitBytes, received, nowMs - lastEmitAt),
            });
            lastEmitAt = nowMs;
            lastEmitBytes = received;
          }
        }
        if (trailerBuf.length > 0) {
          const tText = trailerBuf.toString("utf8");
          const errPos = tText.indexOf(ERR_PREFIX);
          if (errPos >= 0) {
            const payload = tText.slice(errPos + ERR_PREFIX.length).split("\n")[0];
            let errMsg = "Peer stream error.";
            try { errMsg = JSON.parse(payload).message || errMsg; } catch {}
            throw makeErr("PEER_STREAM_ERR", errMsg, 502);
          }
          const endPos = tText.indexOf(SHA_PREFIX);
          if (endPos >= 0) {
            const payload = tText.slice(endPos + SHA_PREFIX.length).split("\n")[0];
            try { trailer = JSON.parse(payload); } catch {}
          }
        }
      } finally {
        reader.dispose();
        await fh.close();
        fh = null;
      }

      if (aborted) {
        if (ctrl.mode === "cancel") await rm(partPath, { force: true }).catch(() => {});
        transferStore.updateJob(job.jobId, {
          status: ctrl.mode === "cancel" ? "canceled" : "paused",
          transferredBytes: received,
          speedBps: 0,
        });
        return;
      }

      if (totalBytes > 0 && received < totalBytes) {
        transferStore.updateJob(job.jobId, {
          status: "paused",
          transferredBytes: received,
          totalBytes,
          speedBps: 0,
          error: "Stream interrupted before EOF; click Resume to continue.",
        });
        return;
      }

      await rename(partPath, finalTarget);
      const finalSha = await new Promise((resolve, reject) => {
        const h = createHash("sha256");
        const rs = createReadStream(finalTarget, { highWaterMark: TRANSFER_CHUNK_BYTES });
        rs.on("data", (c) => h.update(c));
        rs.on("end", () => resolve(h.digest("hex")));
        rs.on("error", reject);
      });
      if (existingOffset === 0 && trailer?.chunkSha256 && trailer.chunkSha256 !== finalSha) {
        throw makeErr("SHA256_MISMATCH", "Downloaded file SHA-256 verification failed.", 500);
      }

      transferStore.updateJob(job.jobId, {
        status: "done",
        transferredBytes: received,
        totalBytes: totalBytes || received,
        speedBps: 0,
        sha256: finalSha,
      });
      onDone?.({ targetPath: finalTarget, sha256: finalSha, size: received });
    } catch (err) {
      if (fh) { try { await fh.close(); } catch {} }
      if (aborted) {
        if (ctrl.mode === "cancel") await rm(partPath, { force: true }).catch(() => {});
        transferStore.updateJob(job.jobId, {
          status: ctrl.mode === "cancel" ? "canceled" : "paused",
          speedBps: 0,
        });
      } else {
        transferStore.updateJob(job.jobId, {
          status: "error",
          speedBps: 0,
          error: err?.message || "Pull failed.",
        });
      }
    } finally {
      activeJobControllers.delete(job.jobId);
    }
  }

  async function runPushJob(job, { localPath, destDir = "" } = {}) {
    const peer = resolveOwnPeer(job.peerDeviceId);
    if (!peer) {
      transferStore.updateJob(job.jobId, { status: "error", error: "Peer not found." });
      return;
    }
    const ctrl = { abort: () => {}, mode: "" };
    activeJobControllers.set(job.jobId, ctrl);
    let aborted = false;

    try {
      const checked = await transferStore.assertSafeLocalReadableFile(localPath);
      const fileName = sanitizeDropFilename(path.basename(checked.realPath));
      const tier = parsePeerTier(peerTransport, peer.deviceId);
      transferStore.updateJob(job.jobId, {
        status: "running",
        totalBytes: checked.stat.size,
        transport: tier,
        error: "",
      });

      if (isPhonePeerRecord(peer)) {
        const raw = String(destDir || "inbox:");
        const location = raw.startsWith("storage:") ? "storage" : "inbox";
        const rel = raw.replace(/^(?:storage|inbox):\/?/, "");
        const destRel = rel ? `${rel}/${fileName}` : fileName;
        const rs = createReadStream(checked.realPath, { highWaterMark: CROSS_DEVICE_CHUNK_BYTES });
        let sent = 0;
        const startTime = Date.now();
        ctrl.abort = () => { aborted = true; rs.destroy(); };
        for await (const chunk of rs) {
          if (aborted) break;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          await callPhoneFiles(peer.deviceId, {
            action: "write",
            location,
            path: destRel,
            encoding: "base64",
            content: buf.toString("base64"),
            append: sent > 0,
            overwrite: sent === 0,
          });
          sent += buf.length;
          transferStore.updateJob(job.jobId, {
            transferredBytes: sent,
            speedBps: computeSpeed(0, sent, Date.now() - startTime),
          });
        }
        if (aborted) {
          transferStore.updateJob(job.jobId, { status: ctrl.mode === "cancel" ? "canceled" : "paused", speedBps: 0 });
          return;
        }
        transferStore.updateJob(job.jobId, { status: "done", transferredBytes: sent, speedBps: 0, targetPath: `${location}:${destRel}` });
        return;
      }

      const stream = await peerTransport.openStream(peer.deviceId, {
        kind: STREAM_PUSH_KIND,
        fileName,
        destDir: destDir || "",
        totalBytes: checked.stat.size,
      });
      ctrl.abort = () => {
        aborted = true;
        try { stream.destroy?.(); } catch {}
      };
      const clientSideWait = null;
      const pushAckPromise = readStreamControlLine(stream, 30_000);
      const rs = createReadStream(checked.realPath, { highWaterMark: TRANSFER_CHUNK_BYTES });
      let sent = 0;
      let lastAt = Date.now();
      let lastBytes = 0;
      for await (const chunk of rs) {
        if (aborted) break;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        sent += buf.length;
        if (!stream.write(buf)) {
          await new Promise((resolve) => {
            let done = false;
            const ok = () => { if (!done) { done = true; resolve(); } };
            stream.once?.("drain", ok);
            setTimeout(ok, 15).unref?.();
          });
        }
        const nowMs = Date.now();
        if (nowMs - lastAt >= 180) {
          transferStore.updateJob(job.jobId, {
            transferredBytes: sent,
            speedBps: computeSpeed(lastBytes, sent, nowMs - lastAt),
          });
          lastAt = nowMs;
          lastBytes = sent;
        }
      }
      if (aborted) {
        rs.destroy();
        transferStore.updateJob(job.jobId, { status: ctrl.mode === "cancel" ? "canceled" : "paused", speedBps: 0 });
        return;
      }
      stream.end();
      const { line } = await pushAckPromise;
      if (line.startsWith(ERR_PREFIX)) {
        const info = JSON.parse(line.slice(ERR_PREFIX.length));
        throw makeErr(info.code || "PUSH_FAILED", info.message || "Peer rejected pushed file.", 502);
      }
      const doneMeta = line.startsWith(SHA_PREFIX) ? JSON.parse(line.slice(SHA_PREFIX.length)) : {};
      transferStore.updateJob(job.jobId, {
        status: "done",
        transferredBytes: sent,
        speedBps: 0,
        targetPath: doneMeta.targetPath || "",
        sha256: doneMeta.sha256 || "",
      });
    } catch (err) {
      if (aborted) {
        transferStore.updateJob(job.jobId, { status: ctrl.mode === "cancel" ? "canceled" : "paused", speedBps: 0 });
      } else {
        transferStore.updateJob(job.jobId, { status: "error", speedBps: 0, error: err?.message || "Push failed." });
      }
    } finally {
      activeJobControllers.delete(job.jobId);
    }
  }

  async function receiveRoomItem(itemId, { destPath = "" } = {}) {
    const item = transferStore.getItem(itemId);
    if (!item || item.kind === "text") {
      throw makeErr("ITEM_NOT_FOUND", "Transfer item not found.", 404);
    }
    if (item.sourceMode !== "peer_ref") {
      // Local/staged file: optionally copy to custom destPath if requested
      if (destPath && (item.savedPath || item.sourcePath)) {
        const src = item.savedPath || item.sourcePath;
        await mkdir(path.dirname(path.resolve(destPath)), { recursive: true });
        await new Promise((resolve, reject) => {
          const rs = createReadStream(src);
          const ws = createWriteStream(path.resolve(destPath));
          rs.on("error", reject);
          ws.on("error", reject);
          ws.on("finish", resolve);
          rs.pipe(ws);
        });
        transferStore.markItemSaved(item.itemId, { savedPath: path.resolve(destPath), receiveStatus: "received" });
        return { ok: true, item: transferStore.serializeItemForOwner(transferStore.getItem(item.itemId)) };
      }
      return { ok: true, item: transferStore.serializeItemForOwner(item) };
    }
    const baseDir = destPath ? path.dirname(path.resolve(destPath)) : transferStore.getReceiveDir();
    const finalTarget = destPath
      ? path.resolve(destPath)
      : (await resolveUniqueTargetPath(baseDir, item.fileName)).targetPath;
    const job = transferStore.createJob({
      direction: "room_receive",
      peerDeviceId: item.sourcePeerId,
      roomId: item.roomId,
      itemId: item.itemId,
      fileName: item.fileName,
      targetPath: finalTarget,
      totalBytes: item.fileSize,
      status: "queued",
    });
    transferStore.markItemSaved(item.itemId, { receiveStatus: "receiving" });
    void runPullJob(job, {
      remoteItemId: item.sourceItemId || item.itemId,
      destPath: finalTarget,
      onDone: ({ targetPath, sha256, size }) => {
        transferStore.markItemSaved(item.itemId, {
          savedPath: targetPath,
          receiveStatus: "received",
          sha256,
          fileSize: size,
        });
      },
    });
    return { ok: true, job: transferStore.serializeJob(job) };
  }

  async function startDeviceJob({ direction, peerDeviceId, sourcePath, destDir = "", fileName = "", totalBytes = 0 } = {}) {
    const cleanDir = direction === "push" ? "push" : "pull";
    const peer = resolveOwnPeer(peerDeviceId);
    if (!peer) throw makeErr("PEER_NOT_FOUND", "Peer device not found or forbidden.", 404);
    const derivedName = sanitizeDropFilename(fileName || path.basename(String(sourcePath || "file")));
    const job = transferStore.createJob({
      direction: cleanDir,
      peerDeviceId: peer.deviceId,
      fileName: derivedName,
      sourcePath: String(sourcePath || ""),
      targetPath: cleanDir === "pull"
        ? (await resolveUniqueTargetPath(destDir || transferStore.getReceiveDir(), derivedName)).targetPath
        : "",
      totalBytes: Math.max(0, Number(totalBytes) || 0),
      status: "queued",
    });
    if (cleanDir === "pull") {
      void runPullJob(job, { remotePath: sourcePath, destPath: job.targetPath });
    } else {
      void runPushJob(job, { localPath: sourcePath, destDir });
    }
    return transferStore.serializeJob(job);
  }

  function pauseJob(jobId) {
    const ctrl = activeJobControllers.get(String(jobId || ""));
    if (ctrl) {
      ctrl.mode = "pause";
      ctrl.abort();
      return true;
    }
    const job = transferStore.getJob(jobId);
    if (job && ["queued", "running"].includes(job.status)) {
      transferStore.updateJob(job.jobId, { status: "paused", speedBps: 0 });
      return true;
    }
    return false;
  }

  function resumeJob(jobId) {
    const job = transferStore.getJob(String(jobId || ""));
    if (!job || !["paused", "error"].includes(job.status)) return false;
    if (job.direction === "push") {
      void runPushJob(job, { localPath: job.sourcePath });
    } else if (job.direction === "room_receive") {
      const item = transferStore.getItem(job.itemId);
      void runPullJob(job, {
        remoteItemId: item?.sourceItemId || job.itemId,
        destPath: job.targetPath,
        onDone: ({ targetPath, sha256, size }) => {
          if (item) {
            transferStore.markItemSaved(item.itemId, {
              savedPath: targetPath,
              receiveStatus: "received",
              sha256,
              fileSize: size,
            });
          }
        },
      });
    } else {
      void runPullJob(job, { remotePath: job.sourcePath, destPath: job.targetPath });
    }
    return true;
  }

  function cancelJob(jobId) {
    const ctrl = activeJobControllers.get(String(jobId || ""));
    if (ctrl) {
      ctrl.mode = "cancel";
      ctrl.abort();
      return true;
    }
    const job = transferStore.getJob(jobId);
    if (!job) return false;
    if (job.targetPath && job.direction !== "push") {
      void rm(`${job.targetPath}.lmcp.part`, { force: true }).catch(() => {});
    }
    transferStore.updateJob(job.jobId, { status: "canceled", speedBps: 0 });
    return true;
  }

  return {
    STREAM_PULL_KIND,
    STREAM_PUSH_KIND,
    listOwnPeerDevices,
    broadcastPersonalItem,
    syncPersonalFromPeer,
    handleInboundTransferRpc,
    handleInboundTransferStream,
    listFsRoots,
    listFsDir,
    mkdirFs,
    receiveRoomItem,
    startDeviceJob,
    pauseJob,
    resumeJob,
    cancelJob,
  };
}
