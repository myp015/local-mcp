import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  computeAntigravityLiveStepsSig,
  extractAntigravityLiveInteraction,
  extractAntigravityLiveSteps,
} from "../../src/agents/providers/antigravity-interactions.js";
import { createAntigravityAdapter } from "../../src/agents/providers/antigravity.js";
import { createSessionStreamManager } from "../../src/ui/session-stream.js";
import {
  loadAntigravitySessionDetail,
  mergeAntigravityLiveStepsIntoSession,
  readAntigravityLastStepIndex,
} from "../../src/ui/sessions/antigravity.js";
import { createSessionController } from "../../src/ui/sessions/controller.js";

function writeTranscriptLines(homeDir, sid, entries) {
  const logsDir = path.join(homeDir, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, "transcript.jsonl");
  fs.writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return filePath;
}

test("extractAntigravityLiveSteps extracts streaming PLANNER_RESPONSE, partial huge tool args, USER_INPUT and running tools", () => {
  const hugeTruncatedArgs =
    '{"Path":"C:\\\\Users\\\\dev\\\\build_contract_docx.py","Overwrite":true,"Content":"' + "x".repeat(50_000);
  const steps = [
    {
      type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
      status: "CORTEX_STEP_STATUS_GENERATING",
      metadata: { viewableAt: "2026-12-29T02:05:11Z" },
      plannerResponse: {
        thinking: "Refining formal contract layout.",
        response: "我现在就更新脚本并重新生成渲染验收。",
        modifiedResponse: "我现在就更新脚本并重新生成渲染验收。",
        toolCalls: [
          {
            id: "call_write_1",
            name: "write_file",
            argumentsJson: hugeTruncatedArgs,
          },
        ],
      },
    },
    {
      type: "CORTEX_STEP_TYPE_RUN_COMMAND",
      status: "CORTEX_STEP_STATUS_RUNNING",
      metadata: {
        createdAt: "2026-12-29T02:06:00Z",
        toolCall: {
          id: "call_cmd_1",
          name: "run_command",
          argumentsJson: JSON.stringify({ CommandLine: "python build_contract_docx.py", toolSummary: "Build DOCX" }),
        },
      },
      runCommand: {
        combinedOutput: { full: "Rendering page 1...\nRendering page 2..." },
      },
    },
    {
      type: "CORTEX_STEP_TYPE_USER_INPUT",
      status: "CORTEX_STEP_STATUS_PENDING",
      metadata: { createdAt: "2026-12-29T02:06:44Z" },
      userInput: {
        userResponse: "试试 类似 正式合同样式",
      },
    },
  ];

  const live = extractAntigravityLiveInteraction(
    {
      status: "CASCADE_RUN_STATUS_RUNNING",
      trajectory: { trajectoryId: "traj-stream-1", steps },
    },
    "d06ea5d2-9c89-409d-843a-719a1a815a4f",
    53,
    { includeLiveSteps: true }
  );

  assert.equal(live.running, true);
  assert.equal(live.liveSteps.length, 3);
  assert.equal(live.liveSteps[0].stepIndex, 53);
  assert.equal(live.liveSteps[0].type, "PLANNER_RESPONSE");
  assert.equal(live.liveSteps[0].status, "GENERATING");
  assert.equal(live.liveSteps[0].content, "我现在就更新脚本并重新生成渲染验收。");
  assert.equal(live.liveSteps[0].toolCalls.length, 1);
  assert.equal(live.liveSteps[0].toolCalls[0].status, "RUNNING");
  assert.ok(live.liveSteps[0].toolCalls[0].args.includes("build_contract_docx.py"));
  assert.ok(live.liveSteps[0].toolCalls[0].args.length < 1024, "must summarize huge partial tool args cleanly");

  assert.equal(live.liveSteps[1].stepIndex, 54);
  assert.equal(live.liveSteps[1].type, "TOOL_STEP");
  assert.ok(live.liveSteps[1].outputPreview.includes("Rendering page 2..."));

  assert.equal(live.liveSteps[2].stepIndex, 55);
  assert.equal(live.liveSteps[2].type, "USER_INPUT");
  assert.equal(live.liveSteps[2].content, "试试 类似 正式合同样式");

  const sigA = computeAntigravityLiveStepsSig(live.liveSteps);
  const mutated = structuredClone(live.liveSteps);
  mutated[0].content += "追加内容";
  const sigB = computeAntigravityLiveStepsSig(mutated);
  assert.notEqual(sigA, sigB);
});

