import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { PassThrough, Readable } from "node:stream";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { noopLogger } from "../../src/logger.js";
import { cursorModelLookups } from "../../src/cursor-models.js";
import { buildRoutingTable, MODEL_REGISTRY, resolveModel } from "../../src/models.js";
import type { LegOutcome, ProviderMessageOptions } from "../../src/provider-handler.js";
import { err, ok } from "../../src/result.js";
import { createCursorHandlerView } from "../../src/cursor-cli-provider.js";
import { assistant, CHAT_ID, init, mcp, result, thinking, tool } from "../fixtures/cursor-events.js";
import { errorBody, fixture, issue, messageOf, request, runFailed, runFailedText, signInStderr, success, system, textBlock,
  tools, user } from "../helpers/cursor-leg-fixture.js";
import { emptyAliases } from "../helpers/provider-aliases.js";
import { CLIENT_TOOLS, FOUND_TOOLS, searchResult } from "../fixtures/tool-search.js";

const mcpStart = (name: string) => tool("mcpToolCall", name, mcp(name, { name }));
const paidRefusal = "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.";
const sse = (body: string): Record<string, unknown>[] => body.split("\n\n").flatMap((event) => {
  const line = event.split("\n").find((row) => row.startsWith("data: "));
  return line === undefined ? [] : [JSON.parse(line.slice(6))];
});
test("relays only text deltas, keeps the same content in both reply forms, and estimates counts locally", async (t) => {
  const events = [init, thinking("FAKE-CURSOR-HIDDEN"), assistant("delta"), assistant("duplicate", false), result];
  const relay = await fixture(t, { runs: { stream: { events }, folded: { events, sessionId: "00000000-0000-4000-8000-000000000002" } } });
  const count = await relay.post(request("count"), "/v1/messages/count_tokens");
  assert.equal(count.status, 200);
  assert.ok(z.object({ input_tokens: z.number().positive() }).safeParse(await count.json()).success);
  assert.deepEqual(relay.forms, []);
  const stream = await relay.post({ ...request("stream"), stream: true });
  assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
  const body = await stream.text();
  assert.match(body, /"id":"msg_cursor_[0-9a-f]{32}"/);
  assert.doesNotMatch(body, /FAKE-CURSOR-HIDDEN|duplicate|thinking/);
  const frames = sse(body);
  const delta = frames.find(({ type }) => type === "content_block_delta")?.["delta"];
  assert.deepEqual(delta, { type: "text_delta", text: "delta" });
  const folded = await relay.post({ ...request("folded"), stream: false });
  const message = await messageOf(folded);
  assert.match(message.id, /^msg_cursor_[0-9a-f]{32}$/);
  assert.deepEqual(message.content, [textBlock("delta")]);
  assert.deepEqual(message.usage, { input_tokens: 17, output_tokens: 11, cache_read_input_tokens: 23, cache_creation_input_tokens: 7 });
  assert.deepEqual(relay.forms.map(({ kind }) => kind), ["mcp-list", "status", "mcp-enable", "run", "status", "mcp-enable", "run"]);
});

test("starts one Cursor run for a paid model after explicit opt-in (TP-15)", async (t) => {
  const paidModel = "claude-opus-5-5-high";
  const relay = await fixture(t, { runs: { paid: success("paid reply") } }, { allowPaidModels: true });

  const response = await relay.post({ ...request("paid"), model: `cursor:${paidModel}` });

  assert.equal(response.status, 200);
  assert.deepEqual((await messageOf(response)).content, [textBlock("paid reply")]);
  assert.deepEqual(relay.forms.flatMap((form) => form.kind === "run" ? [form.model] : []), [paidModel]);
});

test("refuses a paid model before any CLI start when the Cursor block is empty", async (t) => {
  const relay = await fixture(t, { runs: { paid: success("paid reply") } });

  const response = await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" });

  assert.deepEqual(relay.forms.map(({ kind }) => kind), []);
  await issue(response, 400, "invalid_request_error", paidRefusal);
});

for (const enabled of [false, true, undefined]) {
  test(`TP-23: Gemini state ${enabled} cannot permit a paid Cursor model`, async t => {
    const relay = await fixture(t, { runs: {} }, {}, enabled === undefined ? {} : { gemini: { enabled } });
    await issue(await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" }), 400,
      "invalid_request_error", paidRefusal);
    assert.deepEqual(relay.forms, []);
  });
}

for (const [label, cursor, files] of [
  ["Kimi on", {}, { kimi: { enabled: true } }],
  ["Kimi off", {}, { kimi: { enabled: false } }],
  ["Cursor on", { enabled: true }, {}],
  ["Cursor auto", {}, { auto: true }],
] as const) {
  test(`TP-23: ${label} does not allow paid Cursor use`, async t => {
    const relay = await fixture(t, { runs: {} }, cursor, files);
    await issue(await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" }), 400,
      "invalid_request_error", paidRefusal);
    assert.deepEqual(relay.forms, []);
  });
}

test("refuses a paid model with explicit opt-out before any Cursor CLI start (TP-92)", async (t) => {
  const relay = await fixture(t, { runs: {} }, { allowPaidModels: false });

  const response = await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" });

  await issue(response, 400, "invalid_request_error",
    paidRefusal);
  assert.deepEqual(relay.forms, []);
});

test("refuses a paid Cursor pin at every effort without a paid opt-in", async (t) => {
  const relay = await fixture(t, { runs: {} });
  for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
    const body = { ...request("paid"), model: "cursor:claude-opus-5-5", output_config: { effort },
      allowPaidModels: true, provider: "cursor", billing: "included", verified: true };
    await issue(await relay.post(body), 400, "invalid_request_error", paidRefusal);
  }
  assert.deepEqual(relay.forms, []);
});

test("refuses the final paid ID from a Cursor alias before any CLI run (TP-23, TP-46)", async (t) => {
  const relay = await fixture(t, { runs: {} }, { aliases: { paid: "gpt-6.3-astra" } });
  const body = { ...request("paid"), model: "cursor:paid", output_config: { effort: "low" } };

  await issue(await relay.post(body), 400, "invalid_request_error", paidRefusal);
  assert.deepEqual(relay.forms, []);
});

