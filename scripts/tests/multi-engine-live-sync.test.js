import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";

import { createDshAdapter } from "../../src/agents/providers/dsh.js";
import { createOpenCodeAdapter } from "../../src/agents/providers/opencode.js";
import { AgentStore } from "../../src/agents/store.js";
import { createRuntimeConfig } from "../../src/core/config.js";
import { createSessionStreamManager } from "../../src/ui/session-stream.js";
import { resolveSessionTaskCalibration } from "../../src/ui/sessions/controller-helpers.js";
import { createSessionController } from "../../src/ui/sessions/controller.js";
import { mergeDshLiveRecordsIntoSession } from "../../src/ui/sessions/dsh.js";
import { mergeLiveTaskOverlayIntoSession } from "../../src/ui/sessions/live-task-overlay.js";
import { mergeOpenCodeLiveMessagesIntoSession } from "../../src/ui/sessions/opencode.js";

test("DSH getLiveInteraction + mergeDshLiveRecordsIntoSession overlays live RPC events before .zst flushes and deduplicates after catchup", async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-live-sync-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const sid = "session-dsh-live-1";
  const dshDir = path.join(tmpHome, ".dsh", "sessions");
  fs.mkdirSync(dshDir, { recursive: true });
  const zstdFile = path.join(dshDir, `${sid}.zst`);
  const t1 = Date.UTC(2026, 11, 29, 3, 0, 0);
  const baseRecords = [
    { type: "session", time: t1, cwd: tmpHome },
    { type: "user/message", time: t1 + 10, data: { content: [{ type: "text", text: "检查合同" }] } },
    { type: "assistant/message", time: t1 + 20, data: { message: { content: [{ type: "text", text: "已完成第一轮检查" }] } } },
  ];
  fs.writeFileSync(zstdFile, zlib.zstdCompressSync(Buffer.from(baseRecords.map((r) => JSON.stringify(r)).join("\n") + "\n")));

  let rpcState = { running: true, queue: [], pendingInput: [] };
  let rpcRecords = [
    ...baseRecords,
    { type: "turn/start", time: t1 + 1000 },
    { type: "user/message", time: t1 + 1010, data: { content: [{ type: "text", text: "改成正式版式" }] } },
    {
      type: "assistant/message",
      time: t1 + 1050,
      data: {
        message: {
          content: [
            { type: "thinking", text: "Checking layout rules." },
            { type: "text", text: "正在实时生成正式版式..." },
          ],
        },
      },
    },
  ];

  const adapter = createDshAdapter({
    homeDir: tmpHome,
    probeServer: async () => "http://127.0.0.1:59111",
    fetchImpl: async (url) => {
      if (url.endsWith("/api/session/state")) {
        return Response.json({ type: "server-response", result: { ok: true, value: rpcState } });
      }
      if (url.endsWith("/api/session/events")) {
        return Response.json({ type: "server-response", result: { ok: true, value: { records: rpcRecords } } });
      }
      throw new Error(`Unexpected DSH RPC: ${url}`);
    },
  });

  const live1 = await adapter.getLiveInteraction(sid);
  assert.equal(live1.running, true);
  assert.equal(live1.waiting, false);
  assert.equal(live1.liveRecords.length, 6);

  const diskSession = {
    id: `dsh:${sid}`,
    sessionId: sid,
    engine: "dsh",
    cwd: tmpHome,
    status: "running",
    version: "100:10:2:running",
    totalTurns: 2,
    oldestSeq: 1,
    newestSeq: 2,
    timeline: [
      { kind: "user", seq: 1, text: "检查合同", time: new Date(t1 + 10).toISOString() },
      { kind: "assistant", seq: 2, text: "已完成第一轮检查", time: new Date(t1 + 20).toISOString() },
    ],
  };

  const merged1 = mergeDshLiveRecordsIntoSession(diskSession, live1);
  assert.equal(merged1.timeline.length, 5);
  assert.equal(merged1.timeline[2].kind, "user");
  assert.equal(merged1.timeline[2].text, "改成正式版式");
  assert.equal(merged1.timeline[3].kind, "process_group");
  assert.equal(merged1.timeline[4].kind, "assistant");
  assert.equal(merged1.timeline[4].text, "正在实时生成正式版式...");

  // Waiting approval state
  rpcState = {
    running: false,
    queue: [],
    pendingInput: [{ id: "perm-dsh-1", kind: "command", command: "python build.py", reason: "Run build" }],
  };
  const liveWait = await adapter.getLiveInteraction(sid);
  assert.equal(liveWait.waiting, true);
  assert.ok(liveWait.pendingPermission);
  assert.equal(liveWait.pendingPermission.engine, "dsh");

  // Once .zst catches up with the exact same 2nd turn, merging produces zero duplicates
  const caughtUpDisk = {
    ...merged1,
    timeline: merged1.timeline.map((it) => ({ ...it })),
  };
  const noDup = mergeDshLiveRecordsIntoSession(caughtUpDisk, live1);
  assert.equal(noDup.timeline.length, 5);
});

