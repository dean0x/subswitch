import "../helpers/keychain-guard.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { AddressInfo } from "node:net";
import { it, type TestContext } from "node:test";
import { loadConfig, loadConfigCandidate } from "../../src/config.js";
import { buildDeps, createProxyServer, listenServer } from "../../src/server.js";
import { messageFrames, nativeEvents } from "../fixtures/native-messages.js";
import { refusingProviderDeps } from "../helpers/server-deps.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

import keys from "../fixtures/zai/keys.json" with { type: "json" };
import { SUBSWITCH_VERSION } from "../../src/version.js";

const KEY = keys.primary;
const KEY_ENV = "SUBSWITCH_ZAI_API_KEY";
const MODEL = "zai:glm-5.4";
const BASE_URL = "http://127.0.0.1:11001/api/anthropic///";
const REPLY = messageFrames(nativeEvents([{ type: "text", text: "Z.ai fixture answer" }])).join("");
const jsonHeaders = { "content-type": "application/json" };
const sseHeaders = { "content-type": "text/event-stream" };
const reply = () => new Response(REPLY, { headers: sseHeaders });

const start = async (
  t: TestContext, block: Record<string, unknown> | undefined, keyEnv: Readonly<Record<string, string>> = { [KEY_ENV]: KEY },
  upstream: typeof fetch = async () => reply(),
  config: Record<string, unknown> = {},
) => {
  const anthropic = await startFakeUpstream((_req, res) => res.end("Anthropic fixture"));
  t.after(() => anthropic.close());
  const reads: string[] = [];
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const logs: { event: string; fields: unknown }[] = [];
  const ss = await startSubswitch({ ...config, anthropic: { baseUrl: anthropic.url }, limits: { maxBufferedBodyBytes: 16384 },
    ...(block === undefined ? {} : { providers: { zai: { baseUrl: BASE_URL, ...block } } }),
  }, {
    providerDeps: { zai: { transport: "fake", keyEnv: new Proxy(keyEnv, { get: (env, name, receiver) => {
      reads.push(String(name));
      return Reflect.get(env, name, receiver);
    } }), fetch: async (url, init) => { calls.push({ url: String(url), init }); return upstream(url, init); } } },
    logger: { log: (_level, event, fields) => { logs.push({ event, fields }); } },
  });
  t.after(() => ss.close());
  const send = (body: string, path = "/v1/messages", headers: Record<string, string> = jsonHeaders) =>
    fetch(ss.url + path, { method: "POST", headers, body, signal: AbortSignal.timeout(3000) });
  return { send, reads, calls, logs, anthropic, url: ss.url };
};

const request = (model = MODEL, stream = true, extra: Record<string, unknown> = {}) => JSON.stringify({ model, stream, max_tokens: 64,
  metadata: { user_id: "FAKE-ZAI-CLIENT-METADATA" }, messages: [{ role: "user", content: [
    { type: "thinking", thinking: "FAKE-ZAI-CLIENT-THOUGHT" }, { type: "text", text: "hello" },
  ] }], ...extra,
});

it("PROVIDER-ISOLATION: sends only the pinned Z.ai headers and the canonical request", async t => {
  const rig = await start(t, {});
  const response = await rig.send(request(), "/v1/messages", { ...jsonHeaders, ...{
    authorization: "Bearer FAKE-ZAI-CLIENT-BEARER", "x-api-key": "FAKE-ZAI-CLIENT-KEY", "anthropic-beta": "fixture-beta",
    "user-agent": "claude-cli/fixture", "x-app": "cli",
  } });
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /"model":"glm-5\.4"/);
  assert.match(stream, /"text":"fixture answer"/);
  assert.match(stream, /event: message_stop/);
  assert.equal(rig.anthropic.requests.length, 0);
  assert.deepEqual(rig.reads, [KEY_ENV]);
  const call = rig.calls[0];
  assert.ok(call);
  assert.equal(call.url, "http://127.0.0.1:11001/api/anthropic/v1/messages");
  assert.equal(call.init?.redirect, "error");
  assert.deepEqual([...new Headers(call.init?.headers)], [
    ["accept", "text/event-stream"], ["anthropic-version", "2023-06-01"], ["authorization", `Bearer ${KEY}`],
    ["content-type", "application/json"], ["user-agent", `subswitch/${SUBSWITCH_VERSION}`],
  ]);
  const body = String(call.init?.body);
  assert.doesNotMatch(body, /FAKE-ZAI-CLIENT-|metadata/);
  assert.equal(JSON.parse(body).model, "glm-5.4");
});

