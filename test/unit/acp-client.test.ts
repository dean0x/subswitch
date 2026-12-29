import assert from "node:assert/strict";
import { it } from "node:test";
import { err, ok } from "../../src/result.js";
import { allowOnce, fixture, nameCall, named, rejectOnce, sample, selected, tolerant, update } from "../helpers/acp-client.js";

const allowAlways = { kind: "allow_always", optionId: "always" };
const rejectAlways = { kind: "reject_always", optionId: "never" };

it("refuses a second prompt while the first prompt runs", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  assert.deepEqual(await f.prompt(), err("conversation_busy"));
  f.finish();
  assert.ok((await turn).ok);
});

it("accepts a quiet update between two prompts", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  for (let round = 0; round < 2; round++) {
    const turn = f.prompt();
    f.finish();
    assert.ok((await turn).ok);
    f.send(update("available_commands_update"));
  }
  assert.deepEqual(f.updates, Array.from({ length: 2 }, () => ({ sessionUpdate: "available_commands_update" })));
  assert.equal(f.stopped(), false);
});

for (const when of ["reply", "same read", "during prompt"] as const) {
  it(`stops on a session check fault at ${when} and keeps its detail`, async (t) => {
    const notice = update("current_mode_update", { wrong: true });
    const f = fixture(t, {
      beforeNew: [notice], afterNew: when === "same read" ? [notice] : [],
      profile: { ...sample, checkSession: (kind, frame) =>
        (kind === "reply" ? when === "reply" : frame.wrong === true)
          ? { error: "sample_error", detail: "Safe session detail." } : undefined },
    });
    const opened = await f.open();
    if (when === "during prompt") {
      assert.ok(opened.ok);
      const prompt = f.prompt();
      f.send(notice);
      f.finish();
      assert.deepEqual(await prompt, err("sample_error"));
    } else assert.deepEqual(opened, err("sample_error"));
    assert.deepEqual(f.failures, [{ error: "sample_error", detail: "Safe session detail." }]);
    assert.deepEqual(f.updates, []);
    assert.equal(f.stopped(), true);
  });
}

it("answers an unknown method with -32601 and goes on", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send({ id: "method", method: "sample/unknown" });
  f.finish();
  assert.deepEqual(f.sent.find(({ id }) => id === "method")?.error, { code: -32601, message: "Method not found" });
  assert.ok((await turn).ok);
  assert.deepEqual([f.stopped(), f.skips], [false, ["client_method"]]);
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

it("rejects a non-bridge name even after a report for the same call", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send(nameCall("call"));
  f.permission("permission", [allowOnce, rejectOnce], { name: "native" });
  f.finish();
  assert.ok((await turn).ok);
  assert.deepEqual(f.replies("permission"), [selected("no")]);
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

it("cancels and stops when two permission options have the same id", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("permission", [allowOnce, { ...rejectOnce, optionId: allowOnce.optionId }], named);
  f.finish();
  assert.deepEqual(f.replies("permission"), [{ outcome: { outcome: "cancelled" } }]);
  assert.deepEqual(await turn, err("permission_unanswerable"));
  assert.equal(f.stopped(), true);
});

it("does not accept a picker result outside the permitted candidates", async (t) => {
  const f = fixture(t, { profile: { ...sample,pickAllow: () => "always" } });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("permission", [allowOnce, allowAlways, rejectOnce], named);
  f.finish();
  assert.deepEqual(f.replies("permission"), [selected("no")]);
  assert.ok((await turn).ok);
});

it("rejects an offered tool in a permission request for another session", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.permission("permission", [allowOnce, rejectOnce], named, "call", "other");
  assert.deepEqual(f.replies("permission"), [selected("no")]);
  f.finish();
  assert.ok((await turn).ok);
});

it("uses the verified name of an earlier report for an ID-only request", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send(nameCall("call"));
  f.permission("permission", [allowOnce, rejectOnce]);
  assert.deepEqual(f.replies("permission"), [selected("yes")]);
  f.finish();
  assert.ok((await turn).ok);
});