test("bare Cursor families send the mapped CLI ID and get the fixed reply when off (TP-103, TP-105)", async (t) => {
  const relay = await fixture(t, { runs: {
    grok: success("grok reply"), composer: success("composer reply", "00000000-0000-4000-8000-000000000002"),
  } }, {}, { gemini: { enabled: false } });
  for (const name of ["grok", "composer"]) {
    const response = await relay.post({ ...request(name), model: name, output_config: { effort: "medium" } });
    assert.equal(response.status, 200);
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
  assert.deepEqual(relay.forms.flatMap(form => form.kind === "run" ? [form.model] : []), ["grok-4.7-medium", "composer-2.5"]);
  assert.equal(relay.upstream.requests.length, 0);
});

test("refuses a simulated paid effort from a bare Cursor family without startup (TP-23)", async t => {
  const { table } = buildRoutingTable(MODEL_REGISTRY, emptyAliases(), { cursorFamilies: true });
  const resolved = resolveModel(table, "grok");
  assert.equal(resolved.kind, "resolved");
  assert.equal(resolved.target.provider, "cursor");
  const row = cursorModelLookups.billing("grok-4.7-medium");
  assert.ok(row);
  const events: string[] = [];
  const view = createCursorHandlerView({ startup: async () => { events.push("start"); return err("binary_missing"); },
    isClosing: () => false, close: async () => {} }, { allowPaidModels: false, maxRunOutputTokens: 1024 },
  { log: (_level, event) => { events.push(event); } }, { ...cursorModelLookups,
    billing: id => id === "grok-4.7-medium" ? { ...row, billing: "paid-only" } : cursorModelLookups.billing(id) });
  const req = new IncomingMessage(new Socket());
  t.after(() => { req.socket.destroy(); });
  const res = new ServerResponse(req);
  const body = { ...request("paid effort"), model: "grok", output_config: { effort: "medium" } };
  await view.handleMessages(req, res, Buffer.alloc(0), body, resolved.target.id);
  assert.equal(res.statusCode, 400);
  assert.deepEqual(events, ["cursor_model_not_in_pool"]);
});

test("TP-123: auto Cursor refuses invalid and paid requests before two valid requests share startup", async t => {
  let allow = () => {};
  const permit = new Promise<void>(resolve => { allow = resolve; });
  let holdStartup = false;
  const relay = await fixture(t, { runs: {
    first: success("first reply"), second: success("second reply", "00000000-0000-4000-8000-000000000002"),
  } }, {}, { auto: true, allowPrepare: async () => { if (holdStartup) await permit; return true; } });

  await issue(await relay.post({ ...request("bad id"), model: "cursor:bad id" }), 400,
    "invalid_request_error", "The cursor: qualifier must name a valid Cursor model ID.");
  await issue(await relay.post({ ...request("unknown id"), model: "cursor:fixture-unknown" }), 400,
    "invalid_request_error", "Subswitch has no verified billing for this Cursor model.");
  await issue(await relay.post({ ...request("bad body"), max_tokens: 0 }), 400,
    "invalid_request_error", "The request is not a valid Cursor Messages request.");
  await issue(await relay.post({ ...request("paid"), model: "cursor:claude-opus-5-5-high" }), 400,
    "invalid_request_error", paidRefusal);
  await issue(await relay.post({ ...request("paid family"), model: "cursor:opus" }), 400,
    "invalid_request_error", paidRefusal);
  assert.deepEqual(relay.preparedPorts, []);
  assert.deepEqual(relay.forms, []);
  await assert.rejects(relay.workspaces(), { code: "ENOENT" });

  let received = () => {};
  const uploads = new Promise<void>(resolve => { received = resolve; });
  let remaining = 2;
  relay.server.on("request", req => req.once("end", () => { if (--remaining === 0) received(); }));
  holdStartup = true;
  const replies = Promise.all([relay.post(request("first")), relay.post(request("second"))]);
  try {
    await Promise.race([uploads, replies.then(() => assert.fail("Replies arrived before startup"))]);
    await setImmediate();
    assert.deepEqual(relay.preparedPorts, [relay.port]);
    assert.deepEqual(relay.forms, []);
  } finally {
    allow();
    await replies.catch(() => {});
  }
  const responses = await replies;
  assert.deepEqual(responses.map(reply => reply.status), [200, 200]);
  assert.deepEqual(await Promise.all(responses.map(async reply => (await messageOf(reply)).content)),
    [[textBlock("first reply")], [textBlock("second reply")]]);
  assert.deepEqual(relay.preparedPorts, [relay.port]);
});

test("keeps both captured limits when Cursor turns off and back on before startup", async (t) => {
  let capture = (): void => {};
  const captured = new Promise<void>((resolve) => { capture = resolve; });
  const chunks = ["a".repeat(200), "b".repeat(200), "c".repeat(200)] as const;
  const capped = { events: [init, ...chunks.map((text) => assistant(text))], hold: true };
  const relay = await fixture(t, { runs: { old: capped, new: capped } },
    { allowPaidModels: true, maxRunOutputTokens: 100, maxConcurrentRuns: 1 }, {
      onSnapshot: capture,
    });
  const paidModel = "cursor:claude-opus-5-5-high";
  const raw = JSON.stringify({ ...request("old"), model: paidModel });
  const pending = new PassThrough();
  const options = { method: "POST", signal: AbortSignal.timeout(5000), redirect: "error", duplex: "half",
    headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(raw)) },
    body: Readable.toWeb(pending) } as const;
  const reply = fetch(`http://127.0.0.1:${relay.port}/v1/messages`, options);
  void reply.catch(() => {});
  try {
    pending.write(raw.slice(0, 1));
    await Promise.race([captured, reply.then(() => assert.fail("The body is incomplete"))]);
    relay.reload({ enabled: false }, "Ask about {id}.");
    const off = await relay.post({ ...request("off"), model: paidModel });
    assert.equal(off.status, 400);
    assert.deepEqual(await off.json(), errorBody("invalid_request_error", "Cursor is not turned on. Ask about cursor."));
    const next = relay.reload({ allowPaidModels: false, maxRunOutputTokens: 50, maxConcurrentRuns: 1, binaryPath: "/unused/fixture" });
    assert.equal(next.config.providers.cursor.binaryPath, "/unused/fixture");
    assert.deepEqual(relay.preparedPorts, []);
    await issue(await relay.post({ ...request("new"), model: paidModel }), 400, "invalid_request_error",
      paidRefusal);
    const count = await relay.post({ ...request("new"), model: paidModel }, "/v1/messages/count_tokens");
    assert.equal(count.status, 200);
    assert.ok(z.object({ input_tokens: z.number().positive() }).safeParse(await count.json()).success);
    assert.deepEqual(relay.forms, []);
    assert.deepEqual(relay.preparedPorts, []);
    const newResponse = await relay.post(request("new"));
    assert.equal(newResponse.status, 200);
    const newReply = await messageOf(newResponse);
    assert.equal(newReply.stop_reason, "max_tokens");
    assert.deepEqual(newReply.content, [textBlock(chunks[0])]);
    assert.partialDeepStrictEqual(newReply.usage, { output_tokens: 50 });
    pending.end(raw.slice(1));
    const oldResponse = await reply;
    assert.equal(oldResponse.status, 200);
    const oldReply = await messageOf(oldResponse);
    assert.equal(oldReply.stop_reason, "max_tokens");
    assert.deepEqual(oldReply.content, [textBlock(chunks.slice(0, 2).join(""))]);
    assert.partialDeepStrictEqual(oldReply.usage, { output_tokens: 100 });
    assert.deepEqual(relay.preparedPorts, [relay.port]);
  } finally {
    pending.destroy();
  }
});

