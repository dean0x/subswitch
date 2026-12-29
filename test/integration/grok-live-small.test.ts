/** The rows of the small mode, with the fake program. The long wait has a short time here. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rehearseSmall, type SmallRehearsal } from "../helpers/grok-live-rehearsal.js";

const PASS = { slash_first: "pass", slash_later: "pass", wait: "pass", anthropic: "pass", cleanup: "pass" };
/** The fake program closes the call at this total time, after the relay gave the call to the client. */
const CLOSES = { callLimitMs: 600 } as const;
const done = { do: "say", text: "Done" } as const;
/** A wait call whose answer the fake program does not take: it goes on after this time. */
const leftCall = (command: string) => ({ do: "call", tool: "Bash", input: { command }, leavesAfterMs: 600 }) as const;
/** As the live program ran a command of its own: a text of its own, then an end with no model call. */
const ownCommand = [{ do: "say", text: "Context: 10 tokens" }, { do: "stop", reason: "end_turn" }] as const;
/** The models that the client asked for, that the relay selected, and that the usage of the prompts names. */
const modelsOf = (report: { modelChecks: { requested: string }[]; models: string[]; reports: { modelUsageKeys: string[] }[] }) =>
  [report.modelChecks.map(({ requested }) => requested), report.models, [...new Set(report.reports.flatMap(turn => turn.modelUsageKeys))]];
type Turns = readonly { prompt: string; chat: number; startsWithSlash: boolean; commandLines: string[]; exactModelCalls: number | null }[];

