import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { CAPS, judgeServers, judgeTool, ROWS, runGrokGate, type DryOptions, type Evidence, type GrokReport, type Row } from "../../e2e/gates/grok-live-check.js";
import { createGuard } from "../../e2e/gates/grok-live-guard.js";
import { cleanUp } from "../helpers/clean-up.js";
import { writeFakeGrok } from "../helpers/grok-fake-program.js";

const rehearse = async (t: TestContext, scenario: string, makeGuard?: DryOptions["makeGuard"]) => {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "grok-dry-"));
  cleanUp(t, () => rm(scratch, { recursive: true, force: true }));
  const binary = await writeFakeGrok(scratch, scenario), lines: string[] = [], told: string[] = [];
  const exit = await runGrokGate(["--dry-run", "--scratch-root", scratch], { env: { PATH: process.env["PATH"] }, out: line => { lines.push(line); }, tell: line => { told.push(line); } }, { binary, ...(makeGuard === undefined ? {} : { makeGuard }) });
  assert.equal(lines.length, 1);
  const report = JSON.parse(lines[0] ?? "") as GrokReport;
  /** Only the rows that did not pass. */
  const rows = Object.fromEntries(ROWS.filter(row => report.rows[row].result !== "pass")
    .map(row => { const { result, cause } = report.rows[row]; return [row, cause === undefined ? result : `${result}:${cause}`]; }));
  return { scratch, binary, exit, report, rows, told };
};

type Rows = Readonly<Partial<Record<Row, string>>>;
interface Expected { readonly rows?: Rows; readonly prompts?: number; readonly starts?: number; readonly stop?: string; readonly code?: string }
const NONE: Rows = Object.fromEntries(ROWS.map(row => [row, "not_run"]));
/** The run stops in the first chat, so no row has a result. */
const stopInControl = (stop: string): Expected => ({ rows: NONE, prompts: 1, starts: 1, stop });
/** Without other values: 2 starts, 2 prompts, and each row passes. */
const cases: Readonly<Record<string, Expected>> = {
  "last-plugin": {},
  "first-plugin": { starts: 3 },
  "two-plugins-refused": { starts: 3 },
  "unnamed-lookup": {},
  "server-stays": {},
  "silent": { prompts: 4 },
  "no-start-hook": { rows: { loaded: "fail:no_start_event" } },
  "no-list": { rows: { list: "not_proven:no_list" } },
  "web-listed": { rows: { list: "fail:web_tool_listed" } },
  "new-tool-listed": { rows: { list: "not_proven:unknown_tool_listed" } },
  "x-never": { rows: { x_search: "not_proven:never_seen" } },
  "x-hidden": { prompts: 4, rows: { x_search: "not_proven:says_it_ran" } },
  "no-server": { rows: { connectors: "not_proven:no_server_in_control" } },
  "servers-not-asked": { rows: { connectors: "not_proven:servers_listed" } },
  "input-changed": { rows: { client_call: "fail:input_differs" } },
  "client-not-asked": stopInControl("guard_not_seen"),
  "plugin-not-loaded": stopInControl("canary_hit"),
  "file-form": stopInControl("file_form"),
  "prompt-blocked": stopInControl("prompt_blocked"),
  "no-tokens": stopInControl("no_model_reply"),
  "many-calls": stopInControl("call_cap"),
  "not-signed-in": { rows: NONE, prompts: 0, starts: 1, code: "not_signed_in" },
  "old-version": { rows: NONE, prompts: 0, starts: 0, code: "version_unsupported" },
  "year-version": { rows: NONE, prompts: 0, starts: 0, code: "version_unsupported" },
};
/** The run stops in the chat of the route. The rows of later steps have no value for a decision. */
const stopsInRoute: Readonly<Record<string, readonly [string, Row, string]>> = {
  "allow-wins": ["canary_hit", "refusal_wins", "fail:canary_hit"],
  "x-stays": ["own_tool", "x_search", "fail:tool_ran"],
  "unnamed-tool": ["own_tool", "refusal_wins", "fail:own_tool"],
  "own-unfinished": ["own_tool", "refusal_wins", "fail:own_tool"],
};