test("refuses invalid and unpaid Cursor requests and estimates tokens without a startup call", async () => {
  let starts = 0;
  const view = createCursorHandlerView({ startup: () => { starts++; return Promise.resolve(err("binary_missing")); },
    isClosing: () => false, close: async () => {} }, { allowPaidModels: false, maxRunOutputTokens: 1024 }, noopLogger);
  const req = new IncomingMessage(new Socket());
  try {
    const bad = new ServerResponse(req);
    await view.handleMessages(req, bad, Buffer.alloc(0), { ...request("invalid"), max_tokens: 0 }, "composer-2.5");
    const unpaid = new ServerResponse(req);
    const paid = { ...request("paid"), model: "cursor:claude-opus-5-5" };
    await view.handleMessages(req, unpaid, Buffer.alloc(0), paid, "claude-opus-5-5");
    const count = new ServerResponse(req);
    await view.handleCountTokens(req, count, Buffer.from(JSON.stringify(paid)));

    assert.deepEqual({ invalid: bad.statusCode, unpaid: unpaid.statusCode, count: count.statusCode, starts },
      { invalid: 400, unpaid: 400, count: 200, starts: 0 });
  } finally { req.socket.destroy(); }
});

test("bounds the wait for a Cursor record that does not start in time", async (t) => {
  const start = new AbortController();
  const relay = await fixture(t, { runs: {} }, { requestTimeoutMs: 100 }, {
    allowPrepare: async () => { await delay(2000, undefined, { signal: start.signal }).catch(() => {}); return false; },
  });
  try {
    const reply = await Promise.race([relay.post(request("wait")),
      delay(1000, undefined, { ref: false }).then(() => assert.fail("Cursor startup did not time out"))]);
    await issue(reply, 504, "api_error",
      "Subswitch timed out while it prepared Cursor. Subswitch tries the start again on the next valid request after 30 seconds.");
    assert.deepEqual(relay.forms, []);
  } finally {
    start.abort();
  }
});

test("returns the exact outcome from the Cursor core (TP-63)", async () => {
  const outcome: LegOutcome = { kind: "sign_in_failed", reason: "upstream_auth",
    error: { kind: "auth", message: "Fixture sign-in failure" } };
  const options: ProviderMessageOptions = { handOff: { mode: "take" } };
  const startup = Promise.resolve(ok({
    async handlePrepared(_res: ServerResponse, _request: unknown, received?: ProviderMessageOptions) {
      assert.equal(received, options);
      return outcome;
    },
  }));
  const view = createCursorHandlerView({ startup: () => startup, isClosing: () => false, close: async () => {} },
    { allowPaidModels: true, maxRunOutputTokens: 1024 }, noopLogger);
  const req = new IncomingMessage(new Socket());
  try {
    assert.equal(await view.handleMessages(req, new ServerResponse(req), Buffer.alloc(0), request("fixture"), "composer-2.5", options), outcome);
  } finally { req.socket.destroy(); }
});

test("releases a closed response before the Cursor record is ready", async (t) => {
  const start = new AbortController();
  t.after(() => start.abort());
  const relay = await fixture(t, { runs: {} }, {}, {
    allowPrepare: async () => { await delay(2000, undefined, { signal: start.signal }).catch(() => {}); return false; },
  });
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const parsed = request("disconnect");
  const waiting = relay.handler.handleMessages(req, res, Buffer.from(JSON.stringify(parsed)), parsed, "composer-2.5");
  try {
    res.emit("close");
    await Promise.race([waiting, delay(500, undefined, { ref: false }).then(() => assert.fail("The response still waits for startup"))]);
    assert.deepEqual(relay.forms, []);
  } finally {
    start.abort();
    req.socket.destroy();
    await waiting;
  }
});

test("closes the original registry once after a snapshot turns Cursor off", async (t) => {
  const relay = await fixture(t, { runs: { first: success("reply") } });
  assert.equal((await messageOf(await relay.post(request("first")))).stop_reason, "end_turn");
  assert.equal((await relay.workspaces()).length, 1);
  relay.reload({ enabled: false });
  assert.equal((await relay.workspaces()).length, 1);
  const close = relay.handler.close?.();
  assert.ok(close);
  assert.equal(relay.handler.close?.(), close);
  await close;
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual(await relay.configs(), ["cli"]);
  assert.deepEqual((await relay.usage()).map(({ outcome }) => outcome), ["end_turn"]);
});

test("refuses a prompt over the echo cap before any Cursor CLI start", async (t) => {
  const relay = await fixture(t, { runs: {} });

  const response = await relay.post(request('"'.repeat(2 * 1024 * 1024)));

  await issue(response, 400, "invalid_request_error", "The request exceeds a Cursor input size limit.");
  assert.deepEqual(relay.forms, []);
});

