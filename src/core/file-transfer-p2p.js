import {
  decodeFileChunkFrame,
  DEFAULT_BUFFERED_HIGH_WATER,
  DEFAULT_BUFFERED_LOW_THRESHOLD,
  encodeFileChunkFrame,
  waitForChannelDrain,
} from "./file-share-p2p.js";
import { TRANSFER_CHUNK_BYTES } from "./file-transfer-store.js";

function isOpen(ch) {
  if (!ch) return false;
  if (typeof ch.isOpen === "function") return Boolean(ch.isOpen());
  if (typeof ch.readyState === "string") return ch.readyState === "open";
  return !ch.closed;
}

function bufferedBytes(ch) {
  if (!ch) return 0;
  if (typeof ch.getBufferedBytes === "function") return Math.max(0, Number(ch.getBufferedBytes()) || 0);
  if (typeof ch.bufferedAmount === "number") return Math.max(0, ch.bufferedAmount);
  return 0;
}

function sendJson(ch, obj) {
  if (!isOpen(ch)) return false;
  if (typeof ch.sendJson === "function") return Boolean(ch.sendJson(obj));
  if (typeof ch.sendText === "function") return Boolean(ch.sendText(JSON.stringify(obj)));
  if (typeof ch.send === "function") {
    ch.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function sendBinary(ch, buf) {
  if (!isOpen(ch)) return false;
  if (typeof ch.sendBinary === "function") return Boolean(ch.sendBinary(buf));
  if (typeof ch.send === "function") {
    ch.send(buf);
    return true;
  }
  return false;
}

/**
 * Bidirectional WebRTC DataChannel handler scoped strictly to a single /drop/<token> room.
 * Supports:
 *   - file_pull_req  -> streams room item bytes to browser in 64 KB frames with offset resume
 *   - file_push_init / binary frames / file_push_done -> writes browser upload safely into Drop dir
 */
export function createScopedDropP2pHandler({
  roomId,
  transferStore,
  chunkBytes = TRANSFER_CHUNK_BYTES,
  highWaterBytes = DEFAULT_BUFFERED_HIGH_WATER,
  lowWaterBytes = DEFAULT_BUFFERED_LOW_THRESHOLD,
  isAccessAllowed = () => true,
  clientIp = "",
} = {}) {
  let activePullAbort = null;
  let activeUploadId = "";
  let activeUploadOffset = 0;

  function abortActive() {
    if (activePullAbort) {
      activePullAbort.abort();
      activePullAbort = null;
    }
    if (activeUploadId) {
      const id = activeUploadId;
      activeUploadId = "";
      void transferStore.abortUpload(id);
    }
  }

  function checkAllowed(channel, errType) {
    if (isAccessAllowed()) return true;
    abortActive();
    sendJson(channel, {
      type: errType,
      code: "ROOM_UNAVAILABLE",
      message: "Room closed or public sharing disabled.",
    });
    return false;
  }

  async function handlePullRequest(channel, msg) {
    if (!checkAllowed(channel, "file_pull_err")) return;
    if (activePullAbort) {
      activePullAbort.abort();
      activePullAbort = null;
    }
    const itemId = String(msg.itemId || "").trim();
    const startOffset = Math.max(0, Math.floor(Number(msg.offset) || 0));
    if (!itemId) {
      sendJson(channel, { type: "file_pull_err", code: "INVALID_ITEM", message: "Missing itemId." });
      return;
    }
    let opened;
    try {
      opened = await transferStore.openItemReadStream(itemId, { roomId, startOffset });
    } catch (err) {
      sendJson(channel, {
        type: "file_pull_err",
        code: err?.code || "UNAVAILABLE",
        message: err?.message || "File unavailable.",
      });
      return;
    }
    if (opened.range?.kind === "unsatisfiable") {
      sendJson(channel, { type: "file_pull_err", code: "INVALID_OFFSET", message: "Offset exceeds file size." });
      return;
    }

    const ac = new AbortController();
    activePullAbort = ac;
    sendJson(channel, {
      type: "file_pull_meta",
      itemId: opened.item.itemId,
      name: opened.item.fileName,
      size: opened.totalSize,
      offset: startOffset,
      sha256: opened.item.sha256 || "",
      chunkBytes,
    });

    if (!opened.stream) {
      sendJson(channel, { type: "file_pull_done", itemId: opened.item.itemId, totalSent: 0 });
      if (activePullAbort === ac) activePullAbort = null;
      return;
    }

    let cursor = startOffset;
    const onAbort = () => {
      try { opened.stream.destroy(); } catch {}
    };
    ac.signal.addEventListener("abort", onAbort, { once: true });
    try {
      for await (const rawChunk of opened.stream) {
        if (ac.signal.aborted || !isOpen(channel)) return;
        if (!checkAllowed(channel, "file_pull_err")) return;
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        let pos = 0;
        while (pos < buf.length) {
          if (ac.signal.aborted || !isOpen(channel)) return;
          if (!checkAllowed(channel, "file_pull_err")) return;
          if (bufferedBytes(channel) >= highWaterBytes) {
            const drained = await waitForChannelDrain(channel, lowWaterBytes);
            if (!drained || ac.signal.aborted || !isOpen(channel)) return;
          }
          const slice = buf.subarray(pos, Math.min(buf.length, pos + chunkBytes));
          if (!sendBinary(channel, encodeFileChunkFrame(cursor, slice))) {
            return;
          }
          cursor += slice.length;
          pos += slice.length;
        }
      }
      if (!checkAllowed(channel, "file_pull_err")) return;
      sendJson(channel, { type: "file_pull_done", itemId: opened.item.itemId, totalSent: cursor - startOffset });
    } catch (err) {
      if (!ac.signal.aborted) {
        sendJson(channel, { type: "file_pull_err", code: "STREAM_ERROR", message: err?.message || "Stream failed." });
      }
    } finally {
      ac.signal.removeEventListener("abort", onAbort);
      if (activePullAbort === ac) activePullAbort = null;
    }
  }

  async function handleMessage(channel, ev) {
    const data = ev?.data;
    const isBinary = Boolean(ev?.isBinary || Buffer.isBuffer(data) || data instanceof Uint8Array);

    if (isBinary) {
      if (!activeUploadId) return;
      if (!checkAllowed(channel, "file_push_err")) return;
      try {
        const frame = decodeFileChunkFrame(data);
        const res = await transferStore.writeUploadChunk(activeUploadId, frame.payload, frame.offset, { roomId });
        activeUploadOffset = res.receivedBytes;
        sendJson(channel, {
          type: "file_push_ack",
          uploadId: activeUploadId,
          receivedBytes: res.receivedBytes,
        });
      } catch (err) {
        sendJson(channel, {
          type: "file_push_err",
          uploadId: activeUploadId,
          code: err?.code || "UPLOAD_CHUNK_ERR",
          message: err?.message || "Chunk write failed.",
        });
        if (err?.statusCode !== 409) {
          const bad = activeUploadId;
          activeUploadId = "";
          void transferStore.abortUpload(bad);
        }
      }
      return;
    }

    let msg;
    try {
      msg = JSON.parse(String(data || ""));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "file_pull_req") {
      await handlePullRequest(channel, msg);
      return;
    }
    if (msg.type === "file_pull_cancel") {
      if (activePullAbort) {
        activePullAbort.abort();
        activePullAbort = null;
      }
      return;
    }
    if (msg.type === "file_push_init") {
      if (!checkAllowed(channel, "file_push_err")) return;
      if (activeUploadId) {
        void transferStore.abortUpload(activeUploadId);
        activeUploadId = "";
      }
      try {
        const init = await transferStore.initUpload(roomId, {
          fileName: msg.name || "file",
          size: Number(msg.size) || 0,
          mime: msg.mime || "",
          senderName: msg.senderName || "Guest",
          sha256: msg.sha256 || "",
          clientIp,
          isPublicDrop: true,
        });
        activeUploadId = init.uploadId;
        activeUploadOffset = 0;
        sendJson(channel, {
          type: "file_push_ready",
          uploadId: init.uploadId,
          chunkBytes: init.chunkBytes,
          offset: 0,
        });
      } catch (err) {
        sendJson(channel, {
          type: "file_push_err",
          code: err?.code || "UPLOAD_INIT_ERR",
          message: err?.message || "Upload init failed.",
        });
      }
      return;
    }
    if (msg.type === "file_push_done") {
      if (!checkAllowed(channel, "file_push_err")) return;
      if (!activeUploadId) return;
      const doneId = activeUploadId;
      activeUploadId = "";
      try {
        const item = await transferStore.completeUpload(doneId, {
          roomId,
          expectedSha256: msg.sha256 || "",
        });
        sendJson(channel, {
          type: "file_push_ok",
          uploadId: doneId,
          receivedBytes: activeUploadOffset,
          item: transferStore.serializeItemForDrop(item),
        });
      } catch (err) {
        sendJson(channel, {
          type: "file_push_err",
          uploadId: doneId,
          code: err?.code || "UPLOAD_DONE_ERR",
          message: err?.message || "Upload finalize failed.",
        });
      }
      return;
    }
    if (msg.type === "file_push_cancel") {
      if (activeUploadId) {
        const id = activeUploadId;
        activeUploadId = "";
        void transferStore.abortUpload(id);
      }
    }
  }

  return {
    handleMessage,
    abortActive,
  };
}
