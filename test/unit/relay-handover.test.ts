import assert from "node:assert/strict";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { Server, Socket, connect } from "node:net";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { it, type TestContext } from "node:test";
import { createRelayHandover, recoverHandover, startRelayDrain, takeOverRelay, type HandoverChild,
  type HandoverParentMessage, type HandoverPublication } from "../../src/relay-handover.js";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noopLogger } from "../../src/logger.js";
import { publishRelayRecord, readRelayRecord, readRelayRecordForOwner, relayFolder, stageRelayRecord,
  type HandoverRequest, type RelayRecord } from "../../src/relay-record.js";
import { actionControlPath, publishActionControl, readActionControlOwner, stageActionControl } from "../../src/routing/action-control.js";
import { err, ok, type Result } from "../../src/result.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { buildTestDeps, preparedDevin } from "../helpers/server-deps.js";
import { agyRelayFixture, agyRequest } from "../helpers/agy-relay-fixture.js";
import { grokRelay } from "../helpers/grok-relay-fixture.js";
import { loadConfig } from "../../src/config.js";
import { bounded, cli, deferred, freePort, get, handoverFixture, launch, scratchHome } from "../helpers/relay-handover-process.js";

const old: RelayRecord = { schemaVersion: 1, pid: 120, port: 1234, version: "1.0.0", nonce: "a".repeat(32),
  startedAt: "2026-12-13T00:00:00Z", managedBy: "none" };
const hello = { type: "hello", pid: 121, version: "1.1.0", nonce: "b".repeat(32) };
const listening = { ...hello, type: "listening", startedAt: "2026-12-13T00:00:01Z", capability: "c".repeat(64) };
const offline = { anthropic: { baseUrl: "http://127.0.0.1:9" } };

function fakeClock() {
  let time = 0;
  const jobs = new Map<() => void, number>();
  return {
    now: () => time,
    after(ms: number, run: () => void) { jobs.set(run, time + ms); return () => { jobs.delete(run); }; },
    advance(ms: number) {
      time += ms;
      for (const [run, due] of [...jobs]) if (time >= due && jobs.delete(run)) run();
    },
    jump: (ms: number) => { time += ms; },
    pending: () => jobs.size,
  };
}

interface FixtureOptions {
  readonly fault?: "action" | "record" | "disconnect" | "deadline";
  readonly owner?: RelayRecord;
  readonly disableSweep?: () => void;
  readonly finishDrain?: () => Promise<void>;
  readonly readRequest?: (valid: HandoverRequest) => Result<HandoverRequest | undefined, "unsafe_path">;
  readonly spawn?: (child: HandoverChild) => Result<HandoverChild, "unsafe_path" | "child_exited">;
}

function fixture({ fault, owner = old, disableSweep, finishDrain, readRequest = ok, spawn = ok }: FixtureOptions = {}) {
  const clock = fakeClock();
  const events: string[] = [];
  let observer: Parameters<HandoverChild["observe"]>[0] | undefined;
  let connected = true;
  let record = owner;
  let actionPid = owner.pid;
  let connections = 1;
  let drained: (() => void) | undefined;
  const listener = new Server();
  const child: HandoverChild = {
    pid: hello.pid, isConnected: () => connected,
    observe(next) { observer = next; return () => { observer = undefined; }; },
    send(message: HandoverParentMessage, handle) {
      events.push(message.type);
      if (message.type === "handle") assert.equal(handle, listener);
    },
    disconnect() { connected = false; events.push("disconnect"); },
    unref() { events.push("unref"); },
    kill() { events.push("kill"); },
  };
  const drain = () => startRelayDrain({ clock,
    server: { stopAccepting(done) { events.push("stop accepting"); drained = done; },
      connectionCount: () => connections, destroyConnections: () => { events.push("close connections"); } },
    finish: async () => { events.push("close providers and upstream"); await finishDrain?.(); },
    logDeadline: (count) => { events.push(`drain_deadline ${count}`); },
    exit: () => { events.push("exit 0"); },
  });
  const parent = createRelayHandover({ owner, clock, listener,
    readRequest: () => readRequest({ targetPid: owner.pid, nonce: owner.nonce, requestedAt: owner.startedAt,
      expectedVersion: hello.version, requesterPid: 122, execPath: "/node", entry: "/entry" }),
    spawn: () => {
      events.push("spawn");
      const spawned = spawn(child);
      if (spawned.ok) connected = true;
      return spawned;
    },
    disableSweep() { disableSweep?.(); events.push("disable sweep"); },
    stage: async (next): Promise<ReturnType<typeof ok<HandoverPublication>>> => {
      events.push("stage");
      return ok({
        publishControl(allowed) {
          if (!allowed() || fault === "action") return err("unsafe_path");
          actionPid = next.pid;
          events.push("action publish");
          if (fault === "disconnect") { connected = false; observer?.lost(); }
          if (fault === "deadline") clock.jump(8000);
          return ok(undefined);
        },
        publishRecord(allowed) {
          if (!allowed() || fault === "record") return err("unsafe_path");
          record = next; events.push("record publish");
          return ok(undefined);
        },
        restoreControl() { actionPid = owner.pid; events.push("action restore"); return ok(undefined); },
        async discard() { events.push("discard"); },
      });
    },
    drain, log: (event) => { events.push(event); },
  });
  const message = (value: unknown) => observer?.message(value);
  return { parent, clock, events, message, childExit: () => observer?.exit(),
    async commit() { parent.start(); message(hello); message(listening); await setImmediate(); },
    owners: () => [record.pid, actionPid],
    connectionEnds() { connections = 0; drained?.(); } };
}

