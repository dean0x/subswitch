import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createLsofRunner, linuxOwnerSource, proveOllamaOwner } from "../../src/ollama-owner.js";
import type { LinuxOwnerSource, OllamaOwnerConnection } from "../../src/ollama-owner.js";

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

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "unknown";
}

async function describeProcess(pid: string): Promise<string> {
  try {
    const status = await linuxOwnerSource.text(`/proc/${pid}/status`, 65_536, AbortSignal.timeout(500));
    return status.split("\n").filter((line) => /^(?:Name|State|PPid|Uid):/.test(line)).join(" ").replaceAll("\t", " ");
  } catch (error) {
    return `status ${errorCode(error)}`;
  }
}

/** Record why a real Linux scan stops: failed reads and changes in the process list. */
function tracedSource(notes: string[]): LinuxOwnerSource {
  let listed: ReadonlySet<string> | undefined;
  return {
    async text(path, cap, signal) {
      try {
        return await linuxOwnerSource.text(path, cap, signal);
      } catch (error) {
        notes.push(`text ${path} ${errorCode(error)}`);
        throw error;
      }
    },
    async *entries(path) {
      const names = new Set<string>();
      try {
        for await (const name of linuxOwnerSource.entries(path)) {
          names.add(name);
          yield name;
        }
      } catch (error) {
        const about = await describeProcess(path.split("/")[2] ?? "");
        const uid = process.getuid?.();
        if (errorCode(error) !== "EACCES" || new RegExp(`Uid:.* ${uid}(?: |$)`).test(about)) {
          notes.push(`entries ${path} ${errorCode(error)} [${about}]`);
        }
        throw error;
      }
      if (path !== "/proc") return;
      const before = listed;
      listed = names;
      if (before === undefined) return;
      const added = [...names].filter((name) => !before.has(name));
      const removed = [...before].filter((name) => !names.has(name));
      notes.push(`list ${before.size} entries, added ${added.join(",") || "none"}, removed ${removed.join(",") || "none"}`);
    },
    async link(path) {
      try {
        return await linuxOwnerSource.link(path);
      } catch (error) {
        notes.push(`link ${path} ${errorCode(error)} [${await describeProcess(path.split("/")[2] ?? "")}]`);
        throw error;
      }
    },
  };
}

/** The scan stops at the first failure. List every process that this user cannot inspect. */
async function surveyProcesses(notes: string[]): Promise<void> {
  const source = tracedSource(notes);
  const pids: string[] = [];
  for await (const name of linuxOwnerSource.entries("/proc")) {
    if (/^\d+$/.test(name) && pids.length < 4_096) pids.push(name);
  }
  notes.push(`survey ${pids.length} processes`);
  for (const pid of pids) {
    try {
      for await (const _ of source.entries(`/proc/${pid}/fd`)) break;
    } catch {
      // The traced source has recorded the relevant failure.
    }
  }
}

async function proveFixture(t: TestContext, connection: OllamaOwnerConnection) {
  const notes: string[] = [];
  const started = performance.now();
  const result = await proveOllamaOwner(connection, { deadline: Date.now() + 1_800, signal: AbortSignal.timeout(1_800) }, {
    platform: process.platform, uid: process.getuid?.(), runLsof, proc: tracedSource(notes),
  });
  if (process.platform === "linux" && !result.ok && result.error === "owner_unverified") {
    notes.push(`proof took ${Math.round(performance.now() - started)} ms`);
    await surveyProcesses(notes);
    for (const note of notes) t.diagnostic(`owner scan: ${note}`);
  }
  return result;
}

test("real IPv4 and IPv6 connections prove the child pid, not the same-user client pid", { skip: !supported, timeout: 4_000 }, async (t) => {
  assert.equal(typeof proveOllamaOwner, "function");
  const [v4, v6] = await Promise.all([withFixture(t, "127.0.0.1", 4), withFixture(t, "::1", 6)]);
  for (const { connection, pid } of [v4, v6]) {
    assert.deepEqual(await proveFixture(t, connection), { ok: true, value: { pid } });
  }
});

test("a real connection between distinct IPv4 loopback addresses proves the child pid", {
  skip: process.platform !== "linux" && "Only Linux has the full IPv4 loopback range by default",
  timeout: 4_000,
}, async (t) => {
  const { connection, pid } = await withFixture(t, "127.0.0.2", 4, "127.0.0.3");
  assert.equal(connection.server.host, "127.0.0.2");
  assert.equal(connection.client.host, "127.0.0.3");
  assert.deepEqual(await proveFixture(t, connection), { ok: true, value: { pid } });
});

test("a real wildcard listener is exposed even if the connection uses loopback", { skip: !supported, timeout: 4_000 }, async (t) => {
  const { connection } = await withFixture(t, "0.0.0.0", 4);
  assert.deepEqual(await proveFixture(t, connection), { ok: false, error: "listener_exposed" });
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
  assert.deepEqual(await proveFixture(t, connection), { ok: false, error: "owner_refused" });
});
