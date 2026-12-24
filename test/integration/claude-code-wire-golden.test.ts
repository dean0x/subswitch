import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it, type TestContext } from "node:test";
import { loadConfig } from "../../src/config.js";
import { noopLogger } from "../../src/logger.js";
import { object } from "../../src/plain-object.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { messageFrames, nativeEvents } from "../fixtures/native-messages.js";
import { nativeCredential } from "../fixtures/native-profile.js";
import { mask, pin, wire } from "../helpers/golden.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { startFakeUpstream, startSubswitch, sseHandler } from "./fake-upstreams.js";

const history = {
  max_tokens: 128,
  system: "Use the tool when needed.",
  tools: [{ name: "Read", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
  messages: [
    { role: "system", content: "Use fixture files." },
    { role: "user", content: "Read fixture.txt" },
    { role: "assistant", content: [{ type: "tool_use", id: "call_fixture", name: "Read", input: { path: "fixture.txt" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_fixture", content: "First line." }] },
  ],
};

const claudeBase = "http://127.0.0.1:1/claude-fixture";
const codexBase = "http://127.0.0.1:1/codex-fixture";
const claudeTarget = { profile: "claude", model: "claude-sonnet-5", effort: "high" };
const codexTarget = { profile: "codex", model: "gpt-5.6-sol", effort: "high" };
const simple = { max_tokens: 32, messages: [{ role: "user", content: "Hi." }] };

const codexSse = () => {
  const part = { type: "output_text", text: "Done." };
  const item = { type: "message", id: "msg_output", role: "assistant", content: [part] };
  return [
    { type: "response.created", response: { id: "resp_fixture", model: codexTarget.model, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
    { type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part: { ...part, text: "" } },
    { type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: part.text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_fixture", model: codexTarget.model, status: "completed",
      output: [item], usage: { input_tokens: 7, output_tokens: 9 } } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
};

interface SendOptions {
  readonly path?: string;
  readonly headers?: Record<string, string>;
}

function send(origin: string, body: object, options: SendOptions = {}) {
  return fetch(origin + (options.path ?? "/v1/messages"), {
    method: "POST",
    headers: { connection: "close", "content-type": "application/json", "user-agent": "claude-cli/2.1.356", ...options.headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
}

interface RequestCapture {
  readonly url: string;
  readonly method: string;
  readonly headers: readonly [string, string][];
  readonly body: string;
}

async function explicit(t: TestContext, options: { readonly limit?: number; readonly failover?: boolean } = {}) {
  const originFake = await startFakeUpstream((_req, res) => { res.writeHead(500).end(); });
  t.after(originFake.close);
  const loaded = loadConfig({ configPath: "inline-test-config.json", globalConfigPath: false, env: {}, readFile: () => JSON.stringify({
    configVersion: 2,
    anthropic: { baseUrl: originFake.url },
    providers: { codex: { authFile: nativeCredential("codex", "unused-model-profile").authFile } },
    accessProfiles: {
      claude: { provider: "claude", product: "claude-code", billing: "subscription", account: "claude-fixture",
        baseUrl: claudeBase, credential: nativeCredential("claude", "fixture-claude") },
      codex: { provider: "codex", product: "chatgpt-codex", billing: "subscription", account: "codex-fixture",
        baseUrl: codexBase, credential: nativeCredential("codex", "fixture-codex") },
    },
    routes: {
      "fixture-claude": { clients: ["claude-code"], primary: claudeTarget,
        ...(options.failover ? { fallbacks: [codexTarget] } : {}) },
      "fixture-codex": { clients: ["claude-code"], primary: codexTarget },
    },
    limits: { maxBufferedBodyBytes: options.limit },
  }) });
  assert.ok(loaded.ok, loaded.ok ? undefined : loaded.error.message);
  const calls: RequestCapture[] = [];
  const deps = buildTestDeps(loaded.value.config, noopLogger, { fetchImpl: async (url, init) => {
    assert.ok(init && typeof init.method === "string" && object(init.headers) && typeof init.body === "string");
    const address = String(url);
    const headers = Object.entries(object(init.headers) ?? {}).map(([name, value]): [string, string] => {
      assert.equal(typeof value, "string");
      return [name, String(value)];
    });
    calls.push({ url: address, method: init.method, headers, body: init.body });
    if (address === `${claudeBase}/v1/messages`) {
      if (options.failover) return Response.json({ type: "error", error: { type: "rate_limit_error", message: "Fixture limit" } }, { status: 429 });
      return new Response(messageFrames(nativeEvents([{ type: "text", text: "Done." }])).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    assert.equal(address, `${codexBase}/responses`, "unexpected destination; no socket opened");
    return new Response(codexSse(), { headers: { "content-type": "text/event-stream" } });
  } });
  assert.ok(deps.ok, deps.ok ? undefined : deps.error);
  const server = createProxyServer(deps.value);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await deps.value.shutdownProviders();
  });
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const address = server.address();
  const routing = deps.value.sharedRouting;
  assert.ok(address && typeof address !== "string" && routing);
  return { calls, origin: `http://127.0.0.1:${address.port}`, actions: routing.actions, originFake };
}

const goldens = object(JSON.parse(readFileSync(new URL("../fixtures/claude-code-wire-golden.json", import.meta.url), "utf8")));
assert.ok(goldens);

function check(name: string, actual: string, label = name) {
  const expected = goldens?.[name];
  assert.ok(typeof expected === "string", `Missing wire fixture: ${name}`);
  pin(label, actual, expected);
}

const sessionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sessionOf(request: RequestCapture): string {
  const session = request.headers.find(([name]) => name === "session_id")?.[1];
  assert.ok(session && sessionPattern.test(session), "expected a session UUID");
  assert.equal(object(JSON.parse(request.body))?.["prompt_cache_key"], session);
  return session;
}

function codexRequestWire(request: RequestCapture): string {
  const session = sessionOf(request);
  const headers = request.headers.map(([name, value]) => [name, name === "session_id" ? "<session>" : value]);
  const body = mask(request.body, `"prompt_cache_key":"${session}"`, '"prompt_cache_key":"<session>"', "prompt cache key");
  return JSON.stringify({ ...request, headers, body });
}

for (const [requestGolden, model, requestWire] of [
  ["G1", "fixture-claude", JSON.stringify],
  ["G2", "fixture-codex", codexRequestWire],
] as const) {
  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "json";
    it(`${requestGolden} and G3 pin ${model} request and ${mode} reply`, async t => {
      const rig = await explicit(t);
      const messages = requestGolden === "G1" ? history.messages : history.messages.slice(0, 2);
      const reply = await send(rig.origin, { model, stream, ...history, messages });
      const replyWire = await wire(reply);
      assert.equal(rig.calls.length, 1, `the request must reach exactly one upstream: ${replyWire}`);
      check(`${requestGolden}-request`, requestWire(rig.calls[0]!));
      check(`G3-${model}-${mode}`, replyWire);
    });
  }
}

it("G4 pins local token count and oversized request replies", async t => {
  const rig = await explicit(t, { limit: 256 });
  const body = { model: "fixture-claude", ...simple };
  check("G4-count", await wire(await send(rig.origin, body, { path: "/v1/messages/count_tokens" })));
  check("G4-413", await wire(await send(rig.origin, { ...body, pad: "x".repeat(256) })));
  assert.equal(rig.calls.length, 0);
  assert.equal(rig.originFake.connectionCount, 0);
});

it("G5 pins an action-scoped request, one failover hop, and thread isolation", async t => {
  const rig = await explicit(t, { failover: true });
  const { ingressPrefix } = rig.actions.create("claude-code", "fixture-conversation");
  const body = { model: "fixture-claude", stream: false, ...simple };
  const post = (thread: string) => send(rig.origin, body, {
    path: `${ingressPrefix}/v1/messages`, headers: { "thread-id": thread },
  });
  check("G3-fixture-codex-json", await wire(await post("fixture-thread")), "G5-reply");
  assert.equal(rig.calls.length, 2, "one primary request and one fallback request");
  check("G5-primary", JSON.stringify(rig.calls[0]));
  check("G5-fallback", codexRequestWire(rig.calls[1]!));
  const next = await post("another-thread");
  assert.equal(next.status, 200);
  await next.arrayBuffer();
  assert.equal(rig.calls.length, 3, "the next thread uses the eligible target during cooldown");
  assert.notEqual(sessionOf(rig.calls[1]!), sessionOf(rig.calls[2]!), "a different thread must get a different session");
});

it("G6 pins the model-name request with text and tools", async t => {
  const upstream = await startFakeUpstream(sseHandler(codexSse()));
  t.after(upstream.close);
  const relay = await startSubswitch({
    anthropic: { baseUrl: "http://127.0.0.1:1/unexpected" },
    providers: { codex: { baseUrl: upstream.url, oauthTokenUrl: "http://127.0.0.1:1/unexpected-refresh",
      authFile: nativeCredential("codex", "fixture-model-codex").authFile } },
  });
  t.after(relay.close);
  const reply = await send(relay.url, { model: codexTarget.model, stream: true, ...history });
  assert.equal(reply.status, 200);
  await reply.arrayBuffer();
  assert.equal(upstream.requests.length, 1);
  const { url, method, rawHeaders, body, headers } = upstream.requests[0]!;
  const authority = new URL(upstream.url).host;
  assert.equal(headers.host, authority);
  const nodeDefaults = new Set(["host", "connection", "accept-language", "sec-fetch-mode", "accept-encoding"]);
  const goldenHeaders = rawHeaders.filter((_part, index) =>
    !nodeDefaults.has(rawHeaders[index - index % 2]!.toLowerCase()));
  check("G6-request", JSON.stringify({ url, method, headers: goldenHeaders, body: body.toString("utf8") }));
});

it("G7 pins accepted, refused and no-generation Messages forms", async t => {
  const rig = await explicit(t);
  const body = { model: "fixture-claude", ...simple };
  for (const [name, fields] of [
    ["absent", {}],
    ["null", { previous_response_id: null }],
    ["wrong-type", { previous_response_id: 3 }],
    ["unknown", { previous_response_id: "resp_subswitch_route_missing" }],
    ["no-generate-json", { generate: false, stream: false }],
    ["no-generate-stream", { generate: false, stream: true }],
    ["malformed", { messages: "not a message list" }],
  ] as const) {
    const before = rig.calls.length;
    // An absent or null ID does not request continuation. The other forms stay local.
    const dispatches = name === "absent" || name === "null";
    check(dispatches ? "G3-fixture-claude-json" : `G7-${name}`,
      await wire(await send(rig.origin, { ...body, ...fields })), `G7-${name}`);
    assert.equal(rig.calls.length - before, dispatches ? 1 : 0, name);
  }
  assert.equal(rig.originFake.connectionCount, 0);
});
