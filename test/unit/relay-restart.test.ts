import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { relayFolder, type RelayRecord } from "../../src/relay-record.js";
import { restartRelay, type RestartRelayDeps } from "../../src/relay-restart.js";
import { CLI_ENTRY, cliChildFolders } from "../helpers/cli-child.js";

const port = 23125;
const caller = 24681;
const version = "2.0.0";
const old = { schemaVersion: 1, port, pid: 24680, nonce: "ab".repeat(16), version: "1.0.0",
  startedAt: "2026-12-12T00:00:00.000Z", managedBy: "none" } as const;
const next = { ...old, pid: 24682, nonce: "cd".repeat(16), version } as const;
const health = (owner: Pick<RelayRecord, "pid" | "nonce" | "version">) => ({
  name: "subswitch", pid: owner.pid, nonce: owner.nonce, version: owner.version, handover: 1,
});

async function fixture(t: TestContext) {
  const { home } = await cliChildFolders();
  t.after(() => rm(home, { recursive: true, force: true }));
  const folder = relayFolder(port, home);
  const path = join(folder, "handover-request.json");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const record = (owner: object) => writeFile(join(folder, "relay.json"), JSON.stringify(owner), { mode: 0o600 });
  const signals: number[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  let elapsed = 0;
  const deps: RestartRelayDeps = {
    home, port: String(port), pid: caller, version, execPath: process.execPath, entry: CLI_ENTRY,
    kill(pid, signal) { if (signal === "SIGUSR2") signals.push(pid); return true; },
    requestHealth: async () => Response.json(health(old)),
    clock: { now: () => Date.parse(old.startedAt), monotonic: () => elapsed },
    sleep: async (ms) => { elapsed += ms; },
    loadConfig: () => ({ ok: true, value: { config: { port } } }),
    out: (line) => stdout.push(line), errOut: (line) => stderr.push(line),
  };
  return { home, path, record, signals, stdout, stderr, elapsed: () => elapsed,
    bootLog: (content: string) => writeFile(join(folder, "boot.log"), content, { mode: 0o600 }),
    run: (overrides: Partial<RestartRelayDeps> = {}) => restartRelay({ ...deps, ...overrides }) };
}

for (const [name, handover, code] of [["missing", undefined, 3], ["malformed", "1", 4]] as const) {
  test(`restart refuses ${name} handover capability without a request or signal`, async (t) => {
    const f = await fixture(t);
    await f.record(old);
    assert.equal(await f.run({ requestHealth: async () => Response.json({ ...health(old), handover }) }), code);
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(f.signals, []);
    assert.deepEqual(f.stdout, []);
    if (code === 3) assert.match(f.stderr.join("\n"), /restart when no session is busy/i);
  });
}

for (const [name, owner, reply] of [
  ["none", undefined, undefined],
  ["legacy", undefined, { name: "subswitch", version: old.version }],
  ["foreign", undefined, { name: "other" }],
  ["unverified", old, health(next)],
  ["version mismatch", old, { ...health(old), version }],
  ["launchd", { ...old, managedBy: "launchd" }, health(old)],
] as const) {
  test(`restart refuses ${name} without a request or signal`, async (t) => {
    const f = await fixture(t);
    if (owner !== undefined) await f.record(owner);
    const code = await f.run({ requestHealth: async () => {
      if (reply === undefined) throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      return Response.json(reply);
    } });
    assert.equal(code, 4);
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(f.signals, []);
    assert.deepEqual(f.stdout, []);
  });
}

for (const [name, record, reply] of [
  ["identity", next, health(next)],
  ["manager", { ...old, managedBy: "launchd" }, health(old)],
  ["start time", { ...old, startedAt: "2026-12-12T00:00:01.000Z" }, health(old)],
  ["capability", old, { ...health(old), handover: undefined }],
] as const) {
  test(`restart removes its request and sends no signal after the relay changes ${name}`, async (t) => {
    const f = await fixture(t);
    await f.record(old);
    assert.equal(await f.run({ label: "test.1", requestHealth: async () => {
      if (!existsSync(f.path)) return Response.json(health(old));
      const request: unknown = JSON.parse(await readFile(f.path, "utf8"));
      assert.ok(request !== null && typeof request === "object" && "label" in request);
      assert.equal(request.label, "test.1");
      await f.record(record);
      return Response.json(reply);
    } }), 4);
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(f.signals, []);
    assert.match(f.stderr.join("\n"), /changed before restart/);
  });
}

for (const [name, fault, code] of [
  ["returns false", () => false, 4],
  ["throws ESRCH", () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); }, 4],
  ["throws EPERM", () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); }, 1],
] as const) {
  test(`restart removes its request and exits ${code} when SIGUSR2 ${name}`, async (t) => {
    const f = await fixture(t);
    await f.record(old);
    const tail = "subswitch: test boot failure";
    await f.bootLog(`subswitch: earlier error\n${tail}\n`);
    let requestAtSignal = false;
    const kill: RestartRelayDeps["kill"] = (_pid, signal) => {
      if (signal === 0) return true;
      requestAtSignal = existsSync(f.path);
      return fault();
    };

    assert.equal(await f.run({ kill }), code);
    assert.equal(requestAtSignal, true);
    assert.equal(existsSync(f.path), false);
    assert.deepEqual(f.stdout, []);
    if (code === 1) {
      assert.equal(f.stderr.at(-1), tail);
      assert.doesNotMatch(f.stderr.join("\n"), /earlier error/);
    }
  });
}