it("TP-137 and TP-136: commits in order and closes resources only after the last connection", async () => {
  const rig = fixture();
  await rig.commit();
  assert.deepEqual(rig.owners(), [121, 121]);
  assert.deepEqual(rig.events.filter((event) => event !== "discard"), ["disable sweep", "spawn", "handle", "stage",
    "action publish", "record publish", "stop accepting", "ack", "disconnect", "unref"]);
  rig.connectionEnds();
  await setImmediate();
  assert.deepEqual(rig.events.slice(-2), ["close providers and upstream", "exit 0"]);
  assert.equal(rig.clock.pending(), 0);
});

it("TP-138: cuts an open stream at 900 seconds and exits when cleanup ends before the grace expires", async () => {
  const cleanup = deferred<void>();
  const rig = fixture({ finishDrain: () => cleanup.promise });
  await rig.commit();
  rig.clock.advance(899_999);
  assert.ok(!rig.events.includes("close connections"));
  rig.clock.advance(1);
  assert.deepEqual(rig.events.slice(-3), ["drain_deadline 1", "close connections", "close providers and upstream"]);
  rig.connectionEnds();
  rig.clock.advance(10_000);
  await setImmediate();
  assert.ok(!rig.events.includes("exit 0"));
  cleanup.resolve();
  await setImmediate();
  assert.deepEqual(rig.events.slice(-4), ["drain_deadline 1", "close connections", "close providers and upstream", "exit 0"]);
  assert.equal(rig.clock.pending(), 0);
});

it("exits once after the drain grace even if provider cleanup has not finished", async () => {
  const clock = fakeClock();
  const events: string[] = [];
  const cleanup = deferred<void>();
  startRelayDrain({ clock,
    server: { stopAccepting: (done) => done(), connectionCount: () => 0, destroyConnections: () => assert.fail() },
    finish: () => cleanup.promise, logDeadline: (count) => events.push(`deadline ${count}`),
    exit: (code) => events.push(`exit ${code}`),
  });
  clock.advance(900_000);
  clock.advance(29_999);
  assert.deepEqual(events, ["deadline 0"]);
  clock.advance(1);
  assert.deepEqual(events, ["deadline 0", "exit 0"]);
  assert.equal(clock.pending(), 0);
  cleanup.resolve();
  await setImmediate();
  assert.deepEqual(events, ["deadline 0", "exit 0"]);
  assert.equal(clock.pending(), 0);
});

for (const bad of [{ version: "1.0.0" }, { pid: 122 }, { nonce: old.nonce }, { nonce: "bad" }]) {
  it(`TP-149: rejects a hello with the wrong ${Object.keys(bad)[0]} before the handle`, () => {
    const rig = fixture();
    rig.parent.start();
    rig.message({ ...hello, ...bad });
    assert.deepEqual(rig.owners(), [120, 120]);
    assert.ok(rig.events.includes("abort") && rig.events.includes("kill"));
    assert.ok(!rig.events.includes("handle"));
    rig.childExit();
    assert.equal(rig.clock.pending(), 0);
  });
}

