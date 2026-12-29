import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { errorResult } from "../../src/core/protocol.js";
import { createComputerTool } from "../../src/tools/computer.js";
import { CuaDriverClient, createDesktopCuaTools } from "../../src/tools/desktop-cua.js";
import { macConsoleState, readMacDesktop, requireMacDesktop } from "../../src/tools/mac-desktop.js";
import { createToolRegistry } from "../../src/tools/registry.js";
import { createSystemTools } from "../../src/tools/system.js";

const user = { kCGSSessionOnConsoleKey: true, kCGSSessionUserIDKey: 501, kCGSessionLoginDoneKey: true };
const auth = { requireCapability() {}, requireControlAuth() {}, requireReadAuth() {} };
const context = { authContext: { kind: "local" } };
const config = { state: { platform: "darwin", allowGui: true, allowScreenshot: true } };
const locked = async () => ({ state: "locked", automaticUnlock: false });
const denied = { code: "MAC_SCREEN_LOCKED" };

test("Mac console selection distinguishes lock, login, fast user switching and malformed data", () => {
  const other = { ...user, kCGSSessionUserIDKey: 502 };
  assert.equal(macConsoleState([user], 501), "unlocked");
  assert.equal(macConsoleState([{ ...user, CGSSessionScreenIsLocked: false }], 501), "unlocked");
  assert.equal(macConsoleState([{ ...other, kCGSSessionOnConsoleKey: false }, { ...user, CGSSessionScreenIsLocked: true }], 501), "locked");
  assert.equal(macConsoleState([other], 501), "inactive");
  assert.equal(macConsoleState([{ ...user, kCGSSessionOnConsoleKey: false }], 501), "inactive");
  assert.equal(macConsoleState([{ ...user, kCGSessionLoginDoneKey: false }], 501), "inactive");
  assert.equal(macConsoleState([], 501), "inactive");
  for (const data of [null, {}, [null], [user, other], [{ ...user, CGSSessionScreenIsLocked: "0" }]]) {
    assert.equal(macConsoleState(data, 501), "unknown");
  }
});

test("Mac probe returns only status, never raw accounts or diagnostic output", async () => {
  const run = async (cmd, argv, options) => {
    assert.equal(cmd, "/bin/sh");
    assert.match(argv[1], /IOConsoleUsers/);
    assert.ok(options.timeout > 0);
    return { stdout: JSON.stringify([{ ...user, privateName: "private", CGSSessionScreenIsLocked: true }]) };
  };
  assert.deepEqual(await readMacDesktop({ uid: 501, run }), await locked());
  for (const bad of [async () => ({ stdout: "invalid" }), async () => { throw new Error("private"); }]) {
    assert.deepEqual(await readMacDesktop({ uid: 501, run: bad }), { state: "unknown", automaticUnlock: false });
  }
  for (const state of ["unknown", "inactive"]) {
    await assert.rejects(requireMacDesktop(async () => ({ state })), { code: "MAC_SESSION_" + state.toUpperCase() });
  }
});

test("Mac screenshots stop before capture and discard a capture if the screen locks in flight", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mac-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const artifactDir = path.join(dir, "artifacts");
  let state = "locked";
  let captures = 0;
  const tools = createSystemTools({
    config: { state: { ...config.state, artifactDir } },
    auth,
    readDesktop: async () => ({ state }),
    execFileFn: async (_cmd, argv) => {
      captures++;
      await writeFile(argv.at(-1), "discard");
      state = "locked";
    },
  });
  const capture = tools.find((x) => x.name === "take_screenshot");
  for (const args of [{}, { app: "WeChat" }, { window_id: 3 }]) {
    await assert.rejects(capture.handler(args, context), denied);
  }
  assert.equal(captures, 0);
  assert.equal(existsSync(artifactDir), false);
  state = "unlocked";
  await assert.rejects(capture.handler({}, context), denied);
  assert.equal(captures, 1);
  assert.deepEqual(await readdir(artifactDir), []);
});

