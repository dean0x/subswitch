import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { LIVE_PARTS, WORK_CAPS, WORK_ROWS } from "../../e2e/gates/cursor-live-parts.js";
import { filesMatch, sizesNear } from "../../e2e/gates/cursor-live-check.js";
import type { Permitted, WorkId } from "../../e2e/gates/cursor-live-scenarios.js";
import { CHAIN, COMMAND, OTHER_MODELS, prepareWork } from "../../e2e/gates/cursor-live-work.js";

async function sample(t: TestContext, id: WorkId) {
  const folder = await mkdtemp(join(tmpdir(), "cursor-work-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return prepareWork(id, folder);
}
type Sample = Awaited<ReturnType<typeof sample>>;
/** The complete input of one numbered line in the text of the user. */
const given = (s: Sample, tool: string): Record<string, unknown> => {
  const line = s.ask.split("\n").find((text) => text.includes(`. ${tool} with {`));
  assert.ok(line !== undefined);
  return JSON.parse(line.slice(line.indexOf("{"))) as Record<string, unknown>;
};
const matches = (forms: readonly Permitted[], text: string): boolean => forms.some((form) => typeof form === "string" ? form === text : form.test(text));

it("holds the caps that the founder reads: 18 sends, 110 model calls, and one row for each scenario", () => {
  assert.deepEqual(WORK_CAPS, { sends: 18, modelCalls: 110 });
  assert.deepEqual(Object.entries(WORK_ROWS).map(([id, { caps }]) => [id, caps.sends, caps.modelCalls]),
    [["E1", 2, 10], ["E2", 4, 14], ["E3", 2, 6], ["L6", 2, 14], ["L5", 3, 44], ["L4", 3, 12]]);
  const { phrase, timeoutMs, scenarios, goFile } = LIVE_PARTS[2];
  assert.equal(phrase, "start the Cursor live check part 2: 18 sends, 110 model calls, cursor models, low effort");
  assert.equal(timeoutMs, 40 * 60_000);
  assert.deepEqual(scenarios.map(({ id, timeoutMs: ms }) => [id, ms / 60_000]), [["E1", 5], ["E2", 5], ["E3", 5], ["L6", 5], ["L5", 12], ["L4", 5]]);
  assert.notEqual(goFile, LIVE_PARTS[1].goFile);
  assert.equal(LIVE_PARTS[1].phrase, "start the Cursor live check: 8 sends, 40 model calls, cursor:grok-4.7, low effort");
});

for (const id of Object.keys(WORK_ROWS) as WorkId[]) {
  it(`${id} writes only sample files, with fresh words and narrow permission rules`, async (t) => {
    const [first, second] = [await sample(t, id), await sample(t, id)];
    for (const [i, word] of first.answer.entries()) assert.notEqual(word, second.answer[i]);
    const names = await readdir(first.work);
    assert.ok(names.includes("CLAUDE.md"));
    // Only E1 adds a file.
    assert.deepEqual([...first.files?.keys() ?? []].filter((name) => !names.includes(name)), id === "E1" ? ["note.txt"] : []);
    for (const rule of first.allowed) {
      assert.ok([`Bash(${COMMAND})`, "Agent(general-purpose)"].includes(rule) || /^(?:Read|Edit)\(\/\/.+\/work\/[\w-]+\.txt\)$/.test(rule), "The rule is too wide");
    }
    assert.deepEqual([first.args, first.ruleText], [[], undefined]);
  });
}

it("permits only the exact change, the exact new file and the exact command", async (t) => {
  const s = await sample(t, "E1");
  const [edit, write, bash] = [given(s, "Edit"), given(s, "Write"), given(s, "Bash")];
  const read = { file_path: edit["file_path"] };
  assert.deepEqual(bash, { command: COMMAND });
  for (const [tool, input] of [["Read", read], ["Edit", edit], ["Edit", { ...edit, replace_all: false }], ["Write", write],
    ["Bash", bash], ["Bash", { ...bash, description: "Count the lines" }]] as const) assert.ok(s.results(tool, input).length > 0, tool);
  const outside = join(s.work, "..", "alpha.txt");
  for (const [tool, input] of [
    ["Read", { file_path: outside }], ["Read", { file_path: join(s.work, "lines.txt") }],
    ["Edit", { ...edit, file_path: outside }], ["Edit", { ...edit, new_string: "other" }], ["Edit", { ...edit, old_string: "sample" }],
    ["Edit", { ...edit, replace_all: true }], ["Edit", { file_path: edit["file_path"], old_string: edit["old_string"] }],
    ["Write", { ...write, file_path: outside }], ["Write", { ...write, content: `${String(write["content"])}\n` }], ["Write", { ...write, extra: 1 }],
    ["Bash", { command: `${COMMAND} ` }], ["Bash", { command: "cat lines.txt" }], ["Bash", { ...bash, run_in_background: true }],
    ["Bash", { ...bash, dangerouslyDisableSandbox: true }], ["Bash", { ...bash, description: "x".repeat(201) }], ["Bash", null],
    ["Agent", { prompt: "x" }], ["ToolSearch", { query: "x" }],
  ] as const) assert.deepEqual(s.results(tool, input), [], `${tool} ${JSON.stringify(Object.keys(input ?? {}))}`);
  assert.deepEqual([...s.once ?? []].sort(), ["Bash", "Edit", "Write"]);
  const lines = (await readFile(join(s.work, "lines.txt"), "utf8")).split("\n").length - 1;
  assert.deepEqual(s.answer, [edit["new_string"], String(lines)]);
  assert.ok(!s.ask.includes(` ${lines}`), "The question gives the number of the command");
  assert.ok(matches(s.results("Bash", bash), String(lines).padStart(8)));
  assert.ok(!matches(s.results("Bash", bash), String(lines + 1)));
  assert.ok(s.files?.get("alpha.txt")?.includes(String(edit["new_string"])));
});

const launched = (id: string, other = id, file = other) => `Async agent launched successfully. (This tool result is internal metadata — never quote or paste any part of it, including the agentId below, into a user-facing reply.)
agentId: ${id} (internal ID - do not mention to user. Use SendMessage with to: '${other}', summary: '<5-10 word recap>' to continue this agent.)
The agent is working in the background. You will be notified automatically when it completes. You know nothing about its results until that notification arrives — do not report, assume, or predict them; continue other work or respond to the user in the meantime.
Do not duplicate this agent's work — avoid working with the same files or topics it is using.
output_file: /private/tmp/claude-501/-private-sample-work/01234567-89ab-4cde-8f01-23456789abcd/tasks/${file}.output
Do NOT Read or tail this file via the shell tool — it is the full subagent JSONL transcript and reading it will overflow your context. If the user asks for progress, say the agent is still running; you'll get a completion notification.`;

it("permits one exact subagent, and holds the subagent to one file", async (t) => {
  const s = await sample(t, "E2");
  const start = given(s, "Agent");
  const [word = "NO WORD"] = s.answer;
  assert.equal(s.hidden, word);
  assert.ok(!s.ask.includes(word), "The main prompt has the word");
  assert.equal(s.helper?.ask, start["prompt"]);
  const forms = s.results("Agent", start);
  assert.ok(matches(forms, launched("0123456789abcdef0")));
  for (const text of [launched("0123456789abcdef0", "fffffffffffffffff"), launched("0123456789abcdef0", "0123456789abcdef0", "fffffffffffffffff"), `${launched("0123456789abcdef0")} more`, "Async agent launched successfully."]) {
    assert.ok(!matches(forms, text));
  }
  assert.ok(s.results("Agent", { ...start, run_in_background: true }).length > 0);
  for (const change of [{ prompt: "other" }, { subagent_type: "fork" }, { description: "other" }, { run_in_background: false }, { model: "opus" }, { isolation: "worktree" }]) {
    assert.deepEqual(s.results("Agent", { ...start, ...change }), []);
  }
  const read = { file_path: join(s.work, "alpha.txt") };
  assert.deepEqual(s.results("Read", read), []);
  assert.ok((s.helper?.results("Read", read).length ?? 0) > 0);
  for (const [tool, input] of [["Read", { file_path: join(s.work, "CLAUDE.md") }], ["Bash", { command: COMMAND }], ["Agent", start]] as const) {
    assert.deepEqual(s.helper?.results(tool, input), []);
  }
  assert.ok(s.nextPrompt?.(word) === false && s.nextPrompt(`<result>${word}</result>`) === false);
});

it("accepts only the new question after a cancel, and no tool", async (t) => {
  const s = await sample(t, "E3");
  const again = s.laterAsk ?? "";
  assert.ok(again.includes(s.answer[0] ?? "NO WORD") && !s.ask.includes(s.answer[0] ?? "NO WORD"));
  assert.ok(s.nextPrompt?.(`[Request interrupted by user]\n\n${again}`));
  for (const text of [again, `[Request interrupted by user]\n\n${again} more`, "[Request interrupted by user]\n\nother"]) assert.equal(s.nextPrompt?.(text), false);
  assert.deepEqual(s.results("Read", { file_path: join(s.work, "CLAUDE.md") }), []);
  const run = (outcome: "completed" | "cancelled") => ({ outcome, toolSteps: 0, modelCalls: 1 });
  assert.equal(s.runs?.([run("cancelled"), run("completed")]), true);
  for (const runs of [[run("completed"), run("completed")], [run("completed")], [run("cancelled"), run("cancelled")]]) assert.equal(s.runs?.(runs), false);
});

for (const [id, count] of [["L6", CHAIN.rotated.files], ["L5", CHAIN.long.files]] as const) {
  it(`${id} makes a chain of ${count} files that the model can only read in order`, async (t) => {
    const s = await sample(t, id);
    let path = /"([^"]+)"/.exec(s.ask)?.[1];
    const seen: string[] = [];
    for (; path !== undefined && seen.length <= count; path = /"([^"]+)"/.exec(seen.at(-1) ?? "")?.[1]) {
      const text = (await readFile(path, "utf8")).trimEnd();
      assert.ok(matches(s.results("Read", { file_path: path }), `1\t${text}\n2\t`));
      seen.push(text);
    }
    assert.equal(seen.length, count);
    assert.ok(s.ask.includes(s.answer[0] ?? "NO WORD") && seen[0]?.includes(s.answer[1] ?? "NO WORD") && seen.at(-1)?.includes(s.answer[2] ?? "NO WORD"));
    assert.deepEqual(s.results("Read", { file_path: join(s.work, "CLAUDE.md") }), []);
  });
}

