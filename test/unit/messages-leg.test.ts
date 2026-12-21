import assert from "node:assert/strict";
import { addAbortListener, once } from "node:events";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { it, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { loadConfig } from "../../src/config.js";
import { createKimiHandler } from "../../src/kimi-handler.js";
import { renderLogLine } from "../../src/logger.js";
import { createZaiHandler } from "../../src/zai-handler.js";
import { createMessagesLegHandler, type MessagesLegOptions } from "../../src/messages-leg.js";
import type { ProviderCredential } from "../../src/provider-auth.js";
import { providerEvents } from "../../src/provider-events.js";
import { ReasoningCache } from "../../src/reasoning-cache.js";
import { err, ok } from "../../src/result.js";

const url = "https://upstream.invalid/messages?beta=true";
const body = { model: "client-model", stream: false, messages: [{ role: "user", content: "hello" }] };
const signInError = { kind: "auth", cause: "credential_refused", message: "Sign-in refused." } as const;
const credential = { provider: "kimi", authHeaders: { "x-fixture-marker": "leg-only" } } as const;

type RigOptions = Pick<MessagesLegOptions<"kimi">, "errorFrame" | "countAggregateUtf8Bytes"> & {
  readonly bounds?: Partial<MessagesLegOptions<"kimi">["bounds"]>;
  readonly getCredentials?: MessagesLegOptions<"kimi">["auth"]["getCredentials"];
};

const client = (t: TestContext) => {
  const req = new IncomingMessage(new Socket());
  req.headers = { "x-client-marker": "client-only" };
  const res = new ServerResponse(req);
  const end = t.mock.method(res, "end");
  const write = t.mock.method(res, "write", () => true);
  const writeHead = t.mock.method(res, "writeHead");
  const responseBody = () => [...write.mock.calls, ...end.mock.calls].map((call) => String(call.arguments[0] ?? "")).join("");
  const responseHeader = (name: string) => {
    const headers = writeHead.mock.calls[0]?.arguments.at(-1);
    return typeof headers === "object" && !Array.isArray(headers) ? headers[name] : undefined;
  };
  return { req, res, end, writeHead, responseBody, responseHeader };
};

const rig = (t: TestContext, reply: Response | typeof fetch, options: RigOptions = {}, upstreamUrl = url) => {
  const first = client(t);
  const { errorFrame, countAggregateUtf8Bytes } = options;
  const fetchImpl = t.mock.fn<typeof fetch>(typeof reply === "function" ? reply : async () => reply);
  const getCredentials = t.mock.fn(options.getCredentials ?? (async () => ok(credential)));
  const buildHeaders = t.mock.fn((value: ProviderCredential<"kimi">) => ({ ...value.authHeaders }));
  const logs: string[] = [];
  const handler = createMessagesLegHandler({
    name: "Example", url: upstreamUrl, aggregateId: "kimi", events: providerEvents("kimi"),
    bounds: {
      requestTimeoutMs: 5000, streamIdleTimeoutMs: 5000, maxSseEventBytes: 1024, maxAggregateBytes: 1024, maxTurnBytes: 128,
      ...options.bounds,
    },
    logger: { log: (level, event, fields) => logs.push(renderLogLine(level, event, fields)) },
    auth: { refreshable: true, getCredentials, forceRefresh: async () => err(signInError) },
    cache: new ReasoningCache(4, 4096, true), fetchImpl, buildHeaders,
    renderUpstreamError: (status) => ({ status, type: "api_error", message: "Upstream failed." }),
    jsonReplyError: () => ({ status: 502, type: "api_error", message: "Expected an upstream stream." }),
    replyErrors: {
      invalid_request_error: "Invalid request.", authentication_error: "Sign-in refused.",
      permission_error: "Access refused.", not_found_error: "Model not found.", request_too_large: "Request too large.",
      rate_limit_error: "Rate limit reached.", api_error: "Upstream failed.",
    },
    effort: { ids: { high: "high" }, default: "high" },
    unknownStopReason: "end_turn",
    ...(errorFrame === undefined ? {} : { errorFrame }),
    ...(countAggregateUtf8Bytes === undefined ? {} : { countAggregateUtf8Bytes }),
  });
  const send = (request: Record<string, unknown>, target = first) =>
    handler.handleMessages(target.req, target.res, Buffer.from(JSON.stringify(request)), request, "wire-model");
  const sentInit = () => fetchImpl.mock.calls[0]?.arguments[1];
  const sentBody = () => JSON.parse(String(sentInit()?.body)) as Record<string, unknown>;
  return { ...first, fetchImpl, getCredentials, buildHeaders, handler, send, sentInit, sentBody, logs };
};

it("sends a stream without client headers and refuses redirects", async (t) => {
  const { req, res, end, fetchImpl, buildHeaders, handler } = rig(t, Response.json({ content: "upstream-only" }));
  await handler.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, "wire-model");

  assert.equal(fetchImpl.mock.callCount(), 1);
  const call = fetchImpl.mock.calls[0];
  assert.ok(call);
  const [sentUrl, init] = call.arguments;
  assert.equal(sentUrl, url);
  assert.equal(init?.redirect, "error");
  assert.deepEqual(buildHeaders.mock.calls.map((entry) => entry.arguments), [[credential]]);
  assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), credential.authHeaders);
  assert.deepEqual(JSON.parse(String(init?.body)), { ...body, model: "wire-model", stream: true });
  assert.equal(res.statusCode, 502);
  assert.deepEqual(JSON.parse(String(end.mock.calls[0]?.arguments[0])), {
    type: "error", error: { type: "api_error", message: "Expected an upstream stream." },
  });
});

