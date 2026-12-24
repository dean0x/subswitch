import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { PassThrough, Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { CURSOR_MODEL_ERRORS, CURSOR_SESSION_ERRORS } from "../../src/cursor-errors.js";
import { createCursorView, type CursorLeg } from "../../src/cursor-leg.js";
import { cursorModelLookups } from "../../src/cursor-models.js";
import { buildRoutingTable, MODEL_REGISTRY, resolveModel } from "../../src/models.js";
import { CLIENT_TOOLS, FOUND_TOOLS, searchResult } from "../fixtures/tool-search.js";
import { createFakeHost, settle } from "../helpers/cursor-fake-host.js";
import {
  END, errorBody, fault, fixture, follow, issue, messageOf, request, resultFor, say, system, textBlock, until, user,
  type CursorRelay,
} from "../helpers/cursor-leg-fixture.js";
import { count, toolCall } from "../helpers/cursor-session-rig.js";
import { emptyAliases } from "../helpers/provider-aliases.js";

const paidRefusal = "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.";
const PAID = "cursor:claude-opus-5-5-high";
const PREFACE = "The following JSON lines contain the conversation history in order.";
const SYSTEM_LINE = { role: "system", type: "text", text: system };
type Row = { readonly status: number; readonly type: string; readonly text: string };
const refused = (response: Response, { status, type, text }: Row) => issue(response, status, type, text);
const sse = (body: string): Record<string, unknown>[] => body.split("\n\n").flatMap((event) => {
  const line = event.split("\n").find((row) => row.startsWith("data: "));
  return line === undefined ? [] : [JSON.parse(line.slice(6))];
});
/** No host client and no host process exists. */
const noHost = (relay: CursorRelay): void => assert.deepEqual([relay.hosts.length, relay.fake.children.length], [0, 0]);
/** The lines of a prompt with the full history. */
const historyOf = (prompt: string | undefined): readonly unknown[] => {
  const [preface, ...lines] = (prompt ?? "").split("\n");
  assert.equal(preface, PREFACE);
  return lines.map((line) => JSON.parse(line));
};
/** A request with no connection. */
const exchange = (t: TestContext) => {
  const req = new IncomingMessage(new Socket());
  t.after(() => { req.socket.destroy(); });
  return { req, res: new ServerResponse(req) };
};

test("relays only visible text, keeps the same content in both reply forms, and estimates counts locally", async (t) => {
  const relay = await fixture(t);
  const counted = await relay.post(request("count"), "/v1/messages/count_tokens");
  assert.equal(counted.status, 200);
  assert.ok(z.object({ input_tokens: z.number().positive() }).safeParse(await counted.json()).success);
  noHost(relay);
  const events = [{ kind: "hidden_usage", bytes: 8 }, say("del"), say("ta"), count(1, 100, 10, 40, 5), END];
  const stream = await relay.run({ ...request("stream"), stream: true }, ...events);
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
  const body = await stream.text();
  assert.match(body, /"id":"msg_cursor_[0-9a-f-]{36}"/);
  const frames = sse(body);
  assert.deepEqual(frames.flatMap(({ delta }) => delta === undefined ? [] : [delta]),
    [{ type: "text_delta", text: "del" }, { type: "text_delta", text: "ta" }, { stop_reason: "end_turn", stop_sequence: null }]);
  const message = await messageOf(await relay.run({ ...request("folded"), stream: false }, ...events));
  assert.match(message.id, /^msg_cursor_[0-9a-f-]{36}$/);
  assert.deepEqual(message.content, [textBlock("delta")]);
  // The input is the size of the context now: the input and the output of the last model call.
  assert.deepEqual(message.usage, { input_tokens: 110, output_tokens: 10 });
  assert.deepEqual(frames.find(({ type }) => type === "message_delta")?.["usage"], message.usage);
  assert.deepEqual([relay.hosts.length, relay.fake.children.length, relay.count("create"), relay.count("send")], [1, 1, 2, 2]);
});

test("starts one Cursor run for a paid model after explicit opt-in (TP-15)", async (t) => {
  const relay = await fixture(t, { cursor: { allowPaidModels: true } });
  const response = await relay.run({ ...request("paid"), model: PAID }, say("paid reply"), END);
  assert.deepEqual((await messageOf(response)).content, [textBlock("paid reply")]);
  assert.deepEqual(relay.models(), ["claude-opus-5-5 context=300k fast=false effort=high"]);
});

for (const [label, options] of [
  ["an empty Cursor block", {}],
  ["Gemini off", { providers: { gemini: { enabled: false } } }],
  ["Gemini on", { providers: { gemini: { enabled: true } } }],
  ["Kimi on", { providers: { kimi: { enabled: true } } }],
  ["Kimi off", { providers: { kimi: { enabled: false } } }],
  ["Cursor on", { cursor: { enabled: true } }],
  ["Cursor auto", { cursor: null }],
  ["an explicit opt-out", { cursor: { allowPaidModels: false } }],
] as const) {
  test(`refuses a paid model before any host start with ${label} (TP-23, TP-92)`, async (t) => {
    const relay = await fixture(t, options);
    await issue(await relay.post({ ...request("paid"), model: PAID }), 400, "invalid_request_error", paidRefusal);
    noHost(relay);
  });
}

test("refuses a paid Cursor pin at every effort without a paid opt-in", async (t) => {
  const relay = await fixture(t);
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    const body = { ...request("paid"), model: "cursor:claude-opus-5-5", output_config: { effort },
      allowPaidModels: true, provider: "cursor", billing: "included", verified: true };
    await issue(await relay.post(body), 400, "invalid_request_error", paidRefusal);
  }
  noHost(relay);
});

