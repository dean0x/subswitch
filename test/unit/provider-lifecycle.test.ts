import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { loadConfig, type LoadConfigResult } from "../../src/config.js";
import { prepareConfigReload } from "../../src/config-reload.js";
import { prepareCursorWorkspaces } from "../../src/cursor-workspace.js";
import { noopLogger } from "../../src/logger.js";
import type { OllamaRuntime } from "../../src/ollama-runtime.js";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { createProviderLifecycle } from "../../src/provider-lifecycle.js";
import { err, ok, type Result } from "../../src/result.js";
import { createProxyServer, listenServer, liveAgyDoctorDeps } from "../../src/server.js";
import { hookFileFs } from "../helpers/agy-hook-files.js";
import { buildTestDeps, refusingProviderDeps } from "../helpers/server-deps.js";

function value<T, E>(result: Result<T, E>): T {
  assert.ok(result.ok);
  return result.value;
}

function fixture(ollama?: Pick<OllamaRuntime, "apply" | "activate" | "close">) {
  const events: string[] = [];
  const upstream = {};
  const spec = (revision: number, deps = upstream) => ({
    config: { revision }, deps,
    create: (): ProviderHandler => ({
      handleMessages: async () => undefined, handleCountTokens: () => {},
      close: async () => { events.push(`close ${revision}`); },
    }),
  });
  const lifecycle = createProviderLifecycle(ownedPort => ({
    ownedPort,
    close: async () => { events.push("close Cursor"); },
  }), undefined, ollama);
  const together = { config: {}, deps: upstream, create: (): ProviderHandler => ({
    handleMessages: async () => undefined, handleCountTokens: () => {},
  }) };
  return { events, lifecycle, spec, together };
}

it("keeps each shared instance open until the last generation releases it", async () => {
  const { events, lifecycle, spec, together } = fixture();
  const a = value(lifecycle.replace({ kimi: spec(1), together: spec(2) }));
  const releaseA = a.acquire();
  const b = value(lifecycle.replace({ kimi: spec(1), together: spec(2, {}) }));
  const releaseB = b.acquire();
  assert.equal(b.providers.kimi, a.providers.kimi);
  assert.notEqual(b.providers.together, a.providers.together);
  const c = value(lifecycle.replace({ kimi: spec(3), together }));
  assert.notEqual(c.providers.kimi, b.providers.kimi);

  await setImmediate();
  assert.deepEqual(events, []);
  releaseA();
  releaseA();
  await setImmediate();
  assert.deepEqual(events, ["close 2"]);
  releaseB();
  await setImmediate();
  assert.deepEqual(events, ["close 2", "close 1", "close 2"]);
  await lifecycle.shutdown();
  assert.deepEqual(events, ["close 2", "close 1", "close 2", "close 3"]);
});

it("keeps a Z.ai instance until the last holder releases it after the route turns off", async () => {
  const { events, lifecycle, spec, together } = fixture();
  const before = value(lifecycle.replace({ together }));
  assert.equal(before.providers.zai, undefined);
  const first = value(lifecycle.replace({ together, zai: spec(1) }));
  assert.ok(first.providers.zai);
  assert.equal(first.providers.together, before.providers.together);
  const release = first.acquire();
  const unchanged = value(lifecycle.replace({ together, zai: spec(1) }));
  assert.equal(unchanged.providers.zai, first.providers.zai);
  const off = value(lifecycle.replace({ together }));
  assert.equal(off.providers.zai, undefined);
  await setImmediate();
  assert.deepEqual(events, []);
  release();
  await setImmediate();
  assert.deepEqual(events, ["close 1"]);
  await lifecycle.shutdown();
});

