import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { answered, fixture, packageFile } from "../helpers/cursor-live-dry-run.js";

const clean = { auth: 0, relay: 0, first: null, shape: null };
const errorExit = { failure: null, code: 1, signal: null, answer: "error_result" };
const stopped = { auth: 0, relay: 1, first: "status", shape: null };
const quiet = (cursorRequests: number) => ({ cursorRequests, legEvent: null, replyCheck: null, toolRefusal: null, streamRefusal: null, readInput: null, paidRequests: [],
  continuation: null });
const exit = (kind: string, stdout = "not_metered", code: number | null = 0, signal: string | null = null) =>
  ({ kind, failure: null, code, signal, stdout, stderr: "empty" });
const preflight = [exit("mcp-list"), exit("status"), exit("mcp-enable")];
/** The fake client sends the unknown request three times. */
const paidShape = { stream: "true", messages: 1, roles: ["user"], blocks: { text: 1, toolUse: 0, toolResult: 0, other: 0 } };
const READ_SCHEMA = { offset: "integer", limit: "integer", pages: "string" };
const readFact = (fields: Record<string, string>, exactPath: boolean) => ({ fields, schema: READ_SCHEMA, exactPath });
const fileLines = (await readFile(packageFile, "utf8")).replace(/\n$/, "").split("\n").length;

it("uses only the fake CLI, verifies a tool resume, and writes only fixed report fields", async (t) => {
  const site = await fixture(t);
  const code = await site.run();
  const report = await site.report();
  assert.equal(code, 0, JSON.stringify(report));
  const trace = await site.trace();
  const runs = trace.filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 3);
  assert.equal(trace.filter(({ kind }) => kind === "enable").length, 2);
  assert.ok(trace.some(({ kind, cwd }) => kind === "term" && cwd === runs[1]?.cwd));
  assert.equal(runs[2]?.cwd, runs[1]?.cwd);
  assert.ok(runs[2]?.argv?.includes("--resume"));
  assert.match(runs[2]?.stdin ?? "", /subswitch/);
  const list = trace.filter(({ kind }) => kind === "list").length;
  assert.ok(list > 0 && list <= 3);
  assert.deepEqual(await site.report(), [
    { step: "plain_stream", outcome: "passed", cliStarts: { run: 1, status: 1, "mcp-list": 1, "mcp-enable": 1 },
      cliExits: [...preflight, exit("run", "under_1k")],
      claudeRequests: { messages: 1, countTokens: 1 }, usageSource: "result", client: answered, refusals: clean, diagnosis: quiet(1) },
    { step: "tool_round_trip", outcome: "passed", cliStarts: { run: 3, status: 3, "mcp-list": list, "mcp-enable": 2 },
      cliExits: [...Array.from({ length: list - 1 }, () => exit("mcp-list")), exit("status"), exit("mcp-enable"),
        exit("run", "under_1k"), exit("status"), exit("run", "under_1k")],
      claudeRequests: { messages: 0, countTokens: 0 }, usageSource: "estimate_then_result", client: answered, refusals: clean,
      diagnosis: { ...quiet(2), readInput: readFact({ file_path: "string" }, true), continuation: { check: null, messages: [
        { role: "user", blocks: [{ kind: "text", reminder: false, result: null }] },
        { role: "assistant", blocks: [{ kind: "tool_use", reminder: null, result: null }] },
        { role: "user", blocks: [{ kind: "tool_result", reminder: null, result: { form: "string", blocks: 0, size: "under_64k",
          isError: "absent", text: "file", detail: { resultLines: fileLines + 1, fileLines, numbered: true, numberFormat: "arrow",
            padded: true, leadingExtra: 0, trailingExtra: 1, reminder: false, fileInText: true } } }] },
      ] } } },
    { step: "paid_refusal", outcome: "passed", cliStarts: { run: 3, status: 3, "mcp-list": list, "mcp-enable": 2 }, cliExits: [],
      claudeRequests: { messages: 0, countTokens: 0 }, usageSource: "none", client: errorExit, refusals: clean,
      diagnosis: { ...quiet(3), legEvent: "cursor_model_not_in_pool", paidRequests: [paidShape, paidShape, paidShape] } },
  ]);
  const scratch = site.lines.find((line) => line.startsWith("Client folder: "))?.slice("Client folder: ".length);
  assert.ok(scratch);
  await assert.rejects(readdir(join(scratch, "..")), { code: "ENOENT" });
});

