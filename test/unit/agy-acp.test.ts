import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import type { AgyProcess } from "../../src/agy-runner.js";
import { ok } from "../../src/result.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";

import { createAgyAcp } from "../../src/agy-acp.js";
const bridge = { type: "http", name: "ssabcdefghijklmnop", url: "http://127.0.0.1:4020/__subswitch/agy/mcp", headers: [] } as const;
const fixture = (t: TestContext, options: {
  errorAt?: string; code?: number; tools?: ReadonlySet<string>; autoPrompt?: boolean; initializeResult?: object;
} = {}) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: Record<string, unknown>[] = [];
  let stopped = false;
  const process: AgyProcess = {
    stdin, stdout, stderr: Promise.resolve(ok(Buffer.alloc(0))), exited: new Promise(() => {}),
    killGroup: () => { stopped = true; },
  };
  t.after(() => { stdin.destroy(); stdout.destroy(); });
  const send = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
  stdin.on("data", (data: Buffer) => {
    const frame: Record<string, unknown> = JSON.parse(data.toString());
    sent.push(frame);
    if (frame.method === undefined || frame.id === undefined) return;
    const reply = frame.method === options.errorAt ? { error: { code: options.code, message: "private peer detail" } } : {
      result: frame.method === "initialize" ? (options.initializeResult ?? { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }) :
        frame.method === "session/new" ? { sessionId: "private-peer-session" } :
        frame.method === "session/prompt" ? { stopReason: "end_turn" } : {},
    };
    if (frame.method !== "session/prompt" || options.autoPrompt) send({ id: frame.id, ...reply });
  });
  const notices: (string | undefined)[] = [];
  const updates: unknown[] = [];
  const acp = createAgyAcp(process, {
    bridgeName: bridge.name, tools: () => options.tools, onUpdate: (update) => updates.push(update),
    onFailure: () => {}, onPermissionRejected: (id) => notices.push(id),
  });
  return { acp, stdout, send, sent, notices, updates, stopped: () => stopped };
};

const open = (acp: NonNullable<Awaited<ReturnType<typeof fixture>>["acp"]>) =>
  acp.open({ cwd: "/fixture", server: bridge, model: "neon", timeoutMs: 1_000 });

it("identifies Subswitch and sends only the closed ACP methods", async (t) => {
  const { acp, send, sent } = fixture(t);
  assert.deepEqual(await open(acp), ok(undefined));
  const turn = acp.prompt([{ type: "text", text: "hello" }], 1_000);
  assert.deepEqual(acp.cancel(), ok(undefined));
  const id = sent.find((frame) => frame.method === "session/prompt")?.id;
  send({ id, result: { stopReason: "cancelled" } });
  assert.deepEqual(await turn, ok({ stopReason: "cancelled" }));
  assert.deepEqual(sent.map(({ method }) => method), ["initialize", "session/new", "session/set_model", "session/prompt", "session/cancel"]);
  assert.deepEqual(sent[0]?.params, { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "Subswitch", version: SUBSWITCH_VERSION } });
  assert.deepEqual(sent[1]?.params, { cwd: "/fixture", mcpServers: [bridge], _meta: { antigravity: { eagerMcpServers: [bridge.name] } } });
});

it("does not serve file, terminal or unknown client methods", async (t) => {
  const { acp, send, sent } = fixture(t);
  assert.deepEqual(await open(acp), ok(undefined));
  for (const [id, method] of ["fs/read_text_file", "terminal/create", "other/call"].entries()) send({ id, method, params: {} });
  assert.deepEqual(sent.filter((frame) => frame.error).map(({ id, error }) => ({ id, error })),
    [0, 1, 2].map((id) => ({ id, error: { code: -32601, message: "Method not found" } })));
});

const options = [
  { kind: "allow_always", optionId: "always" }, { kind: "reject_always", optionId: "also-always" },
  { kind: "allow_once", optionId: "once" }, { kind: "reject_once", optionId: "no" },
];
const permission = (send: (frame: object) => unknown, toolName: string | undefined, choices = options, sessionId = "private-peer-session") =>
  send({ id: "permission", method: "session/request_permission", params: {
    sessionId, options: choices, toolCall: { toolCallId: "peer-call", title: `mcp_${bridge.name}_Read`, rawInput: { toolName } },
  } });

