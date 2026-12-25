import assert from "node:assert/strict";
import { test } from "node:test";
import { CURSOR_MODEL_ERRORS, CURSOR_SESSION_ERRORS } from "../../src/cursor-errors.js";
import { err } from "../../src/result.js";
import { createFakeHost, settle } from "../helpers/cursor-fake-host.js";
import {
  END, errorBody, fault, fixture, follow, issue, messageOf, model, request, resultFor, say, system, textBlock, until, user,
  type CursorRelay,
} from "../helpers/cursor-leg-fixture.js";
import { toolCall } from "../helpers/cursor-session-rig.js";

const PAID = "cursor:claude-opus-5-5-high";
type Row = { readonly status: number; readonly type: string; readonly text: string };
const refused = (response: Response, { status, type, text }: Row) => issue(response, status, type, text);
const callAlpha = toolCall(1, 1, {}, "alpha");
const outcomes = async (relay: CursorRelay) => (await relay.usage()).map(({ outcome }) => outcome);

/** A run that waits for the result of one call. `next` is the request with that result. */
const holdOne = async (relay: CursorRelay, prompt = "hold", fields: object = {}) => {
  const body = { ...request(prompt), ...fields };
  const { message, chat } = await relay.hold(body, callAlpha);
  return { body, message, chat, call: message.content[0] ?? {}, next: follow(body, message, [resultFor(message.content[0] ?? {}, "R")]) };
};
/** The prompt has the system text first and then the full history. */
const isRestart = (prompt: string | undefined, lines: number): void => {
  const rows = (prompt ?? "").split("\n").slice(1).map((line): unknown => JSON.parse(line));
  assert.deepEqual([rows[0], rows.length], [{ role: "system", type: "text", text: system }, lines]);
};

for (const [label, resultsFor] of [
  ["an unknown id", (id: string) => [resultFor({ id }, "A"), resultFor({ id: `toolu_${"0".repeat(32)}` }, "B")]],
  ["a duplicate id", (id: string) => [resultFor({ id }, "A"), resultFor({ id }, "B")]],
  ["an absent id", (id: string) => [resultFor({ id }, "A")]],
] as const) {
  test(`refuses tool results with ${label}, ends the run, and gives no result to the model`, async (t) => {
    const relay = await fixture(t, { cursor: { maxConcurrentRuns: 1 } });
    const first = request("pair");
    const { message } = await relay.hold(first, callAlpha, toolCall(2, 1, {}, "beta"));
    const wrong = follow(first, message, resultsFor(message.content[0]?.id ?? ""));
    await refused(await relay.post(wrong), CURSOR_SESSION_ERRORS.tool_results_mismatch);
    await until("the cancel", () => relay.count("cancel") === 1);
    await settle();
    assert.equal(relay.count("answer"), 0);
    assert.equal((await relay.run(request("next"), say("next"), END)).status, 200);
    assert.deepEqual([relay.count("cancel"), await outcomes(relay)], [1, ["error", "end_turn"]]);
  });
}

test("gives a result to the held call after Claude Code adds a default value to the call in its history", async (t) => {
  const relay = await fixture(t);
  const body = request("edit");
  const { message } = await relay.hold(body, toolCall(1, 1, { old_string: "a", new_string: "b" }, "alpha"));
  const [call] = message.content;
  assert.ok(call !== undefined);
  const changed = { ...call, input: { replace_all: false, old_string: "a", new_string: "b" } };
  const reply = relay.post(follow(body, { content: [changed] }, [resultFor(call, "R")]));
  await until("the answer", () => relay.count("answer") === 1);
  await relay.emit(relay.commands("send")[0]?.chat ?? 0, say("done"), END);
  assert.equal((await reply).status, 200);
  assert.deepEqual([relay.count("send"), relay.count("cancel")], [1, 0]);
});

