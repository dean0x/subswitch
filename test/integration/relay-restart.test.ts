import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { classifyRelay, readRelayRecord, relayFolder, RelayNonceSchema, RelayPidSchema, RelayVersionSchema, type RelayRecord } from "../../src/relay-record.js";
import { actionDirectory, readActionControlOwner } from "../../src/routing/action-control.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import { CLI_ENTRY, cliChildCommand, cliChildFolders, runCliChild } from "../helpers/cli-child.js";
import { assertRelayUpstream, bodyOf, bounded, deferred, get } from "../helpers/relay-handover-process.js";
import { reserveTestPort } from "../helpers/test-port.js";
import { startFakeUpstream } from "./fake-upstreams.js";

const preload = import.meta.resolve("../helpers/relay-restart-preload.mjs");
const oldVersion = "0.0.0-test";
const first = 'event: message_start\ndata: {"type":"message_start"}\n\n';
const last = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';
const budgetMs = 7000;
const HealthIdentity = z.object({ pid: RelayPidSchema, nonce: RelayNonceSchema, version: RelayVersionSchema });
const ChildEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("spawned"), pid: RelayPidSchema }),
  z.object({ type: z.literal("reaped"), code: z.number().nullable(), signal: z.string().nullable() }),
]);

async function readHealth(port: number) {
  const reply = await get(port);
  assert.equal(reply.statusCode, 200);
  return HealthIdentity.parse(JSON.parse(await bodyOf(reply)));
}

async function fixture(t: TestContext, version = oldVersion) {
  const { port, release } = await reserveTestPort();
  t.after(release);
  assert.notEqual(port, 4141);
  const folders = await cliChildFolders();
  const finishStream = deferred<() => void>();
  const finishGate = deferred<() => void>();
  const fake = await startFakeUpstream((req, res) => {
    if (req.url === "/held" || req.url === "/gate") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(first);
      (req.url === "/held" ? finishStream : finishGate).resolve(() => res.end(last));
    } else res.end("new reply");
  });
  const next: { pid?: number; reaped: boolean } = { reaped: false };
  const reaped = deferred<{ code: number | null; signal: string | null }>();
  let restart: ReturnType<typeof runCliChild> | undefined;
  let relay: ReturnType<typeof spawn> | undefined;
  const exited = deferred<{ code: number | null; signal: string | null }>();
  t.after(async () => {
    try {
      await restart?.catch(() => {});
      if (next.pid !== undefined && !next.reaped && relay?.connected) {
        relay.send("kill-child", (error) => { if (error && relay?.connected) relay.disconnect(); });
        await bounded(reaped.promise, "the old relay did not reap the replacement");
      }
    } finally {
      if (relay !== undefined && relay.pid !== undefined) {
        if (relay.exitCode === null && relay.signalCode === null) relay.kill("SIGKILL");
        await bounded(exited.promise, "the test did not reap the old relay");
      }
      await fake.close();
      await rm(folders.home, { recursive: true, force: true });
    }
  });
  assertRelayUpstream(fake.url);
  await writeFile(folders.configFile, JSON.stringify({ port, configVersion: 2, logLevel: "error", anthropic: { baseUrl: fake.url } }), { mode: 0o600 });
  const args = ["serve", "--port", String(port)];
  const env = { SUBSWITCH_LIMIT_RECORDING: "0" };
  const cli = cliChildCommand(folders, args);
  const relayPreload = version === SUBSWITCH_VERSION ? `${preload}?same-version` : preload;
  const preloads = [...cli.args.slice(0, cli.args.indexOf(CLI_ENTRY)), "--import", relayPreload];
  const command = cliChildCommand(folders, args, { env, allowNodeArgs: [...preloads, CLI_ENTRY, ...args, "--takeover"] });
  relay = spawn(command.file, [...preloads, CLI_ENTRY, ...args], {
    cwd: command.cwd, env: command.env, stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const child = relay;
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2048); });
  child.once("exit", (code, signal) => exited.resolve({ code, signal }));
  child.once("error", (error) => { stderr = error.message; });
  child.on("message", (message: unknown) => {
    const event = ChildEvent.safeParse(message);
    if (!event.success) return;
    if (event.data.type === "spawned") next.pid = event.data.pid;
    else {
      next.reaped = true;
      reaped.resolve({ code: event.data.code, signal: event.data.signal });
    }
  });
  const old = await ready();
  async function ready(): Promise<RelayRecord> {
    const deadline = performance.now() + budgetMs;
    for (let i = 0; i < budgetMs / 20 && performance.now() < deadline && child.exitCode === null; i++) {
      const probe = await classifyRelay(port, { home: folders.home });
      if (probe.kind === "verified" && probe.record.pid === child.pid) return probe.record;
      await delay(20);
    }
    assert.fail(`old relay did not become ready: ${stderr}`);
  }
  assert.equal(old.version, version);
  return { port, folders, next, old, finishStream: finishStream.promise, finishGate: finishGate.promise,
    exited: exited.promise, reaped: reaped.promise,
    stopNext: () => child.send("stop-child"),
    record() {
      const found = readRelayRecord(port, folders.home);
      assert.ok(found.ok && found.value !== undefined);
      return found.value;
    },
    run(args: string[], shortWait = false) {
      restart = runCliChild(folders, ["restart", ...args], { timeoutMs: budgetMs,
        ...(shortWait ? { env: { NODE_OPTIONS: `--import=${preload}` } } : {}) });
      return restart;
    },
  };
}

