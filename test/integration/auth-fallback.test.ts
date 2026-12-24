import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { loadConfig } from "../../src/config.js";
import { createConsoleLogger } from "../../src/logger.js";
import { settleNativeRefreshes } from "../../src/native-auth-coordination.js";
import type { LegOutcome } from "../../src/provider-handler.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { makeAccessToken, makeAuthFileContent, sseHandler, startFakeUpstream, startSubswitch,
  type RecordedRequest, type UpstreamHandler } from "./fake-upstreams.js";

const terra = "gpt-6.1-terra";
const opus = "claude-opus-5-5";
const sonnet = "claude-sonnet-5";
const alias = "fixture-model-ALPHA";
const note = "The switch to Claude did not run because the conversation holds thinking blocks.";
const refused = "codex upstream error (401) — run `codex login`";
const missing = "Subswitch did not find the Codex sign-in. Run `codex login` in your own Terminal.";
const success = '{"type":"message","role":"assistant","content":[{"type":"text","text":"from Claude"}]}';
const user = [{ role: "user", content: "hello" }];
const history = (type: string) => [{ role: "assistant", content: [{ type, thinking: "fixture history", signature: "fixture-signature", data: "fixture data" }] }, ...user];
const body = (model: string, messages: unknown = user, extra: object = {}) => JSON.stringify({ model, max_tokens: 32, messages, ...extra });
const error = (message: string) => JSON.stringify({ type: "error", error: { type: "authentication_error", message } });
const entry = (claudeModel: string) => ({ claudeModel });
const authRows = (model: string, target = opus) => ({ [model]: entry(target) });
const callerHeaders = { "content-type": "application/json", "Anthropic-Version": "2023-06-01",
  "Anthropic-Beta": "fixture-first,fixture-second", Authorization: "Bearer fixture-caller" };