test("returns one tool call in a window, stops the group, and records estimated usage", async (t) => {
  const relay = await fixture(t, { runs: { one: { events: [init, mcpStart("alpha")], hold: true } } });
  const response = await relay.post(request("one"));
  assert.equal(response.status, 200);
  const message = await messageOf(response);
  assert.equal(message.stop_reason, "tool_use");
  assert.equal(message.content.length, 1);
  assert.match(message.content[0]?.id ?? "", /^toolu_[0-9a-f]{32}$/);
  assert.deepEqual(message.content[0], { type: "tool_use", id: message.content[0]?.id, name: "alpha", input: { name: "alpha" } });
  assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
  const rows = await relay.usage();
  const bytes = Buffer.byteLength("one" + system + JSON.stringify(tools));
  assert.deepEqual(rows.map(({ source, outcome, inputTokens }) => ({ source, outcome, inputTokens })),
    [{ source: "estimate", outcome: "tool_use", inputTokens: 8000 + Math.ceil(bytes / 4) }]);
});

test("rejects a tool run that exits before the relay stops it", async (t) => {
  const relay = await fixture(t, { runs: { early: { events: [init, mcpStart("alpha")], exit: 1 } } }, { toolCallWindowMs: 2000 });
  await runFailed(await relay.post(request("early")));
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual((await relay.usage()).map(({ outcome, source }) => [outcome, source]), [["error", "estimate"]]);
});

test("resumes ordered tool results and reports late sibling names as not run", async (t) => {
  const relay = await fixture(t, { runs: {
    pair: { events: [init, mcpStart("alpha"), mcpStart("beta")], hold: true, onTerm: [mcpStart("late")] },
    after: success("resumed"),
  } });
  const first = request("pair");
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const message = await messageOf(response);
  assert.equal(message.stop_reason, "tool_use");
  assert.deepEqual(message.content.map((block) => block.name), ["alpha", "beta"]);
  const results = message.content.map((block) =>
    ({ type: "tool_result", tool_use_id: block.id, content: `result-${block.name}` }));
  const resumed = await relay.post({ ...first, messages: [...first.messages,
    { role: "assistant", content: message.content }, user([...results, textBlock("after")])] });
  assert.equal(resumed.status, 200);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("resumed")]);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 2);
  assert.equal(runs[0]?.cwd, runs[1]?.cwd);
  const lines = runs[1]?.stdin.split("\n") ?? [];
  assert.deepEqual(lines.slice(0, 2).map((line) => JSON.parse(line)), results);
  assert.match(lines[2] ?? "", /late.*did not run/);
  assert.equal(lines[3], "after");
  const resumeForm = relay.forms.at(-1);
  assert.ok(resumeForm?.kind === "run" && resumeForm.resume === CHAT_ID);
  assert.equal(relay.forms.filter(({ kind }) => kind === "mcp-enable").length, 1);
});

test("resumes two parallel tool calls when the second result comes first, and keeps the chat after that", async (t) => {
  const relay = await fixture(t, { runs: {
    pair: { events: [init, mcpStart("alpha"), mcpStart("beta")], hold: true },
    after: success("resumed"),
    last: success("continued"),
  } });
  const first = request("pair");
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const message = await messageOf(response);
  assert.deepEqual(message.content.map((block) => block.name), ["alpha", "beta"]);
  const [alpha, beta] = message.content.map((block) =>
    ({ type: "tool_result", tool_use_id: block.id, content: `result-${block.name}` }));
  assert.ok(alpha !== undefined && beta !== undefined);
  const second = [...first.messages, { role: "assistant", content: message.content }, user([beta, alpha, textBlock("after")])];
  const resumed = await relay.post({ ...first, messages: second });
  assert.equal(resumed.status, 200);
  const reply = await messageOf(resumed);
  assert.deepEqual(reply.content, [textBlock("resumed")]);
  const continued = await relay.post({ ...first, messages: [...second, { role: "assistant", content: reply.content }, user("last")] });
  assert.equal(continued.status, 200);
  assert.deepEqual((await messageOf(continued)).content, [textBlock("continued")]);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 3);
  assert.deepEqual(runs[1]?.stdin.split("\n").slice(0, 2).map((line) => JSON.parse(line)), [alpha, beta]);
});

test("passes a call that breaks the tool schema to the client unchanged and its error result back to the CLI", async (t) => {
  const relay = await fixture(t, { runs: {
    "bad-read": { events: [init, tool("mcpToolCall", "bad-read", mcp("Read", { path: "/fixture/package.json" }))], hold: true },
    after: success("retried"),
  } });
  const read = { name: "Read", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } };
  const first = { ...request("bad-read"), tools: [read] };
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const message = await messageOf(response);
  assert.equal(message.stop_reason, "tool_use");
  assert.deepEqual(message.content.map(({ name, input }) => ({ name, input })), [{ name: "Read", input: { path: "/fixture/package.json" } }]);
  const failure = { type: "tool_result", tool_use_id: message.content[0]?.id, is_error: true,
    content: "<tool_use_error>InputValidationError: The required parameter `file_path` is missing</tool_use_error>" };
  const resumed = await relay.post({ ...first, messages: [...first.messages,
    { role: "assistant", content: message.content }, user([failure, textBlock("after")])] });
  assert.equal(resumed.status, 200);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("retried")]);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 2);
  const [line] = runs[1]?.stdin.split("\n") ?? [];
  assert.deepEqual(JSON.parse(line ?? ""), failure);
});

test("PROVIDER-ISOLATION Cursor: client thinking and headers do not reach the CLI", async (t) => {
  const relay = await fixture(t, { runs: { open: success("answer"), next: success("again") } });
  const headers = { "content-type": "application/json", authorization: "Bearer isolation-client-bearer",
    "x-api-key": "isolation-client-key", "anthropic-beta": "isolation-client-beta" };
  const send = (body: unknown) => fetch(`http://127.0.0.1:${relay.port}/v1/messages`,
    { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(7000) });
  const first = request("open");
  const response = await send(first);
  assert.equal(response.status, 200);
  const answer = { role: "assistant", content: [
    { type: "thinking", thinking: "isolation-private-thought", signature: "isolation-private-signature" },
    { type: "redacted_thinking", data: "isolation-private-redacted" },
    ...(await messageOf(response)).content] };
  const resumed = await send({ ...first, messages: [...first.messages, answer, user("next")] });
  assert.equal(resumed.status, 200);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("again")]);
  assert.equal(relay.upstream.requests.length, 0);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 2);
  const seen = JSON.stringify(await relay.trace()) + await readFile(join(runs[0]?.cwd ?? "", "AGENTS.md"), "utf8");
  assert.doesNotMatch(seen, /isolation-(?:private|client)/);
});

