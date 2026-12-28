import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { createAcpClient, type AcpClientDeps } from "../../src/acp-client.js";
import { createAcpConversations, type AcpConversationDeps } from "../../src/acp-conversation.js";
import { GROK_ERRORS, type GrokErrorCode } from "../../src/grok-errors.js";
import { createGrokChecks, grokProfile } from "../../src/grok-profile.js";
import type { LogFields, Logger } from "../../src/logger.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
import { allowOnce, fakeClock, rejectOnce, selected } from "../helpers/acp-client.js";

const bridge = "ssabcdefghijklmnop";
const server = { type: "http", name: bridge, url: "http://127.0.0.1:4020/bridge", headers: [] } as const;
const sessionId = "grok-session";
const wanted = "grok-4.7";
const other = "grok-4.6";
const PROVEN = ["run_terminal_command", "read_file", "search_replace", "list_dir", "grep", "todo_write", "send_feedback",
  "exit_plan_mode", "ask_user_question", "Delete", "glob"];

const update = (sessionUpdate: string, fields: object = {}, id = sessionId) =>
  ({ method: "session/update", params: { sessionId: id, update: { sessionUpdate, ...fields } } });
const listOf = (tools: unknown, id = sessionId) =>
  update("available_commands_update", { availableCommands: [], _meta: { tools } }, id);
const logged = () => {
  const rows: { event: string; fields: LogFields | undefined }[] = [];
  const logger: Logger = { log: (_level, event, fields) => { rows.push({ event, fields }); } };
  return { rows, logger };
};

interface Script {
  readonly model?: string;
  readonly current?: string | null;
  readonly listed?: readonly string[];
  readonly modelReply?: object;
  readonly beforeSessionReply?: readonly object[];
  readonly beforeModelReply?: readonly object[];
  /** The method that gets a peer error with this code. */
  readonly refuse?: { readonly method: string; readonly code: number };
}

/** The ACP client of one Grok chat, with a scripted program on the other side. */
const client = (t: TestContext, script: Script = {},
  hooks: Partial<Pick<AcpClientDeps<GrokErrorCode>, "onUpdate" | "onFailure">> = {}) => {
  const stdin = new PassThrough(), stdout = new PassThrough();
  t.after(() => { stdin.destroy(); stdout.destroy(); });
  const sent: ObjectValue[] = [], failures: { error: string; detail: string | undefined }[] = [];
  const { rows, logger } = logged();
  const checks = createGrokChecks(bridge, logger, () => false);
  let stopped = false;
  const send = (...frames: readonly object[]) => stdout.write(frames.map(frame => `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`).join(""));
  stdin.on("data", (line: Buffer) => {
    const frame = object(JSON.parse(line.toString()));
    if (frame === undefined) return;
    sent.push(frame);
    const { id, method } = frame;
    if (script.refuse !== undefined && method === script.refuse.method) {
      send({ id, error: { code: script.refuse.code, message: "Private text of the program." } });
    } else if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    else if (method === "authenticate") send({ id, result: {} });
    else if (method === "session/new") {
      const listed = script.listed ?? [wanted, other, "auto-smart"];
      send(...(script.beforeSessionReply ?? []), { id, result: { sessionId, models: { availableModels: listed.map(modelId => ({ modelId })),
        ...(script.current === null ? {} : { currentModelId: script.current ?? wanted }) } } });
    } else if (method === "session/set_model") send(...(script.beforeModelReply ?? []), { id, result: script.modelReply ?? {} });
  });
  const time = fakeClock();
  const acp = createAcpClient<GrokErrorCode>({ stdin, stdout, stderr: new Promise(() => {}), exited: new Promise(() => {}),
    killGroup: () => { stopped = true; } }, { ...grokProfile.client, ...checks.client }, {
    bridgeName: bridge, clock: time.clock, tools: () => new Set(["Read"]), onUpdate: hooks.onUpdate ?? (() => {}),
    onFailure: (error, detail) => { failures.push({ error, detail }); hooks.onFailure?.(error, detail); }, onPermissionRejected: () => {},
  });
  const open = () => acp.open({ cwd: "/sample", server, model: script.model ?? wanted, timeoutMs: 1_000 });
  const prompt = () => acp.prompt([], 10_000);
  const finish = (result: object = { stopReason: "end_turn" }) =>
    send({ id: sent.findLast(frame => frame.method === "session/prompt")?.id, result });
  const methods = () => sent.flatMap(frame => typeof frame.method === "string" ? [frame.method] : []);
  return { acp, checks, open, prompt, finish, send, sent, methods, failures, rows, stopped: () => stopped };
};

