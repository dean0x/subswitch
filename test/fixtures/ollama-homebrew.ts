import { normalize } from "node:path";
import type { AppBundleTrustFs } from "../../src/binary-trust.js";

const root = "/opt/homebrew";
const link = `${root}/bin/ollama`;
const target = "../Cellar/ollama/0.40.23/bin/ollama";
const executable = normalize(`${root}/bin/${target}`);
const shared = new Set([`${root}/bin`, `${root}/Cellar`]);
const dirs = new Set(["/", "/opt", root, ...shared, `${root}/Cellar/ollama`,
  `${root}/Cellar/ollama/0.40.23`, `${root}/Cellar/ollama/0.40.23/bin`]);

export function homebrewOllama(lookups: string[] = []): AppBundleTrustFs {
  return {
    platform: "darwin", uid: 501,
    realpath(path) {
      lookups.push(path);
      if (path === link) return executable;
      if (normalize(path) === executable) return executable;
      throw Object.assign(new Error("No fixture path"), { code: "ENOENT" });
    },
    lstat(path) {
      const entry = normalize(path);
      return { uid: entry === "/" || entry === "/opt" ? 0 : 501, gid: 80,
        mode: shared.has(entry) ? 0o775 : 0o755,
        isFile: () => entry === executable, isDirectory: () => dirs.has(entry), isSymbolicLink: () => entry === link };
    },
    checkExecutable: () => {}, readlink: () => target, readBundleExecutable: () => undefined,
  };
}