test("starts a new chat from user and later system messages and resumes it", async (t) => {
  const reminder = "<system-reminder>context</system-reminder>";
  const system = (content: unknown) => ({ role: "system", content });
  const relay = await fixture(t, { runs: { after: success("answer"), late: success("again") } });
  const first = { ...request("open"), messages: [user([textBlock(reminder)]), user("open"), system("after")] };
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const answer = { role: "assistant", content: (await messageOf(response)).content };
  const resumed = await relay.post({ ...first, messages: [...first.messages, answer, user("next"), system([textBlock("late")])] });
  assert.equal(resumed.status, 200);
  assert.deepEqual((await messageOf(resumed)).content, [textBlock("again")]);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.deepEqual(runs.map(({ stdin }) => stdin.split("\n")), [[reminder, "open", "after"], ["next", "late"]]);
  assert.equal(runs[0]?.cwd, runs[1]?.cwd);
  const forms = relay.forms.filter((form) => form.kind === "run");
  assert.ok(forms[1]?.kind === "run" && forms[1].resume === CHAT_ID);
});

test("rejects histories that do not match after an edit, rewind, or relay restart", async (t) => {
  const relay = await fixture(t, { runs: { first: success("answer") } });
  const first = request("first");
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const answer = { role: "assistant", content: (await messageOf(response)).content };
  const historyError = (reply: Response) => issue(reply, 400, "invalid_request_error",
    "The conversation history does not match an active Cursor session. Start a new session, or use /compact.");
  const follow = (head: readonly unknown[]) => ({ ...first, messages: [...head, user("next")] });
  await historyError(await relay.post(follow([user("edited"), answer])));
  await relay.handler.close?.();
  const restarted = await fixture(t, {});
  await historyError(await restarted.post(follow([...first.messages, answer])));
  assert.deepEqual(restarted.forms, []);
  assert.equal(relay.forms.filter(({ kind }) => kind === "run").length, 1);
});

test("keeps equal histories in different chats and refuses to resume either", async (t) => {
  const relay = await fixture(t, { runs: { same: { ...success("same answer"), workspaceSession: true } } });
  const first = request("same");
  const a = await relay.post(first);
  assert.equal(a.status, 200);
  const aReply = await messageOf(a);
  const b = await relay.post(first);
  assert.equal(b.status, 200);
  assert.deepEqual((await messageOf(b)).content, aReply.content);
  const runs = relay.forms.filter((form) => form.kind === "run");
  assert.equal(runs.length, 2);
  assert.notEqual(runs[0]?.workspace.cwd, runs[1]?.workspace.cwd);
  assert.ok(runs.every((run) => run.resume === undefined));
  await issue(await relay.post({ ...first, messages: [...first.messages, { role: "assistant", content: aReply.content }, user("next")] }),
    400, "invalid_request_error", "The Cursor session can not resume. Start a new session, or use /compact.");
});

test("releases a busy chat's slot and bounds concurrent runs in distinct workspaces", async (t) => {
  const relay = await fixture(t, { runs: {
    first: success("first"), busy: { events: [init, assistant("busy-only")], hold: true },
    other: { events: [init, assistant("other-only")], sessionId: "00000000-0000-4000-8000-000000000002", hold: true },
  } }, { maxConcurrentRuns: 2 });
  const first = request("first");
  const initial = await relay.post(first);
  assert.equal(initial.status, 200);
  const content = (await messageOf(initial)).content;
  const follow = { ...first, messages: [...first.messages, { role: "assistant", content }, user("busy")], stream: true };
  const controller = new AbortController();
  t.after(() => controller.abort());
  const busy = await relay.post(follow, undefined, controller.signal);
  assert.equal(busy.status, 200);
  await issue(await relay.post(follow), 429, "rate_limit_error", "The Cursor session already has a request in progress.");
  const other = await relay.post({ ...request("other"), stream: true }, undefined, controller.signal);
  assert.equal(other.status, 200);
  await issue(await relay.post(request("over")), 429, "rate_limit_error", "Cursor CLI has reached the providers.cursor.maxConcurrentRuns limit.");
  const busyText = await busy.body?.getReader().read();
  const otherText = await other.body?.getReader().read();
  assert.match(Buffer.from(busyText?.value ?? []).toString(), /busy-only/);
  assert.match(Buffer.from(otherText?.value ?? []).toString(), /other-only/);
  assert.doesNotMatch(Buffer.from(busyText?.value ?? []).toString(), /other-only/);
  assert.doesNotMatch(Buffer.from(otherText?.value ?? []).toString(), /busy-only/);
  const runs = relay.forms.filter((form) => form.kind === "run");
  assert.equal(runs.length, 3);
  assert.notEqual(runs[1]?.workspace.cwd, runs[2]?.workspace.cwd);
  controller.abort();
});

test("runs two new chats at once in separate workspaces", { timeout: 8000 }, async (t) => {
  const relay = await fixture(t, { runs: {
    left: { events: [init, assistant("left-only")], hold: true },
    right: { events: [init, assistant("right-only")], hold: true },
  } }, { maxConcurrentRuns: 2 });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const responses = await Promise.all(["left", "right"].map((side) =>
    relay.post({ ...request(side), stream: true }, undefined, controller.signal)));
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
  assert.equal((await relay.workspaces()).length, 2);
  for (const [index, side] of ["left", "right"].entries()) {
    const reader = responses[index]?.body?.getReader();
    let body = "";
    for (let i = 0; i < 30 && !body.includes(`${side}-only`); i++) {
      const part = await reader?.read();
      if (!part || part.done) break;
      body += Buffer.from(part.value).toString();
    }
    assert.ok(body.includes(`${side}-only`));
    assert.ok(!body.includes(`${side === "left" ? "right" : "left"}-only`));
  }
  controller.abort();
});

