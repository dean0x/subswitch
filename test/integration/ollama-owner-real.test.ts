import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLsofRunner, linuxOwnerSource, parseProcOwnerRows, proveOllamaOwner } from "../../src/ollama-owner.js";
import type { OllamaOwnerConnection } from "../../src/ollama-owner.js";
import { reserveTestPort } from "../helpers/test-port.js";

const supported = process.platform === "darwin" || process.platform === "linux";
const PROOF_TRIES = 5;
const CHILD = `
  const net = require('node:net');
  const server = net.createServer();
  server.once('connection', () => process.send('accepted'));
  process.once('message', () => {
    server.close();
    setImmediate(() => process.send('released'));
  });
  server.listen(Number(process.argv[2]), process.argv[1], () => process.send('listening'));
`;

/** A parallel test can listen on the same port number at another loopback address. The proof refuses that, so reserve the number. */
async function startServer(t: TestContext, host: string) {
  const { port, release } = await reserveTestPort();
  t.after(release);
  const child = spawn(process.execPath, ["-e", CHILD, host, String(port)], { stdio: ["ignore", "ignore", "ignore", "ipc"], env: {} });
  t.after(() => stopChild(child));
  const [message] = await once(child, "message", { signal: AbortSignal.timeout(5_000) });
  assert.equal(message, "listening");
  return { child, port };
}

async function withFixture(t: TestContext, host: string, family: 4 | 6, localAddress?: string) {
  const { child, port } = await startServer(t, host);
  const socket = connect({ host: host === "0.0.0.0" ? "127.0.0.1" : host, port, family, localAddress });
  t.after(() => { socket.destroy(); });
  const wait = { signal: AbortSignal.timeout(5_000) };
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
  const closed = once(child, "exit", { signal: AbortSignal.timeout(5_000) });
  child.kill("SIGKILL");
  await closed;
}

const runLsof = createLsofRunner(execFile);

function proveOnce(connection: OllamaOwnerConnection) {
  return proveOllamaOwner(connection, { deadline: Date.now() + 5_000, signal: AbortSignal.timeout(5_000) }, {
    platform: process.platform, uid: process.getuid?.(), runLsof,
  });
}

/**
 * On Linux, other processes and connections that end during a proof can give owner_unverified.
 * Parallel test files cause this. Only that reply permits a new try, so a wrong proof still fails at once.
 */
async function proveFixture(connection: OllamaOwnerConnection) {
  let proof = await proveOnce(connection);
  for (let tries = 1; tries < PROOF_TRIES && !proof.ok && proof.error === "owner_unverified"; tries++) proof = await proveOnce(connection);
  return proof;
}

test("real IPv4 and IPv6 connections prove the child pid, not the same-user client pid", { skip: !supported, timeout: 12_000 }, async (t) => {
  assert.equal(typeof proveOllamaOwner, "function");
  const [v4, v6] = await Promise.all([withFixture(t, "127.0.0.1", 4), withFixture(t, "::1", 6)]);
  for (const { connection, pid } of [v4, v6]) {
    assert.deepEqual(await proveFixture(connection), { ok: true, value: { pid } });
  }
});

test("a real connection between distinct IPv4 loopback addresses proves the child pid", {
  skip: process.platform !== "linux" && "Only Linux has the full IPv4 loopback range by default",
  timeout: 12_000,
}, async (t) => {
  const { connection, pid } = await withFixture(t, "127.0.0.2", 4, "127.0.0.3");
  assert.equal(connection.server.host, "127.0.0.2");
  assert.equal(connection.client.host, "127.0.0.3");
  assert.deepEqual(await proveFixture(connection), { ok: true, value: { pid } });
});

test("a real connection is not evidence before the server accepts it, and the proof waits for the accept", {
  skip: process.platform !== "linux" && "Only Linux shows a connection before its accept",
  timeout: 6_000,
}, async (t) => {
  const { child, port } = await startServer(t, "127.0.0.1");
  assert.ok(child.pid);
  // The kernel completes the connection for a stopped process, but the process can not accept it.
  child.kill("SIGSTOP");
  for (let read = 0; read < 50; read++) {
    if (/\) T /.test(await linuxOwnerSource.text(`/proc/${child.pid}/stat`, 4_096, t.signal))) break;
    await delay(10);
  }
  const socket = connect({ host: "127.0.0.1", port });
  t.after(() => { socket.destroy(); });
  await once(socket, "connect", { signal: AbortSignal.timeout(5_000) });
  assert.ok(socket.localPort);
  const connection: OllamaOwnerConnection = {
    client: { host: "127.0.0.1", port: socket.localPort, family: 4 }, server: { host: "127.0.0.1", port, family: 4 },
  };
  const table = parseProcOwnerRows(await linuxOwnerSource.text("/proc/net/tcp", 8 * 1024 * 1024, t.signal), 4, port);
  assert.ok(table.ok);
  const pending = table.value.find((row) => row.remote?.port === socket.localPort);
  t.diagnostic(`row before the accept: uid ${pending?.uid}, inode ${pending?.inode}; relay uid ${process.getuid?.()}`);
  assert.equal(pending?.inode, "0");
  assert.deepEqual(await proveOnce(connection), { ok: false, error: "owner_unverified" });
  const proof = proveOnce(connection);
  await delay(40);
  child.kill("SIGCONT");
  assert.deepEqual(await proof, { ok: true, value: { pid: child.pid } });
});

test("a real wildcard listener is exposed even if the connection uses loopback", { skip: !supported, timeout: 12_000 }, async (t) => {
  const { connection } = await withFixture(t, "0.0.0.0", 4);
  assert.deepEqual(await proveFixture(connection), { ok: false, error: "listener_exposed" });
});

test("a real listener replaced by a second same-user process does not prove the old connection", { skip: !supported, timeout: 12_000 }, async (t) => {
  const { child, connection } = await withFixture(t, "127.0.0.1", 4);
  const wait = { signal: AbortSignal.timeout(5_000) };
  const released = once(child, "message", wait);
  child.send("release");
  const [message] = await released;
  assert.equal(message, "released");
  const replacement = createServer().listen(connection.server.port, connection.server.host);
  t.after(() => { replacement.close(); });
  await once(replacement, "listening", wait);
  assert.deepEqual(await proveFixture(connection), { ok: false, error: "owner_refused" });
});
