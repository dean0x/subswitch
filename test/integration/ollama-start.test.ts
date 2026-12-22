import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Socket, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { z } from "zod";
import { loadConfig } from "../../src/config.js";
import { createConsoleLogger, noopLogger, type Logger } from "../../src/logger.js";
import { RedirectSummarySchema } from "../../src/model-redirect.js";
import { parseOllamaAddress } from "../../src/ollama-address.js";
import { renderOllamaError, type OllamaErrorCode } from "../../src/ollama-errors.js";
import { probeOllama, withOllamaConnection } from "../../src/ollama-http.js";
import { createOllamaStart } from "../../src/ollama-install.js";
import { createOllamaRuntime, detectOllamaInstall, type OllamaRuntime, type OllamaRuntimeDeps } from "../../src/ollama-runtime.js";
import { readRelayRecordForOwner } from "../../src/relay-record.js";
import { err, ok, type Result } from "../../src/result.js";
import { createProxyServer, listenServer, liveOllamaDeps } from "../../src/server.js";
import { startRelayChild } from "../helpers/relay-child.js";
import { bounded, deferred, handoverFixture, scratchHome, until } from "../helpers/relay-handover-process.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { reserveTestPort } from "../helpers/test-port.js";
import { OLLAMA_DISCOVERY_VERSION, ollamaChatChunk, ollamaShowReply, ollamaTagsRow } from "../fixtures/ollama-replies.js";

const HOST = "127.0.0.1";
const DEFAULT_ADDRESS = `${HOST}:11434`;
const VERSION = { version: OLLAMA_DISCOVERY_VERSION };
const tags = { models: [ollamaTagsRow] };
const request = { model: "ollama:llama3", messages: [{ role: "user", content: "fixture" }], max_tokens: 8, stream: false };