it("aborts a child that does not send hello by eight seconds", () => {
  const rig = fixture();
  rig.parent.start();
  rig.clock.advance(7999);
  assert.ok(!rig.events.includes("abort"));
  rig.clock.advance(1);
  assert.ok(rig.events.includes("abort") && rig.events.includes("kill"));
  rig.childExit();
  assert.equal(rig.clock.pending(), 0);
});

it("kills before it sends the handle and accepts another restart eight seconds after abort without a child exit", () => {
  const rig = fixture();
  rig.parent.start();
  rig.clock.advance(8_000);
  assert.deepEqual(rig.events.slice(-3), ["handover_aborted", "abort", "kill"]);
  assert.ok(!rig.events.includes("handle"));

  rig.clock.advance(7_999);
  rig.parent.start();
  assert.equal(rig.events.at(-1), "handover_ignored");
  rig.clock.advance(1);
  assert.equal(rig.clock.pending(), 0);

  rig.parent.start();
  rig.message(hello);
  assert.equal(rig.events.at(-1), "handle");
  rig.childExit();
  assert.equal(rig.clock.pending(), 0);
});

it("TP-150: ignores late listening and leaves both records with the old relay", async () => {
  const rig = fixture();
  rig.parent.start();
  rig.message(hello);
  rig.clock.advance(8000);
  rig.message(listening);
  await setImmediate();
  assert.deepEqual(rig.owners(), [120, 120]);
  assert.ok(rig.events.includes("abort"));
  assert.ok(!rig.events.includes("stage") && !rig.events.includes("kill"));
  rig.childExit();
  assert.equal(rig.clock.pending(), 0);
});

for (const fault of ["action", "record", "disconnect", "deadline"] as const) {
  it(`TP-151/155/156: does not commit on ${fault} and restores old ownership`, async () => {
    const rig = fixture({ fault });
    await rig.commit();
    assert.deepEqual(rig.owners(), [120, 120]);
    assert.ok(!rig.events.includes("record publish"));
    assert.ok(!rig.events.includes("stop accepting"));
    assert.ok(!rig.events.includes("ack"));
    if (fault !== "disconnect") assert.ok(rig.events.includes("abort"));
    if (fault !== "action") assert.ok(rig.events.includes("action publish") && rig.events.includes("action restore"));
    rig.childExit();
    assert.equal(rig.clock.pending(), 0);
  });
}

it("TP-154: ignores another handover signal before and after commit", async () => {
  const rig = fixture();
  rig.parent.start();
  rig.parent.start();
  rig.message(hello);
  rig.message(listening);
  await setImmediate();
  rig.parent.start();
  assert.equal(rig.events.filter((event) => event === "spawn").length, 1);
  assert.equal(rig.events.filter((event) => event === "handover_ignored").length, 2);
});

it("TP-157: aborts a precommit child and waits for it before normal shutdown", () => {
  const rig = fixture();
  rig.parent.start();
  rig.message(hello);
  rig.parent.stop(() => { rig.events.push("shutdown"); });
  rig.message(listening);
  assert.deepEqual(rig.owners(), [120, 120]);
  assert.ok(rig.events.includes("abort") && !rig.events.includes("kill"));
  assert.ok(!rig.events.includes("shutdown"));
  rig.childExit();
  assert.equal(rig.events.at(-1), "shutdown");
  assert.equal(rig.clock.pending(), 0);
});

it("TP-157: kills a stuck handle holder after the drain and grace, then runs the deferred stop", () => {
  const rig = fixture();
  rig.parent.start();
  rig.message(hello);
  rig.parent.stop(() => { rig.events.push("shutdown"); });
  assert.deepEqual(rig.events.slice(-3), ["handle", "handover_aborted", "abort"]);

  rig.clock.advance(937_999);
  assert.equal(rig.events.includes("kill"), false);
  assert.equal(rig.events.includes("shutdown"), false);
  rig.clock.advance(1);
  assert.deepEqual(rig.events.slice(-4), ["kill", "disconnect", "unref", "shutdown"]);
  assert.equal(rig.clock.pending(), 0);
});