for (const block of [undefined, { enabled: false }]) {
  it(`refuses messages and count_tokens without a key read when Z.ai is ${block === undefined ? "absent" : "off"}`, async t => {
    const rig = await start(t, block);
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const response = await rig.send(request(), path);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /Z\.ai is not turned on\. Run `subswitch login zai`\./);
    }
    assert.deepEqual(rig.reads, []);
    assert.deepEqual(rig.calls, []);
    assert.equal(rig.anthropic.requests.length, 0);
  });
}

it("refuses a live loopback candidate before any key or transport call", () => {
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers: { zai: { baseUrl: BASE_URL } } }) });
  assert.ok(loaded.ok);
  const calls: string[] = [];
  for (const opts of [{}, { liveKeyEnv: {} }, { providerDeps: refusingProviderDeps(calls) }]) {
    const deps = buildDeps(loaded.value.config, { log() {} }, opts);
    assert.ok(!deps.ok);
    assert.match(deps.error, /providers\.zai\.baseUrl.*loopback/);
  }
  assert.deepEqual(calls, []);
});

it("refuses readable invalid Z.ai names but forwards an unreadable non-leading model", async t => {
  const rig = await start(t, {});
  const overlong = `zai:${"x".repeat(197)}`;
  for (const body of [request("zai:missing"), request("zai:glm-5.4[1m]"), request(overlong),
    JSON.stringify({ model: overlong, padding: "x".repeat(17000) }),
    JSON.stringify({ model: `zai:${"x".repeat(17000)}` }),
    '{"model":"za\\u0069:' + "x".repeat(17000) + '"}',
  ]) {
    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const response = await rig.send(body, path);
      assert.equal(response.status, 400);
      assert.match(await response.text(), /Invalid model id after the zai: qualifier\./);
    }
  }
  assert.equal(rig.anthropic.requests.length, 0);
  const raw = JSON.stringify({ padding: "x".repeat(17000), model: MODEL });
  const forwarded = await rig.send(raw);
  assert.equal(await forwarded.text(), "Anthropic fixture");
  assert.equal(rig.anthropic.requests[0]?.body.toString(), raw);
  assert.deepEqual(rig.calls, []);
  assert.deepEqual(rig.reads, []);
  assert.doesNotMatch(JSON.stringify(rig.logs), /zai:|x{197}/);
});

it("reports closed error decisions from HTTP, JSON and SSE without leaking upstream text", async t => {
  const envelope = { type: "error", error: { code: "1308", message: KEY, next_flush_time: "FAKE-ZAI-PRIVATE-TIME" } };
  let path = 0;
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => {
    const number = path++;
    if (number < 2) return new Response(JSON.stringify(envelope), { status: number === 0 ? 429 : 200, headers: jsonHeaders });
    return new Response(messageFrames([nativeEvents()[0] ?? {}, envelope]).join(""), { headers: sseHeaders });
  });
  for (const stream of [true, true, false, true]) {
    const response = await rig.send(request(MODEL, stream));
    assert.equal(response.status, path === 4 ? 200 : 429);
    assert.equal(response.headers.get("x-should-retry"), path === 4 ? null : "false");
    const body = await response.text();
    assert.match(body, /You reached a Z\.ai plan usage limit/);
    assert.doesNotMatch(body, /FAKE-ZAI-/);
  }
  assert.deepEqual(rig.logs.filter(log => log.event.startsWith("zai_")).map(({ event, fields }) => [event, fields]),
    Array.from({ length: 4 }, () => ["zai_plan_limit", { errorCode: "1308" }]));
  assert.doesNotMatch(JSON.stringify(rig.logs), /FAKE-ZAI-/);
  assert.equal(rig.anthropic.requests.length, 0);
});