test("mergeAntigravityLiveStepsIntoSession overlays uncommitted generating steps and hands off seamlessly with identical seq on flush", (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ag-live-merge-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const sid = "d06ea5d2-9c89-409d-843a-719a1a815a4f";
  const logFile = writeTranscriptLines(tmpHome, sid, [
    {
      step_index: 52,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: "2026-12-29T02:04:45Z",
      content: "看起来 ui 不够正式？",
    },
  ]);

  const diskBefore = loadAntigravitySessionDetail(tmpHome, sid);
  assert.equal(diskBefore.timeline.length, 1);
  assert.equal(diskBefore.timeline[0].kind, "user");
  assert.equal(diskBefore.timeline[0].seq, 1);
  assert.deepEqual(readAntigravityLastStepIndex(logFile), { hasStepIndex: true, lastStepIndex: 52 });

  // Phase 1: Step 53 is GENERATING (thinking + response streamed, no tool calls yet)
  const livePhase1 = {
    running: true,
    waiting: false,
    liveSteps: extractAntigravityLiveSteps(
      [
        {
          type: "CORTEX_STEP_TYPE_USER_INPUT",
          status: "CORTEX_STEP_STATUS_DONE",
          metadata: { createdAt: "2026-12-29T02:04:45Z" },
          userInput: { userResponse: "看起来 ui 不够正式？" },
        },
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_GENERATING",
          metadata: { viewableAt: "2026-12-29T02:05:11Z" },
          plannerResponse: {
            thinking: "Need formal legal contract formatting.",
            response: "我现在就更新脚本并重新生成渲染验收。",
          },
        },
      ],
      52
    ),
  };

  const merged1 = mergeAntigravityLiveStepsIntoSession(
    { ...diskBefore, status: "running", totalTurns: 1, oldestSeq: 1, newestSeq: 1 },
    livePhase1,
    { sourcePath: logFile }
  );
  assert.equal(merged1.timeline.length, 3, "user + live thinking process_group + live streaming assistant");
  assert.equal(merged1.timeline[0].seq, 1);
  assert.equal(merged1.timeline[1].kind, "process_group");
  assert.equal(merged1.timeline[1].seq, 2);
  assert.equal(merged1.timeline[2].kind, "assistant");
  assert.equal(merged1.timeline[2].seq, 3);
  assert.equal(merged1.timeline[2].text, "我现在就更新脚本并重新生成渲染验收。");
  assert.equal(merged1.newestSeq, 3);

  // Phase 2: Step 53 starts emitting write_file tool call -> stage reply + tool fold into seq 2 process_group
  const livePhase2 = {
    running: true,
    waiting: false,
    liveSteps: extractAntigravityLiveSteps(
      [
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_GENERATING",
          metadata: { viewableAt: "2026-12-29T02:05:11Z" },
          plannerResponse: {
            thinking: "Need formal legal contract formatting.",
            response: "我现在就更新脚本并重新生成渲染验收。",
            toolCalls: [
              {
                id: "call_write_53",
                name: "write_file",
                argumentsJson: JSON.stringify({ Path: "C:\\work\\build_contract_docx.py" }),
              },
            ],
          },
        },
      ],
      53
    ),
  };

  const merged2 = mergeAntigravityLiveStepsIntoSession(
    { ...diskBefore, status: "running", totalTurns: 1, oldestSeq: 1, newestSeq: 1 },
    livePhase2,
    { sourcePath: logFile }
  );
  assert.equal(merged2.timeline.length, 2, "user + live process_group (thinking + commentary + write_file)");
  assert.equal(merged2.timeline[1].kind, "process_group");
  assert.equal(merged2.timeline[1].seq, 2);
  assert.equal(merged2.timeline[1].steps.some((s) => s.stepKind === "commentary" && (s.text || s.preview).includes("我现在就更新脚本")), true);
  assert.equal(merged2.timeline[1].steps.some((s) => s.stepKind === "tool" && s.status === "running"), true);

  // Phase 3: Step 53 finishes and flushes to transcript.jsonl -> live overlay drops Step 53 with zero duplicates and identical seq!
  writeTranscriptLines(tmpHome, sid, [
    {
      step_index: 52,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: "2026-12-29T02:04:45Z",
      content: "看起来 ui 不够正式？",
    },
    {
      step_index: 53,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: "2026-12-29T02:05:11Z",
      thought: "Need formal legal contract formatting.",
      content: "我现在就更新脚本并重新生成渲染验收。",
      tool_calls: [{ id: "call_write_53", name: "write_file", args: { Path: "C:\\work\\build_contract_docx.py" }, status: "DONE" }],
    },
  ]);

  const diskAfter = loadAntigravitySessionDetail(tmpHome, sid);
  assert.equal(diskAfter.timeline.length, 2);
  assert.equal(diskAfter.timeline[1].kind, "process_group");
  assert.equal(diskAfter.timeline[1].seq, 2);

  // Even if livePhase2 is still cached briefly before refresh, step 53 <= lastStepIndex (53) -> ZERO duplication!
  const mergedAfterFlush = mergeAntigravityLiveStepsIntoSession(
    { ...diskAfter, status: "running", totalTurns: 2, oldestSeq: 1, newestSeq: 2 },
    livePhase2,
    { sourcePath: logFile }
  );
  assert.equal(mergedAfterFlush.timeline.length, 2);
  assert.equal(mergedAfterFlush.timeline[1].seq, 2);
  assert.equal(mergedAfterFlush.timeline[1].count, diskAfter.timeline[1].count);

  // Phase 4: Next step 54 (PLANNER_RESPONSE) streams in the SAME turn -> merges into seq 2 process_group!
  const livePhase4 = {
    running: true,
    waiting: false,
    liveSteps: extractAntigravityLiveSteps(
      [
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_GENERATING",
          metadata: { viewableAt: "2026-12-29T02:07:10Z" },
          plannerResponse: {
            thinking: "Verifying rendered pages.",
            toolCalls: [{ id: "call_read_54", name: "read_file", argumentsJson: JSON.stringify({ Path: "page-1.png" }) }],
          },
        },
      ],
      54
    ),
  };
  const mergedSameTurn = mergeAntigravityLiveStepsIntoSession(
    { ...diskAfter, status: "running", totalTurns: 2, oldestSeq: 1, newestSeq: 2 },
    livePhase4,
    { sourcePath: logFile }
  );
  assert.equal(mergedSameTurn.timeline.length, 2, "must merge into existing trailing process_group without splitting");
  assert.equal(mergedSameTurn.timeline[1].seq, 2);
  assert.equal(mergedSameTurn.timeline[1].count, 2);
});