it("checks permission kinds, excluded IDs and current tool admission for a reported call", async (t) => {
  let admit = true;
  const f = fixture(t, { hooks: { admitPermission: () => admit } });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  for (const id of ["one", "two", "three"]) f.send(nameCall(id));
  f.permission("blocked", [{ ...allowOnce, optionId: "skip" }, rejectOnce], {}, "one");
  f.permission("always", [allowAlways, rejectOnce], {}, "two");
  admit = false;
  f.permission("removed", [allowOnce, rejectOnce], {}, "three");
  for (const id of ["blocked", "always", "removed"]) assert.deepEqual(f.replies(id), [selected("no")]);
  f.finish();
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

it("bounds the number of known call identities in permission requests", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  for (let i = 0; i < 4_096; i++) f.permission(`ask-${i}`, [allowOnce, rejectOnce], named, `call-${i}`);
  assert.equal(f.stopped(), false);
  f.permission("ask-over", [allowOnce, rejectOnce], named, "overflow");
  assert.deepEqual(await turn, err("acp_protocol"));
  assert.deepEqual([f.sources, f.replies("ask-over")], [["identity_limit"], []]);
});

it("refuses an ID-only request for another session even after a report", async (t) => {
  const f = fixture(t);
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send(nameCall("call"));
  f.permission("permission", [allowOnce, rejectOnce], {}, "call", "other");
  assert.deepEqual(f.replies("permission"), [selected("no")]);
  f.finish();
  assert.ok((await turn).ok);
});

it("refuses an ID-only permission before a report at once without a timer", async (t) => {
  const rejected: (string | undefined)[] = [];
  const f = fixture(t, { hooks: { onPermissionRejected: (id) => rejected.push(id) } });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  const timers = [...f.time.timers.keys()];
  f.permission("permission", [allowOnce, rejectOnce]);
  assert.deepEqual(f.replies("permission"), [selected("no")]);
  assert.deepEqual(rejected, ["call"]);
  assert.deepEqual([...f.time.timers.keys()], timers);
  f.send(nameCall("call"));
  assert.deepEqual(f.replies("permission"), [selected("no")]);
  f.finish();
  assert.ok((await turn).ok);
});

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
  const f = fixture(t, { profile: { ...sample, maxTurnBytes: 1_000 }, hooks: { agentBudget: () => budget } });
  assert.deepEqual(await f.open(), err("acp_protocol"));
  assert.equal(f.stopped(), true);
});

it("charges the inherited agent bytes on later prompt frames", async (t) => {
  let budget: { agentBytes: number } | undefined;
  const f = fixture(t, { profile: { ...sample, maxTurnBytes: 1_000 }, hooks: { agentBudget: () => budget } });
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

for (const [source, act] of [
  ["line_form", f => f.stdout.write("not JSON\n")],
  ["reply_id", f => f.send({ id: 99, result: {} })],
  ["reply_form", f => f.send({ id: f.sent.at(-1)?.id })],
  ["update_form", f => f.send({ method: "session/update", params: {} })],
  ["update_session", f => f.send(update("usage_update", {}, "other"))],
  ["client_method_id", f => f.send({ id: {}, method: "sample/unknown" })],
  ["identity_changed", f => { f.send(nameCall("call")); f.send(nameCall("call", { ...named, name: "Write" })); }],
  ["output_error", f => f.stdout.destroy(new Error("sample"))],
  ["line_size", f => { for (let i = 0; i < 5; i++) f.stdout.write("x".repeat(1024 * 1024)); }],
  ["prompt_reply", f => f.send({ id: f.sent.at(-1)?.id, result: {} })],
] as readonly (readonly [string, (f: ReturnType<typeof fixture>) => void])[]) {
  it(`records the source of a protocol stop: ${source}`, async (t) => {
    const f = fixture(t);
    assert.ok((await f.open()).ok);
    const turn = f.prompt();
    act(f);
    assert.deepEqual(await turn, err("acp_protocol"));
    assert.deepEqual(f.sources, [source]);
  });
}

const own = { name: "exec", status: "in_progress" };
const harmless = [
  ["line_form", f => f.stdout.write("not JSON\n")],
  ["reply_id", f => f.send({ id: 99, result: {} })],
  ["update_form", f => f.send({ method: "session/update", params: {} })],
  ["update_form", f => f.send({ method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "call", ...own, status: "failed" } } })],
  ["update_session", f => f.send(update("usage_update", {}, "other"))],
  ["update_session", f => f.send(update("tool_call", { toolCallId: "call", ...named }, "other"))],
  ["client_method", f => f.send({ id: "method", method: "sample/unknown" })],
  ["client_method_id", f => f.send({ id: {}, method: "sample/unknown" })],
  ["identity_changed", f => { f.send(nameCall("call")); f.send(nameCall("call", { ...named, name: "Write" })); }],
] as readonly (readonly [string, (f: ReturnType<typeof fixture>) => void])[];
for (const [index, [source, act]] of harmless.entries()) {
  it(`a tolerant profile records ${source} and goes on (${index})`, async (t) => {
    const f = fixture(t, { profile: tolerant });
    assert.ok((await f.open()).ok);
    const turn = f.prompt();
    act(f);
    f.finish();
    assert.ok((await turn).ok);
    assert.deepEqual([f.skips, f.sources, f.stopped()], [[source], [], false]);
  });
}

