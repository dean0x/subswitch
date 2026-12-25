import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { MAX_BINARY_PARENT_DEPTH } from "./binary-trust.js";
import { err, ok, type Result } from "./result.js";

export const DEVIN_CONFIG_KEY = "providers.devin";
const PROJECT_NAME = "subswitch.config.json";
const REPOSITORY_MARKERS = [".git", ".hg", ".jj"] as const;

export const comparableConfigPath = (path: string, platform: NodeJS.Platform): string =>
  platform === "darwin" || platform === "win32" ? path.normalize("NFC").toLowerCase() : path;

const defaultPath = (accountHome: () => string): string => {
  try {
    const home = accountHome();
    return isAbsolute(home) && !home.includes("\0") ? join(home, ".config", "subswitch", "config.json") : "";
  } catch { return ""; }
};

export const devinConfigSourceRefusal = (path: string, reason: string, defaultUserPath = defaultPath(() => userInfo().homedir)) =>
  `${DEVIN_CONFIG_KEY} not allowed at ${path}: ${reason}. Put this key in ${defaultUserPath || "<account home>/.config/subswitch/config.json"}. ` +
  "If SUBSWITCH_CONFIG or XDG_CONFIG_HOME changes the path, select an accepted user config or unset both variables.";

const inRepository = (path: string): Result<boolean, "depth"> => {
  let folder = dirname(path);
  for (let depth = 0; depth < MAX_BINARY_PARENT_DEPTH; depth++) {
    if (REPOSITORY_MARKERS.some(marker => lstatSync(join(folder, marker), { throwIfNoEntry: false }) !== undefined)) return ok(true);
    const parent = dirname(folder);
    if (parent === folder) return ok(false);
    folder = parent;
  }
  return err("depth");
};

/** Check only the selected config path. Do not read files in its parent folders. */
export const checkDevinConfigSource = (path: string, project: boolean,
  accountHome: () => string = () => userInfo().homedir, realpath: (path: string) => string = realpathSync.native,
): Result<void, string> => {
  const userPath = defaultPath(accountHome);
  const refuse = (reason: string) => err(devinConfigSourceRefusal(path, reason, userPath));
  const fault = "Subswitch could not check the config source";
  if (project) return refuse("this is a project configuration");
  if (userPath === "" || path.includes("\0")) return refuse(fault);
  const given = resolve(path);
  // A parent segment across a link can select a different file than its normalized path.
  const hasParentSegment = path.split(process.platform === "win32" ? /[\\/]/ : sep).includes("..");
  if (given === userPath && !hasParentSegment) return ok(undefined);
  const isProjectName = (name: string) => comparableConfigPath(basename(name), process.platform) === PROJECT_NAME;
  try {
    if (isProjectName(given)) return refuse(`the file name is ${PROJECT_NAME}`);
    let real: string | undefined;
    if (hasParentSegment || lstatSync(path, { throwIfNoEntry: false }) !== undefined) real = realpath(path);
    else {
      let folder = dirname(given), suffix = basename(given);
      for (let depth = 0; depth < MAX_BINARY_PARENT_DEPTH; depth++) {
        if (lstatSync(folder, { throwIfNoEntry: false }) !== undefined) { real = join(realpath(folder), suffix); break; }
        const parent = dirname(folder);
        if (parent === folder) break;
        suffix = join(basename(folder), suffix);
        folder = parent;
      }
    }
    if (real === undefined) return refuse(fault);
    if (isProjectName(real)) return refuse(`the file name is ${PROJECT_NAME}`);
    for (const selected of new Set([given, real])) {
      const checked = inRepository(selected);
      if (!checked.ok) return refuse(fault);
      if (checked.value) return refuse("the file is in a repository");
    }
    return ok(undefined);
  } catch { return refuse(fault); }
};