it("TP-158: a postcommit stop does not interrupt the existing drain", async () => {
  const rig = fixture();
  await rig.commit();
  rig.parent.stop(() => { rig.events.push("shutdown"); });
  assert.deepEqual(rig.owners(), [121, 121]);
  assert.ok(!rig.events.includes("shutdown") && !rig.events.includes("close providers and upstream"));
  rig.connectionEnds();
  await setImmediate();
  assert.equal(rig.events.at(-1), "exit 0");
});

it("refuses a handover for a launchd relay", () => {
  const rig = fixture({ owner: { ...old, managedBy: "launchd" } });
  rig.parent.start();
  assert.ok(!rig.events.includes("spawn"));
  assert.equal(rig.clock.pending(), 0);
});

for (const [label, refusal] of [["unsafe", err("unsafe_path" as const)], ["absent", ok(undefined)]] as const) {
  it(`refuses an ${label} restart request without blocking the next restart`, () => {
    let rejectRequest = true;
    const rig = fixture({ readRequest: (valid) => rejectRequest ? refusal : ok(valid) });
    rig.parent.start();
    assert.deepEqual(rig.events, ["handover_refused"]);
    assert.equal(rig.clock.pending(), 0);

    rejectRequest = false;
    rig.parent.start();
    rig.message(hello);
    assert.equal(rig.events.at(-1), "handle");
    rig.childExit();
    assert.equal(rig.clock.pending(), 0);
  });
}

it("reports a replacement spawn failure without blocking the next restart", () => {
  let failSpawn = true;
  const rig = fixture({ spawn: (child) => failSpawn ? err("child_exited") : ok(child) });
  rig.parent.start();
  assert.deepEqual(rig.events, ["disable sweep", "spawn", "handover_spawn_failed"]);
  assert.equal(rig.clock.pending(), 0);

  failSpawn = false;
  rig.parent.start();
  rig.message(hello);
  assert.equal(rig.events.at(-1), "handle");
  rig.childExit();
  assert.equal(rig.clock.pending(), 0);
});

it("refuses a listening message with an invalid capability or a different nonce", () => {
  for (const fields of [{ capability: "invalid" }, { nonce: "d".repeat(32) }]) {
    const rig = fixture();
    rig.parent.start();
    rig.message(hello);
    rig.message({ ...listening, ...fields });
    assert.ok(rig.events.includes("abort") && !rig.events.includes("stage"));
    rig.childExit();
  }
});

function value<T>(result: { ok: true; value: T } | { ok: false }): T {
  assert.ok(result.ok);
  return result.value;
}

