import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKeychainReader } from "../../src/keychain-read.js";
import { KIMI_REGION_TABLE } from "../../src/kimi-constants.js";
import { kimiGrantOf } from "../../src/kimi-native-auth.js";
import { createKimiNativeStore, type KimiTokenRecord } from "../../src/kimi-native-store.js";
import { createConsoleLogger } from "../../src/logger.js";
import { ok } from "../../src/result.js";
import { BOOTSTRAP, GENERATE, GEMINI_TEST_MODEL, geminiTestProvider, startGeminiFake } from "../fixtures/gemini.js";
import { makeAccessToken, makeAuthFileContent, rawHttpRequest, startFakeUpstream, startSubswitch,
  type UpstreamHandler } from "./fake-upstreams.js";

const codexModel = "terra";
const kimiModel = "k3";
const togetherModel = "together:fixture/exclusions";
const claudeModel = "claude-opus-5-5";
const success = '{"type":"message","role":"assistant","content":[{"type":"text","text":"from Claude"}]}';
const invalidGrant = '{"error":"invalid_grant"}';
const messages = [{ role: "user", content: "hello" }];
const body = (model: string, extra: object = {}) => JSON.stringify({ model, max_tokens: 16, messages, ...extra });
const error = (type: string, message: string) => JSON.stringify({ type: "error", error: { type, message } });
const authError = (message: string) => error("authentication_error", message);
const apiError = (message: string) => error("api_error", message);
const reply = (status: number, text = ""): UpstreamHandler => (_req, res) => res.writeHead(status).end(text);
const disconnect: UpstreamHandler = (_req, res) => res.destroy();
const unreachable: UpstreamHandler = (_req, res) => res.writeHead(500).end("Unexpected fake upstream request");

async function fake(t: TestContext, handle: UpstreamHandler) {
  const upstream = await startFakeUpstream(handle);
  t.after(upstream.close);
  return upstream;
}

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "subswitch-fallback-exclusions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

type Options = NonNullable<Parameters<typeof startSubswitch>[1]>;

async function relay(t: TestContext, model: string, config: Record<string, unknown> = {}, options: Options = {},
  handle: UpstreamHandler = reply(200, success)) {
  const anthropic = await fake(t, handle);
  const proxy = await startSubswitch({ anthropic: { baseUrl: anthropic.url },
    authFallbacks: { [model]: { claudeModel } }, ...config }, options);
  t.after(proxy.close);
  return {
    proxy, anthropic,
    empty: () => assert.equal(anthropic.requests.length, 0),
    send: (extra?: object, path = "/v1/messages") => fetch(`${proxy.url}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: body(model, extra), signal: AbortSignal.timeout(5_000),
    }),
    forwarded: () => assert.deepEqual(anthropic.requests.map(req => req.body), [Buffer.from(body(claudeModel))]),
  };
}

async function expectReply(response: Response, status: number, text: string) {
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, status);
  assert.deepEqual(bytes, Buffer.from(text));
}

async function codex(t: TestContext, inference: UpstreamHandler, renew: UpstreamHandler = unreachable,
  { expired = false, requestTimeoutMs = 4_000, extra = {} as Record<string, unknown> } = {}) {
  const [upstream, oauth, dir] = await Promise.all([fake(t, inference), fake(t, renew), scratch(t)]);
  const authFile = join(dir, "codex.json");
  await writeFile(authFile, makeAuthFileContent(makeAccessToken(Date.now() + (expired ? -60_000 : 3_600_000))), { mode: 0o600 });
  const rig = await relay(t, codexModel, { providers: { codex: { authFile,
    baseUrl: upstream.url, oauthTokenUrl: `${oauth.url}/token`, requestTimeoutMs } }, ...extra });
  return { ...rig, upstream, oauth };
}

function codexRefusal(t: TestContext, extra: Record<string, unknown>) {
  return codex(t, reply(401), reply(200, JSON.stringify({ access_token: makeAccessToken(Date.now() + 7_200_000) })), { extra });
}

for (const [status, type] of [[429, "rate_limit_error"], [500, "api_error"], [503, "api_error"], [529, "api_error"],
  [400, "invalid_request_error"], [403, "permission_error"]] as const) {
  test(`keeps the Codex inference ${status} reply`, async t => {
    const rig = await codex(t, reply(status));
    await expectReply(await rig.send(), status, error(type, `codex upstream error (${status})`));
    rig.empty();
    assert.equal(rig.upstream.requests.length, 1);
    assert.equal(rig.oauth.requests.length, 0);
  });
}

for (const [name, handle, status, text] of [
  ["inference transport fault", disconnect, 502, "codex upstream unreachable"],
  ["inference timeout", () => {}, 504, "codex request timed out"],
] as const) {
  test(`keeps the Codex ${name} reply`, async t => {
    const rig = await codex(t, handle, unreachable, { requestTimeoutMs: 1_000 });
    await expectReply(await rig.send(), status, apiError(text));
    rig.empty();
    assert.equal(rig.upstream.requests.length, 1);
    assert.equal(rig.oauth.requests.length, 0);
  });
}

for (const [name, handle, text] of [
  ["transport fault", disconnect, "token endpoint unreachable"],
  ["503", reply(503, invalidGrant), "token endpoint returned 503"],
  ["429", reply(429, invalidGrant), "token endpoint returned 429"],
  ["408", reply(408, invalidGrant), "token endpoint returned 408"],
] as const) {
  test(`keeps the Codex token host ${name} reply on two requests`, async t => {
    const rig = await codex(t, unreachable, handle, { expired: true });
    for (const count of [1, 2]) {
      await expectReply(await rig.send(), 401, authError(`codex token refresh failed (${text}) — run \`codex login\``));
      rig.empty();
      assert.equal(rig.oauth.requests.length, count, "each request renews once");
    }
    assert.equal(rig.upstream.requests.length, 0);
  });
}

