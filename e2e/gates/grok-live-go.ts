import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, renameSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../../src/result.js";
import { LIMITS, SMALL_LIMITS } from "./grok-live-budget.js";

const phrase = (name: string, caps: Readonly<Record<"starts" | "prompts" | "modelCalls" | "totalMs", number>>) =>
  `start Grok live check ${name}: ${caps.starts} starts, ${caps.prompts} prompts, ${caps.modelCalls} model calls, ${caps.totalMs / 1000} seconds`;
/** The go file of each mode. A go file of one mode can not start the other mode. */
export const GO = {
  full: { file: "grok-live-2.go", phrase: phrase("part 2", LIMITS) },
  small: { file: "grok-live-small.go", phrase: phrase("small", SMALL_LIMITS) },
} as const;
export type Mode = keyof typeof GO;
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
export const consumeGo = (scratch: string, mode: Mode = "full"): Result<void, GoError> => {
  const { file, phrase } = GO[mode];
  const path = join(scratch, file), used = `${path}.used-${randomUUID()}`;
  const checked = readGo(path, phrase, Date.now());
  if (!checked.ok) return checked;
  try { renameSync(path, used); } catch { return err("go_invalid"); }
  const taken = readGo(used, phrase, Date.now());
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