test("refuses a tool result over 1 MiB locally, with no message to the host", async (t) => {
  const relay = await fixture(t);
  const { body, message, call } = await holdOne(relay);
  const response = await relay.post(follow(body, message, [resultFor(call, "x".repeat(1024 * 1024 + 1))]));
  await refused(response, CURSOR_SESSION_ERRORS.tool_result_too_large);
  assert.equal(relay.count("answer"), 0);
});

test("ends a held paid run one time when its result comes after paid models went off", async (t) => {
  const relay = await fixture(t, { cursor: { allowPaidModels: true, maxConcurrentRuns: 1 } });
  const { next } = await holdOne(relay, "paid", { model: PAID });
  relay.reload({ maxConcurrentRuns: 1 });
  for (let i = 0; i < 2; i++) {
    await refused(await relay.post(next), CURSOR_MODEL_ERRORS.not_in_pool);
    await settle();
  }
  assert.equal(CURSOR_MODEL_ERRORS.not_in_pool.status, 400);
  assert.deepEqual([relay.count("cancel"), relay.count("answer")], [1, 0]);
  // The one slot is free, so this request evicts nothing.
  assert.equal((await relay.run(request("included"), say("ok"), END)).status, 200);
  assert.equal(relay.count("cancel"), 1);
  assert.deepEqual((await relay.usage()).map((row) => [row.model, row.outcome]),
    [["claude-opus-5-5-high", "stopped"], ["composer-2.5", "end_turn"]]);
});

test("gives a lower output cap to the next reply of a held run", async (t) => {
  const relay = await fixture(t, { cursor: { maxRunOutputTokens: 100 } });
  const { next } = await holdOne(relay);
  relay.reload({ maxRunOutputTokens: 2 });
  const reply = await messageOf(await relay.resume(next, say("0123456789")));
  assert.deepEqual([reply.stop_reason, reply.content], ["max_tokens", [textBlock("01234567")]]);
  assert.deepEqual([relay.count("cancel"), await outcomes(relay)], [1, ["max_tokens"]]);
});

test("does not change a token count below the cap, and starts nothing for a wrong one", async (t) => {
  const relay = await fixture(t, { cursor: { maxRunOutputTokens: 100 } });
  for (const max_tokens of ["1000", 1.5, -1, null]) {
    await refused(await relay.post({ ...request("wrong"), max_tokens }), CURSOR_SESSION_ERRORS.invalid_request);
  }
  assert.equal(relay.hosts.length, 0);
  const reply = await messageOf(await relay.run({ ...request("low"), max_tokens: 1 }, say("0123456789")));
  assert.deepEqual([reply.stop_reason, reply.content], ["max_tokens", [textBlock("0123")]]);
});

for (const [label, cursor] of [
  ["maxConcurrentRuns at 1", { maxConcurrentRuns: 1 }],
  ["maxConversations and maxConcurrentRuns at 1", { maxConversations: 1, maxConcurrentRuns: 1 }],
] as const) {
  test(`stops the oldest held run for a new request with ${label}`, async (t) => {
    const relay = await fixture(t, { cursor });
    const { next, chat } = await holdOne(relay, "oldest");
    assert.deepEqual((await messageOf(await relay.run(request("new"), say("new"), END))).content, [textBlock("new")]);
    assert.deepEqual(relay.commands("cancel").map((command) => command.chat), [chat]);
    // The late result is not lost. It goes to a new chat with the full history.
    assert.deepEqual((await messageOf(await relay.run(next, say("again"), END))).content, [textBlock("again")]);
    isRestart(relay.prompts()[2], 4);
    assert.deepEqual(await outcomes(relay), ["stopped", "end_turn", "end_turn"]);
  });
}

test("removes the oldest idle chat for a new request with maxConversations at 1, but not a held run", async (t) => {
  const relay = await fixture(t, { cursor: { maxConversations: 1 } });
  const { chat } = await relay.start(request("idle"), say("idle"), END);
  const { next } = await holdOne(relay, "new");
  assert.deepEqual(relay.commands("close").map((command) => command.chat), [chat]);
  await refused(await relay.post(request("other")), CURSOR_SESSION_ERRORS.conversation_cap);
  assert.deepEqual((await messageOf(await relay.resume(next, say("resumed"), END))).content, [textBlock("resumed")]);
});