test("OpenCode/MiMo getLiveInteraction + mergeOpenCodeLiveMessagesIntoSession overlays live HTTP messages and deduplicates after SQLite catchup", async () => {
  const sid = "oc-sess-live-1";
  let sessionBusy = true;
  let assistantText = "正在通过 OpenCode HTTP 生成...";

  const adapter = createOpenCodeAdapter({
    probeServer: async () => "http://127.0.0.1:4096",
    fetchImpl: async (url) => {
      if (url.includes("/session/status")) {
        return Response.json({
          [sid]: { type: sessionBusy ? "busy" : "idle" },
        });
      }
      if (url.includes(`/session/${sid}/message`)) {
        return Response.json([
          {
            info: { id: "m1", role: "user", time: { created: 1700000000000 } },
            parts: [{ id: "p1", type: "text", text: "第一轮问题" }],
          },
          {
            info: { id: "m2", role: "assistant", time: { created: 1700000001000 } },
            parts: [{ id: "p2", type: "text", text: "第一轮回答" }],
          },
          {
            info: { id: "m3", role: "user", time: { created: 1700000002000 } },
            parts: [{ id: "p3", type: "text", text: "第二轮追问" }],
          },
          {
            info: { id: "m4", role: "assistant", time: { created: 1700000003000, updated: 1700000004000 } },
            parts: [
              { id: "p4", type: "reasoning", text: "Thinking about OpenCode live delta" },
              {
                id: "p5",
                type: "tool",
                callID: "tc_oc_1",
                tool: "read_file",
                state: { status: "running", input: { path: "src/app.js" } },
              },
              { id: "p6", type: "text", text: assistantText },
            ],
          },
        ]);
      }
      throw new Error(`Unexpected OpenCode HTTP: ${url}`);
    },
  });

  const live1 = await adapter.getLiveInteraction(sid);
  assert.equal(live1.running, true);
  assert.equal(live1.liveMessages.length, 4);

  const diskSession = {
    id: `opencode:${sid}`,
    sessionId: sid,
    engine: "opencode",
    cwd: "/tmp/proj",
    status: "running",
    version: "100:10:2:running",
    totalTurns: 2,
    oldestSeq: 1,
    newestSeq: 2,
    timeline: [
      { kind: "user", seq: 1, text: "第一轮问题" },
      { kind: "assistant", seq: 2, text: "第一轮回答" },
    ],
  };

  const merged1 = mergeOpenCodeLiveMessagesIntoSession(diskSession, live1);
  assert.equal(merged1.timeline.length, 5);
  assert.equal(merged1.timeline[2].text, "第二轮追问");
  assert.equal(merged1.timeline[3].kind, "process_group");
  assert.equal(merged1.timeline[4].kind, "assistant");
  assert.equal(merged1.timeline[4].text, "正在通过 OpenCode HTTP 生成...");

  // Streaming text grows -> liveSig changes and merged text updates
  assistantText = "正在通过 OpenCode HTTP 生成...完成增量段落";
  const live2 = await adapter.getLiveInteraction(sid);
  assert.notEqual(live1.liveSig, live2.liveSig);
  const merged2 = mergeOpenCodeLiveMessagesIntoSession(diskSession, live2);
  assert.equal(merged2.timeline[4].text, assistantText);

  // Caught up SQLite -> zero duplicates
  const caughtUp = { ...merged2, timeline: merged2.timeline.map((x) => ({ ...x })) };
  const noDup = mergeOpenCodeLiveMessagesIntoSession(caughtUp, live2);
  assert.equal(noDup.timeline.length, 5);
});