it("keeps Cursor outside the cap and defers a replacement until a retired instance closes", async () => {
  const { events, lifecycle, spec, together } = fixture();
  const replace = (revision: number, cursor = false) => lifecycle.replace({ kimi: spec(revision), together }, cursor);
  const releases = Array.from({ length: 33 }, (_, i) => value(replace(i)).acquire());
  assert.deepEqual(replace(33, true), err("deferred"));
  assert.deepEqual({ cursor: lifecycle.cursor }, { cursor: undefined });
  lifecycle.recordBoundPort(3159);
  value(replace(32, true));
  const cursor = lifecycle.cursor;
  assert.ok(cursor);
  assert.equal(cursor.ownedPort(), 3159);
  value(replace(32));
  assert.equal(lifecycle.cursor, cursor);
  value(replace(32, true));
  assert.equal(lifecycle.cursor, cursor);
  assert.deepEqual(events, []);

  const release = releases[0];
  assert.ok(release);
  release();
  assert.deepEqual(replace(33), err("deferred"), "a close in progress still counts");
  await setImmediate();
  assert.deepEqual(events, ["close 0"]);
  value(replace(33));
  const close = lifecycle.shutdown();
  assert.equal(lifecycle.shutdown(), close);
  await close;
  for (const release of releases) release();
  assert.deepEqual(events.sort(), ["close Cursor", ...Array.from({ length: 34 }, (_, i) => `close ${i}`)].sort());
  assert.deepEqual(replace(33, true), err("deferred"));
});

it("does not apply Ollama off on a deferred replacement", async () => {
  const runtime = value(refusingProviderDeps([]).ollama("127.0.0.1:20449"));
  const { lifecycle, spec, together } = fixture(runtime);
  const replace = (revision: number, enabled: boolean) => lifecycle.replace({ kimi: spec(revision), together }, false, false,
    { enabled, startTimeoutMs: 30_000 });
  const releases = Array.from({ length: 33 }, (_, revision) => value(replace(revision, true)).acquire());
  assert.equal(runtime.enabled, true);
  assert.deepEqual(replace(33, false), err("deferred"));
  assert.equal(runtime.enabled, true);
  releases[0]?.();
  await setImmediate();
  value(replace(33, false));
  assert.equal(runtime.enabled, false);
  await lifecycle.shutdown();
  assert.deepEqual(runtime.activate(), err("closed"));
  for (const release of releases) release();
});

function parsed(input: object): LoadConfigResult {
  const result = loadConfig({ configPath: "fixture.json", globalConfigPath: false, env: {}, readFile: () => JSON.stringify(input) });
  assert.ok(result.ok);
  return result.value;
}

it("keeps an active agy relay workspace when doctor prepares its own", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "agy-doctor-sweep-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const port = 43216;
  const entryPath = join(home, "hook.mjs");
  await writeFile(entryPath, "", { mode: 0o600 });
  const live = join(home, "subswitch", "agy", String(port), "11111111-1111-4111-8111-111111111111");
  await mkdir(live, { recursive: true, mode: 0o700 });
  await writeFile(join(live, "fixture"), "active");
  const doctor = liveAgyDoctorDeps(parsed({ port, providers: { agy: {} } }).config,
    { home, entryPath, fileFs: hookFileFs, env: { XDG_CACHE_HOME: home } });
  const workspaces = value(await doctor.prepareWorkspaces());
  const check = value(await workspaces.create());
  try {
    assert.ok((await lstat(join(live, "fixture"))).isFile());
    assert.notEqual(check.cwd, join(live, "cwd"));
  } finally { await workspaces.remove(check); }
});

