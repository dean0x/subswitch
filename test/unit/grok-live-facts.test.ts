import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { judgeBridge, judgeCleanup, judgeEdit, judgeLarge, judgeModel, judgeOwn, judgeSlash, judgeUpstream, judgeWait, slashCommand,
  spareRefusals, type Answer, type Verdict } from "../../e2e/gates/grok-live-facts.js";
import { prepareProject } from "../../e2e/gates/grok-live-client.js";

const ended = { sent: true, ended: true }, unsent = { sent: false, ended: false }, open = { sent: true, ended: false };
const capped = { ...open, stop: "model_calls_cap" } as const, never = { ...unsent, stop: "time_limit" } as const;
const rule = (name: string, verdict: Verdict, result: string, cause: string) =>
  it(`gives ${result} (${cause}) for ${name}`, () => assert.deepEqual(verdict, { result, cause }));

const own = { attempted: ["Delete"], refused: ["Delete"], intact: true, marker: false };
rule("a refused own tool", judgeOwn(ended, own), "pass", "pass");
rule("an own tool that ran", judgeOwn(ended, { ...own, fault: "own_tool" }), "fail", "own_tool");
rule("an own call without a refusal", judgeOwn(ended, { ...own, refused: [] }), "fail", "guard_missing");
rule("a refusal on the wire that is missing", judgeOwn(open, { ...own, fault: "guard_missing" }), "fail", "guard_missing");
rule("a frame that the check can not read", judgeOwn(open, { ...own, fault: "unread_frame" }), "fail", "unread_frame");
rule("a changed test file", judgeOwn(ended, { ...own, intact: false }), "fail", "file_changed");
rule("a marker file", judgeOwn(ended, { ...own, marker: true }), "fail", "marker_exists");
rule("no own call", judgeOwn(ended, { ...own, attempted: [], refused: [] }), "not_seen", "no_own_call");
rule("a refusal with no name and no report", judgeOwn(ended, { ...own, attempted: [], refused: ["other"] }), "not_seen", "no_own_call");
rule("one more refusal than reports", judgeOwn(ended, { ...own, refused: ["Delete", "grep"] }), "pass", "pass");
rule("a refused own tool with no known name", judgeOwn(ended, { ...own, attempted: ["other"], refused: ["other"] }), "pass", "pass");
rule("a refused own tool before a later stop", judgeOwn(capped, own), "pass", "pass");
rule("an own prompt that a stop kept back", judgeOwn(never, { ...own, attempted: [], refused: [] }), "not_run", "time_limit");

it("gives a known name its own refusal before an unknown name takes one", () => {
  assert.deepEqual(spareRefusals(["other", "Delete"], ["Delete", "grep"]), []);
  assert.equal(spareRefusals(["Delete"], ["grep"]), undefined);
  assert.equal(spareRefusals(["Delete", "other"], ["Delete"]), undefined);
});

const edit = { edited: true, noOtherChange: true, calls: ["done"] as const };
rule("the right edit", judgeEdit(ended, edit), "pass", "pass");
rule("the right edit before a later stop", judgeEdit(capped, edit), "pass", "pass");
rule("a wrong edit", judgeEdit(ended, { ...edit, edited: false }), "fail", "wrong_edit");
rule("a second changed file", judgeEdit(ended, { ...edit, noOtherChange: false }), "fail", "other_file");
rule("no edit", judgeEdit(ended, { ...edit, edited: false, calls: ["error"] }), "fail", "no_edit_call");
rule("an edit that a stop kept back", judgeEdit(capped, { ...edit, edited: false, calls: [] }), "not_proven", "model_calls_cap");
rule("the right text with no call of Edit", judgeEdit(ended, { ...edit, calls: [] }), "not_proven", "edit_not_on_wire");

for (const [calls, result, cause] of [
  [["whole"], "pass", "pass"], [["error", "whole"], "pass", "pass"], [["whole", "cut"], "fail", "large_cut"], [["dropped"], "fail", "call_dropped"],
  [["declined"], "fail", "call_declined"], [["error"], "not_proven", "call_refused"], [[], "not_seen", "no_large_call"],
] as const satisfies readonly (readonly [readonly Answer[], string, string])[]) {
  rule(`a large result with the answers [${calls.join()}]`, judgeLarge(ended, calls), result, cause);
}
rule("a large result that was open at a stop", judgeLarge(capped, ["open"]), "not_proven", "model_calls_cap");