async function scratch(t: TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "relay-handover-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

it("stages a child record without publishing it and rejects a stale owner or late commit", async (t) => {
  const home = await scratch(t);
  const parent = { ...old, pid: process.pid };
  value(await publishRelayRecord(old.port, home, parent));
  assert.equal(value(readRelayRecordForOwner(old.port, home))?.pid, process.pid);
  assert.equal(readRelayRecord(old.port, home).ok, false);
  const child = { ...old, pid: hello.pid, nonce: hello.nonce };
  const guard = value(await stageRelayRecord(old.port, home, child, parent));
  const stale = value(await stageRelayRecord(old.port, home, child, { ...parent, nonce: child.nonce }));
  const path = join(relayFolder(old.port, home), "relay.json");
  const before = await readFile(path, "utf8");
  assert.equal(JSON.parse(before).pid, parent.pid);
  assert.deepEqual(stale.publish(), err("unsafe_path"));
  assert.deepEqual(guard.publish(() => false), err("unsafe_path"));
  assert.equal(await readFile(path, "utf8"), before);
  value(guard.publish());
  assert.equal(value(readRelayRecordForOwner(old.port, home))?.pid, hello.pid);
  await Promise.all([guard.discard(), stale.discard()]);
});

it("does not commit over a change to the old record with the same pid and nonce", async (t) => {
  const home = await scratch(t);
  const next = { ...old, pid: hello.pid, nonce: hello.nonce };
  value(await publishRelayRecord(old.port, home, old));
  const staged = value(await stageRelayRecord(old.port, home, next, old));
  const current = value(await publishRelayRecord(old.port, home, { ...old, managedBy: "launchd" }));
  assert.deepEqual(staged.publish(), err("unsafe_path"));
  assert.deepEqual(readRelayRecordForOwner(old.port, home), ok(current));
  await staged.discard();
});

it("refuses a link in place of the staged commit marker", async (t) => {
  const home = await scratch(t);
  value(await publishRelayRecord(old.port, home, old));
  const staged = value(await stageRelayRecord(old.port, home, { ...old, pid: hello.pid, nonce: hello.nonce }, old));
  const directory = relayFolder(old.port, home);
  const temp = (await readdir(directory)).find((name) => name.endsWith(".tmp"));
  assert.ok(temp);
  await rm(join(directory, temp));
  await symlink("relay.json", join(directory, temp));
  assert.deepEqual(staged.publish(), err("unsafe_path"));
  assert.deepEqual(readRelayRecordForOwner(old.port, home), ok(old));
  await staged.discard();
});

it("refuses a control removal if the private port folder disappears", async (t) => {
  const root = await scratch(t);
  const parent = { pid: old.pid, capability: "e".repeat(64) };
  await publishActionControl(old.port, parent.capability, root, parent.pid);
  const staged = value(await stageActionControl(old.port, parent, undefined, root));
  await rm(join(root, String(old.port)), { recursive: true });
  assert.deepEqual(staged.publish(), err("unsafe_path"));
  await staged.discard();
});

it("restores only a child-owned or absent action control file", async (t) => {
  const root = await scratch(t);
  const parent = { pid: old.pid, capability: "e".repeat(64) };
  const child = { pid: hello.pid, capability: listening.capability };
  const path = actionControlPath(old.port, root);
  const pid = async () => JSON.parse(await readFile(path, "utf8")).pid;
  const removeOld = await publishActionControl(old.port, parent.capability, root, parent.pid);
  const staged = value(await stageActionControl(old.port, parent, child, root));
  assert.equal(await pid(), parent.pid);
  value(staged.publish());
  await removeOld();
  assert.equal(await pid(), child.pid);
  value(staged.restore());
  assert.equal(await pid(), parent.pid);
  await staged.discard();

  const second = value(await stageActionControl(old.port, parent, child, root));
  value(second.publish());
  await publishActionControl(old.port, child.capability, root, child.pid + 1);
  assert.deepEqual(second.restore(), err("unsafe_path"));
  assert.equal(await pid(), child.pid + 1);
  await rm(path);
  value(second.restore());
  assert.equal(await pid(), parent.pid);
  await second.discard();
});

for (const pending of [false, true]) {
  it(`TP-140: handover protects overlapping workspaces from ${pending ? "a pending" : "the first"} Devin start`, async (t) => {
    const stateDir = await scratch(t);
    const prepared = new Server();
    const configPath = join(stateDir, "fixture.json");
    const config = loadConfig({ configPath, globalConfigPath: false, env: {}, readFile: () => JSON.stringify({ ...offline, providers: { devin: {} } }) });
    assert.ok(config.ok);
    const deps = value(buildTestDeps(config.value.config, noopLogger, { providerDeps: { devin: {
      async prepare(_port, _binaryPath, sweep) {
        const resume = pending ? once(prepared, "resume", { signal: AbortSignal.timeout(3000) }) : undefined;
        prepared.emit("ready");
        await resume;
        return preparedDevin(stateDir, sweep);
      },
    } } }));
    const server = createProxyServer(deps);
    t.after(async () => { await deps.shutdownProviders(); server.close(); server.closeAllConnections(); });
    value(await listenServer(server, 0, "127.0.0.1"));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const send = () => fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
      method: "POST", signal: AbortSignal.timeout(4000), headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "devin:swe-1-6-slow", max_tokens: 16, messages: [{ role: "user", content: "Fixture." }] }),
    });
    const ready = pending ? once(prepared, "ready", { signal: AbortSignal.timeout(3000) }) : undefined;
    const reply = pending ? send() : undefined;
    void reply?.catch(() => undefined);
    await ready;
    const rig = fixture({ disableSweep: deps.disableSweep });
    rig.parent.start();
    const workspace = join(stateDir, "devin", String(address.port), "11111111-1111-4111-8111-111111111111");
    await mkdir(workspace, { mode: 0o700, recursive: true });
    prepared.emit("resume");
    const response = await (reply ?? send());
    assert.equal(response.status, 503);
    await response.text();
    assert.ok((await lstat(workspace)).isDirectory());
    rig.childExit();
  });
}