it("cancels the fake CLI when stdout exceeds the gate byte limit", async (t) => {
  const site = await fixture(t, "reply-bytes");
  assert.equal(await site.run(), 1);
  const trace = await site.trace();
  const runs = trace.filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 1);
  assert.ok(trace.some(({ kind, cwd }) => kind === "term" && cwd === runs[0]?.cwd));
  assert.ok(trace.some(({ kind, cwd }) => kind === "term-stdout" && cwd === runs[0]?.cwd),
    "The first run must finish its last stdout write on SIGTERM.");
});

// The report keeps the real exit facts: SIGTERM when the stop ends the CLI, code 0 when the CLI ends by itself.
for (const [variant, ending, run] of [["builtin", "the stop ends the CLI", exit("run", "under_64k", null, "SIGTERM")],
  ["builtin-self-exit", "the CLI ends by itself", exit("run", "under_64k")]] as const) it(
  `stops the check on a non-bridge tool event and does not retry when ${ending}`, async (t) => {
  const site = await fixture(t, variant);
  assert.equal(await site.run(), 1);
  assert.deepEqual(await site.report(), [
    { step: "plain_stream", outcome: "check_failed", cliStarts: { run: 1, status: 1, "mcp-list": 1, "mcp-enable": 1 },
      cliExits: [...preflight, run],
      claudeRequests: { messages: 1, countTokens: 1 }, usageSource: "none", client: errorExit, refusals: stopped,
      diagnosis: { ...quiet(1), legEvent: "cursor_tool_not_allowed",
        toolRefusal: { site: "builtin", code: null, path: [], keys: ["readToolCall"], shape: {
          event: { type: "string", subtype: "string", session_id: "string", timestamp_ms: "absent", call_id: "absent",
            model_call_id: "absent", tool_call: "object" },
          toolCall: { toolCallId: "string", startedAtMs: "integer", completedAtMs: "absent", hookAdditionalContexts: "array",
            readToolCall: "object" },
          kind: { args: "object", description: "absent" }, args: {}, issues: [] } } } },
  ]);
  assert.equal((await site.trace()).filter(({ kind }) => kind === "-p").length, 1);
});

it("stops at the cap if Cursor asks for a second Read in the same turn", async (t) => {
  const site = await fixture(t, "extra-read");
  assert.equal(await site.run(), 1);
  assert.deepEqual(await site.report(), [
    { step: "plain_stream", outcome: "passed", cliStarts: { run: 1, status: 1, "mcp-list": 1, "mcp-enable": 1 },
      cliExits: [...preflight, exit("run", "under_1k")],
      claudeRequests: { messages: 1, countTokens: 1 }, usageSource: "result", client: answered, refusals: clean, diagnosis: quiet(1) },
    { step: "tool_round_trip", outcome: "start_cap", cliStarts: { run: 2, status: 2, "mcp-list": 1, "mcp-enable": 2 },
      cliExits: [exit("status"), exit("mcp-enable"), exit("run", "under_64k")],
      claudeRequests: { messages: 0, countTokens: 0 }, usageSource: "none", client: errorExit, refusals: stopped,
      diagnosis: { ...quiet(1), legEvent: "cursor_tool_not_allowed", replyCheck: "extra_tool" } },
  ]);
  assert.equal((await site.trace()).filter(({ kind }) => kind === "-p").length, 2);
});