async function isolatedConfig(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mac-console-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    state: {
      ...config.state, artifactDir: dir, cwd: dir, allowedRoots: [dir], allowAgents: false,
      primarySkillDir: dir, guideFilePath: path.join(dir, "GUIDE.md"),
      permissions: { ALLOW_READ: true, ALLOW_GUI: true, ALLOW_SCREENSHOT: true },
    },
    getCapabilities: () => ({ oauth: false }),
  };
}

test("computer_status exposes Mac desktop availability only after read authorization", async (t) => {
  const local = await isolatedConfig(t);
  const status = (options) => createSystemTools({ config: local, auth, ...options }).find((x) => x.name === "computer_status");
  let probes = 0;
  const readDesktop = () => { probes++; return locked(); };
  const reject = { requireReadAuth() { throw new Error("denied"); } };
  await assert.rejects(status({ auth: reject, readDesktop }).handler({}, context), /denied/);
  assert.equal(probes, 0);
  const result = await status({ readDesktop }).handler({}, context);
  assert.deepEqual(result.structuredContent.macDesktop, await locked());
  local.state.platform = "linux";
  assert.equal((await status({ readDesktop }).handler({}, context)).structuredContent.macDesktop, undefined);
  assert.equal(probes, 1);
});

if (process.platform === "darwin" && process.env.LOCALMCP_TEST_LOCKED_MAC === "1") {
  test("live locked Mac rejects desktop reads without returning pixels or UI content", async (t) => {
    const local = await isolatedConfig(t);
    const registry = createToolRegistry({ config: local, auth, audit: { async record() {} }, agentHub: {} });
    const call = (name, args) => registry.callTool({ params: { name, arguments: args } }, { kind: "secret-key" });
    const status = await call("computer_status", {});
    assert.deepEqual(status.structuredContent.macDesktop, await locked());
    for (const args of [{ action: "screenshot" }, { action: "screenshot", app: "WeChat" },
      { action: "ui_tree", app: "WeChat" }, { action: "cursor" }]) {
      const result = await call("computer", args);
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent?.issue, denied.code);
      assert.ok(result.content.every((item) => item.type === "text"));
      t.diagnostic(JSON.stringify({ ...args, issue: result.structuredContent.issue }));
    }
  });
}

test("Mac guard protects CUA aliases and stops computer batches without replaying input", async () => {
  const client = new CuaDriverClient({ readDesktop: locked });
  let starts = 0;
  client.ensureStarted = async () => { starts++; };
  client.request = async () => ({ content: [] });
  const [inspect, act] = createDesktopCuaTools({ config, auth, getClient: () => client });
  await assert.rejects(inspect.handler({ action: "window_state" }, context), denied);
  await assert.rejects(act.handler({ tool: "click", arguments: { x: 1, y: 1 } }, context), denied);
  const computer = createComputerTool({ config, auth, inspect, act, readDesktop: locked });
  await assert.rejects(computer.handler({ action: "cursor" }, context), denied);
  const result = await computer.handler({ steps: [
    { action: "wait", wait_ms: 0 }, { action: "type", text: "sample" }, { action: "wait", wait_ms: 0 },
  ] }, context);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.issue, denied.code);
  assert.equal(result.structuredContent.failed_step, 1);
  assert.equal(result.structuredContent.executed, 1);
  assert.equal(starts, 0);
  await client.callTool("check_permissions");
  assert.equal(starts, 1);
  const failure = await client.callTool("get_window_state").catch(errorResult);
  assert.equal(failure.structuredContent.issue, denied.code);
  assert.match(failure.structuredContent.nextStep, /locally/);
});

test("Mac lock during CUA startup prevents dispatch and lock during inspection discards the result", async () => {
  let state = "unlocked";
  const client = new CuaDriverClient({ readDesktop: async () => ({ state }) });
  let calls = 0;
  client.ensureStarted = async () => { state = "locked"; };
  client.request = async () => { calls++; state = "locked"; return { content: [] }; };
  await assert.rejects(client.callTool("click"), denied);
  assert.equal(calls, 0);
  state = "unlocked";
  client.ensureStarted = async () => {};
  await assert.rejects(client.callTool("get_window_state"), denied);
  assert.equal(calls, 1);
  state = "unlocked";
  await client.callTool("click");
  assert.equal(calls, 2);
});
