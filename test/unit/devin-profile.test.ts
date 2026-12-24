import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { hostFs, loopback } from "../../e2e/gates/devin-live-check.js";
import { createAcpBridge } from "../../src/acp-bridge.js";
import { createAcpClient } from "../../src/acp-client.js";
import { createAcpConversations, type AcpConversationDeps } from "../../src/acp-conversation.js";
import { DEVIN_ERRORS } from "../../src/devin-errors.js";
import { devinProfile, type DevinProfileError } from "../../src/devin-profile.js";
import { createDevinRunner } from "../../src/devin-runner.js";
import { object, type ObjectValue } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
import forms from "../fixtures/devin-client-forms.json" with { type: "json" };
import { allowOnce, fakeClock, rejectOnce, selected } from "../helpers/acp-client.js";
import { devinFakeCall, devinFakeMode, devinFakeModel, devinFakeOrders, playDevinFakeOrder, prepareDevinFake } from "../helpers/devin-fake-acp.js";

const bridgeName = "ssabcdefghijklmnop";
const server = { type: "http", name: bridgeName, url: "http://127.0.0.1:4020/bridge",
  headers: [{ name: "x-subswitch-capability", value: "fixture-capability" }] } as const;
const tool = devinFakeCall(bridgeName);
const model = "swe-2";
const modelOption = devinFakeModel("swe-2-flash-medium");
const configOptions = [devinFakeMode("accept-edits"), modelOption];
const modes = { currentModeId: "accept-edits" };
const created = { sessionId: "fake-session", configOptions, modes };
const quiet = ["available_commands_update", "session_info_update", "usage_update"];
const update = (sessionUpdate: string, data: object = {}) => ({ method: "session/update", params: {
  sessionId: created.sessionId, update: { sessionUpdate, ...data } } });

type Script = { session?: object; pre?: readonly object[]; post?: readonly object[]; hang?: string };
const wire = (t: TestContext, script: Script = {}, context?: Parameters<AcpConversationDeps<DevinProfileError>["start"]>[0]) => {
  const stdin = new PassThrough(), stdout = new PassThrough();
  t.after(() => { stdin.destroy(); stdout.destroy(); });
  const sent: ObjectValue[] = [], failures: { error: string; detail: string | undefined }[] = [];
  let stops = 0;
  const encode = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
  const send = (...frames: readonly object[]) => stdout.write(frames.map(encode).join(""));
  const lastId = (method: string) => sent.findLast(frame => frame.method === method)?.id;
  stdin.on("data", (line: Buffer) => {
    const frame = object(JSON.parse(line.toString()));
    if (frame === undefined) return;
    sent.push(frame);
    const { id, method } = frame;
    if (method === undefined || method === script.hang) return;
    if (method === "initialize") send({ id, result: { protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true } } } });
    else if (method === "session/new") send(...(script.pre ?? []), { id, result: script.session ?? created }, ...(script.post ?? []));
  });
  const time = fakeClock();
  const client = createAcpClient<DevinProfileError>({ stdin, stdout, stderr: new Promise(() => {}), exited: new Promise(() => {}),
    killGroup: () => { stops++; } }, devinProfile.client, { bridgeName, clock: time.clock, tools: () => new Set(["Read"]),
    ...(context === undefined ? {} : { admitPermission: context.admitPermission }),
    onUpdate: frame => context?.onUpdate(frame),
    onFailure: (error, detail) => { failures.push({ error, detail }); context?.onFailure(error, detail); },
    onPermissionRejected: (id, reason) => context?.onPermissionRejected(id, reason),
  });
  return { sent, failures, client, send, time, stops: () => stops,
    open: (wanted = model, timeoutMs = 1_000) => client.open({ cwd: "/sample", model: wanted, server, timeoutMs }),
    prompt: (text: string) => client.prompt([{ type: "text", text }], 10_000),
    finish: (stopReason = "end_turn") => send({ id: lastId("session/prompt"), result: { stopReason } }),
    permission: (call: object, options: readonly object[] = [allowOnce, rejectOnce]) => send({ method: "session/request_permission",
      id: "permission", params: { sessionId: created.sessionId, toolCall: call, options } }),
    answer: () => sent.findLast(({ id }) => id === "permission")?.result,
  };
};

for (const [label, wanted, session, error] of [
  ["an exact model", "swe-2-flash-medium", created, undefined],
  ["consecutive parts with mixed separators", "2_flash.medium", created, undefined],
  ["a different family", "opus", created, "model_unavailable"],
  ["nonconsecutive parts", "swe-flash", created, "model_unavailable"],
  ["a partial part", "swe-20", created, "model_unavailable"],
  ["no model option", model, { ...created, configOptions: [] }, "acp_protocol"],
  ["signed out with no models", model, { ...created, configOptions: [devinFakeModel("", [])] }, "devin_not_signed_in"],
  ["an empty model with offers", model, { ...created, configOptions: [devinFakeModel("")] }, "acp_protocol"],
  ["a different mode", model, { ...created, modes: { currentModeId: "ask" } }, "controls_unavailable"],
  ["no mode", model, { ...created, modes: {} }, "controls_unavailable"],
  ["no mode option", model, { ...created, configOptions: [modelOption] }, undefined],
  ["a different mode option", model, { ...created, configOptions: [devinFakeMode("bypass"), modelOption] }, "controls_unavailable"],
  ["a mode option with no value", model, { ...created, configOptions: [modelOption, devinFakeMode(undefined)] }, "controls_unavailable"],
  ["a second mode option", model, { ...created, configOptions: [...configOptions, devinFakeMode("ask")] }, "controls_unavailable"],
] as const) {
  it(`TP-145: checks ${label} before a prompt`, async t => {
    const f = wire(t, { session });
    assert.deepEqual(await f.open(wanted), error === undefined ? ok(undefined) : err(error));
    if (error !== undefined) {
      assert.deepEqual(await f.prompt("no prompt"), err(error));
      assert.equal(f.stops(), 1);
      assert.equal(f.sent.some(frame => frame.method === "session/prompt"), false);
    }
    if (error === "model_unavailable") {
      assert.equal(DEVIN_ERRORS[error].status, 409);
      assert.equal(f.failures[0]?.detail, `Devin did not list ${wanted}. Listed models: swe-2-flash-medium, swe-1-6-slow.`
        + " The `subswitch models` command does not show account offers.");
    }
  });
}

it("TP-135: uses the reply, not the earlier updates, and accepts later valid data", async t => {
  const notices = [update("config_option_update", { configOptions }), update("current_mode_update", modes), ...quiet.map(kind => update(kind))];
  const f = wire(t, { pre: [...notices, update("current_mode_update"), update("config_option_update")], post: notices });
  assert.ok((await f.open()).ok);
  const prompt = f.prompt("only stdin");
  f.finish();
  assert.ok((await prompt).ok);
  f.send(...notices);
  assert.equal(f.stops(), 0);
});

