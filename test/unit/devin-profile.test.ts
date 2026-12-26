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
    onPermissionRejected: (id, reason, ownTool) => context?.onPermissionRejected(id, reason, ownTool),
    onStop: source => context?.onStop?.(source), onSkip: source => context?.onSkip?.(source),
  });
  return { sent, failures, client, send, time, raw: (line: string) => stdout.write(line), stops: () => stops,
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

for (const method of ["fs/read_text_file", "fs/write_text_file", "terminal/create"]) {
  it(`TP-27, 28: refuses ${method} and stops, because a tool of Devin asks for it`, async t => {
    const f = wire(t);
    assert.ok((await f.open()).ok);
    const running = f.prompt("sample");
    f.send({ id: "method", method });
    assert.equal(object(f.sent.find(frame => frame.id === "method")?.error)?.code, -32601);
    assert.deepEqual(await running, err("builtin_tool_blocked"));
  });
}

for (const method of ["session/unknown", "elicitation/create"]) {
  it(`TP-27, 28: refuses ${method} and goes on`, async t => {
    const f = wire(t);
    assert.ok((await f.open()).ok);
    const running = f.prompt("sample");
    f.send({ id: "method", method });
    const answer = f.sent.find(frame => frame.id === "method");
    if (method === "elicitation/create") assert.deepEqual(answer?.result, { action: "decline" });
    else assert.equal(object(answer?.error)?.code, -32601);
    f.finish();
    assert.ok((await running).ok);
    assert.equal(f.stops(), 0);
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
  const failures: string[] = [], ends: string[] = [], prompts: string[] = [], uses: { id: string; name: string }[][] = [], skips: string[] = [], sources: unknown[] = [], usage: unknown[] = [];
  let stopped = 0, window: (() => void) | undefined;
  const reportWaits = new Set<() => void>();
  const c = createAcpConversations(limits, {
    schedule: (ms, call) => {
      if (ms === limits.toolCallWindowMs) window = call;
      if (ms === 2_000) reportWaits.add(call);
      return () => { if (window === call) window = undefined; reportWaits.delete(call); };
    }, report: (_error, stop) => { sources.push(stop?.stopSource); }, reportSkip: source => { skips.push(source); },
    recordUsage: ({ outcome, limitBasis }) => { usage.push([outcome, limitBasis]); },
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
  return { submit, contexts, failures, ends, prompts, uses, skips, sources, usage, stopped: () => stopped, closeWindow: () => window?.(),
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
        if (!admitted) return;
        assert.ok(context.currentTurn()?.hold({ name: "Read", input: {}, session: {}, requestId: 1,
          isOpen: () => answers === 0, answer: () => { answers++; return true; } }).ok);
      } });
    if (!admitted) {
      assert.deepEqual(client.answer(), selected("no"));
      goesOn(f);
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

/** The relay ended the turn, because a tool of Devin itself ran or can run. */
const stops = (f: ReturnType<typeof manager>): void =>
  assert.deepEqual([f.failures, f.uses, f.stopped()], [["builtin_tool_blocked"], [], 1]);
/** The relay ignored or refused the call. The next client call still gets its permission. */
const goesOn = (f: ReturnType<typeof manager>): void => {
  assert.deepEqual([f.failures, f.uses, f.stopped()], [[], [], 0]);
  assert.notEqual(f.skips.length, 0);
  assert.equal(f.contexts[0]?.admitPermission("Read", `next-${f.skips.length}`), true);
};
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
    assert.deepEqual([f.failures, f.stopped(), f.skips], [[], 0, ["call_late"]]);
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
  await tick();
  assert.deepEqual([client.stops(), f.stopped(), f.skips], [0, 0, ["call_refused"]]);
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
    const runner = createDevinRunner(join(fake.path, "devin"), { home: root, env, installFolders: [], fs: hostFs(root, env),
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
  assert.deepEqual([p.keepStartFault("model_unavailable"), p.keepStartFault("relay_shutting_down"), p.keepStartFault("prompt_too_large"),
    p.keepStartFault("acp_protocol")], [false, false, false, true]);
  assert.equal(p.finalStatus({ status: "failed" }, 0, 1), false);
  assert.deepEqual(p.classifyEnd({ stopReason: "end_turn" }, { textBytes: 0, calls: 0, lostCall: false }), err("empty_reply"));
  for (const [textBytes, calls] of [[1, 0], [0, 1]] as const) {
    assert.deepEqual(p.classifyEnd({ stopReason: "end_turn" }, { textBytes, calls, lostCall: true }), ok({ stopReason: "end_turn" }));
  }
  assert.deepEqual(p.classifyEnd({ stopReason: "refusal" }, { textBytes: 1, calls: 0, lostCall: false }), err("refusal"));
});

for (const [label, lose] of [
  ["a refused own tool", client => client.send(failedUpdate("exec"))], ["a call with no input", client => client.send(report(named("mcp_call_tool")))],
  ["a refused permission", client => client.permission({ toolCallId: "call" })],
] as const satisfies readonly (readonly [string, (client: ReturnType<typeof wire>) => void])[]) {
  it(`reports no usage limit if the turn has no text and only ${label}`, async t => {
    const { f, client } = await opened(t);
    lose(client);
    client.finish();
    await tick();
    assert.deepEqual([f.failures, f.usage], [["no_valid_call"], [["error", undefined]]]);
  });
}

it("reports a possible usage limit if a later message gets no text and no call", async t => {
  const { f, client, next } = await opened(t);
  client.send(failedUpdate("exec"), update("agent_message_chunk", { content: { type: "text", text: "Reply" } }));
  client.finish();
  await tick();
  assert.ok(next().ok);
  await tick();
  client.finish();
  await tick();
  assert.deepEqual([f.ends, f.failures, f.usage], [["end_turn"], ["empty_reply"], [["end_turn", undefined], ["quota", "empty_reply"]]]);
});

it("starts the next chat after a prompt that was too large with the tool guide", async t => {
  const f = manager(t);
  assert.ok(f.submit({ ...request, messages: [{ role: "user", content: "x".repeat(limits.maxPromptBytes - 200) }] }).ok);
  await tick();
  assert.deepEqual(f.failures, ["prompt_too_large"]);
  assert.ok(f.submit().ok);
  await tick();
  assert.equal(f.prompts.length, 1);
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
    assert.deepEqual([f.failures, f.stopped(), f.skips], [[], 0, ["permission_refused"]]);
  });
}

for (const [name, rawInput, blocked] of [
  ["mcp_list_tools", { server_name: "ssbcdefghijklmnop" }, true],
  ["mcp_list_tools", { server_name: bridgeName, server: bridgeName }, false],
  ["mcp_list_servers", { server_name: bridgeName }, false],
] as const) {
  it(`TP-8: ${blocked ? "stops on" : "ignores"} ${name} with input ${JSON.stringify(rawInput)}`, async t => {
    const { f, client } = await opened(t);
    client.send(report(listCall(name, rawInput)));
    (blocked ? stops : goesOn)(f);
  });
}

for (const [bad, blocked] of [
  [{ toolCallId: "call", name: "Read" }, true], [devinFakeCall("ssbcdefghijklmnop"), true],
  [{ ...tool, rawInput: { server_name: bridgeName, tool_name: "bad name" } }, false],
  [{ ...tool, _meta: { "cognition.ai/inferenceToolName": "mcp_list_tools" } }, false],
  [{ ...tool, _meta: undefined }, true],
  [listCall("mcp_list_servers", { extra: true }), false],
  [{ ...listCall("mcp_list_servers", {}), name: "mcp_list_tools" }, false],
  [{ ...listCall("mcp_list_servers", {}), name: "read" }, true],
] as const) {
  it(`TP-8, 9: refuses ${JSON.stringify(bad)} as a report or permission`, async t => {
    const asked = await opened(t);
    asked.client.permission(bad, [allowOnce, { kind: "reject_always", optionId: "always" }, rejectOnce]);
    assert.deepEqual(asked.client.answer(), selected("no"));
    (blocked ? stops : goesOn)(asked.f);
    const reported = await opened(t);
    reported.client.send(report(bad));
    (blocked ? stops : goesOn)(reported.f);
  });
}

it("refuses a permission request for a server list with empty input", async t => {
  const { f, client } = await opened(t);
  client.permission(listCall("mcp_list_servers", {}));
  assert.deepEqual(client.answer(), selected("no"));
  goesOn(f);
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

for (const [label, name, blocked] of [
  ["another bridge", `mcp__${otherServer}__Read`, true], ["a longer bridge name", `mcp__${bridgeName}x__Read`, true],
  ["a tool that is not offered", `mcp__${bridgeName}__Write`, false], ["a tool in other letters", `mcp__${bridgeName}__read`, false],
  ["a bridge in other letters", `mcp__${bridgeName.toUpperCase()}__Read`, true], ["a prefix in other letters", `MCP__${bridgeName}__Read`, true],
  ["one more part", `${directName}__extra`, false], ["one more part before the tool", `mcp__${bridgeName}__other__Read`, false],
  ["an empty tool", `mcp__${bridgeName}__`, false], ["no tool part", `mcp__${bridgeName}`, true], ["one more underscore", `mcp__${bridgeName}___Read`, false],
  ["a space before the name", ` ${directName}`, true], ["a space after the name", `${directName} `, false], ["a line end after the name", `${directName}\n`, false],
  ["a list tool behind our bridge", `mcp__${bridgeName}__mcp_list_tools`, false], ["a built-in tool behind our bridge", `mcp__${bridgeName}__exec`, false],
  ["a built-in name", "exec", true], ["only the tool name", "Read", true], ["only the bridge and the tool", `${bridgeName}__Read`, true],
] as const) {
  it(`refuses a direct permission and ${blocked ? "stops on" : "ignores"} a direct report with ${label}`, async t => {
    const call = named(name, { rawInput: {} });
    const asked = await opened(t);
    asked.client.permission(call);
    assert.deepEqual(asked.client.answer(), selected("no"));
    (blocked ? stops : goesOn)(asked.f);
    const reported = await opened(t);
    reported.client.send(report(call));
    (blocked ? stops : goesOn)(reported.f);
  });
}

it("accepts the direct name of an offered tool whose own name has more parts", async t => {
  const f = manager(t), offered = "mcp__files__open";
  assert.ok(f.submit({ ...request, tools: [{ name: offered, input_schema: { type: "object" } }] }).ok);
  await tick();
  f.client().permission(named(`mcp__${bridgeName}__${offered}`, { rawInput: {} }));
  assert.deepEqual(f.client().answer(), selected("yes"));
  assert.deepEqual(f.failures, []);
});

for (const [label, later, outcome] of [
  ["only the name", named(directName), "accepts"], ["other arguments", { toolCallId: "call", rawInput: { path: "other" } }, "accepts"],
  ["null parts", { toolCallId: "call", name: null, _meta: null, rawInput: null }, "accepts"],
  ["the wrapped form", tool, "ignores"], ["another tool", named(`mcp__${bridgeName}__Write`), "ignores"],
  ["another bridge", named(`mcp__${otherServer}__Read`), "stops on"], ["a built-in name", named("exec"), "stops on"],
  ["a built-in name in the name field", { toolCallId: "call", name: "exec" }, "stops on"],
  ["an input that is not an object", { toolCallId: "call", rawInput: "text" }, "ignores"],
] as const) {
  for (const finished of [false, true]) {
    it(`${outcome} an update of ${finished ? "a finished" : "an open"} direct call with ${label}`, async t => {
      const { f, client, next } = finished ? await answered(t, directCall) : await opened(t);
      if (finished) { assert.ok(next().ok); await tick(); } else client.send(report(directCall));
      client.send(update("tool_call_update", { ...later, status: "in_progress" }));
      if (outcome === "accepts") assert.deepEqual([f.failures, f.stopped(), f.skips], [[], 0, []]);
      else (outcome === "ignores" ? goesOn : stops)(f);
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

it("stops a direct call that waits for its input on a built-in name", async t => {
  const { f, client } = await opened(t);
  client.send(report(named(directName)), update("tool_call_update", named("exec", { rawInput: {} })));
  stops(f);
});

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

const large = "x".repeat(300);
it("keeps only short facts of a reported call", () => {
  const { merge } = devinProfile.client.partialCalls;
  for (const call of [
    named("exec", { rawInput: { command: large, [large]: large } }), named("exec", { rawInput: [large] }), named("exec", { rawInput: large }),
    named("mcp_list_tools", { rawInput: { server_name: bridgeName, list: [large] } }), named("mcp_list_tools", { rawInput: { server_name: [large], tool_name: { large } } }),
    named("mcp_call_tool", { rawInput: { server_name: large, tool_name: large, arguments: { large } } }),
    named(large), named("exec", { name: large }), named("exec", { name: [large] }), { toolCallId: "call", _meta: { [nameKey]: { large } } },
  ]) {
    const kept = merge(call, undefined, bridgeName);
    assert.ok(!JSON.stringify(kept).includes(large), JSON.stringify(call).slice(0, 80));
    assert.deepEqual(merge({ toolCallId: "call" }, kept, bridgeName).rawInput, kept.rawInput);
  }
});

it("gives the same answers for the kept facts as for the full input", () => {
  const { conversation } = devinProfile;
  const inputs = [{}, [], null, "", "text", 0, [1], { server_name: bridgeName }, { server_name: otherServer }, { server_name: null }, { server_name: [] },
    { server_name: large }, { extra: 1 }, { extra: 1, other: 2 }, { tool_name: "Read" }, { server_name: bridgeName, extra: 1 },
    { server_name: bridgeName, tool_name: "Read" }, { server_name: bridgeName, tool_name: "bad name" }, { server_name: bridgeName, tool_name: 5 }];
  for (const name of ["mcp_list_tools", "mcp_list_servers", "mcp_call_tool", directName, "exec", undefined]) for (const rawInput of inputs) {
    const call = name === undefined ? { toolCallId: "call", rawInput } : named(name, { rawInput });
    const kept = conversation.partialCalls.merge(call, undefined, bridgeName);
    const answers = (parts: ObjectValue) => [conversation.freeCalls.identify(parts, bridgeName), conversation.bridgeTool(parts, bridgeName),
      conversation.classifyReport({ status: "completed" }, parts, bridgeName), conversation.namesOwnTool(parts, bridgeName)];
    assert.deepEqual(answers(kept), answers(call), `${name} ${JSON.stringify(rawInput)?.slice(0, 60)}`);
  }
});
const acceptedCalls = [
  ["mcp_call_tool", { server_name: bridgeName, tool_name: "Read" }, { server_name: bridgeName, tool_name: "Write" }],
  ["mcp_list_tools", { server_name: bridgeName }, { server_name: bridgeName, extra: true }],
  ["mcp_list_servers", {}, { extra: true }],
] as const;

for (const [name, rawInput, differentInput] of acceptedCalls) {
  const other = name === "mcp_list_tools" ? "mcp_call_tool" : "mcp_list_tools";
  for (const [label, later, outcome] of [
    ["only the name", named(name), "accepts"],
    ["the name and a null input", named(name, { rawInput: null }), "accepts"],
    ["the same input and no name", { toolCallId: "call", rawInput }, "accepts"],
    ["null parts", { toolCallId: "call", name: null, _meta: null, rawInput: null }, "accepts"],
    ["the name in the name field", { toolCallId: "call", name }, "accepts"],
    ["the full form", named(name, { rawInput }), "accepts"],
    ["a different input", { toolCallId: "call", rawInput: differentInput }, "ignores"],
    ["the name and a different input", named(name, { rawInput: differentInput }), "ignores"],
    ["another server", { toolCallId: "call", rawInput: { ...rawInput, server_name: otherServer } }, "stops on"],
    ["an input that is not an object", { toolCallId: "call", rawInput: "text" }, "ignores"],
    ["another accepted name", named(other), "ignores"],
    ["a built-in name", named("exec"), "stops on"],
    ["a built-in name in the name field", { toolCallId: "call", name: "exec" }, "stops on"],
  ] as const) {
    for (const finished of [false, true]) {
      it(`${outcome} an update of ${finished ? "a finished" : "an open"} ${name} call with ${label}`, async t => {
        const { f, client, next } = finished ? await answered(t, named(name, { rawInput })) : await opened(t);
        if (finished) { assert.ok(next().ok); await tick(); } else client.send(report(named(name, { rawInput })));
        client.send(update("tool_call_update", { ...later, status: "in_progress" }));
        if (outcome === "stops on") { stops(f); return; }
        if (outcome === "ignores") goesOn(f); else assert.deepEqual([f.failures, f.skips], [[], []]);
        // An update does not replace the accepted parts.
        const before = f.skips.length;
        client.send(update("tool_call_update", named(name, { status: "completed" })));
        assert.equal(f.skips.length, before);
        client.send(update("tool_call_update", named(other)));
        assert.ok(f.skips.length > before);
        goesOn(f);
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

for (const absent of [{}, { rawInput: null }]) for (const [label, later, skips] of [
  ["an empty input", { rawInput: {} }, []],
  ["an input with a field", { rawInput: { server_name: bridgeName } }, ["call_form"]],
  ["a started status and no input", { status: "in_progress" }, ["call_input_timeout"]],
  ["no input in 2 seconds", undefined, ["call_input_timeout"]],
] as const) {
  it(`goes on after a server list that waits for its input (${JSON.stringify(absent)}) on ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send(report(named("mcp_list_servers", absent)));
    assert.deepEqual(f.failures, []);
    if (later !== undefined) client.send(update("tool_call_update", { toolCallId: "call", ...later }));
    f.expireReports();
    assert.deepEqual([f.failures, f.uses, f.stopped(), f.skips], [[], [], 0, skips]);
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

for (const [label, later, blocked] of [
  ["an input for another server", { rawInput: { server_name: otherServer, tool_name: "Read" } }, true],
  ["an input for a tool that is not offered", { rawInput: { server_name: bridgeName, tool_name: "Write" } }, false],
  ["a built-in name", named("exec"), true],
  ["a built-in name and the right input", named("exec", { rawInput: tool.rawInput }), true],
  ["a list name", named("mcp_list_tools"), false],
  ["a list name in both places", named("mcp_list_tools", { name: "mcp_list_tools" }), false],
  ["a list name and a list input", named("mcp_list_tools", { rawInput: {} }), false],
  ["a started status and no input", { status: "in_progress" }, false],
  ["a completed status and no input", { status: "completed" }, false],
  ["no input in 2 seconds", undefined, false],
] as const) {
  it(`${blocked ? "stops at" : "drops"} a call that waits for its input on ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send(report(named("mcp_call_tool")));
    holdRead(f, {}, 1);
    f.closeWindow();
    if (later !== undefined) client.send(update("tool_call_update", { toolCallId: "call", ...later }));
    if (blocked) { stops(f); return; }
    f.expireReports();
    f.closeWindow();
    await tick();
    assert.deepEqual([f.failures, f.uses.map(uses => uses.map(use => use.name))], [[], [["Read"]]]);
    assert.equal(f.skips.length, 1);
  });
}

it("ends a prompt normally while a call waits for its input", async t => {
  const { f, client } = await opened(t);
  client.send(report(named("mcp_call_tool")), update("agent_message_chunk", { content: { type: "text", text: "Reply" } }));
  client.finish();
  await tick();
  assert.deepEqual([f.failures, f.ends, f.uses, f.skips], [[], ["end_turn"], [], ["call_input_missing"]]);
});

it("holds the calls back if a report with no input arrives during the last check", async t => {
  const { f, client } = await opened(t);
  client.send(report());
  holdRead(f, {}, 1);
  f.closeWindow();
  client.send(report({ ...named("mcp_call_tool"), toolCallId: "second" }));
  await tick();
  assert.deepEqual([f.uses, f.failures], [[], []]);
  f.expireReports();
  f.closeWindow();
  await tick();
  assert.deepEqual([f.uses.length, f.failures], [1, []]);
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
  it(`gives no permission after ${action} for a client call that failed before it started`, async t => {
    const { f, client } = await opened(t);
    client.send(failedUpdate("mcp_call_tool"));
    assert.deepEqual(f.skips, ["call_refused"]);
    if (action !== "permission") client.send(update("tool_call_update", { ...tool, status: action }));
    client.permission(tool);
    assert.deepEqual(client.answer(), selected("no"));
    goesOn(f);
  });
}

for (const name of ["mcp_call_tool", directName, "read"]) {
  it(`gives a held call to the client after a failed update of ${name}`, async t => {
    const { f, client } = await opened(t);
    holdRead(f, {}, 1);
    client.send(failedUpdate(name));
    f.closeWindow();
    await tick();
    assert.deepEqual([f.failures, f.uses.length, f.skips], [[], 1, ["call_refused"]]);
  });
}

it("continues after the two failed reports that ended the live task of 2026-12-24", async t => {
  const { f, client } = await opened(t);
  for (const toolCallId of ["one", "two"]) {
    client.send(update("tool_call_update", { ...named("Read"), toolCallId, status: "failed", content: [textPart("x".repeat(40))] }));
  }
  goesOn(f);
  for (const [i, toolCallId] of ["three", "four"].entries()) {
    client.send(report({ ...directCall, toolCallId }));
    client.permission({ toolCallId });
    assert.deepEqual(client.answer(), selected("yes"));
    assert.ok(f.contexts[0]?.currentTurn()?.hold({ name: "Read", input: {}, session: client, requestId: i, isOpen: () => true, answer: () => true }).ok);
  }
  f.closeWindow();
  await tick();
  assert.deepEqual([f.failures, f.uses.map(uses => uses.length), f.skips], [[], [2], ["call_refused", "call_refused"]]);
});

// An earlier refusal must not hide a tool of Devin that uses the same ID.
const ownCall = named("exec", { rawInput: { command: "sample" } });
const unnamed = (status: string) => update("tool_call_update", { toolCallId: "call", status, content: [{ type: "terminal", terminalId: "terminal" }] });
for (const [label, frames] of [
  ["a failed own tool with the ID of a client call", [report({ ...directCall, toolCallId: "call" }), report(named("exec", { status: "failed" })), unnamed("completed")]],
  ["a failed own tool after a failed client call", [update("tool_call_update", { ...directCall, toolCallId: "call", status: "failed" }),
    report(named("exec", { status: "failed" })), unnamed("in_progress")]],
  ["an update with a message ID", [{ ...report(ownCall), id: 7 }]], ["an update with a null ID", [{ ...report(ownCall), id: null }]],
  ["a reply with an unknown ID", [{ id: 99, result: ownCall, sessionUpdate: "tool_call" }]],
  ["a message part that is a tool call", [update("agent_message_chunk", { content: { type: "tool_call", ...ownCall } })]],
  ["a failed own tool of a second session", [{ method: "session/update", params: { sessionId: "second", update: { sessionUpdate: "tool_call_update", ...named("exec", { status: "failed" }) } } }]],
  ["a report outside the update", [{ method: "session/update", params: { sessionId: created.sessionId, sessionUpdate: "tool_call", ...ownCall } }]],
  ["a list of parameters", [{ method: "session/update", params: [{ sessionId: created.sessionId, update: { sessionUpdate: "tool_call", ...ownCall } }] }]],
  ["a list of updates", [{ method: "session/update", params: { sessionId: created.sessionId, update: [{ sessionUpdate: "tool_call", ...ownCall }] } }]],
] as const) {
  it(`stops on ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send(...frames);
    stops(f);
  });
}

for (const [label, prior] of [["with no earlier report", []], ["with the ID of a client call", [report({ ...directCall, toolCallId: "call" })]]] as const) {
  it(`refuses a permission request for a tool of Devin ${label} and stops`, async t => {
    const { f, client } = await opened(t);
    client.send(...prior);
    client.permission(ownCall);
    assert.deepEqual(client.answer(), selected("no"));
    stops(f);
  });
}

for (const [label, frame] of [
  ["text of a second session", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "sample" } }],
  ["a mode change of a second session", { sessionUpdate: "current_mode_update", currentModeId: "bypass" }],
] as const) {
  it(`stops on ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send({ method: "session/update", params: { sessionId: "second", update: frame } });
    assert.equal(f.failures.length, 1);
  });
}

const asks = "session/request_permission";
const diff = { type: "diff", path: "fixture.txt", newText: "text" };
for (const [label, frame, source] of [
  ...[null, 1.5, "x".repeat(257), {}].flatMap(id => ["terminal/create", "fs/write_text_file", asks].map(method =>
    [`${method} with the ID ${JSON.stringify(id).slice(0, 12)}`, { id, method, params: {} }, "client_method_id"] as const)),
  ...["terminal/create", "fs/read_text_file", asks].map(method => [`${method} with no ID`, { method, params: {} }, "client_method"] as const),
  ["a notification that hides a report", { method: "session/other", params: { update: { sessionUpdate: "tool_call", ...ownCall } } }, "client_method"],
  ["an error with a null ID", { id: null, error: { code: -32603, message: "sample" } }, "reply_id"],
  ["a reply with a text ID", { id: "3", result: { stopReason: "end_turn" } }, "reply_id"],
  ["a reply with no ID", { result: { stopReason: "end_turn" } }, "reply_id"],
  ...["terminal/create", asks, "session/update"].map(method => [`${method} with no version`, { jsonrpc: undefined, id: 5, method }, "line_form"] as const),
  ["a reply with a different version", { jsonrpc: "1.0", id: 3, result: {} }, "line_form"],
  ["an error with no version", { jsonrpc: undefined, id: 3, error: {} }, "line_form"],
  ["a plan with no session that hides a report", { method: "session/update", params: { update: { sessionUpdate: "plan", entries: [{ sessionUpdate: "tool_call", ...ownCall }] } } }, "update_form"],
  ["a report of an unknown kind", update("tool_call_progress", ownCall), "call_form"],
  ["a report of an unknown kind for a second session", { method: "session/update", params: { sessionId: "second", update: { sessionUpdate: "tool_call_progress", ...ownCall } } }, "update_session"],
  ["a thought part that is a tool call", update("agent_thought_chunk", { content: { type: "tool_call", ...ownCall } }), "text_form"],
] as const) {
  it(`stops the turn on ${label}`, async t => {
    const { f, client } = await opened(t);
    client.send(frame);
    await tick();
    assert.deepEqual([f.failures.length, f.uses, f.stopped(), f.sources], [1, [], 1, [source]]);
  });
}

const quoted = '{"tool_call":1}';
for (const [label, act] of [
  ["a log line", client => client.raw("Devin started\n")], ["a log line that is JSON", client => client.raw('{"level":"info","text":"sample"}\n')],
  ["a second reply with an old ID", client => client.send({ id: 1, result: {} })],
  ["an unknown notification", client => client.send({ method: "session/other", params: {} })],
  ["a notification with a key for tool calls", client => client.send({ method: "_cognition.ai/output", params: { tool_calls: 1 } })],
  ["a notification with a quoted report", client => client.send({ method: "_cognition.ai/output", params: { text: '{"sessionUpdate":"tool_call"}' } })],
  ["an unknown method with a null ID", client => client.send({ id: null, method: "session/other" })],
  ["a report of an unknown kind for a client call", client => client.send(update("tool_call_progress", directCall))],
  ["an update of an unknown kind with only an ID", client => client.send(update("tool_call_progress", { toolCallId: "call" }))],
  ...["agent_message_chunk", "agent_thought_chunk"].flatMap(kind => [
    [`a ${kind} with a quoted report`, client => client.send(update(kind, { content: { type: "text", text: quoted } }))],
    [`a ${kind} with a quoted report and no session`, client => client.send({ method: "session/update", params: { update: { sessionUpdate: kind, content: { type: "text", text: quoted } } } })],
  ] as [string, (client: ReturnType<typeof wire>) => void][]),
] as [string, (client: ReturnType<typeof wire>) => void][]) {
  it(`goes on after ${label}`, async t => {
    const { f, client } = await opened(t);
    act(client);
    client.send(update("agent_message_chunk", { content: { type: "text", text: "Reply" } }));
    client.finish();
    await tick();
    assert.deepEqual([f.failures, f.ends, f.stopped()], [[], ["end_turn"], 0]);
  });
}

for (const [label, call] of [["a kind", { kind: "execute" }], ["the kind other", { kind: "other" }], ["content", { content: [textPart()] }], ["a file place", { locations: [{ path: "fixture.txt" }] }],
  ["an output", { rawOutput: "result" }]] as const) {
  it(`refuses a permission request with only ${label} and stops`, async t => {
    const { f, client } = await opened(t);
    client.permission({ toolCallId: "call", ...call });
    assert.deepEqual(client.answer(), selected("no"));
    stops(f);
  });
  for (const [form, reported] of [["wrapped", tool], ["direct", { ...directCall, toolCallId: "call" }]] as const) {
    it(`refuses a permission request with the ID of a ${form} client call and only ${label}, and stops`, async t => {
      const { f, client } = await opened(t);
      client.send(report(reported));
      client.permission({ toolCallId: "call", ...call });
      assert.deepEqual(client.answer(), selected("no"));
      stops(f);
    });
  }
}

for (const [form, call] of [["wrapped", tool], ["direct", { ...directCall, toolCallId: "call" }]] as const) for (const withName of [false, true]) {
  it(`gives no permission for an edit with the ID of a reported ${form} client call (its name in the request: ${withName}), and stops`, async t => {
    const { f, client } = await opened(t);
    client.send(report(call));
    client.permission({ ...(withName ? call : { toolCallId: "call" }), kind: "edit", content: [diff], locations: [{ path: "fixture.txt" }] });
    assert.deepEqual(client.answer(), selected("no"));
    client.send(update("tool_call_update", { toolCallId: "call", status: "completed", content: [diff] }));
    stops(f);
  });
}

it("refuses a permission request with the ID of a direct client call and an input with no name, and stops", async t => {
  const { f, client } = await opened(t);
  client.send(report({ ...directCall, toolCallId: "call" }));
  client.permission({ toolCallId: "call", rawInput: { command: "sample" } });
  assert.deepEqual(client.answer(), selected("no"));
  stops(f);
});

for (const call of [[ownCall], null, "exec"]) {
  it(`refuses a permission request for ${JSON.stringify(call).slice(0, 8)} and stops`, async t => {
    const { f, client } = await opened(t);
    client.send({ method: asks, id: "permission", params: { sessionId: created.sessionId, toolCall: call, options: [allowOnce, rejectOnce] } });
    assert.deepEqual(client.answer(), selected("no"));
    stops(f);
  });
}

it("refuses an ID-only permission for a client call after an own tool failed with its ID, and stops", async t => {
  const { f, client } = await opened(t);
  client.send(report({ ...directCall, toolCallId: "call" }), report(named("exec", { status: "failed" })));
  goesOn(f);
  client.permission({ toolCallId: "call" });
  assert.deepEqual(client.answer(), selected("no"));
  stops(f);
});

const clientName = (fields: object): boolean => {
  const name = object(object(fields)?._meta)?.[nameKey];
  return object(fields)?.name === undefined && (name === "mcp_call_tool" || String(name).startsWith(`mcp__${bridgeName}__`));
};

it("stops on a list that is nested too deep for a check, and does not throw", async t => {
  const f = wire(t);
  assert.ok((await f.open()).ok);
  const running = f.prompt("sample");
  const depth = 20_000;
  // Some Node versions throw in this check. The others find the text.
  f.raw(`{"jsonrpc":"2.0","method":"session/update","params":${"[".repeat(depth)}"tool_call"${"]".repeat(depth)}}\n`);
  assert.equal((await running).ok, false);
  assert.equal(f.stops(), 1);
});

for (const [label, fields, blocked] of [
  ["no name", {}, false], ["a built-in name", named("exec"), false], ["a built-in name and input", named("exec", { rawInput: {} }), false],
  ["a built-in name, an error text and a file name", named("read", { kind: "read", content: [textPart()], locations: [{ path: "fixture.txt" }] }), true],
  ["a built-in name and a command", named("exec", { rawInput: { command: "sample" }, content: [textPart()] }), true],
  ["a built-in name, a kind and an error text", named("read", { kind: "read", content: [textPart()], locations: [] }), false],
  ["another bridge", named(`mcp__${otherServer}__Read`), false], ["a different name", named(directName, { name: "exec" }), false],
  ["input for another server", named("mcp_call_tool", { rawInput: { server_name: otherServer, tool_name: "Read" } }), true],
  ["an unlisted tool", named(`mcp__${bridgeName}__Write`), false], ["input for an unlisted tool",
    named("mcp_call_tool", { rawInput: { server_name: bridgeName, tool_name: "Write" } }), false],
  ["output of our bridge", named(directName, { rawOutput: "result" }), false],
  ["output", named("exec", { rawOutput: "result" }), true], ["output and no name", { rawOutput: {} }, true],
  ["a file change", named("edit", { content: [textPart(), diff] }), true], ["a file change and no name", { content: [diff] }, true],
  ["a terminal", named("exec", { content: [{ type: "terminal", terminalId: "terminal" }] }), true],
  ["an image", named("read", { content: [{ type: "content", content: { type: "image", data: "" } }] }), true],
  ["a text that is not a string", named("read", { content: [textPart({})] }), true],
  ["content that is not a list", named("read", { content: "failure" }), true],
  ["too many error texts", named("read", { content: Array.from({ length: 9 }, () => textPart()) }), true],
] as const) {
  for (const [kind, status] of [["tool_call_update", "failed"], ["tool_call", "failed"], ["tool_call_update", "cancelled"]] as const) {
    const stopped = blocked || (status === "cancelled" && !clientName(fields));
    it(`${stopped ? "stops on" : "ignores"} a first ${kind} with status ${status} and ${label}`, async t => {
      const { f, client } = await opened(t);
      client.send(update(kind, { ...fields, toolCallId: "other", status }));
      (stopped ? stops : goesOn)(f);
    });
  }
}

for (const call of [named("exec"), named("mcp_call_tool", { name: "exec" })]) {
  it(`does not wait for the input of ${JSON.stringify(call)}`, async t => {
    const { f, client } = await opened(t);
    client.send(report(call));
    stops(f);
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
    if (label === "a built-in name") stops(f);
    else assert.deepEqual([f.failures, f.skips], [[], accepted ? [] : ["permission_refused"]]);
  });
}

for (const [label, call] of [["a client tool", named("mcp_call_tool")], ["a list", named("mcp_list_tools")],
  ["a client tool with a null input", named("mcp_call_tool", { rawInput: null })]] as const) {
  it(`refuses a permission with only the name of ${label} before a report`, async t => {
    const { f, client } = await opened(t);
    client.permission(call);
    assert.deepEqual(client.answer(), selected("no"));
    goesOn(f);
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
    goesOn(f);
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
  goesOn(f);
});

for (const [label, before] of [
  ["no earlier report", []],
  ["an earlier report of only the name", [report(named("mcp_call_tool"))]],
] as const) {
  for (const [name, skips] of [["Read", []], ["Write", ["identity_changed"]]] as const) {
    it(`goes on after a report of ${name} after a permission for Read with ${label}`, async t => {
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
      assert.deepEqual([f.failures, f.uses, f.stopped(), f.skips], [[], [], 0, skips]);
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

for (const [label, call, blocked] of [
  ["a built-in tool", { toolCallId: "new", name: "read" }, true], ["a bridge tool", { ...tool, toolCallId: "new" }, false],
] as const) {
  it(`${blocked ? "stops on" : "ignores"} a report of ${label} between two prompts`, async t => {
    const { f, client } = await answered(t);
    client.send(report(call));
    await tick();
    assert.equal(f.stopped(), blocked ? 1 : 0);
    assert.deepEqual(f.skips, blocked ? [] : ["call_outside_turn"]);
  });
}

it("gives no permission for a new call with the ID of a finished call", async t => {
  const { f, client, next } = await answered(t);
  assert.ok(next().ok);
  await tick();
  client.send(report());
  client.permission(tool);
  assert.deepEqual(client.answer(), selected("no"));
  goesOn(f);
});

it("TP-133: refuses an ID-only request and goes on", async t => {
  const { f, client } = await opened(t);
  client.permission({ toolCallId: "call" });
  assert.deepEqual(client.answer(), selected("no"));
  goesOn(f);
});

it("TP-139: refuses permission before the first prompt", async t => {
  const f = manager(t, { post: [{ id: "permission", method: "session/request_permission",
    params: { sessionId: created.sessionId, toolCall: tool, options: [allowOnce, rejectOnce] } }] });
  assert.ok(f.submit().ok);
  await tick();
  assert.deepEqual(f.client().answer(), selected("no"));
  goesOn(f);
  assert.equal(f.prompts.length, 1);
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

it("tells Devin how to call its tools before the first text", async t => {
  const { f } = await opened(t);
  const [text = ""] = f.prompts, lines = text.split("\n");
  assert.ok(lines.includes("Read"));
  // Devin does not know the direct name. It refused the first call of each pair that the model sent in one reply.
  assert.ok(!text.includes(directName));
  assert.ok(text.includes(`Call each tool with mcp_call_tool. Each call must have server_name "${bridgeName}" and tool_name, for example "Read".`));
  assert.match(text, /First call mcp_list_tools/u);
  assert.match(text, /Send only one tool call in each reply, also if the text below asks for calls together/u);
  assert.ok(text.indexOf("Your own tools for files") < text.indexOf("conversation history"));
  assert.match(devinProfile.conversation.toolGuide(bridgeName, new Set()), /No tool is available/u);
});