it("answers count_tokens without a credential read or a fetch", (t) => {
  const { req, res, end, fetchImpl, getCredentials, handler } = rig(t, new Response(null));
  handler.handleCountTokens(req, res, Buffer.from("123456789"));

  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(String(end.mock.calls[0]?.arguments[0])), { input_tokens: 3 });
  assert.equal(getCredentials.mock.callCount(), 0);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

it("returns a sign-in hand-off without ending the client reply", async (t) => {
  const { req, res, end, fetchImpl, handler } = rig(t, new Response(null, { status: 401 }));
  const outcome = await handler.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, "wire-model", { handOff: { mode: "take" } });

  assert.deepEqual(outcome, { kind: "sign_in_failed", reason: "upstream_auth", error: signInError });
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.equal(end.mock.callCount(), 0);
});

const request = (fields: Record<string, unknown> = {}) => ({
  model: "client-model", max_tokens: 256, messages: [{ role: "user", content: "read the file" }], ...fields,
});
const sse = (events: readonly { readonly type: string; readonly [key: string]: unknown }[]) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
const start = { type: "message_start", message: {
  id: "msg_fixture", type: "message", role: "assistant", model: "upstream-model", content: [],
  stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 },
} };
const textReply = sse([start,
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
]);
const sseResponse = (body: string | ReadableStream<Uint8Array>) =>
  new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
const openSseResponse = (signal: AbortSignal) => sseResponse(new ReadableStream<Uint8Array>({
  start(controller) {
    controller.enqueue(Buffer.from(sse([start])));
    addAbortListener(signal, () => controller.error(signal.reason));
  },
}));
const closeClient = (res: ServerResponse) => {
  res.destroy();
  res.emit("close");
};