for (const [notice, error] of [
  [update("current_mode_update", { currentModeId: "ask" }), "controls_unavailable"],
  [update("current_mode_update"), "controls_unavailable"],
  [update("config_option_update", { configOptions: [devinFakeMode("bypass"), modelOption] }), "controls_unavailable"],
  [update("config_option_update", { configOptions: [devinFakeModel("swe-1-6-slow")] }), "model_unavailable"],
  [update("config_option_update", { configOptions: [] }), "acp_protocol"],
] as const) {
  it(`stops on ${error} in ${notice.params.update.sessionUpdate} after the reply`, async t => {
    const f = wire(t);
    assert.ok((await f.open()).ok);
    const prompt = f.prompt("sample");
    f.send(notice);
    assert.deepEqual(await prompt, err(error));
    assert.equal(f.stops(), 1);
  });
}

it("TP-25, 26, 29, 44: sends only the approved requests and keeps the prompt on stdin", async t => {
  const f = wire(t);
  assert.ok((await f.open()).ok);
  const prompt = f.prompt("prompt text");
  assert.ok(f.client.cancel().ok);
  f.finish("cancelled");
  assert.ok((await prompt).ok);
  assert.deepEqual(f.sent.map(frame => frame.method), ["initialize", "session/new", "session/prompt", "session/cancel"]);
  assert.deepEqual(object(f.sent[0]?.params)?.clientCapabilities, {});
  assert.deepEqual(f.sent[1]?.params, { cwd: "/sample", mcpServers: [server] });
  assert.deepEqual(object(f.sent[2]?.params)?.prompt, [{ type: "text", text: "prompt text" }]);
});

for (const method of ["fs/read_text_file", "fs/write_text_file", "terminal/create", "session/unknown", "elicitation/create"]) {
  it(`TP-27, 28: refuses ${method}`, async t => {
    const f = wire(t);
    assert.ok((await f.open()).ok);
    const running = f.prompt("sample");
    f.send({ id: "method", method });
    const answer = f.sent.find(frame => frame.id === "method");
    if (method === "elicitation/create") {
      assert.deepEqual(answer?.result, { action: "decline" });
      f.finish();
      assert.ok((await running).ok);
    } else {
      assert.equal(object(answer?.error)?.code, -32601);
      assert.deepEqual(await running, err("acp_protocol"));
      assert.equal(f.stops(), 1);
    }
  });
}

const request = { model: "devin:swe-2", max_tokens: 10, messages: [{ role: "user", content: "Hello" }],
  tools: [{ name: "Read", input_schema: { type: "object" } }] };
const limits = { maxConversations: 4, maxLiveProcesses: 4, maxActivePrompts: 4, maxHeldCalls: 4,
  conversationIdleMs: 10_000, toolCallWindowMs: 5, startTimeoutMs: 1_000, requestTimeoutMs: 1_000, streamIdleTimeoutMs: 1_000,
  maxPromptBytes: 20_000, maxRunOutputTokens: 100 };
const manager = (t: TestContext, script: Script = {}) => {
  const started: ReturnType<typeof wire>[] = [];
  const contexts: Parameters<AcpConversationDeps<DevinProfileError>["start"]>[0][] = [];
  const failures: string[] = [], ends: string[] = [], prompts: string[] = [], uses: { id: string; name: string }[][] = [];
  let stopped = 0, window: (() => void) | undefined;
  const reportWaits = new Set<() => void>();
  const c = createAcpConversations(limits, {
    schedule: (ms, call) => {
      if (ms === limits.toolCallWindowMs) window = call;
      if (ms === 2_000) reportWaits.add(call);
      return () => { if (window === call) window = undefined; reportWaits.delete(call); };
    }, report: () => {},
    start: async context => {
      contexts.push(context);
      const f = wire(t, script, context);
      started.push(f);
      assert.ok((await f.open(context.model)).ok);
      return ok({ bridgeName, checkControls: async () => ok(undefined), cancel: f.client.cancel,
        revoke: () => {}, stop: async () => { stopped++; },
        prompt: text => { prompts.push(text); return f.prompt(text); } });
    },
  }, devinProfile.conversation);
  t.after(c.close);
  const submit = (body: unknown = request) => c.submit(model, body, { signal: new AbortController().signal,
    text: () => {}, tools: calls => { uses.push([...calls]); }, end: result => { ends.push(result.stopReason); },
    fail: error => { failures.push(error); } });
  return { submit, contexts, failures, ends, prompts, uses, stopped: () => stopped, closeWindow: () => window?.(),
    expireReports: () => { for (const call of [...reportWaits]) call(); },
    client: () => { const f = started.at(-1); assert.ok(f); return f; }, close: c.close };
};
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const report = (fields: object = tool) => update("tool_call", fields);

const directCall = { toolCallId: "call", _meta: { "cognition.ai/inferenceToolName": `mcp__${bridgeName}__Read` },
  rawInput: { server_name: "argument", path: "secret-value" } };
for (const [order, unnamed, form, call] of devinFakeOrders.flatMap(order => [["wrapped", tool], ["direct", directCall]].flatMap(([form, call]) =>
  [[order, false, form, call], [order, true, form, call]] as [typeof order, boolean, string, typeof tool][]))) {
  const admitted = !unnamed || order.indexOf("U") < order.indexOf("P");
  it(`TP-94: ${admitted ? "admits" : "refuses"} the ${unnamed ? "ID-only" : "named"} ${form} call in order ${order}`, async t => {
    const f = manager(t);
    assert.ok(f.submit().ok);
    await tick();
    const client = f.client();
    const context = f.contexts[0];
    assert.ok(context);
    let answers = 0;
    playDevinFakeOrder(order, { sessionId: created.sessionId, toolCall: call, options: [allowOnce, rejectOnce],
      permissionCall: unnamed ? { toolCallId: call.toolCallId } : call,
      send: client.send, httpCall: () => {
        if (f.stopped() !== 0) return;
        assert.ok(context.currentTurn()?.hold({ name: "Read", input: {}, session: {}, requestId: 1,
          isOpen: () => answers === 0, answer: () => { answers++; return true; } }).ok);
      } });
    if (!admitted) {
      assert.deepEqual(client.answer(), selected("no"));
      assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
      assert.equal(f.stopped(), 1);
      assert.equal(f.uses.length, 0);
      assert.equal(answers, 0);
      return;
    }
    f.closeWindow();
    await tick();
    assert.deepEqual(client.answer(), selected("yes"));
    assert.equal(f.uses.length, 1);
    const use = f.uses[0]?.[0];
    assert.equal(use?.name, "Read");
    assert.match(use.id, /^toolu_devin_[a-f0-9]{32}$/);
    assert.ok(f.submit({ ...request, messages: [...request.messages, { role: "assistant", content: [use] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "done" }] }] }).ok);
    await tick();
    assert.equal(answers, 1);
    client.finish();
    await tick();
    assert.deepEqual(f.ends, ["end_turn"]);
  });
}