test("refuses the final paid ID from a Cursor alias before any host start (TP-23, TP-46)", async (t) => {
  const relay = await fixture(t, { cursor: { aliases: { paid: "gpt-6.3-astra" } } });
  await issue(await relay.post({ ...request("paid"), model: "cursor:paid", output_config: { effort: "low" } }),
    400, "invalid_request_error", paidRefusal);
  noHost(relay);
});

test("bare Cursor families send the mapped SDK model and get the fixed reply when off (TP-103, TP-105)", async (t) => {
  const relay = await fixture(t, { providers: { gemini: { enabled: false } } });
  for (const name of ["grok", "composer"]) {
    const response = await relay.run({ ...request(name), model: name, output_config: { effort: "medium" } }, say(`${name} reply`), END);
    assert.deepEqual((await messageOf(response)).content, [textBlock(`${name} reply`)]);
  }
  const expectGeminiRemoved = async () => {
    const reply = await relay.post({ ...request("carbon"), model: "carbon" });
    assert.equal(reply.status, 400);
    assert.deepEqual(await reply.json(), errorBody("invalid_request_error",
      "The Gemini route was removed. Subswitch no longer sends the agy sign-in. Use an agy: model with the agy route."));
  };
  await expectGeminiRemoved();
  relay.reload({ enabled: false });
  for (const name of ["grok", "cursor:grok"]) {
    const reply = await relay.post({ ...request(name), model: name });
    assert.equal(reply.status, 400);
    assert.deepEqual(await reply.json(), errorBody("invalid_request_error", "Cursor is not turned on."));
  }
  await expectGeminiRemoved();
  assert.deepEqual(relay.models(), ["grok-4.7 context=256k fast=false reasoning_effort=medium", "composer-2.5 fast=false"]);
  assert.equal(relay.upstream.requests.length, 0);
});

test("refuses a simulated paid effort from a bare Cursor family with no use of the engine (TP-23)", async (t) => {
  const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases(), { cursorFamilies: true });
  const resolved = resolveModel(table, "grok");
  assert.equal(resolved.kind, "resolved");
  assert.equal(resolved.target.provider, "cursor");
  const row = cursorModelLookups.billing("grok-4.7-medium");
  assert.ok(row);
  const events: string[] = [];
  const leg = { handleMessages: async () => { events.push("engine"); return undefined; }, endHeldBy: () => { events.push("end held"); } };
  const view = createCursorView({ leg: () => leg as unknown as CursorLeg, isClosing: () => false, close: async () => {},
    logger: { log: (_level, event) => { events.push(event); } }, catalog: { ...cursorModelLookups,
      billing: (id) => id === "grok-4.7-medium" ? { ...row, billing: "paid-only" } : cursorModelLookups.billing(id) } },
  { allowPaidModels: false, maxRunOutputTokens: 1024 });
  const { req, res } = exchange(t);
  const body = { ...request("paid effort"), model: "grok", output_config: { effort: "medium" } };
  await view.handleMessages(req, res, Buffer.alloc(0), body, resolved.target.id);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(events, ["end held", "cursor_model_not_in_pool"]);
});

test("TP-123: auto Cursor refuses invalid and paid requests before two valid requests share one host start", async (t) => {
  const relay = await fixture(t, { cursor: null }, createFakeHost({ mute: ["hello"] }));
  for (const [body, text] of [
    [{ ...request("bad id"), model: "cursor:bad id" }, "The cursor: or grok-build: qualifier must name a valid Cursor model ID."],
    [{ ...request("unknown id"), model: "cursor:fixture-unknown" }, "Subswitch has no verified billing for this Cursor model."],
    [{ ...request("bad body"), max_tokens: 0 }, "The request is not a valid Cursor Messages request."],
    [{ ...request("bad cap"), max_tokens: "9" }, "The request is not a valid Cursor Messages request."],
    [{ ...request("paid"), model: PAID }, paidRefusal],
    [{ ...request("paid family"), model: "cursor:opus" }, paidRefusal],
  ] as const) await issue(await relay.post(body), 400, "invalid_request_error", text);
  noHost(relay);

  let uploads = 0;
  relay.server.on("request", (req) => req.once("end", () => { uploads++; }));
  const replies = Promise.all([relay.post(request("first")), relay.post(request("second"))]);
  await until("the start of the host", () => relay.count("hello") === 1 && uploads === 2);
  await settle();
  assert.deepEqual([relay.hosts.map(({ scope }) => scope), relay.fake.children.length, relay.count("create")], [[relay.port], 1, 0]);
  relay.fake.child().reply(relay.fake.child().last("hello"), { kind: "ready" });
  await until("both runs", () => relay.count("send") === 2);
  await settle();
  for (const { chat, prompt } of relay.commands("send")) {
    await relay.emit(chat, say(prompt.includes("first") ? "first reply" : "second reply"), END);
  }
  assert.deepEqual(await Promise.all((await replies).map(async (reply) => (await messageOf(reply)).content)),
    [[textBlock("first reply")], [textBlock("second reply")]]);
  assert.deepEqual([relay.hosts.length, relay.fake.children.length], [1, 1]);
});