it("returns a generic request error for a string tool_choice before sign-in or send", async (t) => {
  const { send, res, responseBody, fetchImpl, getCredentials } = rig(t, sseResponse(textReply));
  const tool = { name: "Read", input_schema: { type: "object" } };
  await send(request({ tools: [tool], tool_choice: "tool" }));

  assert.equal(res.statusCode, 400);
  assert.deepEqual(JSON.parse(responseBody()), { type: "error", error: {
    type: "invalid_request_error", message: "request body is not a valid messages request",
  } });
  assert.equal(getCredentials.mock.callCount(), 0);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

const textBlock = { type: "text", text: "hello" };
const textMessage = { role: "user", content: "hello" };
const arrayBudget = 8192;
const fill = <T>(count: number, value: T) => Array.from({ length: count }, () => value);

for (const [field, fields] of [
  ["messages", () => ({ messages: fill(arrayBudget + 1, textMessage) })],
  ["tools", () => ({ tools: fill(arrayBudget + 1, { name: "Read" }) })],
  ["system", () => ({ system: fill(arrayBudget + 1, textBlock) })],
  ["message content", () => ({ messages: [{ ...textMessage, content: fill(arrayBudget + 1, textBlock) }] })],
  ["combined arrays", () => ({ messages: fill(2, { ...textMessage, content: fill(arrayBudget / 2, textBlock) }) })],
] as const) {
  it(`returns a local request error when ${field} exceed the entry limit`, async (t) => {
    const { send, res, responseBody, getCredentials, fetchImpl } = rig(t, sseResponse(textReply));
    await send(request(fields()));

    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(responseBody()), { type: "error", error: {
      type: "invalid_request_error", message: "request body is not a valid messages request",
    } });
    assert.equal(getCredentials.mock.callCount(), 0);
    assert.equal(fetchImpl.mock.callCount(), 0);
  });
}

it("passes a request at the entry limit without a change to its content", async (t) => {
  const { send, res, sentBody } = rig(t, sseResponse(textReply));
  const messages = [{ ...textMessage, content: fill(arrayBudget - 1, textBlock) }];
  await send(request({ messages }));

  assert.equal(res.statusCode, 200);
  assert.deepEqual(sentBody()["messages"], messages);
});

it("streams Anthropic frames that name the canonical model", async (t) => {
  const { send, res, responseBody, writeHead, sentBody } = rig(t, sseResponse(textReply));
  await send(request({ stream: true }));

  assert.equal(res.statusCode, 200);
  const headers = writeHead.mock.calls[0]?.arguments.at(-1);
  const contentType = typeof headers === "object" && "content-type" in headers ? headers["content-type"] : undefined;
  assert.match(typeof contentType === "string" ? contentType : "", /^text\/event-stream/);
  assert.match(responseBody(), /^event: message_start\ndata: \{"type":"message_start","message":\{"id":"msg_fixture","type":"message","role":"assistant","model":"wire-model",/);
  assert.match(responseBody(), /"text_delta","text":"hello"/);
  assert.equal(sentBody()["model"], "wire-model");
  assert.equal(sentBody()["stream"], true);
});

const mappedErrorReply = (code: number) => sseResponse(sse([start, {
  type: "error", error: { type: "rate_limit_error", code, message: "private upstream detail" },
}]));
const errorFrame: NonNullable<MessagesLegOptions<"kimi">["errorFrame"]> = ({ error }) =>
  error !== null && typeof error === "object" && "code" in error && error.code === 1308
    ? { type: "rate_limit_error", text: "Plan limit reached.", decision: { status: 429, headers: { "x-should-retry": "false" } } }
    : { type: "rate_limit_error", text: "Rate limit reached.", decision: { status: 429 } };

for (const [code, message, header] of [
  [1308, "Plan limit reached.", "false"],
  [1302, "Rate limit reached.", undefined],
] as const) {
  it(`folds a mapped error frame for code ${code} to its HTTP reply`, async (t) => {
    const { send, res, responseBody, responseHeader } = rig(t, mappedErrorReply(code), { errorFrame });
    await send(request({ stream: false }));

    assert.equal(res.statusCode, 429);
    assert.equal(responseHeader("x-should-retry"), header);
    assert.equal(responseHeader("retry-after"), undefined);
    assert.deepEqual(JSON.parse(responseBody()), { type: "error", error: { type: "rate_limit_error", message } });
  });
}

it("keeps the error decision local to each concurrent fold on one handler", async (t) => {
  let resolveFirst: ((value: Response) => void) | undefined;
  const firstReply = new Promise<Response>((resolve) => { resolveFirst = resolve; });
  const first = rig(t, () => firstReply, { errorFrame });
  first.fetchImpl.mock.mockImplementationOnce(async () => mappedErrorReply(1308), 1);
  const second = client(t);

  const firstRun = first.send(request({ stream: false }));
  const secondRun = first.send(request({ stream: false }), second);
  await secondRun;
  assert.ok(resolveFirst);
  resolveFirst(mappedErrorReply(1302));
  await firstRun;

  assert.equal(first.res.statusCode, 429);
  assert.equal(first.responseHeader("x-should-retry"), undefined);
  assert.equal(second.res.statusCode, 429);
  assert.equal(second.responseHeader("x-should-retry"), "false");
});

it("does not send error status or retry headers on a committed stream", async (t) => {
  const { send, responseBody, responseHeader, writeHead } = rig(t, mappedErrorReply(1308), { errorFrame });
  await send(request({ stream: true }));

  assert.deepEqual(writeHead.mock.calls.map(({ arguments: [status] }) => status), [200]);
  assert.equal(responseHeader("x-should-retry"), undefined);
  assert.match(responseBody(), /event: error\ndata: \{"type":"error","error":\{"type":"rate_limit_error","message":"Plan limit reached\."\}\}\n\n$/);
});

const shortTimeouts = { requestTimeoutMs: 100, streamIdleTimeoutMs: 20 };

it("aborts the upstream fetch when the client closes after the first frame", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cleanup = new AbortController();
  const { send, res, responseBody, sentInit } = rig(t, async (_url, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    return openSseResponse(AbortSignal.any([signal, cleanup.signal]));
  }, { bounds: shortTimeouts });
  const run = send(request({ stream: true }));
  t.after(async () => { cleanup.abort(); await run; });

  await nextTurn();
  assert.match(responseBody(), /^event: message_start\n/);
  const signal = sentInit()?.signal;
  assert.ok(signal);
  assert.equal(signal.aborted, false);
  closeClient(res);

  assert.equal(signal.aborted, true, "client close must abort the upstream fetch");
  await run;
});

it("returns a 504 and aborts the upstream fetch at the request timeout before headers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { send, res, responseBody, sentInit } = rig(t, (_url, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    assert.ok(signal);
    addAbortListener(signal, () => reject(signal.reason));
  }), { bounds: shortTimeouts });
  const run = send(request({ stream: true }));

  await nextTurn();
  const signal = sentInit()?.signal;
  assert.ok(signal);
  t.mock.timers.tick(shortTimeouts.requestTimeoutMs - 1);
  assert.equal(signal.aborted, false, "the request must wait for its full header deadline");
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true, "the request deadline must abort the upstream fetch");
  await run;

  assert.equal(res.statusCode, 504);
  assert.deepEqual(JSON.parse(responseBody()), { type: "error", error: { type: "api_error", message: "Example request timed out" } });
});

