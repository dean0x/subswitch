import { lstat } from "node:fs/promises";
import { readCliFirstLine } from "./cli-process.js";
import type { ProviderConfigs } from "./config.js";
import { DEVIN_STATUS_MAX_BYTES, DEVIN_STATUS_TIMEOUT_MS } from "./devin-contract.js";
import type { DevinCommandDeps, DevinCommandFolders, DevinRunner } from "./devin-runner.js";
import { checkDevinState, withDevinCommandFolders } from "./devin-workspace.js";
import { err } from "./result.js";

export const DEVIN_SYSTEM_FILE = "/Library/Application Support/Devin/system.json";
const unknown = "unknown" as const;
type SignIn = "signed in" | "signed out" | typeof unknown;
const signedIn = Buffer.from("Logged in");
const signedOut = Buffer.from("Not logged in.");

const classify = (line: Buffer): SignIn => {
  const first = line.at(-1) === 13 ? line.subarray(0, -1) : line;
  if (first.subarray(0, signedIn.length).equals(signedIn)) return "signed in";
  return first.equals(signedOut) ? "signed out" : unknown;
};

const checkSignIn = async (runner: DevinRunner, folders: DevinCommandFolders) => {
  const child = await runner.start({ kind: "auth-status", folders });
  if (!child.ok) return err(unknown);
  const result = await readCliFirstLine<SignIn, "process_exited" | "acp_protocol" | "start_failed" | typeof unknown>(child.value, {
    maxBytes: DEVIN_STATUS_MAX_BYTES, timeoutMs: DEVIN_STATUS_TIMEOUT_MS,
    failed: unknown, aborted: unknown, timeout: unknown, waitForStop: true,
  }, classify);
  return result.ok ? result : err(unknown);
};

const unavailable = err({ code: "controls_unavailable" } as const);

/** Read the install layout only: start no program and make no folder. */
export const inspectDevinLayout = (slice: ProviderConfigs["devin"], deps: DevinCommandDeps | undefined) =>
  deps === undefined ? unavailable : deps.runner(slice.binaryPath).checkLayout();

export const inspectDevin = async (slice: ProviderConfigs["devin"], deps: DevinCommandDeps | undefined) => {
  if (deps === undefined) return { version: unavailable, managed: false, signIn: unknown } as const;
  const state = checkDevinState(deps.stateDir);
  const managed = await lstat(DEVIN_SYSTEM_FILE).then(() => true, () => false);
  if (!state.ok) return { version: state, managed, signIn: unknown } as const;
  const runner = deps.runner(slice.binaryPath);
  const layout = runner.checkLayout();
  if (!layout.ok) return { version: layout, managed, signIn: unknown } as const;
  const version = await withDevinCommandFolders(deps.stateDir, folders => runner.checkVersion(folders));
  const binaryPath = version.ok ? version.value.binaryPath : layout.value.binaryPath;
  if (!version.ok) return { binaryPath, version, managed, signIn: unknown } as const;
  const result = await withDevinCommandFolders(deps.stateDir, folders => checkSignIn(runner, folders));
  return { binaryPath, version, managed, signIn: result.ok ? result.value : unknown } as const;
};