test("restart exits 1 without a request or signal when the entry is missing", async (t) => {
  const f = await fixture(t);
  await f.record(old);

  assert.equal(await f.run({ entry: undefined }), 1);
  assert.match(f.stderr.join("\n"), /could not prepare the restart request/);
  assert.equal(existsSync(f.path), false);
  assert.deepEqual(f.signals, []);
  assert.deepEqual(f.stdout, []);
});

test("restart exits 1 without a request or signal when the entry is group-writable", async (t) => {
  const f = await fixture(t);
  await f.record(old);
  const entry = join(f.home, "entry.js");
  await writeFile(entry, "");
  await chmod(entry, 0o620);

  assert.equal(await f.run({ entry }), 1);
  assert.match(f.stderr.join("\n"), /could not write the restart request/);
  assert.equal(existsSync(f.path), false);
  assert.deepEqual(f.signals, []);
  assert.deepEqual(f.stdout, []);
});

test("restart exits 1 without a signal when a directory blocks the request write", async (t) => {
  const f = await fixture(t);
  await f.record(old);
  await mkdir(f.path, { mode: 0o700 });

  assert.equal(await f.run(), 1);
  assert.match(f.stderr.join("\n"), /could not write the restart request/);
  assert.equal((await stat(f.path)).isDirectory(), true);
  assert.deepEqual(f.signals, []);
  assert.deepEqual(f.stdout, []);
});

test("restart leaves a replacement request alone and sends no signal", async (t) => {
  const f = await fixture(t);
  await f.record(old);
  assert.equal(await f.run({ label: "first", requestHealth: async () => {
    if (existsSync(f.path)) {
      const text = await readFile(f.path, "utf8");
      await writeFile(f.path, text.replace('"first"', '"second"'));
    }
    return Response.json(health(old));
  } }), 4);
  assert.deepEqual(f.signals, []);
  assert.match(await readFile(f.path, "utf8"), /"second"/);
});

test("restart prints one JSON result and a second call does not request another handover", async (t) => {
  const f = await fixture(t);
  await f.record(old);
  const requestHealth: RestartRelayDeps["requestHealth"] = async () => Response.json(health(f.signals.length ? next : old));
  assert.equal(await f.run({ requestHealth, sleep: async () => { await f.record(next); } }), 0);
  assert.equal(await f.run({ requestHealth }), 0);
  assert.equal(existsSync(f.path), false);
  assert.deepEqual(f.signals, [old.pid]);
  assert.deepEqual(f.stdout.map((line) => JSON.parse(line)), [
    { result: "done", pid: next.pid, version, previousPid: old.pid, previousVersion: old.version },
    { result: "already_current", pid: next.pid, version, previousPid: next.pid, previousVersion: version },
  ]);
});

for (const [name, record, reply] of [
  ["wrong health version", next, { ...health(next), version: old.version }],
  ["wrong record version", { ...next, version: old.version }, health(next)],
  ["unchanged nonce", { ...next, nonce: old.nonce }, health({ ...next, nonce: old.nonce })],
  ["unchanged pid", { ...next, pid: old.pid }, health({ ...next, pid: old.pid })],
  ["mismatched identity", next, { ...health(next), nonce: old.nonce }],
] as const) {
  test(`restart waits at most 35 seconds and reports the boot log tail for ${name}`, async (t) => {
    const f = await fixture(t);
    await f.record(old);
    await f.bootLog("subswitch: earlier error\nsubswitch: test boot failure\n");
    assert.equal(await f.run({ requestHealth: async () => {
      if (f.signals.length === 0) return Response.json(health(old));
      if (f.elapsed() === 200) await f.record(record);
      return Response.json(reply);
    } }), 1);
    assert.equal(f.elapsed(), 35_000);
    assert.deepEqual(f.signals, [old.pid]);
    assert.deepEqual(f.stdout, []);
    assert.match(f.stderr.join("\n"), /subswitch: test boot failure/);
    assert.doesNotMatch(f.stderr.join("\n"), /earlier error/);
    assert.equal(existsSync(f.path), false);
  });
}

test("restart refuses invalid input without a probe, request or signal", async (t) => {
  const f = await fixture(t);
  await f.record(old);
  const requestHealth = t.mock.fn(async () => Response.json(health(old)));
  for (const args of [{ label: "invalid label" }, { port: "0" }]) {
    assert.equal(await f.run({ ...args, requestHealth }), 1);
  }
  assert.equal(requestHealth.mock.callCount(), 0);
  assert.equal(existsSync(f.path), false);
  assert.deepEqual(f.signals, []);
});