const post = (url: string, text: string, path = "/v1/messages", signal = AbortSignal.timeout(5000)) => fetch(`${url}${path}`, {
  method: "POST", headers: callerHeaders, body: text, signal,
});
const replyClaude: UpstreamHandler = (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(success);
function deferred<T>() {
  let resolve: (value: T) => void = () => assert.fail("missing promise resolver");
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fake(t: TestContext, handle: UpstreamHandler) {
  const upstream = await startFakeUpstream(handle);
  t.after(upstream.close);
  return upstream;
}

async function relay(t: TestContext, config: Record<string, unknown>, options: NonNullable<Parameters<typeof startSubswitch>[1]> = {},
  handle = replyClaude) {
  const anthropic = await fake(t, handle);
  const logs: string[] = [];
  const proxy = await startSubswitch({ anthropic: { baseUrl: anthropic.url }, ...config },
    { logger: createConsoleLogger("debug", line => logs.push(line)), ...options });
  t.after(proxy.close);
  return { ...proxy, anthropic, logs, events: (event: string) => logs.filter(line => line.includes(`event=${event} `)) };
}

function expectBodies(requests: readonly RecordedRequest[], expected: readonly string[]) {
  assert.deepEqual(requests.map(req => req.body), expected.map(text => Buffer.from(text)));
}

async function expectReply(res: Response, status: number, text: string) {
  const actual = await res.text();
  assert.equal(res.status, status);
  assert.equal(actual, text);
}

for (const row of [false, true]) {
  test(`keeps the missing Codex sign-in reply (entry: ${row})`, async t => {
    const rig = await relay(t, { authFallbacks: row ? authRows("terra") : {} });
    await expectReply(await post(rig.url, body("terra")), 401, error(missing));
    assert.equal(rig.anthropic.requests.length, 0);
    assert.deepEqual(rig.events("auth_fallback"), []);
  });
}

async function disconnectRig(t: TestContext, read: () => Promise<void>, closeAfterOutcome: boolean) {
  const anthropic = await fake(t, replyClaude);
  const dir = await mkdtemp(join(tmpdir(), "subswitch-auth-disconnect-"));
  t.after(async () => {
    // The shared refresh can still write after the client closes.
    await settleNativeRefreshes(1000);
    await rm(dir, { recursive: true, force: true });
  });
  const authFile = join(dir, "codex.json");
  const expiresIn = closeAfterOutcome ? 3_600_000 : -60_000;
  await writeFile(authFile, makeAuthFileContent(makeAccessToken(Date.now() + expiresIn)), { mode: 0o600 });
  const oauth = await fake(t, async (_req, res) => {
    await read();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      access_token: makeAccessToken(Date.now() + 7_200_000),
    }));
  });
  const inference = await fake(t, (_req, res) => res.writeHead(401).end());
  const config = loadConfig({ configPath: "inline-test-config.json", globalConfigPath: false, env: {},
    readFile: () => JSON.stringify({ anthropic: { baseUrl: anthropic.url }, providers: {
      codex: { authFile, baseUrl: inference.url, oauthTokenUrl: `${oauth.url}/token` },
    }, authFallbacks: authRows("terra") }) });
  assert.ok(config.ok);
  const logs: string[] = [];
  const built = buildTestDeps(config.value.config, createConsoleLogger("debug", line => logs.push(line)));
  assert.ok(built.ok);
  const deps = built.value;
  const codex = deps.providers.codex;
  const settled = deferred<{ reason: LegOutcome["reason"] | undefined; destroyed: boolean }>();
  const server = createProxyServer({ ...deps, providers: { ...deps.providers, codex: { ...codex,
    async handleMessages(...args) {
      const outcome = await codex.handleMessages(...args);
      const [, res] = args;
      // Close after the real leg maps the failure, before the relay can dispatch it.
      if (closeAfterOutcome) res.destroy();
      settled.resolve({ reason: outcome?.reason, destroyed: res.destroyed });
      return outcome;
    },
  } } });
  t.after(async () => {
    await deps.shutdownProviders();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  });
  const listen = await listenServer(server, 0, "127.0.0.1");
  assert.ok(listen.ok);
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { url: `http://127.0.0.1:${address.port}`, anthropic, inference, logs, settled: settled.promise };
}

for (const closeDuringRead of [true, false]) {
  test(closeDuringRead ? "does not switch when the client closes during sign-in" :
    "does not dispatch a mapped sign-in failure on a closed response", { timeout: 5000 }, async t => {
    const started = deferred<void>();
    const release = deferred<void>();
    t.after(() => release.resolve());
    const rig = await disconnectRig(t, async () => {
      started.resolve();
      await release.promise;
    }, !closeDuringRead);
    const client = new AbortController();
    t.after(() => client.abort());
    const reply = post(rig.url, body("terra", user, { stream: true }), "/v1/messages",
      AbortSignal.any([client.signal, t.signal])).catch((cause: unknown) => cause);

    await started.promise;
    if (closeDuringRead) client.abort();
    else release.resolve();
    assert.deepEqual(await rig.settled, { reason: closeDuringRead ? undefined : "upstream_auth", destroyed: true });
    release.resolve();
    const failure = await reply;
    assert.ok(failure instanceof Error);
    assert.equal(failure.name, closeDuringRead ? "AbortError" : "TypeError");
    await nextTurn();
    assert.deepEqual(rig.logs.filter(line => line.includes("event=auth_fallback ")), []);
    assert.equal(rig.anthropic.requests.length, 0);
    assert.equal(rig.inference.requests.length, closeDuringRead ? 0 : 2);
  });
}