it("sends exactly the cached sign-in with no browser, then opens the session and selects the model", async t => {
  const f = client(t);
  assert.ok((await f.open()).ok);
  assert.deepEqual(f.methods(), ["initialize", "authenticate", "session/new", "session/set_model"]);
  assert.deepEqual(f.sent[1]?.params, { methodId: "cached_token", _meta: { headless: true } });
  assert.deepEqual(f.sent[3]?.params, { sessionId, modelId: wanted });
});

for (const method of ["authenticate", "session/new", "session/set_model"]) {
  it(`gives the sign-in fault for the code of a signed-out program at ${method}, and sends nothing after it`, async t => {
    const f = client(t, { refuse: { method, code: -32_000 } });
    assert.deepEqual(await f.open(), err("grok_not_signed_in"));
    assert.equal(f.methods().at(-1), method);
    assert.equal(f.methods().filter(name => name === "authenticate").length, 1);
    assert.equal(f.stopped(), true);
  });
}

it("gives the sign-in fault for each error of the sign-in request", async t => {
  const f = client(t, { refuse: { method: "authenticate", code: -32_603 } });
  assert.deepEqual(await f.open(), err("grok_not_signed_in"));
  assert.equal(f.methods().at(-1), "authenticate");
});

it("gives the plain program fault for another peer error", async t => {
  const f = client(t, { refuse: { method: "session/new", code: -32_603 } });
  assert.deepEqual(await f.open(), err("grok_error"));
  assert.deepEqual(f.failures, [{ error: "grok_error", detail: undefined }]);
});

it("gives a model fault when the program does not support the model request", async t => {
  const f = client(t, { refuse: { method: "session/set_model", code: -32_601 } });
  assert.deepEqual(await f.open(), err("model_unavailable"));
  assert.deepEqual(f.failures, [{ error: "model_unavailable",
    detail: `Grok did not confirm the model ${wanted} for this chat. Listed models: grok:${other}.` }]);
  assert.equal(f.methods().at(-1), "session/set_model");
  assert.equal(f.stopped(), true);
});

it("serves the current model when nothing else names the model", async t => {
  const f = client(t);
  assert.ok((await f.open()).ok);
  assert.equal(f.acp.resolvedModel(), wanted);
  assert.deepEqual(f.rows, [{ event: "grok_model_confirmed", fields: { model: wanted } }]);
});

const unconfirmed: readonly (readonly [string, Script])[] = [
  ["the reply names no model and an update before it names another model", { model: other,
    beforeModelReply: [update("config_option_update", { currentModelId: wanted })] }],
  ["the reply names another model", { modelReply: { models: { currentModelId: other } } }],
  ["the reply reports an error instead of a model name", { model: other, modelReply: { _meta: { model: { Err: other } } } }],
  ["the error names the current model", { modelReply: { _meta: { model: { Err: wanted } } } }],
  ["the reply names the requested model but reports an error in its metadata", {
    model: other, modelReply: { currentModelId: other, _meta: { model: { Err: null } } },
  }],
  ["the reply reports both success and error in the same result", {
    model: other, modelReply: { _meta: { model: { Ok: other, Err: "Not available" } } },
  }],
  ["the reply gives the model in an unknown form", {
    model: other, modelReply: { _meta: { model: { Ok: { modelId: other } } } },
  }],
  ["the reply names another model in its metadata", { modelReply: { _meta: { model: { Ok: other } } } }],
  ["the reply names the model in its models but names another in its metadata", {
    modelReply: { models: { currentModelId: wanted }, _meta: { model: other } },
  }],
  ["the reply names the model in its metadata but names another at the top", {
    modelReply: { currentModelId: other, _meta: { model: wanted } },
  }],
  ["the reply names the model in its models but names another at the top", {
    modelReply: { currentModelId: other, models: { currentModelId: wanted } },
  }],
  ["an update before the reply names another model", { beforeModelReply: [update("config_option_update", { currentModelId: other })] }],
];
for (const [label, script] of unconfirmed) {
  it(`sends no prompt when ${label}, and names the listed Grok models`, async t => {
    const f = client(t, script);
    assert.deepEqual(await f.open(), err("model_unavailable"));
    const model = script.model ?? wanted;
    assert.deepEqual(f.failures, [{ error: "model_unavailable",
      detail: `Grok did not confirm the model ${model} for this chat. Listed models: grok:${model === wanted ? other : wanted}.` }]);
    assert.equal(f.methods().includes("session/prompt"), false);
    assert.equal(f.stopped(), true);
  });
}

