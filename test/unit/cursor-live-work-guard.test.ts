import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { checkText, createBudget, guardHost, type Budget, type StopCode } from "../../e2e/gates/cursor-live-guard.js";
import { LIVE_PARTS, WORK_ROWS } from "../../e2e/gates/cursor-live-parts.js";
import type { LiveModel, Scenario, WorkId } from "../../e2e/gates/cursor-live-scenarios.js";
import { COMMAND, OTHER_MODELS, prepareWork } from "../../e2e/gates/cursor-live-work.js";
import { HISTORY_PREFACE } from "../../src/acp-history.js";
import type { CursorHost } from "../../src/cursor-host.js";
import type { CursorHostEvent, CursorHostRunEnd } from "../../src/cursor-host-run.js";
import { err, ok } from "../../src/result.js";
import { settle } from "../helpers/cursor-fake-host.js";

const COUNTS = { input: 100, output: 10, cacheRead: 60, cacheWrite: 0 };
const completed = { kind: "run_end", outcome: "completed", counts: COUNTS } as const;
const cancelled = { ...completed, outcome: "cancelled" } as const;
const prompt = (...rows: object[]) => [HISTORY_PREFACE, ...rows.map((row) => JSON.stringify(row))].join("\n");
const user = (text: string) => ({ type: "text", role: "user", text });
const frame = { generation: 1, operationId: 1, event: 1, chat: 1 } as const;
const usage = (modelStep: number): CursorHostEvent => ({ ...frame, kind: "usage", modelStep, counts: COUNTS });
const call = (modelStep: number, id: number, name: string, input: Record<string, unknown>): CursorHostEvent => ({ ...frame, kind: "tool_call", modelStep, call: id, name, input } as CursorHostEvent);
const text = { ...frame, kind: "text_delta", modelStep: 1, text: "one" } as CursorHostEvent;
const given = (s: Scenario, tool: string): Record<string, unknown> => {
  const line = s.ask.split("\n").find((row) => row.includes(`. ${tool} with {`)) ?? "";
  return JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
};