function value<T, E>(result: Result<T, E>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

const opts = () => ({ deadline: Date.now() + 10_000, signal: new AbortController().signal });
const owner = async () => ok({ pid: process.pid });

function clockFixture() {
  const epoch = Date.now();
  let at = 0;
  const timers = new Map<() => void, number>();
  return {
    now: () => epoch + at,
    after(ms: number, run: () => void) { timers.set(run, at + ms); return () => { timers.delete(run); }; },
    advance(ms: number) {
      at += ms;
      for (const [run, due] of [...timers]) if (due <= at && timers.delete(run)) run();
    },
    has: (ms: number) => [...timers.values()].includes(at + ms),
    count: () => timers.size,
  };
}

class FakeChild extends EventEmitter {
  readonly signals: string[] = [];
  unrefs = 0;
  kill(signal: string) { this.signals.push(signal); return true; }
  unref() { this.unrefs++; }
}

type ChildSpawn = NonNullable<NonNullable<Parameters<typeof liveOllamaDeps>[0]>["childSpawn"]>;
const app = "/Applications/Ollama.app";
const binary = "/usr/local/bin/ollama";
const binaryFs: OllamaRuntimeDeps["binaryFs"] = {
  uid: 501, platform: "darwin", realpath: path => path, readlink: path => assert.fail(`Unexpected symlink: ${path}`),
  checkExecutable: () => {}, readBundleExecutable: () => "Ollama",
  lstat(path) {
    const file = path === binary || path === `${app}/Contents/Info.plist` || path.startsWith(`${app}/Contents/MacOS/`) && path !== `${app}/Contents/MacOS` ||
      path === `${app}/Contents/Resources/ollama`;
    return { uid: 501, mode: file ? 0o755 : 0o700, isFile: () => file, isDirectory: () => !file, isSymbolicLink: () => false };
  },
};

async function expectError(reply: Response, code: OllamaErrorCode) {
  const expected = renderOllamaError(code, "before_headers");
  assert.equal(expected.form, "http");
  const json: unknown = await reply.json();
  assert.equal(reply.status, expected.status, JSON.stringify(json));
  assert.deepEqual(json, { type: "error", error: { type: expected.type, message: expected.message } });
  assert.equal(reply.headers.get("retry-after"), expected.headers["retry-after"] ?? null);
}

for (const mode of ["app", "server"] as const) {
  test(`uses only approved arguments, env and timers for the ${mode}`, async t => {
    const home = await scratchHome(t);
    const address = mode === "app" ? DEFAULT_ADDRESS : "[::1]:20675";
    const clock = clockFixture();
    const child = new FakeChild();
    const started = deferred<Parameters<ChildSpawn>>();
    const allow = { HOME: home, USER: "fixture", LOGNAME: "fixture", TMPDIR: home, LANG: "C", LC_ALL: "C", OLLAMA_MODELS: home };
    const deps = liveOllamaDeps({ home, clock, env: { ...allow, OLLAMA_HOST: "0.0.0.0", OLLAMA_ORIGINS: "*",
      HTTPS_PROXY: "fixture", DYLD_INSERT_LIBRARIES: "fixture", NODE_OPTIONS: "fixture", PATH: "fixture" },
      childSpawn: (...args) => { started.resolve(args); return child; },
    });
    const plan = value(detectOllamaInstall(address, binaryFs));
    const context = { ...opts(), epoch: 1, allowed: () => true, address: value(parseOllamaAddress(address)) };
    const result = deps.spawn(plan, context);
    const [file, args, options] = await bounded(started.promise, "the fake child did not start");
    assert.deepEqual([file, args], mode === "app" ? ["/usr/bin/open", ["-j", "-a", app]] : [`${app}/Contents/Resources/ollama`, ["serve"]]);
    assert.deepEqual(options, { shell: false, stdio: "ignore", detached: mode === "server",
      cwd: join(home, ".cache", "subswitch", "ollama"), env: { ...allow, OLLAMA_HOST: address } });
    assert.equal((await stat(String(options.cwd))).mode & 0o777, 0o700);
    if (mode === "app") {
      clock.advance(4_999);
      assert.deepEqual(child.signals, []);
      clock.advance(1);
      assert.deepEqual(await result, err("start_failed"));
      assert.deepEqual(child.signals, ["SIGKILL"]);
    } else {
      // A server process can remain alive without any launch completion timer.
      assert.equal(clock.count(), 0);
      clock.advance(5_000);
      child.emit("spawn");
      const server = value(await result);
      assert.equal(server?.exited(), false);
      child.emit("exit", 0);
      assert.equal(server?.exited(), true);
      assert.equal(child.unrefs, 1);
      assert.deepEqual(child.signals, []);
    }
    assert.equal(clock.count(), 0);
  });

  for (const failure of ["throw", "error"] as const) {
    test(`returns a fixed failure after a ${mode} spawn ${failure}`, async t => {
      const home = await scratchHome(t);
      const address = mode === "app" ? DEFAULT_ADDRESS : `${HOST}:20675`;
      const child = new FakeChild();
      const clock = clockFixture();
      const deps = liveOllamaDeps({ home, env: { HOME: home }, clock, childSpawn() {
        const error = new Error("fixture process error");
        if (failure === "throw") throw error;
        queueMicrotask(() => child.emit("error", error));
        return child;
      } });
      const context = { ...opts(), epoch: 1, allowed: () => true, address: value(parseOllamaAddress(address)) };
      assert.deepEqual(await deps.spawn(value(detectOllamaInstall(address, binaryFs)), context), err("start_failed"));
      clock.advance(5_000);
      assert.equal(clock.count(), 0);
      assert.deepEqual(child.signals, []);
    });
  }
}

for (const [exit, checked, expected, probes] of [
  [0, ok(OLLAMA_DISCOVERY_VERSION), ok(undefined), 2],
  [0, err({ code: "owner_refused" as const }), err("owner_refused"), 2],
  [1, ok(OLLAMA_DISCOVERY_VERSION), err("start_failed"), 1],
  [null, ok(OLLAMA_DISCOVERY_VERSION), err("start_failed"), 1],
] as const) {
  test(`TP-69 app launcher exit ${exit} gives ${expected.ok ? "ready" : expected.error} after ${probes} server checks`, async t => {
    const home = await scratchHome(t);
    const clock = clockFixture();
    const child = new FakeChild();
    const started = deferred<void>();
    const deps = liveOllamaDeps({ home, env: { HOME: home }, clock, childSpawn: () => { started.resolve(); return child; } });
    let calls = 0;
    const start = createOllamaStart(clock, () => detectOllamaInstall(DEFAULT_ADDRESS, binaryFs), deps.spawn,
      async () => ++calls === 1 ? err({ code: "unreachable", connectCause: "refused" }) : checked);
    const result = start({ ...opts(), epoch: 1, allowed: () => true, address: value(parseOllamaAddress(DEFAULT_ADDRESS)) });
    await bounded(started.promise, "the launcher did not start");
    assert.equal(calls, 1);
    child.emit("exit", exit);
    if (exit === 0) {
      await until(() => clock.has(250), "the start did not schedule a server check");
      assert.equal(calls, 1);
      clock.advance(250);
    }
    assert.deepEqual(await result, expected);
    assert.equal(calls, probes);
    assert.equal(clock.count(), 0);
    assert.deepEqual(child.signals, []);
  });
}

for (const mode of ["refused after exit", "ready after exit", "exit during probe"] as const) {
  test(`checks the port after a server process exits: ${mode}`, async t => {
    const home = await scratchHome(t);
    const clock = clockFixture();
    const child = new FakeChild();
    const launched = deferred<void>();
    const deps = liveOllamaDeps({ home, env: { HOME: home }, clock, childSpawn: () => { launched.resolve(); return child; } });
    const address = `${HOST}:20675`;
    const refused = err({ code: "unreachable", connectCause: "refused" } as const);
    const inFlight = deferred<typeof refused>();
    let calls = 0;
    const start = createOllamaStart(clock, () => detectOllamaInstall(address, binaryFs), deps.spawn, async () => {
      if (++calls === 1 || mode === "refused after exit") return refused;
      if (calls === 2 && mode === "exit during probe") return inFlight.promise;
      return ok(OLLAMA_DISCOVERY_VERSION);
    });
    const deadline = clock.now() + 1_000;
    const result = start({ ...opts(), deadline, epoch: 1, allowed: () => true, address: value(parseOllamaAddress(address)) });
    await bounded(launched.promise, "the server process did not start");
    child.emit("spawn");
    if (mode !== "exit during probe") child.emit("exit", 1);
    await until(() => clock.has(250), "the start did not schedule a server check");
    clock.advance(250);
    await until(() => calls === 2, "the first check after launch did not run");
    if (mode === "exit during probe") {
      child.emit("exit", 1);
      inFlight.resolve(refused);
      await until(() => clock.has(250), "the start did not schedule a check after exit");
      clock.advance(250);
    }
    const beforeDeadline = await Promise.race([result, new Promise<"pending">(resolve => setImmediate(resolve, "pending"))]);
    clock.advance(750);
    assert.deepEqual(beforeDeadline, mode === "refused after exit" ? err("start_failed") : ok(undefined));
    assert.equal(calls, mode === "exit during probe" ? 3 : 2);
    assert.equal(child.unrefs, 1);
  });
}

test("waits for a real listener that opens late and answers later, with one spawn", async t => {
  const home = await scratchHome(t);
  const { port, release } = await reserveTestPort();
  t.after(release);
  const steps: string[] = [];
  let fake: Awaited<ReturnType<typeof listenFake>>;
  const clock = { now: Date.now, after: (ms: number, run: () => void) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); } };
  const live = liveOllamaDeps({ home, env: { HOME: home }, clock, childSpawn: () => {
    steps.push("spawn");
    const child = new FakeChild();
    queueMicrotask(() => child.emit("spawn"));
    return child;
  } });
  const runtime = value(createOllamaRuntime(`${HOST}:${port}`, { ...live, binaryFs, proveOwner: owner, readSnapshot: () => err("unsafe"),
    async withConnection(...args) {
      const result = await withOllamaConnection(...args);
      if (!result.ok && steps.at(-1) === "spawn") {
        steps.push("refused");
        fake = await listenFake(t, [port], HOST, 100);
      }
      return result;
    } }));
  t.after(() => runtime.close());
  const generation = value(runtime.apply(true));
  value(runtime.activate());
  // The background check must end before the start.
  assert.equal((await generation.refresh()).ok, false);
  assert.deepEqual(await generation.request.start(opts()), ok(undefined));
  assert.deepEqual(steps, ["spawn", "refused"]);
  // One check waits for the late answer.
  assert.deepEqual(fake?.paths, ["/api/version"]);
});