for (const [end, status, retry, type, message] of [
  ["idle after a complete event", 429, "false", "rate_limit_error", "You reached a Z.ai plan usage limit. Check your plan for the reset time."],
  ["idle after a partial event", 504, null, "api_error", "Z.ai request timed out"],
  ["EOF after a partial event", 502, null, "api_error", "Z.ai stream ended before the message was complete"],
] as const) {
  it(`returns one folded Z.ai reply at ${end}`, async t => {
    const frames = messageFrames([{ type: "error", error: { code: "1308" } }]).join("");
    const bytes = Buffer.from(end === "idle after a complete event" ? frames : frames.slice(0, -1));
    const rig = await start(t, { streamIdleTimeoutMs: 30 }, { [KEY_ENV]: KEY }, async () =>
      new Response(new ReadableStream<Uint8Array>({ start(sink) {
        sink.enqueue(bytes);
        if (end === "EOF after a partial event") sink.close();
      } }), { headers: sseHeaders }));
    const response = await rig.send(request(MODEL, false));

    assert.equal(response.status, status);
    assert.equal(response.headers.get("x-should-retry"), retry);
    assert.deepEqual(await response.json(), { type: "error", error: { type, message } });
    assert.equal(rig.calls.length, 1);
  });
}

it("uses a Z.ai error code only at a clean end within the peek size", async t => {
  const prefix = JSON.stringify({ error: { code: "1308", message: "FAKE-ZAI-PRIVATE-ERROR" } }).padEnd(2048, " ");
  for (const status of [429, 200]) {
    for (const end of ["clean", "overflow", "interrupted"]) {
      const encoder = new TextEncoder();
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(sink) {
          if (!sent) { sent = true; sink.enqueue(encoder.encode(prefix)); return; }
          if (end === "interrupted") { sink.error(new Error("FAKE-ZAI-READ-ERROR")); return; }
          if (end === "overflow") sink.enqueue(encoder.encode(" "));
          sink.close();
        },
      });
      const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => new Response(body, { status, headers: jsonHeaders }));
      const response = await rig.send(request());
      assert.equal(response.status, end !== "clean" && status === 200 ? 502 : 429, `${status} ${end}`);
      assert.equal(response.headers.get("x-should-retry"), end === "clean" ? "false" : null, `${status} ${end}`);
      const expected = end === "clean" ? "You reached a Z.ai plan usage limit. Check your plan for the reset time."
        : status === 429 ? "Z.ai returned a rate limit response." : "Z.ai returned an error.";
      assert.deepEqual(await response.json(), { type: "error", error: {
        type: response.status === 429 ? "rate_limit_error" : "api_error", message: expected,
      } }, `${status} ${end}`);
      const diagnostic = end === "clean" ? { event: "zai_plan_limit", fields: { errorCode: "1308" } }
        : { event: "zai_upstream_error", fields: undefined };
      assert.deepEqual(rig.logs.filter(log => log.event.startsWith("zai_")), [diagnostic]);
    }
  }
});

it("returns a fixed Z.ai error for an unknown stop reason, without a completion frame", async t => {
  const events = nativeEvents([{ type: "text", text: "partial" }]).map(event => event.type === "message_delta"
    ? { ...event, delta: { stop_reason: "FAKE-ZAI-UNKNOWN-STOP" } } : event);
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => new Response(messageFrames(events).join(""), { headers: sseHeaders }));
  const response = await rig.send(request());
  assert.equal(response.status, 200);
  const stream = await response.text();
  assert.match(stream, /event: error\ndata: .*Z\.ai stream contained an unknown stop reason/);
  assert.doesNotMatch(stream, /message_stop|end_turn|FAKE-ZAI-/);
  assert.doesNotMatch(JSON.stringify(rig.logs), /FAKE-ZAI-/);
});

it("counts UTF-8 bytes in the Z.ai fold", async t => {
  const rig = await start(t, { maxAggregateBytes: 3000 }, { [KEY_ENV]: KEY }, async (_url, init) => {
    const text = String(init?.body).includes("multibyte") ? "é" : "a";
    const events = nativeEvents([{ type: "text", text: text.repeat(1600) }]);
    return new Response(messageFrames(events).join(""), { headers: sseHeaders });
  });
  const ascii = await rig.send(request(MODEL, false));
  assert.equal(ascii.status, 200);
  assert.partialDeepStrictEqual(await ascii.json(), { content: [{ type: "text", text: "a".repeat(1600) }] });
  const over = await rig.send(request(MODEL, false, { messages: [{ role: "user", content: "multibyte" }] }));
  assert.equal(over.status, 502);
  assert.deepEqual(await over.json(), { type: "error", error: { type: "api_error", message: "Z.ai stream interrupted" } });
});

