import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { COOLDOWN_MS, LIVE_PHRASE, PAID_LIVE_PHRASE, PAID_START_CAPS, RUN_TIMEOUT_MS, paidProbeConfig,
  bodyShape, cappedStarts, claudeReady, clientFacts, exercise, isOpening, stderrClass,
  continuationCheck, continuationFact, isReadContinuation, resultTextFact, main, preflight, probeConfig, promptAllowed, readInputCheck, readSchemaOf, type MainIO,
  type Step } from "../../e2e/gates/cursor-live-check.js";
import type { NativeProcessResult } from "../../e2e/gates/native-process.js";
import { loadConfig } from "../../src/config.js";
import type { CursorArgv, WorkspaceDir } from "../../src/cursor-runner.js";
import { err, ok } from "../../src/result.js";

const live = ["--live", "--evidence-root", "/private-evidence"];
const gates = async (overrides: Partial<MainIO>, { phrase = LIVE_PHRASE, ready = true } = {}) => {
  const seen: (string | number)[] = [];
  const code = await main(live, {
    env: {}, stdinIsTTY: true, stdoutIsTTY: true,
    ask: async () => { seen.push("ask"); return phrase; },
    clientReady: async () => { seen.push("version"); return ready; },
    wait: async (ms) => { seen.push(ms); return true; },
    out: (line) => { seen.push(line); },
    run: async () => { seen.push("ran"); return true; }, ...overrides,
  });
  return { code, seen };
};

for (const [name, input] of [["CI", { env: { CI: "" } }], ["GITHUB_ACTIONS", { env: { GITHUB_ACTIONS: "true" } }],
  ["stdin", { stdinIsTTY: false }], ["stdout", { stdoutIsTTY: false }]] as const) {
  it(`refuses live without permission from ${name} before it asks`, async () => {
    const { code, seen } = await gates(input);
    assert.equal(code, 2);
    assert.equal(seen.length, 1);
    assert.match(String(seen[0]), /"code":"(?:ci|no_tty)"/);
  });
}

it("refuses the wrong phrase before the version check or cooldown", async () => {
  const { code, seen } = await gates({}, { phrase: "start" });
  assert.equal(code, 2);
  assert.deepEqual(seen, ["ask", '{"success":false,"code":"phrase_mismatch"}']);
});

it("does not start if the cooldown is interrupted", async () => {
  const { code, seen } = await gates({ wait: async (ms) => { assert.equal(ms, 75_000); return false; } });
  assert.equal(code, 2);
  assert.deepEqual(seen, ["ask", "version", '{"success":false,"code":"cooldown_interrupted"}']);
});

it("refuses before the cooldown if native Claude Code does not start", async () => {
  const { code, seen } = await gates({}, { ready: false });
  assert.equal(code, 2);
  assert.deepEqual(seen, ["ask", "version", '{"success":false,"code":"claude_unavailable"}']);
});

const native = (over: Partial<NativeProcessResult>): NativeProcessResult =>
  ({ code: 0, signal: null, stdout: "", stderr: "", ...over });

it("accepts native Claude Code only when its version command exits 0", async () => {
  const calls: string[][] = [];
  const ready = await claudeReady(async (command, args, options) => {
    calls.push([command, ...args, String(options.timeoutMs), Object.keys(options.env).join(",")]);
    return native({ stdout: "2.1.0 (Claude Code)\n" });
  });
  assert.equal(ready, true);
  assert.deepEqual(calls, [["claude", "--version", "10000", "PATH"]]);
  assert.equal(await claudeReady(async () => native({ code: null, failure: "spawn_error" })), false);
  assert.equal(await claudeReady(async () => native({ code: 1 })), false);
  assert.equal(await claudeReady(async () => { throw new Error("spawn"); }), false);
});

