import type { Stats } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { isTrustedBinaryFile, resolveTrustedExecutable, type BinaryTrustError, type BinaryTrustFs } from "./binary-trust.js";
import { err, ok, type Result } from "./result.js";

const MAX_PATH_ENTRIES = 1024;

type CheckLayout = (binary: string, directory: string, fs: BinaryTrustFs, uid: number) => boolean;

export const resolveCliBinary = (
  binaryPath: string | undefined, path: string | undefined, fs: BinaryTrustFs, names: readonly [string] | readonly [string, string],
  checkLayout?: CheckLayout,
): Result<string, BinaryTrustError> => {
  const check = (candidate: string): Result<string, BinaryTrustError> => {
    const trusted = resolveTrustedExecutable(candidate, fs);
    if (!trusted.ok || checkLayout === undefined) return trusted;
    try {
      const real = trusted.value;
      return fs.uid !== undefined && checkLayout(real, dirname(real), fs, fs.uid) ? trusted : err("untrusted_path");
    } catch {
      return err("untrusted_path");
    }
  };
  if (binaryPath !== undefined) return check(binaryPath);
  const directories = (path ?? "").split(delimiter, MAX_PATH_ENTRIES).filter(isAbsolute);
  let failure: BinaryTrustError = "missing_path";
  for (const name of names) {
    for (const directory of directories) {
      const result = check(join(directory, name));
      if (result.ok) return result;
      if (result.error === "untrusted_path") failure = result.error;
    }
  }
  return err(failure);
};

export type CliBinaryStat = Pick<Stats, "isFile" | "uid" | "mode" | "dev" | "ino" | "ctimeMs" | "mtimeMs" | "size">;
export interface CliBinaryFs extends BinaryTrustFs {
  readonly lstat: (path: string) => CliBinaryStat & Pick<Stats, "isDirectory">;
  readonly readHeader: (path: string, maxBytes: number) => { readonly bytes: Buffer; readonly stat: CliBinaryStat };
}

export const isSameBinaryFile = (stat: CliBinaryStat, next: CliBinaryStat): boolean =>
  stat.dev === next.dev && stat.ino === next.ino && stat.ctimeMs === next.ctimeMs
  && stat.mtimeMs === next.mtimeMs && stat.size === next.size;

export const readNativeBinaryStat = (binaryPath: string, fs: CliBinaryFs, { headerBytes, magicNumbers }: {
  readonly headerBytes: number;
  readonly magicNumbers: readonly number[];
}): Result<CliBinaryStat, "untrusted_path"> => {
  try {
    const { bytes, stat } = fs.readHeader(binaryPath, headerBytes);
    if (fs.uid === undefined || !isTrustedBinaryFile(stat, fs.uid) || bytes.length < 4 || bytes.length > headerBytes) {
      return err("untrusted_path");
    }
    const magic = bytes.readUInt32BE(0);
    if (!magicNumbers.some((allowed) => magic === allowed)) return err("untrusted_path");
    // Compare the open file with the file at the path that the runner will start.
    if (!isSameBinaryFile(stat, fs.lstat(binaryPath))) return err("untrusted_path");
    return ok(stat);
  } catch {
    return err("untrusted_path");
  }
};