for (const [label, limits] of [["total", { requestTimeoutMs: 800 }], ["idle", { streamIdleTimeoutMs: 400 }]] as const) {
  test(`stops the group at the ${label} timeout and records the attempt`, async (t) => {
    const relay = await fixture(t, { runs: { timeout: { events: [init], hold: true } } }, limits);
    await issue(await relay.post(request("timeout")), 504, "api_error", "Cursor CLI timed out.");
    assert.deepEqual(await relay.workspaces(), []);
    const rows = await relay.usage();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.source, "estimate");
    assert.equal(rows[0]?.outcome, "error");
    assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
  });
}

test("does not take a slot or start a CLI process for an already closed response", async (t) => {
  const relay = await fixture(t, { runs: { good: success("good") } }, { maxConcurrentRuns: 1 });
  for (const closed of ["ended", "destroyed"]) {
    const req = new IncomingMessage(new Socket());
    const res = new ServerResponse(req);
    if (closed === "ended") res.end();
    else res.destroy();
    const input = request("bad");
    await relay.handler.handleMessages(req, res, Buffer.from(JSON.stringify(input)), input, "composer-2.5");
    assert.deepEqual(relay.forms, []);
  }
  const response = await relay.post(request("good"));
  assert.equal(response.status, 200);
  await response.text();
});

test("removes a cancelled new chat and records one stopped run", { timeout: 8000 }, async (t) => {
  const relay = await fixture(t, { runs: { cancel: { events: [init, assistant("started")], hold: true } } });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await relay.post({ ...request("cancel"), stream: true }, undefined, controller.signal);
  assert.equal(response.status, 200);
  controller.abort();
  for (let i = 0; i < 50 && (await relay.workspaces()).length > 0; i++) await delay(20);
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual(await relay.configs(), ["cli"]);
  assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]), [["estimate", "stopped"]]);
});

test("stops a new chat at max_tokens and removes both workspace folders", async (t) => {
  const relay = await fixture(t, { runs: { capped: { events: [init, assistant("0123456789")], hold: true } } }, { maxRunOutputTokens: 2 });
  const response = await relay.post(request("capped"));
  assert.equal(response.status, 200);
  assert.equal((await messageOf(response)).stop_reason, "max_tokens");
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual(await relay.configs(), ["cli"]);
  assert.equal((await relay.trace()).filter(({ kind }) => kind === "term").length, 1);
});

for (const capped of [false, true]) {
  test(`refuses another turn after a resumed run ${capped ? "stops mid-text" : "fails"}`, async (t) => {
    const relay = await fixture(t, { runs: { first: success("ok"), next: { events: [init, assistant("long text")] } } });
    const initial = request("first");
    const response = await relay.post(initial);
    assert.equal(response.status, 200);
    const follow = { ...initial, max_tokens: capped ? 1 : 1024,
      messages: [...initial.messages, { role: "assistant", content: (await messageOf(response)).content }, user("next")] };
    const resumed = await relay.post(follow);
    if (capped) assert.equal((await messageOf(resumed)).stop_reason, "max_tokens");
    else await runFailed(resumed);
    await issue(await relay.post(follow), 400, "invalid_request_error", "The Cursor session can not resume. Start a new session, or use /compact.");
    assert.equal(relay.forms.filter(({ kind }) => kind === "run").length, 2);
  });
}

test("does not stream a different chat's text if the resumed session ID changes", async (t) => {
  const relay = await fixture(t, { runs: {
    first: success("first"), next: success("FAKE-CURSOR-WRONG-CHAT", "00000000-0000-4000-8000-000000000002"),
  } });
  const first = request("first");
  const response = await relay.post(first);
  assert.equal(response.status, 200);
  const content = (await messageOf(response)).content;
  await runFailed(await relay.post({ ...first, stream: true,
    messages: [...first.messages, { role: "assistant", content }, user("next")] }));
});

test("counts write cache and not read cache in the conversation budget", async (t) => {
  const relay = await fixture(t, { runs: { first: success("first"), second: success("second") } }, { maxConversationTokens: 35 });
  const initial = request("first");
  const a = await relay.post(initial);
  assert.equal(a.status, 200);
  const follow = (head: readonly unknown[], content: unknown, prompt: string) =>
    [...head, { role: "assistant", content }, user(prompt)];
  const second = follow(initial.messages, (await messageOf(a)).content, "second");
  const b = await relay.post({ ...initial, messages: second });
  assert.equal(b.status, 200);
  const third = follow(second, (await messageOf(b)).content, "third");
  await issue(await relay.post({ ...initial, messages: third }), 400, "invalid_request_error",
    "The Cursor session exceeds providers.cursor.maxConversationTokens. Start a new session, or use /compact.");
  assert.equal(relay.forms.filter(({ kind }) => kind === "run").length, 2);
});

test("records and charges the stdin size of a near-1 MiB tool result in a stopped resume", async (t) => {
  const relay = await fixture(t, { runs: {
    call: { events: [init, mcpStart("alpha")], hold: true }, large: { events: [init, mcpStart("beta")], hold: true },
  } }, { maxConversationTokens: 10_000 });
  const first = request("call");
  const initial = await relay.post(first);
  assert.equal(initial.status, 200);
  const message = await messageOf(initial);
  const frame = { type: "tool_result", tool_use_id: message.content[0]?.id, content: "x".repeat(1024 * 1024 - 256) };
  const messages = [...first.messages, { role: "assistant", content: message.content }, user([frame, textBlock("large")])];
  const reply = await relay.post({ ...first, messages });
  assert.equal(reply.status, 200);
  const stopped = await messageOf(reply);
  assert.equal(stopped.stop_reason, "tool_use");
  await issue(await relay.post({ ...first, messages: [...messages, { role: "assistant", content: stopped.content },
    user([{ type: "tool_result", tool_use_id: stopped.content[0]?.id, content: "done" }])] }), 400, "invalid_request_error",
    "The Cursor session exceeds providers.cursor.maxConversationTokens. Start a new session, or use /compact.");
  const usage = await relay.usage();
  assert.equal(usage.length, 2);
  assert.equal(usage[1]?.source, "estimate");
  assert.equal(usage[1]?.inputTokens, Math.ceil(Buffer.byteLength(`${JSON.stringify(frame)}\nlarge`) / 4));
});