it("keeps only closed client facts, never client text", () => {
  assert.deepEqual(clientFacts(native({ code: null, failure: "spawn_error", stderr: "secret text" })),
    { failure: "spawn_error", code: null, signal: null, answer: "none" });
  assert.deepEqual(clientFacts(native({ code: 1, stdout: '{"is_error":true,"result":"secret text"}' })),
    { failure: null, code: 1, signal: null, answer: "error_result" });
  assert.deepEqual(clientFacts(native({ stdout: '{"is_error":false,"result":"ready"}' })),
    { failure: null, code: 0, signal: null, answer: "result" });
  assert.deepEqual(clientFacts(native({ code: null, signal: "SIGTERM", stdout: "not json" })),
    { failure: null, code: null, signal: "SIGTERM", answer: "none" });
});

it("checks the exact phrase, checks the version, waits for the cooldown, then runs", async () => {
  const phrase = "start the Cursor live check: 7 admitted Claude requests, 3 CLI runs, 3 status checks, 3 mcp lists, 2 mcp enables, " +
    "256 KiB and 90 s per run, no paid models";
  const { code, seen } = await gates({}, { phrase });
  assert.equal(code, 0);
  assert.deepEqual(seen, ["ask", "version", COOLDOWN_MS, "ran"]);
});

const load = (cursor?: object) => loadConfig({ configPath: "gate-test.json", globalConfigPath: false, env: {},
  readFile: () => JSON.stringify(cursor === undefined ? {} : { providers: { cursor } }) });

it("refuses the user Cursor block even if Cursor or paid models are off", () => {
  for (const cursor of [{ allowPaidModels: false }, { enabled: false }]) {
    assert.deepEqual(preflight(load(cursor), true), { ok: false, error: "user_config_has_cursor_block" });
  }
});

it("refuses a missing built MCP entry with a fixed code", () => {
  assert.deepEqual(preflight(load(), false), { ok: false, error: "mcp_entry_missing" });
});

it("refuses the Grok mode if the catalog has no verified included Grok row", () => {
  for (const record of [undefined, { billing: "included", verified: false }, { billing: "paid-only", verified: true }] as const) {
    assert.deepEqual(preflight(load(), true, { paidGrok: true, billing: () => record }), { ok: false, error: "grok_not_in_pool" });
  }
});

it("forces paid models off and bounds each request in the isolated config", () => {
  const loaded = load({ allowPaidModels: true });
  assert.ok(loaded.ok);
  const config = probeConfig(loaded.value.config);
  assert.equal(config.providers.cursor.allowPaidModels, false);
  assert.equal(config.providers.cursor.requestTimeoutMs, RUN_TIMEOUT_MS);
  assert.equal(loaded.value.config.providers.cursor.allowPaidModels, true);
});

it("refuses actual rendered prompt bytes only above 64 KiB", () => {
  assert.deepEqual(promptAllowed(65_536), { ok: true, value: undefined });
  assert.deepEqual(promptAllowed(65_537), { ok: false, error: "input_over_cap" });
});

const workspace = { cwd: "/fixture", configDir: "/fixture" } as WorkspaceDir;
const replyLimit = 256 * 1024;
const startRun = () => {
  const stdout = new PassThrough();
  let kills = 0;
  const runner = cappedStarts({ start: () => ok({ stdout, stdin: new PassThrough(),
    stderr: Promise.resolve(ok(Buffer.alloc(0))), exited: new Promise(() => {}), killGroup: () => { kills++; } }) }).runner;
  const run = runner.start({ kind: "run", workspace, model: "composer-2.5" });
  assert.ok(run.ok);
  return { stdout, reply: run.value.stdout, kills: () => kills };
};

for (const [name, chunks] of [
  ["a multibyte chunk after the last allowed byte", ["é".repeat(replyLimit / 2), "é"]],
  ["an oversized first chunk", ["x".repeat(replyLimit + 1)]],
] as const) {
  it(`cancels a run on ${name}`, async () => {
    const { stdout, reply, kills } = startRun();
    const seen: Buffer[] = [];
    reply.on("data", (chunk: Buffer) => seen.push(chunk));
    const error = new Promise<Error | undefined>((resolve) => {
      reply.once("error", resolve);
      reply.once("end", () => resolve(undefined));
    });
    for (const chunk of chunks) stdout.write(chunk);
    stdout.end();
    assert.equal((await error)?.message, "reply_bytes");
    assert.equal(kills(), 1);
    assert.equal(Buffer.concat(seen).byteLength, chunks.length === 2 ? replyLimit : 0);
  });
}

