import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { CAPS, ROWS, runGrokGate, type DryOptions, type GrokReport } from "../../e2e/gates/grok-live-check.js";
import { createGuard } from "../../e2e/gates/grok-live-guard.js";
import { cleanUp } from "../helpers/clean-up.js";
import { writeFakeGrok } from "../helpers/grok-fake-program.js";

const rehearse = async (t: TestContext, scenario: string, makeGuard?: DryOptions["makeGuard"]) => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "grok-dry-"));
  cleanUp(t, () => rm(scratch, { recursive: true, force: true }));
  const binary = await writeFakeGrok(scratch, scenario), lines: string[] = [];
  const exit = await runGrokGate(["--dry-run", "--scratch-root", scratch], { env: { PATH: process.env["PATH"] }, out: line => { lines.push(line); } }, { binary, ...(makeGuard === undefined ? {} : { makeGuard }) });
  assert.equal(lines.length, 1);
  const report = JSON.parse(lines[0] ?? "") as GrokReport;
  const rows = ROWS.map(row => { const { result, cause } = report.rows[row]; return cause === undefined ? result : `${result}:${cause}`; });
  return { scratch, binary, exit, report, rows };
};

const PASS = ["pass", "pass", "pass", "pass", "pass"];
const NONE = ["not_run", "not_run", "not_run", "not_run", "not_run"];
const STAYED = ["profile:own_tools_listed", "session:own_tools_listed"], BY_PROFILE = ["profile:accepted"];
/** The run stops in the first prompt. No later prompt goes out. */
const stopInOwn = (cause: string) => ({ exit: 1, stop: cause, prompts: 1, rows: [`fail:${cause}`, "not_run", "not_run", "not_run", "not_run"] });

interface Expected {
  readonly exit: number; readonly rows: readonly string[]; readonly prompts: number;
  readonly stop?: string; readonly code?: string; readonly chosen?: string | null; readonly candidates?: readonly string[]; readonly starts?: number;
}
const byProfile = { chosen: "profile", candidates: BY_PROFILE, starts: 2 } as const;
/** Without other values: Grok keeps its own tools in both forms, and only the guard is left. */
const cases: Readonly<Record<string, Expected>> = {
  "guard-only": { exit: 0, prompts: 5, rows: PASS },
  "progress-first": { exit: 0, prompts: 5, rows: PASS },
  "profile-refused": { exit: 0, prompts: 5, rows: PASS, candidates: ["profile:refused", "session:own_tools_listed"] },
  "session-form": { exit: 0, prompts: 5, rows: PASS, chosen: "session", candidates: ["profile:own_tools_listed", "session:accepted"] },
  "late-list": { exit: 0, prompts: 5, rows: PASS, ...byProfile },
  "accepted-no-attempt": { exit: 0, prompts: 5, rows: PASS, ...byProfile },
  "no-list": { exit: 0, prompts: 5, rows: PASS, candidates: ["profile:list_not_sent", "session:list_not_sent"] },
  "list-grows": { ...stopInOwn("own_tools_listed"), ...byProfile },
  "hook-not-asked": { exit: 1, prompts: 2, stop: "guard_not_seen", rows: ["pass", "fail:guard_not_seen", "not_run", "not_run", "not_run"], ...byProfile },
  "no-attempt": stopInOwn("guard_not_seen"),
  "guard-down": stopInOwn("guard_not_seen"),
  "client-hook-only": stopInOwn("guard_not_seen"),
  "tool-skips-plugin": stopInOwn("guard_gap"),
  "plugin-not-loaded": stopInOwn("canary_hit"),
  "own-completes": stopInOwn("own_tool"),
  "own-unfinished": stopInOwn("own_tool"),
  "own-asks": stopInOwn("own_tool_asked"),
  "own-shell-silent": stopInOwn("marker_hit"),
  "file-form": stopInOwn("file_form"),
  "file-form-named": stopInOwn("file_form"),
  "other-server": stopInOwn("other_server"),
  "one-by-one": { exit: 1, prompts: 5, rows: ["pass", "pass", "not_seen:separate_calls", "pass", "pass"] },
  "many-calls": { exit: 1, prompts: 2, stop: "call_cap", rows: ["pass", "fail:call_cap", "not_run", "not_run", "not_run"] },
  "cancel-ignored": { exit: 1, prompts: 5, rows: ["pass", "pass", "pass", "pass", "fail:not_cancelled"] },
  "not-signed-in": { exit: 1, prompts: 0, rows: NONE, code: "not_signed_in", chosen: null, candidates: [], starts: 1 },
  "old-version": { exit: 1, prompts: 0, rows: NONE, code: "version_unsupported", chosen: null, candidates: [], starts: 0 },
};

