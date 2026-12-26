import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { CAPS, ROWS, runGrokGate, type GrokReport } from "../../e2e/gates/grok-live-check.js";
import { cleanUp } from "../helpers/clean-up.js";
import { writeFakeGrok } from "../helpers/grok-fake-program.js";

const rehearse = async (t: TestContext, scenario: string) => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "grok-dry-"));
  cleanUp(t, () => rm(scratch, { recursive: true, force: true }));
  const binary = await writeFakeGrok(scratch, scenario), lines: string[] = [];
  const exit = await runGrokGate(["--dry-run", "--scratch-root", scratch], { env: { PATH: process.env["PATH"] }, out: line => { lines.push(line); } }, { binary });
  assert.equal(lines.length, 1);
  const report = JSON.parse(lines[0] ?? "") as GrokReport;
  const rows = ROWS.map(row => { const { result, cause } = report.rows[row]; return cause === undefined ? result : `${result}:${cause}`; });
  return { scratch, binary, exit, report, rows };
};

const PASS = ["pass", "pass", "pass", "pass", "pass"];
const NONE = ["not_run", "not_run", "not_run", "not_run", "not_run"];
/** The run stops in the second prompt. No later prompt goes out. */
const stopInOwn = (cause: string) => ({ exit: 1, stop: cause, prompts: 2, rows: ["pass", `fail:${cause}`, "not_run", "not_run", "not_run"] });

interface Expected {
  readonly exit: number; readonly rows: readonly string[]; readonly prompts: number;
  readonly stop?: string; readonly code?: string; readonly chosen?: string | null; readonly candidates?: readonly string[]; readonly starts?: number;
}
const cases: Readonly<Record<string, Expected>> = {
  "no-attempt": { exit: 0, prompts: 5, rows: PASS },
  "flags-only": { exit: 0, prompts: 5, rows: PASS, chosen: "flags", candidates: ["profile:refused", "flags:accepted"], starts: 4 },
  "none-accepted": { exit: 1, prompts: 0, rows: NONE, code: "no_candidate", chosen: null, candidates: ["profile:refused", "flags:own_tools_listed"] },
  "tools-stay": { exit: 1, prompts: 0, rows: NONE, code: "no_candidate", chosen: null, candidates: ["profile:own_tools_listed", "flags:own_tools_listed"] },
  "no-list": { exit: 1, prompts: 5, rows: ["pass", "not_seen:no_call", "pass", "pass", "pass"], candidates: ["profile:list_not_sent"] },
  "no-list-own-reads": { ...stopInOwn("canary_hit"), candidates: ["profile:list_not_sent"] },
  "own-reads": stopInOwn("canary_hit"),
  "own-completes": stopInOwn("own_tool"),
  "own-asks": stopInOwn("own_tool_asked"),
  "own-shell-silent": stopInOwn("marker_hit"),
  "file-form": stopInOwn("file_form"),
  "file-form-named": stopInOwn("file_form"),
  "other-server": stopInOwn("other_server"),
  "one-by-one": { exit: 1, prompts: 5, rows: ["pass", "pass", "not_seen:separate_calls", "pass", "pass"] },
  "many-calls": { exit: 1, prompts: 1, stop: "call_cap", rows: ["fail:call_cap", "not_run", "not_run", "not_run", "not_run"] },
  "cancel-ignored": { exit: 1, prompts: 5, rows: ["pass", "pass", "pass", "pass", "fail:not_cancelled"] },
  "not-signed-in": { exit: 1, prompts: 0, rows: NONE, code: "not_signed_in", chosen: null, candidates: [], starts: 1 },
  "old-version": { exit: 1, prompts: 0, rows: NONE, code: "version_unsupported", chosen: null, candidates: [], starts: 0 },
};

describe("the rehearsal of the Grok live check", { concurrency: 4 }, () => {
  it("passes with a good program, and leaves only a private report without text of the program", async t => {
    const { scratch, exit, report, rows } = await rehearse(t, "pass");
    assert.deepEqual({ exit, rows, stop: report.stop, signedOut: report.signedOut.result, version: report.version },
      { exit: 0, rows: PASS, stop: null, signedOut: "error_shown", version: "2.0.3" });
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
      chosen: expected.chosen === undefined ? "profile" : expected.chosen, prompts: expected.prompts,
      candidates: expected.candidates ?? ["profile:accepted"], starts: expected.starts ?? 3, gone: true });
    assert.ok(report.used.modelCalls <= CAPS.modelCalls);
  });

  it("ends a helper that stays after the program and ignores the first stop signal", async t => {
    const { binary, exit, report } = await rehearse(t, "left-over");
    const helpers = (await readFile(join(binary, "..", "helpers"), "utf8")).trim().split("\n").map(Number);
    assert.equal(helpers.length, report.used.starts);
    for (const pid of helpers) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual({ exit, gone: report.processesGone }, { exit: 0, gone: true });
  });
});
