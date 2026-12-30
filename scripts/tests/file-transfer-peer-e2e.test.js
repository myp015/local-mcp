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
        localRecord: { deviceId: remoteId === "devB" ? "devA" : "devB", alias: "PeerNode", contactType: "own", permission: "full" },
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
        peerRecord: { deviceId: remoteId === "devB" ? "devA" : "devB", alias: "PeerNode", contactType: "own", permission: "full" },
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
    getDevice: (id) => (id === "devB" ? { deviceId: "devB", alias: "MacB", contactType: "own", permission: "full" } : id === "extC" ? { deviceId: "extC", alias: "GuestC", contactType: "contact", permission: "full" } : null),
    listDevices: () => [{ deviceId: "devB", alias: "MacB", contactType: "own", permission: "full" }, { deviceId: "extC", alias: "GuestC", contactType: "contact", permission: "full" }],
  };
  const peerStoreB = {
    getSelfDeviceId: () => "devB",
    getDevice: (id) => (id === "devA" ? { deviceId: "devA", alias: "WinA", contactType: "own", permission: "full" } : null),
    listDevices: () => [{ deviceId: "devA", alias: "WinA", contactType: "own", permission: "full" }],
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
      () => coordB.handleInboundTransferRpc("transfer/fs_list", { path: dirB }, { peerDeviceId: "devA", permission: "readonly", localRecord: { deviceId: "devA", contactType: "own", permission: "readonly" } }),
      /readonly/i
    );
  } finally {
    storeA.dispose();
    storeB.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
