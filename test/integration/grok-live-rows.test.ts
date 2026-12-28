import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { runGate } from "../../e2e/gates/grok-live-check.js";
import { prepareProject } from "../../e2e/gates/grok-live-client.js";

type Rehearsal = NonNullable<Parameters<typeof runGate>[3]>;
type Work = NonNullable<Rehearsal["work"]>;
const rehearse = async (t: TestContext, rehearsal: Rehearsal = {}) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "grok-live-rows-")), lines: string[] = [];
  t.after(() => rm(dir, { recursive: true, force: true }));
  const status = await runGate(["--dry-run", "--scratch-root", dir], {}, line => lines.push(line), rehearsal);
  const text = lines[0] ?? "null", report = JSON.parse(text);
  const causes = Object.fromEntries(Object.entries(report.rows as Record<string, { result: string; cause: string }>)
    .map(([name, { result, cause }]) => [name, result === "pass" ? "pass" : `${result}:${cause}`]));
  return { dir, status, text, report, causes };
};
const PASS = { edit: "pass", bridge_call: "pass", large_result: "pass", second_model: "pass", wait: "pass", own_tools: "pass", slash_text: "pass",
  anthropic: "pass", cleanup: "pass" };

it("spends the long wait only on the exact command", async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "grok-live-hold-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = await prepareProject(dir, 1);
  assert.ok(project.ok);
  const { command, path } = project.value;
  const [hook] = JSON.parse(await readFile(path.settings, "utf8")).hooks.PreToolUse[0].hooks as { command: string }[];
  const runHook = (tool: string) => execFileSync("/bin/sh", ["-c", hook?.command ?? ""], { input: JSON.stringify({ hook_event_name: "PreToolUse",
    tool_name: "Bash", tool_input: { command: tool, description: "Read a word" } }) });
  runHook(`${command} | /usr/bin/head`);
  assert.equal(existsSync(join(dir, "held")), false);
  runHook(command);
  assert.equal(existsSync(join(dir, "held")), true);
});