/** Each send takes the next list of events. An empty list gives a run that stays open. */
async function rig(t: TestContext, id: WorkId, scripts: (s: Scenario) => readonly (readonly (CursorHostEvent | CursorHostRunEnd)[])[] = () => [], cancelMs = 60_000) {
  const folder = await mkdtemp(join(tmpdir(), "cursor-work-guard-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const scenario = await prepareWork(id, folder);
  const plan = LIVE_PARTS[2].scenarios.find((row) => row.id === id);
  assert.ok(plan !== undefined);
  const budget: Budget = plan.budget(LIVE_PARTS[2].budget());
  const seen = { sends: [] as number[], steps: [] as number[], answers: 0, cancels: [] as number[], stops: 0, firstText: 0 };
  const queue = [...scripts(scenario)];
  const nothing = async () => {};
  const inner: CursorHost = {
    create: async () => ok(1), check: async () => ok(undefined), close: nothing, stop: nothing,
    signInState: async () => ok({ source: "env" }), modelList: async () => ok([]), login: async () => err("run_failed"),
    cancel: async (chat) => { seen.cancels.push(chat); },
    send: async (chat, _prompt, { maxSteps }) => {
      seen.sends.push(chat);
      seen.steps.push(maxSteps);
      const events = [...queue.shift() ?? []];
      return ok({ ended: Promise.resolve(completed), next: () => {
        const next = events.shift();
        return next === undefined ? new Promise<never>(() => {}) : Promise.resolve(next);
      } });
    },
    answer: async () => { seen.answers++; return ok(undefined); },
  };
  const guard = guardHost({ inner, scenario, budget, words: ["fixture-person"], onFirstSend: () => {}, onStop: () => { seen.stops++; },
    onFirstText: () => { seen.firstText++; }, cancelMs });
  const send = (chat: number, value: string) => guard.host.send(chat, value, { maxSteps: 256, maxOutputTokens: 1 });
  const open = async (chat: number, value: string) => { const sent = await send(chat, value); assert.ok(sent.ok); return sent.value; };
  const chat = (model: Pick<LiveModel, "id">, params: { id: string; value: string }[]) => guard.host.create({ model: { id: model.id, params }, tools: [] });
  const answer = (chatId: number, callId: number, value: string) => guard.host.answer(chatId, callId, { content: [{ type: "text", text: value }], isError: false });
  return { ...guard, scenario, budget, seen, send, open, chat, answer };
}
type Rig = Awaited<ReturnType<typeof rig>>;
const stopped = (s: Rig, code: StopCode) => { assert.deepEqual([s.facts().stopped, s.seen.stops], [code, 1]); };

for (const [name, tool, change, code] of [
  ["another command", "Bash", { command: "cat lines.txt" }, "tool_call"],
  ["a command with more text", "Bash", { command: `${COMMAND}; ls` }, "tool_call"],
  ["an edit with another text", "Edit", { new_string: "other" }, "tool_call"],
  ["an edit outside the folder", "Edit", { file_path: "/sample/alpha.txt" }, "tool_call"],
  ["a new file outside the folder", "Write", { file_path: "/sample/note.txt" }, "tool_call"],
  ["a read outside the folder", "Read", { file_path: "/sample/alpha.txt" }, "tool_call"],
] as const) {
  it(`gives Claude Code no call for ${name}`, async (t) => {
    const s = await rig(t, "E1", (scenario) => [[call(1, 1, tool, { ...given(scenario, tool), ...change })]]);
    const run = await s.open(1, prompt(user(s.scenario.ask)));
    assert.deepEqual(await run.next(), { kind: "run_fault", code: "foreign_tool" });
    stopped(s, code);
    assert.deepEqual(s.seen.cancels, [1]);
  });
}

for (const tool of ["Edit", "Write", "Bash"] as const) {
  it(`stops a second ${tool} call with the same input, in one run and in a history`, async (t) => {
    const s = await rig(t, "E1", (scenario) => [[1, 2].map((id) => call(id, id, tool, given(scenario, tool)))]);
    const run = await s.open(1, prompt(user(s.scenario.ask)));
    assert.equal((await run.next()).kind, "tool_call");
    assert.equal((await run.next()).kind, "run_fault");
    stopped(s, "tool_repeat");
    const old = await rig(t, "E1");
    const row = (id: string) => ({ type: "tool_use", id, name: tool, input: given(old.scenario, tool) });
    assert.equal((await old.send(1, prompt(user(old.scenario.ask), row("a"), row("b")))).ok, false);
    stopped(old, "tool_repeat");
  });
}

it("refuses a command result that is not the number of lines, and a private text next to a line end", async (t) => {
  const s = await rig(t, "E1", (scenario) => [[call(1, 1, "Bash", given(scenario, "Bash"))]]);
  await (await s.open(1, prompt(user(s.scenario.ask)))).next();
  assert.equal((await s.answer(1, 1, "       7")).ok, false);
  stopped(s, "tool_result");
  assert.equal(s.seen.answers, 0);
  assert.equal(checkText(JSON.stringify("line\nfixture-person"), ["fixture-person"]), "private_text");
});

const helperAsk = (s: Rig) => prompt(user(s.scenario.helper?.ask ?? ""));

it("holds the subagent to one read of its file, in a chat of its own", async (t) => {
  const s = await rig(t, "E2", ({ work }) => [[], [call(1, 1, "Read", { file_path: join(work, "alpha.txt") })]]);
  await s.open(1, prompt(user(s.scenario.ask)));
  const run = await s.open(2, helperAsk(s));
  assert.equal((await run.next()).kind, "tool_call");
  assert.equal((await s.answer(2, 1, `1\tThe sample word is ${s.scenario.hidden}.\n2\t`)).ok, true);
  assert.equal(s.facts().stopped, null);
});

for (const [name, tool] of [["a command", "Bash"], ["a subagent of its own", "Agent"], ["another file", "Read"]] as const) {
  it(`stops the subagent on ${name}`, async (t) => {
    const s = await rig(t, "E2", (scenario) => [[], [call(1, 1, tool, tool === "Agent" ? given(scenario, "Agent")
      : tool === "Bash" ? { command: COMMAND } : { file_path: join(scenario.work, "CLAUDE.md") })]]);
    await s.open(1, prompt(user(s.scenario.ask)));
    assert.equal((await (await s.open(2, helperAsk(s))).next()).kind, "run_fault");
    stopped(s, "tool_call");
    assert.deepEqual(s.seen.cancels, [1, 2]);
  });
}

it("stops a second subagent, as a call and as a chat", async (t) => {
  const s = await rig(t, "E2", (scenario) => [[1, 2].map((id) => call(1, id, "Agent", given(scenario, "Agent")))]);
  const run = await s.open(1, prompt(user(s.scenario.ask)));
  assert.equal((await run.next()).kind, "tool_call");
  assert.equal((await run.next()).kind, "run_fault");
  stopped(s, "tool_repeat");
  const chats = await rig(t, "E2");
  await chats.open(1, prompt(user(chats.scenario.ask)));
  await chats.open(2, helperAsk(chats));
  assert.equal((await chats.send(3, helperAsk(chats))).ok, false);
  stopped(chats, "helper_repeat");
});

it("stops a main prompt that reads the file itself, that has the word early, or that mixes both questions", async (t) => {
  const own = await rig(t, "E2", ({ work }) => [[call(1, 1, "Read", { file_path: join(work, "alpha.txt") })]]);
  assert.equal((await (await own.open(1, prompt(user(own.scenario.ask)))).next()).kind, "run_fault");
  stopped(own, "tool_call");
  const early = await rig(t, "E2");
  assert.equal((await early.send(1, prompt(user(early.scenario.ask), user(early.scenario.hidden ?? "")))).ok, false);
  stopped(early, "hidden_text");
  const mixed = await rig(t, "E2");
  assert.equal((await mixed.send(1, prompt(user(mixed.scenario.ask), user(mixed.scenario.helper?.ask ?? "")))).ok, false);
  stopped(mixed, "prompt_form");
  assert.deepEqual(mixed.seen.sends, []);
});

it("refuses a later prompt that is not the expected one", async (t) => {
  const s = await rig(t, "E2", () => [[completed]]);
  await (await s.open(1, prompt(user(s.scenario.ask)))).next();
  assert.equal((await s.send(1, "Go on.")).ok, false);
  stopped(s, "prompt_form");
});

const again = (s: Rig) => `[Request interrupted by user]\n\n${s.scenario.laterAsk}`;
/** The first answer started, and the user cancels it. */
const cancelFirst = async (s: Rig) => {
  const run = await s.open(1, prompt(user(s.scenario.ask)));
  await run.next();
  assert.equal(s.seen.firstText, 1);
  s.cancelling();
  return run;
};

it("accepts the count of the open model call and the new question after a cancel", async (t) => {
  const s = await rig(t, "E3", () => [[text, usage(1), cancelled], [completed]]);
  const run = await cancelFirst(s);
  assert.equal((await run.next()).kind, "usage");
  await run.next();
  await s.cancelConfirmed;
  s.askingAgain();
  assert.equal((await (await s.open(1, again(s))).next()).kind, "run_end");
  assert.equal(s.facts().stopped, null);
  assert.deepEqual(s.work().runs.map(({ outcome }) => outcome), ["cancelled", "completed"]);
  assert.ok((s.work().cancelMs ?? -1) >= 0);
});

it("stops when the cancelled run is not over in time", async (t) => {
  const s = await rig(t, "E3", () => [[text]], 20);
  await cancelFirst(s);
  for (let i = 0; i < 100 && s.seen.stops === 0; i++) await new Promise((resolve) => { setTimeout(resolve, 5); });
  stopped(s, "cancel_late");
  assert.deepEqual(s.seen.cancels, [1]);
});

it("stops when the run ended before the cancel, or ends as if there was no cancel", async (t) => {
  const early = await rig(t, "E3", () => [[text, completed]]);
  const run = await early.open(1, prompt(user(early.scenario.ask)));
  await run.next();
  await run.next();
  early.cancelling();
  stopped(early, "cancel_missed");
  const s = await rig(t, "E3", () => [[text, completed]]);
  await (await cancelFirst(s)).next();
  stopped(s, "cancel_missed");
});

it("stops on each form of new work after the cancel", async (t) => {
  const step = await rig(t, "E3", () => [[text, usage(1), usage(2)]]);
  const run = await cancelFirst(step);
  assert.equal((await run.next()).kind, "usage");
  assert.equal((await run.next()).kind, "run_fault");
  stopped(step, "late_model_call");
  for (const act of [(s: Rig) => s.send(1, again(s)), (s: Rig) => s.chat({ id: "grok-4.7" }, [{ id: "reasoning_effort", value: "low" }])]) {
    const s = await rig(t, "E3", () => [[text, cancelled]]);
    await (await cancelFirst(s)).next();
    await settle();
    assert.equal((await act(s)).ok, false);
    stopped(s, "late_model_call");
    assert.equal(s.seen.sends.length, 1);
  }
});

it("stops a tool call in the cancel scenario", async (t) => {
  const s = await rig(t, "E3", ({ work }) => [[call(1, 1, "Read", { file_path: join(work, "CLAUDE.md") })]]);
  assert.equal((await (await s.open(1, prompt(user(s.scenario.ask)))).next()).kind, "run_fault");
  stopped(s, "tool_call");
});

const RESERVED: Readonly<Record<WorkId, readonly number[]>> = { E1: [8, 2], E2: [5, 5, 4], E3: [3, 3], L6: [7, 7], L5: [40, 4], L4: [4, 4, 4] };
for (const [id, calls] of Object.entries(RESERVED) as [WorkId, readonly number[]][]) {
  it(`${id} stops at its own caps for sends, for model calls and for one run`, () => {
    const { caps } = WORK_ROWS[id];
    const plan = LIVE_PARTS[2].scenarios.find((row) => row.id === id);
    assert.ok(plan !== undefined);
    const byCall = plan.budget(LIVE_PARTS[2].budget());
    assert.deepEqual(calls.map(() => byCall.reserve()), calls.map((value) => ok(value)));
    assert.equal(byCall.totals().modelCallsReserved, caps.modelCalls);
    assert.deepEqual(byCall.reserve(), err(calls.length === caps.sends ? "send_cap" : "model_call_cap"));
    const bySend = plan.budget(LIVE_PARTS[2].budget());
    for (let i = 0; i < caps.sends; i++) {
      const got = bySend.reserve();
      assert.ok(got.ok);
      bySend.release(got.value);
    }
    assert.deepEqual(bySend.reserve(), err("send_cap"));
  });
}

it("stops all of part 2 at 18 sends and at 110 model calls, above the rows", () => {
  const whole = LIVE_PARTS[2].budget();
  const row = () => createBudget({ sends: 99, modelCalls: 999 }, { most: 8, least: 2 }, whole);
  const sends = row();
  for (let i = 0; i < 18; i++) {
    assert.ok(sends.reserve(2).ok);
    sends.release(2);
  }
  assert.deepEqual(sends.reserve(), err("send_cap"));
  assert.equal(sends.totals().sends, 18);
  assert.deepEqual(LIVE_PARTS[2].budget().reserve(99), ok(40));
  const total = LIVE_PARTS[2].budget();
  const calls = createBudget({ sends: 99, modelCalls: 999 }, { most: 40, least: 2 }, total);
  assert.deepEqual([calls.reserve(), calls.reserve(), calls.reserve(), calls.reserve()], [ok(40), ok(40), ok(30), err("model_call_cap")]);
  assert.equal(total.totals().modelCallsReserved, 110);
});

it("accepts each model only with its own form of low effort", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "cursor-work-model-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  for (const [i, model] of OTHER_MODELS.entries()) {
    const good = model.effortParam === undefined ? [] : [{ id: model.effortParam, value: "low" }];
    await mkdir(join(folder, String(i)));
    const scenario = await prepareWork("L4", join(folder, String(i)), model);
    const create = async (id: string, params: { id: string; value: string }[]) => {
      const inner = { create: async () => ok(1), cancel: async () => {} } as unknown as CursorHost;
      const guard = guardHost({ inner, scenario, budget: createBudget(), words: [], onFirstSend: () => {}, onStop: () => {} });
      await guard.host.create({ model: { id, params }, tools: [] });
      return guard.facts().stopped;
    };
    assert.equal(await create(model.id, good), null);
    assert.equal(await create(model.id, [...good, { id: "fast", value: "false" }]), null);
    for (const [id, params] of [["grok-4.7", good], [model.id, [...good, { id: "fast", value: "true" }]], [model.id, [{ id: "effort", value: "high" }]],
      [model.id, model.effortParam === undefined ? [{ id: "effort", value: "low" }] : []]] as const) {
      assert.equal(await create(id, [...params]), "model_changed");
    }
  }
});

it("pairs the size of each reply with the exact count of its model call", async (t) => {
  const s = await rig(t, "L5", (scenario) => {
    const path = /"([^"]+)"/.exec(scenario.ask)?.[1];
    return [[call(1, 1, "Read", { file_path: path }), usage(1), usage(2), completed]];
  });
  const run = await s.open(1, prompt(user(s.scenario.ask)));
  await run.next();
  s.reply(105, false);
  for (let i = 0; i < 2; i++) await run.next();
  s.reply(120, true);
  assert.deepEqual(s.work().steps.map(({ step, reported, cachePercent }) => [step, reported, cachePercent]), [[1, 105, 60], [2, 120, 60]]);
});
