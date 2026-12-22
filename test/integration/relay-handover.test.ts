import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { bodyOf, bounded, cli, deferred, get, handoverFixture, launch, liveRelayPair, scratchHome, until } from "../helpers/relay-handover-process.js";
import { reserveTestPort } from "../helpers/test-port.js";
import { startFakeUpstream } from "./fake-upstreams.js";
import { BOOT_LOG_NAME, readRelayRecordForOwner, relayFolder } from "../../src/relay-record.js";

const first = 'event: message_start\ndata: {"type":"message_start"}\n\n';
const last = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

async function upstream(t: Parameters<typeof scratchHome>[0]) {
  const stream = deferred<ServerResponse>();
  const late = deferred<ServerResponse>();
  const server = await startFakeUpstream((req, res) => {
    if (req.url === "/held") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(first);
      stream.resolve(res);
    } else if (req.url === "/late") late.resolve(res);
    else res.end("new reply");
  });
  t.after(() => server.close());
  return { config: { configVersion: 2, anthropic: { baseUrl: server.url } }, stream: stream.promise, late: late.promise };
}

async function checkReply(port: number) {
  const reply = await get(port, "/new");
  assert.equal(reply.statusCode, 200);
  assert.equal(await bodyOf(reply), "new reply");
}

test("TP-132 and TP-136: new requests work and the old relay drains every admitted connection", async (t) => {
  const fake = await upstream(t);
  const relay = await handoverFixture(t, { home: await scratchHome(t), config: fake.config });
  let oldExited = false;
  void relay.exited.then(() => { oldExited = true; });
  const stream = await get(relay.port, "/held");
  const oldBody = bodyOf(stream);
  void oldBody.catch(() => {});
  const lateReply = get(relay.port, "/late");
  void lateReply.catch(() => {});
  const late = await bounded(fake.late, "old relay did not admit the late reply");

  const next = await relay.start();
  await until(() => relay.record().pid === next.child.pid, "child did not own the relay record");
  await checkReply(relay.port);
  assert.notEqual(relay.record().nonce, relay.nonce);
  const health = JSON.parse(await bodyOf(await get(relay.port)));
  assert.equal(health.pid, next.child.pid);
  assert.equal(health.nonce, relay.record().nonce);

  late.writeHead(200, { connection: "keep-alive" }).end("old reply");
  const reply = await lateReply;
  assert.equal(reply.headers.connection, "close");
  assert.equal(await bodyOf(reply), "old reply");
  assert.equal(oldExited, false);
  (await fake.stream).end(last);
  assert.equal(await oldBody, first + last);
  assert.equal(await bounded(relay.exited, "old relay did not exit after its last connection"), 0);
  assert.equal(next.child.kill("SIGTERM"), true);
  assert.deepEqual(await bounded(next.exited, "child did not stop"), { code: 0, signal: null });
  assert.deepEqual(readRelayRecordForOwner(relay.port, relay.home), { ok: true, value: undefined });
  await assert.rejects(lstat(relay.control), { code: "ENOENT" });
});

test("TP-133: fresh TCP connections succeed before, during, and after handle transfer", async (t) => {
  const fake = await upstream(t);
  const relay = await handoverFixture(t, { home: await scratchHome(t), config: fake.config });
  const begun = deferred<void>();
  const errors: unknown[] = [];
  const owners = new Set<number>();
  let childPid: number | undefined;
  const attempts = (async () => {
    for (let i = 0; i < 300; i++) {
      try {
        const reply = await get(relay.port);
        const health = JSON.parse(await bodyOf(reply));
        assert.equal(reply.statusCode, 200);
        owners.add(health.pid);
      } catch (error) { errors.push(error); }
      if (i === 0) begun.resolve();
      if (childPid !== undefined && owners.has(childPid) && relay.record().pid === childPid) return;
      await delay(5);
    }
  })();
  t.after(() => bounded(attempts, "connection loop did not finish"));
  await bounded(begun.promise, "connection loop did not begin");
  childPid = (await relay.start()).child.pid;
  await bounded(attempts, "connection loop did not reach the child");
  assert.deepEqual(errors, []);
  assert.deepEqual([...owners], [process.pid, childPid]);
  assert.equal(relay.record().pid, childPid);
});

