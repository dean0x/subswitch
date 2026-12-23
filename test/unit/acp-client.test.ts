import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { createAcpClient, type AcpClientDeps, type AcpClock } from "../../src/acp-client.js";
import type { AcpProfile } from "../../src/acp-profile.js";
import type { CliProcess } from "../../src/cli-process.js";
import { object } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";

const sessionId = "sample-session";
const server = { type: "http", name: "ssabcdefghijklmnop", url: "http://127.0.0.1:4020/bridge", headers: [] } as const;
const sample: AcpProfile<"sample_error"> = {
  selectModel: false,
  bridgeTool: (call, bridge) => call?.server === bridge && typeof call.name === "string" ? call.name : undefined,
  admitPermission: (tool, _id, tools) => tools()?.has(tool) === true,
  pendingIdentity: (call) => typeof call.name !== "string",
  maxTurnBytes: 8 * 1024 * 1024,
  neverSelect: new Set(["skip"]),
  pickAllow: (candidates) => candidates.length === 1 ? candidates[0] : undefined,
  clientMethod: (method) => method === "sample/elicit" ? "decline" : "stop",
  peerError: () => "sample_error",
  failureDetail: (error) => error === "sample_error" ? "Safe sample detail." : undefined,
  transportEnd: "process_exited",
};

const fakeClock = () => {
  let now = 0;
  const timers = new Map<() => void, number>();
  const clock: AcpClock = {
    now: () => now,
    schedule: (callback, ms) => {
      timers.set(callback, now + ms);
      return () => { timers.delete(callback); };
    },
  };
  return { clock, timers, tick: (ms: number) => {
    now += ms;
    for (const [callback, due] of [...timers]) {
      if (due > now || !timers.delete(callback)) continue;
      callback();
    }
  } };
};

const update = (sessionUpdate: string, fields: object = {}, id = sessionId) =>
  ({ method: "session/update", params: { sessionId: id, update: { sessionUpdate, ...fields } } });
const wire = (frame: object) => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n";
const named = { name: "Read", server: server.name };
const nameCall = (toolCallId: string, fields: object = named) => update("tool_call_update", { toolCallId, ...fields });
const allowOnce = { kind: "allow_once", optionId: "yes" };
const rejectOnce = { kind: "reject_once", optionId: "no" };
const allowAlways = { kind: "allow_always", optionId: "always" };
const rejectAlways = { kind: "reject_always", optionId: "never" };
const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
const cancelled = { outcome: { outcome: "cancelled" } };

