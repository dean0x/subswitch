import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);
const net: typeof import("node:net") = require("node:net");
const tls: typeof import("node:tls") = require("node:tls");
const dns: typeof import("node:dns") = require("node:dns");
const dnsPromises: typeof import("node:dns/promises") = require("node:dns/promises");

export function recordNetwork(record: (event: string) => void, allowedSocket?: (path: string) => boolean): void {
  const refuse = (call: string): never => {
    record(`network ${call}`);
    throw new Error("Network calls are disabled in this test process");
  };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args: unknown[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const path: unknown = typeof first === "object" && first !== null && "path" in first ? first.path : first;
    if (typeof path === "string" && allowedSocket?.(path) === true) {
      record(`unix ${path}`);
      return Reflect.apply(connect, this, args);
    }
    return refuse("net.connect");
  };
  tls.connect = () => refuse("tls.connect");
  for (const module of [dns, dnsPromises, dns.Resolver.prototype, dnsPromises.Resolver.prototype]) {
    for (const name of Object.getOwnPropertyNames(module)) {
      if (name !== "lookup" && name !== "lookupService" && name !== "reverse" && !name.startsWith("resolve")) continue;
      if (typeof Reflect.get(module, name) === "function") Reflect.set(module, name, () => refuse(`dns.${name}`));
    }
  }
  globalThis.fetch = async () => refuse("fetch");
  syncBuiltinESMExports();
}
