import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { dirname } from "node:path";
import { resolveTrustedExecutable, type BinaryTrustFs } from "../../src/binary-trust.js";
import type { OllamaLaunchPlan } from "../../src/ollama-install.js";
import { err, ok, type Result } from "../../src/result.js";
import { plainAbsolute } from "./live-check-shared.js";

export interface PinnedBinary { readonly path: string; readonly sha256: string }
export type ChildSpawn = (file: string, args: string[], options: SpawnOptions) => ChildProcess;

const MAX_BINARY_BYTES = 1024 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

export const pinnedBinary = (path: string | undefined, sha256: string | undefined): PinnedBinary | undefined =>
  path !== undefined && sha256 !== undefined && plainAbsolute(path) && /^[0-9a-f]{64}$/.test(sha256) ? { path, sha256 } : undefined;

export const pinnedPlan = (binary: PinnedBinary): OllamaLaunchPlan =>
  ({ kind: "other", launcher: "server", command: binary.path, args: ["serve"] });

function hashOpenFile(fd: number, size: number): string | undefined {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  for (let at = 0; at < size;) {
    const read = readSync(fd, chunk, 0, Math.min(CHUNK_BYTES, size - at), at);
    if (read === 0) return undefined;
    hash.update(chunk.subarray(0, read));
    at += read;
  }
  return hash.digest("hex");
}

// A write or a rename changes ctime, also if the old file is put back. A program can not set ctime.
const FACTS = ["dev", "ino", "mode", "uid", "nlink", "size", "mtimeNs", "ctimeNs"] as const;
const same = (a: BigIntStats, b: BigIntStats) => FACTS.every(key => a[key] === b[key]);

/**
 * Start the file with the expected hash. The file stays open, and its facts and the facts of its folder
 * must be the same before the hash and after the start. If not, stop the child.
 * All steps are synchronous, because the start resolves the path before `launch` returns.
 */
export function startPinned(binary: PinnedBinary, fs: BinaryTrustFs, launch: (path: string) => ChildProcess): Result<ChildProcess, "binary_refused"> {
  const refused = err("binary_refused" as const);
  let fd: number | undefined;
  try {
    const folder = dirname(binary.path);
    const folderBefore = lstatSync(folder, { bigint: true });
    const trusted = resolveTrustedExecutable(binary.path, fs);
    if (!trusted.ok || trusted.value !== binary.path) return refused;
    fd = openSync(binary.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fd;
    const before = fstatSync(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > MAX_BINARY_BYTES) return refused;
    const unchanged = () => {
      try {
        return same(before, fstatSync(file, { bigint: true })) && same(before, lstatSync(binary.path, { bigint: true })) &&
          same(folderBefore, lstatSync(folder, { bigint: true }));
      } catch { return false; }
    };
    if (hashOpenFile(file, Number(before.size)) !== binary.sha256 || !unchanged()) return refused;
    const child = launch(binary.path);
    if (unchanged()) return ok(child);
    child.on("error", () => { /* The caller gets the refusal. */ });
    child.kill("SIGKILL");
    return refused;
  } catch { return refused; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Keep the contract of `spawn`: a refusal throws. The server gets no cloud access, whoever starts it. */
export const pinnedSpawn = (binary: PinnedBinary, fs: BinaryTrustFs, refuse: () => void, launch: ChildSpawn = spawn): ChildSpawn =>
  (file, args, options) => {
    const started = file === binary.path ? startPinned(binary, fs, path =>
      launch(path, args, { ...options, env: { ...options.env, OLLAMA_NO_CLOUD: "1" } })) : err("binary_refused" as const);
    if (started.ok) return started.value;
    refuse();
    throw new Error(started.error);
  };