for (const pending of [false, true]) {
  it(`preserves Cursor workspaces when the sweep stops before a ${pending ? "pending" : "late"} start`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), "provider-sweep-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));
    const input = new EventEmitter();
    const config = parsed({ providers: { cursor: pending ? {} : { enabled: false } } });
    const deps = value(buildTestDeps(config.config, noopLogger, { providerDeps: { cursor: {
      async prepare() {
        const resume = pending ? once(input, "resume", { signal: AbortSignal.timeout(3000) }) : undefined;
        input.emit("prepare");
        await resume;
        return ok({ stateDir, runnerFor: () => ({ start: () => err("binary_missing") }) });
      },
    } } }));
    let snapshot = deps.initialSnapshot;
    const server = createProxyServer(deps, () => snapshot);
    t.after(async () => {
      await deps.shutdownProviders();
      server.close();
      server.closeAllConnections();
    });
    assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
    const address = server.address();
    assert.ok(address && typeof address === "object");
    assert.notEqual(address.port, 4141);
    const pair = [join(stateDir, "cursor", String(address.port), "11111111-1111-4111-8111-111111111111"),
      join(stateDir, "cursor-config", String(address.port), "11111111-1111-4111-8111-111111111111")];
    for (const path of pair) await mkdir(path, { mode: 0o700, recursive: true });
    const send = () => fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
      method: "POST", signal: AbortSignal.timeout(4000), headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "cursor:composer-2.5", max_tokens: 16, messages: [{ role: "user", content: "Fixture." }] }),
    });
    const prepared = pending ? once(input, "prepare", { signal: AbortSignal.timeout(3000) }) : undefined;
    const reply = pending ? send() : undefined;
    await prepared;
    deps.disableCursorSweep();
    if (pending) input.emit("resume");
    else snapshot = value(deps.buildReloadSnapshot(parsed({ providers: { cursor: {} } }), config, snapshot));
    const response = await (reply ?? send());
    assert.equal(response.status, 503);
    await response.text();
    for (const path of pair) assert.equal((await lstat(path)).isDirectory(), true);
  });
}

it("starts Cursor on the owned port at the first valid request and keeps its record when off", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "provider-lifecycle-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const entryPath = join(stateDir, "cursor-mcp.js");
  await writeFile(entryPath, "// Fake Cursor MCP entry.");
  const first = parsed({ providers: { cursor: { enabled: false } } });
  const events: string[] = [];
  const preparedPorts: number[] = [];
  let workspacePreparations = 0;
  const built = buildTestDeps(first.config, { log: (_level, event) => events.push(event) }, {
    providerDeps: { cursor: {
      prepare: async (port) => {
        preparedPorts.push(port);
        return ok({ stateDir, entryPath, runnerFor: () => ({ start: () => err("binary_missing") }) });
      },
      prepareWorkspaces: (...args: Parameters<typeof prepareCursorWorkspaces>) => {
        workspacePreparations++;
        return prepareCursorWorkspaces(...args);
      },
    } },
  });
  assert.ok(built.ok);
  const deps = built.value;
  let snapshot = deps.initialSnapshot;
  let previousFile = first;
  const reload = (cursor: object | undefined) => {
    const candidate = parsed({ providers: { cursor } });
    const result = deps.buildReloadSnapshot(candidate, previousFile, snapshot);
    assert.ok(result.ok);
    previousFile = candidate;
    return snapshot = result.value;
  };
  const identity = { pid: 7234, nonce: "synthetic-nonce" };
  const server = createProxyServer({ ...deps, identity }, () => snapshot);
  server.setTimeout(3000);
  t.after(async () => {
    await deps.shutdownProviders();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const send = async (path = "/v1/messages/count_tokens") => {
    const reply = await fetch(`${url}${path}`, {
      method: "POST", signal: AbortSignal.timeout(3000), headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "cursor:composer-2.5", max_tokens: 16, messages: [{ role: "user", content: "Fixture." }] }),
    });
    await reply.text();
    return reply.status;
  };

  const invalid = parsed({ anthropic: { baseUrl: "https://different.invalid" }, providers: { cursor: {} } });
  assert.deepEqual(deps.buildReloadSnapshot(invalid, first, snapshot), err("host"));
  assert.deepEqual(preparedPorts, []);
  const on = reload({ maxConcurrentRuns: 1, allowPaidModels: false });
  assert.equal(await send(), 200);
  assert.deepEqual(preparedPorts, []);
  assert.equal(await send("/v1/messages"), 503);
  assert.deepEqual(preparedPorts, [address.port]);
  assert.equal(workspacePreparations, 1);
  reload({ enabled: false });
  assert.equal(await send(), 400);
  assert.deepEqual(events.filter(event => event === "config_restart_required"), []);

  const again = reload({ maxConcurrentRuns: 2, binaryPath: "/unused/fixture", allowPaidModels: true });
  assert.equal(await send(), 200);
  assert.equal(again.providers.cursor.close, on.providers.cursor.close);
  assert.equal(again.config.providers.cursor.maxConcurrentRuns, 1);
  assert.equal(again.config.providers.cursor.binaryPath, undefined);
  assert.equal(again.config.providers.cursor.allowPaidModels, true);
  assert.deepEqual(preparedPorts, [address.port]);
  assert.equal(workspacePreparations, 1);
  assert.deepEqual(events.filter(event => event === "config_restart_required"), ["config_restart_required"]);
  const health = await fetch(`${url}/__subswitch/health`, { signal: AbortSignal.timeout(3000) });
  const body: unknown = await health.json();
  assert.ok(typeof body === "object" && body !== null);
  assert.ok("pid" in body && "nonce" in body);
  assert.equal(body.pid, 7234);
  assert.equal(body.nonce, "synthetic-nonce");

  reload({ enabled: false });
  const closed = deps.shutdownProviders();
  assert.equal(deps.shutdownProviders(), closed);
  await closed;
  snapshot = again; // Use the view of the record that was not in the last published snapshot.
  assert.equal(await send(), 503);
});

