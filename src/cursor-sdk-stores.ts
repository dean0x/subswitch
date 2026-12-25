import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isPrivateFolder } from "./routing/state-dir.js";

/** Remove the content of a folder, such as the stores of old hosts. Return false if the folder is not a private folder. */
export const sweepCursorStores = (store: string): boolean => {
  try {
    if (!isPrivateFolder(lstatSync(store))) return false;
    for (const name of readdirSync(store)) rmSync(join(store, name), { recursive: true });
    return true;
  } catch {
    return false;
  }
};