const fixture = (t: TestContext, { profile, beforeNew, afterNew, peerErrorAt, hooks }: {
  profile?: Partial<AcpProfile<"sample_error">>;
  beforeNew?: readonly object[];
  afterNew?: readonly object[];
  peerErrorAt?: string;
  hooks?: Partial<Pick<AcpClientDeps<"sample_error">, "admitPermission" | "onPermissionRejected" | "agentBudget">>;
} = {}) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: Record<string, unknown>[] = [];
  const failures: { error: string; detail: string | undefined }[] = [];
  const updates: unknown[] = [];
  const tools = new Set(["Read"]);
  const time = fakeClock();
  let stopped = false;
  let resolveExit: (result: Awaited<CliProcess<"sample_error">["exited"]>) => void = () => {};
  const exited: CliProcess<"sample_error">["exited"] = new Promise((resolve) => { resolveExit = resolve; });
  const exit = () => resolveExit(ok({ code: 0, signal: null }));
  const child: CliProcess<"sample_error"> = { stdin, stdout, stderr: Promise.resolve(ok(Buffer.alloc(0))), exited,
    killGroup: () => { stopped = true; } };
  t.after(() => { stdin.destroy(); stdout.destroy(); });
  const send = (frame: object) => stdout.write(wire(frame));
  stdin.on("data", (chunk: Buffer) => {
    const frame = object(JSON.parse(chunk.toString()));
    if (frame === undefined) return;
    sent.push(frame);
    if (frame.method === peerErrorAt && peerErrorAt !== undefined) {
      send({ id: frame.id, error: { code: -32000, message: "Private sample detail." } });
    } else if (frame.method === "initialize") {
      send({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    } else if (frame.method === "session/new") {
      stdout.write([...(beforeNew ?? []), { id: frame.id, result: { sessionId } }, ...(afterNew ?? [])].map(wire).join(""));
    }
  });
  const acp = createAcpClient(child, { ...sample, ...profile }, {
    bridgeName: server.name, clock: time.clock, tools: () => tools, onUpdate: (value) => updates.push(value),
    onFailure: (error, detail) => failures.push({ error, detail }), onPermissionRejected: () => {}, ...hooks,
  });
  const open = () => acp.open({ cwd: "/sample", server, model: "sample-model", timeoutMs: 1_000 });
  const prompt = () => acp.prompt([], 10_000);
  const finish = () => send({ id: sent.findLast(({ method }) => method === "session/prompt")?.id, result: { stopReason: "end_turn" } });
  const permission = (id: string, options: readonly object[], call: object = {}, toolCallId = "call", session = sessionId) =>
    send({ id, method: "session/request_permission", params: { sessionId: session, options, toolCall: { toolCallId, ...call } } });
  const replies = (id: string) => sent.filter((frame) => frame.id === id).map((frame) => frame.result);
  return { acp, stdin, stdout, sent, failures, updates, tools, time, exit, stopped: () => stopped,
    send, open, prompt, finish, permission, replies };
};

const quiet = ["available_commands_update", "current_mode_update", "config_option_update", "session_info_update", "usage_update"];

it("accepts quiet updates across session/new and between prompts with no model request", async (t) => {
  const updates = quiet.map((kind) => update(kind));
  const f = fixture(t, { beforeNew: updates, afterNew: updates });
  assert.deepEqual(await f.open(), ok(undefined));
  assert.deepEqual(f.sent.map(({ method }) => method), ["initialize", "session/new"]);
  assert.deepEqual(f.sent[1]?.params, { cwd: "/sample", mcpServers: [server] });
  let turn = f.prompt();
  f.finish();
  assert.ok((await turn).ok);
  for (const frame of updates) f.send(frame);
  turn = f.prompt();
  f.finish();
  assert.ok((await turn).ok);
  assert.deepEqual(f.updates, quiet.map((sessionUpdate) => ({ sessionUpdate })));
  assert.equal(f.stopped(), false);
});

for (const [kind, error] of [["agent_message_chunk", "acp_protocol"], ["tool_call", "builtin_tool_blocked"],
  ["tool_call_update", "builtin_tool_blocked"]] as const) {
  it(`stops on ${kind} before the first prompt`, async (t) => {
    const f = fixture(t, { afterNew: [update(kind)] });
    await f.open();
    assert.equal(f.stopped(), true);
    assert.deepEqual(await f.prompt(), err(error));
  });
}

it("stops when an early update disagrees with the session reply", async (t) => {
  const f = fixture(t, { beforeNew: [update("usage_update", {}, "other")] });
  assert.deepEqual(await f.open(), err("acp_protocol"));
  assert.equal(f.stopped(), true);
});

it("stops on an update for a different session during a prompt", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send(update("usage_update", {}, "other"));
  f.finish();
  assert.deepEqual(await turn, err("acp_protocol"));
  assert.equal(f.stopped(), true);
});

it("refuses a second prompt while the first prompt runs", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  assert.deepEqual(await f.prompt(), err("conversation_busy"));
  f.finish();
  assert.ok((await turn).ok);
});

for (const [label, bytes, maxTurnBytes] of [
  ["a line over 4 MiB", Buffer.alloc(4 * 1024 * 1024 + 1, 0x20), sample.maxTurnBytes],
  ["a turn over the profile limit", Buffer.from(wire(update("usage_update", { sample: "x".repeat(200) })).repeat(2)), 512],
  ["a malformed frame", Buffer.from("{\n"), sample.maxTurnBytes],
] as const) {
  it(`stops on ${label}`, async (t) => {
    const f = fixture(t, { profile: { maxTurnBytes } });
    assert.ok((await f.open()).ok);
    const turn = f.prompt();
    f.stdout.write(bytes);
    const stoppedAtInput = f.stopped();
    f.finish();
    assert.equal(stoppedAtInput, true);
    assert.deepEqual(await turn, err("acp_protocol"));
    assert.deepEqual(f.updates, []);
  });
}

it("carries the mapped error and its safe detail", async (t) => {
  const f = fixture(t, { peerErrorAt: "session/new" });
  assert.deepEqual(await f.open(), err("sample_error"));
  assert.deepEqual(f.failures, [{ error: "sample_error", detail: "Safe sample detail." }]);
});

it("answers an unknown method with -32601 and stops", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send({ id: "method", method: "sample/unknown" });
  f.finish();
  assert.deepEqual(f.sent.find(({ id }) => id === "method")?.error, { code: -32601, message: "Method not found" });
  assert.deepEqual(await turn, err("acp_protocol"));
  assert.equal(f.stopped(), true);
});

it("declines a profile-selected client method without serving it", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  f.send({ id: "ask", method: "sample/elicit" });
  assert.deepEqual(f.replies("ask"), [{ action: "decline" }]);
  assert.equal(f.stopped(), false);
});

