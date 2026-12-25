import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { removeOldSignInCopies } from "./cursor-sdk-sign-in.js";
import { sweepCursorStores } from "./cursor-sdk-stores.js";
import { err, ok, type Result } from "./result.js";
import { checkStateOutsideRepository, isPrivateFolder, subswitchStateDir, subswitchStatePath } from "./routing/state-dir.js";

export type CursorFolderFault = "state_folder" | "state_in_repository";

export interface CursorHostFolders {
  readonly home: string;
  readonly cwd: string;
  /** The empty folder for PATH. */
  readonly path: string;
  /** Each start gets its own store, because a host removes the content of its store. */
  readonly store: string;
}

interface FolderOptions {
  /** The port of the relay, or a command with no port. */
  readonly scope: number | "commands";
  /** Give false while another relay on this port can be alive. */
  readonly sweep: () => boolean;
}

type Env = Readonly<NodeJS.ProcessEnv>;
const ROOT = "cursor-sdk";

/** The home folder of each host. It holds the stored sign-in. */
export const cursorHostHome = (env: Env, home: string): string => join(subswitchStatePath(env, home), ROOT, "home");

const makePrivate = (path: string): boolean => {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return isPrivateFolder(lstatSync(path));
};

/** The folders of the Cursor CLI route in earlier versions. No code uses them now. */
const OLD_ROUTE_FOLDERS = ["cursor", "cursor-cwd", "cursor-config"];

/** Remove what an earlier version left. A folder that is not private stays as it is and does not stop a start. */
const removeOldRouteFolders = (stateDir: string): void => {
  for (const name of OLD_ROUTE_FOLDERS) {
    const folder = join(stateDir, name);
    try { if (sweepCursorStores(folder)) rmdirSync(folder); } catch { /* The next start removes the rest. */ }
  }
};

const outsideRepository = (path: string): Result<void, CursorFolderFault> => {
  const checked = checkStateOutsideRepository(path);
  return checked.ok ? checked : err(checked.error === "state_in_repository" ? checked.error : "state_folder");
};

/** Make and check the folders of one host. Check the repository first, so that a refused start makes no folder. */
export const prepareCursorHostFolders = async (
  env: Env, home: string, { scope, sweep }: FolderOptions,
): Promise<Result<CursorHostFolders, CursorFolderFault>> => {
  const state = outsideRepository(subswitchStatePath(env, home));
  if (!state.ok) return state;
  const stateDir = await subswitchStateDir(env, home);
  if (!stateDir.ok) return err("state_folder");
  const root = join(stateDir.value, ROOT);
  const own = join(root, String(scope));
  const stores = join(own, "store");
  const folders = { home: join(root, "home"), cwd: join(own, "cwd"), path: join(own, "path"), store: join(stores, randomUUID()) };
  try {
    if (![root, folders.home, own, folders.cwd, folders.path, stores].every(makePrivate)) return err("state_folder");
    for (const folder of [folders.home, folders.cwd]) {
      const checked = outsideRepository(folder);
      if (!checked.ok) return checked;
    }
    removeOldSignInCopies(folders.home);
    if (sweep()) {
      if (!sweepCursorStores(stores)) return err("state_folder");
      removeOldRouteFolders(stateDir.value);
    }
    return makePrivate(folders.store) ? ok(folders) : err("state_folder");
  } catch {
    return err("state_folder");
  }
};

export const removeCursorHostStore = ({ store }: Pick<CursorHostFolders, "store">): void => {
  try { rmSync(store, { recursive: true }); } catch { /* The next start removes the rest. */ }
};

const PASSED_NAME = /^(?:USER|LOGNAME|LANG|TMPDIR|LC_[A-Z]+)$/;

/** The full env of a host. No other name of the relay reaches it. */
export const cursorHostEnv = (
  source: Env, { home, path }: Pick<CursorHostFolders, "home" | "path">, modelCatalog: string,
): NodeJS.ProcessEnv => {
  const env = { ...source };
  for (const name of Object.keys(env)) if (!PASSED_NAME.test(name)) Reflect.deleteProperty(env, name);
  return {
    ...env, HOME: home, PATH: path, NO_OPEN_BROWSER: "1", CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON: modelCatalog,
    // Node copies the value of the relay if this entry is absent.
    NODE_V8_COVERAGE: undefined,
  };
};