test("keeps the Codex expiry reply after an invalid grant", async t => {
  const rig = await codex(t, unreachable, reply(400, invalidGrant), { expired: true });
  await expectReply(await rig.send(), 401, authError("The Codex sign-in expired. Run `codex login` in your own Terminal."));
  rig.empty();
  assert.equal(rig.oauth.requests.length, 1);
  assert.equal(rig.upstream.requests.length, 0);
});

test("ends a committed Codex response with a stream error after the upstream closes", async t => {
  let closeUpstream: (() => void) | undefined;
  const rig = await codex(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"response.created","response":{"id":"resp_exclusion","model":"fixture-codex"}}\n\n');
    closeUpstream = () => res.destroy();
  });
  const response = await rig.send({ stream: true });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.ok(first.value?.byteLength);
  assert.ok(closeUpstream);
  closeUpstream();
  const chunks = [Buffer.from(first.value)];
  let ended = false;
  for (let i = 0; i < 64; i++) {
    const next = await reader.read();
    if (next.done) { ended = true; break; }
    chunks.push(Buffer.from(next.value));
  }
  assert.ok(ended, "the error ends the stream");
  const start = 'event: message_start\ndata: {"type":"message_start","message":{"id":"resp_exclusion","type":"message","role":"assistant","model":"fixture-codex","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}\n\n';
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(`${start}event: error\ndata: ${apiError("codex stream interrupted")}\n\n`));
  rig.empty();
  assert.equal(rig.upstream.requests.length, 1);
  assert.equal(rig.oauth.requests.length, 0);
});

test("TP-94: switches from an auto Gemini source after inference refuses the sign-in", async t => {
  const fixture = await startGeminiFake(t, reply(401));
  const logs: string[] = [];
  const rig = await relay(t, "carbon", {}, { providerDeps: { gemini: fixture.deps },
    logger: createConsoleLogger("info", line => logs.push(line)) });
  assert.deepEqual(fixture.execs, []);
  await expectReply(await rig.send(), 200, success);
  rig.forwarded();
  assert.deepEqual(fixture.upstream.requests.map(req => req.url), [BOOTSTRAP, GENERATE]);
  assert.ok(logs.some(line => line.startsWith("level=warn event=auth_fallback ") && line.endsWith("reason=upstream_auth")));
  assert.ok(logs.some(line => line.includes("event=request_complete ") && line.includes("route=auth_fallback:gemini")));
});

