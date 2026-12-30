import { downloadSharedFile, sha256Hex } from "./file-share-transport.js";

const DEFAULT_CHUNK_BYTES = 65536;
const MAX_HTTP_CHUNK_BYTES = 512 * 1024;
const FRAME_HEADER_BYTES = 12;

function encodeChunkFrame(offset, u8) {
  const frame = new Uint8Array(FRAME_HEADER_BYTES + u8.byteLength);
  const dv = new DataView(frame.buffer);
  const hi = Math.floor(offset / 0x100000000);
  const lo = offset >>> 0;
  dv.setUint32(0, hi, false);
  dv.setUint32(4, lo, false);
  dv.setUint32(8, u8.byteLength >>> 0, false);
  frame.set(u8, FRAME_HEADER_BYTES);
  return frame;
}

function isLocalHostName(hostname) {
  const h = String(hostname || "").trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h.startsWith("127.")) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) {
    const [a, b] = h.split(".").map((n) => Number(n));
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return h.endsWith(".local");
}

function withTimeout(ms, parentSignal) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error("timeout")), Math.max(150, ms));
  const onAbort = () => ac.abort(parentSignal?.reason || new Error("aborted"));
  if (parentSignal) {
    if (parentSignal.aborted) onAbort();
    else parentSignal.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: ac.signal,
    cleanup() {
      clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Race candidate LAN /api/drop/<token> bases respecting HTTPS mixed-content rules.
 */
export async function probeDropLanBase(lanApiBases = [], { pageProtocol = "", fetchImpl = globalThis.fetch, timeoutMs = 1200, signal = null } = {}) {
  const list = Array.isArray(lanApiBases) ? lanApiBases.filter(Boolean) : [];
  if (list.length === 0 || typeof fetchImpl !== "function") return null;
  const isHttps = String(pageProtocol || "").toLowerCase() === "https:";
  const allowed = list.filter((base) => {
    try {
      const u = new URL(base);
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      if (!isLocalHostName(u.hostname)) return false;
      if (isHttps && u.protocol === "http:" && u.hostname !== "127.0.0.1" && u.hostname !== "localhost") return false;
      return true;
    } catch {
      return false;
    }
  });
  if (allowed.length === 0) return null;
  try {
    return await Promise.any(
      allowed.map(async (base) => {
        const t = withTimeout(timeoutMs, signal);
        try {
          const res = await fetchImpl(`${base.replace(/\/+$/, "")}/state`, {
            method: "HEAD",
            mode: "cors",
            cache: "no-store",
            signal: t.signal,
          });
          if (res && res.ok) return base.replace(/\/+$/, "");
          throw new Error("unreachable");
        } finally {
          t.cleanup();
        }
      })
    );
  } catch {
    return null;
  }
}

async function uploadViaHttpChunks({
  apiBase,
  file,
  senderName = "Guest",
  transport = "tunnel",
  fetchImpl = globalThis.fetch,
  chunkBytes = MAX_HTTP_CHUNK_BYTES,
  signal = null,
  onProgress = null,
}) {
  const base = apiBase.replace(/\/+$/, "");
  const initRes = await fetchImpl(`${base}/upload/init`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: file.name || "file",
      size: file.size || 0,
      mime: file.type || "application/octet-stream",
      senderName,
    }),
    signal,
  });
  const initData = await initRes.json();
  if (!initRes.ok || !initData?.ok || !initData.uploadId) {
    throw new Error(initData?.error || `Upload init failed (${initRes.status})`);
  }
  const uploadId = initData.uploadId;
  const total = Math.max(0, Number(file.size) || 0);
  let offset = 0;
  const step = Math.max(DEFAULT_CHUNK_BYTES, Math.min(MAX_HTTP_CHUNK_BYTES, chunkBytes));

  while (offset < total) {
    if (signal?.aborted) throw new Error("Upload aborted");
    const end = Math.min(total, offset + step);
    const slice = await file.slice(offset, end).arrayBuffer();
    const u8 = new Uint8Array(slice);
    const res = await fetchImpl(`${base}/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Drop-Offset": String(offset),
      },
      body: u8,
      signal,
    });
    const data = await res.json();
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `Chunk upload failed (${res.status})`);
    }
    offset = Number(data.receivedBytes ?? end);
    onProgress?.({ sent: offset, total, transport });
  }

  const doneRes = await fetchImpl(`${base}/upload/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uploadId }),
    signal,
  });
  const doneData = await doneRes.json();
  if (!doneRes.ok || !doneData?.ok) {
    throw new Error(doneData?.error || `Upload complete failed (${doneRes.status})`);
  }
  return { item: doneData.item, transport };
}

/**
 * Layer 2 symmetric WebRTC DataChannel upload: pushes 64 KB binary frames to host.
 */
