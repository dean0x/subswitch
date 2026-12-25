import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { createAgyAcp } from "../../src/agy-acp.js";
import { createAgyConversations, type AgyConversationDeps } from "../../src/agy-conversation.js";
import { AGY_MCP_PATH, createAgyMcp } from "../../src/agy-mcp.js";
import { AgyUsageRecorder } from "../../src/agy-usage.js";
import { ok } from "../../src/result.js";
import { cleanUp } from "../helpers/clean-up.js";

// The shared ACP tests use sample values. These tests hold the values that the agy route supplies.
const bridgeName = "ssabcdefghijklmnop";
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

it("admits only an offered tool while the agy call window is open", async () => {
  let context: Parameters<AgyConversationDeps["start"]>[0] | undefined;
  let finish = (): void => {};
  const admitted = () => ["Read", "Write"].map((tool) => context?.admitPermission(tool, "call"));
  const early: unknown[] = [];
  const manager = createAgyConversations({ maxConversations: 1, maxLiveProcesses: 1, maxActivePrompts: 1, maxHeldCalls: 1,
    conversationIdleMs: 1_000, toolCallWindowMs: 10, startTimeoutMs: 1_000, requestTimeoutMs: 1_000, streamIdleTimeoutMs: 1_000,
    maxPromptBytes: 1_000, maxRunOutputTokens: 100 }, {
    now: () => 0, schedule: () => () => {}, randomToolId: () => "0".repeat(32), report: () => {},
    start: async (started) => {
      context = started;
      early.push(...admitted());
      return ok({ bridgeName, checkControls: async () => ok(undefined), cancel: () => ok(undefined), revoke: () => {}, stop: async () => {},
        prompt: () => new Promise((resolve) => { finish = () => resolve(ok({ stopReason: "end_turn" })); }) });
    },
  });
  const ends: string[] = [];
  const input = { model: "agy:neon", max_tokens: 10, messages: [{ role: "user", content: "hello" }],
    tools: [{ name: "Read", input_schema: { type: "object" } }] };
  const reply = { signal: new AbortController().signal, text: () => {}, tools: () => {},
    end: ({ stopReason }: { stopReason: string }) => { ends.push(stopReason); }, fail: (error: string) => assert.fail(error) };
  const submitted = manager.submit("gemini-4-neon", input, reply);
  assert.ok(submitted.ok);
  await tick();
  assert.deepEqual(early, [false, false]);
  assert.deepEqual(admitted(), [true, false]);
  assert.equal(context?.agentBudget?.(), undefined);
  assert.equal(context?.currentTurn()?.callBudget, undefined);
  context?.onUpdate({ sessionUpdate: "tool_call", toolCallId: "first", name: `mcp_${bridgeName}_Read`, status: "completed" });
  context?.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first reply" } });
  finish();
  await tick();
  assert.deepEqual(ends, ["end_turn"]);
  assert.deepEqual(admitted(), [false, false]);
  const failures: string[] = [];
  const messages = [...input.messages, { role: "assistant", content: "first reply" }, { role: "user", content: "next" }];
  assert.ok(manager.submit("gemini-4-neon", { ...input, messages }, { ...reply, fail: (error) => { failures.push(error); } }).ok);
  await tick();
  context?.onUpdate({ sessionUpdate: "tool_call_update", toolCallId: "first", status: "completed" });
  assert.deepEqual(failures, ["builtin_tool_blocked"]);
  await manager.close();
});

for (const partial of [true, false]) {
  it(`stops agy at the end of stdout only after a partial line: ${partial}`, async (t) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    t.after(() => { stdin.destroy(); stdout.destroy(); });
    const failures: string[] = [];
    let stopped = false;
    createAgyAcp({ stdin, stdout, stderr: new Promise(() => {}), exited: new Promise(() => {}), killGroup: () => { stopped = true; } },
      { bridgeName, onUpdate: () => {}, onFailure: (error) => { failures.push(error); }, onPermissionRejected: () => {} });
    const ended = once(stdout, "end");
    stdout.end(partial ? "{" : "");
    await ended;
    assert.deepEqual(failures, partial ? ["acp_protocol"] : []);
    assert.equal(stopped, partial);
  });
}

it("sends the agy refusal texts and the method error from the bridge", async (t) => {
  const mcp = createAgyMcp();
  const server = http.createServer((req, res) => { void mcp.handle(req, res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { mcp.close(); server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  const { port } = server.address() as AddressInfo;
  const bound = mcp.bind({ port, bridgeName, process: { exited: new Promise(() => {}) }, conversationId: "sample-1",
    maxHeldCalls: 1, holdTimeoutMs: 1_000, currentTurn: () => undefined });
  assert.ok(bound.ok);
  const capability = Object.fromEntries(bound.value.server.headers.map(({ name, value }) => [name, value]));
  const send = (method: string, params: object, headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}${AGY_MCP_PATH}`,
    { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(3_000) });
  const refused = await send("initialize", {}, {});
  assert.equal(refused.status, 404);
  assert.deepEqual(await refused.json(), { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Subswitch refused this agy MCP request." } });
  const initialized = await send("initialize", { protocolVersion: "2025-03-26" }, capability);
  const session = { ...capability, "mcp-session-id": initialized.headers.get("mcp-session-id") ?? "" };
  await initialized.text();
  const call = await send("tools/call", { name: "Read", arguments: {} }, session);
  assert.deepEqual(await call.json(), { jsonrpc: "2.0", id: 1,
    result: { isError: true, content: [{ type: "text", text: "Subswitch refused this agy tool call." }] } });
  const unknown = await send("sample/unknown", {}, session);
  assert.deepEqual(await unknown.json(), { jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } });
});

for (const [label, model, mode, code] of [
  ["drops an oversized record", "m".repeat(1024), 0o700, "agy_usage_recording_dropped"],
  ["finds a public folder", "sample", 0o755, "agy_usage_recording_unavailable"],
] as const) {
  it(`logs the agy event when usage recording ${label}`, async (t) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "subswitch-agy-usage-")));
    cleanUp(t, () => rm(dir, { recursive: true, force: true }));
    await mkdir(join(dir, "agy-usage"), { mode });
    const events: string[] = [];
    const recorder = new AgyUsageRecorder(dir, 1234, { log: (level, event) => events.push(`${level} ${event}`) });
    recorder.record({ model, inputTokens: 1, outputTokens: 1, source: "acp", outcome: "end_turn" });
    await recorder.flush();
    assert.deepEqual(events, [`warn ${code}`]);
  });
}