for (const [source, act] of [
  ["update_form", f => f.send({ method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "call", ...own } } })],
  ["update_form", f => f.send({ method: "session/update", params: { sessionId: "sample-session", update: { toolCallId: "call", ...own } } })],
  ["update_session", f => f.send(update("tool_call_update", { toolCallId: "call", ...own }, "other"))],
  ["line_form", f => f.stdout.write('{"method":"session/update","params":{"update":{"sessionUpdate":"tool_call"\n')],
  ["line_form", f => f.stdout.write('[{"jsonrpc":"2.0","id":1,"method":"terminal/create"}]\n')],
] as readonly (readonly [string, (f: ReturnType<typeof fixture>) => void])[]) {
  it(`a tolerant profile stops at ${source} if a tool of the agent can run`, async (t) => {
    const f = fixture(t, { profile: tolerant });
    assert.ok((await f.open()).ok);
    const turn = f.prompt();
    act(f);
    assert.equal((await turn).ok, false);
    assert.deepEqual([f.sources, f.skips, f.stopped()], [[source], [], true]);
  });
}

for (const [fields, stops] of [[own, true], [{ ...own, status: "failed" }, false], [named, false]] as const) {
  it(`a tolerant profile ${stops ? "stops at" : "ignores"} a report before the prompt: ${JSON.stringify(fields)}`, async (t) => {
    const f = fixture(t, { profile: tolerant, afterNew: [update("tool_call_update", { toolCallId: "call", ...fields })] });
    await f.open();
    assert.deepEqual([f.failures.map(({ error }) => error), f.skips], stops ? [["builtin_tool_blocked"], []] : [[], ["update_before_prompt"]]);
  });
}

it("a tolerant profile gives no permission for an ID that changed its tool", async (t) => {
  const f = fixture(t, { profile: tolerant, hooks: { admitPermission: () => true } });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send(nameCall("call"));
  f.send(nameCall("call", { ...named, name: "Write" }));
  f.send(nameCall("call"));
  f.permission("ask", [allowOnce, rejectOnce], named);
  assert.deepEqual(f.replies("ask"), [selected("no")]);
  f.finish();
  assert.ok((await turn).ok);
});

const signIn = { methodId: "cached_token", _meta: { headless: true } };
const signsIn = { ...sample, authenticate: signIn };
const methods = (f: ReturnType<typeof fixture>) => f.sent.map(({ method }) => method);