it("cancels a silent run at 90 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { stdout, reply, kills } = startRun();
  const error = new Promise<Error | undefined>((resolve) => {
    reply.once("error", resolve);
    reply.once("end", () => resolve(undefined));
  });
  reply.resume();
  t.mock.timers.tick(89_999);
  assert.equal(kills(), 0);
  t.mock.timers.tick(1);
  stdout.end();
  assert.equal((await error)?.message, "reply_timeout");
  assert.equal(kills(), 1);
});

const forms: readonly (readonly [CursorArgv, number])[] = [
  [{ kind: "run", workspace, model: "composer-2.5" }, 3], [{ kind: "status" }, 3],
  [{ kind: "mcp-list" }, 3], [{ kind: "mcp-enable", workspace }, 2],
];
for (const [form, limit] of forms) {
  it(`rejects ${form.kind} start ${limit + 1} before it reaches the runner`, () => {
    const starts: string[] = [];
    const ledger = cappedStarts({ start: ({ kind }) => { starts.push(kind); return err("run_failed"); } });
    for (let i = 0; i < limit; i++) assert.deepEqual(ledger.runner.start(form), err("run_failed"));
    assert.deepEqual(ledger.runner.start(form), err("run_failed"));
    assert.deepEqual(starts, Array.from({ length: limit }, () => form.kind));
    assert.equal(ledger.capped(), true);
  });
}

it("charges no CLI starts when the paid step tries to start a command", () => {
  const ledger = cappedStarts({ start: () => assert.fail("A paid step must not reach the runner") }, () => false);
  assert.deepEqual(ledger.runner.start({ kind: "mcp-list" }), err("run_failed"));
  assert.deepEqual(ledger.counts(), { run: 0, status: 0, "mcp-list": 0, "mcp-enable": 0 });
  assert.equal(ledger.capped(), true);
});

for (const [text, expected] of [
  ["", "empty"],
  ["Cannot use this model: composer-2.5. Available models: auto", "unknown_model"],
  ["Authentication required. Please run 'agent login' first.", "sign_in"],
  ["You are not logged in.", "sign_in"],
  ["Error: Unauthorized", "sign_in"],
  ["You have reached your usage limit.", "usage_limit"],
  ["Error: something broke", "other"],
] as const) {
  it(`classes CLI stderr ${JSON.stringify(text.slice(0, 24))} as ${expected}`, () => {
    assert.equal(stderrClass(Buffer.from(text)), expected);
  });
}

it("records closed exit facts of each CLI process and no CLI text", async () => {
  const marker = randomUUID();
  const ledger = cappedStarts({ start: ({ kind }) => ok({ stdout: new PassThrough(), stdin: new PassThrough(),
    stderr: Promise.resolve(ok(Buffer.from(kind === "run" ? `Authentication required.\n${marker}` : ""))),
    exited: Promise.resolve(kind === "run" ? ok({ code: 1, signal: null }) : err("timeout" as const)), killGroup: () => {} }) });
  const run = ledger.runner.start({ kind: "run", workspace, model: "composer-2.5" });
  assert.ok(run.ok);
  run.value.stdout.resume();
  assert.ok(ledger.runner.start({ kind: "mcp-list" }).ok);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ledger.exits(), [
    { kind: "run", failure: null, code: 1, signal: null, stdout: "empty", stderr: "sign_in" },
    { kind: "mcp-list", failure: "timeout", code: null, signal: null, stdout: "not_metered", stderr: "empty" },
  ]);
  assert.equal(JSON.stringify(ledger.exits()).includes(marker), false);
});