const confirmed: readonly (readonly [string, Script])[] = [
  ["the reply names it in the models", { model: other, modelReply: { models: { currentModelId: other } } }],
  ["the list is empty and the reply names it", { model: other, listed: [], modelReply: { currentModelId: other } }],
  ["the reply names it at the top", { model: other, modelReply: { currentModelId: other } }],
  ["the reply names it as text in its metadata", { model: other, modelReply: { _meta: { model: other } } }],
  ["the reply names it in a success result in its metadata", { model: other, modelReply: { _meta: { model: { Ok: other } } } }],
  ["an update before the reply names it", { model: other,
    beforeModelReply: [update("config_option_update", { currentModelId: other })] }],
];
for (const [label, script] of confirmed) {
  it(`serves a model that is not the current one when ${label}`, async t => {
    const f = client(t, script);
    assert.ok((await f.open()).ok);
    assert.equal(f.acp.resolvedModel(), other);
    assert.deepEqual(f.rows, [{ event: "grok_model_confirmed", fields: { model: other } }]);
  });
}

const accepted: readonly (readonly [string, Script])[] = [
  ["the model is not the current one", { model: other }],
  ["the reply has empty metadata", { model: other, modelReply: { _meta: {} } }],
  ["the reply reports a success with no name in its metadata", { model: other, modelReply: { _meta: { model: { Ok: null } } } }],
  ["the session names no current model", { current: null }],
  ["the current model is a different one", { current: "auto-smart" }],
  ["an update before the session reply names a different model", { model: other,
    beforeSessionReply: [update("config_option_update", { currentModelId: wanted })] }],
  ["only a second session names a different model", { model: other,
    beforeModelReply: [update("config_option_update", { currentModelId: wanted }, "second")] }],
  ["only a second session names the model", { model: other,
    beforeModelReply: [update("config_option_update", { currentModelId: other }, "second")] }],
];
for (const [label, script] of accepted) {
  it(`serves a listed model after a success reply with no name when ${label}, and does not call it named`, async t => {
    const f = client(t, script);
    assert.ok((await f.open()).ok);
    assert.deepEqual(f.rows, [{ event: "grok_model_accepted", fields: { model: script.model ?? wanted } }]);
    assert.equal(f.acp.resolvedModel(), undefined);
  });
}

for (const [label, script] of [
  ["the list is empty", { model: other, listed: [] }],
  ["the list has only a name in a wrong form", { model: other, listed: ["not a name"] }],
  ["the list is empty and only a second session names the model", { model: other, listed: [],
    beforeModelReply: [update("config_option_update", { currentModelId: other }, "second")] }],
] as const) {
  it(`refuses a success reply with no name when ${label}`, async t => {
    const f = client(t, script);
    assert.deepEqual(await f.open(), err("model_unavailable"));
    assert.deepEqual(f.failures, [{ error: "model_unavailable", detail: `Grok did not confirm the model ${other} for this chat.` }]);
    assert.deepEqual(f.rows, []);
    assert.equal(f.stopped(), true);
  });
}

it("serves the current model when the reply gives the model in an unknown form", async t => {
  const f = client(t, { modelReply: { _meta: { model: { Ok: { modelId: other } } } } });
  assert.ok((await f.open()).ok);
  assert.equal(f.acp.resolvedModel(), wanted);
});