test("stops a held run at conversationIdleMs below 30 minutes, and continues its result in a new chat", async (t) => {
  const relay = await fixture(t, { cursor: { conversationIdleMs: 60_000, maxConcurrentRuns: 1 } });
  const { next } = await holdOne(relay);
  await relay.fake.advance(59_000);
  assert.equal(relay.count("cancel"), 0);
  await relay.fake.advance(1_000);
  assert.equal(relay.count("cancel"), 1);
  assert.deepEqual((await messageOf(await relay.run(next, say("again"), END))).content, [textBlock("again")]);
  isRestart(relay.prompts()[1], 4);
});

test("keeps a held run for 11 minutes with a request limit of 10 minutes", async (t) => {
  const relay = await fixture(t, { cursor: { requestTimeoutMs: 600_000 } });
  const { next } = await holdOne(relay);
  await relay.fake.advance(660_000);
  assert.deepEqual((await messageOf(await relay.resume(next, say("resumed"), END))).content, [textBlock("resumed")]);
  assert.deepEqual([relay.count("cancel"), relay.count("create")], [0, 1]);
});

test("continues a tool result after a relay restart in a new chat with the full history", async (t) => {
  const before = await fixture(t);
  const { next, message } = await holdOne(before);
  await before.handler.close?.();
  const relay = await fixture(t);
  assert.deepEqual((await messageOf(await relay.run(next, say("again"), END))).content, [textBlock("again")]);
  isRestart(relay.prompts()[0], 4);
  assert.ok(relay.prompts()[0]?.includes(`"id":${JSON.stringify(message.content[0]?.id)}`));
  assert.equal(relay.count("answer"), 0);
});

test("refuses a changed system text for a held run and for the next turn", async (t) => {
  const relay = await fixture(t);
  const { next } = await holdOne(relay);
  await refused(await relay.post({ ...next, system: "Changed." }), CURSOR_SESSION_ERRORS.system_text_changed);
  assert.equal(relay.count("answer"), 0);
  const first = request("turn");
  const answer = await messageOf(await relay.run(first, say("answer"), END));
  await refused(await relay.post({ ...follow(first, answer, "next"), system: "Changed." }), CURSOR_SESSION_ERRORS.system_text_changed);
  assert.equal(relay.count("send"), 2);
});

test("answers a request that is equal to a refused one from memory for 60 s, in both reply forms", async (t) => {
  const relay = await fixture(t);
  const row = CURSOR_SESSION_ERRORS.provider_refused;
  await refused(await relay.run(request("refused"), fault("provider_refusal")), row);
  for (const stream of [false, true]) await refused(await relay.post({ ...request("refused"), stream }), row);
  assert.equal(relay.count("send"), 1);
  await relay.fake.advance(60_000);
  assert.equal((await relay.run(request("refused"), say("ok"), END)).status, 200);
});

test("gives a refusal after the stream head as an SSE error event", async (t) => {
  const relay = await fixture(t);
  const response = await relay.run({ ...request("refused"), stream: true }, say("visible"), fault("provider_refusal"));
  assert.equal(response.status, 200);
  const { type, text } = CURSOR_SESSION_ERRORS.provider_refused;
  assert.ok((await response.text()).includes(`event: error\ndata: ${JSON.stringify(errorBody(type, text))}`));
});

