import assert from "node:assert/strict";
import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { Server, connect } from "node:net";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import { it, type TestContext } from "node:test";
import { createRelayHandover, startRelayDrain, type HandoverChild, type HandoverParentMessage,
  type HandoverPublication } from "../../src/relay-handover.js";
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noopLogger } from "../../src/logger.js";
import { publishRelayRecord, readRelayRecord, readRelayRecordForOwner, relayFolder, stageRelayRecord, type RelayRecord } from "../../src/relay-record.js";
import { actionControlPath, publishActionControl, stageActionControl } from "../../src/routing/action-control.js";
import { err, ok } from "../../src/result.js";
import { createProxyServer, listenServer } from "../../src/server.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { loadConfig } from "../../src/config.js";

const old: RelayRecord = { schemaVersion: 1, pid: 120, port: 1234, version: "1.0.0", nonce: "a".repeat(32),
  startedAt: "2026-12-13T00:00:00Z", managedBy: "none" };
const hello = { type: "hello", pid: 121, version: "1.1.0", nonce: "b".repeat(32) };
const listening = { ...hello, type: "listening", startedAt: "2026-12-13T00:00:01Z", capability: "c".repeat(64) };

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

function fixture(fault?: "action" | "record" | "disconnect" | "deadline", owner: RelayRecord = old, disableSweep = () => {}) {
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
    finish: async () => { events.push("close providers and upstream"); },
    logDeadline: (count) => { events.push(`drain_deadline ${count}`); },
    exit: () => { events.push("exit 0"); },
  });
  const parent = createRelayHandover({ owner, clock, listener,
    readRequest: () => ok({ targetPid: owner.pid, nonce: owner.nonce, requestedAt: owner.startedAt,
      expectedVersion: hello.version, requesterPid: 122, execPath: "/node", entry: "/entry" }),
    spawn: () => { events.push("spawn"); return ok(child); },
    disableCursorSweep() { disableSweep(); events.push("disable sweep"); },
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

it("TP-138: cuts an open stream at 900 seconds and records the connection count", async () => {
  const rig = fixture();
  await rig.commit();
  rig.clock.advance(899_999);
  assert.ok(!rig.events.includes("close connections"));
  rig.clock.advance(1);
  await setImmediate();
  assert.deepEqual(rig.events.slice(-4), ["drain_deadline 1", "close connections", "close providers and upstream", "exit 0"]);
  assert.equal(rig.clock.pending(), 0);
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
    const rig = fixture(fault);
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
  const rig = fixture(undefined, { ...old, managedBy: "launchd" });
  rig.parent.start();
  assert.ok(!rig.events.includes("spawn"));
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
  it(`TP-140: handover protects overlapping workspaces from ${pending ? "a pending" : "the first"} Cursor start`, async (t) => {
    const stateDir = await scratch(t);
    const prepared = new Server();
    const configPath = join(stateDir, "fixture.json");
    const config = loadConfig({ configPath, globalConfigPath: false, env: {}, readFile: () => JSON.stringify({ providers: { cursor: {} } }) });
    assert.ok(config.ok);
    const deps = value(buildTestDeps(config.value.config, noopLogger, { providerDeps: { cursor: {
      async prepare() {
        const resume = pending ? once(prepared, "resume", { signal: AbortSignal.timeout(3000) }) : undefined;
        prepared.emit("ready");
        await resume;
        return ok({ stateDir, runnerFor: () => ({ start: () => err("binary_missing") }) });
      },
    } } }));
    const server = createProxyServer(deps);
    t.after(async () => { await deps.shutdownProviders(); server.close(); server.closeAllConnections(); });
    value(await listenServer(server, 0, "127.0.0.1"));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const send = () => fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
      method: "POST", signal: AbortSignal.timeout(4000), headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "cursor:composer-2.5", max_tokens: 16, messages: [{ role: "user", content: "Fixture." }] }),
    });
    const ready = pending ? once(prepared, "ready", { signal: AbortSignal.timeout(3000) }) : undefined;
    const reply = pending ? send() : undefined;
    void reply?.catch(() => undefined);
    await ready;
    const rig = fixture(undefined, old, deps.disableCursorSweep);
    rig.parent.start();
    const workspace = join(stateDir, "cursor", String(address.port), "11111111-1111-4111-8111-111111111111");
    const configDir = join(stateDir, "cursor-config", String(address.port), "11111111-1111-4111-8111-111111111111");
    for (const path of [workspace, configDir]) await mkdir(path, { mode: 0o700, recursive: true });
    prepared.emit("resume");
    const response = await (reply ?? send());
    assert.equal(response.status, 503);
    await response.text();
    for (const path of [workspace, configDir]) assert.ok((await lstat(path)).isDirectory());
    rig.childExit();
  });
}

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
  const config = loadConfig({ globalConfigPath: false, env: {} });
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
  assert.equal(typeof server.stopAccepting, "function");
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