it("keeps the overlapping agy workspace when handover starts before the first request", async (t) => {
  const relay = await agyRelayFixture(t, { prompts: [[{ kind: "text", deltas: ["answer"] }]] });
  const rig = fixture({ disableSweep: relay.disableSweep });
  const workspace = join(relay.dir, "agy", String(relay.port), "11111111-1111-4111-8111-111111111111");
  await mkdir(workspace, { mode: 0o700, recursive: true });
  rig.parent.start();
  try {
    const reply = await relay.post(agyRequest("fixture", false));
    assert.equal(reply.status, 200);
    assert.match(await reply.text(), /answer/);
    assert.ok((await lstat(workspace)).isDirectory());
  } finally { rig.childExit(); }
});

it("keeps the overlapping Grok chat folder when handover starts before the first request", async (t) => {
  const relay = await grokRelay(t);
  const rig = fixture({ disableSweep: relay.deps.disableSweep });
  const workspace = join(relay.state, "grok", String(relay.port), "11111111-1111-4111-8111-111111111111");
  await mkdir(workspace, { mode: 0o700, recursive: true });
  rig.parent.start();
  try {
    assert.equal((await relay.post()).status, 200);
    assert.ok((await lstat(workspace)).isDirectory());
  } finally { rig.childExit(); }
});

function response(port: number, path: string, socket: ReturnType<typeof connect>): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path, createConnection: () => socket, headers: { connection: "keep-alive" },
      signal: AbortSignal.timeout(3000) }, resolve)
      .once("error", reject).end();
  });
}

async function connected(t: TestContext, port: number) {
  const socket = connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  await once(socket, "connect", { signal: AbortSignal.timeout(3000) });
  return socket;
}

it("TP-136: marks each reply during drain and waits for the last admitted socket", async (t) => {
  const config = loadConfig({ configPath: "fixture", globalConfigPath: false, env: {}, readFile: () => JSON.stringify(offline) });
  assert.ok(config.ok);
  const built = buildTestDeps(config.value.config);
  assert.ok(built.ok);
  let pending: ServerResponse | undefined;
  const ready = new Server();
  const server = createProxyServer({ ...built.value, forwardAnthropic: (_req, res) => {
    res.setHeader("Connection", "keep-alive");
    pending = res;
    ready.emit("ready");
  } });
  t.after(() => { server.close(); server.closeAllConnections(); });
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const first = await connected(t, address.port);
  const second = await connected(t, address.port);
  const started = once(ready, "ready", { signal: AbortSignal.timeout(3000) });
  const firstReply = response(address.port, "/fixture", first);
  void firstReply.catch(() => undefined);
  await started;
  let ended = false;
  const closed = once(server, "close", { signal: AbortSignal.timeout(3000) });
  void closed.catch(() => undefined);
  server.stopAccepting(() => { ended = true; });
  const secondReply = await response(address.port, "/__subswitch/health", second);
  assert.equal(secondReply.headers.connection, "close");
  secondReply.resume();
  assert.equal(ended, false);
  assert.ok(pending);
  pending.writeHead(200, ["Connection", "keep-alive", "x-test", "first", "x-test", "second"]);
  pending.end("complete");
  const reply = await firstReply;
  assert.equal(reply.headers.connection, "close");
  assert.equal(reply.headers["x-test"], "first, second");
  reply.resume();
  await closed;
  assert.equal(ended, true);
});

it("TP-144: serve --takeover requires IPC and does not open a listener", async (t) => {
  const home = await scratchHome(t);
  const port = await freePort();
  await writeFile(join(home, "subswitch.config.json"), JSON.stringify(offline), { mode: 0o600 });
  const next = launch(t, home, cli, ["serve", "--port", String(port), "--takeover"], false);
  assert.deepEqual(await bounded(next.exited, "takeover without IPC did not exit"), { code: 1, signal: null });
  assert.match(next.stderr(), /takeover requires an IPC channel/);
  await assert.rejects(get(port), { code: "ECONNREFUSED" });
  assert.deepEqual(readRelayRecordForOwner(port, home), ok(undefined));
});