test("controller and session-stream push live streaming Antigravity text while transcript.jsonl stays frozen on disk", async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ag-live-stream-"));
  const sid = "22222222-3333-4444-8555-666666666662";
  const key = `antigravity:${sid}`;
  writeTranscriptLines(tmpHome, sid, [
    {
      step_index: 10,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: "2026-12-29T02:04:45Z",
      content: "帮我重排正式合同",
    },
  ]);

  let streamedText = "第一段流式回复";
  let liveRpcCalls = 0;
  const mockProvider = {
    name: "antigravity",
    async getLiveInteraction(targetSid) {
      liveRpcCalls += 1;
      assert.equal(targetSid, sid);
      const steps = [
        {
          type: "CORTEX_STEP_TYPE_USER_INPUT",
          status: "CORTEX_STEP_STATUS_DONE",
          metadata: { createdAt: "2026-12-29T02:04:45Z" },
          userInput: { userResponse: "帮我重排正式合同" },
        },
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_GENERATING",
          metadata: { viewableAt: "2026-12-29T02:05:00Z" },
          plannerResponse: {
            response: streamedText,
            modifiedResponse: streamedText,
          },
        },
      ];
      return {
        ...extractAntigravityLiveInteraction(
          { status: "CASCADE_RUN_STATUS_RUNNING", trajectory: { trajectoryId: "traj-live-2", steps } },
          sid,
          10,
          { includeLiveSteps: true }
        ),
        lastModifiedMs: Date.now(),
      };
    },
  };

  const mockHub = {
    events: new EventEmitter(),
    providers: new Map([["antigravity", mockProvider]]),
    store: {
      listTasks: () => [],
      getTask: () => null,
      listRegistered: () => [],
    },
    probeEngines: () => [{ engine: "antigravity", installed: true, available: true, running: true, desktopRunning: true }],
    listRegistered: () => [],
  };

  const ctl = createSessionController({
    config: { state: { allowedRoots: [tmpHome] } },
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

  const firstHit = await waitForText("第一段流式回复");
  assert.ok(firstHit, "should push initial live generating text without transcript.jsonl changing");
  assert.equal(firstHit.status, "running");

  // Update streamed text while transcript.jsonl remains completely frozen on disk!
  streamedText = "第一段流式回复\n第二段增量更新完成";
  const secondHit = await waitForText("第二段增量更新完成");
  assert.ok(secondHit, "should push subsequent streaming text deltas within active poll window");
  assert.ok(liveRpcCalls >= 2);

  // Verify paging older history (before > 0) does NOT append live tail steps
  const olderPage = ctl.getSessionDetail(key, { before: 1, limit: 10 });
  assert.equal(olderPage.session?.timeline?.length || 0, 0);
});