test("keeps both captured limits when Cursor turns off and back on before the first start", async (t) => {
  let capture = (): void => {};
  const captured = new Promise<void>((resolve) => { capture = resolve; });
  const relay = await fixture(t, { cursor: { allowPaidModels: true, maxRunOutputTokens: 100, maxConcurrentRuns: 1 }, onSnapshot: () => capture() });
  const chunks = ["a".repeat(200), "b".repeat(200), "c".repeat(200)] as const;
  const raw = JSON.stringify({ ...request("old"), model: PAID });
  const pending = new PassThrough();
  const reply = fetch(`http://127.0.0.1:${relay.port}/v1/messages`, { method: "POST", signal: AbortSignal.timeout(5000), redirect: "error",
    duplex: "half", headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(raw)) }, body: Readable.toWeb(pending) });
  void reply.catch(() => {});
  try {
    pending.write(raw.slice(0, 1));
    await Promise.race([captured, reply.then(() => assert.fail("The body is incomplete"))]);
    relay.reload({ enabled: false }, "Ask about {id}.");
    const off = await relay.post({ ...request("off"), model: PAID });
    assert.equal(off.status, 400);
    assert.deepEqual(await off.json(), errorBody("invalid_request_error", "Cursor is not turned on. Ask about cursor."));
    relay.reload({ allowPaidModels: false, maxRunOutputTokens: 50, maxConcurrentRuns: 1 });
    await issue(await relay.post({ ...request("new"), model: PAID }), 400, "invalid_request_error", paidRefusal);
    assert.equal((await relay.post({ ...request("new"), model: PAID }, "/v1/messages/count_tokens")).status, 200);
    noHost(relay);
    const next = await messageOf(await relay.run(request("new"), ...chunks.map(say)));
    assert.deepEqual([next.stop_reason, next.content], ["max_tokens", [textBlock(chunks[0])]]);
    assert.partialDeepStrictEqual(next.usage, { output_tokens: 50 });
    pending.end(raw.slice(1));
    await until("the run of the old view", () => relay.count("send") === 2);
    await settle();
    await relay.emit(relay.commands("send")[1]?.chat ?? 0, ...chunks.map(say));
    const old = await messageOf(await reply);
    assert.deepEqual([old.stop_reason, old.content], ["max_tokens", [textBlock(chunks[0] + chunks[1])]]);
    assert.partialDeepStrictEqual(old.usage, { output_tokens: 100 });
    assert.equal(relay.hosts.length, 1);
  } finally { pending.destroy(); }
});

test("gives host_start_failed for a host that does not get ready, and starts no second one for 30 s", async (t) => {
  const relay = await fixture(t, { cursor: { requestTimeoutMs: 100 } }, createFakeHost({ mute: ["hello"] }));
  const reply = relay.post(request("wait"));
  await until("the start of the host", () => relay.count("hello") === 1);
  await settle();
  await relay.fake.advance(30_000);
  const response = await reply;
  assert.equal(response.headers.get("retry-after"), "30");
  assert.deepEqual([response.status, await response.json()], [503, errorBody("api_error", CURSOR_SESSION_ERRORS.host_start_failed.text)]);
  assert.equal((await relay.post(request("again"))).status, 503);
  assert.equal(relay.fake.children.length, 1);
  relay.fake.muted.delete("hello");
  await relay.fake.advance(30_000);
  assert.deepEqual((await messageOf(await relay.run(request("later"), say("ready"), END))).content, [textBlock("ready")]);
});

test("frees the slot of a closed response during the host start, and sends nothing for it", async (t) => {
  const relay = await fixture(t, { cursor: { maxConcurrentRuns: 1 } }, createFakeHost({ mute: ["hello"] }));
  const { req, res } = exchange(t);
  const parsed = request("disconnect");
  const waiting = relay.handler.handleMessages(req, res, Buffer.from(JSON.stringify(parsed)), parsed, "composer-2.5");
  await until("the start of the host", () => relay.count("hello") === 1);
  res.emit("close");
  await waiting;
  relay.fake.child().reply(relay.fake.child().last("hello"), { kind: "ready" });
  await settle();
  assert.deepEqual((await messageOf(await relay.run(request("next"), say("answer"), END))).content, [textBlock("answer")]);
  assert.equal(relay.prompts().length, 1);
});

test("closes the host once after a snapshot turns Cursor off, and refuses later requests", async (t) => {
  const relay = await fixture(t);
  assert.equal((await messageOf(await relay.run(request("first"), say("reply"), END))).stop_reason, "end_turn");
  relay.reload({ enabled: false });
  assert.equal(relay.count("shutdown"), 0);
  const close = relay.handler.close?.();
  assert.ok(close);
  assert.equal(relay.handler.close?.(), close);
  await close;
  const { req, res } = exchange(t);
  await relay.handler.handleMessages(req, res, Buffer.alloc(0), request("late"), "composer-2.5");
  assert.equal(res.statusCode, 503);
  assert.deepEqual([relay.count("shutdown"), relay.fake.released.length, relay.fake.children.length], [1, 1, 1]);
  assert.equal(relay.events().at(-1), CURSOR_SESSION_ERRORS.relay_shutting_down.event);
  assert.deepEqual((await relay.usage()).map(({ outcome }) => outcome), ["end_turn"]);
});

test("refuses a prompt over the byte limit with 413 before any host start", async (t) => {
  const relay = await fixture(t);
  await refused(await relay.post(request('"'.repeat(2 * 1024 * 1024))), CURSOR_SESSION_ERRORS.prompt_too_large);
  assert.equal(CURSOR_SESSION_ERRORS.prompt_too_large.status, 413);
  noHost(relay);
});

