import { lstatSync, realpathSync } from "node:fs";
import type { BinaryTrustFs } from "../../src/binary-trust.js";

/** Read real files without their owner and shared write bits. The Node folder of a CI runner can permit shared writes. */
export const hookFileFs: BinaryTrustFs = {
  uid: process.getuid?.(), realpath: realpathSync, checkExecutable: () => {},
  lstat: (path) => {
    const stat = lstatSync(path);
    return { isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), uid: 0, mode: stat.mode & ~0o022 };
  },
};
