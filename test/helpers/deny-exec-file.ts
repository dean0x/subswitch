/**
 * Preload for test child processes (`node --import tsx --import <this file>`).
 *
 * The preload intercepts seven node:child_process functions in this process: spawn,
 * spawnSync, execFile, execFileSync, exec, execSync and fork. It is not a process sandbox.
 * It does not cover the ChildProcess class form, process.execve or grandchildren.
 * The replacements do not preserve util.promisify.custom.
 *
 * The preload writes "preload" to SUBSWITCH_TEST_EXEC_LOG as a positive control. It logs
 * each refused call as "<function> <file or command>".
 *
 * If SUBSWITCH_TEST_EXEC_ALLOW holds a JSON array of strings, spawn, spawnSync, execFile
 * and execFileSync can start this Node binary (process.execPath) with those exact arguments.
 * The preload logs each such call as "allowed <function> <file>". It refuses all other
 * calls to the seven replacements. SUBSWITCH_TEST_DEVIN_FAKE=1 permits only spawn of
 * the devin-test-bin executable next to the test log.
 *
 * SUBSWITCH_TEST_GROK_FAKE=1 permits only spawn, without the shell option, of two things: the
 * `grok` executable next to the test log, and `/bin/sh -c <command>`, where the command is
 * exactly one of the two hook commands of src/grok-guard.ts for a chat folder below the folder of
 * the test log. The text of those commands is written out here: a change in src does not widen the list.
 *
 * The preload always hides the programs of this machine that a test must not find (host-programs.ts).
 *
 * If SUBSWITCH_TEST_FS_WATCH names a folder, the preload also logs each call of the file
 * functions in fs-path-recorder.ts at or inside that folder as "<module>.<function> <path>".
 * SUBSWITCH_TEST_FS_SYNC_READS=1 also records synchronous descriptor read attempts and successful reads of bytes.
 * It does not refuse these calls, and it does not see other file functions.
 */
import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isMainThread, Worker } from "node:worker_threads";
import { recordNetwork } from "./network-recorder.js";
import { recordFsPaths } from "./fs-path-recorder.js";
import { hideHostPrograms } from "./host-programs.js";