it("ends a stalled upstream stream with an SSE error at the idle timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cleanup = new AbortController();
  // Keep the body open when the fetch signal aborts. The runner must stop the read.
  const { send, res, responseBody } = rig(t, openSseResponse(cleanup.signal), { bounds: shortTimeouts });
  const run = send(request({ stream: true }));
  t.after(async () => { cleanup.abort(); await run; });

  await nextTurn();
  assert.match(responseBody(), /^event: message_start\n/);
  t.mock.timers.tick(shortTimeouts.streamIdleTimeoutMs - 1);
  assert.equal(res.writableEnded, false);
  t.mock.timers.tick(1);
  await nextTurn();

  assert.equal(res.writableEnded, true, "the idle timeout must end the client stream");
  assert.ok(responseBody().endsWith('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Example stream interrupted"}}\n\n'));
  await run;
});

it("returns only an error when a non-stream reply exceeds the aggregate cap", async (t) => {
  const { send, res, responseBody } = rig(t, sseResponse(textReply), { bounds: { maxAggregateBytes: 512 } });
  await send(request({ stream: false }));

  assert.equal(res.statusCode, 502);
  assert.deepEqual(JSON.parse(responseBody()), { type: "error", error: { type: "api_error", message: "Example stream interrupted" } });
});

it("returns only an error when UTF-8 bytes exceed the selected aggregate cap", async (t) => {
  const multibyteReply = textReply.replace("hello", "é".repeat(200));
  const { send, res, responseBody } = rig(t, sseResponse(multibyteReply), {
    bounds: { maxAggregateBytes: 950 }, countAggregateUtf8Bytes: true,
  });
  await send(request({ stream: false }));

  assert.equal(res.statusCode, 502);
  assert.deepEqual(JSON.parse(responseBody()), { type: "error", error: { type: "api_error", message: "Example stream interrupted" } });
});

it("counts the aggregate in UTF-8 bytes on the real Z.ai and Kimi handlers", async t => {
  const limits = { maxAggregateBytes: 950, maxSseEventBytes: 1024 };
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers: {
    kimi: limits, zai: { ...limits, baseUrl: "https://api.z.ai/api/anthropic/" },
  } }) });
  assert.ok(loaded.ok);
  const { kimi, zai } = loaded.value.config.providers;
  assert.ok(kimi && zai);
  let text = "";
  const paths: string[] = [];
  const shared = {
    logger: { log() {} }, cache: new ReasoningCache(4, 4096, true),
    fetchImpl: (async url => { paths.push(String(url)); return sseResponse(textReply.replace("hello", text)); }) satisfies typeof fetch,
  };
  const auth = { refreshable: false, forceRefresh: async () => err(signInError) };
  const handlers = [
    ["Z.ai", createZaiHandler({ ...shared, provider: zai, auth: {
      ...auth, getCredentials: async () => ok({ provider: "zai", authHeaders: {} }),
    } })],
    ["Kimi", createKimiHandler({ ...shared, provider: kimi, auth: {
      ...auth, deviceId: "fixture-device", getCredentials: async () => ok(credential),
    } })],
  ] as const;
  for (const [name, handler] of handlers) {
    for (text of ["a".repeat(200), "é".repeat(200)]) {
      const { req, res, responseBody } = client(t);
      await handler.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, "wire-model");
      if (text.startsWith("a")) {
        assert.equal(res.statusCode, 200, name);
        assert.deepEqual(JSON.parse(responseBody()).content, [{ type: "text", text }]);
      } else {
        assert.equal(res.statusCode, 502, name);
        assert.deepEqual(JSON.parse(responseBody()), { type: "error", error: { type: "api_error", message: `${name} stream interrupted` } });
      }
    }
  }
  assert.deepEqual(paths.slice(0, 2), Array(2).fill("https://api.z.ai/api/anthropic/v1/messages"));
});