const holdRead = (f: ReturnType<typeof manager>, session: object, requestId: number) => {
  let open = true;
  assert.ok(f.contexts[0]?.currentTurn()?.hold({ name: "Read", input: {}, session, requestId,
    isOpen: () => open, answer: () => { open = false; return true; } }).ok);
  return () => open;
};

it("admits an HTTP-first call of the same name in the next tool round", async t => {
  const f = manager(t);
  assert.ok(f.submit().ok);
  await tick();
  const client = f.client();
  const session = {};
  client.permission(tool);
  assert.deepEqual(client.answer(), selected("yes"));
  const firstOpen = holdRead(f, session, 1);
  f.closeWindow();
  await tick();
  const use = f.uses[0]?.[0];
  assert.ok(use);
  assert.ok(f.submit({ ...request, messages: [...request.messages, { role: "assistant", content: [use] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, content: "done" }] }] }).ok);
  await tick();
  assert.equal(firstOpen(), false);
  holdRead(f, session, 2);
  f.closeWindow();
  await tick();
  client.permission({ ...tool, toolCallId: "next-round" });
  assert.deepEqual(client.answer(), selected("yes"));
  assert.equal(f.contexts[0]?.admitPermission("Read", "call"), false);
});

for (const permissionFirst of [false, true]) {
  it(`gives each same-name held call one permission (permission first: ${permissionFirst})`, async t => {
    const f = manager(t);
    assert.ok(f.submit().ok);
    await tick();
    const client = f.client();
    const session = {};
    const permit = (id: string) => client.permission({ ...tool, toolCallId: id });
    if (permissionFirst) { permit("one"); assert.deepEqual(client.answer(), selected("yes")); }
    holdRead(f, session, 1);
    holdRead(f, session, 2);
    f.closeWindow();
    await tick();
    assert.equal(f.uses[0]?.length, 2);
    if (!permissionFirst) { permit("one"); assert.deepEqual(client.answer(), selected("yes")); }
    assert.equal(f.contexts[0]?.admitPermission("Read", "one"), false);
    assert.equal(f.contexts[0]?.admitPermission("Write", "wrong"), false);
    permit("two");
    assert.deepEqual(client.answer(), selected("yes"));
    assert.equal(f.contexts[0]?.admitPermission("Read", "three"), "late_tool_call");
    permit("three");
    assert.deepEqual(client.answer(), selected("no"));
    await tick();
    assert.equal(f.stopped(), 1);
  });
}

const opened = async (t: TestContext) => {
  const f = manager(t);
  assert.ok(f.submit().ok);
  await tick();
  return { f, client: f.client(), next: () => f.submit({ ...request, messages: [...request.messages,
    { role: "assistant", content: "Reply" }, { role: "user", content: "Next" }] }) };
};

/** A conversation that waits for its next prompt, after one reported call. */
const answered = async (t: TestContext, call: object = tool) => {
  const { f, client, next } = await opened(t);
  client.send(report(call), update("agent_message_chunk", { content: { type: "text", text: "Reply" } }));
  client.finish();
  await tick();
  assert.deepEqual([f.ends, f.stopped()], [["end_turn"], 0]);
  return { f, client, next };
};

it("TP-138: keeps the known call ID across prompt boundaries", async t => {
  const f = manager(t);
  assert.ok(f.submit().ok);
  await tick();
  const client = f.client();
  const chunk = update("agent_message_chunk", { content: { type: "text", text: "Reply" } });
  const late = update("tool_call_update", { toolCallId: "call", status: "failed" });
  client.send(report(), chunk);
  client.finish();
  await tick();
  client.send(late);
  assert.ok(f.submit({ ...request, messages: [...request.messages, { role: "assistant", content: "Reply" },
    { role: "user", content: "Next" }] }).ok);
  await tick();
  client.send(late, chunk);
  client.finish();
  await tick();
  assert.equal(f.contexts.length, 1);
  assert.deepEqual(f.ends, ["end_turn", "end_turn"]);
  assert.deepEqual(f.failures, []);
  client.send(update("tool_call_update", { ...tool, rawInput: {}, status: "failed" }));
  assert.equal(client.stops(), 0);
  await tick();
  assert.equal(f.stopped(), 1);
});

for (const scenario of ["reconnect", "prompt_connect"]) {
  it(`TP-176: uses one simulated MCP session with ${scenario}`, async t => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "devin-profile-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const fake = await prepareDevinFake(root, scenario);
    await mkdir(join(root, "devin"), { mode: 0o700 });
    await writeFile(join(root, "devin/config.json"), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: ":" }] }] },
    }), { mode: 0o600 });
    const env = { PATH: fake.path, TMPDIR: root };
    const launches: (readonly string[])[] = [];
    const children = new Map<number, ReturnType<typeof fake.spawn>>();
    const runner = createDevinRunner(join(fake.path, "devin"), { home: root, env, fs: hostFs(root, env),
      spawn: (path, args, options) => {
        launches.push(args);
        const child = fake.spawn(path, args, options);
        if (child.pid !== undefined) children.set(child.pid, child);
        return child;
      }, signalGroup: (pid, signal) => {
        const child = children.get(pid);
        return child !== undefined && child.exitCode === null && child.signalCode === null && child.kill(signal);
      } });
    const folders = { cwd: root, home: root, configHome: root, sessions: root };
    const started = await runner.start({ kind: "acp", modelId: model, folders, versionFolders: folders });
    assert.ok(started.ok, JSON.stringify(started));
    const child = started.value;
    t.after(async () => { child.killGroup(); await child.exited; });
    const bridge = createAcpBridge({ path: "/bridge", capabilityHeader: "x-subswitch-capability",
      requestRefused: "Request refused", callRefused: "Call refused", methodNotFound: "Method not found" });
    const statuses: number[] = [];
    const http = await loopback();
    t.after(async () => { bridge.close(); await http.close(); });
    http.use((req, res) => {
      res.once("finish", () => { statuses.push(res.statusCode); });
      void bridge.handle(req, res).catch(() => res.destroy());
    });
    const bound = bridge.bind({ port: http.port, bridgeName, conversationId: "devin-1", process: child,
      maxTurnCalls: 256, maxHeldCalls: 1, holdTimeoutMs: 1_000, currentTurn: () => undefined });
    assert.ok(bound.ok);
    const text: unknown[] = [];
    const client = createAcpClient<DevinProfileError | "start_failed" | "acp_protocol" | "process_exited">(child, devinProfile.client, {
      bridgeName, tools: () => undefined, onFailure: () => {}, onPermissionRejected: () => {},
      onUpdate: update => { if (update.sessionUpdate === "agent_message_chunk") text.push(update.content); },
    });
    assert.ok((await client.open({ cwd: root, server: bound.value.server, model, timeoutMs: 2_000 })).ok);
    if (scenario === "prompt_connect") assert.deepEqual(statuses, []);
    assert.ok((await client.prompt([{ type: "text", text: "Prompt on stdin" }], 2_000)).ok);
    assert.deepEqual(launches, [["--version"], ["--config", join(root, "devin/config.json"), "--sandbox",
      "acp", "--process-model", "in-process", "--model", model]]);
    assert.deepEqual(statuses, scenario === "reconnect" ? [400, 200, 202, 404, 200] : [400, 200, 202]);
    assert.deepEqual(text, [{ type: "text", text: "Sample reply" }]);
  });
}

