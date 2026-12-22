import { closeSync, constants, fstatSync, openSync, readSync, type Stats } from "node:fs";
import { err, ok, type Result } from "./result.js";

export interface BoundedFileReadError {
  readonly reason: "size" | "read";
  readonly message: string;
}

export interface BoundedFileReadOptions {
  readonly noFollow?: boolean;
  readonly acceptStat?: (stat: Stats) => boolean;
}

export const isEnoent = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

/** Read one regular file. Return undefined only if the open reports ENOENT. */
export function readBoundedRegularFile(
  path: string, cap: number, options?: BoundedFileReadOptions,
): Result<Buffer | undefined, BoundedFileReadError> {
  if (!Number.isSafeInteger(cap) || cap < 0) return err({ reason: "read", message: "invalid file cap" });
  let fd: number;
  try {
    const linkFlag = options?.noFollow ? constants.O_NOFOLLOW : 0;
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | linkFlag);
  } catch (cause) {
    return isEnoent(cause) ? ok(undefined) : err({ reason: "read", message: String(cause) });
  }
  try {
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || options?.acceptStat?.(stat) === false) {
        return err({ reason: "read", message: "not a safe regular file" });
      }
      if (stat.size > cap) return err({ reason: "size", message: `file exceeds ${cap} bytes` });
      const bytes = Buffer.alloc(stat.size + 1);
      const read = readSync(fd, bytes, 0, bytes.length, 0);
      if (read !== stat.size) return err({ reason: "read", message: "file size changed" });
      return ok(bytes.subarray(0, read));
    } finally {
      closeSync(fd);
    }
  } catch (cause) {
    return err({ reason: "read", message: String(cause) });
  }
}
