import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCheck, type CheckOptions } from "../../e2e/gates/cursor-live-check.js";
import { LOOKUP_TOOL } from "../../e2e/gates/cursor-live-scenarios.js";
import { installCursorServe, type FakeSdkSendScript } from "./cursor-fake-sdk.js";
import { writeSignIn } from "./cursor-host-child.js";

const pair = (plugin: boolean): FakeSdkSendScript["sends"][number] => [
  ["sleep", 800], ["counted", "first"], ["read", "first", "alpha", "alpha.txt"],
  plugin ? ["tool", "first", "lookup", LOOKUP_TOOL, { number: 1 }] : ["read", "first", "beta", "beta.txt"],
  ["sampleReply"], ["counted", "second"],
];
export const sampleScripts: readonly FakeSdkSendScript[] = [
  { firstPromptIncludes: "First load one tool:", sends: [[
    ["sleep", 800], ["counted", "search"], ["tool", "search", "load", "ToolSearch", { query: `select:${LOOKUP_TOOL}` }], ["hang"],
  ], pair(true)] },
  { sends: [pair(false)] },
];

type DryRunOptions = Pick<Extract<CheckOptions, { mode: "dry-run" }>, "clock" | "signal"> & {
  readonly scripts?: readonly FakeSdkSendScript[];
  readonly sdk?: Readonly<Record<string, unknown>>;
  readonly client?: Extract<CheckOptions, { mode: "dry-run" }>["client"];
  readonly parent?: string;
};

const fakeClient = { command: process.execPath, args: ["--import", import.meta.resolve("tsx"), "--import",
  import.meta.resolve("./network-guard.mjs"), fileURLToPath(new URL("../../e2e/gates/cursor-live-fake-client.ts", import.meta.url))] };

export async function fixture(options: DryRunOptions = {}) {
  const scratchRoot = await mkdtemp(join(await realpath(options.parent ?? tmpdir()), "cursor-dry-"));
  const install = installCursorServe();
  const remove = async () => {
    try { install.remove(); }
    finally { await rm(scratchRoot, { recursive: true, force: true }); }
  };
  try {
    writeSignIn(join(scratchRoot, "cache/subswitch/cursor-sdk/home"));
    install.configure({ ...options.sdk, sendScripts: options.scripts ?? sampleScripts });
  } catch (error) {
    await remove();
    throw error;
  }
  const { client = fakeClient, clock, signal } = options;
  const run = () => runCheck({ mode: "dry-run", root: dirname(install.roots[0] ?? ""), scratchRoot, evidenceRoot: scratchRoot,
    client, ...(clock === undefined ? {} : { clock }), ...(signal === undefined ? {} : { signal }) });
  const reportText = async () => {
    const folders = (await readdir(scratchRoot)).filter((name) => name.startsWith("cursor-check-"));
    const [folder] = folders;
    assert.ok(folders.length === 1 && folder !== undefined);
    return readFile(join(scratchRoot, folder, "report.json"), "utf8");
  };
  return { hosts: install.hosts, run, reportText, remove };
}