it("pins the limits, prefixes, and reply policy of the Devin route", () => {
  const { conversation: p, client } = devinProfile;
  assert.equal(client.maxTurnBytes, 256 * 1024 * 1024);
  assert.equal(client.transportEnd, "process_exited");
  assert.equal(p.freeCalls.max, 1_024);
  assert.deepEqual([p.maxTurnCalls, p.finishedCalls, p.usageScope, p.reuseAfterCancel, p.repeat, p.restartKeepsLimits],
    [256, "conversation", "record_only", false, "any", true]);
  assert.deepEqual([p.conversationIdPrefix, devinProfile.messageIdPrefix, devinProfile.usageStem], ["devin-", "msg_devin_", "devin-usage"]);
  assert.deepEqual([p.keepStartFault("model_unavailable"), p.keepStartFault("relay_shutting_down"), p.keepStartFault("acp_protocol")],
    [false, false, true]);
  assert.equal(p.finalStatus({ status: "failed" }, 0, 1), false);
  assert.deepEqual(p.classifyEnd({ stopReason: "end_turn" }, { textBytes: 0, calls: 0 }), err("empty_reply"));
  assert.deepEqual(p.classifyEnd({ stopReason: "refusal" }, { textBytes: 1, calls: 0 }), err("refusal"));
});

const listCall = (name: string, rawInput: object) => ({
  toolCallId: "list", rawInput, _meta: { "cognition.ai/inferenceToolName": name },
});

for (const [name, input] of [["mcp_list_tools", { server_name: bridgeName }], ["mcp_list_servers", {}]] as const) {
  it(`TP-8: keeps ${name} out of the tool window`, async t => {
    const f = manager(t);
    assert.ok(f.submit().ok);
    await tick();
    const client = f.client(), list = listCall(name, input);
    client.send(report(list), update("tool_call_update", { ...list, status: "in_progress" }),
      update("tool_call_update", { ...list, status: "completed" }), report());
    assert.deepEqual(f.failures, []);
    holdRead(f, {}, 1);
    f.closeWindow();
    await tick();
    assert.deepEqual(f.uses.map(uses => uses.map(use => use.name)), [["Read"]]);
    client.permission({ ...tool, toolCallId: "list" });
    assert.deepEqual(client.answer(), selected("no"));
    assert.equal(f.stopped(), 1);
  });
}

for (const [name, rawInput] of [
  ["mcp_list_tools", { server_name: "ssbcdefghijklmnop" }],
  ["mcp_list_tools", { server_name: bridgeName, server: bridgeName }],
  ["mcp_list_servers", { server_name: bridgeName }],
] as const) {
  it(`TP-8: stops on ${name} with input ${JSON.stringify(rawInput)}`, async t => {
    const f = manager(t);
    assert.ok(f.submit().ok);
    await tick();
    f.client().send(report(listCall(name, rawInput)));
    assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
    assert.deepEqual(f.uses, []);
    assert.equal(f.stopped(), 1);
  });
}

for (const bad of [
  { toolCallId: "call", name: "Read" }, devinFakeCall("ssbcdefghijklmnop"),
  { ...tool, rawInput: { server_name: bridgeName, tool_name: "bad name" } },
  { ...tool, _meta: { "cognition.ai/inferenceToolName": "mcp_list_tools" } },
  { ...tool, _meta: undefined },
  listCall("mcp_list_servers", { extra: true }),
  { ...listCall("mcp_list_servers", {}), name: "mcp_list_tools" },
]) {
  it(`TP-8, 9: refuses ${JSON.stringify(bad)} as a report or permission`, async t => {
    for (const permission of [true, false]) {
      const f = manager(t);
      assert.ok(f.submit().ok);
      await tick();
      const client = f.client();
      if (permission) {
        client.permission(bad, [allowOnce, { kind: "reject_always", optionId: "always" }, rejectOnce]);
        assert.deepEqual(client.answer(), selected("no"));
      } else client.send(report(bad));
      assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
      await f.close();
      assert.deepEqual(f.uses, []);
    }
  });
}

it("refuses a permission request for a server list with empty input", async t => {
  const f = manager(t);
  assert.ok(f.submit().ok);
  await tick();
  const client = f.client();
  client.permission(listCall("mcp_list_servers", {}));
  assert.deepEqual([client.answer(), f.failures, f.uses], [selected("no"), ["builtin_tool_blocked"], []]);
});

const nameKey = "cognition.ai/inferenceToolName";
const named = (name: string, fields: object = {}) => ({ toolCallId: "call", _meta: { [nameKey]: name }, ...fields });
const otherServer = "ssbcdefghijklmnop";

// The order of the reports in live run 2.
const directName = `mcp__${bridgeName}__Read`;
for (const [name, accepted] of [["Read", false], ["shell_command", false], [directName, true]] as const) it(`accepts the full list call, then ${accepted ? "accepts" : "stops on"} a call named ${name}`, async t => {
  const f = manager(t);
  assert.ok(f.submit().ok);
  await tick();
  const client = f.client(), list = { toolCallId: "list", _meta: { [nameKey]: "mcp_list_tools" } };
  client.send(report({ ...list, rawInput: { server_name: bridgeName } }), ...["in_progress", "in_progress", "completed"].map(status =>
    update("tool_call_update", { ...list, status })));
  await tick();
  assert.deepEqual([f.failures, f.stopped()], [[], 0]);
  client.send(report(named(name, { rawInput: {} })));
  assert.deepEqual([f.failures, f.uses, f.stopped()], accepted ? [[], [], 0] : [["builtin_tool_blocked"], [], 1]);
  if (!accepted) return;
  client.permission({ toolCallId: "call" });
  assert.deepEqual(client.answer(), selected("yes"));
  holdRead(f, {}, 1);
  f.closeWindow();
  await tick();
  assert.deepEqual(f.uses.map(uses => uses.map(use => use.name)), [["Read"]]);
});