for (const [proof, model, another] of [["named", wanted, other], ["accepted with no name", other, wanted]] as const) {
  it(`ends a running chat when a later update names another model than the one that was ${proof}`, async t => {
    const f = client(t, { model });
    assert.ok((await f.open()).ok);
    const turn = f.prompt();
    f.send(update("config_option_update", { currentModelId: another }));
    f.finish();
    assert.deepEqual(await turn, err("model_unavailable"));
    assert.equal(f.stopped(), true);
  });
}

const badLists: readonly (readonly [string, unknown])[] = [
  ["an unknown own name", [...PROVEN, "new_tool"]],
  ["the web search tool", [...PROVEN, "web_search"]],
  ["the web fetch tool", [...PROVEN, "web_fetch"]],
  ["a tool of another server", [...PROVEN, "ssqrstuvwxyzabcdef__Read"]],
  ["no name", []],
  ["a name that is no text", [...PROVEN, 7]],
  ["no list in the place of the list", "read_file"],
];

it("ignores a tool list before the session reply and accepts the next list of that session", async t => {
  const f = client(t, { beforeSessionReply: [listOf(PROVEN)] });
  assert.ok((await f.open()).ok);
  assert.equal(f.checks.admitPrompt(), false);
  f.send(listOf(PROVEN));
  assert.equal(f.checks.admitPrompt(), true);
});

it("admits no prompt before a tool list arrives", async t => {
  const f = client(t);
  assert.ok((await f.open()).ok);
  f.send(update("available_commands_update", { availableCommands: [] }));
  assert.equal(f.checks.admitPrompt(), false);
});

for (const [label, tools] of badLists) {
  it(`only stores a list with ${label} before the first prompt, and admits no prompt`, async t => {
    const f = client(t);
    assert.ok((await f.open()).ok);
    f.send(listOf(tools));
    assert.equal(f.checks.admitPrompt(), false);
    assert.equal(f.stopped(), false);
  });
}

it("admits the prompt for the last list that passes", async t => {
  const f = client(t);
  assert.ok((await f.open()).ok);
  f.send(listOf([...PROVEN, "new_tool"]));
  f.send(listOf([...PROVEN, "search_tool", "use_tool", `${bridge}__Read`, `mcp__${bridge}__Read`]));
  assert.equal(f.checks.admitPrompt(), true);
});

it("admits no prompt when the last list before it does not pass", async t => {
  const f = client(t);
  assert.ok((await f.open()).ok);
  f.send(listOf(PROVEN));
  f.send(listOf([...PROVEN, "new_tool"]));
  assert.equal(f.checks.admitPrompt(), false);
});

it("does not count the list of a second session", async t => {
  const f = client(t);
  assert.ok((await f.open()).ok);
  f.send(listOf(PROVEN, "second"));
  assert.equal(f.checks.admitPrompt(), false);
});

for (const [label, tools] of badLists) {
  it(`ends a running chat for a later list with ${label}`, async t => {
    const f = client(t);
    assert.ok((await f.open()).ok);
    f.send(listOf(PROVEN));
    assert.equal(f.checks.admitPrompt(), true);
    const turn = f.prompt();
    f.send(listOf(tools));
    f.finish();
    assert.deepEqual(await turn, err("tool_list_changed"));
    assert.equal(f.stopped(), true);
  });
}

for (const method of ["fs/read_text_file", "fs/write_text_file", "terminal/create"]) {
  it(`stops the chat on the request ${method} of the program`, async t => {
    const f = client(t);
    assert.ok((await f.open()).ok);
    const turn = f.prompt();
    f.send({ id: "own", method, params: { sessionId } });
    f.finish();
    assert.deepEqual(await turn, err("builtin_tool_blocked"));
    assert.equal(f.stopped(), true);
  });
}

for (const title of ["use_tool", "read_file"]) {
  it(`checks a permission request titled ${title} against the earlier call`, async t => {
    const f = client(t);
    assert.ok((await f.open()).ok);
    const turn = f.prompt();
    f.send(update("tool_call", { toolCallId: "a", title: "use_tool", rawInput: ours, ...stamped("use_tool") }),
      { method: "session/request_permission", id: "permit", params: { sessionId, options: [allowOnce, rejectOnce],
        toolCall: { toolCallId: "a", title } } });
    f.finish();
    assert.ok((await turn).ok);
    assert.deepEqual(f.sent.find(frame => frame.id === "permit")?.result, selected(title === "use_tool" ? "yes" : "no"));
  });
}

