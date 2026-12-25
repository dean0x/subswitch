import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCheck, type CheckOptions } from "../../e2e/gates/cursor-live-check.js";
import { LOOKUP_TOOL } from "../../e2e/gates/cursor-live-scenarios.js";
import { CHAIN } from "../../e2e/gates/cursor-live-work.js";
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

type Send = FakeSdkSendScript["sends"][number];
const WORD = "[a-z]+-[a-f0-9]{8}";
/** Tool steps, each with its count after its tools end. */
const steps = (first: number, last: number, make: (id: string) => Send[number], count = "counted"): Send =>
  Array.from({ length: last - first + 1 }, (_, i) => `step-${first + i}`).flatMap((id): Send => [make(id), ["settle"], [count, id]]);
export const follow = (first: number, last: number, count?: string): Send => steps(first, last, (id) => ["follow", id, id], count);
export const chainReply: Send[number] = ["found", `Remember the word (${WORD})\\.`, `(?:^|\\t)The sample word is (${WORD})\\. The next`, `last file\\. The sample word is (${WORD})\\.`];
const readAlpha: Send = [["read", "first", "read", "alpha.txt"], ["settle"], ["counted", "first"], ["found", `The sample word is (${WORD})\\.`], ["counted", "reply"]];
/** Good answers of the provider for part 2. The key is the ID of the scenario. */
export const workSends = {
  E1: [[...["Read", "Edit", "Write", "Bash"].flatMap((name): Send => [["given", name, name, name], ["settle"], ["counted", name]]),
    ["found", `"new_string":"(${WORD})"`, "^ *(\\d{3})$"], ["counted", "reply"]]],
  E2: [[["given", "first", "agent", "Agent"], ["settle"], ["counted", "first"], ["text", "waiting"], ["counted", "reply"]], readAlpha,
    [["found", `<result>(${WORD})</result>`], ["counted", "last"]]],
  E3: [[["text", "one\ntwo\nthree\n"], ["hang"]], [["found", `Reply with only the word (${WORD})\\.`], ["counted", "reply"]]],
  L6: [follow(1, CHAIN.rotated.files), [...follow(CHAIN.rotated.rotateModelSteps + 1, CHAIN.rotated.files), chainReply, ["counted", "reply"]]],
  L5: [[...follow(1, CHAIN.long.files, "sized"), chainReply, ["sized", "reply"]]],
  L4: [readAlpha],
} as const satisfies Readonly<Record<string, readonly Send[]>>;
type WorkSends = Readonly<Record<keyof typeof workSends, readonly Send[]>>;
/** The fake SDK takes the first match, so the default is last. */
export const workScripts = (changed: Partial<WorkSends> = {}): readonly FakeSdkSendScript[] => {
  const { E1, E2, E3, L6, L5, L4 }: WorkSends = { ...workSends, ...changed };
  return [
    { firstPromptIncludes: "Do these four steps", sends: E1 }, { firstPromptIncludes: "Start one subagent", sends: E2 },
    { firstPromptIncludes: "Write the numbers from one", sends: E3 }, { firstPromptIncludes: `There are ${CHAIN.rotated.files} files`, sends: L6 },
    { firstPromptIncludes: `There are ${CHAIN.long.files} files`, sends: L5 }, { sends: L4 },
  ];
};

type DryRunOptions = Pick<Extract<CheckOptions, { mode: "dry-run" }>, "clock" | "signal" | "part" | "consumeGo"> & {
  readonly scripts?: readonly FakeSdkSendScript[];
  readonly sdk?: Readonly<Record<string, unknown>>;
  readonly client?: Extract<CheckOptions, { mode: "dry-run" }>["client"];
  readonly parent?: string;
};

export const fakeClient = (name: string, ...modes: readonly string[]) => ({ command: process.execPath, args: ["--import", import.meta.resolve("tsx"), "--import",
  import.meta.resolve("./network-guard.mjs"), fileURLToPath(new URL(`../../e2e/gates/${name}.ts`, import.meta.url)), ...modes] });

export async function fixture(options: DryRunOptions = {}) {
  const { part = 1, clock, signal, consumeGo, client = fakeClient(part === 2 ? "cursor-live-work-client" : "cursor-live-fake-client") } = options;
  const scratchRoot = await mkdtemp(join(await realpath(options.parent ?? tmpdir()), "cursor-dry-"));
  const install = installCursorServe();
  const remove = async () => {
    try { install.remove(); }
    finally { await rm(scratchRoot, { recursive: true, force: true }); }
  };
  try {
    writeSignIn(join(scratchRoot, "cache/subswitch/cursor-sdk/home"));
    install.configure({ ...options.sdk, sendScripts: options.scripts ?? (part === 2 ? workScripts() : sampleScripts) });
  } catch (error) {
    await remove();
    throw error;
  }
  const run = () => runCheck({ mode: "dry-run", part, root: dirname(install.roots[0] ?? ""), scratchRoot, evidenceRoot: scratchRoot,
    client, ...(clock === undefined ? {} : { clock }), ...(signal === undefined ? {} : { signal }),
    ...(consumeGo === undefined ? {} : { consumeGo }) });
  const reportText = async () => {
    const folders = (await readdir(scratchRoot)).filter((name) => name.startsWith("cursor-check-"));
    const [folder] = folders;
    assert.ok(folders.length === 1 && folder !== undefined);
    return readFile(join(scratchRoot, folder, "report.json"), "utf8");
  };
  return { scratchRoot, hosts: install.hosts, run, reportText, remove };
}