it("ends the chat at a report of a hosted tool in a channel of the agent's own", async (t) => {
  const f = fixture(t, { profile: tolerant });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send({ method: "sample/activity", params: { sessionUpdate: "tool_call", toolCallId: "hosted", name: "web_search" } });
  f.finish();
  assert.deepEqual(await turn, err("builtin_tool_blocked"));
  assert.deepEqual(methods(f), ["initialize", "session/new", "session/prompt"]);
  assert.deepEqual([f.sources, f.stopped()], [["client_method"], true]);
});

it("sends the fixed sign-in parameters between initialize and session/new", async (t) => {
  const f = fixture(t, { profile: signsIn });
  assert.ok((await f.open()).ok);
  assert.deepEqual(methods(f), ["initialize", "authenticate", "session/new"]);
  assert.deepEqual(f.sent[1]?.params, signIn);
});

it("opens no session and tries no other sign-in after a refused sign-in", async (t) => {
  const f = fixture(t, { profile: signsIn, peerErrorAt: "authenticate" });
  assert.deepEqual(await f.open(), err("sample_error"));
  assert.deepEqual(methods(f), ["initialize", "authenticate"]);
  assert.equal(f.stopped(), true);
});

it("covers the sign-in with the start time limit", async (t) => {
  const f = fixture(t, { profile: signsIn, silentAt: "authenticate" });
  const opened = f.open();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(methods(f).at(-1), "authenticate");
  f.time.tick(1_000);
  assert.deepEqual(await opened, err("start_timeout"));
  assert.deepEqual(methods(f), ["initialize", "authenticate"]);
});

it("checks the reply to the model request as its own kind", async (t) => {
  const kinds: string[] = [];
  const f = fixture(t, { profile: { ...sample, selectModel: true, checkSession: (kind) => { kinds.push(kind); return undefined; } } });
  assert.ok((await f.open()).ok);
  assert.deepEqual(kinds, ["reply", "model_reply"]);
});

it("stops the start on a fault in the reply to the model request and keeps its detail", async (t) => {
  const f = fixture(t, { profile: { ...sample, selectModel: true, checkSession: (kind) =>
    kind === "model_reply" ? { error: "sample_error", detail: "Safe session detail." } : undefined } });
  assert.deepEqual(await f.open(), err("sample_error"));
  assert.deepEqual(f.failures, [{ error: "sample_error", detail: "Safe session detail." }]);
  assert.deepEqual([f.sources, f.stopped()], [["session_options"], true]);
});

it("tells the session check which update is not proven to be of this session", async (t) => {
  const seen: [unknown, boolean | undefined][] = [];
  const f = fixture(t, { profile: { ...tolerant, checkSession: (kind, frame, _model, foreign) => {
    if (kind === "update") seen.push([frame.sessionUpdate, foreign]);
    return undefined;
  } } });
  assert.ok((await f.open()).ok);
  f.send(update("available_commands_update"));
  f.send(update("agent_message_chunk"));
  f.send(update("usage_update", {}, "second"));
  const turn = f.prompt();
  f.finish();
  assert.ok((await turn).ok);
  assert.deepEqual(seen, [["available_commands_update", undefined], ["agent_message_chunk", undefined], ["usage_update", true]]);
});

it("takes the usage of the prompt reply from the place that the profile names", async (t) => {
  const f = fixture(t, { profile: { ...sample, promptUsage: (reply, model) => ({ ...reply.extra as object, model }) } });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send({ id: f.sent.findLast(({ method }) => method === "session/prompt")?.id,
    result: { stopReason: "end_turn", usage: { inputTokens: 9 }, extra: { inputTokens: 1 } } });
  assert.deepEqual(await turn, ok({ stopReason: "end_turn", usage: { inputTokens: 1, model: "sample-model" } }));
});

it("keeps the usage field of the reply when the profile finds no usage", async (t) => {
  const f = fixture(t, { profile: { ...sample, promptUsage: () => undefined } });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send({ id: f.sent.findLast(({ method }) => method === "session/prompt")?.id,
    result: { stopReason: "end_turn", usage: { inputTokens: 9 } } });
  assert.deepEqual(await turn, ok({ stopReason: "end_turn", usage: { inputTokens: 9 } }));
});
