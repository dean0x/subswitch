import assert from "node:assert/strict";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { main, runCheck } from "../../e2e/gates/cursor-live-check.js";
import { assistant, claudeReadText, init, liveTool, mcp, result, tool } from "../fixtures/cursor-events.js";
import { writeFakeCursorAgent } from "../helpers/cursor-fake-agent.js";

const clean = { auth: 0, relay: 0, first: null, shape: null };
const answered = { failure: null, code: 0, signal: null, answer: "result" };
const errorExit = { failure: null, code: 1, signal: null, answer: "error_result" };
const stopped = { auth: 0, relay: 1, first: "status", shape: null };
const quiet = (cursorRequests: number) => ({ cursorRequests, legEvent: null, replyCheck: null, toolRefusal: null, readInput: null, paidRequests: [],
  continuation: null });
/** The fake client sends the paid request 3 times, as Claude Code did in run 12. */
const paidShape = { stream: "true", messages: 1, roles: ["user"], blocks: { text: 1, toolUse: 0, toolResult: 0, other: 0 } };
const READ_SCHEMA = { offset: "integer", limit: "integer", pages: "string" };
const readFact = (fields: Record<string, string>, exactPath: boolean) => ({ fields, schema: READ_SCHEMA, exactPath });
const refusalScenarios = ["auth", "endpoint", "loopback_cap", "claude_cap", "after_stop", "body"] as const;
type ClientScenario = (typeof refusalScenarios)[number] | "paid-cap";
type Variant = "builtin" | "extra-read" | "read-input" | "read-type" | "read-path" | "read-extra" | ClientScenario;
const isClientScenario = (variant: Variant): variant is ClientScenario =>
  variant === "paid-cap" || refusalScenarios.some((reason) => reason === variant);
const READ_INPUTS: Readonly<Partial<Record<Variant, Record<string, unknown>>>> = {
  "read-input": { file_path: "./package.json", encoding: "utf8" },
  "read-type": { file_path: "./package.json", limit: "5" },
  "read-path": { file_path: "/etc/hosts" },
  "read-extra": { file_path: "./package.json", offset: 1, limit: 2000 },
};
const plain = "Reply with the single word ready.";
const ask = "Call the Read tool of the subswitch_cursor_bridge MCP server once. Set its file_path argument to the absolute path of package.json in Claude Code's working directory. Use no other argument. Use no built-in tool. Return only the name field.";
const packageFile = new URL("../../package.json", import.meta.url);
const fileLines = (await readFile(packageFile, "utf8")).replace(/\n$/, "").split("\n").length;
const fixture = async (t: TestContext, variant?: Variant) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "cursor-live-dry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const evidence = join(root, "evidence");
  await mkdir(evidence, { mode: 0o700 });
  const sessionId = "00000000-0000-4000-8000-000000000002";
  const binary = await writeFakeCursorAgent(root, { runs: {
    [plain]: { events: variant === "builtin" ? [init, tool("readToolCall", "fixture-read"),
      tool("readToolCall", "fixture-read", {}, { error: { errorMessage: "Permission denied" } }), assistant("ready"), result]
      : [init, assistant("ready"), result] },
    [ask.slice(-128)]: variant === "after_stop" ? { events: [init, assistant("ready")], hold: true } : {
      sessionId, events: [init,
        liveTool("mcpToolCall", "fixture-request", mcp("Read", (variant === undefined ? undefined : READ_INPUTS[variant]) ??
          { file_path: "./package.json" })),
        ...(variant === "extra-read" ? [liveTool("mcpToolCall", "fixture-extra", mcp("Read", { file_path: "./package.json" }))] : [])], hold: true },
    [JSON.stringify({ content: claudeReadText(await readFile(packageFile, "utf8")) }).slice(-128)]: {
      sessionId, events: [init, assistant("subswitch"), result] },
  } });
  const lines: string[] = [];
  const out = (line: string) => {
    lines.push(line);
    if (!line.startsWith("Client folder: ")) return;
    const client = line.slice("Client folder: ".length);
    assert.deepEqual(readdirSync(client), ["package.json"]);
    assert.equal(readFileSync(join(client, "package.json"), "utf8"), readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    if (variant !== undefined && isClientScenario(variant)) {
      writeFileSync(join(dirname(client), "cursor-test-scenario"), variant, { mode: 0o600, flag: "wx" });
    }
  };
  const run = () => main(["--dry-run", "--evidence-root", evidence], {
    env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false,
    ask: async () => assert.fail("The dry run must not ask for the live phrase."),
    wait: async () => assert.fail("The dry run must not wait for the live cooldown."),
    clientReady: async () => assert.fail("The dry run must not check the live client."),
    out, run: (args) => runCheck(args, out, binary),
  });
  const report = async (): Promise<unknown> => {
    const folders = await readdir(evidence);
    assert.equal(folders.length, 1);
    const folder = folders[0];
    assert.ok(folder);
    return JSON.parse(await readFile(join(evidence, folder, "report.json"), "utf8"));
  };
  const trace = async () => (await readFile(join(root, "trace.jsonl"), "utf8")).trim().split("\n")
    .map((line): { kind: string; cwd: string; stdin?: string; argv?: string[] } => JSON.parse(line));
  return { run, report, trace, lines };
};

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
    { step: "plain_stream", outcome: "passed", cliStarts: { run: 1, "mcp-list": 1, "mcp-enable": 1 },
      claudeRequests: { messages: 1, countTokens: 1 }, usageSource: "result", client: answered, refusals: clean, diagnosis: quiet(1) },
    { step: "tool_round_trip", outcome: "passed", cliStarts: { run: 3, "mcp-list": list, "mcp-enable": 2 },
      claudeRequests: { messages: 0, countTokens: 0 }, usageSource: "estimate_then_result", client: answered, refusals: clean,
      diagnosis: { ...quiet(2), readInput: readFact({ file_path: "string" }, true), continuation: { check: null, messages: [
        { role: "user", blocks: [{ kind: "text", reminder: false, result: null }] },
        { role: "assistant", blocks: [{ kind: "tool_use", reminder: null, result: null }] },
        { role: "user", blocks: [{ kind: "tool_result", reminder: null, result: { form: "string", blocks: 0, size: "under_64k",
          isError: "absent", text: "file", detail: { resultLines: fileLines + 1, fileLines, numbered: true, numberFormat: "arrow",
            padded: true, leadingExtra: 0, trailingExtra: 1, reminder: false, fileInText: true } } }] },
      ] } } },
    { step: "paid_refusal", outcome: "passed", cliStarts: { run: 3, "mcp-list": list, "mcp-enable": 2 },
      claudeRequests: { messages: 0, countTokens: 0 }, usageSource: "none", client: errorExit, refusals: clean,
      diagnosis: { ...quiet(3), legEvent: "cursor_model_not_in_pool", paidRequests: [paidShape, paidShape, paidShape] } },
  ]);
  const scratch = site.lines.find((line) => line.startsWith("Client folder: "))?.slice("Client folder: ".length);
  assert.ok(scratch);
  await assert.rejects(readdir(join(scratch, "..")), { code: "ENOENT" });
});

