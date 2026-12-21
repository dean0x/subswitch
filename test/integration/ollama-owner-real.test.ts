import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createLsofRunner, proveOllamaOwner } from "../../src/ollama-owner.js";
import type { OllamaOwnerConnection } from "../../src/ollama-owner.js";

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

async function withFixture(t: TestContext, host: string, family: 4 | 6, localAddress?: string) {
  const child = spawn(process.execPath, ["-e", CHILD, host], { stdio: ["ignore", "ignore", "ignore", "ipc"], env: {} });
  t.after(() => stopChild(child));
  const [port] = await once(child, "message", { signal: AbortSignal.timeout(1_200) });
  assert.ok(typeof port === "number");
  const socket = connect({ host: host === "0.0.0.0" ? "127.0.0.1" : host, port, family, localAddress });
  t.after(() => { socket.destroy(); });
  const wait = { signal: AbortSignal.timeout(1_200) };
  const [, [message]] = await Promise.all([once(socket, "connect", wait), once(child, "message", wait)]);
  assert.equal(message, "accepted");
  const { localAddress: clientHost, localPort: clientPort, remoteAddress: serverHost } = socket;
  assert.ok(clientHost && clientPort && serverHost);
  assert.ok(child.pid);
  let connection: OllamaOwnerConnection;
  if (family === 6) {
    assert.ok(clientHost === "::1" && serverHost === "::1");
    connection = { client: { host: clientHost, port: clientPort, family }, server: { host: serverHost, port, family } };
  } else {
    connection = { client: { host: clientHost, port: clientPort, family }, server: { host: serverHost, port, family } };
  }
  return { connection, pid: child.pid, child };
}

async function stopChild(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, "exit", { signal: AbortSignal.timeout(1_200) });
  child.kill("SIGKILL");
  await closed;
}

const runLsof = createLsofRunner(execFile);

function proveFixture(connection: OllamaOwnerConnection) {
  return proveOllamaOwner(connection, { deadline: Date.now() + 1_800, signal: AbortSignal.timeout(1_800) }, {
    platform: process.platform, uid: process.getuid?.(), runLsof,
  });
}

test("real IPv4 and IPv6 connections prove the child pid, not the same-user client pid", { skip: !supported, timeout: 4_000 }, async (t) => {
  assert.equal(typeof proveOllamaOwner, "function");
  const [v4, v6] = await Promise.all([withFixture(t, "127.0.0.1", 4), withFixture(t, "::1", 6)]);
  for (const { connection, pid } of [v4, v6]) {
    assert.deepEqual(await proveFixture(connection), { ok: true, value: { pid } });
  }
});

test("a real connection between distinct IPv4 loopback addresses proves the child pid", {
  skip: process.platform !== "linux" && "Only Linux has the full IPv4 loopback range by default",
  timeout: 4_000,
}, async (t) => {
  const { connection, pid } = await withFixture(t, "127.0.0.2", 4, "127.0.0.3");
  assert.equal(connection.server.host, "127.0.0.2");
  assert.equal(connection.client.host, "127.0.0.3");
  assert.deepEqual(await proveFixture(connection), { ok: true, value: { pid } });
});

test("a real wildcard listener is exposed even if the connection uses loopback", { skip: !supported, timeout: 4_000 }, async (t) => {
  const { connection } = await withFixture(t, "0.0.0.0", 4);
  assert.deepEqual(await proveFixture(connection), { ok: false, error: "listener_exposed" });
});

test("a real listener replaced by a second same-user process does not prove the old connection", { skip: !supported, timeout: 4_000 }, async (t) => {
  const { child, connection } = await withFixture(t, "127.0.0.1", 4);
  const wait = { signal: AbortSignal.timeout(800) };
  const released = once(child, "message", wait);
  child.send("release");
  const [message] = await released;
  assert.equal(message, "released");
  const replacement = createServer().listen(connection.server.port, connection.server.host);
  t.after(() => { replacement.close(); });
  await once(replacement, "listening", wait);
  assert.deepEqual(await proveFixture(connection), { ok: false, error: "owner_refused" });
});