test("forwards original bytes and caller headers and does not match Claude redirects", async t => {
  const rig = await codexRefusal(t, {
    authFallbacks: { [alias]: entry(opus), terra: entry("opus") },
    modelRedirects: { [opus]: { target: `codex:${terra}` }, opus: { target: `codex:${terra}` } } });
  const slash = String.fromCharCode(92);
  const literal = `"${slash}u0066${alias.slice(1)}"`;
  const original = ` { "model": ${literal}, "max_tokens":32, "messages":[{"role":"user","content":"héllo${slash}n"}], "n":9007199254740993123 }\n`;
  await expectReply(await post(rig.url, original, "/v1/messages?beta=true"), 200, success);
  await expectReply(await post(rig.url, body("terra")), 200, success);
  expectBodies(rig.anthropic.requests, [original.replace(literal, JSON.stringify(opus)), body(opus)]);
  const req = rig.anthropic.requests[0];
  assert.ok(req);
  assert.equal(req.url, "/v1/messages?beta=true");
  assert.equal(req.headers["content-length"], String(Buffer.byteLength(original.replace(literal, JSON.stringify(opus)))));
  assert.equal(req.headers["authorization"], callerHeaders.Authorization);
  assert.ok(req.rawHeaders.includes("Anthropic-Beta"));
  assert.equal(req.headers["anthropic-beta"], callerHeaders["Anthropic-Beta"]);
  assert.equal(req.headers["anthropic-version"], callerHeaders["Anthropic-Version"]);
  assert.equal(rig.codex.requests.length, 4);
  assert.equal(rig.events("auth_fallback").length, 2);
  assert.ok(rig.events("auth_fallback").every(line => line.includes(`model=${terra}`) && line.includes(`target=${terra}`)));
  assert.ok(rig.events("request_complete").some(line => line.includes(`model=${terra}`) && line.includes("route=auth_fallback:codex")));
  assert.ok(!rig.logs.join("\n").includes(alias));
});

test("uses only the exact request key for terra and its full ID", async t => {
  for (const [rows, statuses, expected] of [
    [authRows("terra"), [200, 401], [opus]],
    [authRows(terra, sonnet), [401, 200], [sonnet]],
    [{ ...authRows("terra"), ...authRows(terra, sonnet) }, [200, 200], [opus, sonnet]],
  ] as const) {
    const rig = await codexRefusal(t, { authFallbacks: rows });
    for (const [index, model] of ["terra", terra].entries()) {
      const status = statuses[index];
      await expectReply(await post(rig.url, body(model)), status ?? 0, status === 200 ? success : error(refused));
    }
    expectBodies(rig.anthropic.requests, expected.map(model => body(model)));
  }
});

test("does not borrow an entry through an alias or a redirect", async t => {
  const redirect = "claude-opus-5-5";
  const rig = await codexRefusal(t, { authFallbacks: authRows(terra), modelRedirects: { [redirect]: { target: `codex:${terra}` } } });
  for (const [name, model] of [["an alias", alias], ["a redirect", redirect]] as const) {
    await t.test(`does not borrow the keyed target through ${name}`, async () => {
      await expectReply(await post(rig.url, body(model)), 401, error(refused));
      assert.equal(rig.anthropic.requests.length, 0);
      assert.deepEqual(rig.events("auth_fallback"), []);
    });
  }
  await expectReply(await post(rig.url, body(terra)), 200, success);
  assert.equal(rig.anthropic.requests.length, 1);
});

test("keeps unknown names, off providers and invalid qualified names on their normal routes", async t => {
  const unknown = "not-a-catalog-fixture";
  const invalid = "together:";
  const rig = await codexRefusal(t, { providers: { kimi: { enabled: false } }, authFallbacks: { ...authRows(unknown), ...authRows("k3"), ...authRows(invalid), ...authRows(terra) } });
  await expectReply(await post(rig.url, body(unknown)), 200, success);
  const off = await post(rig.url, body("k3"));
  assert.equal(off.status, 400);
  assert.match(await off.text(), /Kimi is not turned on\./);
  const rejected = await post(rig.url, body(invalid));
  assert.equal(rejected.status, 400);
  await rejected.text();
  expectBodies(rig.anthropic.requests, [body(unknown)]);
  assert.deepEqual(rig.events("auth_fallback"), []);
  await expectReply(await post(rig.url, body(terra)), 200, success);
  assert.equal(rig.anthropic.requests.length, 2);
});

