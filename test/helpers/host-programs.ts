/**
 * Hide the programs of this machine that a test must not find. The live lookup searches the shared
 * install folders also with a scratch HOME, so `agy` and Devin are hidden there. A test can inherit
 * the PATH of this machine, so `grok` is hidden in each folder that holds no test files, the shared
 * install folders included.
 */
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { basename, sep } from "node:path";

const HIDDEN: ReadonlySet<string> = new Set(["/opt/homebrew/bin", "/usr/local/bin"]
  .flatMap((folder) => [`${folder}/agy`, `${folder}/devin`]));

/** Make `realpathSync.native` report each hidden program as absent. Returns the function that undoes this. */
export const hideHostPrograms = (): (() => void) => {
  const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
  const native = fs.realpathSync.native;
  const set = (value: unknown) => Object.defineProperty(fs.realpathSync, "native", { value });
  // Test files are in the temporary folder, or in the scratch HOME of a child.
  const home = process.env["HOME"];
  const testFolders = [tmpdir(), native(tmpdir()), ...(home === undefined || home === userInfo().homedir ? [] : [home])];
  const isHostGrok = (path: string): boolean =>
    basename(path) === "grok" && !testFolders.some((folder) => path.startsWith(`${folder}${sep}`));
  set((path: string, ...options: unknown[]) => {
    if (HIDDEN.has(path) || isHostGrok(path)) {
      throw Object.assign(new Error("A test does not see this program"), { code: "ENOENT" });
    }
    return Reflect.apply(native, fs, [path, ...options]);
  });
  return () => { set(native); };
};
