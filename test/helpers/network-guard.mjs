// Refuse each connection of a test process that does not stay on this machine, and fail the run.
// Keep this preload in plain JavaScript. Node loads it again in worker threads, without tsx.
// In a worker, a refusal sets the exit code of the worker only. A worker from source text does not load it.
import { appendFileSync, writeSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";

// Node uses "localhost" for a connection that names no host.
const LOCAL = new Set(["127.0.0.1", "::1", "localhost"]);

/** The host of a Socket.connect call, or undefined for a local socket path. */
const targetHost = (args) => {
  // net.connect passes its arguments as one list.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  if (typeof first === "object" && first !== null) return first.path ? undefined : first.host ?? "localhost";
  if (typeof first === "string" && !/^\d+$/.test(first)) return undefined;
  return typeof second === "string" ? second : "localhost";
};

// A parent can ignore the stderr and the exit code of a child. The entry of that child names a file for each refusal.
const RECORD = Symbol.for("subswitch.test.networkRecord");
const INSTALLED = Symbol.for("subswitch.test.networkGuard");
if (!Object.hasOwn(globalThis, INSTALLED)) {
  const require = createRequire(import.meta.url);
  const net = require("node:net");
  const dgram = require("node:dgram");
  const dns = require("node:dns");
  const dnsPromises = require("node:dns/promises");
  // Each IPv4 address of 127.0.0.0/8 is this machine. A name can start with the same text.
  const isLocal = (host) => LOCAL.has(host) || (net.isIPv4(host) && host.startsWith("127."));
  let refused = false;
  process.once("exit", () => { if (refused) process.exitCode = 1; });
  const refuse = (call, host) => {
    refused = true;
    process.exitCode = 1;
    const message = `Network call refused: ${call} ${String(host)}`;
    writeSync(2, `${message}\n`);
    if (globalThis[RECORD] !== undefined) appendFileSync(globalThis[RECORD], `${message}\n`);
    return Object.assign(new Error(message), { code: "ENETUNREACH" });
  };

  // TLS, HTTP, HTTP/2, fetch and WebSocket all connect through this method.
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const host = targetHost(args);
    if (host === undefined || isLocal(host)) return Reflect.apply(connect, this, args);
    const error = refuse("connect", host);
    // Fail as an unreachable host does: later, with an error event. Until then, writes wait.
    this.connecting = true;
    process.nextTick(() => this.destroy(error));
    return this;
  };

  for (const name of ["connect", "send"]) {
    dgram.Socket.prototype[name] = () => { throw refuse(`dgram.${name}`, "UDP"); };
  }

  // A name query leaves this machine before a connection does.
  for (const module of [dns, dnsPromises, dns.Resolver.prototype, dnsPromises.Resolver.prototype]) {
    for (const name of Object.getOwnPropertyNames(module)) {
      if (!/^(lookup|resolve|reverse)/.test(name) || typeof module[name] !== "function") continue;
      const original = module[name];
      module[name] = function (host, ...args) {
        // net.Server.listen looks up its own address.
        if (name === "lookup" && (LOCAL.has(host) || net.isIP(host) !== 0)) return Reflect.apply(original, this, [host, ...args]);
        throw refuse(`dns.${name}`, host);
      };
    }
  }
  syncBuiltinESMExports();
  Object.defineProperty(globalThis, INSTALLED, { value: true });
}
