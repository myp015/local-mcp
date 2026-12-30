import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { createFileTransferStore, PERSONAL_TRANSFER_ROOM_ID } from "../../src/core/file-transfer-store.js";
import { createFileTransferCoordinator } from "../../src/core/file-transfer-peer.js";

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeTempDir(prefix = "lmcp-ft-peer-") {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeLinkedPair(coordA, coordB) {
  const mkTransport = (remoteCoord, remoteId) => ({
    getPeerLinkState: () => ({ connected: true, tier: "lan", routeMode: "direct" }),
    async sendRpc(_id, payload) {
      return await remoteCoord.handleInboundTransferRpc(payload.method, payload.params || {}, {
        peerDeviceId: remoteId === "devB" ? "devA" : "devB",
        permission: "full",
        localRecord: {
          deviceId: remoteId === "devB" ? "devA" : "devB",
          alias: "PeerNode",
          contactType: "own",
          permission: "full",
          hasInboundAuth: true,
        },
      });
    },
    async openStream(_id, meta) {
      const serverStream = new PassThrough();
      const clientSide = new PassThrough();
      const serverSide = serverStream;
      const clientStream = new EventEmitter();
      clientStream.write = (d) => serverSide.write(d);
      clientStream.end = (d) => serverSide.end(d);
      clientStream.pause = () => clientSide.pause();
      clientStream.resume = () => clientSide.resume();
      clientStream.destroy = () => { clientSide.destroy(); serverSide.destroy(); };
      clientSide.on("data", (c) => clientStream.emit("data", c));
      clientSide.on("end", () => clientStream.emit("end"));
      clientSide.on("close", () => clientStream.emit("close"));
      serverSide.on("drain", () => clientStream.emit("drain"));

      const srvStream = new EventEmitter();
      srvStream.write = (d) => clientSide.write(d);
      srvStream.end = (d) => clientSide.end(d);
      srvStream.pause = () => serverSide.pause();
      srvStream.resume = () => serverSide.resume();
      srvStream.destroy = () => { clientSide.destroy(); serverSide.destroy(); };
      serverSide.on("data", (c) => srvStream.emit("data", c));
      serverSide.on("end", () => srvStream.emit("end"));
      serverSide.on("close", () => srvStream.emit("close"));
      clientSide.on("drain", () => srvStream.emit("drain"));
      void remoteCoord.handleInboundTransferStream(srvStream, {
        deviceId: remoteId === "devB" ? "devA" : "devB",
        meta,
        permission: "full",
        peerRecord: {
          deviceId: remoteId === "devB" ? "devA" : "devB",
          alias: "PeerNode",
          contactType: "own",
          permission: "full",
          hasInboundAuth: true,
        },
      }).catch((e) => console.error("STREAM_ERR", e));
      return clientStream;
    },
  });

  return {
    tA: mkTransport(coordB, "devB"),
    tB: mkTransport(coordA, "devA"),
  };
}

async function waitForJobDone(store, jobId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = store.getJob(jobId);
    if (job && ["done", "error", "canceled"].includes(job.status)) return job;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Job ${jobId} did not finish within ${timeoutMs}ms: ${JSON.stringify(store.getJob(jobId))}`);
}

test("two-peer personal room announce + on-demand PeerStream pull + dual-pane push/pull + permission guards", async () => {
  const root = makeTempDir();
  const dirA = path.join(root, "nodeA");
  const dirB = path.join(root, "nodeB");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const fileA = path.join(dirA, "large-report-中文.bin");
  const dataA = Buffer.alloc(1_200_000);
  for (let i = 0; i < dataA.length; i += 1) dataA[i] = (i * 17) % 256;
  writeFileSync(fileA, dataA);

  const fileB = path.join(dirB, "reply.txt");
  const dataB = Buffer.from("Hello from Mac peer!");
  writeFileSync(fileB, dataB);

  const storeA = createFileTransferStore({ config: { state: { serverName: "WinA", readOnly: false } }, receiveDir: path.join(dirA, "recv") });
  const storeB = createFileTransferStore({ config: { state: { serverName: "MacB", readOnly: false } }, receiveDir: path.join(dirB, "recv") });

  const peerStoreA = {
    getSelfDeviceId: () => "devA",
    getDevice: (id) => (id === "devB" ? { deviceId: "devB", alias: "MacB", contactType: "own", permission: "full", hasInboundAuth: true } : id === "extC" ? { deviceId: "extC", alias: "GuestC", contactType: "contact", permission: "full", hasInboundAuth: true } : null),
    listDevices: () => [{ deviceId: "devB", alias: "MacB", contactType: "own", permission: "full", hasInboundAuth: true }, { deviceId: "extC", alias: "GuestC", contactType: "contact", permission: "full", hasInboundAuth: true }],
  };
  const peerStoreB = {
    getSelfDeviceId: () => "devB",
    getDevice: (id) => (id === "devA" ? { deviceId: "devA", alias: "WinA", contactType: "own", permission: "full", hasInboundAuth: true } : null),
    listDevices: () => [{ deviceId: "devA", alias: "WinA", contactType: "own", permission: "full", hasInboundAuth: true }],
  };

  let coordA;
  let coordB;
  const proxyTransportA = { getPeerLinkState: () => ({ connected: true, tier: "lan", routeMode: "direct" }), sendRpc: (...a) => pair.tA.sendRpc(...a), openStream: (...a) => pair.tA.openStream(...a) };
  const proxyTransportB = { getPeerLinkState: () => ({ connected: true, tier: "lan", routeMode: "direct" }), sendRpc: (...a) => pair.tB.sendRpc(...a), openStream: (...a) => pair.tB.openStream(...a) };

  coordA = createFileTransferCoordinator({ config: { state: { serverName: "WinA", readOnly: false } }, transferStore: storeA, peerStore: peerStoreA, peerTransport: proxyTransportA });
  coordB = createFileTransferCoordinator({ config: { state: { serverName: "MacB", readOnly: false } }, transferStore: storeB, peerStore: peerStoreB, peerTransport: proxyTransportB });
  const pair = makeLinkedPair(coordA, coordB);

  try {
    // 1. Mode A: zero-copy announce from A -> B receives metadata -> on-demand pull verifies SHA-256
    const [itemA] = await storeA.registerLocalFiles(PERSONAL_TRANSFER_ROOM_ID, [fileA], { senderName: "WinA" });
    await coordA.broadcastPersonalItem(itemA);
    const itemsOnB = storeB.listItems(PERSONAL_TRANSFER_ROOM_ID);
    assert.equal(itemsOnB.length, 1);
    assert.equal(itemsOnB[0].sourceMode, "peer_ref");
    assert.equal(itemsOnB[0].hasLocalFile, false);

    const recvRes = await coordB.receiveRoomItem(itemsOnB[0].itemId);
    const recvJob = await waitForJobDone(storeB, recvRes.job.jobId);
    assert.equal(recvJob.status, "done");
    assert.equal(recvJob.transport, "lan");
    assert.equal(sha256(readFileSync(recvJob.targetPath)), sha256(dataA));

    // 2. Mode B: WinA browses MacB directory, creates folder, pulls fileB, pushes fileA
    const remoteList = await coordA.listFsDir("devB", dirB);
    assert.ok(remoteList.entries.some((e) => e.name === "reply.txt"));

    const mkRes = await coordA.mkdirFs("devB", dirB, "synced-sub");
    assert.ok(mkRes.path.endsWith("synced-sub"));

    const pullJob = await coordA.startDeviceJob({
      direction: "pull",
      peerDeviceId: "devB",
      sourcePath: fileB,
      destDir: path.join(dirA, "recv"),
      fileName: "reply.txt",
      totalBytes: dataB.length,
    });
    const donePull = await waitForJobDone(storeA, pullJob.jobId);
    assert.equal(donePull.status, "done");
    assert.equal(sha256(readFileSync(donePull.targetPath)), sha256(dataB));

    const pushJob = await coordA.startDeviceJob({
      direction: "push",
      peerDeviceId: "devB",
      sourcePath: fileA,
      destDir: mkRes.path,
      fileName: "large-report-中文.bin",
      totalBytes: dataA.length,
    });
    const donePush = await waitForJobDone(storeA, pushJob.jobId);
    assert.equal(donePush.status, "done", donePush.error || "push failed");
    assert.equal(donePush.targetPath.endsWith("large-report-中文.bin"), true);
    assert.equal(sha256(readFileSync(donePush.targetPath)), sha256(dataA));

    // 3. Security: external contact blocked from RPC
    await assert.rejects(
      () => coordA.handleInboundTransferRpc("transfer/fs_roots", {}, { peerDeviceId: "extC", permission: "full" }),
      /External contacts/i
    );
    // 4. Security: readonly peer blocked from fs_list
    await assert.rejects(
      () => coordB.handleInboundTransferRpc("transfer/fs_list", { path: dirB }, { peerDeviceId: "devA", permission: "readonly", localRecord: { deviceId: "devA", contactType: "own", permission: "readonly", hasInboundAuth: true } }),
      /readonly|permission|full\/readwrite/i
    );
  } finally {
    storeA.dispose();
    storeB.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PeerStream security regressions: P1-1 fail-closed perms & persistence dir, P1-7 0-byte/SHA-before-rename/resume, P2 phone_files", async () => {
  const root = makeTempDir("lmcp-ft-p2psec-");
  const dirA = path.join(root, "nodeA");
  const dirB = path.join(root, "nodeB");
  const gitHooksB = path.join(dirB, ".git", "hooks");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(gitHooksB, { recursive: true });

  const emptyFile = path.join(dirA, "zero.txt");
  writeFileSync(emptyFile, Buffer.alloc(0));

  const resumeFile = path.join(dirA, "resumed.bin");
  const resumeData = Buffer.alloc(120_000);
  for (let i = 0; i < resumeData.length; i += 1) resumeData[i] = (i * 31) % 256;
  writeFileSync(resumeFile, resumeData);
  const resumeSha = sha256(resumeData);

  const storeA = createFileTransferStore({ config: { state: { serverName: "WinA", readOnly: false } }, receiveDir: path.join(dirA, "recv") });
  const storeB = createFileTransferStore({ config: { state: { serverName: "MacB", readOnly: false } }, receiveDir: path.join(dirB, "recv") });
  const [emptyItemA] = await storeA.registerLocalFiles(PERSONAL_TRANSFER_ROOM_ID, [emptyFile]);

  const phoneCalls = [];
  const peerStoreA = {
    getSelfDeviceId: () => "devA",
    getDevice: (id) =>
      id === "devB"
        ? { deviceId: "devB", alias: "MacB", contactType: "own", permission: "full", hasInboundAuth: true }
        : id === "phone1"
          ? { deviceId: "phone1", alias: "Android", os: "android", contactType: "own", permission: "full", hasInboundAuth: true, capabilities: ["phone_files"] }
          : null,
    listDevices: () => [],
  };
  const peerStoreB = {
    getSelfDeviceId: () => "devB",
    getDevice: (id) => (id === "devA" ? { deviceId: "devA", alias: "WinA", contactType: "own", permission: "full", hasInboundAuth: true } : null),
    listDevices: () => [],
  };

  let coordA;
  let coordB;
  const mockGateway = {
    executeToolCall: async ({ name, arguments: args }) => {
      phoneCalls.push({ name, args });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, entries: [] }) }] };
    },
  };
  const proxyTransportA = { getPeerLinkState: () => ({ connected: true, tier: "lan", routeMode: "direct" }), sendRpc: (...a) => pair.tA.sendRpc(...a), openStream: (...a) => pair.tA.openStream(...a) };
  const proxyTransportB = { getPeerLinkState: () => ({ connected: true, tier: "lan", routeMode: "direct" }), sendRpc: (...a) => pair.tB.sendRpc(...a), openStream: (...a) => pair.tB.openStream(...a) };
  coordA = createFileTransferCoordinator({ config: { state: { serverName: "WinA", readOnly: false } }, transferStore: storeA, peerStore: peerStoreA, peerTransport: proxyTransportA, peerGateway: mockGateway });
  coordB = createFileTransferCoordinator({ config: { state: { serverName: "MacB", readOnly: false } }, transferStore: storeB, peerStore: peerStoreB, peerTransport: proxyTransportB });
  const pair = makeLinkedPair(coordA, coordB);

  const readAllStream = async (fn) => {
    const out = [];
    const s = new EventEmitter();
    s.write = (d) => { out.push(Buffer.isBuffer(d) ? d : Buffer.from(d)); return true; };
    s.end = () => { s.emit("end"); s.emit("close"); };
    s.pause = () => {};
    s.resume = () => {};
    s.destroy = () => { s.emit("close"); };
    await fn(s);
    return Buffer.concat(out).toString("utf8");
  };

  try {
    // P1-1 fail-closed RPC & stream checks
    const badRecords = [
      { deviceId: "devB", contactType: "own", permission: "", hasInboundAuth: true },
      { deviceId: "devB", contactType: "own", permission: "readonly", hasInboundAuth: true },
      { deviceId: "devB", contactType: "own", permission: "full", hasInboundAuth: true, ownerAccessRevoked: true },
      { deviceId: "devB", contactType: "own", permission: "full" },
    ];
    for (const rec of badRecords) {
      for (const method of ["transfer/item_announce", "transfer/list_items", "transfer/fs_list"]) {
        await assert.rejects(
          () => coordA.handleInboundTransferRpc(method, { path: dirA, itemId: "x" }, { peerDeviceId: "devB", permission: rec.permission, localRecord: rec }),
          /permission|full\/readwrite|trusted/i
        );
      }
      const pullResp = await readAllStream((s) =>
        coordA.handleInboundTransferStream(s, { deviceId: "devB", meta: { kind: "file_transfer_pull", itemId: emptyItemA.itemId }, peerRecord: rec, permission: rec.permission })
      );
      assert.ok(pullResp.includes("PEER_PERMISSION_DENIED"), `expected deny for ${JSON.stringify(rec)}, got ${pullResp}`);
      const pushResp = await readAllStream((s) =>
        coordA.handleInboundTransferStream(s, { deviceId: "devB", meta: { kind: "file_transfer_push", fileName: "evil.txt", destDir: dirA, totalBytes: 0 }, peerRecord: rec, permission: rec.permission })
      );
      assert.ok(pushResp.includes("PEER_PERMISSION_DENIED"));
    }

    // Host readOnly=true blocks inbound RPC & stream
    const roStore = createFileTransferStore({ config: { state: { serverName: "RO", readOnly: true } }, receiveDir: path.join(root, "ro-recv") });
    const roCoord = createFileTransferCoordinator({ config: { state: { serverName: "RO", readOnly: true } }, transferStore: roStore });
    await assert.rejects(
      () => roCoord.handleInboundTransferRpc("transfer/list_items", {}, { peerDeviceId: "devB", permission: "full", localRecord: { deviceId: "devB", contactType: "own", permission: "full", hasInboundAuth: true } }),
      /permission|full\/readwrite|trusted/i
    );
    roStore.dispose();

    // P1-1 persistence destDir (.git/hooks) blocked on STREAM_PUSH_KIND
    const hooksResp = await readAllStream((s) =>
      coordB.handleInboundTransferStream(s, {
        deviceId: "devA",
        meta: { kind: "file_transfer_push", fileName: "pre-commit", destDir: gitHooksB, totalBytes: 0 },
        permission: "full",
        peerRecord: { deviceId: "devA", contactType: "own", permission: "full", hasInboundAuth: true },
      })
    );
    assert.ok(hooksResp.includes("SENSITIVE_PATH_BLOCKED"), `expected .git/hooks block, got ${hooksResp}`);

    // P1-7 0-byte PeerStream pull & push produce exact 0-byte files (no LMCP_FT_END leak)
    const zeroPull = await coordB.startDeviceJob({
      direction: "pull",
      peerDeviceId: "devA",
      sourcePath: emptyFile,
      destDir: path.join(dirB, "recv"),
      fileName: "zero.txt",
      totalBytes: 0,
    });
    const doneZeroPull = await waitForJobDone(storeB, zeroPull.jobId);
    assert.equal(doneZeroPull.status, "done", doneZeroPull.error || "zero pull failed");
    assert.equal(readFileSync(doneZeroPull.targetPath).length, 0);

    const zeroPush = await coordA.startDeviceJob({
      direction: "push",
      peerDeviceId: "devB",
      sourcePath: emptyFile,
      destDir: path.join(dirB, "recv"),
      fileName: "zero-push.txt",
      totalBytes: 0,
    });
    const doneZeroPush = await waitForJobDone(storeA, zeroPush.jobId);
    assert.equal(doneZeroPush.status, "done", doneZeroPush.error || "zero push failed");
    assert.equal(readFileSync(doneZeroPush.targetPath).length, 0);

    // P1-7 SHA-256 mismatch aborts BEFORE rename (finalTarget must NOT exist)
    const badShaTarget = path.join(dirB, "recv", "corrupt.bin");
    const badCoord = createFileTransferCoordinator({
      config: { state: { serverName: "MacB", readOnly: false } },
      transferStore: storeB,
      peerStore: peerStoreB,
      peerTransport: {
        getPeerLinkState: () => ({ connected: true, tier: "lan", routeMode: "direct" }),
        openStream: async () => {
          const s = new PassThrough();
          const payload = Buffer.from("abcdef");
          s.write(Buffer.from(`LMCP_FT_HDR ${JSON.stringify({ ok: true, fileName: "corrupt.bin", totalBytes: payload.length, offset: 0 })}\n`));
          s.write(payload);
          s.write(Buffer.from(`LMCP_FT_END ${JSON.stringify({ sentBytes: payload.length, chunkSha256: "0".repeat(64), fullSha256: "0".repeat(64) })}\n`));
          s.end();
          return s;
        },
      },
    });
    const corruptJob = await badCoord.startDeviceJob({
      direction: "pull",
      peerDeviceId: "devA",
      sourcePath: "fake",
      destDir: path.join(dirB, "recv"),
      fileName: "corrupt.bin",
      totalBytes: 6,
    });
    const doneCorrupt = await waitForJobDone(storeB, corruptJob.jobId);
    assert.equal(doneCorrupt.status, "error");
    assert.match(doneCorrupt.error, /SHA-256/i);
    assert.throws(() => readFileSync(doneCorrupt.targetPath));
    void badShaTarget;

    // P1-7 Resumed pull verifies full-file SHA-256 before rename
    const recvDirB = path.join(dirB, "recv");
    mkdirSync(recvDirB, { recursive: true });
    const resumeJobObj = storeB.createJob({
      direction: "pull",
      peerDeviceId: "devA",
      fileName: "resumed.bin",
      sourcePath: resumeFile,
      targetPath: path.join(recvDirB, "resumed.bin"),
      totalBytes: resumeData.length,
      status: "paused",
    });
    writeFileSync(`${resumeJobObj.targetPath}.${resumeJobObj.jobId}.lmcp.part`, resumeData.subarray(0, 50_000));
    assert.equal(coordB.resumeJob(resumeJobObj.jobId), true);
    const doneResume = await waitForJobDone(storeB, resumeJobObj.jobId);
    assert.equal(doneResume.status, "done", doneResume.error || "resume failed");
    assert.equal(doneResume.sha256, resumeSha);
    assert.equal(sha256(readFileSync(doneResume.targetPath)), resumeSha);

    // P2 mkdirFs empty name rejected, phone_files rejects ../escape, phone 0-byte push sends write action
    await assert.rejects(() => coordA.mkdirFs("local", dirA, "   "), /required|Invalid/i);
    await assert.rejects(() => coordA.listFsDir("phone1", "inbox:../../etc"), /traversal/i);
    const phoneZeroJob = await coordA.startDeviceJob({
      direction: "push",
      peerDeviceId: "phone1",
      sourcePath: emptyFile,
      destDir: "inbox:",
      fileName: "zero.txt",
      totalBytes: 0,
    });
    const donePhoneZero = await waitForJobDone(storeA, phoneZeroJob.jobId);
    assert.equal(donePhoneZero.status, "done", donePhoneZero.error || "phone zero push failed");
    assert.ok(phoneCalls.some((c) => c.name === "phone_files" && c.args.action === "write" && c.args.content === ""));
  } finally {
    storeA.dispose();
    storeB.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
