import "../helpers/keychain-guard.mjs";
import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import childProcess, { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";
import { startSubswitch, startFakeUpstream } from "./fake-upstreams.js";
import { loadConfig, providerConfigFor } from "../../src/config.js";
import { PROVIDER_KEY_SPECS } from "../../src/api-key-specs.js";
import { makeLiveHttpGet, probeSubswitch } from "../../src/doctor.js";
import { classifyRelay } from "../../src/relay-record.js";
import { systemClock } from "../../src/routing/clock.js";
import { createOllamaRuntime } from "../../src/ollama-runtime.js";
import { buildDeps, createProxyServer, listenServer, liveOllamaDeps } from "../../src/server.js";
import { chatChunk, chatSse } from "../helpers/chat-sse.js";
import { cliChildFolders, runCliChild } from "../helpers/cli-child.js";
import { buildTestDeps, refusingProviderDeps } from "../helpers/server-deps.js";

const cleanups: (() => Promise<void>)[] = [];
let authDir: string;

before(async () => {
  authDir = await mkdtemp(join(tmpdir(), "subswitch-health-"));
  cleanups.push(() => rm(authDir, { recursive: true, force: true }));
  await writeFile(join(authDir, "auth.json"), "{}");
});

after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

// Use fixture paths so the health checks do not depend on local Codex state.
const startHealthProxy = (baseUrl: string, authFileName = "missing.json") =>
  startSubswitch({
    anthropic: { baseUrl },
    providers: { codex: { authFile: join(authDir, authFileName) } },
  });

for (const active of [true, false]) {
  it(`reports Together configured=${active} without credential I/O`, async (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    assert.ok(platform);
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    t.after(() => { Object.defineProperty(process, "platform", platform); });

    const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({
      providers: { codex: { authFile: join(authDir, "missing.json") }, ...(active ? { together: {} } : {}) },
    }) });
    assert.ok(loaded.ok);
    const exec = t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
      const callback = args.at(-1);
      if (typeof callback === "function") callback(new Error("Unexpected execFile call"), "", "");
    });
    syncBuiltinESMExports();
    t.after(() => { exec.mock.restore(); syncBuiltinESMExports(); });
    const refusedStoreCalls: string[] = [];
    const built = buildTestDeps(loaded.value.config, { log: () => {} }, {
      refusedStoreCalls,
      providerDeps: { together: { ...refusingProviderDeps(refusedStoreCalls).together,
        env: active ? { TOGETHER_API_KEY: randomUUID() } : {} } },
    });
    assert.ok(built.ok);
    const server = createProxyServer(built.value);
    assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const response = await fetch(`http://127.0.0.1:${address.port}/__subswitch/health`);
    assert.equal(response.status, 200);
    const body = await response.json() as { providers: readonly { id: string; modelCount: number }[] };
    const row = body.providers.find(({ id }) => id === "together");
    assert.ok(row);
    assert.deepEqual(row, { id: "together", configured: active, modelCount: row.modelCount, keySource: active ? "env" : null });
    assert.equal(exec.mock.callCount(), 0, "health must not call execFile");
    assert.deepEqual(refusedStoreCalls, []);

    // Check the same named import that the server uses.
    execFile("/usr/bin/true");
    assert.equal(exec.mock.callCount(), 1, "the mock must see calls through the named import");
  });
}

const keyHealthConfig = (planEnabled = false) => {
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({
    providers: { codex: { authFile: join(authDir, "auth.json") }, together: {}, ...(planEnabled ? { zai: {} } : {}) },
  }) });
  assert.ok(loaded.ok);
  return loaded.value.config;
};