test("reports fixed errors before and after the SSE head and keeps diagnostics out of replies and logs", async (t) => {
  const stderr = "FAKE-CURSOR-STDERR";
  const raw = "FAKE-CURSOR-RAW-EVENT";
  const relay = await fixture(t, { runs: {
    absent: { events: [init, { type: "future", raw }], stderr },
    partial: { events: [init, assistant("visible"), { type: "future", raw }], stderr },
    exit: { events: [init, assistant("visible"), result], stderr, exit: 1 },
    resultError: { events: [init, assistant("visible"), { ...result, subtype: "error", is_error: true, raw }], stderr: signInStderr, exit: 1 },
  } });
  await runFailed(await relay.post({ ...request("absent"), stream: true }));
  for (const prompt of ["partial", "exit", "resultError"]) {
    const streamed = await relay.post({ ...request(prompt), stream: true });
    assert.equal(streamed.status, 200);
    const body = await streamed.text();
    assert.doesNotMatch(body, /FAKE-CURSOR|message_stop|message_delta/);
    const frames = sse(body);
    const error = errorBody("api_error", runFailedText);
    assert.deepEqual(frames.filter(({ type }) => type === "error"), [error]);
    assert.deepEqual(frames.at(-1), error);
  }
  assert.doesNotMatch(JSON.stringify(relay.logs), /FAKE-CURSOR|00000000-0000-4000/);
  assert.deepEqual(await relay.workspaces(), []);
  assert.deepEqual((await relay.usage()).map(({ source, outcome }) => [source, outcome]),
    [["estimate", "error"], ["estimate", "error"], ["estimate", "error"], ["estimate", "error"]]);
});

test("starts one Cursor run with grok-4.7-high for cursor:grok from the included pool (TP-53)", async (t) => {
  const relay = await fixture(t, { runs: { grok: success("grok reply") } });

  const response = await relay.post({ ...request("grok"), model: "cursor:grok" });

  assert.equal(response.status, 200);
  assert.deepEqual((await messageOf(response)).content, [textBlock("grok reply")]);
  assert.deepEqual(relay.forms.flatMap((form) => form.kind === "run" ? [form.model] : []), ["grok-4.7-high"]);
});

test("sends only declared wire IDs for family, version and old Cursor pins", async (t) => {
  const relay = await fixture(t, { runs: { hello: success("reply") } });
  for (const name of ["grok", "grok-4.7", "grok-4.7-high", "cursor-grok-4.6-high"]) {
    const body = { ...request("hello"), model: `cursor:${name}`, output_config: { effort: "medium" } };
    const response = await relay.post(body);
    assert.equal(response.status, 200);
    assert.deepEqual((await messageOf(response)).content, [textBlock("reply")]);
  }
  await issue(await relay.post({ ...request("hello"), model: "cursor:-bad" }), 400,
    "invalid_request_error", "The cursor: qualifier must name a valid Cursor model ID.");
  assert.deepEqual(relay.forms.flatMap((form) => form.kind === "run" ? [form.model] : []),
    ["grok-4.7-medium", "grok-4.7-medium", "grok-4.7-high", "cursor-grok-4.6-high"]);
});

test("logs a fixed label for unsupported effort and keeps the default Cursor wire ID", async (t) => {
  const relay = await fixture(t, { runs: { hello: success("reply") } });
  const response = await relay.post({ ...request("hello"), model: "cursor:grok",
    output_config: { effort: "client-text-fixture" } });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(relay.logs.filter((row) => JSON.stringify(row).includes("unsupported_effort_dropped")),
    [{ event: "unsupported_effort_dropped", fields: { provider: "cursor", effort: "other" } }]);
  assert.doesNotMatch(JSON.stringify(relay.logs), /client-text-fixture/);
  assert.deepEqual(relay.forms.flatMap((form) => form.kind === "run" ? [form.model] : []), ["grok-4.7-high"]);
});

test("requires a specific paid Cursor model and refuses unknown IDs even after opt-in", async (t) => {
  const relay = await fixture(t, { runs: { hello: success("reply") } }, { allowPaidModels: true });
  await issue(await relay.post({ ...request("hello"), model: "cursor:unknown-model" }), 400,
    "invalid_request_error", "Subswitch has no verified billing for this Cursor model.");
  await issue(await relay.post({ ...request("hello"), model: "cursor:opus" }), 400,
    "invalid_request_error", "To use this paid Cursor model, select a specific version or CLI ID.");
  assert.deepEqual(relay.preparedPorts, []);
  assert.deepEqual(relay.forms, []);
});

test("refuses a tool continuation at a changed Cursor effort and resumes it at the original effort", async (t) => {
  const relay = await fixture(t, { runs: { tool: { events: [init, mcpStart("alpha")], hold: true }, after: success("resumed") } });
  const first = { ...request("tool"), model: "cursor:grok", output_config: { effort: "high" } };
  const message = await messageOf(await relay.post(first));
  assert.equal(message.stop_reason, "tool_use");
  const toolResult = { type: "tool_result", tool_use_id: message.content[0]?.id, content: "fixture" };
  const follow = { ...first, messages: [...first.messages, { role: "assistant", content: message.content },
    user([toolResult, textBlock("after")])] };
  const originalForms = [...relay.forms];
  await issue(await relay.post({ ...follow, output_config: { effort: "medium" } }), 400,
    "invalid_request_error", "The conversation history does not match an active Cursor session. Start a new session, or use /compact.");
  assert.deepEqual(relay.forms, originalForms);
  assert.deepEqual((await messageOf(await relay.post(follow))).content, [textBlock("resumed")]);
  const run = relay.forms.at(-1);
  assert.ok(run?.kind === "run" && run.model === "grok-4.7-high" && run.resume === CHAT_ID);
});