for (const reason of ["early exit", "invalid config", "not ready"] as const) {
  test(`TP-148: the old relay keeps both records after ${reason}`, async (t) => {
    const fake = await upstream(t);
    const home = await scratchHome(t);
    const childEntry = join(home, "exit.mjs");
    await writeFile(childEntry, "process.exit(23);", { mode: 0o600 });
    const relay = await handoverFixture(t, { home, config: fake.config,
      ...(reason === "early exit" ? { childEntry } : {}),
      invalidChildConfig: reason === "invalid config",
      ...(reason === "not ready" ? { dropListening: true, listenMs: 1800 } : {}),
    });
    const owner = relay.record();
    const control = await readFile(relay.control, "utf8");
    const next = await relay.start();
    if (reason === "not ready") await bounded(relay.ready, "child never offered readiness");
    await bounded(relay.restored, "old relay did not abort");
    const exit = await bounded(next.exited, "child did not exit");
    if (reason === "invalid config") {
      // The old relay can kill a child before its exit event if IPC closes first.
      assert.ok(exit.code === 1 || exit.signal === "SIGKILL");
      assert.match(next.stderr(), /config|JSON/);
      assert.doesNotMatch(next.stderr(), /unknown flag/);
    } else assert.deepEqual(exit, { code: reason === "early exit" ? 23 : 0, signal: null });
    assert.deepEqual(relay.record(), owner);
    assert.equal((await readFile(relay.control, "utf8")) === control, true);
    await checkReply(relay.port);
  });
}

test("TP-153: a stream that the child admits before abort ends before the child exits", async (t) => {
  const fake = await upstream(t);
  const relay = await handoverFixture(t, { home: await scratchHome(t), config: fake.config, holdCommit: true });
  const next = await relay.start();
  await bounded(relay.ready, "child never offered readiness");
  // Close the old copy for this test. This selects the child without a load-balance assumption.
  // The fixture still retains the old records and can abort the attempt.
  relay.stopOldAdmission();
  const stream = await get(relay.port, "/held");
  const fullBody = bodyOf(stream);
  void fullBody.catch(() => {});
  const stopped = deferred<void>();
  relay.old.stop(stopped.resolve);
  await bounded(relay.restored, "old relay did not abort");
  const refusal = (async () => {
    for (let i = 0; i < 20; i++) {
      try { await bodyOf(await get(relay.port)); }
      catch (cause) {
        assert.ok(cause instanceof Error && "code" in cause);
        if (cause.code === "ECONNREFUSED") return;
        // A probe accepted just before listener close can see ECONNRESET or EPIPE.
        assert.ok(cause.code === "ECONNRESET" || cause.code === "EPIPE", `Unexpected probe error: ${cause.code}`);
      }
      await delay(10);
    }
    assert.fail("child still accepts new connections after abort");
  })();
  await bounded(refusal, "child did not stop admission after abort");
  assert.equal(next.child.exitCode, null);
  // A stop must not use the default signal action while the child drains after abort.
  assert.equal(next.child.kill("SIGTERM"), true);
  (await fake.stream).end(last);
  assert.equal(await fullBody, first + last);
  assert.deepEqual(await bounded(next.exited, "child did not exit after its last connection"), { code: 0, signal: null });
  await bounded(stopped.promise, "old stop did not wait for the child");
  assert.equal(relay.record().pid, process.pid);
});

test("TP-157: SIGTERM waits for the real replacement to abort before the old relay stops", async (t) => {
  const fake = await upstream(t);
  const old = await liveRelayPair(t, fake.config, "before commit");
  await old.restart();
  await old.waitFor("replacement listening");

  assert.equal(old.child.kill("SIGTERM"), true);
  await until(() => old.events.has("old SIGTERM received") || /event=shutting_down\b/.test(old.stderr()),
    "old relay did not receive SIGTERM");
  assert.doesNotMatch(old.stderr(), /event=shutting_down\b/);
  await old.waitFor("replacement abort held");
  assert.deepEqual(readRelayRecordForOwner(old.port, old.home), { ok: true, value: old.owner });
  await checkReply(old.port);

  old.command("release");
  assert.deepEqual(await bounded(old.replacementExited, "replacement did not abort"), { code: 0, signal: null });
  assert.deepEqual(await bounded(old.exited, "old relay did not stop after abort"), { code: 0, signal: null });
  assert.match(old.stderr(), /event=relay_stopped\b[^\n]*\bsignal=SIGTERM\b/);
  assert.deepEqual(readRelayRecordForOwner(old.port, old.home), { ok: true, value: undefined });
});

