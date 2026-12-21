import { writeSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { promisify } from "node:util";

const STARTERS = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"] as const;
type Starter = (typeof STARTERS)[number];
type Start = (file: unknown, ...args: unknown[]) => unknown;
type ProcessFunction = Start & { readonly [promisify.custom]?: Start };

const isKeychainProgram = (file: unknown): boolean =>
  typeof file === "string" && basename(file).toLowerCase() === "security";

// Check literal command words. This check does not interpret shell expansions or scripts.
const SHELL_TOKEN = /(?:\\[^\n]|"(?:\\.|[^"\\])*"|'[^']*'|[^\s;&|()<>"'\\])+|[;\n&|()<>]/g;
const COMMAND_PREFIX = new Set(["command", "exec", "env", "time", "!", "{", "if", "then", "elif", "else", "do", "while", "until"]);
const shellRunsKeychain = (source: string): boolean => {
  let command = true;
  for (const [token] of source.replaceAll("\\\n", "").matchAll(SHELL_TOKEN)) {
    if (/^[;\n&|()]$/.test(token)) { command = true; continue; }
    if (!command) continue;
    const word = token.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g,
      (_match, single: string | undefined, double: string | undefined, escaped: string | undefined) =>
        single ?? double?.replace(/\\(["\\$`])/g, "$1") ?? escaped ?? "");
    if (isKeychainProgram(word)) return true;
    if (!COMMAND_PREFIX.has(basename(word)) && !/^[\w]+\s*=|^-/.test(word)) command = false;
  }
  return false;
};

const startsKeychain = (name: Starter, file: unknown, args: readonly unknown[]): boolean => {
  const first = args[0];
  const options = Array.isArray(first) ? args[1] : first;
  const opts = typeof options === "object" && options !== null ? options : {};
  if (name === "fork") return isKeychainProgram(file) || ("execPath" in opts && isKeychainProgram(opts.execPath));
  const shell = "shell" in opts ? opts.shell : undefined;
  if (isKeychainProgram(shell)) return true;
  if (typeof file !== "string") return false;
  if (name === "exec" || name === "execSync") return shellRunsKeychain(file);
  if (shell) return shellRunsKeychain([file, ...(Array.isArray(first) ? first : [])].join(" "));
  return isKeychainProgram(file);
};

const INSTALLED = Symbol.for("subswitch.test.keychainGuard");
if (!Object.hasOwn(globalThis, INSTALLED)) {
  const childProcess: Record<Starter, ProcessFunction> = createRequire(import.meta.url)("node:child_process");
  let refused = false;
  process.once("exit", () => { if (refused) process.exitCode = 1; });
  const refuse = (name: Starter): Error => {
    refused = true;
    process.exitCode = 1;
    const message = `Keychain call refused: ${name}`;
    writeSync(2, `${message}\n`);
    return new Error(message);
  };
  for (const name of STARTERS) {
    const original = childProcess[name];
    const wrapped: Start = function (this: unknown, file, ...args) {
      if (startsKeychain(name, file, args)) throw refuse(name);
      return Reflect.apply(original, this, [file, ...args]);
    };
    const asPromise = original[promisify.custom];
    if (asPromise !== undefined) {
      const guardedPromise: Start = function (this: unknown, file, ...args) {
        if (startsKeychain(name, file, args)) return Promise.reject(refuse(name));
        return Reflect.apply(asPromise, this, [file, ...args]);
      };
      Object.defineProperty(wrapped, promisify.custom, { value: guardedPromise });
    }
    childProcess[name] = wrapped;
  }
  syncBuiltinESMExports();
  Object.defineProperty(globalThis, INSTALLED, { value: true });
}