it("pins the snapshot after the Host gate and releases it once when an upload disconnects", { timeout: 5000 }, async (t) => {
  const deps = value(buildTestDeps(parsed({}).config, noopLogger));
  const trace = new EventEmitter();
  const events: string[] = [];
  const server = createProxyServer(deps, () => ({
    ...deps.initialSnapshot,
    acquireProviders: () => {
      const release = deps.initialSnapshot.acquireProviders();
      events.push("acquire");
      trace.emit("acquire");
      return () => { release(); events.push("release"); };
    },
  }));
  t.after(async () => {
    await deps.shutdownProviders();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  });
  server.setTimeout(3000);
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;
  const signal = AbortSignal.timeout(3000);
  // Node's HTTP client sends only synthetic input to the local test server.
  const rejected = await fetch(`${url}/__subswitch/health`, { headers: { Origin: "https://different.invalid" }, signal });
  assert.equal(rejected.status, 403);
  await rejected.text();
  assert.deepEqual(events, []);

  const acquired = once(trace, "acquire", { signal });
  const closed = new Promise<void>((resolve) => server.once("request", (_req, res) => res.once("close", resolve)));
  const abort = new AbortController();
  const upload = new ReadableStream<Uint8Array>({ start: (controller) => controller.enqueue(Buffer.from("{")) });
  const options: RequestInit = { method: "POST", duplex: "half", body: upload, signal: AbortSignal.any([signal, abort.signal]) };
  const reply = fetch(`${url}/v1/messages`, options);
  const rejectedUpload = assert.rejects(reply, { name: "AbortError" });
  await acquired;
  abort.abort();
  await rejectedUpload;
  await closed;
  assert.deepEqual(events, ["acquire", "release"]);
});

it("tries each deferred file again but logs its deferral only once", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "provider-lifecycle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, "config.json");
  await writeFile(configPath, "{}");
  const prepared = prepareConfigReload({ paths: [configPath], load: parse => parse({ configPath, env: {} }) });
  assert.ok(prepared.ok);
  const events: string[] = [];
  const attempts: number[] = [];
  let now = 0;
  let saturated = true;
  const get = prepared.value.watch({
    initialSnapshot: 1, clock: { monotonic: () => now }, logger: { log: (_level, event) => events.push(event) },
    build: ({ config }) => {
      attempts.push(config.port);
      return saturated ? err("deferred" as const) : ok(config.port);
    },
  });
  const check = () => { now += 1000; return get(); };

  await writeFile(configPath, JSON.stringify({ port: 12345 }));
  assert.equal(check(), 1);
  assert.equal(check(), 1);
  await writeFile(configPath, JSON.stringify({ port: 12346 }));
  assert.equal(check(), 1);
  assert.deepEqual(attempts, [12345, 12345, 12346]);
  assert.deepEqual(events, ["config_reload_deferred", "config_reload_deferred"]);
  saturated = false;
  assert.equal(check(), 12346);
  assert.equal(check(), 12346);
  assert.deepEqual(events, ["config_reload_deferred", "config_reload_deferred", "config_reloaded"]);
});
