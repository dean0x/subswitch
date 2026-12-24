import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { cleanUp } from "./clean-up.js";
import { cliChildCommand, type CliChildFolders, type CliChildOptions } from "./cli-child.js";
import type { FakeSdkServeInstall } from "./cursor-fake-sdk.js";
import { storedSignIn } from "./cursor-host-child.js";

/** Texts that no command shows and no command writes. */
export const PRIVATE = { name: "marker-account-name", email: "marker-person@example.test", error: "marker-sdk-error-text" };
export const privateSignIn = (fields: Readonly<Record<string, unknown>> = {}) => storedSignIn({ name: PRIVATE.name, email: PRIVATE.email, ...fields });

/** Start a command of the install. It can start only the SDK host of the install, which loads the fake SDK. */
export const installedCommand = (install: FakeSdkServeInstall, env: Readonly<Record<string, string>> = {}): CliChildOptions & { readonly timeoutMs: number } => ({
  entry: install.cli, allowNodeArgs: [install.entry], timeoutMs: 15_000,
  env: { NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0", ...env },
});

export const cursorFolders = (folders: Pick<CliChildFolders, "cacheHome">) => {
  const root = join(folders.cacheHome, "subswitch/cursor-sdk");
  const record = join(root, "commands/cwd/sdk-record.jsonl");
  return {
    root, home: join(root, "home"), authFile: join(root, "home/.cursor/sdk/auth.json"), record,
    stores: (scope: number | "commands" = "commands"): readonly string[] => {
      const path = join(root, String(scope), "store");
      return existsSync(path) ? readdirSync(path, { recursive: true, encoding: "utf8" }).sort() : [];
    },
    /** The calls that the fake SDK got from a command. */
    calls: (): readonly string[] => existsSync(record)
      ? readFileSync(record, "utf8").split("\n").filter(Boolean).map((line): string => JSON.parse(line).kind) : [],
  };
};

const isAlive = (pid: number): boolean => {
  try { return process.kill(pid, 0); } catch { return false; }
};
/** Check that each host from this index on is gone, and that no command store stays. */
export const checkNoHostStays = (install: FakeSdkServeInstall, folders: CliChildFolders, from = 0): void => {
  assert.deepEqual(install.hosts().slice(from).filter(isAlive), []);
  assert.deepEqual(cursorFolders(folders).stores(), []);
};

const until = async (label: string, done: () => boolean): Promise<void> => {
  const end = performance.now() + 8_000;
  while (!done()) {
    if (performance.now() > end) throw new Error(`The test did not see ${label}`);
    await delay(5);
  }
};

/** Start a command and keep its process, so that a test can stop it. */
export const startCommand = (t: TestContext, folders: CliChildFolders, args: readonly string[], options: CliChildOptions) => {
  const { file, args: command, cwd, env } = cliChildCommand(folders, args, options);
  const child = spawn(file, command, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  cleanUp(t, () => { child.kill("SIGKILL"); });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (chunk: string) => { output = (output + chunk).slice(-64 * 1024); });
  let ended: readonly [number | null, NodeJS.Signals | null] | undefined;
  child.once("close", (code, signal) => { ended = [code, signal]; });
  return {
    child, output: () => output, until,
    waitFor: (text: string) => until(text, () => output.includes(text)),
    end: async () => {
      await until("the end of the command", () => ended !== undefined);
      return ended;
    },
  };
};

/** Check that no private text is in an output, or in a file of the home folder. The fake SDK writes two files that hold it. */
export const checkPrivate = (folders: CliChildFolders, texts: readonly string[], ...outputs: readonly string[]): void => {
  const { authFile, record } = cursorFolders(folders);
  const files = readdirSync(folders.home, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => path !== authFile && path !== record);
  const all = [...outputs, ...files.map((path) => readFileSync(path, "utf8"))];
  for (const text of [...Object.values(PRIVATE), ...texts]) assert.ok(!all.some((value) => value.includes(text)), "A private text is in an output or a file");
  for (const output of outputs) assert.ok(!output.includes(authFile), "The path of the auth file is in an output");
};
