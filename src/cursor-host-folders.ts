import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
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

const privateFolders = (...paths: readonly string[]): boolean => paths.every((path) => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat !== undefined && isPrivateFolder(stat);
});

const removeOldRouteFolders = (stateDir: string, port: number): void => {
  // A legacy relay can start before it makes a port folder. Keep its shared parents and cursor-cwd.
  for (const name of ["cursor", "cursor-config"]) {
    const parent = join(stateDir, name);
    const own = join(parent, String(port));
    try {
      if (privateFolders(stateDir, parent, own)) rmSync(own, { recursive: true });
    } catch { /* The next sweep can remove the rest. */ }
  }
};

// The SDK can make a folder with read access outside the account. Its private home protects it.
const ownSdkFolder = (stat: Stats | undefined): boolean =>
  stat !== undefined && stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o022) === 0;

const removeHomeProject = ({ home, cwd }: Pick<CursorHostFolders, "home" | "cwd">): void => {
  const root = dirname(home);
  const dot = join(home, ".cursor");
  const projects = join(dot, "projects");
  try {
    if (!privateFolders(dirname(root), root, home, dirname(cwd), cwd)) return;
    if (![dot, projects].every((path) => ownSdkFolder(lstatSync(path, { throwIfNoEntry: false })))) return;
    // Use the rule from SDK 1.6.1 workspace-paths.js and the real cwd of the child.
    const name = realpathSync(cwd).replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (name === "") return;
    const project = join(projects, name);
    if (ownSdkFolder(lstatSync(project, { throwIfNoEntry: false }))) rmSync(project, { recursive: true });
  } catch { /* The next sweep can remove the rest. */ }
};

const outsideRepository = (path: string): Result<void, CursorFolderFault> => {
  const checked = checkStateOutsideRepository(path);
  return checked.ok ? checked : err(checked.error === "state_in_repository" ? checked.error : "state_folder");
};

/** Make and check the folders of one host. Check the repository first, so that a refused start makes no folder. */
export const prepareCursorHostFolders = async (
  env: Env, home: string, { scope, sweep }: FolderOptions,
): Promise<Result<CursorHostFolders, CursorFolderFault>> => {
  if (scope !== "commands" && (!Number.isInteger(scope) || scope < 1 || scope > 65_535)) return err("state_folder");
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
    if (scope !== "commands" && sweep()) {
      if (!sweepCursorStores(stores)) return err("state_folder");
      removeHomeProject(folders);
      removeOldRouteFolders(stateDir.value, scope);
    }
    return makePrivate(folders.store) ? ok(folders) : err("state_folder");
  } catch {
    return err("state_folder");
  }
};

export const removeCursorHostStore = (folders: CursorHostFolders, removeProject: boolean): void => {
  const { home, cwd, store } = folders;
  const root = dirname(home);
  try {
    if (privateFolders(dirname(root), root, dirname(cwd), dirname(store), store)) rmSync(store, { recursive: true });
  } catch { /* The next sweep can remove the rest. */ }
  if (removeProject) removeHomeProject(folders);
};

const PASSED_NAME = /^(?:USER|LOGNAME|LANG|TMPDIR|LC_[A-Z]+)$/;

/** The full env of a host. No other name of the relay reaches it. */
export const cursorHostEnv = (
  source: Env, { home, path, store }: Pick<CursorHostFolders, "home" | "path" | "store">, modelCatalog: string,
): NodeJS.ProcessEnv => {
  const env = { ...source };
  for (const name of Object.keys(env)) if (!PASSED_NAME.test(name)) Reflect.deleteProperty(env, name);
  return {
    ...env, HOME: home, PATH: path, CURSOR_DATA_DIR: store, NO_OPEN_BROWSER: "1", CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON: modelCatalog,
    // Node copies the value of the relay if this entry is absent.
    NODE_V8_COVERAGE: undefined,
  };
};
