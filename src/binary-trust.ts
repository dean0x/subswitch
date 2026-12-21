import type { Stats } from "node:fs";
import { delimiter, dirname, isAbsolute } from "node:path";
import { err, ok, type Result } from "./result.js";

const MAX_BINARY_PARENT_DEPTH = 1024;
type BinaryStat = Pick<Stats, "isFile" | "isDirectory" | "uid" | "mode">;

export interface BinaryTrustFs {
  readonly realpath: (path: string) => string;
  readonly lstat: (path: string) => BinaryStat;
  readonly checkExecutable: (path: string) => void;
  readonly uid: number | undefined;
}

const ownedByUserOrRoot = (stat: BinaryStat, uid: number): boolean => stat.uid === uid || stat.uid === 0;
const sharedWrite = (stat: BinaryStat): boolean => (stat.mode & 0o022) !== 0;
export const isTrustedBinaryFile = (stat: BinaryStat, uid: number): boolean =>
  stat.isFile() && ownedByUserOrRoot(stat, uid) && !sharedWrite(stat);

const checkBinaryParents = (directory: string, fs: BinaryTrustFs, uid: number): boolean => {
  let parent = directory;
  for (let depth = 0; depth < MAX_BINARY_PARENT_DEPTH; depth++) {
    const stat = fs.lstat(parent);
    if (!stat.isDirectory() || !ownedByUserOrRoot(stat, uid)) return false;
    if (sharedWrite(stat) && (stat.mode & 0o1000) === 0) return false;
    const next = dirname(parent);
    if (next === parent) return true;
    parent = next;
  }
  return false;
};

export const resolveTrustedExecutable = (candidate: string, fs: BinaryTrustFs): Result<string, "untrusted_path"> => {
  const uid = fs.uid;
  if (!isAbsolute(candidate) || uid === undefined) return err("untrusted_path");
  try {
    const real = fs.realpath(candidate);
    const directory = dirname(real);
    if (!isAbsolute(real) || directory.includes(delimiter) || !isTrustedBinaryFile(fs.lstat(real), uid)) {
      return err("untrusted_path");
    }
    if (!checkBinaryParents(directory, fs, uid)) return err("untrusted_path");
    fs.checkExecutable(real);
    return ok(real);
  } catch {
    return err("untrusted_path");
  }
};