const geminiSignIn = authError("The Gemini sign-in is not usable. Sign in again with `agy` in your own Terminal.");

function gemini(t: TestContext, fixture: Awaited<ReturnType<typeof startGeminiFake>>, reader = fixture.deps.reader, row = true) {
  return relay(t, GEMINI_TEST_MODEL, { ...(row ? {} : { authFallbacks: {} }), providers: { gemini: geminiTestProvider } },
    { providerDeps: { gemini: { ...fixture.deps, reader } } });
}

function geminiRecord(access: string, refresh: string, expiry: string) {
  return `go-keyring-base64:${Buffer.from(JSON.stringify({ token: { access_token: access, refresh_token: refresh, expiry } })).toString("base64")}`;
}

for (const scenario of ["same bearer", "replacement bearer", "inference refusal"] as const) {
  test(`checks the Gemini refusal source with ${scenario}`, async t => {
    const inference = scenario === "inference refusal";
    const fixture = await startGeminiFake(t, reply(401), inference ? undefined : reply(401));
    const { reader } = fixture.deps;
    const readSecret = t.mock.fn<typeof reader.readSecret>((...args) => reader.readSecret(...args));
    if (scenario === "replacement bearer") {
      readSecret.mock.mockImplementationOnce(async () => ok(geminiRecord(`replacement-${fixture.access}`, fixture.refresh, "2099-01-01T00:00:00Z")), 1);
    }
    const rig = await gemini(t, fixture, { ...reader, readSecret });
    await expectReply(await rig.send(), inference ? 200 : 401, inference ? success : geminiSignIn);
    assert.equal(readSecret.mock.callCount(), 2);
    const paths = inference ? [BOOTSTRAP, GENERATE] : scenario === "replacement bearer" ? [BOOTSTRAP, BOOTSTRAP] : [BOOTSTRAP];
    assert.deepEqual(fixture.upstream.requests.map(req => req.url), paths);
    if (inference) rig.forwarded();
    else rig.empty();
    if (scenario === "same bearer") {
      await expectReply(await rig.send(), 401, geminiSignIn);
      rig.empty();
      assert.equal(readSecret.mock.callCount(), 3);
      assert.deepEqual(fixture.upstream.requests.map(req => req.url), paths);
    }
  });
}

for (const [exitCode, row] of [[44, true], [44, false], [1, true]] as const) {
  test(`uses the Gemini Keychain exit ${exitCode} result (entry: ${row})`, async t => {
    const fixture = await startGeminiFake(t, unreachable);
    const exec = t.mock.fn(async () => Promise.reject(Object.assign(new Error("fixture Keychain exit"), { code: exitCode })));
    const reader = createKeychainReader({ platform: "darwin", env: {}, loginKeychainPath: "/fixture/login.keychain-db",
      setTimer: () => () => {}, exec });
    const rig = await gemini(t, fixture, reader, row);
    if (exitCode === 44) {
      await expectReply(await rig.send(), 401, authError("Subswitch did not find the Gemini sign-in in Keychain. Sign in again with `agy` in your own Terminal."));
    } else {
      await expectReply(await rig.send(), 503, apiError("Subswitch could not read from Keychain. Check Keychain access, then restart Subswitch."));
    }
    rig.empty();
    assert.equal(exec.mock.callCount(), 1);
    assert.equal(fixture.upstream.requests.length, 0);
  });
}

test("keeps the local Gemini expiry reply without a Google call", async t => {
  const fixture = await startGeminiFake(t, unreachable);
  const rig = await gemini(t, fixture, { ...fixture.deps.reader,
    readSecret: async () => ok(geminiRecord(fixture.access, fixture.refresh, "2000-01-01T00:00:00Z")) });
  await expectReply(await rig.send(), 401, authError("The Gemini sign-in expired. Sign in again with `agy` in your own Terminal."));
  rig.empty();
  assert.equal(fixture.upstream.requests.length, 0);
});

