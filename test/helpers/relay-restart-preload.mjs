import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);
// These relays need only the HTTP fixture. Refuse the default HTTPS upstream.
require("node:https").request = () => { throw new Error("HTTPS is disabled in this test process"); };
syncBuiltinESMExports();

if (process.argv[2] === "restart") {
  // Shorten the real CLI wait for the failed boot test, not the old relay's timers.
  const now = performance.now.bind(performance);
  Object.defineProperty(performance, "now", { value: () => now() * 10 });
} else if (!process.argv.includes("--takeover")) {
  const version = new URL("../../src/version.ts", import.meta.url).href;
  const oldVersion = 'export const SUBSWITCH_NAME = "subswitch"; export const SUBSWITCH_VERSION = "0.0.0-test";';
  const sameVersion = new URL(import.meta.url).search === "?same-version";
  // Resolve only. Node 24 rejects null CommonJS sources in a sync load chain with tsx.
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context);
      if (sameVersion || resolved.url !== version) return resolved;
      return { url: `data:text/javascript,${encodeURIComponent(oldVersion)}`, format: "module", shortCircuit: true };
    },
  });

  // Use the same exact exec allow list. Report the real child for teardown before commit or after abort.
  const commands = require("node:child_process");
  const spawn = commands.spawn;
  commands.spawn = (file, args, options) => {
    const child = spawn(file, args, options);
    const stopChild = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    // The test owns both processes. Do not leave a detached child if its test or relay exits early.
    const control = (message) => {
      if (message === "stop-child") child.kill("SIGTERM");
      if (message === "kill-child") stopChild();
    };
    process.on("message", control).once("disconnect", stopChild).once("exit", stopChild);
    process.send?.({ type: "spawned", pid: child.pid });
    child.once("exit", (code, signal) => {
      process.off("message", control).off("disconnect", stopChild).off("exit", stopChild);
      if (process.connected) process.send?.({ type: "reaped", code, signal });
    });
    return child;
  };
  syncBuiltinESMExports();
}
