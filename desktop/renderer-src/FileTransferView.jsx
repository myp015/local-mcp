import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  Check,
  Copy,
  Download,
  File,
  Folder,
  FolderOpen,
  FolderPlus,
  Image as ImageIcon,
  Pause,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  RotateCw,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DeviceTypeIcon } from "@/components/DeviceTypeIcon";
import { ICON_CLS, ICON_SIZE, ICON_STROKE } from "@/lib/icons";

function fmtBytes(n) {
  const num = Math.max(0, Number(n) || 0);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtSpeed(bps) {
  const num = Math.max(0, Number(bps) || 0);
  if (num <= 0) return "";
  return `${fmtBytes(num)}/s`;
}

function fmtTime(ms) {
  try {
    return new Date(Number(ms) || Date.now()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

function fmtRemain(ms) {
  if (!ms || ms <= 0) return "0m";
  const mins = Math.max(1, Math.round(ms / 60000));
  if (mins >= 60) return `${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `${mins}m`;
}

function uint8ToBase64(u8) {
  let binary = "";
  const block = 8192;
  for (let i = 0; i < u8.length; i += block) {
    const slice = u8.subarray(i, Math.min(u8.length, i + block));
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

async function wbApi(api, method, pathname, body = undefined) {
  const res = await api.invoke("workbenchApi", { method, pathname, ...(body !== undefined ? { body } : {}) });
  return res || { ok: false, error: "Request failed" };
}

export function FileTransferView({
  api,
  copy = {},
  peers = [],
  onBack,
  onToast,
}) {
  const [rooms, setRooms] = useState([]);
  const [receiveDir, setReceiveDir] = useState("");
  const [selectedMode, setSelectedMode] = useState({ kind: "room", id: "personal" });
  const [items, setItems] = useState([]);
  const [jobs, setJobs] = useState([]);
  const [qrOpen, setQrOpen] = useState(true);
  const [qrInfo, setQrInfo] = useState({ dropUrl: "", qrSvg: "" });
  const [textDraft, setTextDraft] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const [copiedId, setCopiedId] = useState("");
  const [busy, setBusy] = useState(false);

  // Dual-pane state (mode B)
  const [localRoots, setLocalRoots] = useState([]);
  const [localPath, setLocalPath] = useState("");
  const [localParent, setLocalParent] = useState("");
  const [localEntries, setLocalEntries] = useState([]);
  const [localSelected, setLocalSelected] = useState(() => new Set());
  const [remoteRoots, setRemoteRoots] = useState([]);
  const [remotePath, setRemotePath] = useState("");
  const [remoteParent, setRemoteParent] = useState("");
  const [remoteEntries, setRemoteEntries] = useState([]);
  const [remoteSelected, setRemoteSelected] = useState(() => new Set());
  const [queueOpen, setQueueOpen] = useState(true);

  const feedEndRef = useRef(null);

  const ownPeers = useMemo(
    () => (Array.isArray(peers) ? peers.filter((d) => d && !d.isSelf && d.contactType !== "contact") : []),
    [peers]
  );

  const loadRoomsAndJobs = useCallback(async () => {
    const [rRes, jRes] = await Promise.all([
      wbApi(api, "GET", "/api/ui/transfer/rooms"),
      wbApi(api, "GET", "/api/ui/transfer/jobs"),
    ]);
    if (rRes?.ok) {
      setRooms(Array.isArray(rRes.rooms) ? rRes.rooms : []);
      if (rRes.receiveDir) setReceiveDir(rRes.receiveDir);
    }
    if (jRes?.ok) {
      setJobs(Array.isArray(jRes.jobs) ? jRes.jobs : []);
    }
  }, [api]);

  const loadRoomItems = useCallback(async (roomId, sync = false) => {
    const q = sync ? "?sync=1" : "";
    const res = await wbApi(api, "GET", `/api/ui/transfer/rooms/${encodeURIComponent(roomId)}/items${q}`);
    if (res?.ok) {
      setItems(Array.isArray(res.items) ? res.items : []);
    }
  }, [api]);

  const loadRoomQr = useCallback(async (roomId) => {
    const res = await wbApi(api, "GET", `/api/ui/transfer/rooms/${encodeURIComponent(roomId)}/qr`);
    if (res?.ok) {
      setQrInfo({ dropUrl: res.dropUrl || "", qrSvg: res.qrSvg || "" });
    }
  }, [api]);

  const loadFsSide = useCallback(async (side, deviceId, targetPath = "") => {
    const setterRoots = side === "local" ? setLocalRoots : setRemoteRoots;
    const setterPath = side === "local" ? setLocalPath : setRemotePath;
    const setterParent = side === "local" ? setLocalParent : setRemoteParent;
    const setterEntries = side === "local" ? setLocalEntries : setRemoteEntries;
    const setterSel = side === "local" ? setLocalSelected : setRemoteSelected;

    let pathToList = targetPath;
    if (!pathToList) {
      const rRes = await wbApi(api, "GET", `/api/ui/transfer/fs/roots?deviceId=${encodeURIComponent(deviceId)}`);
      if (rRes?.ok) {
        const list = Array.isArray(rRes.roots) ? rRes.roots : [];
        setterRoots(list);
        pathToList = list[0]?.path || "";
      }
    }
    if (!pathToList) {
      setterEntries([]);
      return;
    }
    const lRes = await wbApi(
      api,
      "GET",
      `/api/ui/transfer/fs/list?deviceId=${encodeURIComponent(deviceId)}&path=${encodeURIComponent(pathToList)}`
    );
    if (lRes?.ok) {
      setterPath(lRes.path || pathToList);
      setterParent(lRes.parent || "");
      setterEntries(Array.isArray(lRes.entries) ? lRes.entries : []);
      setterSel(new Set());
    } else {
      onToast?.(lRes?.error || copy.readonlyBlocked || "Failed to list directory");
    }
  }, [api, copy.readonlyBlocked, onToast]);

  useEffect(() => {
    void loadRoomsAndJobs();
    const timer = setInterval(() => {
      void loadRoomsAndJobs();
      if (selectedMode.kind === "room") {
        void loadRoomItems(selectedMode.id, false);
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [loadRoomsAndJobs, loadRoomItems, selectedMode]);

  useEffect(() => {
    if (selectedMode.kind === "room") {
      void loadRoomItems(selectedMode.id, selectedMode.id === "personal");
      void loadRoomQr(selectedMode.id);
    } else if (selectedMode.kind === "device") {
      void loadFsSide("local", "local", localPath);
      void loadFsSide("remote", selectedMode.id, "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedMode]);

  useEffect(() => {
    if (selectedMode.kind === "room") {
      feedEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [items.length, selectedMode.kind]);

  const sendLocalFilePaths = async (paths) => {
    if (selectedMode.kind !== "room" || !paths.length) return;
    setBusy(true);
    try {
      const res = await wbApi(
        api,
        "POST",
        `/api/ui/transfer/rooms/${encodeURIComponent(selectedMode.id)}/items/local-files`,
        { paths }
      );
      if (res?.ok) {
        await loadRoomItems(selectedMode.id, false);
      } else {
        onToast?.(res?.error || "Failed to send files");
      }
    } finally {
      setBusy(false);
    }
  };

  const uploadBlobFiles = async (files) => {
    if (selectedMode.kind !== "room") return;
    setBusy(true);
    try {
      for (const file of files) {
        const total = Math.max(0, Number(file.size) || 0);
        const initRes = await wbApi(
          api,
          "POST",
          `/api/ui/transfer/rooms/${encodeURIComponent(selectedMode.id)}/items/upload/init`,
          { name: file.name || "pasted.png", size: total, mime: file.type || "application/octet-stream" }
        );
        if (!initRes?.ok || !initRes.uploadId) {
          onToast?.(initRes?.error || "Upload init failed");
          continue;
        }
        const uploadId = initRes.uploadId;
        let offset = 0;
        const step = 256 * 1024;
        let failed = false;
        while (offset < total) {
          const end = Math.min(total, offset + step);
          const sliceBuf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
          const chunkRes = await api.invoke("workbenchApi", {
            method: "POST",
            pathname: `/api/ui/transfer/rooms/${encodeURIComponent(selectedMode.id)}/items/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&offset=${offset}`,
            bodyBase64: uint8ToBase64(sliceBuf),
            headers: { "Content-Type": "application/octet-stream", "X-Drop-Offset": String(offset) },
          });
          if (!chunkRes?.ok) {
            onToast?.(chunkRes?.error || "Chunk upload failed");
            failed = true;
            break;
          }
          offset = Number(chunkRes.receivedBytes ?? end);
        }
        if (failed) continue;
        const doneRes = await wbApi(
          api,
          "POST",
          `/api/ui/transfer/rooms/${encodeURIComponent(selectedMode.id)}/items/upload/complete`,
          { uploadId }
        );
        if (!doneRes?.ok) {
          onToast?.(doneRes?.error || "Upload finalize failed");
        }
      }
      await loadRoomItems(selectedMode.id, false);
    } finally {
      setBusy(false);
    }
  };

  const handleSendText = async () => {
    const clean = textDraft.trim();
    if (!clean || selectedMode.kind !== "room") return;
    setTextDraft("");
    const res = await wbApi(
      api,
      "POST",
      `/api/ui/transfer/rooms/${encodeURIComponent(selectedMode.id)}/items/text`,
      { text: clean }
    );
    if (res?.ok) {
      await loadRoomItems(selectedMode.id, false);
    } else {
      onToast?.(res?.error || "Failed to send text");
    }
  };

  const handleCreateQrRoom = async () => {
    const res = await wbApi(api, "POST", "/api/ui/transfer/rooms", { ttlKey: "1h" });
    if (res?.ok && res.room) {
      await loadRoomsAndJobs();
      setSelectedMode({ kind: "room", id: res.room.roomId });
      setQrInfo({ dropUrl: res.dropUrl || "", qrSvg: res.qrSvg || "" });
      setQrOpen(true);
    } else {
      onToast?.(res?.error || "Failed to create QR room");
    }
  };

  const handlePickFiles = async () => {
    const picked = await api.invoke("pickTransferFiles");
    if (!picked?.canceled && Array.isArray(picked?.paths) && picked.paths.length > 0) {
      await sendLocalFilePaths(picked.paths);
    }
  };

  const handlePickReceiveDir = async () => {
    const picked = await api.invoke("pickTransferFolder");
    if (!picked?.canceled && picked?.path) {
      const res = await wbApi(api, "POST", "/api/ui/transfer/settings", { receiveDir: picked.path });
      if (res?.ok && res.receiveDir) {
        setReceiveDir(res.receiveDir);
        onToast?.(res.receiveDir);
      } else if (!res?.ok) {
        onToast?.(res?.error || "Failed to update receive directory");
      }
    }
  };

  const handleReceiveItem = async (item, saveAs = false) => {
    let destPath = "";
    if (saveAs) {
      const picked = await api.invoke("pickTransferSavePath", { fileName: item.fileName });
      if (picked?.canceled || !picked?.path) return;
      destPath = picked.path;
    }
    const res = await wbApi(
      api,
      "POST",
      `/api/ui/transfer/rooms/${encodeURIComponent(item.roomId)}/items/${encodeURIComponent(item.itemId)}/receive`,
      destPath ? { destPath } : {}
    );
    if (res?.ok) {
      await loadRoomItems(selectedMode.id, false);
      await loadRoomsAndJobs();
    } else {
      onToast?.(res?.error || "Receive failed");
    }
  };

  const handleRoomDrop = async (e) => {
    e.preventDefault();
    setDragActive(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length === 0) return;
    const paths = files.map((f) => window.mcpDesktop?.getPathForFile?.(f) || f?.path || "").filter(Boolean);
    if (paths.length > 0) {
      await sendLocalFilePaths(paths);
    } else {
      await uploadBlobFiles(files);
    }
  };

  const handlePaste = async (e) => {
    if (selectedMode.kind !== "room") return;
    const dt = e.clipboardData;
    if (!dt || !dt.files || dt.files.length === 0) return;
    e.preventDefault();
    const files = Array.from(dt.files);
    const paths = files.map((f) => window.mcpDesktop?.getPathForFile?.(f) || f?.path || "").filter(Boolean);
    if (paths.length > 0) await sendLocalFilePaths(paths);
    else await uploadBlobFiles(files);
  };

  const handleDualTransfer = async (direction) => {
    if (selectedMode.kind !== "device") return;
    const sel = direction === "push" ? localSelected : remoteSelected;
    const entries = direction === "push" ? localEntries : remoteEntries;
    const chosen = entries.filter((en) => !en.isDir && sel.has(en.path));
    if (chosen.length === 0) return;
    const res = await wbApi(api, "POST", "/api/ui/transfer/jobs/start", {
      direction,
      peerDeviceId: selectedMode.id,
      destDir: direction === "push" ? remotePath : localPath,
      items: chosen.map((en) => ({ sourcePath: en.path, fileName: en.name, totalBytes: en.size })),
    });
    if (res?.ok) {
      setQueueOpen(true);
      await loadRoomsAndJobs();
      if (direction === "push") setLocalSelected(new Set());
      else setRemoteSelected(new Set());
    } else {
      onToast?.(res?.error || "Transfer start failed");
    }
  };

  const handleMkdir = async (side) => {
    const devId = side === "local" ? "local" : selectedMode.id;
    const parentPath = side === "local" ? localPath : remotePath;
    const name = window.prompt(copy.newFolderPrompt || "New folder name");
    if (!name || !name.trim()) return;
    const res = await wbApi(api, "POST", "/api/ui/transfer/fs/mkdir", {
      deviceId: devId,
      parentPath,
      name: name.trim(),
    });
    if (res?.ok) {
      await loadFsSide(side, devId, parentPath);
    } else {
      onToast?.(res?.error || "Create folder failed");
    }
  };

  const jobByItemId = useMemo(() => {
    const m = new Map();
    for (const j of jobs) {
      if (j.itemId && !m.has(j.itemId)) m.set(j.itemId, j);
    }
    return m;
  }, [jobs]);

  const activeRoom = selectedMode.kind === "room" ? rooms.find((r) => r.roomId === selectedMode.id) : null;
  const activePeer = selectedMode.kind === "device" ? ownPeers.find((p) => p.deviceId === selectedMode.id) : null;
  const dropRooms = rooms.filter((r) => r.kind === "drop");
  const activeJobsCount = jobs.filter((j) => ["running", "queued"].includes(j.status)).length;

  return (
    <section
      data-file-transfer-view="true"
      className="hg-view-enter relative z-10 flex h-full min-h-0 flex-1 gap-2 overflow-hidden p-[var(--hg-page-pad)]"
    >
      {/* Left rail: Return / New QR + My Drop + Device Pull + Temp QR Rooms */}
      <aside className="hg-panel flex w-[256px] shrink-0 flex-col overflow-hidden rounded-[2px]">
        <div className="hg-hatch flex h-11 shrink-0 items-center justify-between gap-1.5 border-b border-border px-2.5">
          <Button type="button" variant="outline" size="xs" className="h-8 gap-1 px-2 text-[13px]" onClick={onBack}>
            <ArrowLeft size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
            <span>{copy.backBtn || "Back"}</span>
          </Button>
          <Button type="button" variant="default" size="xs" className="hg-accent-btn h-8 gap-1 px-2 text-[13px]" onClick={handleCreateQrRoom}>
            <QrCode size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} className={ICON_CLS.xs} />
            <span>{copy.newQrBtn || "+ QR"}</span>
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-2.5">
          <button
            type="button"
            data-transfer-nav="personal"
            onClick={() => setSelectedMode({ kind: "room", id: "personal" })}
            className={`flex w-full cursor-pointer items-center gap-2 rounded-[2px] border px-2.5 py-2 text-left transition-colors ${
              selectedMode.kind === "room" && selectedMode.id === "personal"
                ? "border-[var(--hg-accent)] bg-[var(--hg-accent)]/14"
                : "border-border bg-card/60 hover:bg-muted/50"
            }`}
          >
            <ArrowLeftRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="shrink-0 text-[var(--hg-accent)]" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13.5px] font-semibold text-foreground">{copy.personalRoom || "My Drop"}</span>
              <span className="block truncate text-[13px] text-muted-foreground">{copy.personalSub || "Synced across devices"}</span>
            </span>
          </button>

          <div className="flex flex-col gap-1.5">
            <div className="px-1 text-[13px] font-medium text-muted-foreground">{copy.devicePullGroup || "Browse Devices"}</div>
            {ownPeers.map((peer) => {
              const isOnline = Boolean(peer.online || peer.status === "online");
              const selected = selectedMode.kind === "device" && selectedMode.id === peer.deviceId;
              const name = peer.alias || peer.hostname || peer.deviceId;
              const linkText = isOnline
                ? peer.directLan
                  ? copy.onlineDirect || "Direct"
                  : copy.onlineRelay || "Relay"
                : copy.offlineLabel || "Offline";
              return (
                <button
                  key={peer.deviceId}
                  type="button"
                  data-transfer-nav-device={peer.deviceId}
                  onClick={() => setSelectedMode({ kind: "device", id: peer.deviceId })}
                  className={`flex w-full cursor-pointer items-center gap-2 rounded-[2px] border px-2.5 py-2 text-left transition-colors ${
                    selected
                      ? "border-[var(--hg-accent)] bg-[var(--hg-accent)]/14"
                      : "border-border/70 bg-card/40 hover:bg-muted/45"
                  }`}
                >
                  <span className={`size-2 shrink-0 rounded-full ${isOnline ? "bg-[#3fb984]" : "bg-[#e59934]"}`} />
                  <DeviceTypeIcon kind={peer.os || peer.platform || "desktop"} size={14} className="shrink-0 opacity-85" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13.5px] font-medium text-foreground">{name}</span>
                    <span className="block truncate font-mono text-[13px] text-muted-foreground">{linkText}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {dropRooms.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <div className="px-1 text-[13px] font-medium text-muted-foreground">{copy.dropRoomsGroup || "Temporary QR Rooms"}</div>
              {dropRooms.map((rm) => {
                const selected = selectedMode.kind === "room" && selectedMode.id === rm.roomId;
                return (
                  <button
                    key={rm.roomId}
                    type="button"
                    onClick={() => setSelectedMode({ kind: "room", id: rm.roomId })}
                    className={`flex w-full cursor-pointer items-center gap-2 rounded-[2px] border px-2.5 py-1.5 text-left transition-colors ${
                      selected
                        ? "border-[var(--hg-accent)] bg-[var(--hg-accent)]/14"
                        : "border-border/70 bg-card/40 hover:bg-muted/45"
                    }`}
                  >
                    <QrCode size={13} strokeWidth={ICON_STROKE} className="shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-foreground">{rm.title}</span>
                      <span className="block truncate font-mono text-[13px] text-muted-foreground">{fmtRemain(rm.remainingMs)}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </aside>

      {/* Main area: Mode A (Room) or Mode B (Dual-pane Device Pull) */}
      <main className="hg-panel relative flex min-w-0 flex-1 flex-col overflow-hidden rounded-[2px]">
        {selectedMode.kind === "room" ? (
          <div
            className="relative flex min-h-0 flex-1 flex-col overflow-hidden"
            onDragEnter={(e) => { e.preventDefault(); setDragActive(true); }}
            onDragOver={(e) => { e.preventDefault(); setDragActive(true); }}
            onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragActive(false); }}
            onDrop={(e) => void handleRoomDrop(e)}
            onPaste={(e) => void handlePaste(e)}
          >
            <header className="hg-hatch flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
              <div className="flex min-w-0 items-center gap-2">
                <ArrowLeftRight size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} className="shrink-0 text-[var(--hg-accent)]" />
                <span className="truncate text-[14px] font-semibold text-foreground">
                  {selectedMode.id === "personal" ? copy.personalRoom || "My Drop" : activeRoom?.title || "Drop"}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Button type="button" variant="outline" size="xs" className="h-8 gap-1 px-2 text-[13px]" onClick={handlePickReceiveDir} title={receiveDir}>
                  <FolderOpen size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span>{copy.receiveDirBtn || "Inbox"}</span>
                </Button>
                {selectedMode.id !== "personal" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-8 gap-1 px-2 text-[13px]"
                    onClick={async () => {
                      await wbApi(api, "DELETE", `/api/ui/transfer/rooms/${encodeURIComponent(selectedMode.id)}`);
                      setSelectedMode({ kind: "room", id: "personal" });
                      await loadRoomsAndJobs();
                    }}
                  >
                    <Trash2 size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                    <span>{copy.revokeRoomBtn || "Revoke"}</span>
                  </Button>
                )}
                <Button type="button" variant={qrOpen ? "default" : "outline"} size="xs" className="h-8 gap-1 px-2 text-[13px]" onClick={() => setQrOpen((v) => !v)}>
                  <QrCode size={ICON_SIZE.xs} strokeWidth={ICON_STROKE} />
                  <span>{copy.qrToggleBtn || "QR"}</span>
                </Button>
              </div>
            </header>

            {/* Floating top-right QR card matching user sketch */}
            {qrOpen && qrInfo.qrSvg && (
              <div className="absolute top-13 right-3 z-20 flex w-[184px] flex-col gap-1.5 rounded-[3px] border border-border bg-card/95 p-2.5 shadow-md backdrop-blur">
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-semibold text-foreground">{copy.qrTitle || "Scan to share"}</span>
                  <button type="button" className="cursor-pointer text-muted-foreground hover:text-foreground" onClick={() => setQrOpen(false)}>
                    <X size={14} strokeWidth={ICON_STROKE} />
                  </button>
                </div>
                <div
                  className="flex size-[160px] items-center justify-center overflow-hidden rounded-[2px] border border-border bg-white p-1"
                  dangerouslySetInnerHTML={{ __html: qrInfo.qrSvg }}
                />
                <div className="flex gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-7 flex-1 gap-1 text-[13px]"
                    onClick={async () => {
                      try {
                        await navigator.clipboard?.writeText?.(qrInfo.dropUrl);
                        onToast?.(copy.qrCopiedToast || "Copied link");
                      } catch {}
                    }}
                  >
                    <Copy size={13} strokeWidth={ICON_STROKE} />
                    <span>{copy.qrCopyBtn || "Copy"}</span>
                  </Button>
                  {selectedMode.id === "personal" && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      className="h-7 w-7 px-0"
                      title={copy.qrRotateBtn || "Rotate"}
                      onClick={async () => {
                        const res = await wbApi(api, "POST", "/api/ui/transfer/rooms/personal/rotate-token");
                        if (res?.ok) {
                          setQrInfo({ dropUrl: res.dropUrl || "", qrSvg: res.qrSvg || "" });
                        }
                      }}
                    >
                      <RotateCw size={13} strokeWidth={ICON_STROKE} />
                    </Button>
                  )}
                </div>
              </div>
            )}

            {/* Chat-style feed */}
            <div className={`flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3 ${qrOpen && qrInfo.qrSvg ? "pr-[204px]" : ""}`}>
              {items.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-[3px] border border-dashed border-border p-8 text-center text-[13.5px] text-muted-foreground">
                  <ArrowLeftRight size={24} strokeWidth={ICON_STROKE} className="opacity-50" />
                  <span>{copy.emptyRoom || "Drop files, paste images, or send text."}</span>
                </div>
              ) : (
                items.map((it) => {
                  const job = jobByItemId.get(it.itemId);
                  const pct = job && job.totalBytes > 0 ? Math.round((job.transferredBytes / job.totalBytes) * 100) : 0;
                  return (
                    <article key={it.itemId} className="flex flex-col gap-1 rounded-[3px] border border-border bg-card/75 p-2.5">
                      <div className="flex items-center justify-between gap-2 text-[13px] text-muted-foreground">
                        <span className="truncate font-mono">{fmtTime(it.createdAtMs)} · {it.senderName || "Local"}</span>
                        {it.kind !== "text" && (
                          <span className="shrink-0 font-mono uppercase">{job?.transport || it.receiveStatus}</span>
                        )}
                      </div>
                      {it.kind === "text" ? (
                        <div className="flex items-start justify-between gap-2">
                          <pre className="min-w-0 flex-1 font-sans text-[13.5px] whitespace-pre-wrap break-words text-foreground">{it.textContent}</pre>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="h-7 shrink-0 gap-1 px-2 text-[13px]"
                            onClick={async () => {
                              try {
                                await navigator.clipboard?.writeText?.(it.textContent || "");
                                setCopiedId(it.itemId);
                                setTimeout(() => setCopiedId(""), 1200);
                              } catch {}
                            }}
                          >
                            {copiedId === it.itemId ? <Check size={13} /> : <Copy size={13} />}
                            <span>{copiedId === it.itemId ? copy.copiedTextToast || "Copied" : copy.copyTextBtn || "Copy"}</span>
                          </Button>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-2">
                          <div className="flex items-center gap-2.5">
                            <span className="flex size-9 shrink-0 items-center justify-center rounded-[2px] border border-border bg-muted/40 text-muted-foreground">
                              {it.isImage ? <ImageIcon size={16} strokeWidth={ICON_STROKE} /> : <File size={16} strokeWidth={ICON_STROKE} />}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[13.5px] font-medium text-foreground">{it.fileName}</div>
                              <div className="font-mono text-[13px] text-muted-foreground tabular-nums">{fmtBytes(it.fileSize)}</div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {!it.hasLocalFile && (
                                <Button type="button" variant="default" size="xs" className="hg-accent-btn h-7 gap-1 px-2 text-[13px]" onClick={() => void handleReceiveItem(it, false)}>
                                  <Download size={13} />
                                  <span>{copy.receiveBtn || "Receive"}</span>
                                </Button>
                              )}
                              <Button type="button" variant="outline" size="xs" className="h-7 gap-1 px-2 text-[13px]" onClick={() => void handleReceiveItem(it, true)}>
                                <span>{copy.saveAsBtn || "Save As"}</span>
                              </Button>
                              {it.hasLocalFile && (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="xs"
                                  className="h-7 gap-1 px-2 text-[13px]"
                                  onClick={() => void api.invoke("openPath", { path: it.savedPath || receiveDir, reveal: true })}
                                >
                                  <FolderOpen size={13} />
                                  <span>{copy.openFolderBtn || "Reveal"}</span>
                                </Button>
                              )}
                            </div>
                          </div>
                          {job && job.status === "running" && (
                            <div className="flex items-center gap-2">
                              <div className="h-1.5 flex-1 overflow-hidden rounded-[2px] bg-muted">
                                <div className="h-full bg-[var(--hg-accent)]" style={{ width: `${pct}%` }} />
                              </div>
                              <span className="shrink-0 font-mono text-[13px] tabular-nums text-muted-foreground">
                                {pct}% {fmtSpeed(job.speedBps)}
                              </span>
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })
              )}
              <div ref={feedEndRef} />
            </div>

            {dragActive && (
              <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-[3px] border-2 border-dashed border-[var(--hg-accent)] bg-background/85 text-[14px] font-semibold text-foreground">
                {copy.dropHint || "Drop files here to send immediately"}
              </div>
            )}

            <footer className="flex shrink-0 items-center gap-2 border-t border-border bg-card/70 px-3 py-2">
              <Button type="button" variant="outline" size="sm" className="h-8 gap-1 px-2.5 text-[13px]" disabled={busy} onClick={() => void handlePickFiles()}>
                <Plus size={14} strokeWidth={ICON_STROKE} />
                <span>{copy.pickFilesBtn || "Files"}</span>
              </Button>
              <Input
                value={textDraft}
                onChange={(e) => setTextDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendText();
                  }
                }}
                placeholder={copy.inputPlaceholder || "Paste image/file (Ctrl+V) or type text..."}
                className="h-8 flex-1 text-[13.5px]"
              />
              <Button type="button" variant="default" size="sm" className="hg-accent-btn h-8 gap-1 px-3 text-[13px]" onClick={() => void handleSendText()}>
                <Send size={13} strokeWidth={ICON_STROKE} />
                <span>{copy.sendBtn || "Send"}</span>
              </Button>
            </footer>
          </div>
        ) : (
          /* Mode B: UU-style dual-pane file browser */
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <header className="hg-hatch flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
              <div className="flex min-w-0 items-center gap-2">
                <DeviceTypeIcon kind={activePeer?.os || activePeer?.platform || "desktop"} size={15} />
                <span className="truncate text-[14px] font-semibold text-foreground">
                  {activePeer?.alias || activePeer?.hostname || selectedMode.id}
                </span>
              </div>
              <Button type="button" variant="outline" size="xs" className="h-8 gap-1 px-2 text-[13px]" onClick={() => setSelectedMode({ kind: "room", id: "personal" })}>
                <ArrowLeftRight size={13} strokeWidth={ICON_STROKE} />
                <span>{copy.sendToDropBtn || "My Drop"}</span>
              </Button>
            </header>

            <div className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-border overflow-hidden">
              {[
                {
                  side: "local",
                  badge: copy.localBadge || "Local",
                  devId: "local",
                  roots: localRoots,
                  path: localPath,
                  parent: localParent,
                  entries: localEntries,
                  selected: localSelected,
                  setSelected: setLocalSelected,
                  actionLabel: `${copy.pushBtn || "Send"}`,
                  actionDir: "push",
                },
                {
                  side: "remote",
                  badge: copy.remoteBadge || "Remote",
                  devId: selectedMode.id,
                  roots: remoteRoots,
                  path: remotePath,
                  parent: remoteParent,
                  entries: remoteEntries,
                  selected: remoteSelected,
                  setSelected: setRemoteSelected,
                  actionLabel: `${copy.pullBtn || "Pull"}`,
                  actionDir: "pull",
                },
              ].map((pane) => (
                <div key={pane.side} className="flex min-h-0 flex-col overflow-hidden">
                  <div className="flex h-10 shrink-0 items-center justify-between gap-1.5 border-b border-border bg-muted/20 px-2.5">
                    <span className="rounded-[2px] border border-border bg-card px-1.5 py-0.5 text-[13px] font-medium text-foreground">
                      {pane.badge}
                    </span>
                    <div className="flex items-center gap-1">
                      <Button type="button" variant="outline" size="xs" className="h-7 w-7 px-0" disabled={!pane.parent} onClick={() => void loadFsSide(pane.side, pane.devId, pane.parent)}>
                        <ArrowUp size={13} />
                      </Button>
                      <Button type="button" variant="outline" size="xs" className="h-7 w-7 px-0" onClick={() => void loadFsSide(pane.side, pane.devId, pane.path)}>
                        <RefreshCw size={13} />
                      </Button>
                      <Button type="button" variant="outline" size="xs" className="h-7 gap-1 px-1.5 text-[13px]" onClick={() => void handleMkdir(pane.side)}>
                        <FolderPlus size={13} />
                      </Button>
                      <Button
                        type="button"
                        variant="default"
                        size="xs"
                        disabled={pane.selected.size === 0}
                        className="hg-accent-btn h-7 gap-1 px-2 text-[13px]"
                        onClick={() => void handleDualTransfer(pane.actionDir)}
                      >
                        {pane.actionDir === "pull" && <ArrowLeft size={13} />}
                        <span>{pane.actionLabel}</span>
                        {pane.actionDir === "push" && <ArrowRight size={13} />}
                      </Button>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-2 py-1">
                    {pane.roots.slice(0, 6).map((rt) => (
                      <button
                        key={rt.path}
                        type="button"
                        onClick={() => void loadFsSide(pane.side, pane.devId, rt.path)}
                        className={`shrink-0 cursor-pointer rounded-[2px] border px-1.5 py-0.5 text-[13px] ${
                          pane.path === rt.path ? "border-[var(--hg-accent)] bg-[var(--hg-accent)]/12 text-foreground" : "border-border text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {rt.label}
                      </button>
                    ))}
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-border/50">
                    {pane.entries.length === 0 ? (
                      <div className="p-4 text-center text-[13px] text-muted-foreground">{copy.emptyDir || "Empty"}</div>
                    ) : (
                      pane.entries.map((en) => {
                        const checked = pane.selected.has(en.path);
                        return (
                          <div
                            key={en.path}
                            className={`flex h-9 items-center gap-2 px-2.5 text-[13px] ${checked ? "bg-[var(--hg-accent)]/12" : "hover:bg-muted/35"}`}
                          >
                            {!en.isDir ? (
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const next = new Set(pane.selected);
                                  if (e.target.checked) next.add(en.path);
                                  else next.delete(en.path);
                                  pane.setSelected(next);
                                }}
                              />
                            ) : (
                              <span className="w-3.5 shrink-0" />
                            )}
                            <button
                              type="button"
                              className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                              onClick={() => {
                                if (en.isDir) {
                                  void loadFsSide(pane.side, pane.devId, en.path);
                                } else {
                                  const next = new Set(pane.selected);
                                  if (next.has(en.path)) next.delete(en.path);
                                  else next.add(en.path);
                                  pane.setSelected(next);
                                }
                              }}
                            >
                              {en.isDir ? <Folder size={14} className="shrink-0 text-[var(--hg-accent)]" /> : <File size={14} className="shrink-0 text-muted-foreground" />}
                              <span className="truncate text-foreground">{en.name}</span>
                            </button>
                            <span className="shrink-0 font-mono text-[13px] text-muted-foreground tabular-nums">
                              {en.isDir ? "--" : fmtBytes(en.size)}
                            </span>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Collapsible unified transfer queue */}
            <div className="shrink-0 border-t border-border bg-card/85">
              <div className="flex h-9 items-center justify-between gap-2 px-3">
                <button
                  type="button"
                  className="cursor-pointer text-[13px] font-semibold text-foreground"
                  onClick={() => setQueueOpen((v) => !v)}
                >
                  {copy.queueTitle || "Transfer Queue"} ({activeJobsCount}/{jobs.length})
                </button>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-7 px-2 text-[13px]"
                    onClick={async () => {
                      await wbApi(api, "POST", "/api/ui/transfer/jobs/clear-finished");
                      await loadRoomsAndJobs();
                    }}
                  >
                    {copy.clearDoneBtn || "Clear Done"}
                  </Button>
                </div>
              </div>
              {queueOpen && jobs.length > 0 && (
                <div className="max-h-[140px] divide-y divide-border/50 overflow-y-auto border-t border-border">
                  {jobs.slice(0, 20).map((j) => {
                    const pct = j.totalBytes > 0 ? Math.min(100, Math.round((j.transferredBytes / j.totalBytes) * 100)) : j.status === "done" ? 100 : 0;
                    return (
                      <div key={j.jobId} className="flex h-9 items-center gap-2 px-3 text-[13px]">
                        <span className="min-w-0 flex-1 truncate text-foreground">{j.fileName}</span>
                        <span className="shrink-0 font-mono uppercase text-muted-foreground">{j.transport || "--"}</span>
                        <span className="w-[100px] shrink-0 overflow-hidden rounded-[2px] bg-muted h-1.5">
                          <span className="block h-full bg-[var(--hg-accent)]" style={{ width: `${pct}%` }} />
                        </span>
                        <span className="w-[74px] shrink-0 text-right font-mono tabular-nums text-muted-foreground">
                          {j.status === "running" ? `${pct}%` : j.status}
                        </span>
                        {j.status === "running" && (
                          <Button type="button" variant="outline" size="xs" className="h-6 w-6 px-0" onClick={async () => { await wbApi(api, "POST", `/api/ui/transfer/jobs/${encodeURIComponent(j.jobId)}/pause`); await loadRoomsAndJobs(); }}>
                            <Pause size={12} />
                          </Button>
                        )}
                        {(j.status === "paused" || j.status === "error") && (
                          <Button type="button" variant="outline" size="xs" className="h-6 w-6 px-0" onClick={async () => { await wbApi(api, "POST", `/api/ui/transfer/jobs/${encodeURIComponent(j.jobId)}/resume`); await loadRoomsAndJobs(); }}>
                            <Play size={12} />
                          </Button>
                        )}
                        {["running", "paused", "queued"].includes(j.status) && (
                          <Button type="button" variant="outline" size="xs" className="h-6 w-6 px-0" onClick={async () => { await wbApi(api, "POST", `/api/ui/transfer/jobs/${encodeURIComponent(j.jobId)}/cancel`); await loadRoomsAndJobs(); }}>
                            <X size={12} />
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </main>
    </section>
  );
}