test("keeps the Gemini 403 reply and the account stop on the next request", async t => {
  const fixture = await startGeminiFake(t, reply(403, JSON.stringify({ error: { code: 403,
    details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" }],
  } })));
  const rig = await gemini(t, fixture);
  for (const text of ["Gemini blocked access to the account.", "Gemini account access is blocked."]) {
    await expectReply(await rig.send(), 403, error("permission_error", `${text} Check your account, then restart Subswitch.`));
    rig.empty();
  }
  assert.deepEqual(fixture.upstream.requests.map(req => req.url), [BOOTSTRAP, GENERATE]);
});

async function together(t: TestContext, exitCode: number | undefined, handle?: UpstreamHandler, extra: Record<string, unknown> = {}) {
  const upstream = await fake(t, reply(401));
  const exec = t.mock.fn(async () => {
    if (exitCode !== undefined) throw Object.assign(new Error("fixture Keychain exit"), { code: exitCode });
    return { stdout: `fixture-together-${randomUUID()}` };
  });
  const options: Options = { providerDeps: { together: { platform: "darwin", env: {}, setTimer: () => () => {}, exec } } };
  const rig = await relay(t, togetherModel, { providers: { together: { baseUrl: `${upstream.url}/v1` } }, ...extra }, options, handle);
  return { ...rig, exec, upstream };
}

const togetherMissing = authError('Together key is missing. Set TOGETHER_API_KEY or add the macOS Keychain item "Subswitch Together API key".');

for (const exitCode of [44, 1]) {
  test(`uses the Together Keychain exit ${exitCode} result`, async t => {
    const rig = await together(t, exitCode);
    await expectReply(await rig.send(), 401, togetherMissing);
    rig.empty();
    assert.equal(rig.exec.mock.callCount(), 1);
  });
}

test("keeps the off-provider reply before a Kimi store read", async t => {
  const rig = await relay(t, kimiModel, { providers: { kimi: { enabled: false } } });
  await expectReply(await rig.send(), 400, error("invalid_request_error", "Kimi is not turned on."));
  rig.empty();
  assert.deepEqual(rig.proxy.refusedStoreCalls, []);
});

async function kimi(t: TestContext, renew = unreachable, state: "expired" | "missing" | "unsafe" | "revoked" | "legacy-denied" | "clock-fault" | "valid" = "expired",
  inference = unreachable, row = true, auto = false) {
  const [dir, upstream, token] = await Promise.all([scratch(t), fake(t, inference), fake(t, renew)]);
  const slot = KIMI_REGION_TABLE.global.credentialFile;
  const file = join(dir, "credentials", slot);
  await mkdir(join(dir, "credentials"), { mode: 0o700 });
  let now = Date.now();
  const revoked = state === "revoked";
  const record: KimiTokenRecord = {
    access_token: revoked ? "" : randomUUID(), refresh_token: revoked ? "" : randomUUID(),
    expires_at: revoked ? 0 : Math.floor(now / 1000) + (state === "valid" ? 3600 : -60), expires_in: revoked ? 0 : 3600, scope: "kimi-code", token_type: "Bearer",
  };
  if (state !== "missing") await writeFile(file, JSON.stringify(record), { mode: 0o600 });
  if (state === "unsafe") await chmod(file, 0o644);
  if (state === "legacy-denied") {
    await mkdir(join(dir, "oauth"), { mode: 0o700 });
    await writeFile(join(dir, "oauth", `${slot.slice(0, -5)}.subswitch-renewal.json`),
      JSON.stringify({ version: 1, grant: kimiGrantOf(record), outcome: "denied", retryAt: 0, failures: 1 }), { mode: 0o600 });
  }
  const store = createKimiNativeStore(file);
  const logs: string[] = [];
  const direct = `${upstream.url}/coding/v1`;
  const renewUrl = `${token.url}/api/oauth/token`;
  const rig = await relay(t, kimiModel, { ...(row ? {} : { authFallbacks: {} }),
    ...(auto ? {} : { providers: { kimi: { authFile: file, baseUrl: direct, oauthTokenUrl: renewUrl } } }) }, {
    logger: createConsoleLogger("debug", line => logs.push(line)),
    providerDeps: { kimi: { openStore: () => store, fetch: auto ? async (input, init) => {
      const url = String(input);
      if (url === "https://api.kimi.ai/coding/v1/messages?beta=true") return fetch(`${direct}/messages?beta=true`, init);
      assert.equal(url, "https://auth.kimi.ai/api/oauth/token");
      return fetch(renewUrl, init);
    } : fetch, now: () => {
      if (state === "clock-fault") throw new Error("fixture credential clock failure");
      return now;
    } } },
  });
  return { ...rig, token, upstream, store, logs, file, record, advance: () => { now += 30_001; } };
}

