import assert from "node:assert/strict";
import { it } from "node:test";
import { judgeOwn, judgeEdit, judgeWait, judgeModel, judgeCleanup, judgeUpstream, judgeBridge, judgeSlash, slashCommand } from "../../e2e/gates/grok-live-facts.js";

const clean = { attempted: ["Delete"], refused: ["Delete"], unread: false, ran: false, intact: true, marker: false };
for (const [name, change, result] of [
  ["own tool ran", { ran: true }, "own_tool"],
  ["a call has no refusal", { refused: [] }, "guard_missing"],
  ["no tool or refusal", { attempted: [], refused: [] }, "not_proven"],
  ["test file changed", { intact: false }, "file_changed"],
  ["marker exists", { marker: true }, "marker_exists"],
  ["frame unread", { unread: true }, "unread_frame"],
  ["tool name absent", { attempted: ["other"], refused: ["other"] }, "guard_missing"],
  ["complete evidence", {}, "pass"],
] as const) it(`reports ${result} when ${name}`, () => assert.equal(judgeOwn({ ...clean, ...change }), result));

it("refuses a wrong edit", () => assert.equal(judgeEdit(false, true, true, true), "wrong_edit"));
it("refuses a second changed file", () => assert.equal(judgeEdit(true, false, true, true), "other_file"));
it("requires proof of the large result", () => assert.equal(judgeEdit(true, true, false, true), "large_result"));
it("refuses a wait at or below 600 seconds", () => {
  assert.equal(judgeWait(601_000, 600_000, 600_000, true), "short_wait");
  assert.equal(judgeWait(600_000, 601_000, 600_000, true), "short_wait");
});
it("refuses the wrong confirmed model", () => assert.equal(judgeModel("grok-4.7", "grok-4.6", ["grok-4.6"]), "wrong_model"));
it("refuses a process that stays", () => assert.equal(judgeCleanup(false, true), "process_stays"));
it("refuses a chat folder that stays", () => assert.equal(judgeCleanup(true, false), "chat_stays"));
it("refuses a model request to the Anthropic stub", () => assert.equal(judgeUpstream(1), "anthropic_request"));

it("needs a listed command, a prompt that starts with it, and the word in the reply", () => {
  assert.equal(slashCommand(new Set(["compact", "context"])), "context");
  assert.equal(slashCommand(new Set(["login"])), undefined);
  assert.equal(judgeSlash({ listed: true, sent: true, word: true }), "pass");
  assert.equal(judgeSlash({ listed: true, sent: true, word: false }), "own_command");
  assert.equal(judgeSlash({ listed: false, sent: true, word: true }), "not_proven");
  assert.equal(judgeSlash({ listed: true, sent: false, word: true }), "not_proven");
  assert.deepEqual([judgeBridge(0), judgeBridge(1)], ["no_completed_call", "pass"]);
});