it("uses string length for the aggregate cap when the leg does not select UTF-8 bytes", async (t) => {
  const text = "é".repeat(200);
  const { send, res, responseBody } = rig(t, sseResponse(textReply.replace("hello", text)), {
    bounds: { maxAggregateBytes: 950 },
  });
  await send(request({ stream: false }));

  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(responseBody()).content, [{ type: "text", text }]);
});

it("asks upstream for a stream and folds it to one JSON reply when the client sends stream false", async (t) => {
  const { send, res, responseBody, sentBody } = rig(t, sseResponse(textReply));
  await send(request({ stream: false }));

  assert.equal(sentBody()["stream"], true);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(responseBody()), {
    id: "msg_fixture", type: "message", role: "assistant", model: "wire-model",
    content: [{ type: "text", text: "hello" }], stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 2 },
  });
});

it("answers count_tokens with the local estimate and no upstream call", (t) => {
  const { handler, req, res, responseBody, fetchImpl, getCredentials } = rig(t, new Response(null));
  const body = Buffer.from(JSON.stringify(request()));
  handler.handleCountTokens(req, res, body);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(responseBody()), { input_tokens: Math.ceil(body.length / 4) });
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal(getCredentials.mock.callCount(), 0);
});

const errorSuffix = '"}}';
const longErrorBody = '{"error":{"type":"invalid_request_error","message":"'
  .padEnd(3 * 1024 - errorSuffix.length, "x") + errorSuffix;

for (const [name, body, expected] of [
  ["an allow-listed type", '{"error":{"type":"overloaded_error"}}', "overloaded_error"],
  ["an unknown string type", '{"error":{"type":"unlisted_fixture_type"}}', "other"],
  ["the constructor type", '{"error":{"type":"constructor"}}', "other"],
  ["the __proto__ type", '{"error":{"type":"__proto__"}}', "other"],
  ["a non-JSON body", "fixture text", "none"],
  ["a missing type", '{"error":{}}', "none"],
  ["a numeric type", '{"error":{"type":5}}', "none"],
  ["a 3 KiB JSON body that exceeds the peek", longErrorBody, "none"],
] as const) {
  it(`logs ${expected} for ${name} in an upstream HTTP error`, async (t) => {
    const { send, logs } = rig(t, new Response(body, { status: 400 }));
    await send(request());

    assert.deepEqual(logs, [
      `level=warn event=kimi_upstream_error model=client-model status=400 upstreamErrorType=${expected}`,
    ]);
  });
}

it("replies with the sign-in error and sends no request when the sign-in fails", async (t) => {
  const { send, res, responseBody, fetchImpl } = rig(t, new Response(null), {
    getCredentials: async () => err({ kind: "auth", message: "fixed sign-in text" }),
  });
  await send(request({ stream: true }));

  assert.equal(res.statusCode, 401);
  assert.equal(JSON.parse(responseBody()).error.message, "fixed sign-in text");
  assert.equal(fetchImpl.mock.callCount(), 0);
});

it("ends a pending sign-in wait when the client closes, with no upstream request", async (t) => {
  const { send, res, fetchImpl } = rig(t, new Response(null), {
    getCredentials: () => new Promise(() => {}),
  });
  const run = send(request({ stream: true }));
  closeClient(res);
  const settled = await Promise.race([run.then(() => true), nextTurn(false)]);

  assert.equal(settled, true);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

it("refuses an HTTP redirect without requesting its target", async t => {
  const paths: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    req.resume();
    if (req.url === "/start") res.writeHead(307, { location: "/target" }).end();
    else res.writeHead(204).end();
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const upstream = `http://127.0.0.1:${address.port}/start`;
  const { send, res } = rig(t, fetch, {}, upstream);
  await send(body);
  assert.equal(res.statusCode, 502);
  assert.deepEqual(paths, ["/start"]);
  assert.equal((await fetch(upstream, { redirect: "follow" })).status, 204);
  assert.deepEqual(paths, ["/start", "/start", "/target"]);
});