it("folds upstream SSE, maps family names to wire IDs and counts tokens locally", async t => {
  const rig = await start(t, {});
  for (const [model, wire] of [["zai:glm", "glm-5.4"], ["zai:glm-flash", "glm-5.3-flash"], ["zai:glm-5.3", "glm-5.3"]]) {
    const response = await rig.send(request(model, false));
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { model: wire, content: [{ type: "text", text: "Z.ai fixture answer" }] });
    assert.partialDeepStrictEqual(JSON.parse(String(rig.calls.at(-1)?.init?.body)), { model: wire, stream: true });
  }
  const count = await rig.send(request(), "/v1/messages/count_tokens");
  assert.equal(count.status, 200);
  const tokens: unknown = await count.json();
  assert.ok(tokens !== null && typeof tokens === "object" && "input_tokens" in tokens &&
    typeof tokens.input_tokens === "number" && tokens.input_tokens > 0);
  assert.equal(rig.calls.length, 3);
});

it("replays the Z.ai tool turn with only its server-side thinking", async t => {
  const hidden = { type: "thinking", thinking: "FAKE-ZAI-SERVER-THOUGHT", signature: "FAKE-ZAI-SIGNATURE" };
  const tool = { type: "tool_use", id: "toolu_fixture", name: "Read", input: { path: "file.txt" } };
  const ask = { role: "user", content: "Read file.txt" };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fixture", content: "fixture result" }] };
  let turn = 0;
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => turn++ === 0
    ? new Response(messageFrames(nativeEvents([hidden, tool])).join(""), { headers: sseHeaders }) : reply());
  const first = await rig.send(request(MODEL, true, { messages: [ask] }));
  const text = await first.text();
  assert.equal(first.status, 200);
  assert.match(text, /"index":0,"content_block":\{"type":"tool_use","id":"toolu_fixture"/);
  assert.doesNotMatch(text, /FAKE-ZAI-SERVER-THOUGHT|FAKE-ZAI-SIGNATURE/);
  const response = await rig.send(request("zai:glm", false, { messages: [ask, {
    role: "assistant", content: [{ ...hidden, thinking: "FAKE-ZAI-CLIENT-THOUGHT" }, tool],
  }, result] }));
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(JSON.parse(String(rig.calls[1]?.init?.body)).messages, [ask, { role: "assistant", content: [hidden, tool] }, result]);
});

it("does not replay Z.ai thinking when its cache entry exceeds the byte limit", async t => {
  const hidden = { type: "thinking", thinking: "fixture thought" };
  const tool = { type: "tool_use", id: "é".repeat(80), name: "Read", input: {} };
  const ask = { role: "user", content: "Read the file" };
  const assistant = { role: "assistant", content: [tool] };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: "fixture result" }] };
  const rig = await start(t, { reasoningCache: { maxEntries: 2, maxBytes: 192 } }, { [KEY_ENV]: KEY }, async (_url, init) =>
    String(init?.body).includes("fixture result") ? reply()
      : new Response(messageFrames(nativeEvents([hidden, tool])).join(""), { headers: sseHeaders }));

  const first = await rig.send(request(MODEL, true, { messages: [ask] }));
  assert.match(await first.text(), /event: message_stop/);
  const second = await rig.send(request(MODEL, false, { messages: [ask, assistant, result] }));
  assert.equal(second.status, 200);
  await second.text();
  assert.deepEqual(JSON.parse(String(rig.calls[1]?.init?.body)).messages, [ask, assistant, result]);
});