function takeoverFixture() {
  const clock = fakeClock();
  let record: ReturnType<typeof readRelayRecordForOwner> = ok(old);
  let alive = true;
  let onRead: (() => void) | undefined;
  let receiver: ((raw: unknown, handle?: unknown) => void) | undefined;
  let lost: (() => void) | undefined;
  const server = new Server();
  server.address = () => ({ port: old.port, family: "IPv4", address: "127.0.0.1" });
  const owner = { ...old, pid: process.pid, nonce: hello.nonce, version: hello.version, startedAt: listening.startedAt };
  const events: string[] = [];
  const result = takeOverRelay({
    clock, owner, parentPid: old.pid, capability: listening.capability,
    observe(receive, disconnect) { receiver = receive; lost = disconnect; return () => { receiver = lost = undefined; }; },
    send: (message) => { events.push(message.type); },
    disconnect: () => { events.push("disconnect"); },
    async listen() { events.push("listen"); return ok(undefined); },
    async drain() { events.push("drain"); },
    readOwner: () => {
      events.push("read owner");
      const snapshot = record;
      onRead?.();
      onRead = undefined;
      return snapshot;
    },
    parentDead: () => !alive,
    async recover(_parent, allowed) {
      if (!allowed()) return err("unsafe_path");
      events.push("recover"); record = ok(owner); return ok(undefined);
    },
  });
  return { clock, events, result, owner,
    setOwner: (next: typeof record) => { record = next; },
    duringRead: (run: () => void) => { onRead = run; },
    death: () => { alive = false; },
    send: (raw: unknown, handle?: unknown) => receiver?.(raw, handle),
    lose: () => lost?.(),
    async listen() { receiver?.({ type: "handle", commitBy: 8000 }, server); await setImmediate(); },
  };
}

it("TP-149: an abort before the handle permits no listen or record publication", async () => {
  const rig = takeoverFixture();
  assert.deepEqual(rig.events, ["hello"]);
  rig.send({ type: "abort" });
  await rig.listen();
  assert.deepEqual(await rig.result, err("aborted"));
  assert.deepEqual(rig.events, ["hello", "disconnect"]);
  assert.equal(rig.clock.pending(), 0);
});

for (const invalid of ["deadline", "extra field", "missing handle", "closed listener", "socket"] as const) {
  it(`refuses an initial handle with ${invalid}`, async () => {
    const rig = takeoverFixture();
    const target = new Server();
    if (invalid !== "closed listener") target.address = () => ({ port: old.port, family: "IPv4", address: "127.0.0.1" });
    const handle = invalid === "socket" ? new Socket() : invalid === "missing handle" ? undefined : target;
    rig.send({ type: "handle", commitBy: invalid === "deadline" ? 9000 : 8000,
      ...(invalid === "extra field" ? { extra: true } : {}) }, handle);
    if (handle instanceof Socket) handle.destroy();
    assert.deepEqual(await rig.result, err("refused"));
    assert.ok(!rig.events.includes("listen"));
    assert.equal(rig.clock.pending(), 0);
  });
}

it("refuses a takeover with no handle after eight seconds", async () => {
  const rig = takeoverFixture();
  rig.clock.advance(7999);
  assert.deepEqual(rig.events, ["hello"]);
  rig.clock.advance(1);
  assert.deepEqual(await rig.result, err("refused"));
  assert.equal(rig.clock.pending(), 0);
});

it("TP-150 and TP-156: stops and never serves after an abort even if a late marker names it", async () => {
  const rig = takeoverFixture();
  await rig.listen();
  assert.ok(rig.events.includes("listening"));
  rig.send({ type: "abort" });
  rig.setOwner(ok(rig.owner));
  rig.send({ type: "ack" });
  rig.lose();
  assert.deepEqual(await rig.result, err("aborted"));
  assert.equal(rig.events.filter((event) => event === "drain").length, 1);
  assert.equal(rig.clock.pending(), 0);
});

it("TP-152: missing ack uses the strict owner reader and keeps the child's own identity", async (t) => {
  const home = await scratchHome(t);
  const rig = takeoverFixture();
  await rig.listen();
  assert.ok((await publishRelayRecord(old.port, home, rig.owner)).ok);
  assert.deepEqual(readRelayRecord(old.port, home), err("unsafe_path"));
  rig.setOwner(readRelayRecordForOwner(old.port, home));
  rig.clock.advance(8000);
  assert.deepEqual(await rig.result, ok(rig.owner));
  assert.ok(!rig.events.includes("drain"));
  assert.equal(rig.clock.pending(), 0);
});