for (const where of ["stdout", "stdin"] as const) {
  it(`reports process_exited when ${where} closes early`, async (t) => {
    const f = fixture(t);
    assert.ok((await f.open()).ok);
    if (where === "stdin") f.stdin.destroy();
    const turn = f.prompt();
    if (where === "stdout") { f.stdout.end(); await new Promise<void>((resolve) => f.stdout.once("end", resolve)); }
    if (!f.stopped()) f.exit();
    assert.deepEqual(await turn, err("process_exited"));
    assert.equal(f.stopped(), true);
  });
}

it("stops on stdin close even when there is no pending write", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  const closed = new Promise<void>((resolve) => f.stdin.once("close", resolve));
  f.stdin.destroy();
  await closed;
  const stoppedAtClose = f.stopped();
  f.finish();
  assert.equal(stoppedAtClose, true);
  assert.deepEqual(await turn, err("process_exited"));
});

it("selects reject_once for a non-bridge name and never uses a cached name instead", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send(nameCall("call"));
  f.permission("permission", [allowOnce, rejectOnce], { name: "native" });
  f.finish();
  assert.ok((await turn).ok);
  assert.deepEqual(f.replies("permission"), [selected("no")]);
});

it("cancels and stops when a rejected call has only reject_always", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("permission", [rejectAlways], { name: "native" });
  f.finish();
  assert.deepEqual(f.replies("permission"), [cancelled]);
  assert.deepEqual(await turn, err("permission_unanswerable"));
  assert.equal(f.stopped(), true);
});

for (const [label, choices, call, answer] of [
  ["drops a blocked allow id", [{ ...allowOnce, optionId: "skip" }, allowOnce, rejectOnce], named, selected("yes")],
  ["drops a blocked reject id", [{ ...rejectOnce, optionId: "skip" }, rejectOnce], { name: "native" }, selected("no")],
  ["drops blocked ids before duplicate checks", [{ ...allowOnce, optionId: "skip" }, { ...rejectOnce, optionId: "skip" }, allowOnce], named, selected("yes")],
  ["passes only allow_once to the strict picker", [allowAlways, rejectAlways, allowOnce, rejectOnce], named, selected("yes")],
  ["never grants allow_always", [allowAlways, rejectOnce], named, selected("no")],
  ["refuses two allow_once candidates with the strict picker", [allowOnce, { ...allowOnce, optionId: "other" }, rejectOnce], named, selected("no")],
] as const) {
  it(label, async (t) => {
    const f = fixture(t);
    assert.ok((await f.open()).ok);
    const turn = f.prompt();
    f.permission("permission", choices, call);
    f.finish();
    assert.deepEqual(f.replies("permission"), [answer]);
    assert.ok((await turn).ok);
  });
}

it("waits for a matching call id and then selects allow_once", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("permission", [allowOnce, rejectOnce]);
  f.send(nameCall("unrelated"));
  f.time.tick(1_999);
  assert.deepEqual(f.replies("permission"), []);
  f.send(nameCall("call"));
  f.time.tick(1);
  assert.deepEqual(f.replies("permission"), [selected("yes")]);
  assert.equal(f.time.timers.size, 1);
  f.finish();
  assert.ok((await turn).ok);
});

it("uses the verified name of an earlier update only for an unnamed call", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send(nameCall("call"));
  f.permission("permission", [allowOnce, rejectOnce]);
  assert.deepEqual(f.replies("permission"), [selected("yes")]);
  f.finish();
  assert.ok((await turn).ok);
});

it("rechecks permission kinds, excluded ids and current tool admission after a wait", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("blocked", [{ ...allowOnce, optionId: "skip" }, rejectOnce], {}, "one");
  f.permission("always", [allowAlways, rejectOnce], {}, "two");
  f.permission("removed", [allowOnce, rejectOnce], {}, "three");
  f.send(nameCall("one"));
  f.send(nameCall("two"));
  f.tools.clear();
  f.send(nameCall("three"));
  f.finish();
  assert.ok((await turn).ok);
  assert.deepEqual([f.replies("blocked"), f.replies("always"), f.replies("removed")], [[selected("no")], [selected("no")], [selected("no")]]);
});

it("does not accept a picker result outside the permitted candidates", async (t) => {
  const f = fixture(t, { profile: { pickAllow: () => "always" } });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("permission", [allowOnce, allowAlways, rejectOnce], named);
  f.finish();
  assert.deepEqual(f.replies("permission"), [selected("no")]);
  assert.ok((await turn).ok);
});

it("stops on an inconsistent name for a known call id", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send(nameCall("call"));
  f.send(nameCall("call", { ...named, name: "Write" }));
  f.finish();
  assert.deepEqual(await turn, err("acp_protocol"));
  assert.equal(f.stopped(), true);
});

it("bounds the number of known call identities", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  for (let i = 0; i < 4_096; i++) f.send(nameCall(`call-${i}`));
  assert.equal(f.stopped(), false);
  f.send(nameCall("overflow"));
  f.finish();
  assert.deepEqual(await turn, err("acp_protocol"));
  assert.equal(f.stopped(), true);
});