test("TP-158: SIGTERM after commit leaves the old relay's open stream in the drain", async (t) => {
  const fake = await upstream(t);
  const old = await liveRelayPair(t, fake.config, "after commit");
  const body = bodyOf(await get(old.port, "/held"));
  void body.catch(() => {});
  await old.restart();
  await until(() => {
    const record = readRelayRecordForOwner(old.port, old.home);
    return record.ok && record.value !== undefined && record.value.pid !== old.owner.pid;
  }, "replacement did not take ownership");
  await checkReply(old.port);

  assert.equal(old.child.kill("SIGTERM"), true);
  await until(() => old.events.has("old SIGTERM received") || /event=shutting_down\b/.test(old.stderr()),
    "old relay did not receive SIGTERM");
  assert.doesNotMatch(old.stderr(), /event=shutting_down\b/);
  old.command("stop replacement");
  assert.deepEqual(await bounded(old.replacementExited, "replacement did not stop"), { code: 0, signal: null });
  (await bounded(fake.stream, "upstream did not start the old stream")).end(last);

  assert.equal(await body, first + last);
  assert.deepEqual(await bounded(old.exited, "old relay did not exit after drain"), { code: 0, signal: null });
  assert.doesNotMatch(old.stderr(), /event=relay_stopped\b[^\n]*\bsignal=SIGTERM\b/);
});

test("the real replacement delivers a SIGTERM from before commit at activation", async (t) => {
  const fake = await upstream(t);
  const old = await liveRelayPair(t, fake.config, "before commit");
  const held = bodyOf(await get(old.port, "/held"));
  void held.catch(() => {});
  await old.restart();
  await old.waitFor("replacement listening");

  old.command("stop replacement");
  const bootLog = join(relayFolder(old.port, old.home), BOOT_LOG_NAME);
  let earlyExit: unknown;
  void old.replacementExited.then((exit) => { earlyExit = exit; });
  await until(() => earlyExit !== undefined || readFileSync(bootLog, "utf8").includes("fixture: SIGTERM received"),
    "replacement did not receive SIGTERM");
  assert.equal(earlyExit, undefined, "SIGTERM must not terminate the replacement before activation");
  assert.deepEqual(readRelayRecordForOwner(old.port, old.home), { ok: true, value: old.owner });

  old.command("release");
  assert.deepEqual(await bounded(old.replacementExited, "replacement did not act on queued SIGTERM"), { code: 0, signal: null });
  assert.doesNotMatch(await readFile(bootLog, "utf8"), /subswitch ready/);
  const log = await readFile(join(relayFolder(old.port, old.home), "relay.log"), "utf8");
  assert.match(log, /event=relay_stopped\b[^\n]*\bsignal=SIGTERM\b/);
  assert.deepEqual(readRelayRecordForOwner(old.port, old.home), { ok: true, value: undefined });
  (await bounded(fake.stream, "upstream did not start the old stream")).end(last);
  assert.equal(await held, first + last);
  assert.deepEqual(await bounded(old.exited, "old relay did not finish drain"), { code: 0, signal: null });
});

test("SIGUSR2 logs a refusal when the relay could not publish its record", async (t) => {
  const fake = await upstream(t);
  const home = await scratchHome(t);
  const { port, release } = await reserveTestPort();
  const folder = relayFolder(port, home);
  await mkdir(join(folder, ".."), { recursive: true, mode: 0o700 });
  await writeFile(folder, "", { mode: 0o600 });
  await writeFile(join(home, "subswitch.config.json"), JSON.stringify(fake.config), { mode: 0o600 });
  const relay = launch(t, home, cli, ["serve", "--port", String(port)], false, { mode: "foreground" });
  t.after(release);
  await until(() => relay.stderr().includes("subswitch ready"), "relay did not start without a record");
  assert.match(relay.stderr(), /relay record unavailable/);

  assert.equal(relay.child.kill("SIGUSR2"), true);
  await until(() => /event=handover_refused\b/.test(relay.stderr()), "no handover refusal log");
  await checkReply(port);
  assert.equal(relay.child.kill("SIGTERM"), true);
  assert.deepEqual(await bounded(relay.exited, "relay did not stop"), { code: 0, signal: null });
});