for (const pairing of ["match", "foreign spec", "wrong kind", "no key provider"] as const) {
  it(`reports a key as configured only with a matching spec (${pairing})`, async (t) => {
    const target = pairing === "no key provider" ? "codex" : "together";
    const specMatches = pairing === "match";
    const refusedStoreCalls: string[] = [];
    const fake = refusingProviderDeps(refusedStoreCalls);
    const envRead = t.mock.fn(() => "x".repeat(16));
    const env = Object.defineProperty({}, PROVIDER_KEY_SPECS.together.envName, { get: envRead });
    const built = buildTestDeps(keyHealthConfig(), { log: () => {} }, {
      refusedStoreCalls,
      liveKeyEnv: { HOME: authDir },
      providerDeps: { together: { ...fake.together, env } },
      providerConfigFor: (config, id) => {
        if (id !== target || specMatches) return providerConfigFor(config, id);
        if (pairing === "no key provider") return providerConfigFor(config, "together");
        if (pairing === "wrong kind") return providerConfigFor(config, "codex");
        return { ...providerConfigFor(config, id), keySpec: { ...PROVIDER_KEY_SPECS.together } };
      },
    });
    assert.ok(built.ok);
    const server = createProxyServer(built.value);
    assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    const response = await fetch(`http://127.0.0.1:${address.port}/__subswitch/health`, { signal: t.signal });

    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    const parsed = HealthWithoutRedirectsSchema.parse(body);
    const row = parsed.providers?.find(({ id }) => id === target);
    assert.ok(row);
    assert.deepEqual(row, { id: target, configured: specMatches, keySource: specMatches ? "env" : null, modelCount: row.modelCount });
    // The separate Together row still reads its own env when Codex has the mismatch.
    assert.equal(envRead.mock.callCount(), specMatches || target === "codex" ? 1 : 0);
    assert.deepEqual(refusedStoreCalls, []);
  });
}

it("uses the selected live key env for health and Together requests", async (t) => {
  const { envName } = PROVIDER_KEY_SPECS.together;
  const hostEnv = process.env;
  process.env = { HOME: authDir, [envName]: "y".repeat(16) };
  t.after(() => { process.env = hostEnv; });
  const selected = "x".repeat(16);
  const read = t.mock.fn(() => selected);
  const liveKeyEnv = Object.defineProperty({ HOME: authDir }, envName, { get: read });
  const fetchImpl = t.mock.fn<typeof fetch>(async () => new Response(
    chatSse([chatChunk({ content: "fixture reply" }, "stop"), "[DONE]"]),
    { headers: { "content-type": "text/event-stream" } },
  ));
  const built = buildDeps(keyHealthConfig(), { log: () => {} }, { liveKeyEnv, fetchImpl });
  assert.ok(built.ok);
  const server = createProxyServer(built.value);
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  assert.equal(read.mock.callCount(), 0);

  const response = await fetch(`http://127.0.0.1:${address.port}/__subswitch/health`, { signal: t.signal });

  assert.equal(response.status, 200);
  const parsed = HealthWithoutRedirectsSchema.parse(await response.json());
  const row = parsed.providers?.find(({ id }) => id === "together");
  assert.equal(read.mock.callCount(), 1);
  assert.ok(row);
  assert.deepEqual(row, { id: "together", configured: true, keySource: "env", modelCount: row.modelCount });

  const message = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: t.signal,
    body: JSON.stringify({ model: "together:fixture/selected-env", messages: [{ role: "user", content: "fixture" }], max_tokens: 16 }),
  });

  assert.equal(message.status, 200);
  assert.match(await message.text(), /fixture reply/);
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.equal(new Headers(fetchImpl.mock.calls[0]?.arguments[1]?.headers).get("authorization"), `Bearer ${selected}`);
});

// Pin the strict health shape with no redirect rules.
const HealthWithoutRedirectsSchema = z.strictObject({
  name: z.literal("subswitch"),
  version: z.string().max(64),
  inFlight: z.int().nonnegative(),
  handover: z.literal(1),
  ollama: z.strictObject({ enabled: z.boolean(), endpointId: z.string().regex(/^[a-f0-9]{64}$/),
    snapshotRevision: z.int().positive().nullable() }),
  pid: z.int().min(2).optional(),
  nonce: z.string().regex(/^[a-f0-9]{32}$/).optional(),
  providers: z.array(z.strictObject({
    id: z.string(), configured: z.boolean(), modelCount: z.int().nonnegative(),
    keySource: z.literal("env").nullable().optional(),
    state: z.enum(["removed", "on", "off"]).optional(),
  })).optional(),
}).refine(({ pid, nonce }) => (pid === undefined) === (nonce === undefined));

