import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { agyModelUnavailable, type AgyErrorCode } from "../../src/agy-errors.js";
import type { AgyProcess } from "../../src/agy-runner.js";
import { ok } from "../../src/result.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";

import { createAgyAcp, type AgyAcpFact } from "../../src/agy-acp.js";
const SESSION = "private-peer-session";
const update = (sessionUpdate: string, fields: object = {}, sessionId = SESSION) =>
  ({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const bridge = { type: "http", name: "ssabcdefghijklmnop", url: "http://127.0.0.1:4020/__subswitch/agy/mcp", headers: [] } as const;
const fixture = (t: TestContext, options: {
  errorAt?: string; code?: number; tools?: ReadonlySet<string>; autoPrompt?: boolean; initializeResult?: object;
  models?: unknown;
  /** Frames that share one write with the reply to this method. */
  around?: { readonly method: string; readonly before?: readonly object[]; readonly after?: readonly object[] };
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
  const wire = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
  const send = (frame: object) => stdout.write(wire(frame));
  stdin.on("data", (data: Buffer) => {
    const frame: Record<string, unknown> = JSON.parse(data.toString());
    sent.push(frame);
    if (frame.method === undefined || frame.id === undefined) return;
    const reply = frame.method === options.errorAt ? { error: { code: options.code, message: "private peer detail" } } : {
      result: frame.method === "initialize" ? (options.initializeResult ?? { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }) :
        frame.method === "session/new" ? { sessionId: SESSION, ...(options.models === undefined ? {} : { models: options.models }) } :
        frame.method === "session/prompt" ? { stopReason: "end_turn" } : {},
    };
    const around = options.around?.method === frame.method ? options.around : undefined;
    const frames = [...around?.before ?? [], { id: frame.id, ...reply }, ...around?.after ?? []];
    if (frame.method !== "session/prompt" || options.autoPrompt) stdout.write(frames.map(wire).join(""));
  });
  const notices: (string | undefined)[] = [];
  const updates: unknown[] = [];
  const failures: { readonly error: AgyErrorCode; readonly detail: string | undefined }[] = [];
  const facts: AgyAcpFact[] = [];
  const acp = createAgyAcp(process, {
    bridgeName: bridge.name, tools: () => options.tools, onUpdate: (update) => updates.push(update),
    onFailure: (error, detail) => failures.push({ error, detail }), onPermissionRejected: (id) => notices.push(id),
    onFact: (fact) => facts.push(fact),
  });
  return { acp, stdout, send, sent, notices, updates, failures, facts, stopped: () => stopped };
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
const permission = (send: (frame: object) => unknown, toolName: string | undefined, choices = options, sessionId = SESSION) =>
  send({ id: "permission", method: "session/request_permission", params: {
    sessionId, options: choices, toolCall: { toolCallId: "peer-call", name: toolName, title: `Run mcp_${bridge.name}_Read`, status: "pending", kind: "other",
      rawInput: { toolName: `mcp_${bridge.name}_Read`, toolSummary: "Read" } },
  } });

for (const [label, change, expected] of [
  ["allows the wrapper form of an offered tool", {}, "once"],
  ["refuses the wrapper form of a different server", { ServerName: "sszzzzzzzzzzzzzzzz" }, "no"],
  ["refuses the wrapper form of a tool that is not offered", { ToolName: "Write" }, "no"],
  ["refuses the wrapper form with an extra field", { CommandLine: "true" }, "no"],
] as const) it(label, async (t) => {
  const { acp, send, sent, notices } = fixture(t, { tools: new Set(["Read"]) });
  assert.deepEqual(await open(acp), ok(undefined));
  const turn = acp.prompt([{ type: "text", text: "hello" }], 1_000);
  const args = { ServerName: bridge.name, ToolName: "Read", Arguments: {}, ...change };
  send({ id: "permission", method: "session/request_permission", params: { sessionId: SESSION, options,
    toolCall: { toolCallId: "peer-call", name: "call_mcp_tool", status: "pending", args, rawInput: args } } });
  send({ id: sent.find((frame) => frame.method === "session/prompt")?.id, result: { stopReason: "end_turn" } });
  assert.ok((await turn).ok);
  assert.deepEqual(sent.find((frame) => frame.id === "permission")?.result, { outcome: { outcome: "selected", optionId: expected } });
  assert.deepEqual(notices, expected === "no" ? ["peer-call"] : []);
});

for (const [label, name, tools, sessionId, expected] of [
  ["allows the exact bridge and offered tool", `mcp_${bridge.name}_Read`, new Set(["Read"]), undefined, "once"],
  ["refuses a built-in", "read_file", new Set(["Read"]), undefined, "no"],
  ["refuses a user server with the same tool", "mcp_user_Read", new Set(["Read"]), undefined, "no"],
  ["refuses an empty tool set", `mcp_${bridge.name}_Read`, new Set<string>(), undefined, "no"],
  ["refuses a missing tool name", undefined, new Set(["Read"]), undefined, "no"],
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

const QUIET_UPDATES = ["available_commands_update", "current_mode_update", "config_option_update", "session_info_update", "usage_update"];
const ACTIVE_UPDATES = [["tool_call", "builtin_tool_blocked"], ["tool_call_update", "builtin_tool_blocked"],
  ["agent_message_chunk", "acp_protocol"], ["agent_thought_chunk", "acp_protocol"], ["user_message_chunk", "acp_protocol"],
  ["plan", "acp_protocol"], ["unknown_update", "acp_protocol"]] as const;

// agy 1.6.2 sent available_commands_update between the session/set_model request and its reply (live check round 1, 2026-12-22).
for (const method of ["session/new", "session/set_model"]) {
  for (const place of ["before", "after"] as const) {
    it(`accepts quiet updates in one read ${place} the ${method} reply`, async (t) => {
      const { acp, stopped, updates, failures } = fixture(t, { autoPrompt: true,
        around: { method, [place]: QUIET_UPDATES.map((kind) => update(kind, { private: "peer content" })) } });
      assert.deepEqual(await open(acp), ok(undefined));
      assert.ok((await acp.prompt([], 1_000)).ok);
      assert.deepEqual([stopped(), updates, failures], [false, [], []]);
    });
    for (const [kind, error] of ACTIVE_UPDATES) {
      it(`stops agy on ${kind} ${place} the ${method} reply`, async (t) => {
        const { acp, stopped, failures } = fixture(t, { around: { method, [place]: [update(kind)] } });
        await open(acp);
        assert.deepEqual(await acp.prompt([], 1_000), { ok: false, error });
        assert.deepEqual([stopped(), failures.map((row) => row.error)], [true, [error]]);
      });
    }
    it(`stops agy on an update of a different session ${place} the ${method} reply`, async (t) => {
      const { acp, stopped } = fixture(t, { around: { method, [place]: [update("available_commands_update", {}, "other")] } });
      await open(acp);
      assert.deepEqual(await acp.prompt([], 1_000), { ok: false, error: "acp_protocol" });
      assert.equal(stopped(), true);
    });
  }
}

it("stops agy on a quiet update before session/new", async (t) => {
  const { acp, stopped } = fixture(t, { around: { method: "initialize", before: [update("available_commands_update")] } });
  assert.deepEqual(await open(acp), { ok: false, error: "acp_protocol" });
  assert.equal(stopped(), true);
});

const modelsReply = (...ids: readonly unknown[]) => ({ currentModelId: ids[0], availableModels: ids.map((modelId) => ({ modelId, name: "private label" })) });
const openModel = (acp: Parameters<typeof open>[0], model: string) => acp.open({ cwd: "/fixture", server: bridge, model, timeoutMs: 1_000 });

it("does not send session/set_model for a model that agy does not list, and names the family", async (t) => {
  const { acp, sent, stopped, failures, facts } = fixture(t, {
    models: modelsReply("gemini-helium-high", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "PRIVATE LABEL \n") });
  assert.deepEqual(await openModel(acp, "gemini-4-hydrogen-high"), { ok: false, error: "model_unavailable" });
  assert.deepEqual(sent.map(({ method }) => method), ["initialize", "session/new"]);
  assert.equal(stopped(), true);
  assert.deepEqual(failures, [{ error: "model_unavailable", detail: "agy did not accept the model gemini-4-hydrogen-high for this account. "
    + "Models of this family that agy lists: gemini-4-hydrogen-low, gemini-4-hydrogen-medium. Run `agy models` for the full list." }]);
  assert.deepEqual(facts, [{ kind: "step", step: "initialize" }, { kind: "step", step: "session/new" },
    { kind: "models", listed: ["gemini-helium-high", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium"] }]);
});

it("says when agy lists no model of the family", async (t) => {
  const { acp, failures } = fixture(t, { models: modelsReply("gemini-helium-high", "gemini-4-hydrogen-high") });
  assert.deepEqual(await openModel(acp, "gemini-4-neon-high"), { ok: false, error: "model_unavailable" });
  assert.match(failures[0]?.detail ?? "", /agy listed no model of this family\./);
});

it("does not deny a model that agy lists but refuses", () => {
  const detail = agyModelUnavailable("gemini-4-hydrogen-high", ["gemini-4-hydrogen-high"]);
  assert.match(detail, /did not accept the model gemini-4-hydrogen-high .*agy lists: gemini-4-hydrogen-high\./);
});

for (const models of [undefined, modelsReply(), modelsReply(1, "bad name"), modelsReply("gemini-4-neon-high")]) {
  it(`lets agy decide on the model when the list is ${JSON.stringify(models)}`, async (t) => {
    const { acp, sent } = fixture(t, { models });
    assert.deepEqual(await openModel(acp, "gemini-4-neon-high"), ok(undefined));
    assert.deepEqual(sent.find(({ method }) => method === "session/set_model")?.params, { sessionId: SESSION, modelId: "gemini-4-neon-high" });
  });
}

it("names the model when agy itself refuses it", async (t) => {
  const { acp, failures } = fixture(t, { errorAt: "session/set_model", code: -32602 });
  assert.deepEqual(await openModel(acp, "gemini-4-neon-high"), { ok: false, error: "model_unavailable" });
  assert.match(failures[0]?.detail ?? "", /gemini-4-neon-high/);
  assert.doesNotMatch(failures[0]?.detail ?? "", /private peer detail/);
});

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
    if (excess === "line") stdout.write(Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
    else {
      const text = "a".repeat(1024 * 1024 - 256);
      for (let i = 0; i < 65; i++) send({ method: "session/update", params: {
        sessionId: SESSION, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      } });
    }
    assert.deepEqual(await prompt, { ok: false, error: "acp_protocol" });
    assert.equal(stopped(), true);
  });
}