describe("the rows of the small Grok live check", { concurrency: 3 }, () => {
  it("passes each row on one chat when the answer comes after the wait", async t => {
    const { status, text, report, causes, records } = await rehearseSmall(t);
    assert.equal(status, 0, text);
    assert.deepEqual(causes, PASS);
    assert.deepEqual([report.success, report.check, report.blockers, report.waitPath, report.newChatCause, report.droppedAfterMs, report.fault],
      [true, "small", [], "kept_open", null, null, null]);
    assert.deepEqual([report.counts.starts, report.counts.prompts], [1, 3]);
    assert.deepEqual(modelsOf(report), [["grok-4.7"], ["grok-4.7"], ["grok-4.7"]]);
    assert.ok(report.counts.modelCalls >= 3 && report.counts.modelCalls <= 7, text);
    assert.deepEqual(report.bashUse, { calls: 1, runs: 1 });
    assert.ok(report.signs.comment >= 1, text);
    assert.deepEqual([report.signs.eventStream, report.signs.progressToken, report.signs.progress], [true, false, 0]);
    assert.deepEqual((report.reports as Turns).map(turn => [turn.prompt, turn.chat, turn.startsWithSlash, turn.commandLines]),
      [["slash_first", 1, false, ["compact"]], ["slash_later", 1, false, ["context"]], ["wait", 1, false, []]]);
    // The report shows no path, no command, no word of the check and no text of the chat.
    assert.equal(/\/bin|\.txt|\.md|probe-|continues|Reply with|history/u.test(text), false, text);
    // The fake program got the typed text of each slash message.
    const prompts = (await records()).filter(row => row.kind === "request" && row["method"] === "session/prompt");
    assert.equal(prompts.length, 3);
  });

  it("passes each row when the program closes the call and a new chat gives the word", async t => {
    const { status, text, report, causes } = await rehearseSmall(t, CLOSES);
    assert.equal(status, 0, text);
    assert.deepEqual(causes, PASS);
    assert.deepEqual([report.success, report.blockers, report.waitPath, report.counts.starts, report.counts.prompts],
      [true, [], "new_chat", 2, 4]);
    assert.deepEqual(modelsOf(report), [["grok-4.7", "grok-4.7"], ["grok-4.7", "grok-4.7"], ["grok-4.7"]]);
    assert.ok(report.droppedAfterMs > 0 && report.droppedAfterMs < 5_000, text);
    assert.deepEqual([report.newChatCause, report.resultNotUsed, report.processExited], ["closed_call", 1, 0]);
    assert.deepEqual(report.bashUse, { calls: 1, runs: 1 });
    assert.deepEqual((report.reports as Turns).map(turn => [turn.prompt, turn.chat, turn.exactModelCalls === null]),
      [["slash_first", 1, false], ["slash_later", 1, false], ["wait", 1, true], ["wait", 2, false]]);
  });

  for (const { name, causes: named, wait } of [
    { name: "the program ends its prompt", causes: ["prompt_ended"], wait: (command: string) => [leftCall(command), done] },
    // The relay can see the closed connection before the exit. The report then has no proof of the cause.
    { name: "the program exits", causes: ["program_exited", "not_known"],
      wait: (command: string) => [leftCall(command), { do: "exit", code: 1 }] as const },
  ]) {
    it(`passes each row and names no wrong cause when ${name}`, async t => {
      const { status, text, report, causes } = await rehearseSmall(t, { wait: ({ command }) => wait(command) });
      assert.equal(status, 0, text);
      assert.deepEqual(causes, PASS);
      assert.deepEqual([report.waitPath, report.counts.starts, report.counts.prompts], ["new_chat", 2, 4], text);
      assert.ok(named.includes(report.newChatCause), text);
      assert.deepEqual(report.bashUse, { calls: 1, runs: 1 });
      assert.ok(report.droppedAfterMs > 0 && report.droppedAfterMs < 5_000, text);
    });
  }

  it("counts the progress signs when the program gives a token and drops a silent call", async t => {
    const { status, text, report, causes } = await rehearseSmall(t, { callIdleLimitMs: 1_000 });
    assert.equal(status, 0, text);
    assert.deepEqual(causes, PASS);
    assert.deepEqual([report.waitPath, report.signs.progressToken, report.signs.comment], ["kept_open", true, 0]);
    assert.ok(report.signs.progress >= 1, text);
  });

  for (const { name, rehearsal, change, blockers, path } of [
    { name: "a new chat that gives no word", rehearsal: { ...CLOSES, renewed: () => [done] },
      change: { wait: "fail:no_word_after_drop" }, blockers: ["wait"], path: "new_chat" },
    { name: "a tool that ran two times", rehearsal: { wait: ({ command }) => {
      const call = { do: "call", tool: "Bash", input: { command } } as const;
      return [call, call, done];
    } }, change: { wait: "fail:bash_repeated" }, blockers: ["wait"], path: "kept_open" },
    { name: "a first slash text that the program runs", rehearsal: { first: () => ownCommand },
      change: { slash_first: "fail:own_command" }, blockers: ["slash_first", "turn_usage"], path: "kept_open" },
    { name: "a later slash text that the program runs", rehearsal: { later: () => ownCommand },
      change: { slash_later: "fail:own_command" }, blockers: ["slash_later", "turn_usage"], path: "kept_open" },
    { name: "a program that does not list the commands", rehearsal: { fakeCommand: "none" },
      change: { slash_first: "not_proven:no_listed_command", slash_later: "not_proven:no_listed_command" },
      blockers: ["slash_first", "slash_later"], path: "kept_open" },
    { name: "a refused model", rehearsal: { fakeRefusal: true },
      change: { slash_first: "not_run:model_refused", slash_later: "not_run:model_refused", wait: "not_run:model_refused" },
      blockers: ["slash_first", "slash_later", "wait"], path: null },
  ] as readonly { name: string; rehearsal: SmallRehearsal; change: object; blockers: string[]; path: string | null }[]) {
    it(`fails and keeps each other row after ${name}`, async t => {
      const { status, text, report, causes } = await rehearseSmall(t, rehearsal);
      assert.equal(status, 1, text);
      assert.deepEqual(causes, { ...PASS, ...change });
      assert.deepEqual([report.fault, report.blockers, report.waitPath], [null, blockers, path]);
    });
  }
});