test("checks permission again in the turn that starts the child", async t => {
  const home = await scratchHome(t);
  const address = `${HOST}:20675`;
  let checks = 0;
  let starts = 0;
  const deps = liveOllamaDeps({ home, env: { HOME: home }, childSpawn: () => { starts++; return new FakeChild(); } });
  const plan = value(detectOllamaInstall(address, binaryFs));
  const context = { ...opts(), epoch: 1, address: value(parseOllamaAddress(address)), allowed: () => ++checks < 3 };
  assert.deepEqual(await deps.spawn(plan, context), err("start_failed"));
  assert.deepEqual(await deps.spawn(plan, { ...context, allowed: () => true, signal: AbortSignal.abort() }), err("start_failed"));
  assert.equal(starts, 0);
});

for (const canPublish of [true, false]) {
  test(canPublish ? "starts the Ollama probe after the relay record exists" :
    "does not probe Ollama when the relay record cannot be published", async t => {
    let firstOwner: number | undefined;
    let onConnection = () => {};
    let connections = 0;
    const fake = createServer((_req, res) => res.end());
    fake.on("connection", () => { connections++; onConnection(); });
    assert.ok((await listenServer(fake, 0, "127.0.0.1")).ok);
    t.after(() => { fake.close(); fake.closeAllConnections(); });
    const { port } = fake.address() as AddressInfo;
    assert.notEqual(port, 11434);
    const relay = await startRelayChild({ config: { providers: { ollama: { address: `127.0.0.1:${port}` } } },
      async prepare(folders) {
        if (canPublish) return;
        const state = join(folders.home, ".cache", "subswitch");
        await mkdir(state, { recursive: true, mode: 0o700 });
        await writeFile(join(state, "relay"), "fixture", { mode: 0o600 });
      },
    });
    t.after(() => relay.cleanup());
    const probed = new Promise<void>(resolve => {
      onConnection = () => {
        const record = readRelayRecordForOwner(relay.port, relay.folders.home);
        if (record.ok) firstOwner = record.value?.pid;
        resolve();
      };
    });
    await relay.waitFor("subswitch ready");
    if (canPublish) {
      await Promise.race([probed, new Promise<void>((_, reject) => {
        setTimeout(() => reject(new Error("The relay did not probe Ollama")), 3_000).unref();
      })]);
      assert.equal(firstOwner, relay.child.pid);
    } else {
      assert.match(relay.stderr, /relay record unavailable/);
      assert.equal(connections, 0);
      for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
        const reply = await fetch(`http://${HOST}:${relay.port}${path}`, { method: "POST", signal: AbortSignal.timeout(3_000),
          headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
        assert.equal(reply.status, 503);
        assert.deepEqual(await reply.json(), { type: "error", error: { type: "api_error",
          message: "Subswitch could not save its relay record. Correct the state folder and restart Subswitch." } });
        assert.equal(reply.headers.get("retry-after"), null);
      }
      assert.equal(connections, 0);
      await assert.rejects(stat(join(relay.folders.cacheHome, "subswitch")), { code: "ENOENT" });
    }
  });
}

async function listenFake(t: TestContext, ports: readonly number[], host = HOST, answerDelayMs = 0) {
  const paths: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url);
    req.resume();
    const answer = req.url === "/api/version" ? VERSION : req.url === "/api/tags" ? tags :
      req.url === "/api/show" ? ollamaShowReply : undefined;
    if (answer !== undefined && answerDelayMs > 0) setTimeout(() => res.end(JSON.stringify(answer)), answerDelayMs);
    else if (answer !== undefined) res.setHeader("Content-Type", "application/json").end(JSON.stringify(answer));
    else if (req.url === "/api/chat") res.setHeader("Content-Type", "application/x-ndjson")
      .end(`${JSON.stringify({ ...ollamaChatChunk, done: true, done_reason: "stop" })}\n`);
    else res.writeHead(400).end();
  });
  const close = async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  };
  t.after(close);
  for (const port of ports) {
    const result = await listenServer(server, port, host);
    if (result.ok) {
      const { port } = server.address() as AddressInfo;
      assert.notEqual(port, 11434);
      return { paths, server, close, address: `${HOST}:${port}` };
    }
    assert.equal(result.error.code, "EADDRINUSE");
  }
}

