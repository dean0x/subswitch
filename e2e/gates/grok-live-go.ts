import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, renameSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../../src/result.js";

export const GO_FILE = "grok-live.go";
const GO_AGE_MS = 24 * 60 * 60 * 1000;

export type GoError = "go_missing" | "go_invalid" | "go_age" | "phrase_mismatch";
interface GoStat { readonly dev: bigint; readonly ino: bigint; readonly mtimeNs: bigint }

// Do not follow a link or wait on a special file. Read at most the phrase and two extra bytes.
const readGo = (path: string, phrase: string, now: number): Result<GoStat, GoError> => {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { return err((error as NodeJS.ErrnoException).code === "ENOENT" ? "go_missing" : "go_invalid"); }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.uid !== BigInt(process.getuid?.() ?? -1) || (stat.mode & 0o7777n) !== 0o600n || stat.nlink !== 1n) return err("go_invalid");
    const age = now - Number(stat.mtimeMs);
    if (age < 0 || age > GO_AGE_MS) return err("go_age");
    const bytes = Buffer.alloc(Buffer.byteLength(phrase) + 2);
    const read = readSync(fd, bytes);
    const text = bytes.subarray(0, read).toString("utf8");
    return BigInt(read) === stat.size && (text === phrase || text === `${phrase}\n`) ? ok(stat) : err("phrase_mismatch");
  } catch { return err("go_invalid"); }
  finally { closeSync(fd); }
};

export const checkGo = (scratch: string, phrase: string, now = Date.now()): Result<GoStat, GoError> => readGo(join(scratch, GO_FILE), phrase, now);

/** Use up the exact file that passed the check. One go is one run. */
export const takeGo = (scratch: string, phrase: string, expected: GoStat): boolean => {
  const same = (found: Result<GoStat, GoError>) => found.ok && found.value.dev === expected.dev && found.value.ino === expected.ino
    && found.value.mtimeNs === expected.mtimeNs;
  const path = join(scratch, GO_FILE), used = `${path}.used-${randomUUID()}`;
  if (!same(readGo(path, phrase, Date.now()))) return false;
  try { renameSync(path, used); } catch { return false; }
  return same(readGo(used, phrase, Date.now()));
};
