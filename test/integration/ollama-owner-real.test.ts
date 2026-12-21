import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { linuxOwnerSource, proveOllamaOwner } from "../../src/ollama-owner.js";
import type { OllamaOwnerConnection, OllamaOwnerDeps } from "../../src/ollama-owner.js";

const supported = process.platform === "darwin" || process.platform === "linux";
const CHILD = `
  const net = require('node:net');
  const server = net.createServer();
  server.once('connection', () => process.send('accepted'));
  process.once('message', () => {
    server.close();
    setImmediate(() => process.send('released'));
  });
  server.listen(0, process.argv[1], () => process.send(server.address().port));
`;

async function withFixture(t: TestContext, host: string, family: 4 | 6) {
  const child = spawn(process.execPath, ["-e", CHILD, host], { stdio: ["ignore", "ignore", "ignore", "ipc"], env: {} });
  t.after(() => stopChild(child));
  const [port] = await once(child, "message", { signal: AbortSignal.timeout(1_200) });
  assert.ok(typeof port === "number");
  const address = family === 4 ? { host: "127.0.0.1", family } as const : { host: "::1", family } as const;
  const socket = connect({ host: address.host, port, family });
  t.after(() => { socket.destroy(); });
  const wait = { signal: AbortSignal.timeout(1_200) };
  const [, [message]] = await Promise.all([once(socket, "connect", wait), once(child, "message", wait)]);
  assert.equal(message, "accepted");
  assert.ok(socket.localPort);
  assert.ok(child.pid);
  const connection: OllamaOwnerConnection = { client: { ...address, port: socket.localPort }, server: { ...address, port } };
  return { connection, pid: child.pid, child };
}

async function stopChild(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit", { signal: AbortSignal.timeout(1_200) });
  child.kill("SIGKILL");
  await closed;
}

function fixtureProc(pid: number): OllamaOwnerDeps | undefined {
  if (process.platform !== "linux") return undefined;
  // Give the proof a complete view of the fixture's processes. The CI user cannot
  // inspect unrelated privileged processes in the runner's global /proc view.
  return { platform: "linux", uid: process.getuid?.(), proc: {
    ...linuxOwnerSource,
    async *entries(path) {
      if (path === "/proc") yield* [String(process.pid), String(pid)];
      else yield* linuxOwnerSource.entries(path);
    },
  } };
}

function proveFixture(connection: OllamaOwnerConnection, pid: number) {
  return proveOllamaOwner(connection, { deadline: Date.now() + 1_800, signal: AbortSignal.timeout(1_800) }, fixtureProc(pid));
}

test("real IPv4 and IPv6 connections prove the child pid, not the same-user client pid", { skip: !supported, timeout: 4_000 }, async (t) => {
  assert.equal(typeof proveOllamaOwner, "function");
  const [v4, v6] = await Promise.all([withFixture(t, "127.0.0.1", 4), withFixture(t, "::1", 6)]);
  for (const { connection, pid } of [v4, v6]) {
    assert.deepEqual(await proveFixture(connection, pid), { ok: true, value: { pid } });
  }
});

test("a real wildcard listener is exposed even if the connection uses loopback", { skip: !supported, timeout: 4_000 }, async (t) => {
  const { connection, pid } = await withFixture(t, "0.0.0.0", 4);
  assert.deepEqual(await proveFixture(connection, pid), { ok: false, error: "listener_exposed" });
});

test("a real listener replaced by a second same-user process does not prove the old connection", { skip: !supported, timeout: 4_000 }, async (t) => {
  const { child, connection, pid } = await withFixture(t, "127.0.0.1", 4);
  const wait = { signal: AbortSignal.timeout(800) };
  const released = once(child, "message", wait);
  child.send("release");
  const [message] = await released;
  assert.equal(message, "released");
  const replacement = createServer().listen(connection.server.port, connection.server.host);
  t.after(() => { replacement.close(); });
  await once(replacement, "listening", wait);
  assert.deepEqual(await proveFixture(connection, pid), { ok: false, error: "owner_refused" });
});