async function startRig(t: TestContext, options: {
  readonly absent?: true;
  readonly connect?: OllamaRuntimeDeps["withConnection"];
  readonly proveOwner?: OllamaRuntimeDeps["proveOwner"];
  readonly startTimeoutMs?: number;
  readonly modelRedirects?: Readonly<Record<string, unknown>>;
  readonly logger?: Logger;
} = {}) {
  const home = await scratchHome(t);
  const { port, release } = await reserveTestPort();
  t.after(release);
  const address = `${HOST}:${port}`;
  const clock = clockFixture();
  const children: FakeChild[] = [];
  let connections = 0;
  let owners = 0;
  let factories = 0;
  const live = liveOllamaDeps({ home, env: { HOME: home }, clock, childSpawn: () => {
    const child = new FakeChild();
    children.push(child);
    return child;
  } });
  const parse = (provider: object = {}) => value(loadConfig({ globalConfigPath: false, env: {}, configPath: "ollama-start.json",
    readFile: () => JSON.stringify({ modelRedirects: options.modelRedirects,
      providers: { ollama: { address, startTimeoutMs: options.startTimeoutMs, ...provider } } }),
  }));
  let file = parse();
  let runtime: OllamaRuntime | undefined;
  const built = value(buildTestDeps(file.config, options.logger ?? noopLogger, { providerDeps: { ollama: host => {
    factories++;
    assert.equal(host, address);
    const result = createOllamaRuntime(host, { ...live, binaryFs,
      ...(options.absent === true ? {} : { readSnapshot: () => err("unsafe") }),
      proveOwner: (...args) => { owners++; return (options.proveOwner ?? owner)(...args); },
      withConnection: (host, budget, use, deps) => {
        connections++;
        return (options.connect ?? withOllamaConnection)(host, budget, use, deps);
      },
    });
    runtime = value(result);
    return result;
  } } }));
  let snapshot = built.initialSnapshot;
  const server = createProxyServer(built, () => snapshot);
  t.after(async () => { await built.shutdownProviders(); server.close(); server.closeAllConnections(); });
  value(await listenServer(server, 0, HOST));
  const url = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  assert.ok(runtime);
  return { home, address, port, runtime, clock, built, children, counts: () => ({ connections, owners, factories }),
    activate: built.activateOllama,
    dial: async (host?: string) => {
      const fake = await listenFake(t, [port], host);
      assert.ok(fake);
      return fake;
    },
    reload(provider: object) {
      const next = parse(provider);
      snapshot = value(built.buildReloadSnapshot(next, file, snapshot));
      file = next;
    },
    health: async () => z.object({ ollama: z.object({ enabled: z.boolean(), endpointId: z.string(), snapshotRevision: z.number().nullable() }),
      modelRedirects: RedirectSummarySchema.optional() })
      .parse(await (await fetch(`${url}/__subswitch/health`, { signal: AbortSignal.timeout(8_000) })).json()),
    send: (signal = AbortSignal.timeout(8_000), model = request.model) => fetch(`${url}/v1/messages`, { method: "POST", signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...request, model }) }),
  };
}

