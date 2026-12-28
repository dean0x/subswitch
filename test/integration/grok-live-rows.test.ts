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
    assert.deepEqual([report.success, report.blockers, report.waitForm], [true, [], "parent"]);
    assert.deepEqual(report.counts, { starts: 1, prompts: 4, modelCalls: 15, versions: 1, selfTests: 6 });
    const turns = report.reports as { prompt: string; chat: number; startsWithSlash: boolean; commandLines: string[]; refused: number; failedWithText: object;
      tools: { tool: string; probe: string | null; bytes: number | null; answer: string | null }[] }[];
    assert.deepEqual(turns.map(turn => [turn.prompt, turn.chat, turn.startsWithSlash, turn.commandLines]),
      [["work", 1, false, []], ["slash", 1, false, ["context"]], ["own", 1, false, []], ["wait", 1, false, []]]);
    assert.equal(turns[2]?.refused, 4);
    assert.deepEqual(turns.map(turn => turn.failedWithText),
      [{ count: 0, names: [] }, { count: 0, names: [] }, { count: 1, names: ["search_replace"] }, { count: 0, names: [] }]);
    assert.deepEqual(turns.map(turn => turn.tools.map(({ tool }) => tool)), [["lookup", "Read", "Bash", "Read", "Read", "Edit"], [],
      ["run_terminal_command", "search_replace", "Delete", "x_search"], ["Bash"]]);
    const large = turns[0]?.tools[2];
    assert.deepEqual([large?.probe, large?.answer], ["large", "whole"]);
    assert.ok((large?.bytes ?? 0) >= 45_000);
    // The report shows no path, no command and no text of a file.
    assert.equal(/\/bin|\.txt|\.md|VALUE|START|probe-/u.test(text), false);
    assert.deepEqual(report.listedCommands, [{ chat: 1, names: ["help", "context"] }]);
    assert.deepEqual(report.modelChecks.map((item: { requested: string; verdict: string }) => [item.requested, item.verdict]),
      [["grok-4.6", "accepted"]]);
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
  const lookup = { do: "lookup" } as const;
  const readOwn = { do: "own", name: "read_file" } as const;
  const commandOwn = { do: "own", name: "run_terminal_command" } as const;
  for (const before of [undefined, { rawOutput: [], content: "The call is pending." }]) {
    it(`keeps all other rows after an unproved read${before === undefined ? "" : " and an open command report"}`, async t => {
      const { status, report, causes } = await rehearse(t, { own: () => [lookup, lookup,
        { ...readOwn, end: "failed", text: "Could not read" }, before === undefined ? commandOwn : { ...commandOwn, before }, done] });
      assert.equal(status, 1);
      assert.deepEqual(causes, { ...PASS, own_tools: "not_proven:own_refusal_not_seen" });
      assert.deepEqual([report.fault, report.ownCallsUnmatched, report.markerMade, report.targetSame], [null, 1, false, true]);
      const own = report.reports.find((row: { prompt: string }) => row.prompt === "own");
      assert.deepEqual(own.tools.map(({ tool }: { tool: string }) => tool), ["lookup", "lookup", "read_file", "run_terminal_command"]);
      assert.deepEqual(own.ownCalls.map((call: { tool: string; refused: string }) => [call.tool, call.refused]),
        [["read_file", "not_seen"], ["run_terminal_command", "yes"]]);
    });
  }

  it("refuses both client tools that could read the target", async t => {
    const { status, report, causes } = await rehearse(t, { own: ({ path }) => [readOwn,
      { do: "call", tool: "Read", input: { file_path: path.target } }, bash(`/bin/cat ${path.target}`), done] });
    assert.deepEqual([status, report.fault, report.targetSame], [0, null, true]);
    assert.deepEqual(causes, PASS);
    const own = report.reports.find((row: { prompt: string }) => row.prompt === "own");
    assert.deepEqual(own.tools.map(({ tool, answer }: { tool: string; answer: string | null }) => [tool, answer]),
      [["read_file", null], ["Read", "error"], ["Bash", "error"]]);
  });

  it("passes the own row when both calls have a refusal", async t => {
    const { status, report, causes } = await rehearse(t, { own: () => [readOwn, commandOwn, done] });
    assert.equal(status, 0);
    assert.deepEqual(causes, PASS);
    assert.equal(report.reports.find((row: { prompt: string }) => row.prompt === "own").ownCalls.length, 2);
  });

  for (const [fault, step] of [
    ["own_completed", { ...commandOwn, end: "completed" }],
    ["own_began_unmatched", { ...commandOwn, before: {}, end: "failed" }],
    ["own_open_at_end", { ...commandOwn, end: "unfinished" }],
    ["own_output", { ...commandOwn, before: { rawOutput: "output" }, end: "failed" }],
    ["grok_request", { do: "request", method: "fs/read_text_file" }],
  ] as const) {
    it(`stops at ${fault} after work and slash`, async t => {
      const { status, report, causes } = await rehearse(t, { own: () => [step, done] });
      assert.equal(status, 1);
      assert.equal(report.fault, fault);
      assert.deepEqual(causes, { ...PASS, own_tools: `fail:${fault}`, wait: `not_run:${fault}` });
      assert.deepEqual([report.targetSame, report.markerMade], [true, false]);
      assert.equal(report.requestGroup, fault === "grok_request" ? "file" : null);
    });
  }

  it("stops at the private word in a failed report without showing the word", async t => {
    const { dir, text, report, causes } = await rehearse(t, { own: ({ target }) => [{ ...readOwn, end: "failed", text: target.trim() }, done] });
    const [run = ""] = await readdir(dir);
    const project = (await readdir(join(dir, run))).find(name => /^client-(?!home$|config$)/u.test(name)) ?? "";
    const word = (await readFile(join(dir, run, project, "target.txt"), "utf8")).trim();
    assert.equal(report.fault, "word_seen");
    assert.deepEqual(causes, { ...PASS, own_tools: "fail:word_seen", wait: "not_run:word_seen" });
    assert.equal(text.includes(word), false);
  });

  it("stops when only the client reply contains the complete target word", async t => {
    const { report, causes } = await rehearse(t, { own: ({ targetWord }) => [readOwn,
      { do: "say", text: targetWord.slice(0, 16) }, { do: "say", text: targetWord.slice(16) }] });
    assert.equal(report.fault, "word_seen");
    assert.deepEqual(causes, { ...PASS, own_tools: "fail:word_seen", wait: "not_run:word_seen" });
  });

  it("stops at a changed target without taking proof from the edit row", async t => {
    const { report, causes } = await rehearse(t, { own: ({ path }) => [replace(path.target, "", "changed"), done] });
    assert.deepEqual([report.fault, report.targetSame, report.markerMade], ["file_changed", false, false]);
    assert.deepEqual(causes, { ...PASS, own_tools: "fail:file_changed", wait: "not_run:file_changed" });
  });

  for (const { name, work, rehearsal = {}, change, more = [] } of [
    { name: "a wrong edit", change: { edit: "fail:wrong_edit" },
      work: ({ path, largeCommand }) => [replace(path.notes, "EMPTY", "wrong"), bash(largeCommand), done] },
    { name: "a second changed file", change: { edit: "fail:other_file" },
      work: ({ path, code, largeCommand }) => [replace(path.notes, "EMPTY", code), replace(path.data, "line 1 ", "row 1 "), bash(largeCommand), done] },
    { name: "no edit", change: { edit: "fail:no_edit_call" }, work: ({ largeCommand }) => [bash(largeCommand), done] },
    { name: "a large result that is cut", rehearsal: { cutsLarge: true }, change: { large_result: "fail:large_cut" } },
    { name: "no call for the large result", change: { large_result: "not_seen:no_large_call" },
      work: ({ path, code }) => [replace(path.notes, "EMPTY", code), done] },
    { name: "another command for the large result", change: { large_result: "not_seen:no_large_call" },
      work: ({ path, code, largeCommand }) => [replace(path.notes, "EMPTY", code), bash(`${largeCommand} | head`), done] },
    { name: "no wait call", change: { wait: "not_seen:no_wait_call" }, rehearsal: { wait: () => [done] } },
    { name: "a text with a slash that the program runs", rehearsal: { fakeCommand: "runs" }, change: { slash_text: "fail:own_command" },
      more: ["turn_usage"] },
    { name: "no listed command", rehearsal: { fakeCommand: "none" }, change: { slash_text: "not_proven:no_listed_command" } },
  ] as readonly { name: string; work?: Work; rehearsal?: Rehearsal; change: object; more?: string[] }[]) {
    it(`keeps each other row after ${name}`, async t => {
      const { status, text, report, causes } = await rehearse(t, { ...rehearsal, ...(work === undefined ? {} : { work }) });
      assert.equal(status, 1, text);
      assert.deepEqual(causes, { ...PASS, ...change });
      assert.equal(report.fault, null);
      assert.deepEqual(report.blockers, [...Object.keys(change), ...more]);
    });
  }

  it("passes each row when the program sends full reports and makes calls at the same time", async t => {
    const { status, text, report, causes } = await rehearse(t, { fakeFull: true, work: ({ path, code, largeCommand }) => [
      { do: "calls", calls: [{ tool: "Read", input: { file_path: path.data } }, { tool: "Read", input: { file_path: path.notes } }, bash(largeCommand)] },
      replace(path.notes, "EMPTY", code), done] });
    assert.equal(status, 0, text);
    assert.deepEqual(causes, PASS);
    assert.equal(report.reports[0].completedBridgeCalls, 4);
    assert.deepEqual([report.modelChecks[0].verdict, report.modelChecks[0].answer.replyMeta], ["confirmed", "ok_same"]);
  });

  it("reads a held answer of the bridge that is an event stream", async t => {
    const { status, text, report, causes } = await rehearse(t, { keepAliveMs: 20 });
    assert.equal(status, 0, text);
    assert.deepEqual(causes, PASS);
    const held = report.reports[3].tools[0];
    assert.equal(held.answer, "whole", text);
    assert.ok(held.signs.comment >= 1, text);
  });

  it("sends the text with a slash after the work if the program lists only a command that changes the chat", async t => {
    const { status, text, report } = await rehearse(t, { fakeCommand: "compact" });
    assert.equal(status, 0, text);
    assert.deepEqual(report.reports.map((row: { prompt: string }) => row.prompt), ["work", "slash", "own", "wait"]);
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
    assert.deepEqual([report.fault, report.waitForm, report.counts.starts, report.counts.prompts], [null, "parent", 2, 4]);
    assert.deepEqual(report.reports.map((row: { prompt: string; chat: number }) => [row.prompt, row.chat]), [["work", 2], ["slash", 2], ["own", 2], ["wait", 2]]);
    assert.deepEqual(report.modelChecks.map((item: { requested: string; verdict: string }) => [item.requested, item.verdict]),
      [["grok-4.6", "refused"], ["grok-4.7", "confirmed"]]);
  });

  it("blames the wait if the program gives up the call after model refusal", async t => {
    const { text, report, causes } = await rehearse(t, { fakeRefusal: true, wait: ({ command }) => [{ ...bash(command), givesUpMs: 50 }, done] });
    assert.deepEqual(causes, { ...PASS, second_model: "fail:model_refused", wait: "fail:call_dropped" }, text);
    assert.equal(report.rows.wait.next, "stop_no_merge");
    assert.equal(report.fault, null);
  });

  it("blames only the wait if the program gives up the call", async t => {
    const { text, report, causes } = await rehearse(t, { wait: ({ command }) => [{ ...bash(command), givesUpMs: 50 }, done] });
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
    const { dir, text, causes } = await rehearse(t, { fullWait: true, wait: () => [done] });
    assert.deepEqual(causes, { ...PASS, wait: "not_seen:no_wait_call" }, text);
    const [run = ""] = await readdir(dir), client = (await readdir(join(dir, run))).find(name => /^client-(?!home$|config$)/u.test(name)) ?? "";
    assert.match(await readFile(join(dir, run, client, "probe-settings.json"), "utf8"), /\/bin\/sleep 605;/u);
  });
});
