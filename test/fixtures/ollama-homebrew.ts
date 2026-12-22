import { dirname } from "node:path";
import type { AppBundleTrustFs } from "../../src/binary-trust.js";

type Prefix = "/opt/homebrew" | "/usr/local";
type Entry = Readonly<{ kind: "file" | "directory" | "link"; uid: number; gid: number; mode: number; target?: string }>;

const VERSION = "0.40.23";
const folder: Entry = { kind: "directory", uid: 501, gid: 80, mode: 0o40755 };
const sharedFolder: Entry = { ...folder, mode: 0o40775 };
const rootFolder: Entry = { ...folder, uid: 0, gid: 0 };
const file: Entry = { ...folder, kind: "file", mode: 0o100555 };
const link = (target: string): Entry => ({ ...folder, kind: "link", mode: 0o120755, target });

/** The paths of the Homebrew formula: a link in `bin`, a link in the keg, and the program in `libexec`. */
export const homebrewPaths = (prefix: Prefix = "/opt/homebrew") => {
  const formula = `${prefix}/Cellar/ollama`;
  const keg = `${formula}/${VERSION}`;
  return { bin: `${prefix}/bin`, link: `${prefix}/bin/ollama`, cellar: `${prefix}/Cellar`, formula, keg,
    kegBin: `${keg}/bin`, kegLink: `${keg}/bin/ollama`, libexec: `${keg}/libexec`, program: `${keg}/libexec/ollama` };
};

export const homebrewEntries = { folder, sharedFolder, file, link };

export function homebrewOllama(
  lookups: string[] = [], overrides: Readonly<Record<string, Partial<Entry>>> = {}, prefix: Prefix = "/opt/homebrew",
): AppBundleTrustFs {
  const paths = homebrewPaths(prefix);
  const standard: Readonly<Record<string, Entry>> = {
    "/": rootFolder, [dirname(prefix)]: rootFolder, [prefix]: folder,
    [paths.bin]: sharedFolder, [paths.cellar]: sharedFolder, [paths.formula]: folder, [paths.keg]: folder,
    [paths.kegBin]: folder, [paths.libexec]: folder, [paths.program]: file,
    [paths.link]: link(`../Cellar/ollama/${VERSION}/bin/ollama`), [paths.kegLink]: link("../libexec/ollama"),
  };
  const read = (key: string): Entry => {
    const change = overrides[key];
    const base = standard[key] ?? (change === undefined ? undefined : file);
    if (base === undefined) throw Object.assign(new Error(`No fixture path: ${key}`), { code: "ENOENT" });
    return { ...base, ...change };
  };
  /** Follow each link in the path, as the kernel does. A slash at the end also follows the last link. */
  const locate = (path: string, followLast: boolean): string => {
    const parts = path.split("/");
    let at = "";
    for (let step = 0; parts.length > 0; step++) {
      if (step > 100) throw new Error("Too many fixture links");
      const part = parts.shift() ?? "";
      if (part === "" || part === ".") continue;
      if (part === "..") { at = at.slice(0, Math.max(0, at.lastIndexOf("/"))); continue; }
      const next = `${at}/${part}`;
      const { kind, target } = read(next);
      if (kind !== "link" || target === undefined || (parts.length === 0 && !followLast)) { at = next; continue; }
      if (target.startsWith("/")) at = "";
      parts.unshift(...target.split("/"));
    }
    return at === "" ? "/" : at;
  };
  const find = (path: string): Entry => read(locate(path, false));
  return {
    platform: "darwin", uid: 501,
    realpath(path) {
      lookups.push(path);
      return locate(path, true);
    },
    lstat(path) {
      const { kind, uid, gid, mode } = find(path);
      return { uid, gid, mode, isFile: () => kind === "file", isDirectory: () => kind === "directory", isSymbolicLink: () => kind === "link" };
    },
    checkExecutable: () => {}, readBundleExecutable: () => undefined,
    readlink: (path) => find(path).target ?? (() => { throw new Error(`No fixture link: ${path}`); })(),
  };
}