it("never retries or continues after a failed step", async () => {
  const steps: Step[] = [];
  const client = { failure: "spawn_error", code: null, signal: null, answer: "none" } as const;
  const refusals = { auth: 1, relay: 0, first: "auth", shape: null } as const;
  const diagnosis = { cursorRequests: 0, legEvent: null, replyCheck: null, toolRefusal: null, streamRefusal: null, readInput: null, continuation: null, paidRequests: [] };
  const report = await exercise(async (step) => { steps.push(step); return { passed: false,
    claudeRequests: { messages: 0, countTokens: 0 }, client, refusals, diagnosis }; },
  cappedStarts({ start: () => assert.fail("No CLI start expected") }));
  assert.deepEqual(steps, ["plain_stream"]);
  assert.equal(report[0]?.outcome, "check_failed");
  assert.deepEqual(report[0]?.claudeRequests, { messages: 0, countTokens: 0 });
  assert.deepEqual(report[0]?.client, client);
  assert.deepEqual(report[0]?.refusals, refusals);
  assert.deepEqual(report[0]?.diagnosis, diagnosis);
});

for (const kind of ["run", "status", "mcp-list", "mcp-enable"] as const) {
  it(`fails the refusal step if the ${kind} count changes`, async () => {
    let counts = { run: 0, status: 0, "mcp-list": 0, "mcp-enable": 0 };
    const report = await exercise(async (step) => {
      if (step === "plain_stream") counts = { run: 1, status: 1, "mcp-list": 1, "mcp-enable": 1 };
      if (step === "tool_round_trip") counts = { run: 3, status: 3, "mcp-list": 2, "mcp-enable": 2 };
      if (step === "paid_refusal") counts = { ...counts, [kind]: counts[kind] + 1 };
      return { passed: true, claudeRequests: { messages: 0, countTokens: 0 }, client: null, refusals: { auth: 0, relay: 0, first: null, shape: null },
        diagnosis: { cursorRequests: 1, legEvent: null, replyCheck: null, toolRefusal: null, streamRefusal: null, readInput: null, continuation: null, paidRequests: [] } };
    }, { counts: () => counts, capped: () => false, exits: () => [] });
    assert.deepEqual(report.map(({ step }) => step), ["plain_stream", "tool_round_trip", "paid_refusal"]);
    assert.equal(report[2]?.outcome, "paid_counts_changed");
  });
}

const reminder = { role: "user", content: [{ type: "text", text: "<system-reminder>context</system-reminder>" }] };
const prompt = { role: "user", content: "Use Read once." };

const later = { role: "system", content: [{ type: "text", text: "later" }] };

it("accepts a first turn of user and later system text messages only", () => {
  assert.equal(isOpening([prompt]), true);
  assert.equal(isOpening([reminder, prompt, later]), true);
  assert.equal(isOpening([]), false);
  assert.equal(isOpening([later]), false);
  assert.equal(isOpening([prompt, { role: "developer", content: "x" }]), false);
  assert.equal(isOpening([prompt, { role: "system", content: [{ type: "image" }] }]), false);
  assert.equal(isOpening([prompt, { role: "assistant", content: "x" }, prompt]), false);
  assert.equal(isOpening([{ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "x" }] }]), false);
});