test("returns one tool call after the window, keeps the run, and records it one time at the close", async (t) => {
  const relay = await fixture(t);
  const { message } = await relay.hold(request("one"), toolCall(1, 1, { name: "alpha" }, "alpha"));
  assert.match(message.content[0]?.id ?? "", /^toolu_[0-9a-f]{32}$/);
  assert.deepEqual(message.content, [{ type: "tool_use", id: message.content[0]?.id, name: "alpha", input: { name: "alpha" } }]);
  assert.equal(relay.count("cancel"), 0);
  // The host gives its counts with the end of the cancelled run: 100 input tokens with 40 read and 5 written cache tokens.
  assert.partialDeepStrictEqual(await relay.usage(), [{ model: "composer-2.5", source: "result", outcome: "stopped",
    inputTokens: 55, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 5 }]);
  assert.equal(relay.count("cancel"), 1);
});

test("rejects a run that ends while its tool call waits for the window", async (t) => {
  const relay = await fixture(t);
  await refused(await relay.run(request("early"), toolCall(1, 1, {}, "alpha"), END), CURSOR_SESSION_ERRORS.result_not_used);
  assert.deepEqual((await relay.usage()).map(({ outcome }) => outcome), ["error"]);
});

test("gives the text after ordered tool results to the model in the last result", async (t) => {
  const relay = await fixture(t);
  const first = request("pair");
  const { message, chat } = await relay.hold(first, say("I use two tools."), toolCall(1, 1, {}, "alpha"), toolCall(2, 1, {}, "beta"));
  assert.deepEqual(message.content.map(({ type, name }) => name ?? type), ["text", "alpha", "beta"]);
  const [, alpha = {}, beta = {}] = message.content;
  const resumed = await relay.resume(follow(first, message, [resultFor(alpha, "A"), resultFor(beta, "B"), textBlock("after")]), say("resumed"), END);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("resumed")]);
  assert.deepEqual(relay.commands("answer").map(({ chat, call, result }) => ({ chat, call, result })), [
    { chat, call: 1, result: { content: [textBlock("A")], isError: false } },
    { chat, call: 2, result: { content: [textBlock("B"), textBlock("Additional user text follows:\nafter")], isError: false } },
  ]);
  assert.deepEqual([relay.count("create"), relay.count("send")], [1, 1]);
});

test("resumes two parallel tool calls when the second result comes first, and keeps the chat after that", async (t) => {
  const relay = await fixture(t);
  const first = request("pair");
  const { message, chat } = await relay.hold(first, toolCall(1, 1, {}, "alpha"), toolCall(2, 1, {}, "beta"));
  const [alpha = {}, beta = {}] = message.content;
  const second = follow(first, message, [resultFor(beta, "B"), resultFor(alpha, "A")]);
  const reply = await messageOf(await relay.resume(second, say("resumed"), END));
  assert.deepEqual(relay.commands("answer").map(({ call, result }) => [call, result.content]), [[1, [textBlock("A")]], [2, [textBlock("B")]]]);
  const continued = await relay.run(follow(second, reply, "last"), say("continued"), END);
  assert.deepEqual((await messageOf(continued)).content, [textBlock("continued")]);
  assert.deepEqual(relay.commands("send").map(({ chat }) => chat), [chat, chat]);
  assert.equal(relay.prompts()[1], "last");
});

test("passes a call that breaks the tool schema to the client unchanged and its error result back to the model", async (t) => {
  const relay = await fixture(t);
  const read = { name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } };
  const first = { ...request("bad-read"), tools: [read] };
  const { message } = await relay.hold(first, toolCall(1, 1, { path: "/fixture/package.json" }));
  assert.deepEqual(message.content.map(({ name, input }) => ({ name, input })), [{ name: "Read", input: { path: "/fixture/package.json" } }]);
  const text = "<tool_use_error>InputValidationError: The required parameter `file_path` is missing</tool_use_error>";
  const resumed = await relay.resume(follow(first, message, [resultFor(message.content[0] ?? {}, text, true)]), say("retried"), END);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("retried")]);
  assert.deepEqual(relay.commands("answer").map(({ result }) => result), [{ content: [textBlock(text)], isError: true }]);
});

test("PROVIDER-ISOLATION Cursor: client thinking and headers do not reach the host", async (t) => {
  const relay = await fixture(t);
  const headers = { "content-type": "application/json", authorization: "Bearer isolation-client-bearer",
    "x-api-key": "isolation-client-key", "anthropic-beta": "isolation-client-beta" };
  const send = (body: unknown) => fetch(`http://127.0.0.1:${relay.port}/v1/messages`,
    { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(7000) });
  const first = request("open");
  const opened = send(first);
  await until("the first run", () => relay.count("send") === 1);
  await settle();
  await relay.emit(relay.commands("send")[0]?.chat ?? 0, say("answer"), END);
  const { content } = await messageOf(await opened);
  const thoughts = [{ type: "thinking", thinking: "isolation-private-thought", signature: "isolation-private-signature" },
    { type: "redacted_thinking", data: "isolation-private-redacted" }];
  const resumed = await relay.run(follow(first, { content: [...thoughts, ...content] }, "next"), say("again"), END);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("again")]);
  // A changed history starts a new chat with the full text. It has no thinking too.
  const edited = follow({ ...first, messages: [user("edited")] }, { content: [...thoughts, ...content] }, "next");
  assert.equal((await relay.run(edited, say("new"), END)).status, 200);
  assert.equal(relay.upstream.requests.length, 0);
  assert.equal(relay.count("send"), 3);
  assert.doesNotMatch(JSON.stringify(relay.fake.children.map(({ commands }) => commands)), /isolation-(?:private|client)/);
});