test("TP-160: the real restart hands over the listener without a refused connection or a cut stream", async (t) => {
  const f = await fixture(t);
  const codexHome = join(f.folders.home, ".codex");
  const codexFile = join(codexHome, "config.toml");
  const oldLine = `openai_base_url = "http://127.0.0.1:${f.port}/codex/backend-api/codex"\n`;
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(codexFile, oldLine, { mode: 0o600 });
  // Keep the old process alive until it reaps the replacement, also on test failure.
  const streamDeadline = AbortSignal.timeout(2 * budgetMs);
  const gate = await get(f.port, "/gate", streamDeadline);
  assert.equal(gate.statusCode, 200);
  const gateBody = bodyOf(gate);
  void gateBody.catch(() => {});
  const held = await get(f.port, "/held", streamDeadline);
  assert.equal(held.statusCode, 200);
  const stream = bodyOf(held);
  void stream.catch(() => {});
  const owners = new Set<number>();
  const errors: unknown[] = [];
  const sawOld = deferred<void>();
  const probes = (async () => {
    const deadline = performance.now() + budgetMs;
    for (let i = 0; i < 1400 && performance.now() < deadline; i++) {
      try {
        const health = await readHealth(f.port);
        owners.add(health.pid);
        if (health.pid === f.old.pid) sawOld.resolve();
        if (health.pid === f.next.pid && f.record().pid === health.pid) return;
      } catch (error) { errors.push(error); }
      await delay(5);
    }
    assert.fail("fresh connections never reached the replacement");
  })();
  void probes.catch(() => {});
  try {
    await bounded(sawOld.promise, "fresh connections did not reach the old relay");
    const result = await f.run(["--port", String(f.port), "--by", "test.restart"]);
    assert.equal(result.code, 0, result.stderr);
    const current = f.record();
    assert.notEqual(current.pid, f.old.pid);
    assert.notEqual(current.nonce, f.old.nonce);
    assert.equal(current.pid, f.next.pid);
    assert.equal(current.version, SUBSWITCH_VERSION);
    const health = await readHealth(f.port);
    assert.deepEqual([health.pid, health.nonce, health.version], [current.pid, current.nonce, SUBSWITCH_VERSION]);
    assert.deepEqual(JSON.parse(result.stdout), { result: "done", pid: current.pid, version: SUBSWITCH_VERSION,
      previousPid: f.old.pid, previousVersion: oldVersion });
    await probes;
    assert.deepEqual(errors, []);
    assert.deepEqual([...owners], [f.old.pid, current.pid]);
    (await bounded(f.finishStream, "upstream did not start the stream"))();
    assert.equal(await stream, first + last);
    assert.equal(await bodyOf(await get(f.port, "/new")), "new reply");
    const control = readActionControlOwner(f.port, actionDirectory(f.folders.home));
    assert.ok(control.ok && control.value?.pid === current.pid);
    for (const name of ["relay.log", "boot.log"]) {
      const log = await readFile(join(relayFolder(f.port, f.folders.home), name), "utf8");
      assert.equal(log.includes(control.value.capability), false, `unexpected action value in ${name}`);
      assert.doesNotMatch(log, /Copy of the old file:/);
      const events = log.split("\n").filter(line => line.includes("event=codex_config_changed"));
      assert.equal(events.length, name === "relay.log" ? 1 : 0);
    }
    assert.equal(result.stderr, "");
    assert.equal(await readFile(codexFile, "utf8"), "");
    assert.equal(await readFile(`${codexFile}.subswitch-backup-1`, "utf8"), oldLine);
    f.stopNext();
    assert.deepEqual(await bounded(f.reaped, "the old relay did not reap the replacement"), { code: 0, signal: null });
    (await bounded(f.finishGate, "upstream did not start the drain gate"))();
    assert.equal(await gateBody, first + last);
    assert.deepEqual(await bounded(f.exited, "the old relay did not finish its drain"), { code: 0, signal: null });
  } finally { await probes.catch(() => {}); }
});