for (const [label, name] of [
  ["another bridge", `mcp__${otherServer}__Read`], ["a longer bridge name", `mcp__${bridgeName}x__Read`],
  ["a tool that is not offered", `mcp__${bridgeName}__Write`], ["a tool in other letters", `mcp__${bridgeName}__read`],
  ["a bridge in other letters", `mcp__${bridgeName.toUpperCase()}__Read`], ["a prefix in other letters", `MCP__${bridgeName}__Read`],
  ["one more part", `${directName}__extra`], ["one more part before the tool", `mcp__${bridgeName}__other__Read`],
  ["an empty tool", `mcp__${bridgeName}__`], ["no tool part", `mcp__${bridgeName}`], ["one more underscore", `mcp__${bridgeName}___Read`],
  ["a space before the name", ` ${directName}`], ["a space after the name", `${directName} `], ["a line end after the name", `${directName}\n`],
  ["a list tool behind our bridge", `mcp__${bridgeName}__mcp_list_tools`], ["a built-in tool behind our bridge", `mcp__${bridgeName}__exec`],
  ["a built-in name", "exec"], ["only the tool name", "Read"], ["only the bridge and the tool", `${bridgeName}__Read`],
] as const) {
  for (const permission of [false, true]) {
    it(`stops on a direct ${permission ? "permission" : "report"} with ${label}`, async t => {
      const { f, client } = await opened(t);
      const call = named(name, { rawInput: {} });
      if (permission) {
        client.permission(call);
        assert.deepEqual(client.answer(), selected("no"));
      } else client.send(report(call));
      assert.deepEqual([f.failures, f.uses, f.stopped()], [["builtin_tool_blocked"], [], 1]);
    });
  }
}

it("accepts the direct name of an offered tool whose own name has more parts", async t => {
  const f = manager(t), offered = "mcp__files__open";
  assert.ok(f.submit({ ...request, tools: [{ name: offered, input_schema: { type: "object" } }] }).ok);
  await tick();
  f.client().permission(named(`mcp__${bridgeName}__${offered}`, { rawInput: {} }));
  assert.deepEqual(f.client().answer(), selected("yes"));
  assert.deepEqual(f.failures, []);
});

for (const [label, later, stops] of [
  ["only the name", named(directName), false], ["other arguments", { toolCallId: "call", rawInput: { path: "other" } }, false],
  ["null parts", { toolCallId: "call", name: null, _meta: null, rawInput: null }, false],
  ["the wrapped form", tool, true], ["another tool", named(`mcp__${bridgeName}__Write`), true],
  ["another bridge", named(`mcp__${otherServer}__Read`), true], ["a built-in name", named("exec"), true],
  ["a built-in name in the name field", { toolCallId: "call", name: "exec" }, true],
  ["an input that is not an object", { toolCallId: "call", rawInput: "text" }, true],
] as const) {
  for (const finished of [false, true]) {
    it(`${stops ? "stops on" : "accepts"} an update of ${finished ? "a finished" : "an open"} direct call with ${label}`, async t => {
      const { f, client, next } = finished ? await answered(t, directCall) : await opened(t);
      if (finished) { assert.ok(next().ok); await tick(); } else client.send(report(directCall));
      client.send(update("tool_call_update", { ...later, status: "in_progress" }));
      assert.deepEqual([f.failures, f.stopped()], stops ? [["builtin_tool_blocked"], 1] : [[], 0]);
    });
  }
}

it("gives the client no direct call before its input arrives", async t => {
  const { f, client } = await opened(t);
  client.send(report(named(directName)));
  holdRead(f, {}, 1);
  f.closeWindow();
  await tick();
  assert.deepEqual([f.uses, f.failures], [[], []]);
  client.send(update("tool_call_update", { toolCallId: "call", rawInput: {} }));
  f.closeWindow();
  await tick();
  assert.deepEqual(f.uses.map(uses => uses.map(use => use.name)), [["Read"]]);
});

for (const [label, later] of [["a built-in name", named("exec", { rawInput: {} })], ["no input in 2 seconds", undefined]] as const) {
  it(`stops a direct call that waits for its input on ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send(report(named(directName)));
    if (later === undefined) f.expireReports(); else client.send(update("tool_call_update", later));
    assert.deepEqual([f.failures, f.uses, f.stopped()], [["builtin_tool_blocked"], [], 1]);
  });
}

it("counts direct and wrapped calls against the same limit", async t => {
  const { f, client } = await opened(t);
  for (let i = 0; i < 256; i++) client.send(report({ ...(i % 2 === 0 ? directCall : tool), toolCallId: `call-${i}` }));
  assert.deepEqual(f.failures, []);
  client.send(report({ ...directCall, toolCallId: "last" }));
  assert.deepEqual([f.failures, f.stopped()], [["too_many_tool_calls"], 1]);
});

it("reads no tool from a direct name with an empty tool", () => {
  assert.equal(devinProfile.client.bridgeTool(named(`mcp__${bridgeName}__`, { rawInput: {} }), bridgeName), undefined);
});

it("keeps no argument of a direct call", () => {
  const kept = devinProfile.client.partialCalls.merge(directCall, undefined, bridgeName);
  assert.deepEqual(kept, { _meta: directCall._meta, rawInput: {} });
});
const acceptedCalls = [
  ["mcp_call_tool", { server_name: bridgeName, tool_name: "Read" }, { server_name: bridgeName, tool_name: "Write" }],
  ["mcp_list_tools", { server_name: bridgeName }, { server_name: bridgeName, extra: true }],
  ["mcp_list_servers", {}, { extra: true }],
] as const;

for (const [name, rawInput, differentInput] of acceptedCalls) {
  const other = name === "mcp_list_tools" ? "mcp_call_tool" : "mcp_list_tools";
  for (const [label, later, stops] of [
    ["only the name", named(name), false],
    ["the name and a null input", named(name, { rawInput: null }), false],
    ["the same input and no name", { toolCallId: "call", rawInput }, false],
    ["null parts", { toolCallId: "call", name: null, _meta: null, rawInput: null }, false],
    ["the name in the name field", { toolCallId: "call", name }, false],
    ["the full form", named(name, { rawInput }), false],
    ["a different input", { toolCallId: "call", rawInput: differentInput }, true],
    ["the name and a different input", named(name, { rawInput: differentInput }), true],
    ["another server", { toolCallId: "call", rawInput: { ...rawInput, server_name: otherServer } }, true],
    ["an input that is not an object", { toolCallId: "call", rawInput: "text" }, true],
    ["another accepted name", named(other), true],
    ["a built-in name", named("exec"), true],
    ["a built-in name in the name field", { toolCallId: "call", name: "exec" }, true],
  ] as const) {
    for (const finished of [false, true]) {
      it(`${stops ? "stops on" : "accepts"} an update of ${finished ? "a finished" : "an open"} ${name} call with ${label}`, async t => {
        const { f, client, next } = finished ? await answered(t, named(name, { rawInput })) : await opened(t);
        if (finished) { assert.ok(next().ok); await tick(); } else client.send(report(named(name, { rawInput })));
        client.send(update("tool_call_update", { ...later, status: "in_progress" }));
        assert.deepEqual(f.failures, stops ? ["builtin_tool_blocked"] : []);
        assert.equal(f.stopped(), stops ? 1 : 0);
        // An accepted update does not replace the accepted parts.
        if (!stops) client.send(update("tool_call_update", named(name, { status: "completed" })), update("tool_call_update", named(other)));
        assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
        assert.deepEqual(f.uses, []);
      });
    }
  }
}

it("accepts a tool list request with no server name", async t => {
  const { f, client } = await opened(t);
  client.send(report(listCall("mcp_list_tools", {})), update("tool_call_update", listCall("mcp_list_tools", { server_name: bridgeName })));
  assert.deepEqual(f.failures, []);
  client.send(update("tool_call_update", listCall("mcp_list_tools", { server_name: otherServer })));
  assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
});

for (const absent of [{}, { rawInput: null }]) for (const [label, later, stops] of [
  ["an empty input", { rawInput: {} }, false],
  ["an input with a field", { rawInput: { server_name: bridgeName } }, true],
  ["a started status and no input", { status: "in_progress" }, true],
  ["no input in 2 seconds", undefined, true],
] as const) {
  it(`${stops ? "stops" : "accepts"} a server list that waits for its input (${JSON.stringify(absent)}) on ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send(report(named("mcp_list_servers", absent)));
    assert.deepEqual(f.failures, []);
    if (later !== undefined) client.send(update("tool_call_update", { toolCallId: "call", ...later }));
    f.expireReports();
    assert.deepEqual([f.failures, f.uses, f.stopped()], stops ? [["builtin_tool_blocked"], [], 1] : [[], [], 0]);
  });
}

