import assert from "node:assert/strict";
import http from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { replyAcpFailure } from "../../src/acp-leg.js";
import { loadConfig } from "../../src/config.js";
import { CURSOR_SESSION_ERRORS } from "../../src/cursor-errors.js";
import { createConsoleLogger } from "../../src/logger.js";
import { SYNTHESIZED_HEADER, SYNTHESIZED_MARKER } from "../../src/errors.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import type { LimitObservation } from "../../src/limit-observation.js";
import { systemClock } from "../../src/routing/clock.js";
import { QuotaStore } from "../../src/routing/quota-store.js";
import { RoutingError } from "../../src/routing/routing-types.js";
import { TOGETHER_API_KEY_ENV } from "../../src/together-auth.js";
import { textTurn } from "../fixtures/together/streams.js";
import {
  makeAccessToken, makeAuthFileContent, rawHttpRequest, sseHandler, startFakeUpstream, startSubswitch,
  type UpstreamHandler,
} from "./fake-upstreams.js";

const source = "claude-opus-5-5";
const codex = "codex:gpt-6.2-sol";
const together = "together:fixture/fallback";
const modelRedirects = { [source]: { primary: "anthropic", fallbacks: [{ target: codex }, { target: together, metered: true }] } };
const allTriggers = ["limit", "overload", "server_error"] as const;
const withTriggers = (triggers: readonly string[]) => ({ [source]: { ...modelRedirects[source], triggers } });
const firstTurn = [{ role: "user", content: "fixture private prompt" }];
const toolTurn = [...firstTurn,
  { role: "assistant", content: [{ type: "tool_use", id: "toolu_fixture", name: "Lookup", input: {} }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_fixture", content: "result" }] },
];
const requestBody = (messages: readonly unknown[] = firstTurn) => JSON.stringify({ model: source, max_tokens: 64, messages });
const originBody = "{ \"type\": \"error\", \"error\": { \"type\": \"rate_limit_error\" } }\n";
const limitHeaders = {
  "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected", "request-id": "fixture-origin-id",
};
const limited: UpstreamHandler = (_req, res) => res.writeHead(429, limitHeaders).end(originBody);

const fixture = async (t: TestContext, options: {
  origin?: UpstreamHandler; codexReply?: UpstreamHandler; connectTimeoutMs?: number;
  codexFile?: boolean; redirects?: unknown; window?: number; codexOnly?: boolean; onLog?: (line: string) => void;
} = {}) => {
  const anthropic = await startFakeUpstream(options.origin ?? limited);
  t.after(anthropic.close);
  const sse = await readFile(new URL("../fixtures/response/text-only.sse", import.meta.url), "utf8");
  const codexUpstream = await startFakeUpstream(options.codexReply ?? sseHandler(sse));
  t.after(codexUpstream.close);
  const togetherUpstream = await startFakeUpstream(sseHandler(textTurn("stop")));
  t.after(togetherUpstream.close);
  const authDir = await mkdtemp(join(tmpdir(), "subswitch-fallback-"));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  const authFile = join(authDir, "test-auth.json");
  const access = makeAccessToken(Date.now() + 3_600_000);
  if (options.codexFile !== false) await writeFile(authFile, makeAuthFileContent(access), { mode: 0o600 });
  const logs: string[] = [];
  const limits: LimitObservation[] = [];
  const proxy = await startSubswitch({
    modelRedirects: options.redirects ?? (options.codexOnly ? { [source]: { primary: "anthropic", fallbacks: [{ target: codex }] } } : modelRedirects),
    anthropic: { baseUrl: anthropic.url, connectTimeoutMs: options.connectTimeoutMs },
    providers: {
      codex: { baseUrl: codexUpstream.url, oauthTokenUrl: `${codexUpstream.url}/token`, authFile },
      together: { baseUrl: `${togetherUpstream.url}/v1` },
    },
    limits: { maxBufferedBodyBytes: options.window },
  }, {
    logger: {
      ...createConsoleLogger("debug", line => { logs.push(line); options.onLog?.(line); }),
      recordLimit: observation => limits.push(observation),
    },
    providerDeps: { together: {
      env: { [TOGETHER_API_KEY_ENV]: "fixture-only-key" }, platform: "linux",
      exec: async () => assert.fail("Unexpected Keychain call"), setTimer: () => () => {},
    } },
  });
  t.after(proxy.close);
  const post = (body = requestBody(), path = "/v1/messages") => rawHttpRequest(`${proxy.url}${path}`, {
    method: "POST", body: Buffer.from(body), rawHeaders: ["Content-Type", "application/json"],
  });
  return { anthropic, codexUpstream, togetherUpstream, proxy, post, logs, limits, access, authFile };
};

it("serves a rejected origin 429 through the canonical fallback and logs only route data", async (t) => {
  const rig = await fixture(t);
  const reply = await rig.post();
  assert.equal(reply.status, 200);
  assert.match(reply.body.toString(), /"model":"gpt-6\.2-sol"/);
  assert.equal(reply.rawHeaders.some(header => /anthropic-ratelimit|request-id|fixture-origin-id/i.test(header)), false);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [1, 1, 0]);
  const complete = rig.logs.find(line => line.includes("event=request_complete") && line.includes("path=/v1/messages"));
  assert.match(complete ?? "", /model=claude-opus-5-5 .*route=codex:messages:gpt-6\.2-sol redirect=claude-opus-5-5->codex:gpt-6\.2-sol/);
  assert.match(complete ?? "", /attemptOrder=2/);
  assert.match(complete ?? "", /fallbackTo=codex:gpt-6\.2-sol/);
  assert.doesNotMatch(rig.logs.join("\n"), /fixture private prompt/);
  assert.deepEqual(rig.limits.map(({ status, headers }) => [status, headers["anthropic-ratelimit-unified-status"]]), [[429, "rejected"]]);
  assert.deepEqual(rig.logs.filter(line => line.includes("event=model_redirect_metered")), [
    `level=warn event=model_redirect_metered model=${source}->${together}`,
  ]);
});

it("sends a picture from an earlier Claude turn to the fallback", async (t) => {
  const rig = await fixture(t);
  const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAAN" } };
  await rig.post(requestBody([{ role: "user", content: [picture] }, { role: "assistant", content: "Seen" }, ...firstTurn]));
  assert.match(rig.codexUpstream.requests[0]?.body.toString() ?? "", /"image_url":"data:image\/png;base64,iVBORw0KGgoAAAAN"/);
});

for (const { name, triggers, suffix } of [
  { name: "non-default", triggers: ["limit", "server_error"], suffix: " triggers=limit,server_error" },
  { name: "default", triggers: ["limit"], suffix: "" },
]) {
  it(`logs the metered startup warning with ${name} configured triggers`, async (t) => {
    const { logs } = await fixture(t, { redirects: withTriggers(triggers) });
    assert.deepEqual(logs.filter(line => line.includes("event=model_redirect_metered")), [
      `level=warn event=model_redirect_metered model=${source}->${together}${suffix}`,
    ]);
  });
}

it("uses the canonical fallback model in a streamed reply", async (t) => {
  const rig = await fixture(t);
  const body = JSON.stringify({ model: source, max_tokens: 64, messages: firstTurn, stream: true });
  const response = await rig.post(body);
  assert.equal(response.status, 200);
  assert.match(response.body.toString(), /"model":"gpt-6\.2-sol"/);
});

for (const event of [
  { type: "error", message: "opaque-stream-marker" },
  { type: "response.failed", response: { id: "resp_fixture", error: { message: "opaque-stream-marker" } } },
]) {
  it(`keeps a fallback stream on its leg and omits ${event.type} error text`, async (t) => {
    const rig = await fixture(t, { codexReply: sseHandler([
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_fixture","model":"upstream-model"}}\n\n',
      'event: opaque-event-marker\ndata: {"type":"opaque-event-marker"}\n\n',
      `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
    ].join("")) });
    const body = JSON.stringify({ model: source, max_tokens: 64, messages: firstTurn, stream: true });
    const response = await rig.post(body);
    assert.equal(response.status, 200);
    assert.match(response.body.toString(), /event: message_start[\s\S]*event: error/);
    assert.doesNotMatch(response.body.toString(), /opaque-stream-marker/);
    assert.ok(rig.logs.some(line => line.includes("event=codex_sse_event_ignored eventType=unknown")));
    assert.doesNotMatch(rig.logs.join("\n"), /opaque-(?:stream|event)-marker/);
    assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [1, 1, 0]);
  });
}

it("skips a missing sign-in and serves the next fallback", async (t) => {
  const rig = await fixture(t, { codexFile: false });
  assert.equal((await rig.post()).status, 200);
  assert.deepEqual([rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [0, 1]);
});

it("replays the exact origin error when all fallbacks are unavailable", async (t) => {
  const rig = await fixture(t, { codexFile: false, codexOnly: true });
  const original = await rig.post();
  assert.equal(original.status, 429);
  assert.equal(original.body.toString(), originBody);
  assert.ok(original.rawHeaders.includes("fixture-origin-id"));
  await writeFile(rig.authFile, makeAuthFileContent(rig.access), { mode: 0o600 });
  assert.equal((await rig.post()).status, 200);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length], [1, 1]);
});

it("returns a fallback's own limit without another hop and skips that leg on the next tool turn", async (t) => {
  let fakeAccess = "";
  const rig = await fixture(t, { codexReply: (_req, res, _body, index) => {
    if (index === 0) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\n');
      return;
    }
    res.writeHead(429, { "content-type": "application/json", "retry-after": "120" });
    res.end(JSON.stringify({ error: { type: "usage_limit_reached", message: `opaque-marker ${fakeAccess}` } }));
  } });
  fakeAccess = rig.access;
  assert.equal((await rig.post()).status, 200);
  const failure = await rig.post(requestBody(toolTurn));
  assert.equal(failure.status, 429);
  assert.doesNotMatch(failure.body.toString(), /opaque-marker/);
  assert.equal(failure.body.includes(fakeAccess), false);
  assert.equal(rig.togetherUpstream.requests.length, 0);
  assert.equal((await rig.post(requestBody(toolTurn))).status, 200);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [1, 2, 1]);
  const health = await (await fetch(`${rig.proxy.url}/__subswitch/health`)).text();
  assert.doesNotMatch(health, /opaque-marker/);
  assert.equal(health.includes(fakeAccess), false);
  assert.equal(rig.logs.join("\n").includes(fakeAccess), false);
  assert.doesNotMatch(rig.logs.join("\n"), /opaque-marker/);
  assert.deepEqual(rig.logs.filter(line => line.includes("event=model_fallback")).map(line => line.match(/fallbackReason=\w+/)?.[0]), [
    "fallbackReason=limit", "fallbackReason=fallback_limit",
  ]);
});

it("forwards again without a hook when the primary is in cooldown and no fallback can run", async (t) => {
  const rig = await fixture(t, { codexOnly: true });
  assert.equal((await rig.post()).status, 200);
  await rm(rig.authFile);
  const reply = await rig.post();
  assert.equal(reply.status, 429);
  assert.equal(reply.body.toString(), originBody);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length], [2, 1]);
  assert.equal(rig.logs.filter(line => line.includes("event=model_fallback")).length, 1);
});

it("streams an over-window primary body unchanged even during cooldown", async (t) => {
  const rig = await fixture(t, { window: 512 });
  assert.equal((await rig.post()).status, 200);
  const body = requestBody([{ role: "user", content: "x".repeat(1024) }]);
  const reply = await rig.post(body);
  assert.equal(reply.status, 429);
  assert.equal(reply.body.toString(), originBody);
  assert.equal(rig.anthropic.requests[1]?.body.toString(), body);
  assert.deepEqual([rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [1, 0]);
});

it("keeps the origin reply if a coordinator callback fails before takeover", async (t) => {
  let faults = 0;
  const rig = await fixture(t, { onLog: line => {
    if (!line.includes("fallbackReason=limit")) return;
    faults++;
    throw new Error("fixture callback fault");
  } });
  const response = await rig.post();
  assert.equal(faults, 1);
  assert.equal(response.status, 429);
  assert.equal(response.body.toString(), originBody);
  assert.ok(response.rawHeaders.includes("fixture-origin-id"));
  assert.deepEqual([rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [0, 0]);
});

it("keeps the pin on a tool turn, then probes and returns at a text boundary", async (t) => {
  let now = Date.now();
  t.mock.method(systemClock, "now", () => now);
  const rig = await fixture(t, { origin: (_req, res, body, index) => {
    if (index === 0) res.writeHead(429, { ...limitHeaders, "retry-after": "10" }).end(originBody);
    else res.end(body);
  } });
  assert.equal((await rig.post()).status, 200);
  assert.equal((await rig.post()).status, 200);
  assert.equal(rig.anthropic.requests.length, 1);
  now += 10_001;
  assert.equal((await rig.post(requestBody(toolTurn))).status, 200);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length], [1, 3]);
  const boundary = requestBody([...firstTurn, { role: "assistant", content: "Answer" }, { role: "user", content: "Next" }]);
  assert.equal((await rig.post(boundary)).body.toString(), boundary);
  assert.equal((await rig.post(requestBody(toolTurn))).body.toString(), requestBody(toolTurn));
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length], [3, 3]);
  assert.deepEqual(rig.logs.filter(line => line.includes("event=model_fallback")).map(line => line.match(/fallbackReason=\w+/)?.[0]), [
    "fallbackReason=limit", "fallbackReason=probe", "fallbackReason=returned",
  ]);
});

it("serves a fallback after a second primary limit and waits for the longer backoff", async (t) => {
  let now = Date.now();
  t.mock.method(systemClock, "now", () => now);
  t.mock.method(systemClock, "random", () => 0.5);
  const rig = await fixture(t, { origin: (req, res, body, index) => {
    if (index < 2) limited(req, res, body, index);
    else res.end("origin recovered");
  } });
  assert.equal((await rig.post()).status, 200);
  now += 60_000;
  assert.equal((await rig.post()).status, 200);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length], [2, 2]);
  now += 119_999;
  assert.equal((await rig.post()).status, 200);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length], [2, 3]);
  now += 1;
  assert.equal((await rig.post()).body.toString(), "origin recovered");
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length], [3, 3]);
});

it("releases the fallback path when the client closes during the origin limit body", async (t) => {
  let seeLimit = (): void => {};
  let closeOrigin = (): void => {};
  const limitSeen = new Promise<void>(resolve => { seeLimit = resolve; });
  const originClosed = new Promise<void>(resolve => { closeOrigin = resolve; });
  const rig = await fixture(t, {
    onLog: line => { if (line.includes("fallbackReason=limit")) seeLimit(); },
    origin: (_req, res) => {
      res.once("close", closeOrigin);
      res.writeHead(429, limitHeaders).flushHeaders();
    },
  });
  const controller = new AbortController();
  const client = fetch(`${rig.proxy.url}/v1/messages`, {
    method: "POST", body: requestBody(), signal: controller.signal,
  }).catch((cause: unknown) => cause);
  try {
    await limitSeen;
  } finally {
    controller.abort();
  }
  const [outcome] = await Promise.all([client, originClosed]);
  assert.ok(outcome instanceof DOMException && outcome.name === "AbortError");
  assert.equal(rig.codexUpstream.requests.length, 0);
  assert.equal((await rig.post()).status, 200);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length], [1, 1]);
});

it("relays the captured origin reply when the quota store cannot admit a fallback", async (t) => {
  const reserve = QuotaStore.prototype.reserve;
  const attempted = t.mock.method(QuotaStore.prototype, "reserve", function (this: QuotaStore, ...args: Parameters<QuotaStore["reserve"]>) {
    if (args[0].provider !== "claude") throw new RoutingError("quota_store_full", 503);
    return reserve.apply(this, args);
  });
  const rig = await fixture(t);
  const reply = await rig.post();
  assert.equal(reply.status, 429);
  assert.equal(reply.body.toString(), originBody);
  assert.ok(reply.rawHeaders.includes("fixture-origin-id"));
  assert.equal(attempted.mock.callCount(), 2);
  assert.deepEqual([rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [0, 0]);
});

it("relays a synthesized 502 without dispatch to a fallback", async (t) => {
  const rig = await fixture(t, { origin: (_req, res) => res.destroy() });
  const reply = await rig.post();
  assert.equal(reply.status, 502);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [1, 0, 0]);
});

it("returns the local 504 without fallback when the origin connect times out", { timeout: 2_000 }, async (t) => {
  const rig = await fixture(t, { connectTimeoutMs: 20 });
  const originPort = Number(new URL(rig.anthropic.url).port);
  const connect = http.Agent.prototype.createConnection;
  let pendingConnections = 0;
  t.mock.method(http.Agent.prototype, "createConnection", function (this: http.Agent, ...args: Parameters<typeof connect>) {
    if (Number(args[0].port) !== originPort) return connect.apply(this, args);
    pendingConnections++;
    // Hold the lookup without DNS or a dial. The relay owns the connect timer.
    const socket = new Socket().connect({ host: "localhost", port: originPort, lookup: () => {} });
    t.after(() => { socket.destroy(); });
    return socket;
  });

  const reply = await rig.post();
  assert.equal(pendingConnections, 1);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [0, 0, 0]);
  assert.equal(reply.status, 504);
  assert.match(reply.body.toString(), /upstream timed out/);
  assert.equal(rig.logs.filter(line => line.includes("event=anthropic_upstream_timeout")).length, 1);
});

it("never calls the Anthropic forwarder for a target-kind rule", async (t) => {
  const authDir = await mkdtemp(join(tmpdir(), "subswitch-target-verdict-"));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false, readFile: () => JSON.stringify({
    modelRedirects: { [source]: { target: codex } },
    providers: { codex: { authFile: join(authDir, "missing-codex.json") } },
    limits: { maxBufferedBodyBytes: 512 },
  }) });
  assert.ok(loaded.ok);
  const built = buildTestDeps(loaded.value.config, { log: () => {} });
  assert.ok(built.ok);
  const origin = t.mock.fn<typeof built.value.forwardAnthropic>((_req, res) => { res.writeHead(500).end(); });
  let targetStatus = 200;
  const relay = createProxyServer({
    ...built.value,
    forwardAnthropic: origin,
    providers: { ...built.value.providers, codex: { ...built.value.providers.codex,
      handleMessages: async (_req, res) => { res.writeHead(targetStatus).end("target reply"); return undefined; },
    } },
  });
  t.after(() => new Promise<void>(resolve => { relay.close(() => resolve()); relay.closeAllConnections(); }));
  assert.ok((await listenServer(relay, 0, "127.0.0.1")).ok);
  const post = (path: string, body = requestBody()) => rawHttpRequest(`http://127.0.0.1:${(relay.address() as AddressInfo).port}${path}`, {
    method: "POST", rawHeaders: ["Content-Type", "application/json"], body: Buffer.from(body),
  });

  const success = await post("/v1/messages");
  targetStatus = 429;
  const targetError = await post("/v1/messages");
  const refused = await post("/v1/messages/other");
  const overWindow = await post("/v1/messages", requestBody([{ role: "user", content: "x".repeat(1024) }]));
  assert.equal(origin.mock.callCount(), 0);
  assert.deepEqual([success.status, targetError.status, refused.status, overWindow.status], [200, 429, 400, 413]);
  assert.equal(targetError.body.toString(), "target reply");
});

it("AC-22: starts no fallback after a Cursor error, but starts one after an Anthropic limit", async (t) => {
  const origin = await startFakeUpstream(limited);
  t.after(origin.close);
  const sse = await readFile(new URL("../fixtures/response/text-only.sse", import.meta.url), "utf8");
  const fallback = await startFakeUpstream(sseHandler(sse));
  t.after(fallback.close);
  const authDir = await mkdtemp(join(tmpdir(), "subswitch-cursor-fallback-"));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  const authFile = join(authDir, "test-auth.json");
  await writeFile(authFile, makeAuthFileContent(makeAccessToken(Date.now() + 3_600_000)), { mode: 0o600 });
  const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false, readFile: () => JSON.stringify({
    modelRedirects: { [source]: { primary: "anthropic", fallbacks: [{ target: codex }], triggers: allTriggers } },
    anthropic: { baseUrl: origin.url },
    providers: { codex: { baseUrl: fallback.url, oauthTokenUrl: `${fallback.url}/token`, authFile }, cursor: {} },
  }) });
  assert.ok(loaded.ok);
  const built = buildTestDeps(loaded.value.config, { log: () => {} });
  assert.ok(built.ok);
  const { providers } = built.value;
  let row: (typeof CURSOR_SESSION_ERRORS)[keyof typeof CURSOR_SESSION_ERRORS] = CURSOR_SESSION_ERRORS.busy;
  const relay = createProxyServer({ ...built.value, providers: {
    ...providers,
    cursor: { ...providers.cursor, handleMessages: async (_req, res) => { replyAcpFailure(res, row); return undefined; } },
  } });
  t.after(() => new Promise<void>(resolve => { relay.close(() => resolve()); relay.closeAllConnections(); }));
  assert.ok((await listenServer(relay, 0, "127.0.0.1")).ok);
  const post = (model: string) => rawHttpRequest(`http://127.0.0.1:${(relay.address() as AddressInfo).port}/v1/messages`, {
    method: "POST", rawHeaders: ["Content-Type", "application/json"], body: Buffer.from(JSON.stringify({ model, max_tokens: 64, messages: firstTurn })),
  });

  const rows = Object.values(CURSOR_SESSION_ERRORS).filter(({ status }) => status === 429 || status === 503 || status === 409);
  assert.deepEqual([...new Set(rows.map(({ status }) => status))].sort(), [409, 429, 503]);
  for (row of rows) {
    const reply = await post("cursor:grok");
    assert.equal(reply.status, row.status);
    assert.deepEqual(JSON.parse(reply.body.toString()), { type: "error", error: { type: row.type, message: row.text } });
  }
  assert.deepEqual([origin.requests.length, fallback.requests.length], [0, 0]);

  const hop = await post(source);
  assert.equal(hop.status, 200);
  assert.deepEqual([origin.requests.length, fallback.requests.length], [1, 1]);
});

it("preserves a primary 200 error stream and all its origin headers", async (t) => {
  const body = 'event: error\ndata: {"type":"error"}\n\n';
  const rig = await fixture(t, { origin: (_req, res) => res.writeHead(200, {
    ...limitHeaders, "content-type": "text/event-stream",
  }).end(body) });
  for (const model of [source, "claude-unmatched"]) {
    const reply = await rig.post(JSON.stringify({ model }));
    assert.equal(reply.status, 200);
    assert.equal(reply.body.toString(), body);
    assert.ok(reply.rawHeaders.includes("fixture-origin-id"));
  }
  assert.deepEqual([rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [0, 0]);
});

for (const [status, originHeaders] of [
  [429, { "anthropic-ratelimit-unified-overage-status": "rejected" }],
  [429, { "anthropic-ratelimit-unified-status": "allowed" }],
  [429, { "anthropic-ratelimit-unified-status": ["rejected", "allowed"] }],
  [529, limitHeaders], [500, limitHeaders], [503, limitHeaders], [401, limitHeaders], [403, limitHeaders], [400, limitHeaders],
] satisfies Array<[number, http.OutgoingHttpHeaders]>) {
  it(`relays non-trigger status ${status} with ${JSON.stringify(originHeaders)} unchanged`, async (t) => {
    const rig = await fixture(t, { origin: (_req, res) => res.writeHead(status, {
      ...originHeaders, "x-fixture": "origin",
    }).end(originBody) });
    const reply = await rig.post();
    assert.equal(reply.status, status);
    assert.equal(reply.body.toString(), originBody);
    assert.ok(reply.rawHeaders.includes("x-fixture"));
    assert.deepEqual([rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [0, 0]);
  });
}

for (const [status, reason] of [[529, "overload"], [500, "server_error"], [503, "server_error"]] as const) {
  it(`hops on origin ${status} only when the rule opts into ${reason}`, async (t) => {
    const origin: UpstreamHandler = (_req, res) => res.writeHead(status).end("plain origin body");
    const other = reason === "overload" ? "server_error" : "overload";
    const declined = await fixture(t, { origin, redirects: withTriggers(["limit", other]) });
    assert.deepEqual([(await declined.post()).status, declined.codexUpstream.requests.length], [status, 0]);
    const accepted = await fixture(t, { origin, redirects: withTriggers(["limit", reason]) });
    assert.deepEqual([
      (await accepted.post()).status,
      accepted.anthropic.requests.length, accepted.codexUpstream.requests.length, accepted.togetherUpstream.requests.length,
      accepted.logs.find(line => line.includes("event=model_fallback"))?.match(/fallbackReason=\w+/)?.[0],
    ], [200, 1, 1, 0, `fallbackReason=${reason}`]);
  });
}

for (const [name, status, path, body] of [
  ["bad gateway", 502, "/v1/messages", requestBody()],
  ["gateway timeout", 504, "/v1/messages", requestBody()],
  ["successful head", 201, "/v1/messages", requestBody()],
  ["SSE error", 200, "/v1/messages", requestBody()],
  ["over-window request", 529, "/v1/messages", requestBody([{ role: "user", content: "x".repeat(1024) }])],
  ["count_tokens", 529, "/v1/messages/count_tokens", requestBody()],
] as const) {
  it(`relays ${name} with all triggers on`, async (t) => {
    const bytes = status === 200 ? 'event: error\ndata: {"type":"error"}\n\n' : "plain origin body";
    const rig = await fixture(t, { window: 512, redirects: withTriggers(allTriggers), origin: (_req, res) =>
      res.writeHead(status, { "content-type": status === 200 ? "text/event-stream" : "text/plain", "request-id": "origin-fixture" }).end(bytes) });
    const reply = await rig.post(body, path);
    assert.deepEqual([
      reply.status, reply.body.toString(), reply.rawHeaders.includes("origin-fixture"),
      rig.anthropic.requests[0]?.url, rig.anthropic.requests[0]?.body.toString(),
      rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length,
    ], [status, bytes, true, path, body, 1, 0, 0]);
  });
}

it("relays a transport failure with no hop when all triggers are on", async (t) => {
  const rig = await fixture(t, { redirects: withTriggers(allTriggers), origin: req => req.socket.destroy() });
  const reply = await rig.post();
  assert.deepEqual([
    reply.status, reply.rawHeaders[reply.rawHeaders.indexOf(SYNTHESIZED_HEADER) + 1],
    rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length,
  ], [502, SYNTHESIZED_MARKER, 1, 0, 0]);
});

it("returns the origin refusal of a tool result after an overload hop", async (t) => {
  const toolReply = await readFile(new URL("../fixtures/response/tool-call-with-reasoning.sse", import.meta.url), "utf8");
  const refused = '{"type":"error","error":{"type":"invalid_request_error","message":"fixture refusal"}}';
  const rig = await fixture(t, {
    redirects: withTriggers(allTriggers), codexReply: sseHandler(toolReply),
    origin: (_req, res, _body, index) => index === 0 ? res.writeHead(529).end() : res.writeHead(400).end(refused),
  });
  const first = await rig.post();
  assert.equal(first.status, 200);
  const { content } = JSON.parse(first.body.toString()) as { content: Record<string, unknown>[] };
  assert.ok(content.some(block => block["type"] === "tool_use" && block["id"] === "call_abc"));
  const next = requestBody([...firstTurn, { role: "assistant", content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_abc", content: "done" }] }]);
  const reply = await rig.post(next);
  assert.deepEqual([reply.status, reply.body.toString(), rig.anthropic.requests[1]?.body.toString(),
    rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [400, refused, next, 1, 0]);
});

it("relays the one fallback's failure after a non-limit head", async (t) => {
  const rig = await fixture(t, {
    redirects: withTriggers(allTriggers),
    origin: (_req, res) => res.writeHead(529).end("origin overload"),
    codexReply: (_req, res) => res.writeHead(429, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { type: "usage_limit_reached" } })),
  });
  const reply = await rig.post();
  assert.deepEqual([
    reply.status, /"type":\s*"rate_limit_error"/.test(reply.body.toString()),
    rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length,
  ], [429, true, 1, 1, 0]);
});

it("does not apply the rule on messages subpaths, disabled rules, or the removed path", async (t) => {
  const rig = await fixture(t);
  for (const path of ["/v1/messages/count_tokens", "/v1/messages/other"]) {
    const reply = await rig.post(requestBody(), path);
    assert.equal(reply.status, 429);
    assert.equal(reply.body.toString(), originBody);
    assert.equal(rig.anthropic.requests.at(-1)?.url, path);
    assert.equal(rig.anthropic.requests.at(-1)?.body.toString(), requestBody());
  }
  const codexReply = await rig.post(requestBody(), "/codex/v1/responses");
  assert.equal(codexReply.status, 400);
  assert.match(codexReply.body.toString(), /subswitch_codex_client_removed/);
  assert.equal(rig.logs.some(line => line.includes("path=/codex") && line.includes(" redirect=")), false);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [2, 0, 0]);
  assert.equal((await rig.post()).status, 200);
  assert.deepEqual([rig.anthropic.requests.length, rig.codexUpstream.requests.length, rig.togetherUpstream.requests.length], [3, 1, 0]);
  const off = await fixture(t, { redirects: { [source]: { ...modelRedirects[source], enabled: false } } });
  assert.equal((await off.post()).status, 429);
  assert.deepEqual([off.codexUpstream.requests.length, off.togetherUpstream.requests.length], [0, 0]);
});