it("reports the accepted Ollama gate and only the selected snapshot without a network call", async t => {
  const selected = await startFakeUpstream((_req, res) => res.end());
  const other = await startFakeUpstream((_req, res) => res.end());
  t.after(() => Promise.all([selected.close(), other.close()]));
  const address = new URL(selected.url).host;
  const otherAddress = new URL(other.url).host;
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const deps = liveOllamaDeps({ home: folders.home, env: { XDG_CACHE_HOME: folders.cacheHome }, childSpawn: () => assert.fail("Unexpected spawn") });
  for (const [host, revision] of [[address, 17], [otherAddress, 93]] as const) {
    const staged = await deps.stageSnapshot?.(deps.snapshotDirectory, host, { serverVersion: "0.40.25", evidence: [], revision });
    assert.ok(staged?.ok);
    assert.ok((await staged.value.publish(() => true)).ok);
  }
  const parse = (enabled: boolean) => loadConfig({ configPath: "fixture", globalConfigPath: false, env: {},
    readFile: () => JSON.stringify({ providers: { ollama: { address, enabled } } }) });
  const start = parse(true);
  const off = parse(false);
  assert.ok(start.ok && off.ok);
  const built = buildTestDeps(start.value.config, { log: () => {} }, { providerDeps: { ollama: host => createOllamaRuntime(host, {
    ...deps, withConnection: async () => assert.fail("Health must not connect"),
  }) } });
  assert.ok(built.ok);
  let snapshot = built.value.initialSnapshot;
  const relay = createProxyServer(built.value, () => snapshot);
  assert.ok((await listenServer(relay, 0, "127.0.0.1")).ok);
  t.after(async () => { await built.value.shutdownProviders(); relay.close(); relay.closeAllConnections(); });
  const bound = relay.address();
  assert.ok(bound && typeof bound !== "string");
  const health = async () => HealthWithoutRedirectsSchema.parse(await (await fetch(
    `http://127.0.0.1:${bound.port}/__subswitch/health`, { signal: t.signal })).json()).ollama;
  const endpointId = createHash("sha256").update(address).digest("hex");
  const catalogProvider = async (enabled: boolean) => {
    await writeFile(folders.configFile, JSON.stringify({ providers: { ollama: { address, enabled } } }));
    const catalog = await runCliChild(folders, ["models", "--json", "--schema-version", "4"]);
    assert.equal(catalog.code, 0, catalog.stderr);
    const { providers } = z.object({ providers: z.array(z.looseObject({ id: z.string() })) }).parse(JSON.parse(catalog.stdout));
    return providers.find(({ id }) => id === "ollama");
  };
  const live = await health();
  assert.deepEqual(live, { enabled: true, endpointId, snapshotRevision: 17 });
  assert.deepEqual(await catalogProvider(true), { id: "ollama", qualifier: "ollama:", ...live });
  const accepted = built.value.buildReloadSnapshot(off.value, start.value, snapshot);
  assert.ok(accepted.ok);
  snapshot = accepted.value;
  const inactive = await health();
  assert.deepEqual(inactive, { enabled: false, endpointId, snapshotRevision: null });
  assert.deepEqual(await catalogProvider(false), { id: "ollama", qualifier: "ollama:", ...inactive });
  assert.equal(selected.connectionCount + other.connectionCount, 0);
});

const identity = { pid: process.pid, nonce: "ab".repeat(16) };