for (const absent of [{}, { rawInput: null }]) {
  it(`gives the client no call before its input arrives (${JSON.stringify(absent)})`, async t => {
    const { f, client } = await opened(t);
    client.send(report(named("mcp_call_tool", absent)));
    const isHeld = holdRead(f, {}, 1);
    f.closeWindow();
    await tick();
    client.send(update("tool_call_update", { toolCallId: "call", status: "pending" }));
    f.closeWindow();
    await tick();
    assert.deepEqual([f.uses, f.failures, isHeld()], [[], [], true]);
    client.send(update("tool_call_update", { toolCallId: "call", rawInput: tool.rawInput }));
    f.closeWindow();
    await tick();
    assert.deepEqual(f.uses.map(uses => uses.map(use => use.name)), [["Read"]]);
    f.expireReports();
    assert.deepEqual(f.failures, []);
  });
}

for (const [label, later] of [
  ["an input for another server", { rawInput: { server_name: otherServer, tool_name: "Read" } }],
  ["an input for a tool that is not offered", { rawInput: { server_name: bridgeName, tool_name: "Write" } }],
  ["a built-in name", named("exec")],
  ["a built-in name and the right input", named("exec", { rawInput: tool.rawInput })],
  ["a list name", named("mcp_list_tools")],
  ["a list name in both places", named("mcp_list_tools", { name: "mcp_list_tools" })],
  ["a list name and a list input", named("mcp_list_tools", { rawInput: {} })],
  ["a list name in both places and a list input", named("mcp_list_tools", { name: "mcp_list_tools", rawInput: {} })],
  ["a started status and no input", { status: "in_progress" }],
  ["a completed status and no input", { status: "completed" }],
  ["no input in 2 seconds", undefined],
] as const) {
  it(`stops a call that waits for its input on ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send(report(named("mcp_call_tool")));
    holdRead(f, {}, 1);
    f.closeWindow();
    if (later === undefined) f.expireReports();
    else client.send(update("tool_call_update", { toolCallId: "call", ...later }));
    f.closeWindow();
    await tick();
    assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
    assert.deepEqual(f.uses, []);
    assert.equal(f.stopped(), 1);
  });
}

it("stops a prompt that ends while a call waits for its input", async t => {
  const { f, client } = await opened(t);
  client.send(report(named("mcp_call_tool")), update("agent_message_chunk", { content: { type: "text", text: "Reply" } }));
  client.finish();
  await tick();
  assert.deepEqual([f.failures, f.ends, f.uses], [["builtin_tool_blocked"], [], []]);
});

it("gives the client no call if a report with no input arrives during the last check", async t => {
  const { f, client } = await opened(t);
  client.send(report());
  holdRead(f, {}, 1);
  f.closeWindow();
  client.send(report({ ...named("mcp_call_tool"), toolCallId: "second" }));
  await tick();
  assert.deepEqual([f.uses, f.failures], [[], []]);
  f.expireReports();
  await tick();
  assert.deepEqual([f.uses, f.failures], [[], ["builtin_tool_blocked"]]);
});

const failedUpdate = (name: string) => update("tool_call_update", named(name, { status: "failed", content: [] }));

const textPart = (text: unknown = "failure") => ({ type: "content", content: { type: "text", text } });
for (const [name, content] of ["mcp_call_tool", directName].flatMap(name => [[name, []], [name, [textPart()]], [name, [textPart(), textPart("")]]] as const)) {
  it(`continues after the first failed update of ${name} with ${content.length} error texts`, async t => {
    const { f, client } = await opened(t);
    client.send(update("tool_call_update", named(name, { status: "failed", content })), report({ ...tool, toolCallId: "retry" }));
    assert.deepEqual(f.failures, []);
    holdRead(f, {}, 1);
    f.closeWindow();
    await tick();
    assert.deepEqual(f.uses.map(uses => uses.map(use => use.name)), [["Read"]]);
  });
}

for (const [label, call] of [["a direct name", named(directName, { rawInput: {} })], ["the wrapper", tool]] as const) {
  it(`accepts a first failed update with input after the answer for ${label}`, async t => {
    const { f, client } = await opened(t);
    client.permission(call);
    assert.deepEqual(client.answer(), selected("yes"));
    holdRead(f, {}, 1);
    f.closeWindow();
    await tick();
    const use = f.uses[0]?.[0];
    assert.ok(use);
    assert.ok(f.submit({ ...request, messages: [...request.messages, { role: "assistant", content: [use] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: use.id, is_error: true, content: "error" }] }] }).ok);
    await tick();
    client.send(update("tool_call_update", { ...call, status: "failed", content: [textPart()] }));
    client.finish();
    await tick();
    assert.deepEqual([f.failures, f.ends], [[], ["end_turn"]]);
  });
}

for (const action of ["in_progress", "completed", "permission"] as const) {
  it(`refuses ${action} for a call that failed before it started`, async t => {
    const { f, client } = await opened(t);
    client.send(failedUpdate("mcp_call_tool"));
    assert.deepEqual(f.failures, []);
    if (action === "permission") {
      client.permission(tool);
      assert.deepEqual(client.answer(), selected("no"));
    } else client.send(update("tool_call_update", { ...tool, status: action }));
    assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
  });
}

for (const name of ["mcp_call_tool", directName]) {
  it(`stops on a failed update of ${name} that can match a held call`, async t => {
    const { f, client } = await opened(t);
    client.send(update("tool_call_update", named(name, { toolCallId: "first", status: "failed", content: [] })));
    assert.deepEqual(f.failures, []);
    holdRead(f, {}, 1);
    client.send(failedUpdate(name));
    assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
    assert.deepEqual(f.uses, []);
  });
}

for (const [label, fields] of [
  ["no name", {}], ["a built-in name", named("exec")], ["an unlisted tool", named(`mcp__${bridgeName}__Write`)],
  ["another bridge", named(`mcp__${otherServer}__Read`)], ["a different name", named(directName, { name: "exec" })],
  ["output", named(directName, { rawOutput: "result" })], ["content", named(directName, { content: [{ type: "content" }] })],
  ["a file change", named("mcp_call_tool", { content: [textPart(), { type: "diff", path: "fixture.txt", newText: "text" }] })],
  ["a terminal", named("mcp_call_tool", { content: [{ type: "terminal", terminalId: "terminal" }] })],
  ["an image", named("mcp_call_tool", { content: [{ type: "content", content: { type: "image", data: "" } }] })],
  ["a text that is not a string", named("mcp_call_tool", { content: [textPart({})] })],
  ["content that is not a list", named("mcp_call_tool", { content: "failure" })],
  ["too many error texts", named("mcp_call_tool", { content: Array.from({ length: 9 }, () => textPart()) })],
  ["input for another server", named("mcp_call_tool", { rawInput: { server_name: otherServer, tool_name: "Read" } })],
  ["input for an unlisted tool", named("mcp_call_tool", { rawInput: { server_name: bridgeName, tool_name: "Write" } })],
  ["a built-in name and input", named("exec", { rawInput: {} })],
  ["a built-in name and an error text", named("read", { content: [textPart()] })],
  ["locations", named("mcp_call_tool", { locations: [{ path: "fixture.txt" }] })],
  ["a built-in kind", named("mcp_call_tool", { kind: "execute" })],
  ["an unknown kind", named(directName, { kind: "future" })],
] as const) {
  it(`refuses a failed update with ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send(failedUpdate("mcp_call_tool"));
    assert.deepEqual(f.failures, []);
    client.send(update("tool_call_update", { ...fields, toolCallId: "other", status: "failed" }));
    assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
  });
}