const SECOND_CHAT = "00000000-0000-4000-8000-000000000002";
const FOUND_LINE = '{"role":"system","type":"text","text":"after search"}';
const runCall = (name: string, sessionId = CHAT_ID) => ({ sessionId, events: [init, mcpStart(name)], hold: true });
/** Start a chat that stops at a tool search. Return the next request without its tool list. */
const searchTurn = async (relay: Awaited<ReturnType<typeof fixture>>, ...names: string[]) => {
  const first = { ...request("find"), tools: CLIENT_TOOLS };
  const call = await messageOf(await relay.post(first));
  const [use] = call.content;
  assert.ok(use?.id !== undefined);
  assert.equal(use.name, "ToolSearch");
  return { ...first, messages: [...first.messages, { role: "assistant", content: call.content },
    user([searchResult(use.id, ...names)]), { role: "system", content: "after search" }] };
};
const runsOf = (relay: Awaited<ReturnType<typeof fixture>>) => relay.forms.flatMap((form) => form.kind === "run" ? [form.resume] : []);

test("continues in a new chat with the full text after a tool search, and keeps that chat", async (t) => {
  const relay = await fixture(t, { runs: { find: runCall("ToolSearch"), [FOUND_LINE]: runCall("WebFetch", SECOND_CHAT),
    "after fetch": success("fetched", SECOND_CHAT), later: success("later reply", SECOND_CHAT) } }, { maxConversations: 1 });
  const found = { ...await searchTurn(relay, "WebFetch"), tools: FOUND_TOOLS };
  const reply = await relay.post(found);
  assert.equal(reply.status, 200);
  const call = await messageOf(reply);
  assert.deepEqual(call.content.map(({ name }) => name), ["WebFetch"]);
  const fetched = { ...found, messages: [...found.messages, { role: "assistant", content: call.content },
    user([{ type: "tool_result", tool_use_id: call.content[0]?.id, content: "page" }, textBlock("after fetch")])] };
  const answer = await messageOf(await relay.post(fetched));
  assert.deepEqual(answer.content, [textBlock("fetched")]);
  const later = await relay.post({ ...fetched, messages: [...fetched.messages, { role: "assistant", content: answer.content }, user("later")] });
  assert.deepEqual((await messageOf(later)).content, [textBlock("later reply")]);

  assert.deepEqual(runsOf(relay), [undefined, undefined, SECOND_CHAT, SECOND_CHAT]);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  const lines = runs[1]?.stdin.split("\n").slice(1).map((line) => JSON.parse(line));
  const searchId = lines?.[1]?.id;
  assert.deepEqual(lines, [{ role: "user", type: "text", text: "find" },
    { role: "assistant", type: "tool_use", id: searchId, name: "ToolSearch", input: { name: "ToolSearch" } },
    { role: "user", type: "tool_result", tool_use_id: searchId, content: [textBlock("Tool found: WebFetch")] }, JSON.parse(FOUND_LINE)]);
  assert.deepEqual(new Set(runs.slice(1).map(({ cwd }) => cwd)).size, 1);
  const offered = JSON.parse(await readFile(join(runs[1]?.cwd ?? "", "tools.json"), "utf8"));
  assert.deepEqual(offered.map(({ name }: { name: string }) => name), ["Read", "ToolSearch", "WebFetch"]);
  assert.equal((await relay.workspaces()).length, 1);
});

test("starts a new chat if the list grows only at a later prompt", async (t) => {
  const relay = await fixture(t, { runs: { find: runCall("ToolSearch"), "after search": success("found it"),
    '{"role":"user","type":"text","text":"later"}': success("later reply", SECOND_CHAT) } });
  const search = await searchTurn(relay, "WebFetch");
  const answer = await messageOf(await relay.post(search));
  assert.deepEqual(answer.content, [textBlock("found it")]);
  const runs = (await relay.trace()).filter(({ kind }) => kind === "-p");
  assert.match(runs[1]?.stdin ?? "", /Tool not available: WebFetch\./);
  const later = await relay.post({ ...search, tools: FOUND_TOOLS,
    messages: [...search.messages, { role: "assistant", content: answer.content }, user("later")] });
  assert.deepEqual((await messageOf(later)).content, [textBlock("later reply")]);
  assert.deepEqual(runsOf(relay), [undefined, CHAT_ID, undefined]);
});

test("permits the same request again if the new chat after a tool search fails", async (t) => {
  const relay = await fixture(t, { runs: { find: runCall("ToolSearch"), [FOUND_LINE]: { events: [init], exit: 1 } } });
  const found = { ...await searchTurn(relay, "WebFetch"), tools: FOUND_TOOLS };
  await runFailed(await relay.post(found));
  await relay.setScenario({ runs: { [FOUND_LINE]: success("found it", SECOND_CHAT) } });
  assert.deepEqual((await messageOf(await relay.post(found))).content, [textBlock("found it")]);
  assert.equal((await relay.workspaces()).length, 1);
  assert.deepEqual(runsOf(relay), [undefined, undefined, undefined]);
  const steps = (await relay.trace()).filter(({ kind }) => kind === "-p" || kind === "term");
  assert.deepEqual(steps.map(({ kind }) => kind), ["-p", "term", "-p", "-p"]);
  const [old, , ...restarts] = steps;
  assert.throws(() => process.kill(old?.pid ?? 0, 0), { code: "ESRCH" });
  for (const { stdin } of restarts) {
    const blocks = stdin.split("\n").slice(1).map((line) => JSON.parse(line));
    assert.deepEqual(["tool_use", "tool_result"].map((type) => blocks.filter((block) => block.type === type).length), [1, 1]);
  }
});

test("refuses a new tool that no search found, or a missing result, before any start", async (t) => {
  const relay = await fixture(t, { runs: { find: runCall("ToolSearch") } });
  const search = await searchTurn(relay, "WebFetch");
  const starts = relay.forms.length;
  const changed = await relay.post({ ...search, tools: [...FOUND_TOOLS, { name: "Other", input_schema: { type: "object" } }] });
  await issue(changed, 400, "invalid_request_error", "The tool list changed since the last Cursor turn. Start a new session, or use /compact.");
  const [prompt, call] = search.messages;
  const missing = { ...search, tools: FOUND_TOOLS, messages: [prompt, call, user([searchResult("toolu_other", "WebFetch")])] };
  await issue(await relay.post(missing), 400, "invalid_request_error",
    "The tool results do not match the pending Cursor tool calls. Start a new session, or use /compact.");
  assert.equal(relay.forms.length, starts);
});
