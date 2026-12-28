import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createBudget, LIMITS, runTimes } from "../../e2e/gates/grok-live-budget.js";
import { GO, consumeGo, checkTree } from "../../e2e/gates/grok-live-go.js";

const { file: GO_FILE, phrase: PHRASE } = GO.full;

for (const kind of ["starts", "prompts", "versions", "selfTests"] as const) {
  const cap = LIMITS[kind];
  it(`refuses one more ${kind} event before it starts`, () => {
    const stops: string[] = [], budget = createBudget(reason => stops.push(reason));
    for (let i = 0; i < cap; i++) assert.equal(budget.admit(kind), true);
    assert.equal(budget.admit(kind), false);
    assert.deepEqual(stops, [`${kind}_cap`]);
  });
}

it("gives only a rehearsal the short times", () => {
  const live = runTimes(false);
  assert.deepEqual([live.hold, live.threshold, live.total, live.turn, live.wait, live.reply], [605_000, 600_000, 1_200_000, 150_000, 960_000, 960_000]);
  assert.deepEqual(runTimes(false, true), live);
  assert.deepEqual(runTimes(true, true), live);
  assert.ok(runTimes(true).hold < runTimes(true).threshold * 3 && runTimes(true).total < 30_000);
  // Two slow short prompts and the long wait leave time for the other steps.
  assert.ok(2 * live.turn + live.hold + 240_000 <= live.total);
});

it("stops at the estimate before the prompt reply", () => {
  const stops: string[] = [], budget = createBudget(reason => stops.push(reason));
  const prompt = budget.begin();
  for (let i = 1; i < LIMITS.modelCalls; i++) budget.decision(prompt);
  assert.equal(budget.counts().modelCalls, LIMITS.modelCalls);
  assert.deepEqual(stops, ["model_calls_cap"]);
});

it("uses the larger reported call count", () => {
  const stops: string[] = [], budget = createBudget(reason => stops.push(reason));
  budget.finish(budget.begin(), LIMITS.modelCalls);
  assert.deepEqual(stops, ["model_calls_cap"]);
});

it("keeps the higher estimate if reported usage is smaller", () => {
  const budget = createBudget(() => assert.fail("Unexpected stop")), prompt = budget.begin();
  budget.decision(prompt);
  budget.finish(prompt, 1);
  assert.equal(budget.counts().modelCalls, 2);
});

it("refuses a go file of part 1", async t => {
  const root = await mkdtemp(join(tmpdir(), "grok-live-go-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "grok-live.go"), `${PHRASE}\n`, { mode: 0o600 });
  assert.deepEqual(consumeGo(root), { ok: false, error: "go_missing" });
  await writeFile(join(root, GO_FILE), "start the Grok live check\n", { mode: 0o600 });
  assert.deepEqual(consumeGo(root), { ok: false, error: "phrase_mismatch" });
});

it("uses up the same go file only once", async t => {
  const root = await mkdtemp(join(tmpdir(), "grok-live-go-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, GO_FILE), `${PHRASE}\n`, { mode: 0o600 });
  assert.equal(consumeGo(root).ok, true);
  assert.deepEqual(consumeGo(root), { ok: false, error: "go_missing" });
});

it("refuses if src at HEAD differs from the named SHA", () => {
  const sha = "f".repeat(40);
  const capture: string[][] = [];
  const result = checkTree(sha, args => {
    capture.push([...args]);
    return args[0] === "rev-parse" ? sha : args[0] === "status" ? "" : undefined;
  });
  assert.equal(result, false);
  assert.ok(capture.some(args => args.join(" ") === `diff --quiet ${sha} HEAD -- src package-lock.json`));
});

it("refuses a dirty file in src even if both commits match", () => {
  const sha = "f".repeat(40);
  assert.equal(checkTree(sha, args => args[0] === "rev-parse" ? sha : args[0] === "status" ? " M src/file.ts" : ""), false);
});

it("lets a rehearsal lower a cap but never raise it", () => {
  const stops: string[] = [], budget = createBudget(reason => stops.push(reason), { starts: 1, prompts: LIMITS.prompts + 1 });
  assert.equal(budget.admit("starts"), true);
  for (let i = 0; i < LIMITS.prompts; i++) assert.equal(budget.admit("prompts"), true);
  assert.equal(budget.admit("prompts"), false);
  assert.deepEqual(stops, ["prompts_cap"]);
  assert.equal(createBudget(() => {}, { starts: 0 }).admit("starts"), false);
});

for (const line of [" M e2e/gates/file.ts", "?? test/helpers/file.ts"]) {
  it(`refuses a start with the change "${line}"`, () => {
    const sha = "f".repeat(40), folder = line.slice(3, line.lastIndexOf("/"));
    // Git shows a change only if the command names its folder.
    const git = (changed: string) => (args: readonly string[]) => args[0] === "rev-parse" ? sha
      : args[0] === "status" && args.includes("--untracked-files=all") && args.includes(folder) ? changed : "";
    assert.equal(checkTree(sha, git("")), true);
    assert.equal(checkTree(sha, git(line)), false);
  });
}