for (const call of [named("exec"), named("mcp_call_tool", { name: "exec" }), named("mcp_call_tool", { status: "in_progress" })]) {
  it(`does not wait for the input of ${JSON.stringify(call)}`, async t => {
    const { f, client } = await opened(t);
    client.send(report(call));
    assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
    assert.equal(f.stopped(), 1);
  });
}

for (const [label, first, call, accepted] of [
  ["only the name", tool, named("mcp_call_tool"), true],
  ["the name and a null input", tool, named("mcp_call_tool", { rawInput: null }), true],
  ["a list name", tool, named("mcp_list_tools"), false],
  ["a built-in name", tool, named("exec"), false],
  ["another tool", tool, { toolCallId: "call", rawInput: { server_name: bridgeName, tool_name: "Write" } }, false],
  ["the name of a reported list call", named("mcp_list_tools", { rawInput: {} }), named("mcp_list_tools"), false],
  ["a client tool name for a reported list call", named("mcp_list_tools", { rawInput: {} }), named("mcp_call_tool"), false],
] as const) {
  it(`${accepted ? "gives" : "refuses"} a permission for a reported call with ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send(report(first));
    client.permission(call);
    assert.deepEqual(client.answer(), selected(accepted ? "yes" : "no"));
    assert.deepEqual(f.failures, accepted ? [] : ["builtin_tool_blocked"]);
  });
}

for (const [label, call] of [["a client tool", named("mcp_call_tool")], ["a list", named("mcp_list_tools")],
  ["a client tool with a null input", named("mcp_call_tool", { rawInput: null })]] as const) {
  it(`refuses a permission with only the name of ${label} before a report`, async t => {
    const { f, client } = await opened(t);
    client.permission(call);
    assert.deepEqual(client.answer(), selected("no"));
    assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
  });
}

for (const [form, call] of [["the name", named("mcp_call_tool")], ["the ID", { toolCallId: "call" }]] as const) {
  it(`refuses a permission with only ${form} at once if the report has no input`, async t => {
    const { f, client } = await opened(t);
    client.send(report(named("mcp_call_tool")));
    assert.deepEqual(f.failures, []);
    const timers = [...client.time.timers.keys()];
    client.permission(call);
    assert.deepEqual(client.answer(), selected("no"));
    assert.deepEqual([...client.time.timers.keys()], timers);
    assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
    assert.equal(f.stopped(), 1);
  });
}

it("does not use a permission of an earlier prompt for a call with no report", async t => {
  const { f, client, next } = await opened(t);
  client.permission(tool);
  assert.deepEqual(client.answer(), selected("yes"));
  client.send(update("agent_message_chunk", { content: { type: "text", text: "Reply" } }));
  client.finish();
  await tick();
  assert.ok(next().ok);
  await tick();
  client.permission({ toolCallId: "call" });
  assert.deepEqual(client.answer(), selected("no"));
  assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
});

for (const [label, before] of [
  ["no earlier report", []],
  ["an earlier report of only the name", [report(named("mcp_call_tool"))]],
] as const) {
  for (const [name, stops] of [["Read", false], ["Write", true]] as const) {
    it(`${stops ? "stops on" : "accepts"} a report of ${name} after a permission for Read with ${label}`, async t => {
      const f = manager(t);
      assert.ok(f.submit({ ...request, tools: ["Read", "Write"].map(name => ({ name, input_schema: { type: "object" } })) }).ok);
      await tick();
      const client = f.client();
      client.send(...before);
      client.permission(tool);
      assert.deepEqual(client.answer(), selected("yes"));
      const fields = { toolCallId: "call", rawInput: { server_name: bridgeName, tool_name: name } };
      client.send(before.length === 0 ? report(named("mcp_call_tool", fields)) : update("tool_call_update", named("mcp_call_tool", fields)));
      await tick();
      assert.equal(f.failures.length, stops ? 1 : 0);
      assert.equal(f.stopped(), stops ? 1 : 0);
      assert.deepEqual(f.uses, []);
    });
  }
}

it("TP-133: uses the verified name for an ID-only permission request", async t => {
  const f = manager(t);
  assert.ok(f.submit().ok);
  await tick();
  const client = f.client();
  client.send(report());
  const context = f.contexts[0];
  assert.ok(context);
  assert.equal(context.admitPermission("Write", "call"), false);
  assert.equal(context.admitPermission("Read", undefined), false);
  client.permission({ toolCallId: "call" });
  assert.deepEqual(client.answer(), selected("yes"));
  assert.deepEqual(f.failures, []);
});

it("refuses a permission for a different offered tool than the report names", async t => {
  const f = manager(t);
  assert.ok(f.submit({ ...request, tools: ["Read", "Write"].map(name => ({ name, input_schema: { type: "object" } })) }).ok);
  await tick();
  f.client().send(report());
  assert.equal(f.contexts[0]?.admitPermission("Write", "call"), false);
  assert.equal(f.contexts[0]?.admitPermission("Write", "other"), true);
});

it("gives at most 256 permissions in one message", async t => {
  const f = manager(t);
  assert.ok(f.submit().ok);
  await tick();
  for (let i = 0; i < 256; i++) assert.equal(f.contexts[0]?.admitPermission("Read", `call-${i}`), true);
  assert.equal(f.contexts[0]?.admitPermission("Read", "overflow"), false);
});

for (const [label, call] of [
  ["the bridge call name", tool], ["a list name", listCall("mcp_list_tools", {})],
] as const) {
  it(`stops on a built-in name beside ${label}`, async t => {
    const f = manager(t);
    assert.ok(f.submit().ok);
    await tick();
    f.client().send(report({ ...call, name: "read" }));
    assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
    assert.equal(f.stopped(), 1);
  });
}

for (const [label, call] of [
  ["a built-in tool", { toolCallId: "new", name: "read" }], ["a bridge tool", { ...tool, toolCallId: "new" }],
] as const) {
  it(`stops on a report of ${label} between two prompts`, async t => {
    const { f, client } = await answered(t);
    client.send(report(call));
    await tick();
    assert.equal(f.stopped(), 1);
  });
}

it("stops on a new call with the ID of a finished call", async t => {
  const { f, client, next } = await answered(t);
  assert.ok(next().ok);
  await tick();
  client.send(report());
  assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
  assert.equal(f.stopped(), 1);
});

it("TP-133: refuses an ID-only request and stops the chat at once", async t => {
  const { f, client } = await opened(t);
  client.permission({ toolCallId: "call" });
  assert.deepEqual(client.answer(), selected("no"));
  assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
  assert.deepEqual(f.uses, []);
  assert.equal(f.stopped(), 1);
});

it("TP-139: refuses permission before the first prompt and stops the start", async t => {
  const f = manager(t, { post: [{ id: "permission", method: "session/request_permission",
    params: { sessionId: created.sessionId, toolCall: tool, options: [allowOnce, rejectOnce] } }] });
  assert.ok(f.submit().ok);
  await tick();
  assert.deepEqual(f.client().answer(), selected("no"));
  assert.deepEqual(f.failures, ["builtin_tool_blocked"]);
  assert.deepEqual(f.prompts, []);
});

for (const kind of ["allow_once", "allow_always", "reject_once", "reject_always", "unknown"]) {
  it(`TP-134: excludes switch_bypass with ${kind}`, async t => {
    const f = wire(t);
    assert.ok((await f.open()).ok);
    const running = f.prompt("sample");
    f.permission(kind === "reject_once" ? {} : tool, [{ kind, optionId: "switch_bypass" }, allowOnce, rejectOnce]);
    assert.deepEqual(f.answer(), selected(kind === "reject_once" ? "no" : "yes"));
    f.finish();
    assert.ok((await running).ok);
  });
}

it("refuses ambiguous allow options", async t => {
  const f = wire(t);
  assert.ok((await f.open()).ok);
  const running = f.prompt("sample");
  f.permission(tool, [allowOnce, { ...allowOnce, optionId: "other" }, rejectOnce]);
  assert.deepEqual(f.answer(), selected("no"));
  f.finish();
  assert.ok((await running).ok);
});

for (const [label, form, restart] of [
  ["late result only", forms.after409.lateOnly, false],
  ["new user text after a late result", forms.after409.followUp, true],
  ["new user text after an interrupt", forms.afterInterrupt, true],
  ["only the client interrupt marker", [...forms.afterInterrupt.slice(0, 2),
    { role: "user", content: forms.afterInterrupt[2]?.content?.slice(0, 2) }], false],
  ["only a complete reminder", [...forms.after409.lateOnly, { role: "user", content: "<system-reminder>\nnotice\n</system-reminder>\n" }], false],
  ["a partial reminder", [...forms.after409.lateOnly, { role: "user", content: "<system-reminder>" }], true],
  ["text after a reminder", [...forms.after409.lateOnly, { role: "user", content: "<system-reminder>notice</system-reminder>next" }], true],
  ["two reminder end markers", [...forms.after409.lateOnly, { role: "user",
    content: "<system-reminder>notice</system-reminder>next</system-reminder>" }], true],
  ["text between two reminders", [...forms.after409.lateOnly, { role: "user",
    content: "<system-reminder>one</system-reminder>next<system-reminder>two</system-reminder>" }], true],
] as const) {
  it(`classifies the recorded late request form with ${label}`, async t => {
    const prefix = devinProfile.conversation.toolIdPrefix;
    const id = `${prefix}${"1".repeat(32)}`;
    const messages = form.map(message => ({ ...message, content: Array.isArray(message.content)
      ? message.content.map(block => block.type === "tool_use" ? { type: "tool_use", id, name: "Read", input: {} }
        : block.type === "tool_result" ? { ...block, tool_use_id: id } : block) : message.content }));
    const f = manager(t);
    assert.deepEqual(f.submit({ ...request, messages }), restart ? ok(undefined) : err("result_not_used"));
    await tick();
    assert.equal(f.contexts.length, restart ? 1 : 0);
    if (restart) assert.match(f.prompts[0] ?? "", /Hello|<masked>/);
  });
}

for (const method of ["initialize", "session/new"]) {
  it(`TP-113: stops if ${method} does not reply by the start deadline`, async t => {
    const f = wire(t, { hang: method });
    const opening = f.open(model, 20);
    await tick();
    f.time.tick(20);
    assert.deepEqual(await opening, err("start_timeout"));
    assert.equal(DEVIN_ERRORS.start_timeout.status, 504);
    assert.equal(f.stops(), 1);
  });
}