test("Universal Turn 2+ live task overlay streams non-ACP outputs onto disk-backed Claude/Codex sessions without duplicating user prompt", async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "multi-turn2-live-"));
  t.after(() => {
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {}
  });

  const sid = "claude-sess-turn2";
  const claudeDir = path.join(tmpHome, ".claude", "projects", "proj-a");
  fs.mkdirSync(claudeDir, { recursive: true });
  const jsonlPath = path.join(claudeDir, `${sid}.jsonl`);
  fs.writeFileSync(
    jsonlPath,
    [
      JSON.stringify({ type: "user", timestamp: "2026-12-29T01:00:00Z", cwd: tmpHome, message: { role: "user", content: "第一轮" } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-12-29T01:00:05Z", message: { role: "assistant", content: [{ type: "text", text: "第一轮完成" }] } }),
    ].join("\n") + "\n",
    "utf8"
  );
  // Keep Turn 1 strictly older than Turn 2 createTask() so same-millisecond clocks do not race.
  const pastTurn1 = new Date(Date.now() - 5000);
  fs.utimesSync(jsonlPath, pastTurn1, pastTurn1);

  const store = new AgentStore(path.join(tmpHome, "agent-store"), { homeDir: tmpHome });
  const task = store.createTask({
    engine: "claude",
    sessionId: sid,
    prompt: "第二轮实时流式任务",
    cwd: tmpHome,
    status: "working",
    transport: "claude_stream_json",
  });
  store.appendTaskOutput(task.taskId, "[thinking] 正在分析文件\n[cmd] npm test\n第二轮实时回复片段");

  const mockHub = {
    events: new EventEmitter(),
    providers: new Map([["claude", { name: "claude", probe: () => ({ engine: "claude", available: true, installed: true }) }]]),
    store,
    probeEngines: () => [{ engine: "claude", installed: true, available: true, running: true }],
    listRegistered: () => [],
  };

  const ctl = createSessionController({
    config: createRuntimeConfig({ cwd: tmpHome, env: { ALLOW_AGENTS: "1", LOCALMCP_ALLOWED_ROOTS: tmpHome } }),
    agentHub: mockHub,
    homeDir: tmpHome,
    dbPath: path.join(tmpHome, "ui.sqlite"),
    enableBackgroundSync: false,
    enableTurnIndexer: false,
  });
  t.after(() => ctl.close());

  const d1 = ctl.getSessionDetail(`claude:${sid}`, { limit: 15 });
  assert.equal(d1.session.status, "running");
  assert.ok(d1.session.timeline.some((it) => it.kind === "user" && it.text === "第二轮实时流式任务"));
  assert.ok(d1.session.timeline.some((it) => it.kind === "process_group"));
  assert.ok(d1.session.timeline.some((it) => it.kind === "assistant" && String(it.text).includes("第二轮实时回复片段")));

  // Append more output -> version changes and unchanged is false!
  store.appendTaskOutput(task.taskId, "\n追加流式输出");
  const d2 = ctl.getSessionDetail(`claude:${sid}`, { limit: 15, version: d1.session.version });
  assert.equal(d2.unchanged, false);
  assert.ok(d2.session.timeline.some((it) => it.kind === "assistant" && String(it.text).includes("追加流式输出")));

  // Disk catches up with the user prompt (still no assistant reply) -> user turn must NOT duplicate
  const diskWithUser = {
    ...d2.session,
    timeline: [
      { kind: "user", seq: 1, text: "第一轮" },
      { kind: "assistant", seq: 2, text: "第一轮完成" },
      { kind: "user", seq: 3, text: "第二轮实时流式任务" },
    ],
    totalTurns: 3,
    oldestSeq: 1,
    newestSeq: 3,
  };
  const deduped = mergeLiveTaskOverlayIntoSession(diskWithUser, {
    task,
    out: store.readTaskOutput(task.taskId, { cursor: null, maxChars: 16000 }),
    status: "running",
    cwd: tmpHome,
  });
  assert.equal(deduped.applied, true);
  const userMatches = deduped.session.timeline.filter((it) => it.kind === "user" && it.text === "第二轮实时流式任务");
  assert.equal(userMatches.length, 1);

  // NTFS sub-millisecond mtime in the same integer millisecond as dispatchedAtMs must not trip waiting.
  const sameMs = Date.now();
  const sameMsTask = store.createTask({
    engine: "claude",
    sessionId: "claude-sess-subms",
    prompt: "同毫秒测试",
    cwd: tmpHome,
    status: "working",
    transport: "claude_stream_json",
  });
  sameMsTask.createdAt = new Date(sameMs).toISOString();
  sameMsTask.lastUpdatedAt = new Date(sameMs).toISOString();
  sameMsTask.dispatchedAtMs = sameMs;
  const subMsCal = resolveSessionTaskCalibration(
    mockHub,
    () => sameMsTask,
    [sameMsTask],
    { desktopRunning: false },
    { status: "ready", _logTerminalDone: true, sourceMtimeMs: sameMs + 0.75, updatedAt: new Date(sameMs).toISOString() }
  );
  assert.equal(subMsCal.effStatus, "running");
});