const kimiExpired = authError("The Kimi sign-in expired. Run `kimi login` in your own Terminal.");

for (const [state, status, text] of [
  ["unsafe", 401, authError("The Kimi sign-in file or one of its folders is not private to your user. Set mode 0700 on the folders and mode 0600 on the file, remove links, then retry.")],
  ["revoked", 401, kimiExpired],
  ["legacy-denied", 401, kimiExpired],
  ["clock-fault", 500, apiError("Kimi credential load failed")],
] as const) {
  test(`keeps the Kimi ${state} reply`, async t => {
    const rig = await kimi(t, unreachable, state);
    await expectReply(await rig.send(), status, text);
    rig.empty();
    assert.equal(rig.token.requests.length, 0);
    assert.equal(rig.upstream.requests.length, 0);
  });
}

for (const row of [false, true]) {
  test(`keeps the missing Kimi sign-in reply (entry: ${row})`, async t => {
    const rig = await kimi(t, unreachable, "missing", unreachable, row);
    await expectReply(await rig.send(), 401, authError("Subswitch did not find the Kimi sign-in file. Run `kimi login` in your own Terminal."));
    rig.empty();
    assert.equal(rig.token.requests.length + rig.upstream.requests.length, 0);
  });
}

test("TP-120: an auto Kimi request uses a sign-in file created after an absent request", async t => {
  const rig = await kimi(t, unreachable, "missing", reply(503), true, true);
  await expectReply(await rig.send(), 401, authError("Subswitch did not find the Kimi sign-in file. Run `kimi login` in your own Terminal."));
  assert.equal(rig.upstream.requests.length, 0);
  await writeFile(rig.file, JSON.stringify({ ...rig.record, expires_at: Math.floor(Date.now() / 1000) + 3600 }), { mode: 0o600 });
  const response = await rig.send();
  assert.equal(response.status, 503);
  await response.arrayBuffer();
  assert.equal(rig.upstream.requests.length, 1);
  assert.equal(rig.token.requests.length, 0);
  rig.empty();
});

test("keeps an expired Kimi sign-in local after an invalid grant", async t => {
  const rig = await kimi(t, reply(400, invalidGrant));
  await expectReply(await rig.send(), 401, kimiExpired);
  rig.empty();
  assert.equal(rig.token.requests.length, 1);
  assert.equal(rig.upstream.requests.length, 0);
});

test("TP-94: switches an auto Kimi source only after inference refuses the renewed sign-in", async t => {
  const renewed = randomUUID();
  const rig = await kimi(t, reply(200, JSON.stringify({ access_token: renewed, expires_in: 3600 })), "valid", reply(401), true, true);
  await expectReply(await rig.send(), 200, success);
  rig.forwarded();
  assert.equal(rig.token.requests.length, 1);
  assert.equal(rig.upstream.requests.length, 2);
  assert.notEqual(rig.upstream.requests[0]?.headers.authorization, `Bearer ${renewed}`);
  assert.equal(rig.upstream.requests[1]?.headers.authorization, `Bearer ${renewed}`);
  assert.ok(rig.logs.some(line => line.startsWith("level=warn event=auth_fallback ") && line.endsWith("reason=upstream_auth")));
  assert.ok(rig.logs.some(line => line.includes("event=request_complete ") && line.includes("route=auth_fallback:kimi")));
});