async function uploadViaWebRtcP2p({
  signalUrl,
  iceServers = [],
  file,
  senderName = "Guest",
  rtcPeerConnectionCtor = globalThis.RTCPeerConnection,
  handshakeTimeoutMs = 5500,
  fetchImpl = globalThis.fetch,
  signal = null,
  onProgress = null,
}) {
  if (typeof rtcPeerConnectionCtor !== "function") return null;
  let pc = null;
  let peerId = "";
  const closePeer = () => {
    try {
      if (peerId) {
        void fetchImpl(signalUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "close", peerId }),
        }).catch(() => {});
      }
    } catch {}
    try { pc?.close?.(); } catch {}
  };

  try {
    pc = new rtcPeerConnectionCtor({ iceServers: Array.isArray(iceServers) ? iceServers : [] });
    const dc = pc.createDataChannel("lmcp-drop", { ordered: true });
    dc.binaryType = "arraybuffer";

    const opened = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("p2p_handshake_timeout")), handshakeTimeoutMs);
      dc.onopen = () => { clearTimeout(timer); resolve(); };
      dc.onerror = () => { clearTimeout(timer); reject(new Error("p2p_dc_error")); };
    });

    pc.onicecandidate = (ev) => {
      if (ev?.candidate && peerId) {
        void fetchImpl(signalUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "candidate", peerId, candidate: ev.candidate.candidate }),
        }).catch(() => {});
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const sigRes = await fetchImpl(signalUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "offer", sdp: offer.sdp }),
      signal,
    });
    const sigData = await sigRes.json();
    if (!sigRes.ok || !sigData?.ok || !sigData.sdp) return null;
    peerId = sigData.peerId || "";
    await pc.setRemoteDescription({ type: "answer", sdp: sigData.sdp });
    for (const c of Array.isArray(sigData.candidates) ? sigData.candidates : []) {
      try { await pc.addIceCandidate({ candidate: c, sdpMid: "0", sdpMLineIndex: 0 }); } catch {}
    }
    await opened;

    let resolveDone = null;
    let rejectDone = null;
    let activeTimer = null;
    const clearActiveWaiter = () => {
      if (activeTimer) {
        clearTimeout(activeTimer);
        activeTimer = null;
      }
      resolveDone = null;
      rejectDone = null;
    };
    const failActive = (err) => {
      const fn = rejectDone;
      clearActiveWaiter();
      if (fn) fn(err instanceof Error ? err : new Error(String(err || "p2p_closed")));
    };
    const waitReady = (timeoutMs = 15000) =>
      new Promise((resolve, reject) => {
        clearActiveWaiter();
        resolveDone = (val) => {
          clearActiveWaiter();
          resolve(val);
        };
        rejectDone = (err) => {
          clearActiveWaiter();
          reject(err);
        };
        activeTimer = setTimeout(() => {
          failActive(new Error("p2p_ack_timeout"));
        }, timeoutMs);
      });

    const onAbort = () => failActive(new Error("Upload aborted"));
    if (signal) {
      if (signal.aborted) return null;
      signal.addEventListener("abort", onAbort, { once: true });
    }
    dc.onclose = () => failActive(new Error("p2p_dc_closed"));
    dc.onerror = () => failActive(new Error("p2p_dc_error"));
    pc.onconnectionstatechange = () => {
      const st = String(pc.connectionState || "").toLowerCase();
      if (st === "failed" || st === "closed" || st === "disconnected") {
        failActive(new Error(`p2p_state_${st}`));
      }
    };
    dc.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data || ""));
        if (msg.type === "file_push_ready") resolveDone?.(msg);
        else if (msg.type === "file_push_ok") resolveDone?.(msg);
        else if (msg.type === "file_push_err") failActive(new Error(msg.message || "p2p_push_error"));
      } catch {}
    };

    try {
      let waiter = waitReady(15000);
      dc.send(JSON.stringify({
        type: "file_push_init",
        name: file.name || "file",
        size: file.size || 0,
        mime: file.type || "application/octet-stream",
        senderName,
      }));
      const readyMsg = await waiter;
      const chunkBytes = Math.max(8192, Math.min(DEFAULT_CHUNK_BYTES, Number(readyMsg?.chunkBytes) || DEFAULT_CHUNK_BYTES));
      const total = Math.max(0, Number(file.size) || 0);
      let offset = 0;

      while (offset < total) {
        if (signal?.aborted) throw new Error("Upload aborted");
        if (dc.readyState && dc.readyState !== "open") throw new Error("p2p_dc_closed");
        if (dc.bufferedAmount > chunkBytes * 4) {
          await new Promise((r) => {
            dc.bufferedAmountLowThreshold = chunkBytes;
            const onLow = () => {
              dc.removeEventListener?.("bufferedamountlow", onLow);
              r();
            };
            dc.addEventListener?.("bufferedamountlow", onLow);
            setTimeout(onLow, 120);
          });
        }
        const end = Math.min(total, offset + chunkBytes);
        const ab = await file.slice(offset, end).arrayBuffer();
        dc.send(encodeChunkFrame(offset, new Uint8Array(ab)));
        offset = end;
        onProgress?.({ sent: offset, total, transport: "p2p" });
      }

      waiter = waitReady(30000);
      dc.send(JSON.stringify({ type: "file_push_done" }));
      const okMsg = await waiter;
      return { item: okMsg.item, transport: "p2p" };
    } finally {
      clearActiveWaiter();
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  } catch {
    return null;
  } finally {
    closePeer();
  }
}