for (const type of ["thinking", "redacted_thinking"]) {
  test(`reports ${type} history without a forward or raw alias in the logs`, async t => {
    const rig = await codexRefusal(t);
    const res = await post(rig.url, body(alias, history(type)));
    const expected = error(`${refused} ${note}`);
    await expectReply(res, 401, expected);
    assert.equal(rig.anthropic.requests.length, 0);
    assert.deepEqual(rig.events("auth_fallback_declined"), [
      `level=warn event=auth_fallback_declined model=${terra} provider=codex reason=history_thinking`,
    ]);
    assert.ok(rig.events("request_complete").some(line => line.includes(`model=${terra}`)));
    assert.ok(!rig.logs.join("\n").includes(alias));
  });
}

test("declines duplicate keys on the message path and allows duplicates inside tool values", async t => {
  const rig = await codexRefusal(t, { authFallbacks: authRows("terra") });
  const slash = String.fromCharCode(92);
  const cases = [
    ["model", body("terra").replace('"model":"terra"', '"model":"terra","model":"terra"')],
    ["top level", body("terra").replace('"max_tokens":32', '"max_tokens":32,"max_tokens":32')],
    ["messages", body("terra", history("thinking")).replace(/}$/, `,"mes${slash}u0073ages":[{"role":"user","content":"ok"}]}`)],
    ["content", body("terra", history("thinking")).replace('"role":"assistant"', '"role":"assistant","content":"old"')],
    ["type", body("terra", history("thinking")).replace('"type":"thinking"', `"type":"thinking","ty${slash}u0070e":"text","text":"ok"`)],
  ] as const;
  for (const [key, text] of cases) {
    await t.test(`keeps the prior reply for a duplicate ${key} key`, async () => {
      const before = rig.anthropic.requests.length;
      await expectReply(await post(rig.url, text), 401, error(refused));
      assert.equal(rig.anthropic.requests.length, before);
    });
  }
  assert.equal(rig.anthropic.requests.length, 0);
  assert.deepEqual(rig.events("auth_fallback_declined"), []);
  const tool = '{"model":"terra","messages":[{"role":"assistant","content":[{"type":"tool_use","id":"toolu_example","name":"demo","input":{"type":"thinking","x":1,"x":2}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_example","content":"thinking"}]}],"max_tokens":32}';
  await expectReply(await post(rig.url, tool), 200, success);
  expectBodies(rig.anthropic.requests, [tool.replace('"terra"', JSON.stringify(opus))]);
});

async function codexRig(t: TestContext, expiresInMs: number, oauthHandler: UpstreamHandler, inference: UpstreamHandler,
  anthropic = replyClaude, extra: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-auth-fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const authFile = join(dir, "codex.json");
  await writeFile(authFile, makeAuthFileContent(makeAccessToken(Date.now() + expiresInMs)), { mode: 0o600 });
  const oauth = await fake(t, oauthHandler);
  const codex = await fake(t, inference);
  const { providers, ...overrides } = extra;
  const rig = await relay(t, { providers: { ...(typeof providers === "object" && providers !== null ? providers : {}),
    codex: { authFile, baseUrl: codex.url, oauthTokenUrl: `${oauth.url}/token`, aliases: { [alias]: terra } } },
    authFallbacks: authRows(alias), ...overrides }, {}, anthropic);
  return { ...rig, oauth, codex, authFile };
}

function codexRefusal(t: TestContext, extra?: Record<string, unknown>, anthropic = replyClaude, inference?: UpstreamHandler) {
  const fresh = makeAccessToken(Date.now() + 7_200_000);
  return codexRig(t, 3_600_000,
    (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: fresh })),
    inference ?? ((_req, res) => res.writeHead(401).end()), anthropic, extra);
}