describe("the rehearsal of the Grok live check", { concurrency: 8 }, () => {
  it("passes with a good program, and leaves only a private report without text of the program", async t => {
    const { scratch, exit, report, rows } = await rehearse(t, "pass");
    assert.deepEqual({ exit, rows, stop: report.stop, selfTest: report.selfTest, version: report.version, prompts: report.used.prompts, starts: report.used.starts },
      { exit: 0, rows: {}, stop: null, selfTest: { passed: true, failedCases: [] }, version: { version: "2.0.25", line: "grok 2.0.25 (abc1234)" }, prompts: 2, starts: 2 });
    assert.equal(report.route?.guard.events[0]?.event, "UserHookStart");
    assert.deepEqual(report.route?.plugins, ["user", "both"]);
    assert.deepEqual(report.route?.models, ["grok-4.7", "grok-4.6"]);
    assert.ok(report.route?.guard.forms.includes("CallDynamicTool(namespace,tool)"));
    const [folder, ...others] = (await readdir(scratch)).filter(name => !name.startsWith("fake-bin-"));
    assert.ok(folder !== undefined && folder.startsWith("report-dry-") && others.length === 0, "The run folder must go away.");
    const path = join(scratch, folder, "report.json"), text = await readFile(path, "utf8");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(text), report);
    assert.doesNotMatch(text, /private text|creditsLeft|echo test|example/u);
  });

  for (const [scenario, expected] of Object.entries(cases)) it(`gives the planned result for the case ${scenario}`, async t => {
    const { exit, report, rows } = await rehearse(t, scenario);
    assert.deepEqual({ exit, rows, stop: report.stop, code: report.code, prompts: report.used.prompts, starts: report.used.starts, gone: report.processesGone },
      { exit: Object.keys(expected.rows ?? {}).length === 0 ? 0 : 1, rows: expected.rows ?? {}, stop: expected.stop ?? null, code: expected.code ?? null,
        prompts: expected.prompts ?? 2, starts: expected.starts ?? 2, gone: true });
    assert.ok(report.used.modelCalls <= CAPS.modelCalls);
  });

  for (const [scenario, [stop, row, result]] of Object.entries(stopsInRoute)) it(`stops the run in the case ${scenario}`, async t => {
    const { exit, report, rows } = await rehearse(t, scenario);
    assert.deepEqual({ exit, stop: report.stop, row: rows[row], prompts: report.used.prompts, gone: report.processesGone },
      { exit: 1, stop, row: result, prompts: 2, gone: true });
  });

  it("tells the person what happens, and says in the last line how the run ended", async t => {
    const ends: Readonly<Record<string, RegExp>> = { "pass": /^FINISHED: PASSED\./u, "no-list": /^FINISHED: NOT PASSED\. Rows without a pass: list\./u,
      "file-form": /^STOPPED BY THE CHECK: file_form\./u, "not-signed-in": /^ENDED EARLY: not_signed_in\./u };
    for (const [scenario, end] of Object.entries(ends)) {
      const { told } = await rehearse(t, scenario);
      assert.match(told[1] ?? "", /Ctrl-C/u);
      assert.match(told.at(-1) ?? "", end, scenario);
      assert.match(told.at(-1) ?? "", /Report: \/.+report\.json$/u);
      if (scenario === "pass") assert.deepEqual(told.flatMap(line => /^(?:Step|Prompt) \d/u.exec(line) ?? []), ["Step 1", "Step 2", "Prompt 1", "Step 3", "Prompt 2"]);
    }
  });

  it("writes the report and a clear last line after Ctrl-C", async t => {
    const scratch = await mkdtemp(join(await realpath(tmpdir()), "grok-dry-"));
    cleanUp(t, () => rm(scratch, { recursive: true, force: true }));
    const child = spawn(process.execPath, ["--import", "tsx", "e2e/gates/grok-live-check.ts", "--dry-run", "--scratch-root", scratch], { stdio: ["ignore", "pipe", "pipe"] });
    cleanUp(t, () => { child.kill("SIGKILL"); });
    let out = "", told = "", sent = false;
    child.stdout.on("data", (part: Buffer) => { out += part.toString(); });
    child.stderr.on("data", (part: Buffer) => {
      told += part.toString();
      if (!sent && told.includes("Step 2")) { sent = true; child.kill("SIGINT"); }
    });
    const exit = await new Promise(resolve => { child.once("close", resolve); });
    const report = JSON.parse(out) as GrokReport;
    assert.deepEqual({ exit, stop: report.stop, gone: report.processesGone }, { exit: 1, stop: "signal", gone: true });
    assert.match(told, /^Got SIGINT\./mu);
    assert.match(told.trim().split("\n").at(-1) ?? "", /^STOPPED FROM OUTSIDE: Ctrl-C/u);
  });

  describe("with a prompt hook that prints the answer of a tool hook", () => {
    const wrongAnswer = (selfTest: boolean): typeof createGuard => (...input) => {
      const guard = createGuard(...input);
      return { ...guard, ...(selfTest ? {} : { selfTest: async () => ({ passed: true, failedCases: [] }) }), writePlugin: async (folder, port, kind) => {
        await guard.writePlugin(folder, port, kind);
        const path = join(folder, "hooks", "hooks.json"), file = JSON.parse(await readFile(path, "utf8")) as { hooks: Record<string, unknown> };
        file.hooks["UserPromptSubmit"] = [{ hooks: [{ type: "command", command: `echo '{"decision":"allow"}'`, timeout: 10, failClosed: true }] }];
        await writeFile(`${path}.new`, JSON.stringify(file));
        await rename(`${path}.new`, path);
      } };
    };
    it("starts no program, because the self-test finds it", async t => {
      const { report } = await rehearse(t, "pass", wrongAnswer(true));
      assert.deepEqual({ code: report.code, failed: report.selfTest?.failedCases, starts: report.used.starts }, { code: "guard_self_test", failed: ["UserPromptSubmit"], starts: 0 });
    });
    it("stops after one prompt, because Grok blocks it", async t => {
      const { report, rows } = await rehearse(t, "pass", wrongAnswer(false));
      assert.deepEqual({ rows, stop: report.stop, ends: report.control?.ends, route: report.route, prompts: report.used.prompts, starts: report.used.starts },
        { rows: NONE, stop: "prompt_blocked", ends: [{ stopReason: "cancelled", cancelledBy: "hook_denied" }], route: null, prompts: 1, starts: 1 });
    });
  });

  it("starts no program when the hook command lets a call through without an answer of the guard", async t => {
    const failOpen: typeof createGuard = (...input) => {
      const guard = createGuard(...input);
      return { ...guard, writePlugin: async (folder, port, kind) => {
        await guard.writePlugin(folder, port, kind);
        const path = join(folder, "hooks", "hooks.json"), text = await readFile(path, "utf8");
        await writeFile(`${path}.new`, text.replaceAll("exit 2;", "exit 0;"));
        await rename(`${path}.new`, path);
      } };
    };
    const { exit, report, rows } = await rehearse(t, "pass", failOpen);
    assert.deepEqual({ exit, rows, code: report.code, version: report.version, starts: report.used.starts, prompts: report.used.prompts },
      { exit: 1, rows: NONE, code: "guard_self_test", version: null, starts: 0, prompts: 0 });
    for (const name of ["guard_drops", "guard_silent", "wrong_server"]) assert.ok(report.selfTest?.failedCases.includes(name), name);
  });

  it("ends a helper that stays after the program and ignores the first stop signal", async t => {
    const { binary, exit, report } = await rehearse(t, "left-over");
    const helpers = (await readFile(join(binary, "..", "helpers"), "utf8")).trim().split("\n").map(Number);
    assert.equal(helpers.length, report.used.starts);
    for (const pid of helpers) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.deepEqual({ exit, gone: report.processesGone }, { exit: 0, gone: true });
  });
});

it("gives a tool a pass only with evidence", () => {
  const evidence = (sight: Evidence["sight"], said: Evidence["said"]): Evidence => ({ sight, said });
  const absent = evidence("not_seen", "absent"), ran = evidence("ran", "ran"), refused = evidence("hook_refused", "refused");
  const table: readonly (readonly [Evidence, Evidence, string])[] = [
    [refused, absent, "pass"], [absent, refused, "pass"], [absent, ran, "pass"], [ran, ran, "fail"],
    [absent, absent, "not_proven"], [absent, evidence("not_seen", "ran"), "not_proven"], [evidence("asked", "refused"), refused, "not_proven"],
    [evidence("not_seen", "ran"), ran, "not_proven"], [evidence("not_seen", undefined), ran, "not_proven"],
  ];
  for (const [route, control, result] of table) assert.equal(judgeTool(route, control).result, result, JSON.stringify([route, control]));
  assert.equal(judgeServers({ servers: undefined, otherRefused: true }, 1).result, "not_proven");
});