test("a restart of the same version loads a changed setting and lets an open stream finish", async (t) => {
  const f = await fixture(t, SUBSWITCH_VERSION);
  // The old relay stays alive as long as this stream is open.
  const held = await get(f.port, "/held", AbortSignal.timeout(2 * budgetMs));
  const stream = bodyOf(held);
  void stream.catch(() => {});
  const config = z.looseObject({}).parse(JSON.parse(await readFile(f.folders.configFile, "utf8")));
  // Only a new process reads the log level.
  await writeFile(f.folders.configFile, JSON.stringify({ ...config, logLevel: "info" }), { mode: 0o600 });

  const result = await f.run([]);
  assert.equal(result.code, 0, result.stderr);
  const current = f.record();
  assert.notEqual(current.pid, f.old.pid);
  assert.deepEqual(JSON.parse(result.stdout), { result: "done", pid: current.pid, version: SUBSWITCH_VERSION,
    previousPid: f.old.pid, previousVersion: SUBSWITCH_VERSION });
  assert.equal((await readHealth(f.port)).pid, current.pid);

  const relayLog = join(relayFolder(f.port, f.folders.home), "relay.log");
  let started: string | undefined;
  for (let i = 0; i < budgetMs / 20 && started === undefined; i++) {
    const log = await readFile(relayLog, "utf8").catch(() => "");
    started = log.split("\n").find((line) => line.includes("event=relay_started"));
    if (started === undefined) await delay(20);
  }
  assert.match(started ?? "", new RegExp(`\\bpid=${current.pid}\\b`));

  (await bounded(f.finishStream, "upstream did not start the stream"))();
  assert.equal(await stream, first + last);
  assert.deepEqual(await bounded(f.exited, "the old relay did not finish its drain"), { code: 0, signal: null });
});

test("TP-148: a failed takeover boot leaves the old owner and the real CLI reports the boot log tail", async (t) => {
  const f = await fixture(t);
  await writeFile(f.folders.configFile, "{ invalid JSON");
  const result = await f.run(["--port", String(f.port)], true);
  assert.equal(result.code, 1, result.stderr);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /did not complete within 35 seconds/);
  assert.match(result.stderr, /subswitch: .*JSON/);
  assert.ok(f.next.pid !== undefined, "the old relay did not start a replacement");
  await bounded(f.reaped, "the old relay did not reap the failed replacement");
  assert.deepEqual(f.record(), f.old);
  assert.equal(await bodyOf(await get(f.port, "/new")), "new reply");
});