async function healthUrl(t: TestContext, withIdentity: boolean): Promise<string> {
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({
    providers: { codex: { authFile: join(authDir, "missing.json") } },
  }) });
  assert.ok(loaded.ok);
  const built = buildTestDeps(loaded.value.config, { log: () => {} });
  assert.ok(built.ok);
  const server = createProxyServer(withIdentity ? { ...built.value, identity } : built.value);
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}/__subswitch/health`;
}

it("adds the relay pid and nonce without changing the other health bytes", async (t) => {
  const plain = await fetch(await healthUrl(t, false));
  const identified = await fetch(await healthUrl(t, true));
  assert.equal(plain.status, 200);
  assert.equal(identified.status, 200);
  const body = await plain.text();
  assert.doesNotMatch(body, /"(?:pid|nonce)":/);
  assert.equal(await identified.text(), `${body.slice(0, -1)},"pid":${identity.pid},"nonce":"${identity.nonce}"}`);
});

it("omits the old ingress field even with an enabled legacy setting", async t => {
  const relay = await startSubswitch({ codexIngress: { enabled: true }, providers: { ollama: { enabled: false } } });
  t.after(relay.close);
  const response = await fetch(`${relay.url}/__subswitch/health`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  HealthWithoutRedirectsSchema.parse(await response.json());
});

it("reports handover and inFlight without a redirect summary when no rules exist", async (t) => {
  const response = await fetch(await healthUrl(t, true));
  assert.equal(response.status, 200);
  const body: unknown = await response.json();
  const parsed = HealthWithoutRedirectsSchema.safeParse(body);
  assert.ok(parsed.success, parsed.error?.message);
  assert.ok(body && typeof body === "object");
  assert.equal(Object.hasOwn(body, "modelRedirects"), false);
});

it("does not expose the relay identity to an origin outside loopback", async (t) => {
  const response = await fetch(await healthUrl(t, true), { headers: { Origin: "http://outside.invalid" } });
  assert.equal(response.status, 403);
  assert.doesNotMatch(await response.text(), /"(?:pid|nonce)":/);
});

it("uses one snapshot for health and does not read it for a refused origin", async (t) => {
  const start = loadConfig({ configPath: "fixture", env: {}, readFile: () => "{}" });
  const changed = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({
    modelRedirects: { "claude-opus-5-5": { target: "retired:model", enabled: false } },
  }) });
  assert.equal(start.ok, true);
  assert.equal(changed.ok, true);
  const before = buildTestDeps(start.value.config, { log: () => {} });
  const after = buildTestDeps(changed.value.config, { log: () => {} });
  assert.equal(before.ok, true);
  assert.equal(after.ok, true);
  let reads = 0;
  const server = createProxyServer(before.value, () => { reads++; return after.value; });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  assert.equal((await listenServer(server, 0, "127.0.0.1")).ok, true);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}/__subswitch/health`;
  const denied = await fetch(url, { headers: { Origin: "http://outside.invalid" }, signal: t.signal });
  assert.equal(denied.status, 403);
  await denied.text();
  assert.equal(reads, 0);
  const allowed = await fetch(url, { signal: t.signal });
  assert.equal(allowed.status, 200);
  const body = await allowed.json() as { modelRedirects?: unknown };
  assert.deepEqual(body.modelRedirects, [{ kind: "off", source: "claude-opus-5-5", target: "retired:model" }]);
  assert.equal(reads, 1);
});

it("lists the resolved and disabled redirect rules without credential state", async (t) => {
  const proxy = await startSubswitch({ modelRedirects: {
    "claude-opus-5-5": { target: "codex:sol" },
    "claude-haiku-5-5": { target: "together:fixture/redirect", metered: true },
    "claude-sonnet-5-5": { target: "retired:model", enabled: false },
  } });
  t.after(proxy.close);
  const response = await fetch(`${proxy.url}/__subswitch/health`);
  assert.equal(response.status, 200);
  const body = await response.json() as { modelRedirects: unknown };
  assert.deepEqual(body.modelRedirects, [
    { kind: "on", source: "claude-opus-5-5", provider: "codex", id: "gpt-6.2-sol", metered: false },
    { kind: "on", source: "claude-haiku-5-5", provider: "together", id: "fixture/redirect", metered: true },
    { kind: "off", source: "claude-sonnet-5-5", target: "retired:model" },
  ]);
  assert.deepEqual(proxy.refusedStoreCalls, []);
});