test("keeps the Kimi client refusal and does not send the refused grant again", async t => {
  const rig = await kimi(t, reply(401, '{"error":"invalid_client"}'));
  const text = authError("The Kimi sign-in service refused the Subswitch client, so Subswitch does not send this renewal again. Update Subswitch, or run the Kimi CLI once in your own Terminal, then retry.");
  for (const request of ["first", "next"]) {
    await expectReply(await rig.send(), 401, text);
    rig.empty();
    assert.equal(rig.token.requests.length, 1, request);
  }
  assert.equal(rig.upstream.requests.length, 0);
});

for (const [status, marker, clientStatus, text, callsAfterBackoff] of [
  [429, "busy", 503, apiError("The Kimi sign-in renewal must wait before the next try. Retry the request later."), 2],
  [408, "pending", 401, authError("A Kimi sign-in renewal has no known result, so Subswitch does not send it again. Run the Kimi CLI once in your own Terminal, then retry."), 1],
] as const) {
  test(`keeps the Kimi token host ${status} reply and ${marker} marker`, async t => {
    const rig = await kimi(t, reply(status, invalidGrant));
    const check = async (count: number) => {
      await expectReply(await rig.send(), clientStatus, text);
      rig.empty();
      assert.equal(rig.token.requests.length, count);
      assert.equal((await rig.store.readMarker(AbortSignal.timeout(1_000)))?.outcome, marker);
    };
    await check(1);
    await check(1);
    rig.advance();
    await check(callsAfterBackoff);
    assert.equal(rig.upstream.requests.length, 0);
  });
}

test("refuses a foreign Host and Origin before an otherwise eligible route", async t => {
  const rig = await together(t, undefined);
  for (const [headers, text] of [
    [["Host", "foreign.invalid"], "request Host is not a loopback address this relay answers for"],
    [["Host", new URL(rig.proxy.url).host, "Origin", "https://foreign.invalid"], "request Origin is not a loopback origin"],
  ] as const) {
    const res = await rawHttpRequest(`${rig.proxy.url}/v1/messages`, {
      method: "POST", rawHeaders: [...headers, "Content-Type", "application/json"], body: Buffer.from(body(togetherModel)),
    });
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, Buffer.from(error("permission_error", text)));
    rig.empty();
    assert.equal(rig.exec.mock.callCount(), 0);
  }
  await expectReply(await rig.send(), 200, success);
  rig.forwarded();
});

test("keeps the exact 413 reply for an over-window keyed request", async t => {
  const rig = await codexRefusal(t, { limits: { maxBufferedBodyBytes: 128 } });
  await expectReply(await rig.send({ messages: [{ role: "user", content: "x".repeat(256) }] }), 413,
    error("request_too_large", "request body exceeds 128 bytes"));
  rig.empty();
  await expectReply(await rig.send(), 200, success);
  rig.forwarded();
});

test("keeps the exact primary-hop reply and does not switch back to Claude", async t => {
  const anthropicReply: UpstreamHandler = (_req, res) => res.writeHead(429, { "anthropic-ratelimit-unified-status": "rejected" }).end("fixture limit");
  const rig = await together(t, undefined, anthropicReply, {
    modelRedirects: { [claudeModel]: { primary: "anthropic", fallbacks: [{ target: togetherModel, metered: true }] } },
  });
  await expectReply(await rig.send({ model: claudeModel }), 401, authError("Together upstream error"));
  rig.forwarded();
  assert.equal(rig.exec.mock.callCount(), 1);
  assert.equal(rig.upstream.requests.length, 1);
  await expectReply(await rig.send(), 429, "fixture limit");
  assert.deepEqual(rig.anthropic.requests.map(req => req.body), [Buffer.from(body(claudeModel)), Buffer.from(body(claudeModel))]);
});

test("keeps the exact Codex ingress reply on its own path", async t => {
  const upstream = await fake(t, reply(401, "fixture Codex ingress refusal"));
  const rig = await codexRefusal(t, { codexIngress: { enabled: true, apiBaseUrl: `${upstream.url}/v1` } });
  await expectReply(await rig.send({}, "/codex/v1/responses"), 401, "fixture Codex ingress refusal");
  rig.empty();
  assert.deepEqual(upstream.requests.map(req => req.body), [Buffer.from(body(codexModel))]);
  await expectReply(await rig.send(), 200, success);
  rig.forwarded();
});
