import { lstatSync, realpathSync, type Stats } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { xdgBaseDir } from "../config.js";
import { err, ok, type Result } from "../result.js";

export type StateDirFault = "state_folder_not_private" | "state_folder_unavailable";
export type StateRepositoryFault = "state_in_repository" | "state_folder_unavailable";

const MAX_STATE_DEPTH = 128;

/**
 * A folder is private when it is a real folder and not a symbolic link, has no group or
 * other access bits, and belongs to the user of this process. Give it an lstat result.
 */
export const isPrivateFolder = (stat: Stats): boolean => {
  const uid = process.getuid?.();
  return stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0 && (uid === undefined || stat.uid === uid);
};

export const subswitchStatePath = (env: Readonly<NodeJS.ProcessEnv>, home: string): string =>
  join(xdgBaseDir(env["XDG_CACHE_HOME"], join(home, ".cache")), "subswitch");

/**
 * The private Subswitch state folder: `subswitch` under XDG_CACHE_HOME when that is an
 * absolute path, else under `<home>/.cache`, the root of the action control and limit
 * folders. It makes a missing folder with mode 0700 and refuses a folder that is not
 * private. It fails closed: a relative home or a folder it can not make or check gives
 * an error, never a path. The caller gives `env` and `home`, so a test names its own folder.
 */
export const subswitchStateDir = async (
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): Promise<Result<string, StateDirFault>> => {
  if (!isAbsolute(home)) return err("state_folder_unavailable");
  return ensureStateDir(subswitchStatePath(env, home));
};

export const ensureStateDir = async (path: string): Promise<Result<string, StateDirFault>> => {
  if (!isAbsolute(path)) return err("state_folder_unavailable");
  try {
    await mkdir(path, { recursive: true, mode: 0o700 });
    return isPrivateFolder(await lstat(path)) ? ok(path) : err("state_folder_not_private");
  } catch {
    return err("state_folder_unavailable");
  }
};

/**
 * Refuse a state path that is inside a git repository. The path does not have to exist.
 * Check both the given path and the real ancestors of its nearest existing folder.
 */
export const checkStateOutsideRepository = (stateDir: string): Result<void, StateRepositoryFault> => {
  if (!isAbsolute(stateDir) || stateDir.includes("\0")) return err("state_folder_unavailable");
  let canonical: string | undefined;
  const scan = (start: string, findCanonical: boolean): Result<void, StateRepositoryFault> => {
    let path = start;
    for (let depth = 0; depth < MAX_STATE_DEPTH; depth++) {
      if (lstatSync(join(path, ".git"), { throwIfNoEntry: false }) !== undefined) return err("state_in_repository");
      if (findCanonical && canonical === undefined && lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
        const real = realpathSync(path);
        if (!lstatSync(real).isDirectory()) return err("state_folder_unavailable");
        canonical = real === path ? start : real;
      }
      const parent = dirname(path);
      if (parent === path) return ok(undefined);
      path = parent;
    }
    return err("state_folder_unavailable");
  };
  const given = normalize(stateDir);
  try {
    const checked = scan(given, true);
    if (!checked.ok) return checked;
    if (canonical === undefined) return err("state_folder_unavailable");
    return canonical === given ? ok(undefined) : scan(canonical, false);
  } catch {
    return err("state_folder_unavailable");
  }
};