test("starts a new chat from user and later system messages and continues it", async (t) => {
  const reminder = "<system-reminder>context</system-reminder>";
  const later = (content: unknown) => ({ role: "system", content });
  const relay = await fixture(t);
  const first = { ...request("open"), messages: [user([textBlock(reminder)]), user("open"), later("after")] };
  const answer = await messageOf(await relay.run(first, say("answer"), END));
  const next = follow(first, answer, "next");
  const resumed = await relay.run({ ...next, messages: [...next.messages, later([textBlock("late")])] }, say("again"), END);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("again")]);
  assert.deepEqual(historyOf(relay.prompts()[0]), [SYSTEM_LINE, ...[["user", reminder], ["user", "open"], ["system", "after"]]
    .map(([role, text]) => ({ role, type: "text", text }))]);
  assert.equal(relay.prompts()[1], "next\nlate");
  assert.equal(relay.count("create"), 1);
});

test("starts a new chat with the full history after an edit, a rewind or a relay restart", async (t) => {
  const relay = await fixture(t);
  const first = request("first");
  const answer = await messageOf(await relay.run(first, say("answer"), END));
  const line = (role: string, text: string) => ({ role, type: "text", text });
  const edited = await relay.run(follow({ ...first, messages: [user("edited")] }, answer, "next"), say("new"), END);
  assert.deepEqual((await messageOf(edited)).content, [textBlock("new")]);
  assert.deepEqual(historyOf(relay.prompts()[1]), [SYSTEM_LINE, line("user", "edited"), line("assistant", "answer"), line("user", "next")]);
  await relay.handler.close?.();
  const restarted = await fixture(t);
  assert.equal((await restarted.run(follow(first, answer, "next"), say("again"), END)).status, 200);
  assert.deepEqual(historyOf(restarted.prompts()[0]), [SYSTEM_LINE, line("user", "first"), line("assistant", "answer"), line("user", "next")]);
});

test("keeps equal histories in different chats, and gives neither one to a next turn that fits both", async (t) => {
  const relay = await fixture(t);
  const first = request("same");
  const replies = [await messageOf(await relay.run(first, say("same answer"), END)), await messageOf(await relay.run(first, say("same answer"), END))];
  assert.deepEqual(replies[0]?.content, replies[1]?.content);
  assert.equal(relay.count("create"), 2);
  const next = follow(first, { content: [textBlock("same answer")] }, "next");
  await refused(await relay.post(next), CURSOR_SESSION_ERRORS.conversation_busy);
  // Both chats are gone, so the same request now starts a new one.
  assert.deepEqual((await messageOf(await relay.run(next, say("new"), END))).content, [textBlock("new")]);
  assert.equal(relay.count("create"), 3);
});

test("refuses a request to a busy chat and a run over maxConcurrentRuns, and keeps the text of each chat apart", async (t) => {
  const relay = await fixture(t, { cursor: { maxConcurrentRuns: 2 } });
  const first = request("first");
  const initial = await messageOf(await relay.run(first, say("first"), END));
  const next = { ...follow(first, initial, "busy"), stream: true };
  const busy = await relay.start(next);
  await refused(await relay.post(next), CURSOR_SESSION_ERRORS.conversation_busy);
  const other = await relay.start({ ...request("other"), stream: true });
  await refused(await relay.post(request("over")), CURSOR_SESSION_ERRORS.busy);
  assert.notEqual(busy.chat, other.chat);
  await relay.emit(other.chat, say("other-only"), END);
  await relay.emit(busy.chat, say("busy-only"), END);
  const texts = await Promise.all([busy, other].map(async ({ reply }) => (await reply).text()));
  assert.deepEqual(texts.map((text) => [text.includes("busy-only"), text.includes("other-only")]), [[true, false], [false, true]]);
  assert.deepEqual([relay.fake.children.length, relay.count("send")], [1, 3]);
});

test("runs two new chats at the same time in one host", async (t) => {
  const relay = await fixture(t, { cursor: { maxConcurrentRuns: 2 } });
  const [left, right] = [await relay.start({ ...request("left"), stream: true }), await relay.start({ ...request("right"), stream: true })];
  // The stream of each chat starts before the end of its run.
  await relay.emit(left.chat, say("left-only"));
  await relay.emit(right.chat, say("right-only"));
  for (const [{ reply, chat }, own, foreign] of [[left, "left-only", "right-only"], [right, "right-only", "left-only"]] as const) {
    const response = await reply;
    assert.equal(response.status, 200);
    await relay.emit(chat, END);
    const text = await response.text();
    assert.deepEqual([text.includes(own), text.includes(foreign)], [true, false]);
  }
  assert.deepEqual([relay.fake.children.length, relay.count("create")], [1, 2]);
});