it("admits four paid requests and refuses the fifth without more CLI starts", async (t) => {
  const site = await fixture(t, "paid-cap");
  const code = await site.run();
  const report = await site.report();
  assert.ok(Array.isArray(report));
  const [, toolStep, paid] = report;
  assert.deepEqual({ code, step: paid?.step, requests: paid?.diagnosis.cursorRequests, outcome: paid?.outcome,
    firstRefusal: paid?.refusals.first, cliStarts: paid?.cliStarts }, {
    code: 1, step: "paid_refusal", requests: 4, outcome: "start_cap", firstRefusal: "admission_cap", cliStarts: toolStep?.cliStarts,
  });
});

for (const reason of refusalScenarios) {
  it(`reports ${reason} as the first client refusal`, async (t) => {
    const site = await fixture(t, reason);
    const code = await site.run();
    const report = await site.report();
    assert.ok(Array.isArray(report));
    assert.equal(code, 1);
    const step = report.at(-1);
    assert.equal(step?.step, reason === "after_stop" ? "tool_round_trip" : "plain_stream");
    assert.equal(step?.refusals.first, reason);
    assert.deepEqual(step?.client, answered);
  });
}

it("stops the check on a non-bridge tool event and does not retry", async (t) => {
  const site = await fixture(t, "builtin");
  assert.equal(await site.run(), 1);
  assert.deepEqual(await site.report(), [
    { step: "plain_stream", outcome: "check_failed", cliStarts: { run: 1, "mcp-list": 1, "mcp-enable": 1 },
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
    { step: "plain_stream", outcome: "passed", cliStarts: { run: 1, "mcp-list": 1, "mcp-enable": 1 },
      claudeRequests: { messages: 1, countTokens: 1 }, usageSource: "result", client: answered, refusals: clean, diagnosis: quiet(1) },
    { step: "tool_round_trip", outcome: "start_cap", cliStarts: { run: 2, "mcp-list": 1, "mcp-enable": 2 },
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
    assert.deepEqual(report[1].diagnosis, { cursorRequests: 1, legEvent: "cursor_tool_not_allowed", replyCheck, toolRefusal: null,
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