test("session-stream pushes live RPC deltas for dsh: and opencode: while disk files remain frozen", async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "multi-stream-push-"));
  const sid = "oc-stream-1";
  const key = `opencode:${sid}`;
  const dbDir = path.join(tmpHome, ".local", "share", "opencode", "storage", "message", sid);
  fs.mkdirSync(dbDir, { recursive: true });
  fs.writeFileSync(
    path.join(dbDir, "msg_1.json"),
    JSON.stringify({ id: "msg_1", role: "user", time: { created: 1700000000000 } }),
    "utf8"
  );
  const partDir = path.join(tmpHome, ".local", "share", "opencode", "storage", "part", "msg_1");
  fs.mkdirSync(partDir, { recursive: true });
  fs.writeFileSync(
    path.join(partDir, "part_1.json"),
    JSON.stringify({ id: "part_1", type: "text", text: "开始测试" }),
    "utf8"
  );

  let streamedText = "OpenCode 第一段流式";
  const mockOpenCodeProvider = {
    name: "opencode",
    async getLiveInteraction(targetSid) {
      assert.equal(targetSid, sid);
      return {
        sessionId: sid,
        running: true,
        waiting: false,
        idle: false,
        pendingPermission: null,
        pendingQuestion: null,
        liveMessages: [
          { id: "msg_1", role: "user", time: "2026-12-29T03:00:00Z", parts: [{ id: "part_1", type: "text", text: "开始测试" }] },
          { id: "msg_2", role: "assistant", time: "2026-12-29T03:00:01Z", parts: [{ id: "part_2", type: "text", text: streamedText }] },
        ],
        liveSig: `sig:${streamedText.length}`,
        lastModifiedMs: Date.now(),
      };
    },
  };

  const store = new AgentStore(path.join(tmpHome, "agent-store"), { homeDir: tmpHome });
  const mockHub = {
    events: new EventEmitter(),
    providers: new Map([["opencode", mockOpenCodeProvider]]),
    store,
    probeEngines: () => [{ engine: "opencode", installed: true, available: true, running: true }],
    listRegistered: () => [],
  };

  const ctl = createSessionController({
    config: createRuntimeConfig({ cwd: tmpHome, env: { ALLOW_AGENTS: "1", LOCALMCP_ALLOWED_ROOTS: tmpHome } }),
    agentHub: mockHub,
    homeDir: tmpHome,
    enableBackgroundSync: false,
    enableTurnIndexer: false,
  });
  const stream = createSessionStreamManager({ sessionCtl: ctl, pollIntervalMs: 80, idlePollIntervalMs: 120 });
  t.after(() => {
    stream.close();
    ctl.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  const received = [];
  const sub = {
    sendEvent(ev) {
      received.push(ev);
      return true;
    },
  };
  stream.subscribe(sub, key);

  const waitForText = async (expected, timeoutMs = 2500) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = received.find((ev) =>
        Array.isArray(ev?.tailItems) &&
        ev.tailItems.some((it) => it?.kind === "assistant" && String(it.text || "").includes(expected))
      );
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 40));
    }
    return null;
  };

  const hit1 = await waitForText("OpenCode 第一段流式");
  assert.ok(hit1, "must push initial OpenCode live HTTP response");

  streamedText = "OpenCode 第一段流式 + 第二段增量";
  const hit2 = await waitForText("第二段增量");
  assert.ok(hit2, "must push subsequent OpenCode live HTTP deltas");
});