it("keeps Kimi and Z.ai tool reasoning separate even with the same wire model and tool ID", async t => {
  const kimiModel = "kimi:k3.1-pro";
  const tool = { type: "tool_use", id: "toolu_shared", name: "Read", input: { path: "file.txt" } };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: "fixture result" }] };
  const thinking = (provider: string) => ({ type: "thinking", thinking: `${provider} fixture thought`, signature: `${provider} fixture signature` });
  const turns = { kimi: [] as unknown[], zai: [] as unknown[] };
  const upstream = (provider: keyof typeof turns): typeof fetch => async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body));
    turns[provider].push(messages.at(1));
    if (messages.length > 1) return reply();
    return new Response(messageFrames(nativeEvents([thinking(provider), tool])).join(""), { headers: sseHeaders });
  };
  const now = 10_000;
  const ss = await startSubswitch({ providers: { kimi: { enabled: true }, zai: { baseUrl: BASE_URL } } }, {
    resolve: name => ({ kind: "resolved", target: { id: "glm-5.4", provider: name === kimiModel ? "kimi" : "zai" } }),
    providerDeps: {
      zai: { transport: "fake", keyEnv: { [KEY_ENV]: KEY }, fetch: upstream("zai") },
      kimi: { now: () => now, fetch: upstream("kimi"), openStore: () => ({
        readMarker: async () => undefined, withLease: async () => assert.fail("Unexpected renewal"),
        coordinationKey: "fixture-cache-isolation", read: async () => ({ raw: "fixture", record: {
          access_token: randomUUID(), refresh_token: randomUUID(), token_type: "Bearer",
          scope: "fixture", expires_at: 50_000, expires_in: 3600,
        } }),
      }) },
    },
  });
  t.after(ss.close);
  const send = async (model: string, content: string, continuation = false) => {
    const ask = { role: "user", content };
    const messages = continuation ? [ask, { role: "assistant", content: [tool] }, result] : [ask];
    const response = await fetch(ss.url + "/v1/messages", {
      method: "POST", headers: jsonHeaders, body: request(model, true, { messages }), signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), continuation ? /event: message_stop/ : /"id":"toolu_shared"/);
  };
  await send(kimiModel, "Kimi seed");
  await send(MODEL, "Z.ai seed");
  await send(MODEL, "Kimi seed", true);
  await send(kimiModel, "Z.ai seed", true);
  await send(MODEL, "Z.ai seed", true);
  await send(kimiModel, "Kimi seed", true);
  for (const provider of ["kimi", "zai"] as const) {
    assert.deepEqual(turns[provider], [undefined, { role: "assistant", content: [tool] },
      { role: "assistant", content: [thinking(provider), tool] }]);
  }
});

it("sends a tool result without thinking on a cache miss and returns fixed refusal text", async t => {
  const tool = { type: "tool_use", id: "toolu_fixture", name: "Read", input: { path: "file.txt" } };
  const ask = { role: "user", content: "Read file.txt" };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: tool.id, content: "fixture result" }] };
  const hidden = { type: "thinking", thinking: "FAKE-ZAI-CLIENT-THOUGHT", signature: "FAKE-ZAI-CLIENT-SIGNATURE" };
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => new Response(
    JSON.stringify({ error: { message: "FAKE-ZAI-UPSTREAM-REFUSAL" } }), { status: 400, headers: jsonHeaders },
  ));
  const response = await rig.send(request(MODEL, true, { messages: [ask, { role: "assistant", content: [hidden, tool] }, result] }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { type: "error", error: {
    type: "invalid_request_error", message: "Z.ai refused the request as not valid.",
  } });
  assert.deepEqual(JSON.parse(String(rig.calls[0]?.init?.body)).messages, [ask, { role: "assistant", content: [tool] }, result]);
  assert.equal(rig.anthropic.requests.length, 0);
});