it("never waits on a permission request for another session", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("permission", [allowOnce, rejectOnce], {}, "call", "other");
  assert.deepEqual(f.replies("permission"), [selected("no")]);
  f.finish();
  assert.ok((await turn).ok);
});

it("stops when the tool name is absent at 2 seconds", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("permission", [allowOnce, rejectOnce]);
  f.time.tick(2_000);
  f.send(nameCall("call"));
  f.finish();
  assert.deepEqual(f.replies("permission"), [selected("no")]);
  assert.deepEqual(await turn, err("builtin_tool_blocked"));
  assert.equal(f.stopped(), true);
});

it("waits for at most 32 permission requests and stops at the next one", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  for (let i = 0; i < 32; i++) f.permission(`permission-${i}`, [allowOnce, rejectOnce], {}, `call-${i}`);
  assert.equal(f.time.timers.size, 33);
  assert.equal(f.stopped(), false);
  f.permission("overflow", [allowOnce, rejectOnce]);
  f.finish();
  assert.deepEqual(f.replies("overflow"), [cancelled]);
  assert.deepEqual(await turn, err("permission_unanswerable"));
  assert.equal(f.stopped(), true);
  assert.equal(f.time.timers.size, 0);
});

it("stops on a duplicate id with a permission request still waiting", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("duplicate", [allowOnce, rejectOnce]);
  f.permission("duplicate", [allowOnce, rejectOnce], named);
  f.finish();
  assert.deepEqual(f.replies("duplicate"), []);
  assert.deepEqual(await turn, err("acp_protocol"));
  assert.equal(f.stopped(), true);
});

for (const end of ["cancel", "process exit", "prompt end"] as const) {
  it(`clears waiting permission requests and timers on ${end}`, async (t) => {
    const f = fixture(t);
    assert.ok((await f.open()).ok);
    const turn = f.prompt();
    f.permission("first", [allowOnce, rejectOnce]);
    f.permission("second", [allowOnce, rejectOnce], {}, "another");
    assert.equal(f.time.timers.size, 3);
    if (end === "cancel") {
      assert.deepEqual(f.acp.cancel(), ok(undefined));
      assert.equal(f.time.timers.size, 1);
      assert.deepEqual([f.replies("first"), f.replies("second")], [[cancelled], [cancelled]]);
    }
    if (end === "process exit") { f.exit(); await Promise.resolve(); }
    if (end === "prompt end" || end === "cancel") f.finish();
    await turn;
    assert.equal(f.time.timers.size, 0);
    f.send(nameCall("call"));
    f.time.tick(2_000);
    const expected = end === "cancel" ? [cancelled] : [];
    assert.deepEqual(f.replies("first"), expected);
    assert.deepEqual(f.replies("second"), expected);
  });
}

it("rejects a late permission before it reports the reason to the conversation", async (t) => {
  const reasons: { id?: string; reason?: string }[] = [];
  const f = fixture(t, { hooks: {
    admitPermission: (_tool, id) => id === "held" ? true : "late_tool_call",
    onPermissionRejected: (id, reason) => {
      assert.deepEqual(f.replies("late"), [selected("no")]);
      reasons.push({ ...(id === undefined ? {} : { id }), ...(reason === undefined ? {} : { reason }) });
    },
  } });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("held", [allowOnce, rejectOnce], named, "held");
  f.permission("late", [allowOnce, rejectOnce], named, "late");
  assert.deepEqual(f.replies("held"), [selected("yes")]);
  assert.deepEqual(reasons, [{ id: "late", reason: "late_tool_call" }]);
  f.finish();
  assert.ok((await turn).ok);
});

it("charges the inherited agent bytes during the replacement start", async (t) => {
  const budget = { agentBytes: 980 };
  const f = fixture(t, { profile: { maxTurnBytes: 1_000 }, hooks: { agentBudget: () => budget } });
  assert.deepEqual(await f.open(), err("acp_protocol"));
  assert.equal(f.stopped(), true);
});

it("charges the inherited agent bytes on later prompt frames", async (t) => {
  let budget: { agentBytes: number } | undefined;
  const f = fixture(t, { profile: { maxTurnBytes: 1_000 }, hooks: { agentBudget: () => budget } });
  assert.ok((await f.open()).ok);
  budget = { agentBytes: 100 };
  const turn = f.prompt();
  f.send(update("usage_update", { pad: "x".repeat(700) }));
  assert.equal(f.updates.length, 1);
  assert.ok(budget.agentBytes > 800);
  f.send(update("usage_update"));
  assert.equal(f.stopped(), true);
  assert.deepEqual(await turn, err("acp_protocol"));
});
