/**
 * Record the file calls of this process whose path is at or inside one folder.
 *
 * The recorder replaces the functions named in FS_FUNCTIONS and FS_PROMISES_FUNCTIONS on
 * node:fs and node:fs/promises, then copies them into the ESM named exports. Each call
 * still runs. With `syncReads`, the recorder also reports each `readSync` attempt and
 * each successful read of bytes on descriptors from `openSync`. It does not see other functions,
 * handles that are already open, native code or other processes.
 */
import { createRequire, syncBuiltinESMExports } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The node:fs functions that read, stat, open or make a path. */
export const FS_FUNCTIONS = [
  "access", "accessSync", "exists", "existsSync", "lstat", "lstatSync", "stat", "statSync", "open", "openSync",
  "readFile", "readFileSync", "readdir", "readdirSync", "opendir", "opendirSync", "realpath", "realpathSync",
  "readlink", "readlinkSync", "mkdir", "mkdirSync", "createReadStream", "watch", "watchFile",
] as const;
/** The node:fs/promises functions that read, stat, open or make a path. */
export const FS_PROMISES_FUNCTIONS = [
  "access", "lstat", "stat", "open", "readFile", "readdir", "opendir", "realpath", "readlink", "mkdir", "watch",
] as const;

type Module = Record<string, unknown>;
type Callable = (this: unknown, ...args: unknown[]) => unknown;

const requireBuiltin = createRequire(import.meta.url);
const fs: Module = requireBuiltin("node:fs");
const fsPromises: Module = requireBuiltin("node:fs/promises");

const pathText = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  if (value instanceof URL) return value.protocol === "file:" ? fileURLToPath(value) : undefined;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return undefined;
};

const isAtOrInside = (folder: string, path: string): boolean => {
  const rel = relative(folder, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

/** True while a report runs, so the file calls of `onCall` itself are not reported. */
let reporting = false;

type ReportCall = (call: string, path: string) => void;
interface CallObserver {
  readonly path?: (arg: unknown) => string | undefined;
  readonly after?: (arg: unknown, path: string, result: unknown) => void;
}

const report = (onCall: ReportCall, label: string, path: string): void => {
  reporting = true;
  try {
    onCall(label, path);
  } finally {
    reporting = false;
  }
};

/** Replace `name` on `target` with a function that reports a call inside `folder`. Returns the undo. */
const wrap = (target: Module, name: string, label: string, folder: string,
  onCall?: ReportCall, observer?: CallObserver): (() => void) => {
  const original = target[name];
  if (typeof original !== "function") throw new Error(`The recorder can not find ${label}`);
  const call = original as Callable;
  const recorded = function (this: unknown, ...args: unknown[]): unknown {
    const text = (observer?.path ?? pathText)(args[0]);
    if (reporting || text === undefined) return call.apply(this, args);
    const path = resolve(text);
    if (!isAtOrInside(folder, path)) return call.apply(this, args);
    if (onCall !== undefined) report(onCall, label, path);
    const result = call.apply(this, args);
    observer?.after?.(args[0], path, result);
    return result;
  };
  // Keep the added members, such as realpathSync.native and the promisify form of exists.
  for (const key of Reflect.ownKeys(original)) {
    if (key === "length" || key === "name" || key === "prototype") continue;
    const descriptor = Reflect.getOwnPropertyDescriptor(original, key);
    if (descriptor !== undefined) Reflect.defineProperty(recorded, key, descriptor);
  }
  target[name] = recorded;
  return () => { target[name] = original; };
};

/**
 * Report each call of a named file function whose first path argument is at or inside
 * `folder`, as `<module>.<function>` and the resolved path. With `syncReads`, also report
 * `fs.readSync.attempt` before a descriptor read and `fs.readSync` if it reads bytes.
 * Returns the function that puts the original functions back.
 */
export const recordFsPaths = (folder: string, onCall: ReportCall,
  { syncReads = false }: { readonly syncReads?: boolean } = {}): (() => void) => {
  if (!isAbsolute(folder)) throw new Error("The recorded folder must be an absolute path");
  const root = resolve(folder);
  const opened = new Map<number, string>();
  const fdPath = (arg: unknown): string | undefined => typeof arg === "number" ? opened.get(arg) : undefined;
  const trackOpen: CallObserver = { after: (_, path, fd) => {
    if (typeof fd === "number") opened.set(fd, path);
  } };
  const undo = [
    ...FS_FUNCTIONS.map((name) => wrap(fs, name, `fs.${name}`, root, onCall,
      syncReads && name === "openSync" ? trackOpen : undefined)),
    ...FS_PROMISES_FUNCTIONS.map((name) => wrap(fsPromises, name, `fs/promises.${name}`, root, onCall)),
  ];
  if (syncReads) {
    undo.push(wrap(fs, "readSync", "fs.readSync.attempt", root, onCall, { path: fdPath, after: (_, path, bytes) => {
      if (typeof bytes === "number" && bytes > 0) report(onCall, "fs.readSync", path);
    } }));
    undo.push(wrap(fs, "closeSync", "fs.closeSync", root, undefined, { path: fdPath, after: (fd) => {
      if (typeof fd === "number") opened.delete(fd);
    } }));
  }
  syncBuiltinESMExports();
  return () => {
    for (const restore of undo) restore();
    syncBuiltinESMExports();
  };
};
