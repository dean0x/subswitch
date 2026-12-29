import type { Stats } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import {
  isTrustedBinaryFile, resolveTrustedExecutable, type BinaryTrustError, type BinaryTrustFs, type ExecutableTrustOptions,
} from "./binary-trust.js";
import { err, ok, type Result } from "./result.js";

const MAX_PATH_ENTRIES = 1024;

/**
 * The usual install folders of a CLI, in search order. A login service does not have them on its PATH.
 * `own` holds the more folders of one program. They come before the Homebrew folders.
 */
export const cliInstallFolders = (home: string, own: readonly string[] = []): readonly string[] =>
  [join(home, ".local", "bin"), ...own, "/opt/homebrew/bin", "/usr/local/bin"];

type CheckLayout = (binary: string, directory: string, fs: BinaryTrustFs, uid: number, candidate: string) => boolean;

export const resolveCliBinary = (
  binaryPath: string | undefined, path: string | undefined, fs: BinaryTrustFs, names: readonly [string] | readonly [string, string],
  checkLayout?: CheckLayout, options?: ExecutableTrustOptions, installFolders: readonly string[] = [],
): Result<string, BinaryTrustError> => {
  const check = (candidate: string): Result<string, BinaryTrustError> => {
    const trusted = resolveTrustedExecutable(candidate, fs, options);
    if (!trusted.ok || checkLayout === undefined) return trusted;
    try {
      const real = trusted.value;
      return fs.uid !== undefined && checkLayout(real, dirname(real), fs, fs.uid, candidate) ? trusted : err("untrusted_path");
    } catch {
      return err("untrusted_path");
    }
  };
  if (binaryPath !== undefined) return check(binaryPath);
  const onPath = (path ?? "").split(delimiter, MAX_PATH_ENTRIES);
  let failure: BinaryTrustError = "missing_path";
  // An install folder comes after all PATH folders, for each name.
  for (const folders of [onPath, installFolders]) {
    const directories = folders.filter(isAbsolute);
    for (const name of names) {
      for (const directory of directories) {
        const result = check(join(directory, name));
        if (result.ok) return result;
        if (result.error === "untrusted_path") failure = result.error;
      }
    }
  }
  return err(failure);
};

// The grammar captures the release string, then its major, minor and patch parts.
export const supportedCliVersion = (output: Buffer, grammar: RegExp, minimum: readonly [number, number, number]):
Result<string, "version_unsupported"> => {
  const match = grammar.exec(output.toString("utf8"));
  const version = match?.[1];
  if (version === undefined || match?.[0].length !== output.length) return err("version_unsupported");
  for (const [index, floor] of minimum.entries()) {
    const part = Number(match[index + 2]);
    if (part > floor) return ok(version);
    if (part < floor) return err("version_unsupported");
  }
  return ok(version);
};

export type CliBinaryStat = Pick<Stats, "isFile" | "uid" | "mode" | "dev" | "ino" | "ctimeMs" | "mtimeMs" | "size">
  & Partial<Pick<Stats, "gid">>;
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
    if (fs.uid === undefined || !isTrustedBinaryFile(stat, fs.uid, fs) || bytes.length < 4 || bytes.length > headerBytes) {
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