test("uses node http on a port that fetch refuses", async t => {
  const ports = [6000, 6665, 6666, 6667, 6668, 6669];
  const fake = await listenFake(t, ports);
  if (fake === undefined) return t.skip("All fixture ports that fetch refuses are in use");
  const port = ports.find(candidate => fake.address === `${HOST}:${candidate}`);
  assert.ok(port);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(5_000) }),
    (error: unknown) => error instanceof TypeError && error.cause instanceof Error && error.cause.message === "bad port");
  const probed = await probeOllama(fake.address, opts(), { proveOwner: owner });
  assert.ok(probed.ok);
  assert.deepEqual(fake.paths, ["/api/version", "/api/tags"]);
});

test("shares one spawn across a reload and a cancelled waiter", async t => {
  const rig = await startRig(t);
  rig.activate();
  const cancel = new AbortController();
  const first = assert.rejects(rig.send(cancel.signal), { name: "AbortError" });
  await until(() => rig.children.length >= 1, "the first request did not start the child");
  const child = rig.children[0];
  assert.ok(child);
  const before = rig.counts().connections;
  rig.reload({ address: "127.0.0.2:20676", streamIdleTimeoutMs: 123_456 });
  assert.equal(rig.counts().factories, 1);
  const second = rig.send();
  await until(() => rig.counts().connections > before + 1, "the second generation did not dial");
  cancel.abort();
  await first;
  const fake = await rig.dial();
  child.emit("spawn");
  await until(() => rig.clock.has(250), "the start did not schedule a poll");
  rig.clock.advance(250);
  const reply = await second;
  assert.equal(reply.status, 200, await reply.text());
  assert.deepEqual(fake.paths.filter(path => path === "/api/chat"), ["/api/chat"]);
  assert.equal(rig.children.length, 1);
  assert.deepEqual(child.signals, []);
});