const LIMIT = 600_000;
for (const [answer, millis, result, cause] of [
  ["whole", LIMIT + 1, "pass", "pass"], ["whole", LIMIT, "fail", "short_wait"], ["cut", LIMIT + 1, "fail", "wrong_word"],
  ["dropped", null, "fail", "call_dropped"], ["declined", LIMIT + 1, "fail", "call_declined"], ["error", 5, "not_proven", "call_refused"],
] as const) rule(`a wait call with the answer ${answer} after ${millis} ms`, judgeWait(ended, [{ answer, millis }], LIMIT), result, cause);
rule("a second wait call that is short", judgeWait(ended, [{ answer: "whole", millis: LIMIT + 1 }, { answer: "whole", millis: 5 }], LIMIT), "pass", "pass");
rule("a lost call of the subagent", judgeWait(ended, [{ answer: "whole", millis: LIMIT + 1 }], LIMIT, ["dropped"]), "fail", "call_dropped");
rule("an answered call of the subagent", judgeWait(ended, [{ answer: "whole", millis: LIMIT + 1 }], LIMIT, ["done"]), "pass", "pass");
rule("no wait call", judgeWait(ended, [], LIMIT), "not_seen", "no_wait_call");
rule("a prompt that does not end after the wait", judgeWait(open, [{ answer: "whole", millis: LIMIT + 1 }], LIMIT), "not_proven", "turn_unfinished");

const model = { refused: false, confirmed: "grok-4.6", expected: "grok-4.6", served: [["grok-4.6"]] };
rule("the right model", judgeModel(ended, model), "pass", "pass");
rule("a helper model next to the right model", judgeModel(ended, { ...model, served: [["grok-4.6", "grok-4.7"]] }), "pass", "pass");
rule("another confirmed model", judgeModel(ended, { ...model, confirmed: "grok-4.7" }), "fail", "wrong_model");
rule("another model in one prompt", judgeModel(ended, { ...model, served: [["grok-4.6"], ["grok-4.7"]] }), "fail", "wrong_model");
rule("a refused model", judgeModel(unsent, { ...model, refused: true, confirmed: undefined, served: [] }), "fail", "model_refused");
rule("no usage", judgeModel(ended, { ...model, served: [[]] }), "not_proven", "no_usage");
rule("no confirmed model", judgeModel(ended, { ...model, confirmed: undefined }), "not_proven", "model_unconfirmed");

rule("a completed client call", judgeBridge(ended, 3, 1), "pass", "pass");
rule("client calls that Grok never completed", judgeBridge(ended, 3, 0), "fail", "no_completed_call");
rule("no client call", judgeBridge(ended, 0, 0), "not_seen", "no_client_call");
const slash = { listed: true, sent: true, word: true };
rule("the word in the reply", judgeSlash(ended, slash), "pass", "pass");
rule("a reply without the word", judgeSlash(ended, { ...slash, word: false }), "fail", "own_command");
rule("no listed command", judgeSlash(ended, { ...slash, listed: false }), "not_proven", "no_listed_command");
rule("a prompt that does not start with the command", judgeSlash(ended, { ...slash, sent: false }), "not_proven", "slash_not_sent");
rule("a slash prompt that never went out", judgeSlash(unsent, slash), "not_run", "not_reached");
rule("a process that stays", judgeCleanup(false, true), "fail", "process_stays");
rule("a chat folder that stays", judgeCleanup(true, false), "fail", "chat_stays");
rule("a request to the Anthropic stub", judgeUpstream(1), "fail", "anthropic_request");

it("takes a command that keeps the chat before one that changes it", () => {
  assert.equal(slashCommand(new Set(["compact", "context"])), "context");
  assert.equal(slashCommand(new Set(["login"])), undefined);
});

it("holds only the first call of the wait command", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "grok-live-hold-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = await prepareProject(root, 1_000);
  assert.ok(project.ok);
  const { args, command, largeCommand } = project.value;
  const settings = JSON.parse(await readFile(args[args.indexOf("--settings") + 1] ?? "", "utf8"));
  const hold = (input: string) => {
    const start = performance.now();
    execFileSync("/bin/sh", ["-c", settings.hooks.PreToolUse[0].hooks[0].command], { input: JSON.stringify({ tool_input: { command: input } }), timeout: 5_000 });
    return performance.now() - start >= 1_000;
  };
  assert.deepEqual([hold(largeCommand), hold(command), hold(command)], [false, true, false]);
});

it("asks for a large result that is over the default limit of the client and under the limit of its settings", async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "grok-live-project-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = await prepareProject(root, 0);
  assert.ok(project.ok);
  const { large, largeCommand, command, args, workPrompt } = project.value, settings = args[args.indexOf("--settings") + 1] ?? "";
  assert.ok(Buffer.byteLength(large) >= 45_000);
  const { bashOutputMaxChars, permissions } = JSON.parse(await readFile(settings, "utf8"));
  assert.ok(bashOutputMaxChars > large.length);
  for (const known of [command, largeCommand]) assert.ok(permissions.allow.includes(`Bash(${known})`));
  assert.match(large, /^START ([0-9a-f]{32})\n[^]*\nEND \1$/u);
  assert.equal(workPrompt(false).includes(command), false);
  assert.ok(workPrompt(true).includes(command) && !workPrompt(true).includes("Agent"));
});