it("TP-152: recovers both records when the old owner is dead", async () => {
  const rig = takeoverFixture();
  await rig.listen();
  rig.death();
  rig.lose();
  assert.deepEqual(await rig.result, ok(rig.owner));
  assert.ok(rig.events.includes("recover"));
  assert.ok(!rig.events.includes("drain"));
  assert.equal(rig.clock.pending(), 0);
});

it("TP-155: IPC loss with no marker waits for the fence, then drains if the old owner is live", async () => {
  const rig = takeoverFixture();
  await rig.listen();
  rig.lose();
  rig.clock.advance(7999);
  assert.ok(!rig.events.includes("drain"));
  rig.clock.advance(1);
  assert.deepEqual(await rig.result, err("aborted"));
  assert.ok(rig.events.includes("drain"));
  assert.equal(rig.clock.pending(), 0);
});

it("checks the marker again if the parent commits while the child reads the old file", async () => {
  const rig = takeoverFixture();
  await rig.listen();
  rig.clock.advance(7998);
  rig.duringRead(() => {
    rig.setOwner(ok(rig.owner));
    rig.clock.jump(2);
  });
  rig.lose();
  rig.clock.advance(1);
  assert.deepEqual(await rig.result, ok(rig.owner));
  assert.ok(!rig.events.includes("drain"));
  assert.equal(rig.clock.pending(), 0);
});

it("TP-155: a commit just before the IPC loss fence keeps the child in service", async () => {
  const rig = takeoverFixture();
  await rig.listen();
  rig.lose();
  rig.clock.advance(7999);
  rig.setOwner(ok(rig.owner));
  rig.clock.advance(1);
  assert.deepEqual(await rig.result, ok(rig.owner));
  assert.ok(!rig.events.includes("drain"));
  assert.equal(rig.clock.pending(), 0);
});

it("TP-152: a malformed owner record after handle receipt cannot authorize recovery", async () => {
  const rig = takeoverFixture();
  await rig.listen();
  rig.setOwner(err("unsafe_path"));
  rig.death();
  rig.clock.advance(8000);
  assert.deepEqual(await rig.result, err("aborted"));
  assert.ok(!rig.events.includes("recover"));
  assert.equal(rig.clock.pending(), 0);
});

for (const state of ["parent control", "partial commit", "unrelated control", "expired fence"] as const) {
  it(`TP-152: lost-ack recovery handles ${state} without replacing an unrelated owner`, async (t) => {
    const home = await scratchHome(t);
    const directory = join(home, "actions");
    const next = { ...old, pid: hello.pid, nonce: hello.nonce, version: hello.version, startedAt: listening.startedAt };
    const control = { pid: state === "partial commit" ? next.pid : state === "unrelated control" ? 122 : old.pid,
      capability: state === "partial commit" ? listening.capability : "d".repeat(64) };
    assert.ok((await publishRelayRecord(old.port, home, old)).ok);
    await publishActionControl(old.port, control.capability, directory, control.pid);
    const recovered = await recoverHandover(home, old, next, listening.capability, () => state !== "expired fence", directory);
    const expected = state === "parent control" || state === "partial commit";
    assert.equal(recovered.ok, expected);
    assert.deepEqual(readRelayRecordForOwner(old.port, home), ok(expected ? next : old));
    const actual = readActionControlOwner(old.port, directory);
    assert.ok(actual.ok && actual.value?.pid === (expected ? next.pid : control.pid));
    assert.ok(actual.value.capability === (expected ? listening.capability : control.capability));
  });
}

it("the handover fixture refuses remote and HTTPS upstreams before it writes a config or starts a relay", async (t) => {
  // The absent folder prevents a start even if the URL check is missing.
  const home = join(await scratchHome(t), "absent");
  for (const baseUrl of ["https://outside.invalid", "http://outside.invalid", "https://127.0.0.1:9000"]) {
    await assert.rejects(handoverFixture(t, { home, config: { anthropic: { baseUrl } } }), /HTTP loopback upstream/);
  }
});