test("off ends the old wait and late work cannot start a child even with local rules", async t => {
  const source = "claude-sonnet-4-6";
  const primary = "claude-opus-4-6";
  const logs: string[] = [];
  const rig = await startRig(t, {
    modelRedirects: {
      [source]: { target: request.model },
      [primary]: { primary: "anthropic", fallbacks: [{ target: request.model }] },
    },
    logger: createConsoleLogger("warn", line => logs.push(line)),
  });
  rig.activate();
  const first = rig.send(undefined, source);
  await until(() => rig.children.length === 1, "the first request did not start");
  const child = rig.children[0];
  assert.ok(child);
  rig.reload({ enabled: false });
  const seen = rig.counts();
  const health = await rig.health();
  assert.equal(health.ollama.enabled, false);
  assert.deepEqual(health.modelRedirects, [
    { kind: "on", source, provider: "ollama", id: "llama3:latest", metered: false },
    { kind: "primary", source: primary, enabled: true, fallbacks: 1, state: "ready" },
  ]);
  await expectError(await first, "owner_unverified");
  const off = await rig.send(undefined, source);
  assert.equal(off.status, 400);
  assert.equal(z.object({ error: z.object({ message: z.string() }) }).parse(await off.json()).error.message,
    `Ollama is not turned on. Model redirect rule: ${source}.`);
  assert.deepEqual(logs.filter(line => line.includes("event=model_redirect_ollama_off")), [
    `level=warn event=model_redirect_ollama_off model=${source}->ollama:llama3:latest`,
    `level=warn event=model_redirect_ollama_off model=${primary}->ollama:llama3:latest`,
  ]);
  child.emit("spawn");
  rig.clock.advance(60_000);
  assert.deepEqual(rig.counts(), seen);
  assert.equal(rig.clock.count(), 0);
  assert.deepEqual(child.signals, []);
  rig.reload({ enabled: true });
  const again = rig.send();
  await until(() => rig.children.length === 2, "re-enable did not admit the new start");
  const next = rig.children[1];
  assert.ok(next);
  next.emit("error", new Error("fixture failure"));
  await expectError(await again, "start_failed");
});

test("bootstraps once after activation and publishes without chat", async t => {
  const rig = await startRig(t, { absent: true });
  await expectError(await rig.send(), "owner_unverified");
  assert.deepEqual(rig.counts(), { connections: 0, owners: 0, factories: 1 });
  assert.deepEqual(rig.runtime.readSnapshot(), err("absent"));
  rig.activate();
  await until(() => rig.children.length === 1, "bootstrap did not start");
  const fake = await rig.dial();
  rig.children[0]?.emit("spawn");
  await until(() => rig.clock.has(250), "bootstrap did not schedule a poll");
  rig.clock.advance(250);
  await until(() => rig.runtime.readSnapshot().ok, "bootstrap did not publish a snapshot");
  const snapshot = value(rig.runtime.readSnapshot());
  assert.equal(snapshot.revision, 1);
  assert.equal(snapshot.rows.length, 1);
  assert.deepEqual(fake.paths, ["/api/version", "/api/version", "/api/tags", "/api/version", "/api/show"]);
  assert.equal(rig.children.length, 1);
  const seen = rig.counts();
  assert.deepEqual((await rig.health()).ollama, { enabled: true, endpointId: snapshot.endpointId, snapshotRevision: 1 });
  assert.deepEqual(rig.counts(), seen);
});

test("a timed out start has a retry hint, backs off and shuts down without a server signal", async t => {
  const rig = await startRig(t, { startTimeoutMs: 5_000 });
  rig.activate();
  const first = rig.send();
  await until(() => rig.children.length === 1, "the first start did not reach spawn");
  rig.clock.advance(5_000);
  await expectError(await first, "start_timeout");
  rig.clock.advance(29_999);
  await expectError(await rig.send(), "start_failed");
  assert.equal(rig.children.length, 1);
  rig.clock.advance(1);
  const last = rig.send();
  await until(() => rig.children.length === 2, "the backoff did not end");
  await rig.built.shutdownProviders();
  await expectError(await last, "owner_unverified");
  assert.equal(rig.clock.count(), 0);
  assert.deepEqual(rig.children.flatMap(child => child.signals), []);
});