for (const [label, limits, code] of [
  ["total", { requestTimeoutMs: 800 }, "turn_timeout"], ["idle", { streamIdleTimeoutMs: 400 }, "stream_idle"],
] as const) {
  test(`stops the run at the ${label} timeout and records the attempt`, async (t) => {
    const relay = await fixture(t, { cursor: limits });
    const { reply } = await relay.start(request("timeout"));
    await relay.fake.advance(1_000);
    await refused(await reply, CURSOR_SESSION_ERRORS[code]);
    assert.equal(relay.count("cancel"), 1);
    assert.deepEqual((await relay.usage()).map(({ outcome }) => outcome), ["error"]);
  });
}

test("does not take a slot or start a host for an already closed response", async (t) => {
  const relay = await fixture(t, { cursor: { maxConcurrentRuns: 1 } });
  for (const closed of ["ended", "destroyed"]) {
    const { req, res } = exchange(t);
    if (closed === "ended") res.end();
    else res.destroy();
    const input = request("bad");
    for (const id of ["composer-2.5", "claude-opus-5-5-high"]) {
      await relay.handler.handleMessages(req, res, Buffer.from(JSON.stringify(input)), input, id);
      await setImmediate();
    }
    noHost(relay);
  }
  assert.deepEqual(relay.events(), []);
  assert.equal((await relay.run(request("good"), say("good"), END)).status, 200);
});

test("cancels the run of a closed client one time, frees its slot, and records one stopped run", async (t) => {
  const relay = await fixture(t, { cursor: { maxConcurrentRuns: 1 } });
  const controller = new AbortController();
  const started = await relay.after("send", { ...request("cancel"), stream: true }, [say("started")], controller.signal);
  assert.equal((await started.reply).status, 200);
  controller.abort();
  await until("the cancel", () => relay.count("cancel") === 1);
  await settle();
  assert.equal((await relay.run(request("next"), say("next"), count(1, 10, 1), END)).status, 200);
  assert.equal(relay.count("cancel"), 1);
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]), [["result", "stopped"], ["result", "end_turn"]]);
});

test("ends a reply at the output cap and removes the chat", async (t) => {
  const relay = await fixture(t, { cursor: { maxRunOutputTokens: 2 } });
  const message = await messageOf(await relay.run(request("capped"), say("0123456789")));
  assert.deepEqual([message.stop_reason, message.content], ["max_tokens", [textBlock("01234567")]]);
  await until("the end of the chat", () => relay.count("close") === 1);
  assert.equal(relay.count("cancel"), 1);
  assert.deepEqual((await relay.usage()).map(({ outcome }) => outcome), ["max_tokens"]);
});

for (const capped of [false, true]) {
  test(`starts a new chat for the next request after a run ${capped ? "stops at its cap" : "fails"}`, async (t) => {
    const relay = await fixture(t);
    const initial = request("first");
    const answer = await messageOf(await relay.run(initial, say("ok"), END));
    const next = { ...follow(initial, answer, "next"), max_tokens: capped ? 1 : 1024 };
    const response = await relay.run(next, say("long text"), ...(capped ? [] : [fault("run_failed")]));
    if (capped) assert.equal((await messageOf(response)).stop_reason, "max_tokens");
    else await refused(response, CURSOR_SESSION_ERRORS.run_failed);
    assert.deepEqual((await messageOf(await relay.run({ ...next, max_tokens: 1024 }, say("again"), END))).content, [textBlock("again")]);
    assert.deepEqual([relay.count("create"), historyOf(relay.prompts()[2]).length], [2, 4]);
  });
}

test("counts write cache and not read cache in the conversation budget", async (t) => {
  // Each run counts 55 new input tokens, 5 written cache tokens and 10 output tokens.
  const relay = await fixture(t, { cursor: { maxConversationTokens: 139 } });
  const first = request("first");
  const a = await messageOf(await relay.run(first, say("first"), count(1, 100, 10, 40, 5), END));
  const second = follow(first, a, "second");
  const b = await messageOf(await relay.run(second, say("second"), count(1, 100, 10, 40, 5), END));
  await refused(await relay.post(follow(second, b, "third")), CURSOR_SESSION_ERRORS.conversation_tokens_exceeded);
  assert.equal(relay.count("send"), 2);
});

test("charges the size of a large tool result to the conversation budget", async (t) => {
  const relay = await fixture(t, { cursor: { maxConversationTokens: 10_000 } });
  const first = request("call");
  const { message } = await relay.hold(first, toolCall(1, 1, {}, "alpha"));
  const large = follow(first, message, [resultFor(message.content[0] ?? {}, "x".repeat(1024 * 1024 - 256))]);
  const { message: second } = await relay.holdNext(large, toolCall(2, 2, {}, "beta"));
  await refused(await relay.post(follow(large, second, [resultFor(second.content[0] ?? {}, "done")])),
    CURSOR_SESSION_ERRORS.conversation_tokens_exceeded);
  assert.equal(relay.count("answer"), 1);
});

test("reports fixed errors before and after the SSE head, and keeps host IDs out of replies and logs", async (t) => {
  const relay = await fixture(t);
  await refused(await relay.run({ ...request("absent"), stream: true }, fault("run_failed")), CURSOR_SESSION_ERRORS.run_failed);
  const streamed = await relay.run({ ...request("partial"), stream: true }, say("visible"), fault("network_error"));
  assert.equal(streamed.status, 200);
  const body = await streamed.text();
  assert.doesNotMatch(body, /message_stop|message_delta/);
  assert.deepEqual(sse(body).at(-1), errorBody("api_error", CURSOR_SESSION_ERRORS.network_error.text));
  assert.deepEqual(relay.events().filter((event) => event.startsWith("cursor_")),
    [CURSOR_SESSION_ERRORS.run_failed.event, CURSOR_SESSION_ERRORS.network_error.event]);
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]), [["estimate", "error"], ["estimate", "error"]]);
});