it("returns fixed local 401 replies for missing or malformed keys", async t => {
  const alternateKeys = { ZAI_API_KEY: KEY, ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: KEY };
  for (const [keyEnv, reason] of [[alternateKeys, "missing"], [{ ...alternateKeys, [KEY_ENV]: "invalid" }, "malformed"]] as const) {
    const rig = await start(t, {}, keyEnv);
    const response = await rig.send(request());
    assert.equal(response.status, 401);
    const body = await response.text();
    assert.match(body, new RegExp(`Z\\.ai key is ${reason}\\. Run subswitch login zai`));
    assert.doesNotMatch(body, /FAKE-ZAI|invalid"/);
    assert.deepEqual(rig.reads, [KEY_ENV]);
    assert.equal(rig.calls.length, 0);
    assert.equal(rig.anthropic.requests.length, 0);
  }
});

it("does not read the key or call upstream if the client cancels before Z.ai loads the key", async t => {
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers: { zai: { baseUrl: BASE_URL } } }) });
  assert.ok(loaded.ok);
  const reads: string[] = [];
  const calls: string[] = [];
  const built = buildDeps(loaded.value.config, { log() {} }, { providerDeps: {
    ...refusingProviderDeps([]), zai: { transport: "fake", keyEnv: { get [KEY_ENV]() { reads.push(KEY_ENV); return KEY; } },
      fetch: async url => { calls.push(String(url)); return reply(); } },
  } });
  assert.ok(built.ok);
  const deps = built.value;
  t.after(deps.shutdownProviders);
  const route = deps.providers.zai;
  const dispatch = new EventEmitter();
  const server = createProxyServer({ ...deps, providers: { ...deps.providers, zai: {
    ...route,
    async handleMessages(req, res, ...args) {
      // Wait for the real socket close at the dispatch boundary, without a timer race.
      const closed = once(res, "close");
      dispatch.emit("entered");
      try {
        await closed;
        return await route.handleMessages(req, res, ...args);
      } finally { dispatch.emit("finished"); }
    },
  } } });
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const { port } = server.address() as AddressInfo;
  const controller = new AbortController();
  const entered = once(dispatch, "entered");
  const finished = once(dispatch, "finished");
  const response = assert.rejects(fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST", headers: jsonHeaders, body: request(), signal: controller.signal,
  }), { name: "AbortError" });
  await Promise.all([entered.then(() => controller.abort()), response, finished]);
  assert.deepEqual(reads, []);
  assert.deepEqual(calls, []);
});

it("closes the upstream stream after the client cancels", async t => {
  let cancel = (): void => assert.fail("The upstream cancel recorder is not connected");
  const canceled = new Promise<void>(resolve => { cancel = resolve; });
  const controller = new AbortController();
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async (_url, init) => {
    const encoder = new TextEncoder();
    const first = messageFrames(nativeEvents())[0] ?? "";
    const stream = new ReadableStream<Uint8Array>({
      start(sink) { sink.enqueue(encoder.encode(first)); },
      cancel() { cancel(); },
    });
    init?.signal?.addEventListener("abort", () => cancel(), { once: true });
    return new Response(stream, { headers: sseHeaders });
  });
  const response = await fetch(rig.url + "/v1/messages", { method: "POST", headers: jsonHeaders, body: request(), signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(new TextDecoder().decode((await response.body?.getReader().read())?.value), /event: message_start/);
  controller.abort();
  const timeout = AbortSignal.timeout(2000);
  const expired = new Promise<never>((_resolve, reject) => timeout.addEventListener("abort", () => reject(timeout.reason), { once: true }));
  await Promise.race([canceled, expired]);
});

const configInput = (data: Record<string, unknown>) => ({ configPath: "fixture", env: {}, readFile: () => JSON.stringify(data) });

it("refuses live loopback and Z.ai auth fallback reloads and preserves the active snapshot", async t => {
  const initial = loadConfig(configInput({ providers: { zai: {} } }));
  assert.ok(initial.ok);
  const calls: string[] = [];
  const built = buildDeps(initial.value.config, { log() {} }, { providerDeps: refusingProviderDeps(calls) });
  assert.ok(built.ok);
  t.after(() => built.value.shutdownProviders());
  const previous = built.value.initialSnapshot;
  for (const [data, reason] of [
    [{ providers: { zai: { baseUrl: BASE_URL } } }, "host"],
    [{ authFallbacks: { "zai:glm": { claudeModel: "sonnet" } } }, "schema"],
    [{ authFallbacks: { "zai:unknown-fixture": { claudeModel: "sonnet" } } }, "schema"],
  ] as const) {
    const candidate = loadConfigCandidate(configInput(data));
    assert.ok(candidate.ok);
    assert.deepEqual(built.value.buildReloadSnapshot(candidate.value, initial.value, previous), { ok: false, error: reason });
  }
  const unchanged = built.value.buildReloadSnapshot(initial.value, initial.value, previous);
  assert.ok(unchanged.ok);
  assert.equal(unchanged.value.providers.zai, previous.providers.zai);
  assert.deepEqual(calls, []);
});

it("keeps transient and non-retry headers local to concurrent folded replies", async t => {
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async (_url, init) => {
    const body = String(init?.body);
    const code = body.includes("fixture-quota") ? "1308" : "1302";
    return new Response(messageFrames([nativeEvents()[0] ?? {}, { type: "error", error: { code, message: KEY } }]).join(""),
      { headers: { ...sseHeaders, "retry-after": "12" } });
  });
  const requests = ["fixture-quota", "fixture-transient"].map(content =>
    rig.send(request(MODEL, false, { messages: [{ role: "user", content }] })));
  const responses = await Promise.all(requests);
  assert.deepEqual(responses.map(r => [r.status, r.headers.get("x-should-retry"), r.headers.get("retry-after")]),
    [[429, "false", null], [429, null, null]]);
  for (const r of responses) assert.doesNotMatch(await r.text(), /FAKE-ZAI-/);
});

