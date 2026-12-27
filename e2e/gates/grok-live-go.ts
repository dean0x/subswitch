import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, renameSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../../src/result.js";
import { LIMITS } from "./grok-live-budget.js";

export const GO_FILE = "grok-live-2.go";
export const PHRASE = `start Grok live check part 2: ${LIMITS.starts} starts, ${LIMITS.prompts} prompts, ${LIMITS.modelCalls} model calls, ${LIMITS.totalMs / 1000} seconds`;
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

/** Use up the exact file that passed the check. One go is one run. */
export const consumeGo = (scratch: string): Result<void, GoError> => {
  const path = join(scratch, GO_FILE), used = `${path}.used-${randomUUID()}`;
  const checked = readGo(path, PHRASE, Date.now());
  if (!checked.ok) return checked;
  try { renameSync(path, used); } catch { return err("go_invalid"); }
  const taken = readGo(used, PHRASE, Date.now());
  const expected = checked.value;
  return taken.ok && taken.value.dev === expected.dev && taken.value.ino === expected.ino
    && taken.value.mtimeNs === expected.mtimeNs ? ok(undefined) : err("go_invalid");
};

export const isSha = (sha: string): boolean => /^[0-9a-f]{40}$/u.test(sha);
const CODE = ["src", "package-lock.json"], PROBE = ["e2e/gates", "test/helpers"];
/** The code must be the code of the named commit. The code and the files of this check must have no open change. */
export const checkTree = (sha: string, git: (args: readonly string[]) => string | undefined): boolean =>
  isSha(sha) && git(["rev-parse", "--verify", `${sha}^{commit}`])?.trim() === sha
  && git(["diff", "--quiet", sha, "HEAD", "--", ...CODE]) === ""
  && git(["status", "--porcelain=v1", "--untracked-files=all", "--", ...CODE, ...PROBE]) === "";