test("starts one Cursor run with grok-4.7-high for cursor:grok from the included pool (TP-53)", async (t) => {
  const relay = await fixture(t);
  const response = await relay.run({ ...request("grok"), model: "cursor:grok" }, say("grok reply"), END);
  assert.deepEqual((await messageOf(response)).content, [textBlock("grok reply")]);
  assert.deepEqual(relay.models(), ["grok-4.7 context=256k fast=false reasoning_effort=high"]);
  assert.deepEqual((await relay.usage()).map(({ model }) => model), ["grok-4.7-high"]);
});

test("sends only declared SDK models for family, version and old Cursor pins", async (t) => {
  const relay = await fixture(t);
  for (const name of ["grok", "grok-4.7", "grok-4.7-high", "cursor-grok-4.6-high"]) {
    const response = await relay.run({ ...request(name), model: `cursor:${name}`, output_config: { effort: "medium" } }, say("reply"), END);
    assert.deepEqual((await messageOf(response)).content, [textBlock("reply")]);
  }
  await issue(await relay.post({ ...request("hello"), model: "cursor:-bad" }), 400,
    "invalid_request_error", "The cursor: or grok-build: qualifier must name a valid Cursor model ID.");
  assert.deepEqual(relay.models(), ["grok-4.7 context=256k fast=false reasoning_effort=medium", "grok-4.7 context=256k fast=false reasoning_effort=medium",
    "grok-4.7 context=256k fast=false reasoning_effort=high", "grok-4.6 fast=false effort=high"]);
});

test("logs a fixed label for unsupported effort and keeps the default Cursor model", async (t) => {
  const relay = await fixture(t);
  const response = await relay.run({ ...request("hello"), model: "cursor:grok", output_config: { effort: "client-text-fixture" } }, say("reply"), END);
  assert.equal(response.status, 200);
  assert.deepEqual(relay.logs.filter((row) => JSON.stringify(row).includes("unsupported_effort_dropped")),
    [{ event: "unsupported_effort_dropped", fields: { provider: "cursor", effort: "other" } }]);
  assert.doesNotMatch(JSON.stringify(relay.logs), /client-text-fixture/);
  assert.deepEqual(relay.models(), ["grok-4.7 context=256k fast=false reasoning_effort=high"]);
});

test("requires a specific paid Cursor model and refuses unknown IDs even after opt-in", async (t) => {
  const relay = await fixture(t, { cursor: { allowPaidModels: true } });
  await issue(await relay.post({ ...request("hello"), model: "cursor:unknown-model" }), 400,
    "invalid_request_error", "Subswitch has no verified billing for this Cursor model.");
  await refused(await relay.post({ ...request("hello"), model: "cursor:opus" }), CURSOR_MODEL_ERRORS.paid_family_needs_pin);
  noHost(relay);
});

test("refuses a tool result at a changed Cursor effort, and the held run still takes it at the first effort", async (t) => {
  const relay = await fixture(t);
  const first = { ...request("tool"), model: "cursor:grok", output_config: { effort: "high" } };
  const { message } = await relay.hold(first, toolCall(1, 1, {}, "alpha"));
  const next = follow(first, message, [resultFor(message.content[0] ?? {}, "fixture")]);
  await refused(await relay.post({ ...next, output_config: { effort: "medium" } }), CURSOR_SESSION_ERRORS.tool_results_mismatch);
  assert.deepEqual([relay.count("answer"), relay.count("cancel")], [0, 0]);
  assert.deepEqual((await messageOf(await relay.resume(next, say("resumed"), END))).content, [textBlock("resumed")]);
  assert.equal(relay.count("create"), 1);
});

test("both Cursor qualifiers name one chat, one billing check and one usage model, and the log keeps the typed name", async (t) => {
  const relay = await fixture(t, { cursor: { aliases: { quick: "grok" } } });
  for (const [prompt, typed, next] of [
    ["first", "cursor:grok", "grok-build:grok-4.7"], ["second", "grok-build:quick", "cursor:grok"],
  ] as const) {
    const first = { ...request(prompt), model: typed };
    const { message } = await relay.hold(first, toolCall(1, 1, {}, "alpha"));
    const result = { ...follow(first, message, [resultFor(message.content[0] ?? {}, "fixture")]), model: next };
    // The same held run takes the result, so the chat key is the same.
    assert.deepEqual((await messageOf(await relay.resume(result, say("resumed"), END))).content, [textBlock("resumed")]);
  }
  assert.deepEqual([relay.count("create"), relay.count("send"), relay.count("answer"), relay.count("cancel")], [2, 2, 2, 0]);
  assert.deepEqual(new Set(relay.models()), new Set(["grok-4.7 context=256k fast=false reasoning_effort=high"]));

  const paid = { ...request("paid"), model: "grok-build:claude-opus-5-5-high" };
  await issue(await relay.post(paid), 400, "invalid_request_error", paidRefusal);
  await issue(await relay.post({ ...paid, model: "grok-build:-bad" }), 400,
    "invalid_request_error", "The cursor: or grok-build: qualifier must name a valid Cursor model ID.");
  assert.equal((await relay.post({ ...request("count"), model: "grok-build:grok" }, "/v1/messages/count_tokens")).status, 200);
  assert.equal(relay.upstream.requests.length, 0);

  const done = relay.logs.map((row) => row as { event: string; fields?: Record<string, unknown> })
    .filter(({ event }) => event === "request_complete").map(({ fields }) => [fields?.["model"], fields?.["route"]]);
  assert.deepEqual(done, [
    ["cursor:grok", "cursor:messages:grok-4.7"], ["grok-build:grok-4.7", "cursor:messages:grok-4.7"],
    ["grok-build:quick", "cursor:messages:grok-4.7"], ["cursor:grok", "cursor:messages:grok-4.7"],
    ["grok-build:claude-opus-5-5-high", "cursor:messages:claude-opus-5-5-high"], [undefined, "invalid_qualified"],
    ["grok-build:grok", "cursor:count_tokens:grok-4.7"],
  ]);
  assert.deepEqual(new Set((await relay.usage()).map(({ model }) => model)), new Set(["grok-4.7-high"]));
});