it("accepts a Read continuation after a reminder message and with reminder text after the result", () => {
  const folder = "/fixture";
  const pkg = '{"name":"subswitch"}\n';
  const call = { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/fixture/package.json" } };
  const result = { type: "tool_result", tool_use_id: "toolu_1", content: pkg };
  const note = { type: "text", text: "<system-reminder>note</system-reminder>" };
  const assistant = { role: "assistant", content: [{ type: "text", text: "I will read it." }, call] };
  assert.equal(isReadContinuation([prompt, assistant, { role: "user", content: [result] }], folder, pkg), true);
  assert.equal(isReadContinuation([reminder, prompt, assistant, { role: "user", content: [result, note] }], folder, pkg), true);
  assert.equal(isReadContinuation([prompt, later, assistant, { role: "user", content: [result] }, later], folder, pkg), true);
  assert.equal(isReadContinuation([prompt, assistant, later, { role: "user", content: [result] }], folder, pkg), false);
  assert.equal(isReadContinuation([prompt, assistant, { role: "user", content: [result] }, { role: "assistant", content: "x" }],
    folder, pkg), false);
  assert.equal(isReadContinuation([prompt, assistant, { role: "user", content: [note, result] }], folder, pkg), false);
  assert.equal(isReadContinuation([prompt, assistant, { role: "user", content: [result, result] }], folder, pkg), false);
  assert.equal(isReadContinuation([prompt, { role: "assistant", content: [call, call] }, { role: "user", content: [result] }],
    folder, pkg), false);
  assert.equal(isReadContinuation([prompt, assistant, { role: "user", content: [{ ...result, content: "other" }] }], folder, pkg), false);
});

const readTool = (properties: Record<string, unknown>) => ({ tools: [{ name: "Glob", input_schema: { properties: { pattern: {} } } },
  { name: "Read", input_schema: { type: "object", properties } }] });

it("takes the extra Read keys and their declared types from the request's Read tool only", () => {
  assert.deepEqual(readSchemaOf(readTool({ file_path: { type: "string" }, offset: { type: "integer" }, limit: { type: "number" },
    pages: { type: "string" }, flag: { type: "boolean" }, ranges: { type: "array" }, mode: {}, "bad key": { type: "string" } })),
    { offset: "integer", limit: "number", pages: "string", flag: "boolean" });
  assert.deepEqual(readSchemaOf({ tools: [{ name: "Glob", input_schema: { properties: { pattern: { type: "string" } } } }] }), {});
  assert.deepEqual(readSchemaOf({ messages: [] }), {});
  assert.deepEqual(readSchemaOf(null), {});
});

it("accepts extra Read keys only when Claude Code defines them with a matching type and the path is exact", () => {
  const schema = { offset: "integer", limit: "integer", pages: "string" } as const;
  const folder = "/fixture";
  const exact = "/fixture/package.json";
  const cases: readonly (readonly [Record<string, unknown>, string | null])[] = [
    [{ file_path: exact }, null],
    [{ file_path: "./package.json", offset: 1, limit: 2000 }, null],
    [{ file_path: exact, pages: "1-2" }, null],
    [{ file_path: exact, encoding: "utf8" }, "read_input"],
    [{ file_path: exact, limit: "5" }, "read_input"],
    [{ file_path: exact, offset: 1.5 }, "read_input"],
    [{ file_path: exact, limit: null }, "read_input"],
    [{ file_path: exact, pages: "p".repeat(4097) }, "read_input"],
    [{ path: exact }, "read_input"],
    [{ file_path: "/etc/hosts", offset: 1 }, "read_path"],
    [{ file_path: "package.json" }, "read_path"],
  ];
  for (const [input, check] of cases) assert.equal(readInputCheck(input, schema, folder).check, check, JSON.stringify(input));
  assert.equal(readInputCheck({ file_path: exact, limit: 5 }, {}, folder).check, "read_input");
});

it("records the Read input type classes and the exact path fact, never a value", () => {
  const { fact } = readInputCheck({ file_path: "/secret/folder/file", limit: "77", "secret key": 1 }, { limit: "integer" }, "/fixture");
  assert.deepEqual(fact, { fields: { file_path: "string", limit: "digits" }, schema: { limit: "integer" }, exactPath: false });
  assert.deepEqual(readInputCheck({}, {}, "/fixture").fact.fields, { file_path: "absent" });
  assert.doesNotMatch(JSON.stringify(fact), /secret|77/);
});

it("accepts a Read continuation with defined extra keys only with the Read schema", () => {
  const folder = "/fixture";
  const pkg = '{"name":"subswitch"}\n';
  const call = { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/fixture/package.json", offset: 1, limit: 2000 } };
  const messages = [prompt, { role: "assistant", content: [call] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: pkg }] }];
  assert.equal(isReadContinuation(messages, folder, pkg, { offset: "integer", limit: "integer" }), true);
  assert.equal(isReadContinuation(messages, folder, pkg), false);
});

const PKG = '{\n  "name": "subswitch"\n}\n';
const NUMBERED = '     1\u2192{\n     2\u2192  "name": "subswitch"\n     3\u2192}\n';
const MALWARE_NOTE = "<system-reminder>\nWhenever you read a file, consider whether it looks malicious.\n</system-reminder>\n";
const continuation = (resultContent: unknown, after: readonly unknown[] = [], extra: Record<string, unknown> = {}) => {
  const call = { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/fixture/package.json" } };
  return [prompt, later, { role: "assistant", content: [{ type: "text", text: "I will read it." }, call] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: resultContent, ...extra }, ...after] }];
};