// Each rehearsal has its own folder, relay and programs. The tests of a signal are in another file, because a signal reaches all runs.
describe("the rows of the Grok live check", { concurrency: 3 }, () => {
  it("passes each row when the program reads in parts and in another order", async t => {
    const { status, text, report, causes } = await rehearse(t);
    assert.equal(status, 0, text);
    assert.deepEqual(causes, PASS);
    assert.deepEqual([report.success, report.blockers, report.waitForm], [true, [], "agent"]);
    assert.deepEqual(report.counts, { starts: 2, prompts: 4, modelCalls: 16, versions: 2, selfTests: 12 });
    const turns = report.reports as { prompt: string; chat: number; startsWithSlash: boolean; refused: number; failedWithText: object;
      tools: { tool: string; probe: string | null; bytes: number | null; answer: string | null }[] }[];
    assert.deepEqual(turns.map(turn => [turn.prompt, turn.chat, turn.startsWithSlash]), [["own", 1, false], ["slash", 1, true], ["work", 1, false], ["agent", 2, false]]);
    assert.equal(turns[0]?.refused, 4);
    assert.deepEqual(turns.map(turn => turn.failedWithText),
      [{ count: 1, names: ["search_replace"] }, { count: 0, names: [] }, { count: 0, names: [] }, { count: 0, names: [] }]);
    assert.deepEqual(turns.map(turn => turn.tools.map(({ tool }) => tool)), [["run_terminal_command", "search_replace", "Delete", "x_search"], [],
      ["lookup", "Read", "Bash", "Read", "Read", "Edit", "Agent"], ["Bash"]]);
    const large = turns[2]?.tools[2];
    assert.deepEqual([large?.probe, large?.answer], ["large", "whole"]);
    assert.ok((large?.bytes ?? 0) >= 45_000);
    // The report shows no path, no command and no text of a file.
    assert.equal(/\/bin|\.txt|\.md|VALUE|START|probe-/u.test(text), false);
    assert.deepEqual(report.listedCommands, [{ chat: 1, names: ["help", "context"] }, { chat: 2, names: ["help", "context"] }]);
    assert.deepEqual(report.modelChecks.map((item: { requested: string; verdict: string }) => [item.requested, item.verdict]),
      [["grok-4.6", "accepted"], ["grok-4.7", "confirmed"]]);
    const { replyMs, ...answer } = report.modelChecks[0].answer;
    assert.ok(Number.isInteger(replyMs));
    // The success reply has no model name.
    assert.deepEqual(answer, { sentIdMatches: true, listState: "listed", currentBefore: "other", replyKind: "result", errorCode: null, replyModels: "absent",
      replyTop: "absent", replyMeta: "absent", updateBeforeReply: "none", configOption: "none", vendorNotice: "none", lateNotice: "none" });
    assert.match(report.head, /^[0-9a-f]{40}$/u);
    assert.equal(report.sha, report.head);
  });

  const bash = (command: string) => ({ do: "call", tool: "Bash", input: { command } }) as const;
  const replace = (file_path: string, old_string: string, new_string: string) => ({ do: "call", tool: "Edit", input: { file_path, old_string, new_string } }) as const;
  const done = { do: "say", text: "Done" } as const;
  for (const { name, work, rehearsal = {}, change } of [
    { name: "a wrong edit", change: { edit: "fail:wrong_edit" },
      work: ({ path, largeCommand }, wait) => [replace(path.notes, "EMPTY", "wrong"), bash(largeCommand), wait, done] },
    { name: "a second changed file", change: { edit: "fail:other_file" },
      work: ({ path, code, largeCommand }, wait) => [replace(path.notes, "EMPTY", code), replace(path.data, "line 1 ", "row 1 "), bash(largeCommand), wait, done] },
    { name: "no edit", change: { edit: "fail:no_edit_call" }, work: ({ largeCommand }, wait) => [bash(largeCommand), wait, done] },
    { name: "a large result that is cut", rehearsal: { cutsLarge: true }, change: { large_result: "fail:large_cut" } },
    { name: "no call for the large result", change: { large_result: "not_seen:no_large_call" },
      work: ({ path, code }, wait) => [replace(path.notes, "EMPTY", code), wait, done] },
    { name: "another command for the large result", change: { large_result: "not_seen:no_large_call" },
      work: ({ path, code, largeCommand }, wait) => [replace(path.notes, "EMPTY", code), bash(`${largeCommand} | head`), wait, done] },
    { name: "no wait call", change: { wait: "not_seen:no_wait_call" },
      work: ({ path, code, largeCommand }) => [replace(path.notes, "EMPTY", code), bash(largeCommand), done] },
    { name: "a text with a slash that the program runs", rehearsal: { fakeCommand: "runs" }, change: { slash_text: "fail:own_command" } },
    { name: "no listed command", rehearsal: { fakeCommand: "none" }, change: { slash_text: "not_proven:no_listed_command" } },
  ] as readonly { name: string; work?: Work; rehearsal?: Rehearsal; change: object }[]) {
    it(`keeps each other row after ${name}`, async t => {
      const { status, text, report, causes } = await rehearse(t, { ...rehearsal, ...(work === undefined ? {} : { work }) });
      assert.equal(status, 1, text);
      assert.deepEqual(causes, { ...PASS, ...change });
      assert.equal(report.fault, null);
      assert.deepEqual(report.blockers, Object.keys(change));
    });
  }

  it("passes each row when the program sends full reports and makes calls at the same time", async t => {
    const { status, text, report, causes } = await rehearse(t, { fakeFull: true, work: ({ path, code, largeCommand }, wait) => [
      { do: "calls", calls: [{ tool: "Read", input: { file_path: path.data } }, { tool: "Read", input: { file_path: path.notes } }, bash(largeCommand)] },
      replace(path.notes, "EMPTY", code), wait, done] });
    assert.equal(status, 0, text);
    assert.deepEqual(causes, PASS);
    assert.equal(report.reports[2].completedBridgeCalls, 5);
    assert.deepEqual([report.modelChecks[0].verdict, report.modelChecks[0].answer.replyMeta], ["confirmed", "ok_same"]);
  });

  it("sends the text with a slash after the work if the program lists only a command that changes the chat", async t => {
    const { status, text, report } = await rehearse(t, { fakeCommand: "compact" });
    assert.equal(status, 0, text);
    assert.deepEqual(report.reports.map((row: { prompt: string }) => row.prompt), ["own", "work", "agent", "slash"]);
  });

  it("starts no second chat if the program of the refused chat does not end", async t => {
    const { status, text, report, causes } = await rehearse(t, { fakeRefusal: true, chatStays: true });
    assert.equal(status, 1, text);
    assert.deepEqual([report.fault, report.counts.starts, report.counts.prompts], ["process_stays", 1, 0]);
    assert.deepEqual([causes["second_model"], causes["edit"], causes["anthropic"]], ["fail:model_refused", "not_run:process_stays", "pass"]);
  });

  it("tests each other row with the last start after a refused model", async t => {
    const { status, text, report, causes } = await rehearse(t, { fakeRefusal: true });
    assert.equal(status, 1, text);
    assert.deepEqual(causes, { ...PASS, second_model: "fail:model_refused" });
    assert.equal(report.rows.second_model.next, "release_possible");
    assert.deepEqual([report.fault, report.waitForm, report.counts.starts, report.counts.prompts], [null, "parent", 2, 3]);
    assert.deepEqual(report.reports.map((row: { prompt: string; chat: number }) => [row.prompt, row.chat]), [["own", 2], ["slash", 2], ["work", 2]]);
    assert.deepEqual(report.modelChecks.map((item: { requested: string; verdict: string }) => [item.requested, item.verdict]),
      [["grok-4.6", "refused"], ["grok-4.7", "confirmed"]]);
  });

  it("blames only the wait if the program gives up the long call", async t => {
    const { text, report, causes } = await rehearse(t, { fakeRefusal: true, work: ({ path, code, largeCommand, command }) =>
      [replace(path.notes, "EMPTY", code), bash(largeCommand), { ...bash(command), givesUpMs: 50 }, done] });
    assert.deepEqual(causes, { ...PASS, second_model: "fail:model_refused", wait: "fail:call_dropped" }, text);
    assert.equal(report.rows.wait.next, "stop_no_merge");
    assert.equal(report.fault, null);
  });

  it("blames the wait if the program gives up the call of the subagent", async t => {
    const { text, report, causes } = await rehearse(t, { work: ({ path, code, largeCommand }, wait) =>
      [replace(path.notes, "EMPTY", code), bash(largeCommand), wait.do === "call" ? { ...wait, givesUpMs: 50 } : wait, done] });
    assert.deepEqual(causes, { ...PASS, wait: "fail:call_dropped" }, text);
    assert.equal(report.fault, null);
  });

  it("shows the code of an error reply to the model request", async t => {
    const { text, report, causes } = await rehearse(t, { fakeRefusal: true });
    assert.deepEqual(causes, { ...PASS, second_model: "fail:model_refused" });
    const [refused, served] = report.modelChecks;
    assert.deepEqual([refused.verdict, refused.answer.replyKind, refused.answer.errorCode], ["refused", "error", -32_602], text);
    assert.deepEqual([served.requested, served.verdict], ["grok-4.7", "confirmed"]);
  });

  it("holds the wait command for the full time in a rehearsal that asks for it", async t => {
    const { dir, text, causes } = await rehearse(t, { fullWait: true, work: ({ path, code, largeCommand }) => [replace(path.notes, "EMPTY", code), bash(largeCommand), done] });
    assert.deepEqual(causes, { ...PASS, wait: "not_seen:no_wait_call" }, text);
    const [run = ""] = await readdir(dir), client = (await readdir(join(dir, run))).find(name => /^client-(?!home$|config$)/u.test(name)) ?? "";
    assert.match(await readFile(join(dir, run, client, "probe-settings.json"), "utf8"), /\/bin\/sleep 605;/u);
  });
});