it("ends the chat for a tool report that only an own channel of the program shows", async t => {
  const f = client(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send({ method: "_x.ai/session/update", params: { sessionId,
    update: { sessionUpdate: "tool_call", toolCallId: "hosted", title: "x_search", status: "completed" } } });
  f.finish();
  assert.deepEqual(await turn, err("builtin_tool_blocked"));
});

it("records the usage of the prompt reply and logs a model that differs", async t => {
  const f = client(t);
  assert.ok((await f.open()).ok);
  const usage = { inputTokens: 30, outputTokens: 4, modelCalls: 2, modelUsage: { [wanted]: {}, "grok-private": {} } };
  const turn = f.prompt();
  f.finish({ stopReason: "end_turn", _meta: { usage } });
  assert.deepEqual(await turn, ok({ stopReason: "end_turn", usage }));
  assert.deepEqual(f.rows.at(-1), { event: "grok_model_differs", fields: { model: wanted } });
});

it("logs no difference for the selected model", async t => {
  const f = client(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.finish({ stopReason: "end_turn", _meta: { usage: { inputTokens: 1, outputTokens: 1, modelUsage: { [wanted]: {} } } } });
  assert.ok((await turn).ok);
  assert.deepEqual(f.rows.map(row => row.event), ["grok_model_confirmed"]);
});

const tracked: readonly (readonly [string, readonly object[], boolean])[] = [
  ["an own call with no end", [update("tool_call", { toolCallId: "a", title: "run_terminal_command", rawInput: {} })], false],
  ["an own call in progress", [update("tool_call", { toolCallId: "a", title: "read_file" }),
    update("tool_call_update", { toolCallId: "a", status: "in_progress" })], false],
  ["a call with no name and no end", [update("tool_call_update", { toolCallId: "a" })], false],
  ["an own call that failed", [update("tool_call", { toolCallId: "a", title: "read_file" }),
    update("tool_call_update", { toolCallId: "a", status: "failed" })], true],
  ["an own call in a state with an unknown name", [update("tool_call", { toolCallId: "a", title: "read_file" }),
    update("tool_call_update", { toolCallId: "a", status: "paused" })], false],
  ["a client call with no end", [update("tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { tool_name: `${bridge}__Read`, tool_input: {} } })], true],
  ["a call that gets our input later", [update("tool_call", { toolCallId: "a", title: "use_tool" }),
    update("tool_call_update", { toolCallId: "a", rawInput: { tool_name: `${bridge}__Read`, tool_input: {} } })], true],
  ["a lookup with no end", [update("tool_call", { toolCallId: "a", title: "search_tool", rawInput: { query: "x" } })], true],
  ["an own call that turns into a client call", [update("tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { tool_name: "other__Read", tool_input: {} } }),
    update("tool_call_update", { toolCallId: "a", rawInput: { tool_name: `${bridge}__Read`, tool_input: {} } })], false],
  ["a client call with a completion that names nothing", [update("tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { tool_name: `${bridge}__Read`, tool_input: {} } }), update("tool_call_update", { toolCallId: "a", status: "completed" })], true],
  ["a lookup with a completion that names nothing", [update("tool_call", { toolCallId: "a", title: "search_tool", rawInput: { query: "x" } }),
    update("tool_call_update", { toolCallId: "a", status: "completed" })], true],
  ["a client call that a later report names as an own tool", [update("tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { tool_name: `${bridge}__Read`, tool_input: {} } }),
    update("tool_call_update", { toolCallId: "a", status: "completed", _meta: { "x.ai/tool": { name: "run_terminal_command" } } })], false],
  ["a client call that gets the title of an own tool", [update("tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { tool_name: `${bridge}__Read`, tool_input: {} } }),
    update("tool_call_update", { toolCallId: "a", title: "read_file", status: "completed" })], false],
  ["a client call that a later report gives a file for its input", [update("tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { tool_name: `${bridge}__Read`, tool_input: {} } }),
    update("tool_call_update", { toolCallId: "a", rawInput: { tool_name: `${bridge}__Read`, tool_input_file: "/a" } })], false],
];
for (const [label, frames, clean] of tracked) {
  it(`${clean ? "passes" : "refuses"} the end of a prompt with ${label}`, async t => {
    const f = client(t);
    assert.ok((await f.open()).ok);
    f.send(listOf(PROVEN));
    const turn = f.prompt();
    for (const frame of frames) f.send(frame);
    f.finish();
    assert.ok((await turn).ok);
    assert.equal(f.checks.endPrompt(), clean);
    assert.equal(f.checks.endPrompt(), true, "The next prompt starts with no call");
  });
}

const ownPrompt = () => {
  const { rows, logger } = logged();
  let refusals = 0;
  const checks = createGrokChecks(bridge, logger, () => {
    if (refusals === 0) return false;
    refusals--;
    return true;
  });
  const report = (fields: ObjectValue, toolCallId = "a") => checks.client.checkSession("update", {
    sessionUpdate: "tool_call_update", toolCallId, ...fields,
  }, wanted);
  return { rows, report, end: checks.endPrompt, refuse: () => { refusals++; } };
};

for (const evidence of [{ status: "in_progress" }, { content: ["output"] }, { rawOutput: { text: "output" } }]) {
  it(`refuses an unmatched failure after ${Object.keys(evidence)[0]}`, () => {
    const f = ownPrompt();
    f.report({ title: "read_file", ...evidence });
    f.report({ status: "failed" });
    assert.equal(f.end(), false);
  });
}

for (const empty of [[], {}, "", null]) {
  it(`logs one unmatched failure after empty output ${JSON.stringify(empty)}`, () => {
    const f = ownPrompt();
    f.report({ title: "PRIVATE-NAME", content: empty, rawOutput: empty });
    f.report({ status: "failed", rawOutput: "PRIVATE-OUTPUT" });
    f.report({ status: "failed" });
    assert.equal(f.end(), true);
    assert.deepEqual(f.rows, [{ event: "grok_own_call_unmatched", fields: undefined }]);
  });
}

it("matches a refused own call even if it reported that it was in progress", () => {
  const f = ownPrompt();
  f.report({ title: "read_file", status: "in_progress" });
  f.refuse();
  f.report({ status: "failed" });
  assert.equal(f.end(), true);
  assert.deepEqual(f.rows, []);
});

it("uses a refusal for an immediate failure and does not use it again", () => {
  const f = ownPrompt();
  f.refuse();
  f.report({ title: "read_file", status: "failed" });
  assert.deepEqual(f.rows, []);
  f.report({ title: "read_file", status: "in_progress" }, "b");
  f.report({ status: "failed" }, "b");
  assert.equal(f.end(), false);
});

it("does not use a later refusal for an earlier failure", () => {
  const f = ownPrompt();
  f.report({ title: "read_file", status: "failed" });
  f.report({ title: "read_file", status: "in_progress" }, "b");
  f.refuse();
  f.report({ status: "failed" }, "b");
  assert.equal(f.end(), true);
  assert.deepEqual(f.rows, [{ event: "grok_own_call_unmatched", fields: undefined }]);
});

it("does not spend an own call's refusal on a failed lookup or bridge report", () => {
  const f = ownPrompt();
  f.refuse();
  f.report({ title: "search_tool", status: "failed" }, "lookup");
  f.report({ title: "use_tool", rawInput: ours, status: "failed" }, "bridge");
  f.report({ title: "read_file", status: "in_progress" });
  f.report({ status: "failed" });
  assert.equal(f.end(), true);
  assert.deepEqual(f.rows, []);
});

const limits = { maxHeldCalls: 4, maxConversations: 4, maxLiveProcesses: 4, maxActivePrompts: 4, conversationIdleMs: 60_000,
  toolCallWindowMs: 10, startTimeoutMs: 1_000, requestTimeoutMs: 3_000, streamIdleTimeoutMs: 2_500, maxPromptBytes: 64 * 1024,
  maxRunOutputTokens: 100 };
type Context = Parameters<AcpConversationDeps<GrokErrorCode>["start"]>[0];

it("starts a chat with a different model at once after the program refuses one model", async t => {
  const { clock } = fakeClock();
  const conversations = createAcpConversations<GrokErrorCode>(limits, {
    now: clock.now, schedule: (ms, run) => clock.schedule(run, ms),
    start: async ({ model, onFailure, onUpdate }) => {
      const f = client(t, model === other ? { model, refuse: { method: "session/set_model", code: -32_602 } } : { model },
        { onFailure, onUpdate });
      const opened = await f.open();
      if (!opened.ok) return opened;
      return ok({ bridgeName: bridge, checkControls: async () => ok(undefined), cancel: f.acp.cancel,
        revoke: () => {}, stop: async () => {}, prompt: () => {
          const done = f.prompt();
          f.send(update("agent_message_chunk", { content: { type: "text", text: "hello" } }));
          f.finish();
          return done;
        } });
    },
    report: () => {},
  }, grokProfile.conversation);
  t.after(() => conversations.close());
  const send = (model: string) => new Promise<string>(resolve => {
    const placed = conversations.submit(model, { model, messages: [{ role: "user", content: "hello" }], max_tokens: 100 }, {
      signal: new AbortController().signal, text: () => {}, tools: () => resolve("tools"),
      end: ({ stopReason }) => resolve(stopReason), fail: error => resolve(error),
    });
    if (!placed.ok) resolve(placed.error);
  });
  assert.deepEqual([await send(other), await send(wanted)], ["model_unavailable", "end_turn"]);
});

/** One chat of the shared engine with the Grok policy, at its first prompt. */
const chat = async (t: TestContext) => {
  let context: Context | undefined;
  let answer: (stopReason: "end_turn" | "cancelled" | "refusal") => void = () => {};
  let prompted: (text: string) => void = () => {};
  const first = new Promise<string>(resolve => { prompted = resolve; });
  const conversations = createAcpConversations<GrokErrorCode>(limits, {
    start: async started => {
      context = started;
      return ok({ bridgeName: bridge, checkControls: async () => ok(undefined), cancel: () => ok(undefined),
        revoke: () => {}, stop: async () => {},
        prompt: text => new Promise(resolve => { answer = stopReason => resolve(ok({ stopReason })); prompted(text); }) });
    },
    report: () => {},
  }, grokProfile.conversation);
  t.after(() => conversations.close());
  const text: string[] = [], failed: string[] = [], ended: string[] = [];
  let settle: () => void = () => {};
  const done = new Promise<void>(resolve => { settle = resolve; });
  assert.deepEqual(conversations.submit(wanted, { model: wanted, messages: [{ role: "user", content: "hello" }], max_tokens: 100,
    tools: ["Read", "Bash"].map(name => ({ name, input_schema: { type: "object" } })) }, {
    signal: new AbortController().signal, text: delta => { text.push(delta); }, tools: () => settle(),
    end: ({ stopReason }) => { ended.push(stopReason); settle(); }, fail: error => { failed.push(error); settle(); },
  }), ok(undefined));
  const prompt = await first;
  const report = (sessionUpdate: string, fields: object) => context?.onUpdate({ sessionUpdate, ...fields });
  return { prompt, report, text, failed, ended, say: (value: string) => report("agent_message_chunk", { content: { type: "text", text: value } }),
    end: async (stopReason: Parameters<typeof answer>[0] = "end_turn") => { answer(stopReason); await done; } };
};

it("names the exact call form and the offered tools before the first prompt", async t => {
  const f = await chat(t);
  assert.ok(f.prompt.startsWith("Tools of this session:\n"));
  assert.ok(f.prompt.includes(`\n${bridge}__Read\n${bridge}__Bash\n`));
  assert.ok(f.prompt.includes(`use_tool`) && f.prompt.includes(`tool_name "${bridge}__Read"`) && f.prompt.includes("tool_input"));
});

const ours = { tool_name: `${bridge}__Read`, tool_input: { path: "a" } };
const stamped = (name: string) => ({ _meta: { "x.ai/tool": { name } } });
const goesOn: readonly (readonly [string, readonly (readonly [string, object])[]])[] = [
  ["a refused own tool", [["tool_call", { toolCallId: "a", title: "run_terminal_command", rawInput: { command: "true" } }],
    ["tool_call_update", { toolCallId: "a", status: "failed" }]]],
  ["a failed call with no name", [["tool_call_update", { toolCallId: "a", status: "failed" }]]],
  ["a client call in the sparse form", [["tool_call", { toolCallId: "a", title: "use_tool", rawInput: ours }],
    ["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a client call with the name of Claude Code", [["tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { ...ours, tool_name: `mcp__${bridge}__Read` } }], ["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a client call with a title that changes", [["tool_call", { toolCallId: "a", title: "A first title", rawInput: ours, ...stamped("use_tool") }],
    ["tool_call_update", { toolCallId: "a", title: "A later title", status: "completed" }]]],
  ["a call of a tool that was not offered, which the bridge declines", [["tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { tool_name: `${bridge}__Write`, tool_input: {} } }], ["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a lookup that completed", [["tool_call", { toolCallId: "a", title: "search_tool", rawInput: { query: "read" } }],
    ["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a lookup that failed", [["tool_call", { toolCallId: "a", title: "search_tool", rawInput: {} }],
    ["tool_call_update", { toolCallId: "a", status: "failed" }]]],
];
for (const [label, reports] of goesOn) {
  it(`goes on after ${label}`, async t => {
    const f = await chat(t);
    for (const [kind, fields] of reports) f.report(kind, fields);
    f.say("done");
    await f.end();
    assert.deepEqual([f.failed, f.ended, f.text.join("")], [[], ["end_turn"], "done"]);
  });
}

const ran: readonly (readonly [string, readonly (readonly [string, object])[]])[] = [
  ["an own tool that completed", [["tool_call", { toolCallId: "a", title: "read_file", rawInput: { path: "a" } }],
    ["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a completed report with no name", [["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a call with no name that completes after it failed", [["tool_call_update", { toolCallId: "a", status: "failed" }],
    ["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a completed call of another server", [["tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { tool_name: "ssqrstuvwxyzabcdef__Read", tool_input: {} } }], ["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a completed call that reads its input from a file", [["tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { ...ours, file: "/a" } }], ["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a completed call that reads the tool input from a file", [["tool_call", { toolCallId: "a", title: "use_tool",
    rawInput: { tool_name: ours.tool_name, tool_input_file: "/a" } }], ["tool_call_update", { toolCallId: "a", status: "completed" }]]],
  ["a client call that a later report names as an own tool", [["tool_call", { toolCallId: "a", title: "use_tool", rawInput: ours, ...stamped("use_tool") }],
    ["tool_call_update", { toolCallId: "a", status: "completed", ...stamped("run_terminal_command") }]]],
];
for (const [label, reports] of ran) {
  it(`ends the chat for ${label}`, async t => {
    const f = await chat(t);
    for (const [kind, fields] of reports) f.report(kind, fields);
    f.say("done");
    await f.end();
    assert.deepEqual([f.failed, f.ended], [["builtin_tool_blocked"], []]);
  });
}

const endings: readonly (readonly ["end_turn" | "cancelled" | "refusal", string])[] = [
  ["cancelled", "prompt_blocked"], ["end_turn", "empty_reply"], ["refusal", "refusal"],
];
for (const [stopReason, error] of endings) {
  it(`gives ${error} for a prompt that ends as ${stopReason} with no text and no call`, async t => {
    const f = await chat(t);
    await f.end(stopReason);
    assert.deepEqual([f.failed, f.ended], [[error], []]);
    assert.ok(Object.hasOwn(GROK_ERRORS, error));
  });
}

it("sets a two-minute wait limit and a fixed event for a yielded Grok chat", () => {
  const { conversation, events } = grokProfile;
  assert.equal(conversation.yieldHeldAfterMs, 120_000);
  assert.equal(events.heldYield, "grok_held_yield");
});

it("keeps no start fault that only one request or one start would hit", () => {
  const { keepStartFault } = grokProfile.conversation;
  for (const error of ["program_changed", "model_unavailable", "prompt_too_large", "relay_shutting_down", "guard_timeout"] as const) {
    assert.equal(keepStartFault(error), false, error);
  }
  for (const error of ["grok_not_signed_in", "guard_failed", "version_unsupported", "start_failed"] as const) {
    assert.equal(keepStartFault(error), true, error);
  }
});
