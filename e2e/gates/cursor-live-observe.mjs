// A preload for the SDK host in the Cursor live check. Keep this file in plain JavaScript, because the host can not start a TypeScript loader.
// It permits a connection only to the known host of the SDK, and it stops each program start.
// It records host names and numbers only, never an address path, a header, a body or an environment value.
import { writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { monitorEventLoopDelay } from "node:perf_hooks";

const PERMITTED = "api2.cursor.sh";
/** The host itself uses this path to refuse a program. See src/cursor-program-block.ts. */
const NO_PROGRAM = "/subswitch-no-program/none";
const MAX_HOSTS = 20;
const SAMPLE_MS = 500;
const file = process.env.SUBSWITCH_LIVE_RECORD;
const simulated = process.env.SUBSWITCH_LIVE_SIMULATED === "1";
delete process.env.SUBSWITCH_LIVE_RECORD;
delete process.env.SUBSWITCH_LIVE_SIMULATED;

const require = createRequire(import.meta.url);
const net = require("node:net");
const dns = require("node:dns");
const dnsPromises = require("node:dns/promises");
const dgram = require("node:dgram");
const childProcess = require("node:child_process");

const connections = Object.create(null);
const refusedHosts = Object.create(null);
let programStarts = 0;
let programsRefusedByHost = 0;
let heapPeakBytes = 0;
let rssPeakBytes = 0;
const delay = monitorEventLoopDelay({ resolution: 20 });
delay.enable();

const note = (list, host) => {
  const name = String(host).slice(0, 80);
  if (Object.hasOwn(list, name) || Object.keys(list).length < MAX_HOSTS) list[name] = (list[name] ?? 0) + 1;
};
const refuse = () => {
  note(refusedHosts, "other");
  return Object.assign(new Error("The live check refused this host"), { code: "ENETUNREACH" });
};

/** The host of a Socket.connect call. A local socket path is a refused host too. */
const targetHost = (args) => {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (typeof first === "object" && first !== null) return first.path ? "local socket" : first.host ?? "localhost";
  if (typeof first === "string" && !/^\d+$/.test(first)) return "local socket";
  return typeof second === "string" ? second : "localhost";
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const host = targetHost(args);
  if (!simulated && host === PERMITTED) {
    note(connections, host);
    return Reflect.apply(connect, this, args);
  }
  const error = refuse();
  this.connecting = true;
  process.nextTick(() => this.destroy(error));
  return this;
};
for (const name of ["connect", "send"]) dgram.Socket.prototype[name] = () => { throw refuse(); };
for (const module of [dns, dnsPromises, dns.Resolver.prototype, dnsPromises.Resolver.prototype]) {
  for (const name of Object.getOwnPropertyNames(module)) {
    if (!/^(lookup|resolve|reverse)/.test(name) || typeof module[name] !== "function") continue;
    const original = module[name];
    module[name] = function (host, ...args) {
      if (simulated || host !== PERMITTED) throw refuse();
      return Reflect.apply(original, this, [host, ...args]);
    };
  }
}

/** True for the path that the host uses in place of each program. */
const isBlocked = (program) => {
  if (program === NO_PROGRAM) programsRefusedByHost++;
  else programStarts++;
  return program === NO_PROGRAM;
};
const refusedProgram = () => Object.assign(new Error("The live check refused a program start"), { code: "ENOENT" });
const { spawn } = childProcess.ChildProcess.prototype;
childProcess.ChildProcess.prototype.spawn = function (options) {
  if (!isBlocked(options?.file)) throw refusedProgram();
  return Reflect.apply(spawn, this, [options]);
};
const { spawnSync } = childProcess;
childProcess.spawnSync = (program, ...rest) => {
  if (!isBlocked(program)) throw refusedProgram();
  return spawnSync(program, ...rest);
};
for (const name of ["execSync", "execFileSync"]) {
  childProcess[name] = (program) => {
    isBlocked(program);
    throw refusedProgram();
  };
}
syncBuiltinESMExports();

const sample = (final = false) => {
  const { heapUsed, rss } = process.memoryUsage();
  heapPeakBytes = Math.max(heapPeakBytes, heapUsed);
  rssPeakBytes = Math.max(rssPeakBytes, rss);
  if (file === undefined) return;
  const milliseconds = (nanoseconds) => Math.round(nanoseconds / 1e6);
  try {
    writeFileSync(file, JSON.stringify({ final, connections, refusedHosts, programStarts, programsRefusedByHost, heapPeakBytes, rssPeakBytes,
      loopDelayMaxMs: milliseconds(delay.max), loopDelayP99Ms: milliseconds(delay.percentile(99)) }), { mode: 0o600 });
  } catch { /* The check fails if it finds no record. */ }
};
sample();
setInterval(sample, SAMPLE_MS).unref();
process.once("exit", () => sample(true));