it("reports redirect rules when all rules are off", async (t) => {
  const proxy = await startSubswitch({ modelRedirects: {
    "claude-opus-5-5": { target: "retired:model", enabled: false },
  } });
  t.after(proxy.close);
  const response = await fetch(`${proxy.url}/__subswitch/health`);
  assert.equal(response.status, 200);
  const body: unknown = await response.json();
  assert.ok(body && typeof body === "object" && "modelRedirects" in body);
  assert.deepEqual(body.modelRedirects, [
    { kind: "off", source: "claude-opus-5-5", target: "retired:model" },
  ]);
});

it("keeps the health body below 8 KiB at the redirect caps", async (t) => {
  const modelRedirects = Object.fromEntries(Array.from({ length: 16 }, (_, index) => {
    const source = `claude-${String(index).padStart(2, "0")}-${"x".repeat(118)}`;
    const target = `together:${"x".repeat(191)}`;
    return [source, { target, metered: true }];
  }));
  const proxy = await startSubswitch({ modelRedirects });
  t.after(proxy.close);
  const response = await fetch(`${proxy.url}/__subswitch/health`);
  assert.equal(response.status, 200);
  const text = await response.text();
  const body = JSON.parse(text) as { modelRedirects: unknown };
  assert.deepEqual(body.modelRedirects, Object.keys(modelRedirects).map(source => ({
    kind: "on", source, provider: "together", id: "x".repeat(191), metered: true,
  })));
  assert.ok(Buffer.byteLength(text) < 8192);
  const port = Number(new URL(proxy.url).port);
  const doctor = await probeSubswitch(port, { httpGet: makeLiveHttpGet() });
  assert.equal(doctor.kind, "running");
  assert.deepEqual(doctor.redirects, body.modelRedirects);
  assert.deepEqual(await classifyRelay(port, { home: authDir }), { kind: "legacy" });
});

it("keeps primary health with all triggers below 8 KiB and omits fallback ids at the caps", async (t) => {
  const ids = [1, 2, 3].map(index => `fixture/fallback-${index}`);
  const fallbacks = ids.map(id => ({ target: `together:${id}`, metered: true }));
  const modelRedirects = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [
    `claude-${String(index).padStart(2, "0")}-${"x".repeat(118)}`,
    { primary: "anthropic", fallbacks, triggers: ["limit", "overload", "server_error"] },
  ]));
  const proxy = await startSubswitch({ modelRedirects });
  t.after(proxy.close);
  const port = Number(new URL(proxy.url).port);
  const text = await (await fetch(`${proxy.url}/__subswitch/health`)).text();

  await t.test("bounds the health bytes", () => assert.ok(Buffer.byteLength(text) < 8192));
  await t.test("omits each fallback id", () => assert.deepEqual(ids.filter(id => text.includes(id)), []));
  await t.test("lets doctor read the primary summaries", async () => {
    const doctor = await probeSubswitch(port, { httpGet: makeLiveHttpGet() });
    assert.deepEqual(doctor.kind === "running" ? doctor.redirects : doctor.kind, Object.keys(modelRedirects).map(source => ({
      kind: "primary", source, enabled: true, fallbacks: 3, triggers: ["limit", "overload", "server_error"], state: "ready",
    })));
  });
  await t.test("lets the relay reader verify a legacy instance", async () => {
    assert.deepEqual(await classifyRelay(port, { home: authDir }), { kind: "legacy" });
  });
  assert.deepEqual(proxy.refusedStoreCalls, []);
});