for (const status of [200, 403]) {
  test(`keeps the original Codex ${status} reply for thinking history`, async t => {
    const fixture = await readFile(new URL("../fixtures/response/text-only.sse", import.meta.url), "utf8");
    const forbidden: UpstreamHandler = (_req, res) => res.writeHead(403).end("fixture refusal");
    const rig = await codexRig(t, 3_600_000, (_req, res) => res.writeHead(500).end(),
      status === 200 ? sseHandler(fixture) : forbidden);
    const res = await post(rig.url, body(alias, history("thinking")));
    if (status === 200) {
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { id: "resp_text1", type: "message", role: "assistant", model: "gpt-5.5",
        content: [{ type: "text", text: "Hello from codex" }], stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 5 } });
    } else {
      await expectReply(res, 403,
        '{"type":"error","error":{"type":"permission_error","message":"codex upstream error (403): fixture refusal"}}');
    }
    assert.equal(rig.codex.requests.length, 1);
    assert.equal(rig.oauth.requests.length, 0);
    assert.equal(rig.anthropic.requests.length, 0);
    assert.deepEqual(rig.events("auth_fallback_declined"), []);
  });
}

test("streams the Claude fallback after an inference refusal and uses Codex after a new sign-in", async t => {
  const fixture = await readFile(new URL("../fixtures/response/text-only.sse", import.meta.url), "utf8");
  const claudeSse = [
    `event: message_start\ndata: {"type":"message_start","message":{"id":"msg_claude","type":"message","role":"assistant","model":"${opus}","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}`,
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"héllo from Claude"}}',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":4}}',
    'event: message_stop\ndata: {"type":"message_stop"}',
  ].join("\n\n") + "\n\n";
  const sendSse = sseHandler(fixture);
  const rig = await codexRefusal(t, undefined, sseHandler(claudeSse), (req, res, bytes, index) => {
    if (index < 2) res.writeHead(401).end();
    else sendSse(req, res, bytes, index);
  });
  const stream = { stream: true };
  const first = await post(rig.url, body(alias, user, stream));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-type"), "text/event-stream");
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), Buffer.from(claudeSse));
  assert.equal(rig.oauth.requests.length, 1);
  assert.equal(rig.codex.requests.length, 2);
  expectBodies(rig.anthropic.requests, [body(opus, user, stream)]);
  assert.deepEqual(rig.events("auth_fallback"), [
    `level=warn event=auth_fallback model=${terra} provider=codex target=${terra} reason=upstream_auth`,
  ]);

  await writeFile(rig.authFile, makeAuthFileContent(makeAccessToken(Date.now() + 3_600_000), "fixture-new-grant"));
  const next = await post(rig.url, body(alias));
  assert.equal(next.status, 200);
  assert.doesNotMatch(await next.text(), /from Claude/);
  assert.equal(rig.codex.requests.length, 3);
  assert.equal(rig.oauth.requests.length, 1);
  assert.equal(rig.anthropic.requests.length, 1);
  assert.equal(rig.events("auth_fallback").length, 1);
});

