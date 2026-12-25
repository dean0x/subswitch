import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

/** No program has this path. Only the superuser can write to the root folder. */
const NO_PROGRAM = "/subswitch-no-program/none";
const FIXED = { shell: false, env: {} } as const;

type ExecCallback = (error: Error, stdout: string, stderr: string) => void;
const isCallback = (value: unknown): value is ExecCallback => typeof value === "function";

/**
 * Make each program start of this process fail as "not found". Call this before any foreign code loads.
 * A replaced function reads only the callback of its caller, never a path, an argument or an option.
 */
export const blockPrograms = (): void => {
  const { ChildProcess, spawn, spawnSync } = childProcess;
  const startNothing = () => spawn(NO_PROGRAM, [], FIXED);
  const runNothing = () => spawnSync(NO_PROGRAM, [], FIXED);

  const execute = (...args: readonly unknown[]) => {
    const child = startNothing();
    const callback = args.find(isCallback);
    child.once("error", (error) => callback?.(error, "", ""));
    return child;
  };
  const executePromise = () => {
    const child = startNothing();
    const result = new Promise<never>((_resolve, reject) => {
      child.once("error", (error) => reject(Object.assign(error, { stdout: "", stderr: "" })));
    });
    return Object.assign(result, { child });
  };
  Object.defineProperty(execute, promisify.custom, { value: executePromise });
  // The original sync forms also throw this error.
  const executeSync = (): never => { throw runNothing().error; };

  // The exported class can start a program with no other function.
  const start: unknown = Reflect.get(ChildProcess.prototype, "spawn");
  if (typeof start === "function") {
    Reflect.set(ChildProcess.prototype, "spawn", function (this: unknown) {
      return Reflect.apply(start, this, [{ file: NO_PROGRAM, args: [NO_PROGRAM], envPairs: [], stdio: "pipe" }]);
    });
  }
  Object.assign(childProcess, {
    spawn: startNothing, fork: startNothing, exec: execute, execFile: execute,
    spawnSync: runNothing, execFileSync: executeSync, execSync: executeSync,
  });
  // An ESM import of this module reads its own copy of the exports.
  syncBuiltinESMExports();
};
