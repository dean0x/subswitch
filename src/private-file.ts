import {
  closeSync, constants, fstatSync, lstatSync, openSync, renameSync, writeSync, type Stats,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { err, ok, type Result } from "./result.js";
import { isPrivateFolder } from "./routing/state-dir.js";

export interface PrivateFilePath {
  readonly directory: string;
  readonly stem: string;
  readonly extension: string;
}

export interface PrivateFileRotation extends PrivateFilePath {
  readonly maxBytes: number;
  readonly fileCount: number;
  /** Require a private directory chain from this root and exact private file modes. */
  readonly privateRoot?: string | undefined;
}

// NONBLOCK prevents an open on a FIFO from waiting before fstat can refuse it.
const APPEND = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY |
  constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;
const MAX_FILES = 32;
const MAX_PRIVATE_PATH_DEPTH = 8;
const NAME_PART = /^[a-zA-Z0-9_-]+$/;

function pathAt(target: PrivateFilePath, index: number): string {
  if (!NAME_PART.test(target.stem) || !NAME_PART.test(target.extension)) {
    throw new Error("invalid_private_file_name");
  }
  const suffix = index === 0 ? "" : `.${index}`;
  return join(target.directory, `${target.stem}${suffix}.${target.extension}`);
}

function assertPrivateFolder(stat: Stats): void {
  if (!isPrivateFolder(stat) || (stat.mode & 0o7777) !== DIRECTORY_MODE) {
    throw new Error("unsafe_private_directory");
  }
}

export interface StagedPrivateWrite<E = "unsafe_path"> {
  publish(allowed?: () => boolean): Result<void, E>;
  discard(): Promise<void>;
}

/** Sync the contents before publish. Check the guard in the same turn as the rename. */
export async function stagePrivateWrite<E>(
  path: string, contents: string, failure: (cause?: unknown) => E, mayWrite: () => boolean = () => true,
): Promise<Result<StagedPrivateWrite<E>, E>> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  let created = false;
  const discard = async (): Promise<void> => {
    if (created) await unlink(temporary).catch(() => undefined);
  };
  try {
    if (!mayWrite()) return err(failure());
    const file = await open(temporary, "wx", FILE_MODE);
    created = true;
    let staged: Stats | undefined;
    try {
      if (mayWrite()) {
        await file.writeFile(contents);
        await file.sync();
        staged = await file.stat();
      }
    } finally {
      await file.close();
    }
    if (staged === undefined) {
      await discard();
      return err(failure());
    }
    return ok({
      publish(allowed = () => true) {
        try {
          if (!created) return err(failure());
          const current = lstatSync(temporary);
          if (!isPrivateFile(current) || current.dev !== staged.dev || current.ino !== staged.ino ||
              current.size !== staged.size || current.ctimeMs !== staged.ctimeMs || !allowed()) return err(failure());
          renameSync(temporary, path);
          created = false;
          return ok(undefined);
        } catch (cause) {
          return err(failure(cause));
        }
      },
      discard,
    });
  } catch (cause) {
    await discard();
    return err(failure(cause));
  }
}

export function isOwnerControlledFile(stat: Stats, uid: number | undefined): boolean {
  return stat.isFile() && stat.nlink === 1 && (stat.mode & 0o022) === 0 && (uid === undefined || stat.uid === uid);
}

export function isPrivateFile(stat: Stats): boolean {
  const uid = process.getuid?.();
  return stat.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0 &&
    (uid === undefined || uid === stat.uid);
}

function assertPrivateFile(stat: Stats, exactMode = false): void {
  if (!isPrivateFile(stat) || (exactMode && (stat.mode & 0o7777) !== FILE_MODE)) {
    throw new Error("unsafe_private_file");
  }
}

async function prepareDirectory({ directory, privateRoot }: PrivateFileRotation): Promise<void> {
  if (privateRoot === undefined) {
    await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE });
    assertPrivateFolder(await lstat(directory));
    return;
  }

  const childPath = relative(privateRoot, directory);
  const parts = childPath.split(sep);
  if (!isAbsolute(privateRoot) || !childPath || isAbsolute(childPath) || parts[0] === ".." ||
      parts.length > MAX_PRIVATE_PATH_DEPTH || join(privateRoot, childPath) !== directory) {
    throw new Error("invalid_private_directory");
  }
  assertPrivateFolder(await lstat(privateRoot));
  let path = privateRoot;
  for (const part of parts) {
    path = join(path, part);
    try { await mkdir(path, { mode: DIRECTORY_MODE }); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    assertPrivateFolder(await lstat(path));
  }
}

async function rotate(target: PrivateFileRotation, active: string): Promise<void> {
  // Check every slot before the first change to the file names.
  const slots: (string | undefined)[] = [active];
  for (let index = 1; index < target.fileCount; index++) {
    const path = pathAt(target, index);
    try {
      assertPrivateFile(await lstat(path), target.privateRoot !== undefined);
      slots.push(path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      slots.push(undefined);
    }
  }
  const oldest = slots[target.fileCount - 1];
  if (oldest !== undefined) await unlink(oldest);
  for (let index = target.fileCount - 2; index >= 0; index--) {
    const source = slots[index];
    if (source !== undefined) await rename(source, pathAt(target, index + 1));
  }
}

/** The caller serializes appends for each file. The cap applies before each append. */
export async function appendRotatingPrivateFile(target: PrivateFileRotation, data: string): Promise<void> {
  const bytes = Buffer.byteLength(data);
  if (!Number.isSafeInteger(target.maxBytes) || target.maxBytes < 1 || bytes > target.maxBytes ||
      !Number.isInteger(target.fileCount) || target.fileCount < 1 || target.fileCount > MAX_FILES) {
    throw new Error("invalid_private_file_rotation");
  }
  const path = pathAt(target, 0);
  await prepareDirectory(target);
  const exactMode = target.privateRoot !== undefined;

  const file = await open(path, APPEND, FILE_MODE);
  try {
    const stat = await file.stat();
    assertPrivateFile(stat, exactMode);
    if (stat.size + bytes <= target.maxBytes) {
      await file.writeFile(data);
      return;
    }
  } finally {
    await file.close();
  }

  await rotate(target, path);
  const fresh = await open(path, APPEND, FILE_MODE);
  try {
    const stat = await fresh.stat();
    assertPrivateFile(stat, exactMode);
    if (stat.size + bytes > target.maxBytes) throw new Error("private_file_full");
    await fresh.writeFile(data);
  } finally {
    await fresh.close();
  }
}

/** Best-effort append for an exit handler. The next async write handles rotation. */
export function appendPrivateLineSync(target: PrivateFilePath, line: string): Result<void, "private_file_unavailable"> {
  try {
    assertPrivateFolder(lstatSync(target.directory));
    const file = openSync(pathAt(target, 0), APPEND, FILE_MODE);
    try {
      assertPrivateFile(fstatSync(file));
      const written = writeSync(file, line);
      return written === Buffer.byteLength(line) ? ok(undefined) : err("private_file_unavailable");
    } finally {
      closeSync(file);
    }
  } catch {
    return err("private_file_unavailable");
  }
}