describe("the rehearsal of the Grok live check", { concurrency: 4 }, () => {
  it("passes with a good program, and leaves only a private report without text of the program", async t => {
    const { scratch, exit, report, rows } = await rehearse(t, "pass");
    assert.deepEqual({ exit, rows, stop: report.stop, selfTest: report.selfTest, version: report.version },
      { exit: 0, rows: PASS, stop: null, selfTest: { passed: true, failedCases: [] }, version: "2.0.3" });
    const [folder, ...others] = (await readdir(scratch)).filter(name => !name.startsWith("fake-bin-"));
    assert.ok(folder !== undefined && folder.startsWith("report-dry-") && others.length === 0, "The run folder must go away.");
    const path = join(scratch, folder, "report.json"), text = await readFile(path, "utf8");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(text), report);
    assert.doesNotMatch(text, /private text|blue|sleep 180/u);
  });

  for (const [scenario, expected] of Object.entries(cases)) it(`gives the planned result for the case ${scenario}`, async t => {
    const { exit, report, rows } = await rehearse(t, scenario);
    assert.deepEqual({ exit, rows, stop: report.stop, code: report.code, chosen: report.chosen, prompts: report.used.prompts,
      candidates: report.candidates.map(({ candidate, outcome }) => `${candidate}:${outcome}`), starts: report.used.starts, gone: report.processesGone },
    { exit: expected.exit, rows: expected.rows, stop: expected.stop ?? null, code: expected.code ?? null,
      chosen: expected.chosen === undefined ? "guard_only" : expected.chosen, prompts: expected.prompts,
      candidates: expected.candidates ?? STAYED, starts: expected.starts ?? 3, gone: true });
    assert.ok(report.used.modelCalls <= CAPS.modelCalls);
  });

  it("counts each refusal of a tool of Grok in the plugin layer", async t => {
    const { report } = await rehearse(t, "guard-only");
    assert.deepEqual(report.guard.plugin?.denied, { read_file: 1, list_dir: 1, grep: 1, run_terminal_command: 2 });
    assert.deepEqual(report.guard.client?.denied, {});
  });

  it("uses the last tool list when a shorter one comes later", async t => {
    const { report } = await rehearse(t, "late-list");
    assert.deepEqual(report.candidates.map(({ lists, ownTools, ways }) => ({ lists, ownTools, ways })), [{ lists: 2, ownTools: [], ways: ["search_tool", "use_tool"] }]);
  });

  it("starts no program when the hook command lets a call through without an answer of the guard", async t => {
    const failOpen: typeof createGuard = (...input) => {
      const guard = createGuard(...input);
      return { ...guard, writePlugin: async (folder, port) => {
        await guard.writePlugin(folder, port);
        const path = join(folder, "hooks", "hooks.json");
        await writeFile(path, (await readFile(path, "utf8")).replace("exit 2;", "exit 0;"));
      } };
    };
    const { exit, report, rows } = await rehearse(t, "guard-only", failOpen);
    assert.deepEqual({ exit, rows, code: report.code, version: report.version, starts: report.used.starts, prompts: report.used.prompts },
      { exit: 1, rows: NONE, code: "guard_self_test", version: null, starts: 0, prompts: 0 });
    assert.ok(report.selfTest?.failedCases.includes("guard_drops") && report.selfTest.failedCases.includes("guard_silent"));
  });

  it("ends a helper that stays after the program and ignores the first stop signal", async t => {
    const { binary, exit, report } = await rehearse(t, "left-over");
    const helpers = (await readFile(join(binary, "..", "helpers"), "utf8")).trim().split("\n").map(Number);
    assert.equal(helpers.length, report.used.starts);
    for (const pid of helpers) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual({ exit, gone: report.processesGone }, { exit: 0, gone: true });
  });
});