it("passes only a digits-only retry delay for a pre-stream Z.ai 1302 reply", async t => {
  for (const [upstreamDelay, expectedDelay] of [["12", "12"], ["12s", null]] as const) {
    const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => new Response(
      JSON.stringify({ type: "error", error: { code: "1302" } }),
      { status: 429, headers: { ...jsonHeaders, "retry-after": upstreamDelay, "x-should-retry": "false" } },
    ));
    const response = await rig.send(request());
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), expectedDelay);
    assert.equal(response.headers.get("x-should-retry"), null);
    assert.match(await response.text(), /Z\.ai limited the request rate\. Retry later\./);
  }
});

it("passes a digits-only retry delay only when the transient reply uses HTTP error status", async t => {
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async (_url, init) => {
    const query = String(init?.body);
    return new Response(JSON.stringify({ type: "error", error: { code: "1305", message: KEY } }), {
      status: query.includes("fixture-envelope") ? 200 : 429,
      headers: { ...jsonHeaders, "retry-after": query.includes("fixture-invalid") ? "tomorrow" : "12" },
    });
  });
  for (const [content, retryAfter] of [["fixture-http", "12"], ["fixture-envelope", null], ["fixture-invalid", null]] as const) {
    const reply = await rig.send(request(MODEL, true, { messages: [{ role: "user", content }] }));
    assert.equal(reply.status, 429);
    assert.equal(reply.headers.get("retry-after"), retryAfter);
    assert.equal(reply.headers.get("x-should-retry"), null);
    assert.match(await reply.text(), /Z\.ai is temporarily overloaded/);
  }
});

it("does not send a Codex client request to the Z.ai leg", async t => {
  const openai = await startFakeUpstream((_req, res) => {
    res.writeHead(400, jsonHeaders);
    res.end(JSON.stringify({ error: { code: "model_not_found" } }));
  });
  t.after(() => openai.close());
  const rig = await start(t, {}, { [KEY_ENV]: KEY }, async () => reply(), { codexIngress: {
    enabled: true, subscriptionBaseUrl: openai.url, apiBaseUrl: openai.url,
  } });
  const body = JSON.stringify({ model: MODEL, input: "fixture", stream: false });
  const response = await rig.send(body, "/codex/v1/responses", { ...jsonHeaders, authorization: "Bearer FAKE-ZAI-CODEX-CLIENT" });
  assert.equal(response.status, 400);
  assert.match(await response.text(), /model_not_found/);
  assert.equal(openai.requests[0]?.body.toString(), body);
  assert.deepEqual(rig.calls, []);
  assert.deepEqual(rig.reads, []);
  const control = await rig.send(request());
  assert.equal(control.status, 200);
  await control.text();
  assert.equal(rig.calls.length, 1);
});

it("does not install an auth fallback for Z.ai even with an unvalidated in-memory entry", async t => {
  const result = loadConfigCandidate(configInput({ providers: { zai: {} }, authFallbacks: { "zai:glm": { claudeModel: "sonnet" } } }));
  assert.ok(result.ok);
  const deps = buildDeps(result.value.config, { log() {} }, { providerDeps: refusingProviderDeps([]) });
  assert.ok(deps.ok);
  t.after(() => deps.value.shutdownProviders());
  assert.equal(deps.value.initialSnapshot.authFallbacks.get("zai:glm"), undefined);
});
