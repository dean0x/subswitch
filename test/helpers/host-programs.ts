/**
 * Hide the `agy` and Devin programs that this machine can have in the two shared install folders.
 * The live lookup searches these folders also with a scratch HOME. A test must not find a real program.
 */
import { createRequire } from "node:module";

const HIDDEN: ReadonlySet<string> = new Set(["/opt/homebrew/bin", "/usr/local/bin"]
  .flatMap((folder) => [`${folder}/agy`, `${folder}/devin`]));

/** Make `realpathSync.native` report each hidden program as absent. Returns the function that undoes this. */
export const hideHostPrograms = (): (() => void) => {
  const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
  const native = fs.realpathSync.native;
  const set = (value: unknown) => Object.defineProperty(fs.realpathSync, "native", { value });
  set((path: string, ...options: unknown[]) => {
    if (HIDDEN.has(path)) throw Object.assign(new Error("A test does not see this program"), { code: "ENOENT" });
    return Reflect.apply(native, fs, [path, ...options]);
  });
  return () => { set(native); };
};