test("antigravity adapter fastTailHint reads GetCascadeTrajectorySteps directly without repeating GetAllCascadeTrajectories", async () => {
  const sid = "33333333-4444-4555-8666-777777777773";
  const calls = [];
  let finished = false;
  const adapter = createAntigravityAdapter({
    findActiveHub: () => ({ httpPort: 51998, csrfToken: "test" }),
    fetchImpl: async (url) => {
      const method = url.split("/").pop();
      calls.push(method);
      if (method === "GetAllCascadeTrajectories") {
        return Response.json({
          trajectorySummaries: {
            [sid]: {
              trajectoryId: "traj-fast",
              status: finished ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
              stepCount: 20,
              lastUserInputStepIndex: 18,
              lastModifiedTime: "2026-12-29T02:05:11Z",
            },
          },
        });
      }
      if (method === "GetCascadeTrajectorySteps") {
        return Response.json({
          steps: [
            {
              type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
              status: finished ? "CORTEX_STEP_STATUS_DONE" : "CORTEX_STEP_STATUS_GENERATING",
              plannerResponse: { response: finished ? "已完成" : "流式生成中..." },
            },
          ],
        });
      }
      throw new Error(`Unexpected RPC: ${method}`);
    },
  });

  const fastRes = await adapter.getLiveInteraction(sid, {
    includeLiveSteps: true,
    fastTailHint: {
      trajectoryId: "traj-fast",
      runStatus: "CASCADE_RUN_STATUS_RUNNING",
      stepOffset: 19,
      lastModifiedMs: 1700000000000,
    },
  });
  assert.equal(fastRes.usedFastTail, true);
  assert.equal(fastRes.liveSteps[0].content, "流式生成中...");
  assert.deepEqual(calls.splice(0), ["GetCascadeTrajectorySteps"]);

  // Once the final planner response transitions to DONE with no toolCalls, fastTail falls back to GetAllCascadeTrajectories!
  finished = true;
  const doneRes = await adapter.getLiveInteraction(sid, {
    includeLiveSteps: true,
    fastTailHint: {
      trajectoryId: "traj-fast",
      runStatus: "CASCADE_RUN_STATUS_RUNNING",
      stepOffset: 19,
      lastModifiedMs: 1700000000000,
    },
  });
  assert.equal(doneRes.idle, true);
  assert.equal(doneRes.running, false);
  assert.deepEqual(calls, ["GetCascadeTrajectorySteps", "GetAllCascadeTrajectories", "GetCascadeTrajectorySteps"]);
});

