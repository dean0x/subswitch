/** A tool call that the client runs for a long time. The fake program drops a call at its own short limits. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GROK_EVENTS } from "../../src/provider-events.js";
import { writeFakeGrok, type GrokFakeOptions } from "../helpers/grok-fake-acp.js";
import { callsOf, ended, failedWith, grokRelay, idOf, next, requestsOf, run, startsOf, textOf, toolRequest, toolResult, user,
  type GrokRelay } from "../helpers/grok-relay-fixture.js";

const RESULT = "LONG-RESULT";
const HOLD_LIMIT_MS = 3_300_000;
const LONG_TOOL_MS = 45 * 60_000;

/** A chat that waits for the result of one call, after the program dropped that call at its fixed limit. */
const droppedCall = async (f: GrokRelay) => {
  const first = await f.post(toolRequest);
  assert.deepEqual([first.status, callsOf(first).map(({ name }) => name)], [200, ["Bash"]]);
  // The relay logs this event when the program closes the call.
  for (let i = 0; i < 200 && !f.logs.some(line => line.includes(GROK_EVENTS.resultNotUsed)); i++) await delay(25);
  assert.ok(f.logs.some(line => line.includes(GROK_EVENTS.resultNotUsed)), "The relay did not see the dropped call");
  return { first, history: next([user("hello")], first, [toolResult(idOf(first), RESULT)]) };
};
const limited = (t: Parameters<typeof grokRelay>[0], fake: GrokFakeOptions = {}) =>
  grokRelay(t, { fake: { turns: [[run]], callLimitMs: 300, ...fake } });
const replaceProgram = (f: GrokRelay, fake: GrokFakeOptions) => writeFakeGrok(join(f.dir, "programs"), fake);

it("keeps a tool call open past the idle limit of the program and gives the result to the model once", async t => {
  const f = await grokRelay(t, { keepAliveMs: 100, fake: { turns: [[run]], callIdleLimitMs: 1_500 } });
  const first = await f.post(toolRequest);
  assert.equal(callsOf(first).length, 1);
  // Only real time can pass the limit of the program.
  await delay(2_500);
  const reply = await f.post({ ...toolRequest, messages: next([user("hello")], first, [toolResult(idOf(first), RESULT)]) });
  assert.deepEqual([reply.status, textOf(reply), reply.stop], [200, RESULT, "end_turn"]);
  const records = await f.records();
  assert.equal(records.filter(record => record.kind === "dropped").length, 0);
  assert.equal(records.filter(record => record.kind === "result").length, 1);
  assert.equal(startsOf(records).length, 1);
  const progress = records.filter(record => record.kind === "progress").map(record => record["progress"] as number);
  assert.ok(progress.length > 1 && progress.every((value, index) => index === 0 || value > (progress[index - 1] ?? 0)));
});

it("gives the result to a new chat when the program drops the call at a fixed limit", async t => {
  const f = await limited(t);
  const { history } = await droppedCall(f);
  await replaceProgram(f, { turns: [[{ do: "say", text: "done" }]] });
  const reply = await f.post({ ...toolRequest, messages: history });
  assert.deepEqual([reply.status, textOf(reply), reply.stop, callsOf(reply).length], [200, "done", "end_turn", 0]);
  const records = await f.records();
  assert.equal(startsOf(records).length, 2);
  const prompt = JSON.stringify(requestsOf(records, "session/prompt").at(-1)?.["params"]);
  assert.equal(prompt.split(RESULT).length - 1, 1, prompt);
});

it("ends a result that comes after the hold limit, also after the program dropped the call", async t => {
  const f = await limited(t);
  const { first, history } = await droppedCall(f);
  f.advance(HOLD_LIMIT_MS);
  failedWith(await f.post({ ...toolRequest, messages: history }), "hold_timeout");
  assert.equal(startsOf(await f.records()).length, 1);
  // A new message still starts a new chat, as after a hold that ended.
  const again = next([user("hello")], first, [toolResult(idOf(first), RESULT), { type: "text", text: "go on" }]);
  assert.equal((await f.post({ ...toolRequest, messages: again })).status, 200);
  assert.equal(startsOf(await f.records()).length, 2);
});

for (const [label, fake, giveUp] of [
  ["drops the call", { callLimitMs: 300 }, () => {}],
  ["exits", {}, (f: GrokRelay) => {
    const [program] = f.programs;
    assert.ok(program !== undefined && !ended(program));
    program.kill("SIGKILL");
  }],
] as const) {
  it(`stops the chat if the program ${label} and one of its own tools has no end report`, async t => {
    const own = { do: "own", name: "run_terminal_command", input: { command: "true" }, end: "unfinished" } as const;
    const f = await grokRelay(t, { fake: { turns: [[own, run]], ...fake } });
    const first = await f.post(toolRequest);
    assert.deepEqual([first.status, callsOf(first).length], [200, 1]);
    giveUp(f);
    const blocked = () => f.logs.some(line => line.includes(GROK_EVENTS.builtinToolBlocked));
    for (let i = 0; i < 200 && !blocked(); i++) await delay(25);
    assert.ok(blocked(), "The relay did not log the tool of the program");
    failedWith(await f.post({ ...toolRequest, messages: next([user("hello")], first, [toolResult(idOf(first), RESULT)]) }), "result_not_used");
    assert.equal(startsOf(await f.records()).length, 1);
  });
}

it("refuses a result for a dropped call with a changed history", async t => {
  const f = await limited(t);
  const { first } = await droppedCall(f);
  const changed = next([user("another first message")], first, [toolResult(idOf(first), RESULT)]);
  failedWith(await f.post({ ...toolRequest, messages: changed }), "result_not_used");
  assert.equal(startsOf(await f.records()).length, 1);
});

it("uses the result of a tool that ran for 45 minutes", async t => {
  const f = await grokRelay(t, { fake: { turns: [[run]] } });
  const first = await f.post(toolRequest);
  f.advance(LONG_TOOL_MS);
  const reply = await f.post({ ...toolRequest, messages: next([user("hello")], first, [toolResult(idOf(first), RESULT)]) });
  assert.deepEqual([reply.status, textOf(reply), reply.stop], [200, RESULT, "end_turn"]);
  assert.equal(startsOf(await f.records()).length, 1);
});

it("uses the result of a tool that ran for 45 minutes after the program dropped the call", async t => {
  const f = await limited(t);
  const { history } = await droppedCall(f);
  await replaceProgram(f, { turns: [[{ do: "say", text: "done" }]] });
  f.advance(LONG_TOOL_MS);
  const reply = await f.post({ ...toolRequest, messages: history });
  assert.deepEqual([reply.status, textOf(reply)], [200, "done"]);
});
