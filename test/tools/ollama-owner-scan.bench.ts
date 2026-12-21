// Measure parallel Linux owner proofs of good servers. It prints one row for each case.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readlinkSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { availableParallelism } from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { createOllamaOwnerProver, linuxOwnerSource } from "../../src/ollama-owner.js";
import type { LinuxOwnerSource, OllamaOwnerConnection } from "../../src/ollama-owner.js";

const LEVELS = [20_000, 40_000, 60_000];
const PARALLEL = [1, 8, 16];
const REPEATS = 5;
const FDS_PER_CHILD = 2_000;
const IDLE_PROCESSES = 300;
const SERVER = `
  if (process.argv[1]) process.title = process.argv[1];
  const server = require("node:net").createServer(() => {});
  server.listen(0, "127.0.0.1", () => process.send(server.address().port));
`;
const HOLDER = `
  const fs = require("node:fs");
  for (let i = 0; i < Number(process.argv[1]); i++) fs.openSync("/dev/null");
  process.send("ready");
  setInterval(() => {}, 60_000);
`;

const sources: Readonly<Record<string, LinuxOwnerSource>> = {
  current: linuxOwnerSource,
  syncLink: { ...linuxOwnerSource, link: async (path) => readlinkSync(path) },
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

async function startServer(name: string) {
  const { child, message: port } = await start(SERVER, name);
  if (typeof port !== "number" || child.pid === undefined) throw new Error("No server port");
  const connections: OllamaOwnerConnection[] = [];
  const sockets: Socket[] = [];
  for (let i = 0; i < Math.max(...PARALLEL); i++) {
    const socket = connect({ host: "127.0.0.1", port });
    await once(socket, "connect");
    sockets.push(socket);
    connections.push({
      client: { host: "127.0.0.1", port: socket.localPort ?? 0, family: 4 }, server: { host: "127.0.0.1", port, family: 4 },
    });
  }
  const seen = /\((.*)\)/.exec(await readFile(`/proc/${child.pid}/stat`, "utf8"))?.[1];
  return { pid: child.pid, connections, seen, stop: () => { for (const socket of sockets) socket.destroy(); child.kill("SIGKILL"); } };
}

const limits = () => ({ deadline: Date.now() + 60_000, signal: new AbortController().signal });

async function main() {
  for (let i = 0; i < IDLE_PROCESSES; i++) children.push(spawn("/bin/sleep", ["900"], { stdio: "ignore" }));
  console.log(`owner-scan: node=${process.version} cpus=${availableParallelism()}`);
  let held = 0;
  for (const level of LEVELS) {
    for (; held < level; held += FDS_PER_CHILD) await start(HOLDER, String(Math.min(FDS_PER_CHILD, level - held)));
    held = level;
    // The servers start last, so a scan in the order of the process list finds them last.
    const servers = { ollama: await startServer("ollama"), other: await startServer("") };
    console.log(`owner-scan: added=${level} names=${servers.ollama.seen},${servers.other.seen} ${await census()}`);
    for (const [source, proc] of Object.entries(sources)) {
      for (const [mode, server] of [["warm", servers.other], ["cold-ollama", servers.ollama], ["cold-other", servers.other]] as const) {
        const create = () => createOllamaOwnerProver({ platform: "linux", uid: process.getuid?.(), proc });
        for (const parallel of PARALLEL) {
          const warm = create();
          if (mode === "warm") {
            const [first] = server.connections;
            if (first === undefined || !(await warm(first, limits())).ok) console.log("owner-scan: the first proof failed");
          }
          const times: number[] = [];
          const outcomes = new Map<string, number>();
          const loop = monitorEventLoopDelay({ resolution: 1 });
          loop.enable();
          for (let repeat = 0; repeat < REPEATS; repeat++) {
            await Promise.all(server.connections.slice(0, parallel).map(async (connection) => {
              const prove = mode === "warm" ? warm : create();
              const began = performance.now();
              const proof = await prove(connection, limits());
              times.push(performance.now() - began);
              const outcome = proof.ok ? (proof.value.pid === server.pid ? "ok" : "wrong pid") : proof.error;
              outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
            }));
          }
          loop.disable();
          times.sort((a, b) => a - b);
          console.log(`owner-scan: added=${level} source=${source} mode=${mode} parallel=${parallel} median=${Math.round(times[times.length >> 1] ?? 0)}ms ` +
            `max=${Math.round(times.at(-1) ?? 0)}ms loopMax=${Math.round(loop.max / 1e6)}ms ${[...outcomes].map(([outcome, count]) => `${outcome}:${count}`).join(",")}`);
        }
      }
    }
    servers.ollama.stop();
    servers.other.stop();
  }
}

if (process.platform === "linux") {
  try {
    await main();
  } finally {
    for (const child of children) child.kill("SIGKILL");
  }
}