test("mergeAntigravityLiveStepsIntoSession patches existing running tool in place, handles mid-gen USER_INPUT, and guards legacy transcripts without step_index", (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ag-live-edge-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  // Case A: Existing tool step updated in place + queued USER_INPUT appended without duplicating tool
  const sidA = "44444444-5555-4666-8777-888888888884";
  const logA = writeTranscriptLines(tmpHome, sidA, [
    {
      step_index: 52,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: "2026-12-29T02:04:45Z",
      content: "看起来 ui 不够正式？",
    },
    {
      step_index: 53,
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: "2026-12-29T02:05:11Z",
      content: "我现在就更新脚本。",
      tool_calls: [{ id: "call_cmd_54", name: "run_command", args: { CommandLine: "python build.py" }, status: "RUNNING" }],
    },
  ]);
  const diskA = loadAntigravitySessionDetail(tmpHome, sidA);
  assert.equal(diskA.timeline.length, 2);
  assert.equal(diskA.timeline[1].kind, "process_group");
  assert.equal(diskA.timeline[1].count, 1);

  const liveA = {
    running: true,
    waiting: false,
    liveSteps: extractAntigravityLiveSteps(
      [
        {
          type: "CORTEX_STEP_TYPE_RUN_COMMAND",
          status: "CORTEX_STEP_STATUS_RUNNING",
          metadata: {
            createdAt: "2026-12-29T02:06:00Z",
            toolCall: { id: "call_cmd_54", name: "run_command", argumentsJson: JSON.stringify({ CommandLine: "python build.py" }) },
          },
          runCommand: { combinedOutput: { full: "Page 12 rendered" } },
        },
        {
          type: "CORTEX_STEP_TYPE_USER_INPUT",
          status: "CORTEX_STEP_STATUS_PENDING",
          metadata: { createdAt: "2026-12-29T02:06:44Z" },
          userInput: { userResponse: "试试标杆合同格式" },
        },
      ],
      54
    ),
  };

  const mergedA = mergeAntigravityLiveStepsIntoSession(
    { ...diskA, status: "running", totalTurns: 2, oldestSeq: 1, newestSeq: 2 },
    liveA,
    { sourcePath: logA }
  );
  assert.equal(mergedA.timeline.length, 3, "user + patched process_group + mid-gen USER_INPUT");
  assert.equal(mergedA.timeline[1].count, 1, "must NOT duplicate call_cmd_54");
  const patchedTool = mergedA.timeline[1].steps.find((s) => s.id === "call_cmd_54" || s.stepId === "call_cmd_54");
  assert.ok(patchedTool);
  assert.equal(patchedTool.status, "running");
  assert.ok(String(patchedTool.outputPreview || "").includes("Page 12 rendered"));
  assert.equal(mergedA.timeline[2].kind, "user");
  assert.equal(mergedA.timeline[2].text, "试试标杆合同格式");
  assert.equal(mergedA.timeline[2].seq, 3);

  // Case B: Legacy transcript without step_index must ignore DONE RPC steps and only overlay in-flight steps
  const sidB = "55555555-6666-4777-8888-999999999995";
  const logB = writeTranscriptLines(tmpHome, sidB, [
    {
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      status: "DONE",
      created_at: "2026-12-29T02:00:00Z",
      content: "旧格式日志",
    },
    {
      type: "PLANNER_RESPONSE",
      source: "MODEL",
      status: "DONE",
      created_at: "2026-12-29T02:00:05Z",
      content: "已完成旧回复",
    },
  ]);
  const diskB = loadAntigravitySessionDetail(tmpHome, sidB);
  assert.deepEqual(readAntigravityLastStepIndex(logB), { hasStepIndex: false, lastStepIndex: -1 });
  const liveB = {
    running: true,
    waiting: false,
    liveSteps: extractAntigravityLiveSteps(
      [
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_DONE",
          plannerResponse: { response: "已完成旧回复" },
        },
        {
          type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
          status: "CORTEX_STEP_STATUS_GENERATING",
          plannerResponse: { response: "实时新回复" },
        },
      ],
      1
    ),
  };
  const mergedB = mergeAntigravityLiveStepsIntoSession(
    { ...diskB, status: "running", totalTurns: 2, oldestSeq: 1, newestSeq: 2 },
    liveB,
    { sourcePath: logB }
  );
  assert.equal(mergedB.timeline.length, 3);
  assert.equal(mergedB.timeline[1].text, "已完成旧回复");
  assert.equal(mergedB.timeline[2].text, "实时新回复");
});


test("readAntigravityLastStepIndex falls back to compact transcript.jsonl when transcript_full.jsonl tail line exceeds 256KB", (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ag-live-full-fallback-"));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const sid = "66666666-7777-4888-9999-000000000006";
  const logsDir = path.join(tmpHome, ".gemini", "antigravity", "brain", sid, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  const compactPath = path.join(logsDir, "transcript.jsonl");

  // Full file ends with a single 320KB line whose step_index is near the front (beyond 256KB tail slice).
  const hugeLine = JSON.stringify({
    step_index: 88,
    type: "GENERIC",
    status: "DONE",
    content: "Z".repeat(320_000),
  });
  fs.writeFileSync(fullPath, `${hugeLine}\n`, "utf8");
  fs.writeFileSync(
    compactPath,
    `${JSON.stringify({ step_index: 88, type: "GENERIC", status: "DONE", content: "truncated" })}\n`,
    "utf8"
  );

  assert.deepEqual(readAntigravityLastStepIndex(fullPath), { hasStepIndex: true, lastStepIndex: 88 });
});