for (const authFallbacks of [undefined, { [model]: { claudeModel: "opus" } }]) {
  const label = authFallbacks === undefined ? "without" : "with";
  for (const [code, fake] of [
    ["signed_out", () => createFakeHost({ auth: () => err("signed_out") })],
    ["key_refused", () => createFakeHost({ auth: () => err("key_refused") })],
    ["sdk_missing", () => createFakeHost({ prepare: async () => err("sdk_missing") })],
  ] as const) {
    test(`keeps ${code} local ${label} a fallback row`, async (t) => {
      const relay = await fixture(t, authFallbacks === undefined ? {} : { authFallbacks }, fake());
      for (const stream of [false, true]) await refused(await relay.post({ ...request("local"), stream }), CURSOR_SESSION_ERRORS[code]);
      assert.deepEqual([relay.upstream.requests.length, relay.fake.children.length], [0, 0]);
    });
  }
  test(`keeps a key that Cursor refused during a run local ${label} a fallback row`, async (t) => {
    const relay = await fixture(t, authFallbacks === undefined ? {} : { authFallbacks });
    await refused(await relay.run(request("local"), fault("key_refused")), CURSOR_SESSION_ERRORS.key_refused);
    assert.equal(relay.upstream.requests.length, 0);
  });
}

test("does not stop the other chats after a start fault of one chat", async (t) => {
  const relay = await fixture(t, {}, createFakeHost({ mute: ["create"] }));
  const reply = relay.post(request("fault"));
  await until("the create", () => relay.count("create") === 1);
  await settle();
  relay.fake.child().reply(relay.fake.child().last("create"), { kind: "operation_fault", code: "run_failed" });
  await refused(await reply, CURSOR_SESSION_ERRORS.run_failed);
  relay.fake.muted.delete("create");
  assert.equal((await relay.run(request("next"), say("next"), END)).status, 200);
});

test("fixes the restart settings at the first valid request, and not at a refused one", async (t) => {
  const relay = await fixture(t, { cursor: { maxConcurrentRuns: 3 } });
  await refused(await relay.post({ ...request("paid"), model: PAID }), CURSOR_MODEL_ERRORS.not_in_pool);
  assert.equal((await relay.post({ ...request("bad"), max_tokens: 0 })).status, 400);
  relay.reload({ maxConcurrentRuns: 1 });
  const running = await relay.start({ ...request("one"), stream: true });
  await refused(await relay.post(request("two")), CURSOR_SESSION_ERRORS.busy);
  // A later change needs a restart of the relay.
  relay.reload({ maxConcurrentRuns: 3 });
  await refused(await relay.post(request("three")), CURSOR_SESSION_ERRORS.busy);
  await relay.emit(running.chat, say("one"), END);
  assert.ok((await (await running.reply).text()).includes("one"));
  assert.equal(relay.hosts.length, 1);
});

test("closes in 3 s with a silent host, and still records each run", async (t) => {
  const relay = await fixture(t);
  await holdOne(relay);
  const live = await relay.start({ ...request("live"), stream: true }, say("live"));
  for (const kind of ["cancel", "close", "shutdown"] as const) relay.fake.muted.add(kind);
  const started = performance.now();
  const close = relay.handler.close?.();
  assert.equal(relay.handler.close?.(), close);
  // The engine and the host use this fake time at the same time. One after the other needs more than 3 s.
  await relay.fake.advance(2_900);
  await close;
  // The real limit of the relay did not end the close.
  assert.ok(performance.now() - started < 2_000);
  assert.deepEqual([relay.fake.child().kills(), relay.fake.pending()], [1, 0]);
  assert.ok((await (await live.reply).text()).includes(CURSOR_SESSION_ERRORS.relay_shutting_down.text));
  await refused(await relay.post(request("late")), CURSOR_SESSION_ERRORS.relay_shutting_down);
  assert.equal(relay.hosts.length, 1);
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]), [["estimate", "stopped"], ["estimate", "stopped"]]);
});

test("a close before the first request starts nothing, and later requests stay local", async (t) => {
  const relay = await fixture(t);
  await relay.handler.close?.();
  await refused(await relay.post({ ...request("late"), messages: [user("late")] }), CURSOR_SESSION_ERRORS.relay_shutting_down);
  assert.deepEqual([relay.hosts.length, relay.upstream.requests.length], [0, 0]);
});