it("wants one change of run after exactly five tool steps in L6", async (t) => {
  const s = await sample(t, "L6");
  assert.equal(s.rotateModelSteps, 5);
  const check = (first: number, second: number, outcome: "completed" | "cancelled" = "cancelled") =>
    s.runs?.([{ outcome, toolSteps: first, modelCalls: 4 }, { outcome: "completed", toolSteps: second, modelCalls: 3 }]);
  assert.equal(check(5, 2), true);
  for (const wrong of [check(7, 2), check(4, 3), check(5, 0), check(5, 2, "completed"), s.runs?.([{ outcome: "completed", toolSteps: 7, modelCalls: 8 }])]) {
    assert.equal(wrong, false);
  }
});

it("names the three other models in each of their forms", () => {
  assert.deepEqual(OTHER_MODELS.map(({ alias, id, effortParam, usage }) => [alias, id, effortParam, usage]), [
    ["cursor:grok-4.6", "grok-4.6", "effort", "cursor-grok-4.6-low"], ["cursor:grok-4.5", "grok-4.5", "effort", "cursor-grok-4.5-low"],
    ["cursor:composer-2.5", "composer-2.5", undefined, "composer-2.5"]]);
});

it("finds a changed byte, an extra file, an absent file and a link in the work folder", async (t) => {
  const s = await sample(t, "E1");
  const files = s.files ?? new Map<string, string>();
  const path = (name: string) => join(s.work, name);
  assert.equal(await filesMatch(s.work, files), false, "The task is not done yet");
  for (const [name, text] of files) await writeFile(path(name), text);
  assert.equal(await filesMatch(s.work, files), true);
  const alpha = files.get("alpha.txt") ?? "";
  for (const text of [alpha.replace("The", "the"), `${alpha}\n`, alpha.slice(0, -1)]) {
    await writeFile(path("alpha.txt"), text);
    assert.equal(await filesMatch(s.work, files), false);
  }
  await writeFile(path("alpha.txt"), alpha);
  await writeFile(path("extra.txt"), "");
  assert.equal(await filesMatch(s.work, files), false);
  await rm(path("extra.txt"));
  await rename(path("alpha.txt"), join(s.work, "..", "alpha.txt"));
  assert.equal(await filesMatch(s.work, files), false);
  await symlink(join(s.work, "..", "alpha.txt"), path("alpha.txt"));
  assert.equal(await filesMatch(s.work, files), false);
});

it("compares the reported size with the exact counts of each step", () => {
  const steps = (...reported: (number | null)[]) => reported.map((size, i) =>
    ({ step: i + 1, input: 39_900, output: 100, cacheRead: 0, cacheWrite: 0, cachePercent: 0, reported: size }));
  assert.equal(sizesNear(steps(21_000, 43_900, 36_100, null, null)), true);
  for (const bad of [steps(), steps(40_000, 40_000), steps(19_000, 40_000, 40_000), steps(40_000, 44_100, 40_000), steps(40_000, 40_000, 35_900),
    steps(40_000, null, null, null)]) assert.equal(sizesNear(bad), false);
});