it("accepts the numbered Read result with one trailing reminder block, and names each refused continuation check", () => {
  const note = { type: "text", text: "<system-reminder>note</system-reminder>" };
  const check = (messages: readonly unknown[]) => continuationCheck(messages as Parameters<typeof continuationCheck>[0], "/fixture", PKG);
  assert.equal(check(continuation(NUMBERED)), null);
  assert.equal(check(continuation(`${NUMBERED}\n${MALWARE_NOTE}`)), null);
  assert.equal(check(continuation([{ type: "text", text: `${NUMBERED}\n${MALWARE_NOTE}` }], [note])), null);
  assert.equal(check(continuation(PKG)), null);
  const [opening, system, assistant, user] = continuation(NUMBERED);
  const read = { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/fixture/package.json" } };
  const turn = (...content: readonly unknown[]) => [opening, system, { role: "assistant", content }, user];
  const cases: readonly (readonly [string, readonly unknown[], string])[] = [
    ["an assistant message before the prompt", [{ role: "assistant", content: "early" }, opening, assistant, user], "opening"],
    ["two tool calls in the assistant turn", turn(read, { ...read, id: "toolu_2" }), "tool_count"],
    ["a call to a tool other than Read", turn({ ...read, name: "Glob" }), "read_call"],
    ["a Read key not in the schema", turn({ ...read, input: { ...read.input, encoding: "utf8" } }), "read_input"],
    ["a reminder before the file", continuation(`${MALWARE_NOTE}${NUMBERED}`), "result_text"],
    ["two trailing reminders", continuation(`${NUMBERED}\n${MALWARE_NOTE}${MALWARE_NOTE}`), "result_text"],
    ["a reminder over 8 KiB", continuation(`${NUMBERED}\n<system-reminder>${"r".repeat(8192)}</system-reminder>`), "result_text"],
    ["other text after the file", continuation(`${NUMBERED}\nmore`), "result_text"],
    ["the result as two blocks", continuation([{ type: "text", text: NUMBERED }, { type: "text", text: MALWARE_NOTE }]), "result_shape"],
    ["an error result", continuation(NUMBERED, [], { is_error: true }), "result_shape"],
    ["text before the result", [opening, system, assistant, { role: "user", content: [note, ...(user?.content as unknown[])] }],
      "result_shape"],
    ["a tool use after the result", continuation(NUMBERED, [{ type: "tool_use", id: "x", name: "Read", input: {} }]), "result_order"],
    ["a wrong result ID", [opening, system, assistant, { role: "user", content: [{ type: "tool_result", tool_use_id: "other",
      content: NUMBERED }] }], "result_id"],
    ["no assistant message", [opening, user], "roles"],
    ["an assistant turn with an image", [opening, system, { role: "assistant", content: [{ type: "image" },
      ...(assistant?.content as unknown[]).slice(1)] }, user], "assistant_blocks"],
    ["a tool result in a later user message", [...continuation(NUMBERED), { role: "user", content: [{ type: "tool_result" }] }], "later_turn"],
  ];
  for (const [name, messages, expected] of cases) assert.equal(check(messages), expected, name);
});

/** Claude Code's Read form: each line of text.split("\n") numbered, so the last newline shows an empty line 4. */
const CLAUDE_READ = `${NUMBERED}     4\u2192`;

it("accepts Claude Code's Read form with one empty last numbered line, and only that extra line", () => {
  const check = (text: string) => continuationCheck(continuation(text) as Parameters<typeof continuationCheck>[0], "/fixture", PKG);
  assert.equal(check(CLAUDE_READ), null);
  assert.equal(check(`${CLAUDE_READ}\n`), null);
  assert.equal(check(`${CLAUDE_READ}\n\n${MALWARE_NOTE}`), null);
  assert.equal(check('1\t{\n2\t  "name": "subswitch"\n3\t}\n4\t'), null);
  for (const text of [`${CLAUDE_READ}\n     5\u2192`, `${NUMBERED}     5\u2192`, `     0\u2192\n${CLAUDE_READ}`,
    `${NUMBERED}     4\u2192x`, NUMBERED.replace("1\u2192", "2\u2192")]) assert.equal(check(text), "result_text", JSON.stringify(text));
});

it("records the line counts, number form, extra lines and reminder of a Read result, never a value", () => {
  const fact = (fields: Record<string, unknown>) => ({ resultLines: 4, fileLines: 3, numbered: true, numberFormat: "arrow", padded: true,
    leadingExtra: 0, trailingExtra: 1, reminder: false, fileInText: true, ...fields });
  assert.deepEqual(resultTextFact(CLAUDE_READ, PKG), fact({}));
  assert.deepEqual(resultTextFact('1\t{\n2\t  "name": "subswitch"\n3\t}', PKG),
    fact({ resultLines: 3, numberFormat: "tab", padded: false, trailingExtra: 0 }));
  assert.deepEqual(resultTextFact(`${MALWARE_NOTE}${CLAUDE_READ}`, PKG),
    fact({ resultLines: 7, numbered: false, leadingExtra: 3, reminder: true }));
  assert.deepEqual(resultTextFact(PKG, PKG), fact({ resultLines: 3, numbered: false, numberFormat: "none", padded: false, trailingExtra: 0 }));
  assert.deepEqual(resultTextFact("1: {\n2: secret", PKG), fact({ resultLines: 2, numberFormat: "other", padded: false,
    leadingExtra: null, trailingExtra: null, fileInText: false }));
  assert.doesNotMatch(JSON.stringify(resultTextFact(`${CLAUDE_READ}\nsecret`, PKG)), /secret|subswitch|name/);
});

it("records the block kinds of each continuation message with no values", () => {
  const messages = continuation(`${NUMBERED}\n${MALWARE_NOTE}`, [{ type: "text", text: "<system-reminder>secret note</system-reminder>" }]);
  const fact = continuationFact({ stream: true, messages }, "/fixture", PKG, {});
  assert.deepEqual(fact, { check: null, messages: [
    { role: "user", blocks: [{ kind: "text", reminder: false, result: null }] },
    { role: "system", blocks: [{ kind: "text", reminder: false, result: null }] },
    { role: "assistant", blocks: [{ kind: "text", reminder: false, result: null }, { kind: "tool_use", reminder: null, result: null }] },
    { role: "user", blocks: [{ kind: "tool_result", reminder: null, result: { form: "string", blocks: 0, size: "under_1k",
      isError: "absent", text: "file_reminder", detail: { resultLines: 7, fileLines: 3, numbered: false, numberFormat: "arrow",
        padded: true, leadingExtra: 0, trailingExtra: 4, reminder: true, fileInText: true } } },
      { kind: "text", reminder: true, result: null }] },
  ] });
  assert.doesNotMatch(JSON.stringify(fact), /secret|subswitch|malicious|fixture/);
  const refused = continuationFact({ stream: true, messages: continuation([{ type: "text", text: "x".repeat(70_000) }]) }, "/fixture", PKG, {});
  assert.equal(refused.check, "result_text");
  assert.deepEqual(refused.messages[3]?.blocks[0]?.result, { form: "blocks", blocks: 1, size: "larger", isError: "absent", text: "other",
    detail: { resultLines: 1, fileLines: 3, numbered: false, numberFormat: "none", padded: false, leadingExtra: null, trailingExtra: null,
      reminder: false, fileInText: false } });
  assert.equal(continuationFact({ messages: "x" }, "/fixture", PKG, {}).check, "roles");
});

it("records only closed facts of a refused body", () => {
  assert.deepEqual(bodyShape({ stream: true, messages: [reminder, { role: "user", content: "secret text" },
    { role: "system", content: [{ type: "image" }, { type: "tool_use" }, "x"] }, { role: "developer", content: [] }] }), {
    stream: "true", messages: 4, roles: ["user", "user", "system", "other"], blocks: { text: 2, toolUse: 1, toolResult: 0, other: 2 } });
  assert.deepEqual(bodyShape("not an object"), { stream: "absent", messages: 0, roles: [], blocks: { text: 0, toolUse: 0, toolResult: 0, other: 0 } });
  assert.equal(bodyShape({ stream: "yes", messages: [] }).stream, "other");
  assert.equal(bodyShape({ stream: false }).stream, "false");
  assert.equal(bodyShape({ messages: Array.from({ length: 70 }, () => prompt) }).roles.length, 64);
});

const paidPhrase = "start the Cursor paid check: 5 admitted Claude requests, 1 CLI run on included model grok-4.7-high, " +
  "1 status check, 1 mcp lists, 1 mcp enables, 256 KiB and 90 s per run, local cutoffs only, no provider limit";
const paidGates = async (args: readonly string[], phrase: string) => {
  const seen: unknown[] = [];
  const code = await main(args, {
    env: {}, stdinIsTTY: true, stdoutIsTTY: true,
    ask: async (prompt) => { seen.push(prompt.includes(paidPhrase) ? "ask paid" : "ask base"); return phrase; },
    clientReady: async () => true, wait: async () => true,
    out: (line) => { seen.push(line); },
    run: async (parsed) => { seen.push(parsed); return true; },
  });
  return { code, seen };
};

it("asks for the paid phrase only with --paid-grok and passes the paid mode to the run", async () => {
  assert.equal(PAID_LIVE_PHRASE, paidPhrase);
  const paid = await paidGates([...live, "--paid-grok"], paidPhrase);
  assert.equal(paid.code, 0);
  assert.deepEqual(paid.seen, ["ask paid", { mode: "live", evidenceRoot: "/private-evidence", paidGrok: true }]);
  const base = await paidGates(live, LIVE_PHRASE);
  assert.equal(base.code, 0);
  assert.deepEqual(base.seen, ["ask base", { mode: "live", evidenceRoot: "/private-evidence", paidGrok: false }]);
});

it("refuses the base phrase in paid mode and a repeated --paid-grok flag", async () => {
  const mismatch = await paidGates(["--paid-grok", ...live], LIVE_PHRASE);
  assert.equal(mismatch.code, 2);
  assert.deepEqual(mismatch.seen, ["ask paid", JSON.stringify({ success: false, code: "phrase_mismatch" })]);
  const twice = await paidGates([...live, "--paid-grok", "--paid-grok"], paidPhrase);
  assert.equal(twice.code, 2);
  assert.deepEqual(twice.seen, [JSON.stringify({ success: false, code: "invalid_input" })]);
});

it("permits one paid CLI run and refuses a second before it reaches the runner", () => {
  assert.deepEqual(PAID_START_CAPS, { run: 1, status: 1, "mcp-list": 1, "mcp-enable": 1 });
  const starts: string[] = [];
  const ledger = cappedStarts({ start: ({ kind }) => { starts.push(kind); return err("run_failed"); } }, () => true, PAID_START_CAPS);
  const run = { kind: "run", workspace, model: "grok-4.7-high" } as const;
  ledger.runner.start(run);
  assert.equal(ledger.capped(), false);
  ledger.runner.start(run);
  assert.deepEqual(starts, ["run"]);
  assert.equal(ledger.capped(), true);
});

it("allows paid models only in the paid config and keeps the base config refusal", () => {
  const loaded = load();
  assert.ok(loaded.ok);
  const paid = paidProbeConfig(loaded.value.config);
  assert.equal(paid.providers.cursor.allowPaidModels, true);
  assert.equal(paid.providers.cursor.requestTimeoutMs, RUN_TIMEOUT_MS);
  assert.equal(probeConfig(loaded.value.config).providers.cursor.allowPaidModels, false);
});

it("permits one status check in paid mode and refuses a second before it reaches the runner", () => {
  const starts: string[] = [];
  const ledger = cappedStarts({ start: ({ kind }) => { starts.push(kind); return err("run_failed"); } }, () => true, PAID_START_CAPS);
  ledger.runner.start({ kind: "status" });
  assert.equal(ledger.capped(), false);
  ledger.runner.start({ kind: "status" });
  assert.deepEqual(starts, ["status"]);
  assert.equal(ledger.counts().status, 1);
  assert.equal(ledger.capped(), true);
});
