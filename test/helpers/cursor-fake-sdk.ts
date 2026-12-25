import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveTrustedTreePath } from "../../src/binary-trust.js";
import { CLI_ENTRY } from "./cli-child.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const ENTRY = "cursor-sdk-host.ts";
const CLI = basename(CLI_ENTRY);
const LOCAL_IMPORT = /\b(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)\.js"/g;
const PACKAGE_IMPORT = /\b(?:from\s*|import\()"((?:@[a-z-]+\/)?[a-z][a-z-]*)"/g;
const MAX_FILES = 300;

/** Select the steps of each send in one host by text in its first prompt. Put the default last. */
export interface FakeSdkSendScript {
  readonly firstPromptIncludes?: string;
  readonly sends: readonly (readonly (readonly [step: string, ...args: readonly unknown[]])[])[];
}

export interface FakeSdkInstall {
  /** Loads the network guard and then the host, in an install tree of npm, next to a fake SDK that the real loader accepts. */
  readonly entry: string;
  readonly roots: readonly string[];
  readonly base: string;
  /** The process ID of each host that started from this install. */
  hosts(): readonly number[];
  /** Settings of the fake SDK for each later host. An env value of the start goes first. */
  configure(settings: Readonly<Record<string, unknown>>): void;
  /** Delete the install. Throw if a program of it tried to leave this machine: the relay ignores the stderr and the exit code of a host. */
  remove(): void;
}

/** An install that also has the command-line program. Its relay finds this SDK and this host next to itself. */
export interface FakeSdkServeInstall extends FakeSdkInstall {
  readonly cli: string;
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
 * The loader refuses a parent folder that other users can write to, such as /tmp on Linux. The host refuses state in a
 * repository, and the loader refuses an install below the working folder. The home folder is the other safe place.
 */
const installParent = (): string => {
  const temporary = resolveTrustedTreePath(realpathSync(tmpdir()), "directory", {
    lstat: lstatSync, realpath: realpathSync, uid: process.getuid?.(), platform: process.platform,
  });
  return temporary.ok ? temporary.value : realpathSync(homedir());
};

const install = (programs: readonly string[]) => {
  const base = mkdtempSync(join(installParent(), "cursor-sdk-host-"));
  try { return fillInstall(base, programs); }
  catch (error) {
    rmSync(base, { recursive: true, force: true });
    throw error;
  }
};

const fillInstall = (base: string, programs: readonly string[]) => {
  const root = join(base, "lib/node_modules/subswitch");
  const modules = join(root, "node_modules");
  writeFakeSdk(modules);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "subswitch", type: "module" }));
  const files = new Set(programs);
  const packages = new Set<string>();
  // The set also visits the files that this loop adds.
  for (const file of files) {
    if (files.size > MAX_FILES) throw new Error("The program loads too many files");
    const code = stripTypeScriptTypes(readFileSync(join(REPO, "src", file), "utf8"), { mode: "transform" });
    for (const [, name = ""] of code.matchAll(LOCAL_IMPORT)) files.add(join(dirname(file), `${name}.ts`));
    for (const [, name = ""] of code.matchAll(PACKAGE_IMPORT)) packages.add(name);
    // The guarded entry has the name of the program. The code of the program is next to it.
    const target = join(root, "dist", file.replace(/\.ts$/, programs.includes(file) ? "-code.js" : ".js"));
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
    writeFileSync(target, code);
  }
  for (const name of packages) {
    mkdirSync(dirname(join(modules, name)), { recursive: true, mode: 0o755 });
    symlinkSync(join(REPO, "node_modules", name), join(modules, name));
  }
  const refusals = join(base, "network-refusals.txt");
  const hosts = join(base, "hosts.txt");
  const settings = join(base, "sdk-settings.json");
  const entryOf = (program: string): string => join(root, "dist", program.replace(/\.ts$/, ".js"));
  for (const program of programs) {
    // The product start of the host has no preload. The dynamic imports keep this order.
    writeFileSync(entryOf(program), [
      `globalThis[Symbol.for("subswitch.test.networkRecord")] = ${JSON.stringify(refusals)};`,
      `await import(${JSON.stringify(import.meta.resolve("./network-guard.mjs"))});`,
      ...(program === ENTRY ? [
        'const { appendFileSync, existsSync, readFileSync } = await import("node:fs");',
        `appendFileSync(${JSON.stringify(hosts)}, \`\${process.pid}\\n\`);`,
        `if (existsSync(${JSON.stringify(settings)})) process.env.FAKE_CURSOR_SDK ??= readFileSync(${JSON.stringify(settings)}, "utf8");`,
        'const { observerProgram } = JSON.parse(process.env.FAKE_CURSOR_SDK ?? "{}");',
        'if (observerProgram === true) {',
        '  const { spawnSync } = await import("node:child_process");',
        '  globalThis[Symbol.for("subswitch.test.observerProgram")] = () => {',
        '    if (existsSync("./missing-observer-program")) throw new Error("Expected no program");',
        '    try { spawnSync("./missing-observer-program", [], { shell: false }); } catch {}',
        '  };',
        '}',
      ] : []),
      `await import("./${program.replace(/\.ts$/, "-code.js")}");`, "",
    ].join("\n"));
  }
  return {
    entry: entryOf(ENTRY), cli: entryOf(CLI), roots: [modules], base,
    hosts: () => existsSync(hosts) ? readFileSync(hosts, "utf8").trim().split("\n").map(Number) : [],
    configure: (value: Readonly<Record<string, unknown>>) => writeFileSync(settings, JSON.stringify(value)),
    remove: () => {
      const refused = existsSync(refusals) ? readFileSync(refusals, "utf8").slice(0, 1000) : "";
      rmSync(base, { recursive: true, force: true });
      if (refused !== "") throw new Error(`The host child left this machine. ${refused}`);
    },
  };
};

/**
 * Install the current source of the host, without a build. The files must be JavaScript, because a loader hook
 * for TypeScript starts a program, and the host can start none.
 */
export const installCursorHost = (): FakeSdkInstall => install([ENTRY]);

/** Install the host and the command-line program. A `serve` child of it uses the product route with the fake SDK. */
export const installCursorServe = (): FakeSdkServeInstall => install([ENTRY, CLI]);
