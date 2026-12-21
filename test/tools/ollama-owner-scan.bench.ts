// Measure parallel Linux owner proofs of good servers. It prints one row for each case.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readlinkSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { availableParallelism } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { linuxOwnerSource, proveOllamaOwner } from "../../src/ollama-owner.js";
import type { LinuxOwnerSource, OllamaOwnerConnection } from "../../src/ollama-owner.js";

const LEVELS = [0, 5_000, 10_000, 20_000, 40_000, 60_000];
const PARALLEL = [1, 4, 8];
const REPEATS = 5;
const FDS_PER_CHILD = 2_000;
const IDLE_PROCESSES = 300;
const SERVER = `
  const server = require("node:net").createServer(() => {});
  server.listen(0, "127.0.0.1", () => process.send(server.address().port));
`;
const HOLDER = `
  const fs = require("node:fs");
  for (let i = 0; i < Number(process.argv[1]); i++) fs.openSync("/dev/null");
  process.send("ready");
  setInterval(() => {}, 60_000);
`;

async function smallRead(path: string, cap: number, signal: AbortSignal): Promise<string> {
  const file = await open(path, "r");
  try {
    let bytes = Buffer.allocUnsafe(Math.min(cap + 1, 16 * 1024));
    let used = 0;
    for (let read = 0; read <= cap && used <= cap; read++) {
      signal.throwIfAborted();
      if (used === bytes.length) {
        const next = Buffer.allocUnsafe(Math.min(cap + 1, bytes.length * 2));
        bytes.copy(next, 0, 0, used);
        bytes = next;
      }
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, null);
      if (bytesRead === 0) return bytes.toString("latin1", 0, used);
      used += bytesRead;
    }
    return "";
  } finally {
    await file.close();
  }
}

const sources: Readonly<Record<string, LinuxOwnerSource>> = {
  current: linuxOwnerSource,
  smallRead: { ...linuxOwnerSource, text: smallRead },
  smallReadSyncLink: { ...linuxOwnerSource, text: smallRead, link: async (path) => readlinkSync(path) },
};

const children: ChildProcess[] = [];
async function start(script: string, argument: string): Promise<{ readonly child: ChildProcess; readonly message: unknown }> {
  const child = spawn(process.execPath, ["-e", script, argument], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  children.push(child);
  const [message] = await once(child, "message", { signal: AbortSignal.timeout(20_000) });
  return { child, message };
}

async function census() {
  let processes = 0;
  let readable = 0;
  let descriptors = 0;
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    processes++;
    try {
      descriptors += (await readdir(`/proc/${pid}/fd`)).length;
      readable++;
    } catch { /* The process ended or its folder is not readable. */ }
  }
  return `processes=${processes} readable=${readable} descriptors=${descriptors}`;
}

async function main() {
  const { child, message: port } = await start(SERVER, "");
  if (typeof port !== "number" || child.pid === undefined) throw new Error("No server port");
  const sockets: Socket[] = [];
  const connections: OllamaOwnerConnection[] = [];
  for (let i = 0; i < Math.max(...PARALLEL); i++) {
    const socket = connect({ host: "127.0.0.1", port });
    await once(socket, "connect");
    sockets.push(socket);
    connections.push({
      client: { host: "127.0.0.1", port: socket.localPort ?? 0, family: 4 }, server: { host: "127.0.0.1", port, family: 4 },
    });
  }
  for (let i = 0; i < IDLE_PROCESSES; i++) children.push(spawn("/bin/sleep", ["900"], { stdio: "ignore" }));
  console.log(`owner-scan: node=${process.version} cpus=${availableParallelism()}`);
  let held = 0;
  for (const level of LEVELS) {
    for (; held < level; held += FDS_PER_CHILD) await start(HOLDER, String(Math.min(FDS_PER_CHILD, level - held)));
    held = level;
    console.log(`owner-scan: added=${level} ${await census()}`);
    for (const [name, proc] of Object.entries(sources)) {
      for (const parallel of PARALLEL) {
        const times: number[] = [];
        const refusals = new Map<string, number>();
        const loop = monitorEventLoopDelay({ resolution: 1 });
        loop.enable();
        for (let repeat = 0; repeat < REPEATS; repeat++) {
          await Promise.all(connections.slice(0, parallel).map(async (connection) => {
            const began = performance.now();
            const proof = await proveOllamaOwner(connection, { deadline: Date.now() + 60_000, signal: new AbortController().signal }, {
              platform: "linux", uid: process.getuid?.(), proc,
            });
            times.push(performance.now() - began);
            const outcome = proof.ok ? (proof.value.pid === child.pid ? "ok" : "wrong pid") : proof.error;
            refusals.set(outcome, (refusals.get(outcome) ?? 0) + 1);
          }));
        }
        loop.disable();
        times.sort((a, b) => a - b);
        const outcomes = [...refusals].map(([outcome, count]) => `${outcome}:${count}`).join(",");
        console.log(`owner-scan: added=${level} source=${name} parallel=${parallel} median=${Math.round(times[times.length >> 1] ?? 0)}ms ` +
          `max=${Math.round(times.at(-1) ?? 0)}ms loopMax=${Math.round(loop.max / 1e6)}ms ${outcomes}`);
      }
    }
  }
  for (const socket of sockets) socket.destroy();
}

if (process.platform === "linux") {
  try {
    await main();
  } finally {
    for (const child of children) child.kill("SIGKILL");
  }
}