/** Start a chat that stops at a tool search. Return the next request without its new tool list. */
const searchTurn = async (relay: CursorRelay, ...names: readonly string[]) => {
  const first = { ...request("find"), tools: CLIENT_TOOLS };
  const { message } = await relay.hold(first, toolCall(1, 1, { query: "web" }, "ToolSearch"));
  const [use] = message.content;
  assert.ok(use?.id !== undefined);
  const next = follow(first, message, [searchResult(use.id, ...names)]);
  return { ...next, messages: [...next.messages, { role: "system", content: "after search" }] };
};

test("continues in a new chat with the full text after a tool search, and keeps that chat", async (t) => {
  const relay = await fixture(t, { cursor: { maxConversations: 1 } });
  const found = { ...await searchTurn(relay, "WebFetch"), tools: FOUND_TOOLS };
  const { message, chat } = await relay.hold(found, toolCall(1, 1, {}, "WebFetch"));
  assert.deepEqual(message.content.map(({ name }) => name), ["WebFetch"]);
  const fetched = follow(found, message, [resultFor(message.content[0] ?? {}, "page")]);
  const answer = await messageOf(await relay.resume(fetched, say("fetched"), END));
  const later = await relay.run(follow(fetched, answer, "later"), say("later reply"), END);
  assert.deepEqual((await messageOf(later)).content, [textBlock("later reply")]);

  assert.deepEqual(relay.commands("send").map((sent) => sent.chat === chat), [false, true, true]);
  const lines = historyOf(relay.prompts()[1]);
  const { id } = lines[2] as { readonly id: string };
  assert.deepEqual(lines, [SYSTEM_LINE, { role: "user", type: "text", text: "find" },
    { role: "assistant", type: "tool_use", id, name: "ToolSearch", input: { query: "web" } },
    { role: "user", type: "tool_result", tool_use_id: id, is_error: false, content: [textBlock("Tool found: WebFetch")] },
    { role: "system", type: "text", text: "after search" }]);
  assert.deepEqual(relay.commands("create").map((made) => made.tools.map(({ name }) => name)), [["Read", "ToolSearch"], ["Read", "ToolSearch", "WebFetch"]]);
});

test("starts a new chat if the list grows only at a later prompt", async (t) => {
  const relay = await fixture(t);
  const search = await searchTurn(relay, "WebFetch");
  const answer = await messageOf(await relay.resume(search, say("found it"), END));
  assert.match(JSON.stringify(relay.commands("answer")[0]?.result), /Tool not available: WebFetch\./);
  const later = await relay.run({ ...follow(search, answer, "later"), tools: FOUND_TOOLS }, say("later reply"), END);
  assert.deepEqual((await messageOf(later)).content, [textBlock("later reply")]);
  assert.equal(relay.count("create"), 2);
});

test("permits the same request again if the new chat after a tool search fails", async (t) => {
  const relay = await fixture(t);
  const found = { ...await searchTurn(relay, "WebFetch"), tools: FOUND_TOOLS };
  await refused(await relay.run(found, fault("run_failed")), CURSOR_SESSION_ERRORS.run_failed);
  assert.deepEqual((await messageOf(await relay.run(found, say("found it"), END))).content, [textBlock("found it")]);
  assert.deepEqual([relay.count("create"), relay.count("cancel")], [3, 1]);
  for (const prompt of relay.prompts().slice(1)) {
    const types = historyOf(prompt).map((line) => (line as { readonly type: string }).type);
    assert.deepEqual(["tool_use", "tool_result"].map((type) => types.filter((other) => other === type).length), [1, 1]);
  }
});

test("refuses a new tool that no search found, or a missing result, before any new chat", async (t) => {
  for (const [label, row] of [["changed", CURSOR_SESSION_ERRORS.tool_list_changed], ["missing", CURSOR_SESSION_ERRORS.tool_results_mismatch]] as const) {
    const relay = await fixture(t);
    const search = await searchTurn(relay, "WebFetch");
    const body = label === "changed" ? { ...search, tools: [...FOUND_TOOLS, { name: "Other", input_schema: { type: "object" } }] }
      : { ...search, tools: FOUND_TOOLS, messages: [...search.messages.slice(0, 2), user([searchResult("toolu_other", "WebFetch")])] };
    await refused(await relay.post(body), row);
    // The held run has no use now, so it ends.
    await until("the cancel", () => relay.count("cancel") === 1);
    assert.equal(relay.count("create"), 1);
  }
});