for (const [variant, replyCheck, readInput] of [
  ["read-input", "read_input", readFact({ file_path: "string", encoding: "string" }, true)],
  ["read-type", "read_input", readFact({ file_path: "string", limit: "digits" }, true)],
  ["read-path", "read_path", readFact({ file_path: "string" }, false)],
] as const) {
  it(`stops the tool step with the ${replyCheck} reply check for ${variant} and does not retry`, async (t) => {
    const site = await fixture(t, variant);
    assert.equal(await site.run(), 1);
    const report = await site.report();
    assert.ok(Array.isArray(report));
    assert.equal(report.length, 2);
    assert.deepEqual(report[1].diagnosis, { cursorRequests: 1, legEvent: "cursor_tool_not_allowed", replyCheck, toolRefusal: null, streamRefusal: null,
      readInput, continuation: null, paidRequests: [] });
    assert.doesNotMatch(JSON.stringify(report), /etc\/hosts|utf8|package\.json/);
    assert.equal(report[1].outcome, "check_failed");
    assert.equal((await site.trace()).filter(({ kind }) => kind === "-p").length, 2);
  });
}

it("accepts a Read call with extra keys that Claude Code's Read tool defines, on the exact path", async (t) => {
  const site = await fixture(t, "read-extra");
  const code = await site.run();
  const report = await site.report();
  assert.equal(code, 0, JSON.stringify(report));
  assert.ok(Array.isArray(report));
  assert.deepEqual(report[1].diagnosis.readInput, readFact({ file_path: "string", offset: "integer", limit: "integer" }, true));
});

it("passes the plain step when the CLI result usage has the live reasoningTokens key", async (t) => {
  const site = await fixture(t, "live-usage");
  const code = await site.run();
  const report = await site.report();
  assert.equal(code, 0, JSON.stringify(report));
  assert.ok(Array.isArray(report));
  assert.deepEqual(report.map(({ outcome }) => outcome), ["passed", "passed", "passed"]);
});

it("names the stream check and schema path that refused the CLI output, with no value", async (t) => {
  const site = await fixture(t, "bad-usage");
  assert.equal(await site.run(), 1);
  const report = await site.report();
  assert.ok(Array.isArray(report));
  assert.equal(report.length, 1);
  assert.equal(report[0].outcome, "check_failed");
  assert.equal(report[0].diagnosis.legEvent, "cursor_run_failed");
  assert.deepEqual(report[0].diagnosis.streamRefusal, { check: "result", code: "too_small", path: ["usage", "outputTokens"], keys: [] });
  assert.doesNotMatch(JSON.stringify(report), /-1|unused full text|00000000-/);
  assert.equal((await site.trace()).filter(({ kind }) => kind === "-p").length, 1);
});

it("refuses the unknown ID before the one included Grok run in --paid-grok mode", async (t) => {
  const site = await fixture(t, undefined, ["--paid-grok"]);
  const code = await site.run();
  const report = await site.report();
  assert.equal(code, 0, JSON.stringify(report));
  assert.deepEqual(report, [
    { step: "paid_refusal", outcome: "passed", cliStarts: { run: 0, status: 0, "mcp-list": 0, "mcp-enable": 0 }, cliExits: [],
      claudeRequests: { messages: 0, countTokens: 0 }, usageSource: "none", client: errorExit, refusals: clean,
      diagnosis: { ...quiet(3), legEvent: "cursor_model_not_in_pool", paidRequests: [paidShape, paidShape, paidShape] } },
    { step: "paid_reply", outcome: "passed", cliStarts: { run: 1, status: 1, "mcp-list": 1, "mcp-enable": 1 },
      cliExits: [...preflight, exit("run", "under_1k")],
      claudeRequests: { messages: 0, countTokens: 0 }, usageSource: "result", client: answered, refusals: clean, diagnosis: quiet(1) },
  ]);
  const runs = (await site.trace()).filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 1);
  const argv = runs[0]?.argv ?? [];
  assert.equal(argv[argv.indexOf("--model") + 1], "grok-4.7-high");
});

it("sends cursor:composer from the client, and each base CLI run gets composer-2.5 (TP-49)", async (t) => {
  const site = await fixture(t);
  assert.equal(await site.run(), 0, JSON.stringify(await site.report()));
  const trace = await site.trace();
  const runs = trace.filter(({ kind }) => kind === "-p");
  assert.equal(runs.length, 3);
  for (const { argv = [] } of runs) assert.equal(argv[argv.indexOf("--model") + 1], "composer-2.5");
  assert.equal(trace.some(({ argv = [] }) => argv.includes("cursor:composer")), false);
});