it("keeps named primary health below 8 KiB at the caps", async (t) => {
  const ids = [1, 2, 3].map(index => `fixture/fallback-${index}${"x".repeat(173)}`);
  const fallbacks = ids.map(id => ({ target: `together:${id}`, metered: true }));
  const modelRedirects = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [
    `review-${String(index).padStart(2, "0")}-${"x".repeat(118)}`,
    { primary: "anthropic", claudeModel: "claude-opus-5-5", fallbacks, triggers: ["limit", "overload", "server_error"] },
  ]));
  const proxy = await startSubswitch({ modelRedirects });
  t.after(proxy.close);
  const port = Number(new URL(proxy.url).port);
  const text = await (await fetch(`${proxy.url}/__subswitch/health`, { signal: t.signal })).text();

  await t.test("bounds the health bytes", () => assert.ok(Buffer.byteLength(text) < 8192));
  await t.test("omits each fallback id", () => assert.deepEqual(ids.filter(id => text.includes(id)), []));
  await t.test("lets doctor read the named summaries", async () => {
    const doctor = await probeSubswitch(port, { httpGet: makeLiveHttpGet() });
    assert.deepEqual(doctor.kind === "running" ? doctor.redirects : doctor.kind, Object.keys(modelRedirects).map(source => ({
      kind: "primary", source, claudeModel: "claude-opus-5-5", enabled: true, fallbacks: 3,
      triggers: ["limit", "overload", "server_error"], state: "ready",
    })));
  });
  await t.test("lets the relay reader verify a legacy instance with named summaries", async () => {
    assert.deepEqual(await classifyRelay(port, { home: authDir }), { kind: "legacy" });
  });
});

for (const enabled of [true, false]) {
  it(`forwards a named rule with its configured Claude model, with enabled=${enabled}`, async (t) => {
    const upstream = await startFakeUpstream((_req, res) => res.writeHead(200).end("origin"));
    t.after(upstream.close);
    const proxy = await startSubswitch({ anthropic: { baseUrl: upstream.url }, modelRedirects: {
      review: { primary: "anthropic", claudeModel: "claude-opus-5-5", enabled, fallbacks: [{ target: "codex:sol" }] },
    } });
    t.after(proxy.close);
    const response = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST", body: JSON.stringify({ model: "review" }), signal: t.signal,
    });
    await response.text();
    assert.deepEqual([response.status, upstream.requests.map(req => req.body)], [200, [Buffer.from('{"model":"claude-opus-5-5"}')]]);
  });
}

it("keeps the same health bytes for implicit and explicit limit-only triggers", async (t) => {
  const source = "claude-opus-5-5";
  const primary = { primary: "anthropic", fallbacks: [{ target: "codex:sol" }] };
  const implicit = await startSubswitch({ modelRedirects: { [source]: primary } });
  t.after(implicit.close);
  const explicit = await startSubswitch({ modelRedirects: { [source]: { ...primary, triggers: ["limit"] } } });
  t.after(explicit.close);
  const read = async (url: string) => (await fetch(`${url}/__subswitch/health`)).text();
  const baseline = await read(implicit.url);
  assert.match(baseline, /"modelRedirects":\[\{"kind":"primary","source":"claude-opus-5-5","enabled":true,"fallbacks":1,"state":"ready"\}\]/);
  assert.equal(await read(explicit.url), baseline);
});

it("reports the primary scope as ready, in cooldown, ready to retry, and under probe", async (t) => {
  const source = "claude-opus-5-5";
  let now = Date.now();
  t.mock.method(systemClock, "now", () => now);
  let startProbe = (): void => {};
  let finishProbe = (): void => {};
  const probeStarted = new Promise<void>(resolve => { startProbe = resolve; });
  const completeProbe = new Promise<void>(resolve => { finishProbe = resolve; });
  const upstream = await startFakeUpstream((_req, res, _body, index) => {
    if (index === 0) {
      res.writeHead(429, { "anthropic-ratelimit-unified-status": "rejected", "retry-after": "10" }).end("origin limit");
      return;
    }
    startProbe();
    void completeProbe.then(() => res.writeHead(529).end("origin overload"));
  });
  t.after(upstream.close);
  const proxy = await startSubswitch({ anthropic: { baseUrl: upstream.url }, modelRedirects: {
    [source]: { primary: "anthropic", fallbacks: [{ target: "codex:sol" }] },
  } });
  t.after(proxy.close);
  t.after(() => finishProbe());
  const post = () => fetch(`${proxy.url}/v1/messages`, {
    method: "POST", body: JSON.stringify({ model: source, messages: [{ role: "user", content: "fixture" }] }), signal: t.signal,
  });
  const readState = async (state: string) => {
    const status = await probeSubswitch(Number(new URL(proxy.url).port), { httpGet: makeLiveHttpGet() });
    assert.equal(status.kind, "running");
    assert.deepEqual(status.redirects, [{ kind: "primary", source, enabled: true, fallbacks: 1, state }]);
  };
  await readState("ready");
  assert.equal(await (await post()).text(), "origin limit");
  await readState("cooldown");
  now += 10_001;
  await readState("retry");
  const response = post();
  await probeStarted;
  try {
    await readState("probing");
  } finally {
    finishProbe();
  }
  assert.equal(await (await response).text(), "origin overload");
  await readState("cooldown");
});