test("does not start when the connect stalls", async t => {
  const rig = await startRig(t, { connect: (host, budget, use, deps) => withOllamaConnection(host,
    { ...budget, connectTimeoutMs: 25 }, use, { ...deps, connect() {
      const socket = new Socket();
      Object.defineProperty(socket, "connecting", { value: true });
      return socket;
    } }),
  });
  rig.activate();
  await expectError(await rig.send(), "unreachable");
  assert.equal(rig.children.length, 0);
});

test("does not start when the port answers but does not speak Ollama", async t => {
  const rig = await startRig(t);
  const fake = createServer((_req, res) => res.end("another server"));
  t.after(() => { fake.close(); fake.closeAllConnections(); });
  value(await listenServer(fake, rig.port, HOST));
  rig.activate();
  await expectError(await rig.send(), "not_ollama");
  assert.equal(rig.children.length, 0);
});

for (const refusal of ["listener_exposed", "owner_refused"] as const) {
  test(`gives ${refusal} with no chat when the owner check refuses the listener after spawn`, async t => {
    const rig = await startRig(t, { proveOwner: async () => err(refusal) });
    rig.activate();
    const pending = rig.send();
    await until(() => rig.children.length === 1, "the request did not start a child");
    const fake = await rig.dial(refusal === "listener_exposed" ? "0.0.0.0" : HOST);
    rig.children[0]?.emit("spawn");
    await until(() => rig.clock.has(250), "the start did not schedule a poll");
    rig.clock.advance(250);
    await expectError(await pending, refusal);
    assert.deepEqual(fake.paths, []);
    assert.equal(rig.children.length, 1);
  });
}

test("uses the start path when a previously proven server dies", async t => {
  const rig = await startRig(t);
  const old = await rig.dial();
  rig.activate();
  const reply = await rig.send();
  assert.equal(reply.status, 200, await reply.text());
  assert.equal(old.paths.filter(path => path === "/api/chat").length, 1);
  await old.close();
  const pending = rig.send();
  await until(() => rig.children.length === 1, "the stopped server did not enter the start path");
  rig.children[0]?.emit("error", new Error("fixture failure"));
  await expectError(await pending, "start_failed");
});

test("checks a replacement listener again after a successful start", async t => {
  let stale = false;
  const rig = await startRig(t, { proveOwner: async () => stale ? err("owner_refused") : ok({ pid: process.pid }) });
  rig.activate();
  const pending = rig.send();
  await until(() => rig.children.length === 1, "the request did not start a child");
  const first = await rig.dial();
  rig.children[0]?.emit("spawn");
  await until(() => rig.clock.has(250), "the start did not schedule a poll");
  rig.clock.advance(250);
  const answer = await pending;
  assert.equal(answer.status, 200, await answer.text());
  await first.close();
  stale = true;
  const replacement = await rig.dial();
  await expectError(await rig.send(), "owner_refused");
  assert.deepEqual(replacement.paths, []);
  assert.equal(rig.children.length, 1);
});

test("a committed takeover probes Ollama with the new relay record", async t => {
  const fake = await listenFake(t, [0]);
  assert.ok(fake);
  const home = await scratchHome(t);
  const relay = await handoverFixture(t, { home,
    config: { configVersion: 2, anthropic: { baseUrl: `http://${fake.address}` }, providers: { ollama: { address: fake.address } } },
  });
  const seen = deferred<number>();
  fake.server.once("connection", () => seen.resolve(relay.record().pid));
  const child = await relay.start();
  assert.equal(await bounded(seen.promise, "the child did not probe after commit"), child.child.pid);
});

test("a cancelled takeover performs no bootstrap or snapshot write", async t => {
  const fake = await listenFake(t, [0]);
  assert.ok(fake);
  let sockets = 0;
  fake.server.on("connection", () => { sockets++; });
  const home = await scratchHome(t);
  const relay = await handoverFixture(t, { home, holdCommit: true,
    config: { configVersion: 2, anthropic: { baseUrl: `http://${fake.address}` }, providers: { ollama: { address: fake.address } } },
  });
  const child = await relay.start();
  await bounded(relay.ready, "the child did not adopt the listener");
  assert.equal(sockets, 0);
  relay.old.stop(() => {});
  await bounded(child.exited, "the cancelled takeover did not exit");
  assert.equal(sockets, 0);
  await assert.rejects(stat(join(home, "xdg-cache", "subswitch", "ollama")), { code: "ENOENT" });
});