for (const [label, name, tools, sessionId, expected] of [
  ["allows the exact bridge and offered tool", `mcp_${bridge.name}_Read`, new Set(["Read"]), undefined, "once"],
  ["refuses a built-in", "read_file", new Set(["Read"]), undefined, "no"],
  ["refuses a user server with the same tool", "mcp_user_Read", new Set(["Read"]), undefined, "no"],
  ["refuses an empty tool set", `mcp_${bridge.name}_Read`, new Set<string>(), undefined, "no"],
  ["refuses a missing raw tool name", undefined, new Set(["Read"]), undefined, "no"],
  ["refuses a different ACP session", `mcp_${bridge.name}_Read`, new Set(["Read"]), "wrong", "no"],
] as const) {
  it(label, async (t) => {
    const { acp, send, sent, notices } = fixture(t, { tools });
    assert.deepEqual(await open(acp), ok(undefined));
    const turn = acp.prompt([{ type: "text", text: "hello" }], 1_000);
    permission(send, name, options, sessionId);
    send({ id: sent.find((frame) => frame.method === "session/prompt")?.id, result: { stopReason: "end_turn" } });
    assert.ok((await turn).ok);
    assert.deepEqual(sent.find((frame) => frame.id === "permission")?.result,
      { outcome: { outcome: "selected", optionId: expected } });
    assert.deepEqual(notices, expected === "no" ? ["peer-call"] : []);
  });
}

it("refuses an offered tool after the prompt is cancelled", async (t) => {
  const { acp, send, sent, notices } = fixture(t, { tools: new Set(["Read"]) });
  assert.deepEqual(await open(acp), ok(undefined));
  const turn = acp.prompt([], 1_000);
  assert.deepEqual(acp.cancel(), ok(undefined));
  permission(send, `mcp_${bridge.name}_Read`);
  send({ id: sent.find((frame) => frame.method === "session/prompt")?.id, result: { stopReason: "cancelled" } });
  assert.deepEqual(await turn, ok({ stopReason: "cancelled" }));
  assert.deepEqual(sent.find((frame) => frame.id === "permission")?.result,
    { outcome: { outcome: "selected", optionId: "no" } });
  assert.deepEqual(notices, ["peer-call"]);
});

it("cancels and stops when the peer omits reject_once", async (t) => {
  const { acp, send, sent, stopped } = fixture(t);
  assert.deepEqual(await open(acp), ok(undefined));
  const prompt = acp.prompt([], 1_000);
  permission(send, "search_web", options.slice(0, 3));
  assert.deepEqual(sent.find((frame) => frame.id === "permission")?.result, { outcome: { outcome: "cancelled" } });
  assert.deepEqual(await prompt, { ok: false, error: "permission_unanswerable" });
  assert.equal(stopped(), true);
});

for (const method of ["initialize", "session/new", "session/prompt", "session/set_model"]) {
  for (const code of [-32000, -32603]) {
    it(`maps code ${code} from ${method} without peer detail`, async (t) => {
      const { acp, sent } = fixture(t, { errorAt: method, code, autoPrompt: true });
      let result: unknown = await open(acp);
      if (method === "session/prompt") {
        assert.deepEqual(result, ok(undefined));
        result = await acp.prompt([], 1_000);
      }
      assert.deepEqual(result, { ok: false, error: code === -32000 && method !== "session/set_model" ? "agy_not_signed_in" : "agy_error" });
      assert.ok(!sent.some((frame) => frame.method === "authenticate"));
    });
  }
}

for (const [label, frame] of [
  ["bad JSON", "{"],
  ["an unknown reply ID", '{"jsonrpc":"2.0","id":99,"result":{}}'],
  ["an update for another session", '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"other","update":{"sessionUpdate":"plan"}}}'],
  ["an unknown stop reason", (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "other" } })],
] as const) {
  it(`stops the process on ${label}`, async (t) => {
    const { acp, stdout, sent, updates, stopped } = fixture(t);
    assert.deepEqual(await open(acp), ok(undefined));
    const turn = acp.prompt([], 1_000);
    const id = sent.find((request) => request.method === "session/prompt")?.id;
    stdout.write(`${typeof frame === "string" ? frame : frame(id)}\n`);
    assert.deepEqual(await turn, { ok: false, error: "acp_protocol" });
    assert.deepEqual(updates, []);
    assert.equal(stopped(), true);
  });
}

for (const [label, initializeResult] of [
  ["an unsupported protocol version", { protocolVersion: 2, agentCapabilities: { mcpCapabilities: { http: true } } }],
  ["no HTTP MCP support", { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false } } }],
] as const) {
  it(`stops the process at initialize with ${label}`, async (t) => {
    const { acp, sent, stopped } = fixture(t, { initializeResult });
    assert.deepEqual(await open(acp), { ok: false, error: "acp_protocol" });
    assert.equal(stopped(), true);
    assert.deepEqual(sent.map(({ method }) => method), ["initialize"]);
  });
}

for (const excess of ["line", "total"] as const) {
  it(`stops the process on ACP ${excess} overflow`, async (t) => {
    const { acp, stdout, send, stopped } = fixture(t);
    assert.deepEqual(await open(acp), ok(undefined));
    const prompt = acp.prompt([], 5_000);
    if (excess === "line") stdout.write(Buffer.alloc(1024 * 1024 + 1, 0x20));
    else {
      const text = "a".repeat(1024 * 1024 - 256);
      for (let i = 0; i < 65; i++) send({ method: "session/update", params: {
        sessionId: "private-peer-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      } });
    }
    assert.deepEqual(await prompt, { ok: false, error: "acp_protocol" });
    assert.equal(stopped(), true);
  });
}