for (const report of [false, true]) {
  test(report ? "reports a final Codex 401 with fixed text and safe headers" : "falls back only after the final Codex inference 401", async t => {
    const marker = "fixture-private-upstream-detail";
    const fresh = makeAccessToken(Date.now() + 7_200_000);
    const rig = await codexRig(t, 3_600_000,
      (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ access_token: fresh })),
      (_req, res) => res.writeHead(401, { "retry-after": "30", "request-id": marker, "www-authenticate": marker }).end(marker));
    const res = await post(rig.url, body(alias, report ? history("thinking") : user));
    if (report) {
      assert.equal(res.headers.get("retry-after"), "30");
      assert.equal(res.headers.get("request-id"), null);
      assert.equal(res.headers.get("www-authenticate"), null);
      await expectReply(res, 401, error(`codex upstream error (401) — run \`codex login\` ${note}`));
      assert.equal(rig.anthropic.requests.length, 0);
      assert.equal(rig.events("auth_fallback_declined").length, 1);
      assert.ok(rig.events("codex_upstream_error").some(line => line.includes(`model=${terra}`)));
      assert.ok(rig.events("request_complete").some(line => line.includes(`model=${terra}`)));
    } else {
      await expectReply(res, 200, success);
      assert.equal(rig.anthropic.requests.length, 1);
      assert.ok(rig.events("auth_fallback")[0]?.endsWith("reason=upstream_auth"));
      assert.ok(rig.events("codex_upstream_error").some(line => line.includes(`model=${terra}`)));
    }
    assert.equal(rig.codex.requests.length, 2);
    assert.equal(rig.oauth.requests.length, 1);
    assert.ok(!rig.logs.join("\n").includes(marker));
    assert.ok(!rig.logs.join("\n").includes(alias));
  });
}

test("does not switch on count_tokens or a body over the window", async t => {
  const rig = await codexRefusal(t, { limits: { maxBufferedBodyBytes: 128 }, authFallbacks: authRows("terra") });
  const counted = await post(rig.url, body("terra"), "/v1/messages/count_tokens");
  assert.equal(counted.status, 200);
  assert.match(await counted.text(), /^\{"input_tokens":\d+\}$/);
  const large = await post(rig.url, body("terra", [{ role: "user", content: "x".repeat(256) }]));
  assert.equal(large.status, 413);
  assert.match(await large.text(), /request body exceeds 128 bytes/);
  assert.equal(rig.anthropic.requests.length, 0);
  assert.deepEqual(rig.events("auth_fallback"), []);
  await expectReply(await post(rig.url, body("terra")), 200, success);
  assert.equal(rig.anthropic.requests.length, 1);
});

test("a primary-rule hop does not switch back to Claude on a missing key", async t => {
  const target = "together:fixture/primary";
  const rig = await relay(t, { providers: { together: {} }, authFallbacks: authRows(target),
    modelRedirects: { [opus]: { primary: "anthropic", fallbacks: [{ target, metered: true }] } } },
    { providerDeps: { together: { platform: "linux", env: {}, setTimer: () => () => {},
      exec: async () => assert.fail("unexpected Keychain call") } } },
    (_req, res) => res.writeHead(429, { "anthropic-ratelimit-unified-status": "rejected" }).end('{"type":"error"}'));
  const res = await post(rig.url, body(opus));
  assert.equal(res.status, 401);
  assert.match(await res.text(), /Together key is missing/);
  expectBodies(rig.anthropic.requests, [body(opus)]);
  assert.deepEqual(rig.events("auth_fallback"), []);
    const direct = await post(rig.url, body(target));
    assert.equal(direct.status, 401);
    assert.match(await direct.text(), /Together key is missing/);
    assert.equal(rig.anthropic.requests.length, 1);
    assert.deepEqual(rig.events("auth_fallback"), []);
});

test("refuses the old path without auth fallback", async t => {
  const api = await fake(t, (_req, res) => res.writeHead(401).end("Codex ingress denial"));
  const rig = await relay(t, { codexIngress: { enabled: true, apiBaseUrl: `${api.url}/v1` }, authFallbacks: authRows("terra") });
  const text = body("terra");
  const reply = await post(rig.url, text, "/codex/v1/responses");
  assert.equal(reply.status, 400);
  assert.match(await reply.text(), /subswitch_codex_client_removed/);
  assert.equal(api.connectionCount, 0);
  assert.equal(rig.anthropic.requests.length, 0);
  assert.deepEqual(rig.events("auth_fallback"), []);
  await expectReply(await post(rig.url, text), 401, error(missing));
  assert.equal(rig.anthropic.requests.length, 0);
});
