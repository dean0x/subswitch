import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const ENTRY = "cursor-sdk-host.ts";
const LOCAL_IMPORT = /\b(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)\.js"/g;
const PACKAGE_IMPORT = /\bfrom\s*"([a-z][a-z-]*)"/g;
const MAX_FILES = 200;

export interface FakeSdkInstall {
  /** The host entry in an install tree of npm, next to a fake SDK that the real loader accepts. */
  readonly entry: string;
  readonly roots: readonly string[];
  readonly base: string;
  remove(): void;
}

/** Write a fake SDK package. */
export const writeFakeSdk = (modules: string): void => {
  const sdk = join(modules, "@cursor/sdk");
  mkdirSync(join(sdk, "dist/esm"), { recursive: true, mode: 0o755 });
  writeFileSync(join(sdk, "package.json"), JSON.stringify({
    name: "@cursor/sdk", version: "1.6.1", type: "module", exports: { ".": { import: "./dist/esm/index.js" } },
  }));
  copyFileSync(join(REPO, "test/fixtures/cursor-sdk.mjs"), join(sdk, "dist/esm/index.js"));
};

/**
 * Install the current source of the host, without a build. The files must be JavaScript, because a loader hook
 * for TypeScript starts a program, and the host can start none.
 */
export const installCursorHost = (): FakeSdkInstall => {
  // The loader refuses a shared parent folder such as /tmp on Linux.
  const parent = process.platform === "darwin" ? realpathSync(tmpdir()) : join(REPO, "node_modules");
  const base = mkdtempSync(join(parent, "cursor-sdk-host-"));
  const root = join(base, "lib/node_modules/subswitch");
  const modules = join(root, "node_modules");
  writeFakeSdk(modules);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "subswitch", type: "module" }));
  const files = new Set([ENTRY]);
  const packages = new Set<string>();
  // The set also visits the files that this loop adds.
  for (const file of files) {
    if (files.size > MAX_FILES) throw new Error("The host loads too many files");
    const code = stripTypeScriptTypes(readFileSync(join(REPO, "src", file), "utf8"), { mode: "transform" });
    for (const [, name = ""] of code.matchAll(LOCAL_IMPORT)) files.add(join(dirname(file), `${name}.ts`));
    for (const [, name = ""] of code.matchAll(PACKAGE_IMPORT)) packages.add(name);
    const target = join(root, "dist", file.replace(/\.ts$/, ".js"));
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
    writeFileSync(target, code);
  }
  for (const name of packages) symlinkSync(join(REPO, "node_modules", name), join(modules, name));
  return {
    entry: join(root, "dist", ENTRY.replace(/\.ts$/, ".js")), roots: [modules], base,
    remove: () => rmSync(base, { recursive: true, force: true }),
  };
};