test("audit fixes: live-task-overlay preserves richer disk process_group, opencode compacts huge tool inputs, and dsh liveSig catches same-length mutations", async (t) => {
  // 1. Richer disk process_group must be preserved while trailing live assistant text appends cleanly with detailsByStepId returned.
  const baseSession = {
    id: "claude:sess-rich-pg",
    engine: "claude",
    sessionId: "sess-rich-pg",
    cwd: "C:\\demo",
    status: "running",
    totalTurns: 3,
    oldestSeq: 1,
    newestSeq: 3,
    timeline: [
      { kind: "user", seq: 1, text: "Check repo", time: "2026-12-29T03:00:00Z" },
      {
        kind: "process_group",
        seq: 2,
        count: 3,
        stepCount: 3,
        steps: [
          { stepId: "t1", stepKind: "tool", status: "ok", toolName: "read_file" },
          { stepId: "t2", stepKind: "tool", status: "ok", toolName: "edit_file" },
          { stepId: "t3", stepKind: "tool", status: "ok", toolName: "run_command" },
        ],
        tools: [],
      },
      { kind: "assistant", seq: 3, text: "Initial", time: "2026-12-29T03:00:05Z" },
    ],
  };
  const overlaid = mergeLiveTaskOverlayIntoSession(baseSession, {
    task: {
      taskId: "tsk_rich_1",
      prompt: "Check repo",
      createdAt: "2026-12-29T03:00:00Z",
      lastUpdatedAt: "2026-12-29T03:00:10Z",
    },
    out: { text: "[thinking] verifying final summary\nInitial plus much longer streamed answer", totalChars: 80 },
    status: "running",
  });
  assert.equal(overlaid.applied, true);
  assert.ok(overlaid.detailsByStepId instanceof Map);
  assert.equal(overlaid.session.timeline[1].kind, "process_group");
  assert.equal(overlaid.session.timeline[1].stepCount, 3, "richer disk process_group must stay intact");
  assert.equal(overlaid.session.timeline[2].kind, "assistant");
  assert.equal(overlaid.session.timeline[2].seq, 3);
  assert.ok(overlaid.session.timeline[2].text.includes("longer streamed answer"));

  // 2. OpenCode getLiveInteraction compacts oversized (>100KB) tool inputs cleanly.
  const hugeContent = "A".repeat(120_000);
  const ocAdapter = createOpenCodeAdapter({
    probeServer: async () => "http://127.0.0.1:4099",
    fetchImpl: async (url) => {
      if (url.endsWith("/session/status")) {
        return Response.json({ "oc-huge": { type: "busy" } });
      }
      return Response.json([
        {
          info: { id: "m1", role: "assistant", time: { created: 1700000001000 } },
          parts: [
            {
              id: "p1",
              callID: "c1",
              type: "tool",
              tool: "write_file",
              state: { status: "running", input: { path: "big.txt", content: hugeContent }, output: "" },
            },
          ],
        },
      ]);
    },
  });
  const ocRes = await ocAdapter.getLiveInteraction("oc-huge");
  assert.equal(ocRes.running, true);
  const toolPart = ocRes.liveMessages[0].parts[0];
  assert.ok(JSON.stringify(toolPart.state.input).length < 4096, "oversized live tool input must be compacted");
  assert.equal(toolPart.state.input.content.length, 512);

  // 3. DSH liveSig changes on same-length content mutation.
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-sig-mut-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  let replyBody = "AAAA";
  const dshAdapter = createDshAdapter({
    homeDir: tmpHome,
    probeServer: async () => "http://127.0.0.1:4199",
    fetchImpl: async (url) => {
      if (url.endsWith("/api/session/state")) {
        return Response.json({ type: "server-response", result: { ok: true, value: { running: true, pendingInput: [], queue: [] } } });
      }
      return Response.json({
        type: "server-response",
        result: {
          ok: true,
          value: {
            records: [
              { type: "assistant/message", time: 1000, data: { message: { content: [{ type: "text", text: replyBody }] } } },
            ],
          },
        },
      });
    },
  });
  const r1 = await dshAdapter.getLiveInteraction("dsh-mut-1");
  replyBody = "BBBB";
  const r2 = await dshAdapter.getLiveInteraction("dsh-mut-1");
  assert.ok(r1.liveSig && r2.liveSig);
  assert.notEqual(r1.liveSig, r2.liveSig, "same-length content mutation must change liveSig");
});