const log = process.env["SUBSWITCH_TEST_EXEC_LOG"];
if (log === undefined) throw new Error("SUBSWITCH_TEST_EXEC_LOG must name the exec log file");
const watch = process.env["SUBSWITCH_TEST_FS_WATCH"];
const doctorJson = process.env["SUBSWITCH_TEST_DOCTOR_JSON"];
const stalledPath = process.env["SUBSWITCH_TEST_STALL_READ"];
if (watch !== undefined) recordFsPaths(watch, (call, path) => {
  appendFileSync(log, `${call} ${path}\n`);
  if (stalledPath === path && call === "fs.openSync") {
    appendFileSync(log, `read started ${isMainThread ? "on main" : "off main"}\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4_000);
    appendFileSync(log, "read completed\n");
  }
}, { syncReads: process.env["SUBSWITCH_TEST_FS_SYNC_READS"] === "1" });

const parseAllowArgs = (value: string): readonly string[] => {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.every((arg) => typeof arg === "string")) {
    throw new Error("SUBSWITCH_TEST_EXEC_ALLOW must be a JSON array of strings");
  }
  return parsed;
};
const allowValue = process.env["SUBSWITCH_TEST_EXEC_ALLOW"];
const allowArgs = allowValue === undefined ? undefined : parseAllowArgs(allowValue);

const DENIED = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const;
type Denied = (typeof DENIED)[number];
/** The functions that take a program file and an argument array. Only these can be allowed. */
const ALLOWABLE: ReadonlySet<Denied> = new Set(["spawn", "spawnSync", "execFile", "execFileSync"]);

const devinFake = process.env["SUBSWITCH_TEST_DEVIN_FAKE"] === "1" ? join(dirname(log), "devin-test-bin") : undefined;
const grokFake = process.env["SUBSWITCH_TEST_GROK_FAKE"] === "1" ? join(dirname(log), "grok") : undefined;
const CHAT_FOLDERS: ReadonlySet<string> = new Set(["plugin", "fault-drop", "fault-silent", "fault-wrong"]);
const hookCommandsOf = (folder: string): readonly string[] => {
  const post = (event: string) =>
    `/usr/bin/curl -q -K '${folder}/guard.curl' -H 'x-subswitch-event: ${event}'`;
  const allow = '{"decision":"allow"}';
  const deny = '{"decision":"deny","reason":"Only the tools of the connected server can run here."}';
  return [
    `${post("SessionStart")} -o /dev/null; exit 0`,
    `answer=$(${post("PreToolUse")} --max-filesize 64 -w '%{http_code}') && [ "\${#answer}" = 67 ]`
      + ` && printf '%s\\n' "\${answer%200}" | /usr/bin/grep -qxF -f '${folder}/guard.reply'`
      + ` && echo '${allow}' || { echo '${deny}'; exit 2; }`,
  ];
};
const isHookCommand = (command: unknown): boolean => {
  if (typeof command !== "string") return false;
  // A folder with a quote would end the quoted word, so the pattern takes none.
  const folder = /^(?:answer=\$\()?\/usr\/bin\/curl -q -K '([^']+)\/guard\.curl' /.exec(command)?.[1];
  return folder !== undefined && resolve(folder) === folder && folder.startsWith(`${dirname(log)}${sep}`)
    && CHAT_FOLDERS.has(basename(folder)) && hookCommandsOf(folder).includes(command);
};
const isGrokStart = (name: Denied, file: unknown, args: unknown, options: unknown): boolean => {
  if (grokFake === undefined || name !== "spawn") return false;
  // The shell option starts another program than the file.
  const given = Array.isArray(args) ? options : args;
  if (typeof given === "object" && given !== null && "shell" in given && given.shell) return false;
  if (file === grokFake) return true;
  return file === "/bin/sh" && Array.isArray(args) && args.length === 2 && args[0] === "-c" && isHookCommand(args[1]);
};
const isAllowed = (name: Denied, file: unknown, args: unknown, options: unknown): boolean => {
  if (devinFake !== undefined && file === devinFake && name === "spawn") return true;
  if (isGrokStart(name, file, args, options)) return true;
  return allowArgs !== undefined && ALLOWABLE.has(name) && file === process.execPath && Array.isArray(args) &&
    args.length === allowArgs.length && args.every((arg, index) => arg === allowArgs[index]);
};

type Starter = (file: unknown, args?: unknown, ...rest: unknown[]) => unknown;
const childProcess: Record<Denied, Starter> = createRequire(import.meta.url)("node:child_process");
for (const name of DENIED) {
  const original = childProcess[name];
  childProcess[name] = (file, args, ...rest) => {
    if (isAllowed(name, file, args, rest[0])) {
      appendFileSync(log, `allowed ${name} ${String(file)}\n`);
      return original(file, args, ...rest);
    }
    appendFileSync(log, `${name} ${String(file)}\n`);
    if (doctorJson !== undefined && file === "/usr/bin/security") {
      appendFileSync(log, `keychain ${JSON.stringify(args)}\n`);
    }
    throw new Error(`${name} is disabled in this test process`);
  };
}
hideHostPrograms();
// Report commands must not inspect the host Ollama installation.
const installFixture = process.env["SUBSWITCH_TEST_OLLAMA_INSTALL"];
if (process.argv[2] === "doctor" || process.argv[2] === "models" || installFixture !== undefined) {
  const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
  const realpath = fs.realpathSync.native;
  const binary = "/usr/local/bin/ollama";
  const candidates = new Set(["/Applications/Ollama.app", binary, "/opt/homebrew/bin/ollama"]);
  Object.defineProperty(fs.realpathSync, "native", { value: (path: string, ...options: unknown[]) => {
    if (candidates.has(path)) {
      if (installFixture !== undefined) appendFileSync(log, `Ollama install check ${path}\n`);
      if (installFixture === "present" && path === binary) return path;
      throw Object.assign(new Error("No fixture Ollama install"), { code: "ENOENT" });
    }
    return Reflect.apply(realpath, fs, [path, ...options]);
  } });
  if (installFixture === "present") {
    const { lstatSync, accessSync } = fs;
    const parents = new Set(["/usr/local/bin", "/usr/local", "/usr", "/"]);
    Object.defineProperty(fs, "lstatSync", { value: (path: string, ...options: unknown[]) => {
      if (path === binary || parents.has(path)) {
        return { uid: 0, mode: 0o755, isFile: () => path === binary,
          isDirectory: () => parents.has(path), isSymbolicLink: () => false };
      }
      return Reflect.apply(lstatSync, fs, [path, ...options]);
    } });
    Object.defineProperty(fs, "accessSync", { value: (path: string, ...options: unknown[]) => {
      if (path !== binary) Reflect.apply(accessSync, fs, [path, ...options]);
    } });
  }
}
// CLI tests must never open the default Ollama port. Tests that need Ollama name a fixture port.
const net: typeof import("node:net") = createRequire(import.meta.url)("node:net");
const connect = net.Socket.prototype.connect;
const refusedPort = process.env["SUBSWITCH_TEST_OLLAMA_PORT_REFUSE"];
const targetPort = (args: readonly unknown[]): unknown => {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  return typeof first === "object" && first !== null && "port" in first ? first.port : first;
};
const isDefaultOllamaPort = (port: unknown) => port === 11434 || port === "11434";
net.Socket.prototype.connect = function (...args: unknown[]) {
  const port = targetPort(args);
  if (isDefaultOllamaPort(port)) throw new Error("The default Ollama port is disabled in tests");
  if (refusedPort !== undefined && (port === refusedPort || port === Number(refusedPort))) {
    appendFileSync(log, "network Ollama fixture\n");
    throw new Error("The fixture Ollama port is disabled in this test process");
  }
  return Reflect.apply(connect, this, args);
};
// Doctor tests can exercise the macOS branch without a real TLS or Keychain call.
if (process.env["SUBSWITCH_TEST_OFFLINE_DARWIN"] === "1") {
  Object.defineProperty(process, "platform", { value: "darwin" });
  const tls: typeof import("node:tls") = createRequire(import.meta.url)("node:tls");
  const { Socket }: typeof import("node:net") = createRequire(import.meta.url)("node:net");
  Object.defineProperty(tls, "connect", { value: () => {
    appendFileSync(log, "tls.connect\n");
    const socket = new Socket();
    queueMicrotask(() => socket.destroy(new Error("TLS is disabled in this test process")));
    return socket;
  } });
}
if (doctorJson !== undefined) {
  const cache = process.env["XDG_CACHE_HOME"];
  if (cache !== undefined && cache !== watch) recordFsPaths(cache, (call, path) => appendFileSync(log, `${call} ${path}\n`));
  if (stalledPath !== undefined && isMainThread) {
    const terminate = Worker.prototype.terminate;
    Worker.prototype.terminate = function () {
      appendFileSync(log, "stop worker\n");
      return terminate.call(this);
    };
  }
  if (doctorJson === "linux") Object.defineProperty(process, "platform", { value: "linux" });
  const net: typeof import("node:net") = createRequire(import.meta.url)("node:net");
  const denyNetwork = (call: string): never => {
    appendFileSync(log, `network ${call}\n`);
    throw new Error("Network calls are disabled in this test process");
  };
  // The default Ollama port acts like a stopped server.
  net.Socket.prototype.connect = (...args: unknown[]) => {
    if (!isDefaultOllamaPort(targetPort(args))) return denyNetwork("connect");
    appendFileSync(log, "network Ollama refused\n");
    throw Object.assign(new Error("No fixture Ollama server"), { code: "ECONNREFUSED" });
  };
  net.Server.prototype.listen = () => denyNetwork("listen");
  globalThis.fetch = async () => denyNetwork("fetch");
}
const recordCalls = process.env["SUBSWITCH_TEST_RECORD_NETWORK"];
if (recordCalls !== undefined) {
  recordNetwork(event => appendFileSync(log, `${event}\n`));
  if (recordCalls === "control") {
    const require = createRequire(import.meta.url);
    const net: typeof import("node:net") = require("node:net");
    const tls: typeof import("node:tls") = require("node:tls");
    const dns: typeof import("node:dns") = require("node:dns");
    for (const attempt of [() => net.connect(1, "127.0.0.1"), () => tls.connect(1, "127.0.0.1"),
      () => dns.lookup("localhost", () => {}), () => fetch("http://127.0.0.1:1/")]) {
      try { await attempt(); } catch { /* The recorder refuses each call. */ }
    }
  }
}
// Copy the replacements into the ESM named exports, which src modules import.
syncBuiltinESMExports();
appendFileSync(log, isMainThread ? "preload\n" : "worker preload\n");