describe("__subswitch health namespace", () => {
  it("GET /__subswitch/health returns 200 with name+version and does NOT forward to Anthropic", async () => {
    const anthropic = await startFakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const subswitch = await startHealthProxy(anthropic.url);
    cleanups.push(subswitch.close, anthropic.close);

    const response = await fetch(`${subswitch.url}/__subswitch/health`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    // C6: health 200 is relay-synthesized — must carry x-subswitch-synthesized: 1.
    // Non-vacuity: the marker is set via synthesizedHeaders() in server.ts line ~456;
    // removing it from synthesizedHeaders() would cause this assertion to fail.
    assert.equal(
      response.headers.get("x-subswitch-synthesized"),
      "1",
      "health 200 is relay-synthesized and must carry x-subswitch-synthesized: 1",
    );
    const body: unknown = await response.json();
    assert.ok(body && typeof body === "object" && "name" in body && "version" in body);
    assert.equal(Object.hasOwn(body, "modelRedirects"), false);
    assert.equal(body.name, "subswitch");
    assert.ok(typeof body.version === "string" && body.version.length > 0);
    // Critical: the health endpoint must never be forwarded to Anthropic.
    assert.equal(anthropic.requests.length, 0, "health check must not forward to Anthropic upstream");
  });

  it("GET /__subswitch/unknown returns 404 and does NOT forward to Anthropic", async () => {
    const anthropic = await startFakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const subswitch = await startHealthProxy(anthropic.url);
    cleanups.push(subswitch.close, anthropic.close);

    const response = await fetch(`${subswitch.url}/__subswitch/unknown-path`);
    assert.equal(response.status, 404);
    assert.equal(anthropic.requests.length, 0, "unknown /__subswitch/* path must not forward to Anthropic upstream");
  });

  it("POST /__subswitch/anything returns 404 and does NOT forward to Anthropic", async () => {
    const anthropic = await startFakeUpstream((_req, res) => {
      res.writeHead(200);
      res.end("{}");
    });
    const subswitch = await startHealthProxy(anthropic.url);
    cleanups.push(subswitch.close, anthropic.close);

    const response = await fetch(`${subswitch.url}/__subswitch/health`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    // POST to /__subswitch/health is not the reserved GET method → 404, not forwarded
    assert.equal(response.status, 404);
    assert.equal(anthropic.requests.length, 0);
  });

  // P1-8: Health providers[] shape and Codex status tests.
  for (const { authFileName, configured } of [
    { authFileName: "missing.json", configured: false },
    { authFileName: "auth.json", configured: true },
  ]) {
    it(`GET /__subswitch/health has the provider fields and reports Codex configured=${configured}`, async () => {
      const anthropic = await startFakeUpstream((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
      cleanups.push(anthropic.close);
      const subswitch = await startHealthProxy(anthropic.url, authFileName);
      cleanups.push(subswitch.close);

      const response = await fetch(`${subswitch.url}/__subswitch/health`);
      assert.equal(response.status, 200);

      const body = (await response.json()) as {
        providers: Array<{ id: string; configured: boolean; modelCount: number }>;
      };

      // providers must be an array
      assert.ok(Array.isArray(body.providers), "providers must be an array");
      assert.ok(body.providers.length > 0, "providers must be non-empty");

      // Each entry must have the documented shape
      for (const provider of body.providers) {
        assert.ok(typeof provider.id === "string" && provider.id.length > 0, "provider.id must be a non-empty string");
        assert.ok(typeof provider.configured === "boolean", "provider.configured must be a boolean");
        assert.ok(typeof provider.modelCount === "number" && provider.modelCount >= 0, "provider.modelCount must be a non-negative number");
      }

      const codexEntry = body.providers.find((p) => p.id === "codex");
      assert.ok(codexEntry !== undefined, "providers must include 'codex'");
      assert.equal(codexEntry.configured, configured);

      // modelCount for codex must reflect the real registry (non-zero, non-retired models)
      assert.ok(codexEntry.modelCount > 0, "codex must have at least one non-retired model in registry");
    });
  }

  // ARCH-04: Anthropic passthrough must appear in health providers[]
  it("GET /__subswitch/health providers[] includes Anthropic with configured=true and modelCount=0", async () => {
    const anthropic = await startFakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const subswitch = await startHealthProxy(anthropic.url);
    cleanups.push(subswitch.close, anthropic.close);

    const response = await fetch(`${subswitch.url}/__subswitch/health`);
    assert.equal(response.status, 200);

    const body = (await response.json()) as {
      providers: Array<{ id: string; configured: boolean; modelCount: number }>;
    };

    const anthropicEntry = body.providers.find((p) => p.id === "anthropic");
    assert.ok(
      anthropicEntry !== undefined,
      "providers[] must include 'anthropic' — health endpoint must match models --json topology (ARCH-04)",
    );
    assert.equal(
      anthropicEntry.configured,
      true,
      "Anthropic passthrough is always configured (no auth file required)",
    );
    assert.equal(
      anthropicEntry.modelCount,
      0,
      "Anthropic passthrough carries modelCount=0 (routing is passthrough, not registry-governed)",
    );
  });

  // MUTATION CHECK: if Anthropic were omitted from enumerateDestinations, the test above would fail
  it("MUTATION CHECK: providers[] must not be empty and must contain more than just codex", async () => {
    const anthropic = await startFakeUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    const subswitch = await startHealthProxy(anthropic.url);
    cleanups.push(subswitch.close, anthropic.close);

    const response = await fetch(`${subswitch.url}/__subswitch/health`);
    const body = (await response.json()) as {
      providers: Array<{ id: string }>;
    };

    assert.ok(
      body.providers.length > 1,
      "providers[] must have more than one entry — Anthropic + at least one registry provider",
    );
  });
});

it("reports each key only from its own provider environment", async t => {
  for (const [active, key] of [[false, "zai"], [true, "together"], [true, "zai"]] as const) {
    const calls: string[] = [];
    const deps = refusingProviderDeps(calls);
    const env = (id: typeof key) => Object.defineProperty({}, PROVIDER_KEY_SPECS[id].envName, { get: () => {
      calls.push(`${id}.env`);
      return key === id ? "X".repeat(16) : undefined;
    } });
    const built = buildTestDeps(keyHealthConfig(active), { log() {} }, { providerDeps: {
      together: { ...deps.together, env: env("together") },
      zai: { ...deps.zai, reader: { ...deps.zai.reader, env: env("zai") } },
    } });
    assert.ok(built.ok);
    const server = createProxyServer(built.value);
    const listened = await listenServer(server, 0, "127.0.0.1");
    assert.ok(listened.ok);
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const response = await fetch(`http://127.0.0.1:${address.port}/__subswitch/health`, { signal: t.signal });
    const body = HealthWithoutRedirectsSchema.parse(await response.json());
    const rows = body.providers?.filter(({ id }) => id === "zai" || id === "together");
    assert.deepEqual(rows?.map(({ id, configured, keySource }) => [id, configured, keySource]), [
      ["together", key === "together", key === "together" ? "env" : null],
      ["zai", active && key === "zai", active ? key === "zai" ? "env" : null : undefined],
    ]);
    assert.deepEqual(calls, active ? ["together.env", "zai.env"] : ["together.env"]);
  }
});