/**
 * Three-layer upload: LAN HTTP direct -> WebRTC P2P DataChannel -> Tunnel HTTP fallback.
 */
export async function uploadDropFile({
  file,
  token,
  origin = "",
  pageProtocol = "",
  pageHostname = "",
  lanApiBases = [],
  iceServers = [],
  senderName = "Guest",
  fetchImpl = globalThis.fetch,
  rtcPeerConnectionCtor = globalThis.RTCPeerConnection,
  signal = null,
  onTransport = null,
  onProgress = null,
} = {}) {
  const cleanOrigin = String(origin || "").replace(/\/+$/, "");
  const sameApiBase = `${cleanOrigin}/api/drop/${encodeURIComponent(token)}`;
  const signalUrl = `${sameApiBase}/webrtc/signal`;

  // Layer 1: LAN direct HTTP
  let lanBase = null;
  if (isLocalHostName(pageHostname) && cleanOrigin) {
    lanBase = sameApiBase;
  } else {
    lanBase = await probeDropLanBase(lanApiBases, { pageProtocol, fetchImpl, signal });
  }
  if (lanBase) {
    try {
      onTransport?.("lan");
      return await uploadViaHttpChunks({
        apiBase: lanBase,
        file,
        senderName,
        transport: "lan",
        fetchImpl,
        signal,
        onProgress,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  // Layer 2: WebRTC P2P (works even on HTTPS public pages to hit local LAN UDP host candidates!)
  if (typeof rtcPeerConnectionCtor === "function" && file.size > 0 && file.size <= 512 * 1024 * 1024) {
    onTransport?.("p2p");
    const p2pRes = await uploadViaWebRtcP2p({
      signalUrl,
      iceServers,
      file,
      senderName,
      rtcPeerConnectionCtor,
      fetchImpl,
      signal,
      onProgress,
    });
    if (p2pRes) return p2pRes;
  }

  // Layer 3: Same-origin tunnel HTTP chunked fallback
  onTransport?.("tunnel");
  return await uploadViaHttpChunks({
    apiBase: sameApiBase,
    file,
    senderName,
    transport: "tunnel",
    fetchImpl,
    signal,
    onProgress,
  });
}

/**
 * Three-layer download for a /drop/<token> room item (reuses downloadSharedFile engine).
 */
export async function downloadDropItem({
  item,
  token,
  origin = "",
  pageProtocol = "",
  pageHostname = "",
  lanApiBases = [],
  iceServers = [],
  onTransport = null,
  onProgress = null,
} = {}) {
  const cleanOrigin = String(origin || "").replace(/\/+$/, "");
  const encTok = encodeURIComponent(token);
  const encItem = encodeURIComponent(item.itemId);
  const lanUrls = (Array.isArray(lanApiBases) ? lanApiBases : []).map(
    (b) => `${b.replace(/\/+$/, "")}/items/${encItem}/download?via=lan`
  );
  const tunnelUrl = `${cleanOrigin}/api/drop/${encTok}/items/${encItem}/download?via=tunnel`;

  // Fast direct streaming path for large files or when File System Access API is available
  if (item.fileSize > 128 * 1024 * 1024 || isLocalHostName(pageHostname)) {
    const chosenUrl = isLocalHostName(pageHostname)
      ? `${cleanOrigin}/api/drop/${encTok}/items/${encItem}/download?via=lan`
      : tunnelUrl;
    onTransport?.(isLocalHostName(pageHostname) ? "lan" : "tunnel");
    const a = document.createElement("a");
    a.href = chosenUrl;
    a.download = item.fileName || "file";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { try { document.body.removeChild(a); } catch {} }, 1500);
    return { transport: isLocalHostName(pageHostname) ? "lan" : "tunnel", streamed: true };
  }

  const res = await downloadSharedFile({
    meta: {
      token,
      size: item.fileSize,
      sha256: item.sha256 || "",
      lanUrls,
      iceServers,
    },
    token,
    origin: cleanOrigin,
    pageProtocol,
    pageHostname,
    tunnelUrl,
    lanUrls,
    iceServers,
    rtcPeerConnectionCtor: null,
    verifySha256: Boolean(item.sha256),
    onTransportChange: ({ transport }) => {
      if (transport) onTransport?.(transport);
    },
    onProgress: ({ received, total, transport }) => {
      onProgress?.({ received, total, transport });
    },
  });

  const blob = new Blob([res.bytes], { type: "application/octet-stream" });
  const blobUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = blobUrl;
  a.download = item.fileName || "download";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try { document.body.removeChild(a); } catch {}
    URL.revokeObjectURL(blobUrl);
  }, 4000);
  return { transport: res.transport, verified: res.verified };
}

export { sha256Hex };
