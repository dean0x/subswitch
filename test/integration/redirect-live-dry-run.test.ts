import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, renameSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { LiveArguments } from "../../e2e/gates/live-check-shared.js";
import type { DryScenario } from "../../e2e/gates/redirect-live-check.js";

const entry = new URL("../../e2e/gates/redirect-live-check.ts", import.meta.url);
const pkg = new URL("../../package.json", import.meta.url);
const probe = async () => {
  assert.ok(existsSync(entry), "The redirect gate must provide a dry run.");
  return { ...await import("../../e2e/gates/redirect-live-check.js"), ...await import("../../e2e/gates/live-check-shared.js") };
};
const answerCheck = async () => {
  const { checkResult } = await probe();
  return (messages: unknown, callId: string, answer: string) => checkResult(messages, callId, answer)?.ok === true;
};

const runDry = async (t: TestContext, scenario?: "missing_file" | DryScenario) => {
  const { main, runCheck } = await probe();
  const evidenceRoot = await mkdtemp(join(await realpath(tmpdir()), "redirect-evidence-"));
  t.after(() => rm(evidenceRoot, { recursive: true, force: true }));
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("No external fetch in the dry run."));
  const folders: string[] = [];
  const out = (line: string) => {
    const prefix = "Client folder: ";
    if (!line.startsWith(prefix)) return;
    const folder = line.slice(prefix.length);
    folders.push(folder);
    assert.deepEqual(readdirSync(folder), ["package.json"]);
    const copy = join(folder, "package.json");
    assert.equal(readFileSync(copy, "utf8"), readFileSync(pkg, "utf8"));
    if (scenario === "missing_file") renameSync(copy, join(folder, "renamed.json"));
  };
  const code = await main(["--dry-run", "--evidence-root", evidenceRoot], {
    env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false,
    ask: async () => assert.fail("The dry run must not ask for approval."),
    out,
    run: (args) => runCheck(args, out, scenario === "missing_file" ? undefined : scenario),
  });
  assert.equal(network.mock.callCount(), 0);
  for (const folder of folders) await assert.rejects(lstat(folder), { code: "ENOENT" });
  const files = await readdir(evidenceRoot);
  assert.equal(files.length, 1);
  const [file] = files;
  assert.ok(file);
  assert.match(file, /^redirect-live-.*\.json$/);
  const report: unknown = JSON.parse(await readFile(join(evidenceRoot, file), "utf8"));
  // The run time varies. Check its type, then fix it for the exact report comparisons.
  if (typeof report === "object" && report !== null && "diagnostics" in report && typeof report.diagnostics === "object" &&
    report.diagnostics !== null && "child" in report.diagnostics && typeof report.diagnostics.child === "object" &&
    report.diagnostics.child !== null && "seconds" in report.diagnostics.child) {
    assert.ok(Number.isInteger(report.diagnostics.child.seconds) && Number(report.diagnostics.child.seconds) >= 0);
    report.diagnostics.child.seconds = 0;
  }
  return { code, report, clientFolders: folders.length };
};

const noShape = { body: 0, user_text: 0, prompt: 0, order: 0, agent_call: 0, agent_result: 0 };
const relay = (messages: number, countTokens: number, statuses: number[]) => ({ messages, countTokens, other: 0,
  refused: { auth: 0, model: 0, shape: 0, provider: 0 }, statuses, shape: noShape, firstShape: null, firstResult: null });
const child = (exit: number, stderr = "none") => ({ exit, signal: null, failure: null, seconds: 0, stderr, result: "none",
  subtype: null });

it("uses one client for the parent, Agent and parent continuation, then refuses the invalid rule", async (t) => {
  const manifest: unknown = JSON.parse(readFileSync(pkg, "utf8"));
  assert.ok(typeof manifest === "object" && manifest !== null && "scripts" in manifest);
  assert.deepEqual(Object.entries(manifest.scripts ?? {}).find(([key]) => key === "probe:redirect"),
    ["probe:redirect", "tsx e2e/gates/redirect-live-check.ts"]);
  assert.deepEqual(await runDry(t), { code: 0, clientFolders: 1, report: {
    schemaVersion: 3, mode: "dry-run", success: true, codexRequests: 3, codexAttempts: 3, stubReplies: 2,
    steps: [
      { step: "main", ok: true, model: "claude-opus-5-5", redirect: "claude-opus-5-5->codex:gpt-6.2-sol" },
      { step: "subagent", ok: true, model: "claude-opus-5-5", redirect: "claude-opus-5-5->codex:gpt-6.2-sol" },
      { step: "invalid_rule", ok: true, rule: "modelRedirects.claude-opus-5-5", sends: 0 },
    ],
    diagnostics: { child: child(0), relay: relay(4, 1, [200, 200, 200, 200]) },
  } });
});

it("refuses the seventh Codex request before it reaches the upstream", async (t) => {
  const { code, report } = await runDry(t, "cap");
  assert.equal(code, 1);
  assert.ok(typeof report === "object" && report !== null && "codexAttempts" in report && "codexRequests" in report);
  assert.equal(report.codexAttempts, 7);
  assert.equal(report.codexRequests, 6);
  assert.ok("steps" in report && Array.isArray(report.steps));
  assert.equal(report.steps[0]?.ok, true, "The fake client must receive the fixed local error.");
});

for (const [scenario, priorRequests, refusal] of [
  ["extra-main-message", 0, "prompt"], ["extra-continuation-message", 2, "prompt"], ["extra-result", 2, "agent_result"],
  ["extra-text", 2, "agent_result"],
] as const) {
  it(`refuses ${scenario} before a Codex request`, async (t) => {
    const { code, report } = await runDry(t, scenario);
    assert.ok(typeof report === "object" && report !== null && "codexAttempts" in report && "codexRequests" in report &&
      "diagnostics" in report && typeof report.diagnostics === "object" && report.diagnostics !== null &&
      "relay" in report.diagnostics && typeof report.diagnostics.relay === "object" && report.diagnostics.relay !== null &&
      "shape" in report.diagnostics.relay);
    assert.equal(report.codexAttempts, priorRequests);
    assert.equal(report.codexRequests, priorRequests);
    assert.deepEqual(report.diagnostics.relay.shape, { ...noShape, [refusal]: 1 });
    assert.equal(code, 1);
  });
}

it("answers unmatched messages and count_tokens without an upstream socket", async (t) => {
  const https = t.mock.method(HttpsAgent.prototype, "createConnection", () => assert.fail("No HTTPS sockets in the dry run."));
  const http = t.mock.method(HttpAgent.prototype, "createConnection", () => assert.fail("No HTTP sockets in the dry run."));
  const { code, report } = await runDry(t);
  assert.equal(https.mock.callCount(), 0);
  assert.equal(http.mock.callCount(), 0);
  assert.equal(code, 0);
  assert.ok(typeof report === "object" && report !== null && "stubReplies" in report);
  assert.equal(report.stubReplies, 2);
});

it("requires the answer from the successful Agent call", async () => {
  const childReturnedAnswer = await answerCheck();
  const answer = "child-answer";
  const call = { type: "tool_result", tool_use_id: "call_child", content: answer };
  const check = (block: object) => childReturnedAnswer([{ role: "user", content: [block] }], "call_child", answer);
  assert.ok(check(call));
  assert.ok(check({ ...call, content: [{ type: "text", text: answer }] }));
  assert.ok(!check({ ...call, is_error: true }));
  assert.ok(!check({ ...call, tool_use_id: "call_other" }));
  assert.ok(!check({ ...call, content: "The child did not return the value." }));
});

it("accepts the Claude Code agentId note and reminder blocks around the Agent result", async () => {
  const childReturnedAnswer = await answerCheck();
  const answer = "child-answer";
  const note = "agentId: a1b2 (internal ID, not shown to the user)";
  const reminder = { type: "text", text: "<system-reminder>\nA reminder.\n</system-reminder>" };
  const result = (content: unknown) => ({ type: "tool_result", tool_use_id: "call_child", content });
  const check = (blocks: object[]) => childReturnedAnswer([{ role: "user", content: blocks }], "call_child", answer);
  assert.ok(check([result([{ type: "text", text: answer }, { type: "text", text: note }])]));
  assert.ok(check([result(`${answer}\n\n${note}`), reminder]));
  assert.ok(!check([result(`${answer}\n\n${"More text. ".repeat(400)}`)]));
  assert.ok(!check([result(answer), { type: "text", text: "Extra text." }]));
  assert.ok(!check([result(answer), result(answer)]));
});

it("accepts the answer inside model text up to the cap and refuses longer text", async () => {
  const { answerFit, checkResult } = await probe();
  const childReturnedAnswer = await answerCheck();
  const answer = "child-0f9c2a71-4c1e-4b55-9d0e-7a3f6b2c8d10";
  const long = `${"word ".repeat(800)}${answer}`;
  assert.equal(answerFit(answer, answer), "exact");
  assert.equal(answerFit(`\`${answer}\`.`, answer), "contained");
  assert.equal(answerFit(`The reply is ${answer}, as asked.`, answer), "contained");
  assert.equal(answerFit(long, answer), "too_long");
  assert.equal(answerFit("child-other", answer), "absent");
  const messages = (content: unknown, extra: object = {}) =>
    [{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_child", content, ...extra }] }];
  const note = "agentId: a1b2 (internal ID, not shown to the user)\n<usage>total_tokens: 9</usage>";
  assert.ok(childReturnedAnswer(messages(`"${answer}"\n\n${note}`), "call_child", answer));
  assert.ok(childReturnedAnswer(messages([{ type: "text", text: `${answer}.` }, { type: "text", text: note }]), "call_child", answer));
  assert.ok(childReturnedAnswer(messages(`The reply is ${answer}, as asked.\n\n${note}`), "call_child", answer));
  assert.ok(!childReturnedAnswer(messages(`${long}\n\n${note}`), "call_child", answer));
  assert.equal(checkResult(messages(long), "call_child", answer)?.facts?.answer, "too_long");
  assert.deepEqual(checkResult(messages([{ type: "text", text: answer }], { is_error: true }), "call_child", answer), { ok: false,
    facts: { results: 1, otherBlocks: 0, form: "array", parts: 1, nonText: 0, isError: "true", id: true,
      answer: "exact", chars: answer.length, note: false } });
  assert.deepEqual(checkResult(messages([{ type: "image" }, { type: "text", text: `${answer}\n${note}` }]), "call_child", answer), {
    ok: false, facts: { results: 1, otherBlocks: 0, form: "array", parts: 2, nonText: 1, isError: "absent", id: true,
      answer: "exact", chars: answer.length + 1 + note.length, note: true } });
  // The whole result counts toward the cap: the agentId note, and reminder text inside the result.
  assert.ok(!childReturnedAnswer(messages(`${answer}\n${note}\n${"x".repeat(5000)}`), "call_child", answer));
  assert.ok(!childReturnedAnswer(messages(`<system-reminder>${"x".repeat(5000)}</system-reminder>${answer}`), "call_child", answer));
});

it("keeps the admission rules for turn order, the Agent call and user text", async () => {
  const { Probe, emptyRelay, ownText } = await probe();
  const probeNew = () => new Probe({ codexRequests: 0, codexAttempts: 0, stubReplies: 0 }, new AbortController().signal, emptyRelay());
  const res = { once: () => undefined } as unknown as Parameters<InstanceType<typeof Probe>["observe"]>[0];
  const user = (content: unknown) => ({ role: "user", content });
  const body = (messages: unknown[]) => ({ model: "claude-opus-5-5", messages });
  const reason = (p: InstanceType<typeof Probe>, messages: unknown[]) => {
    const verdict = p.identify(body(messages));
    return verdict.ok ? verdict.turn : verdict.reason;
  };
  const p = probeNew();
  const main = user(p.mainPrompt);
  const later = { role: "system", content: "Later." };
  const call = { type: "tool_use", id: "call_child", name: "Agent", input: { subagent_type: "redirect_probe", prompt: p.childPrompt } };
  const continuation = (assistant: unknown[], result: unknown = p.answer) =>
    [main, later, { role: "assistant", content: assistant }, user([{ type: "tool_result", tool_use_id: "call_child", content: result }])];
  // Order: a child turn or a continuation before its turn, and a second main turn.
  assert.equal(reason(p, [user(p.childPrompt)]), "order");
  assert.equal(reason(p, continuation([call])), "order");
  assert.equal(reason(p, [main, later]), "main");
  p.observe(res, "main");
  assert.equal(reason(p, [main]), "order");
  assert.equal(reason(p, [user(p.childPrompt)]), "subagent");
  p.observe(res, "subagent");
  assert.equal(reason(p, continuation([call])), "continuation");
  // The Agent call: two tool calls, an unknown block type, or another prompt.
  assert.equal(reason(p, continuation([call, { ...call, id: "call_other" }])), "agent_call");
  assert.equal(reason(p, continuation([call, { type: "server_tool_use" }])), "agent_call");
  assert.equal(reason(p, continuation([{ ...call, input: { ...call.input, prompt: "Read package.json." } }])), "agent_call");
  // User text: a non-text block, an open reminder with no end, and text over the size limit.
  assert.equal(reason(probeNew(), [user([{ type: "image" }, { type: "text", text: p.mainPrompt }])]), "user_text");
  assert.equal(reason(probeNew(), [user(`<system-reminder>open ${p.mainPrompt}`)]), "user_text");
  assert.equal(reason(probeNew(), [user([{ type: "text", text: `<system-reminder>${"x".repeat(70_000)}</system-reminder>` },
    { type: "text", text: p.mainPrompt }])]), "user_text");
  // System messages: only one, only after the first user turn, and only text.
  assert.equal(reason(probeNew(), [later, main]), "body");
  assert.equal(reason(probeNew(), [main, later, later]), "body");
  assert.equal(reason(probeNew(), [main, { role: "system", content: "x".repeat(40_000) }]), "body");
  // The reminder pass is linear: many open tags with no end finish at once.
  const start = performance.now();
  assert.equal(ownText("<system-reminder>".repeat(60_000)), undefined);
  assert.ok(performance.now() - start < 1000);
});

it("records the reason and the counts of a refused body, not its text", async (t) => {
  const { code, report } = await runDry(t, "extra-main-message");
  assert.equal(code, 1);
  assert.ok(typeof report === "object" && report !== null && "diagnostics" in report);
  assert.deepEqual(report.diagnostics, { child: child(1), relay: { ...relay(2, 1, [200, 400]),
    refused: { auth: 0, model: 0, shape: 1, provider: 0 }, shape: { ...noShape, prompt: 1 },
    firstShape: { messages: 3, roles: "uus", text: 4, prompt: 1, reminder: 1, otherText: 2, toolUse: 0, toolResult: 0, otherBlocks: 0 } } });
  assert.doesNotMatch(JSON.stringify(report), /Extra message|Dry agent list|Dry later|redirect_probe and this exact prompt/);
});

it("accepts a text-only later system message and refuses any other role", async (t) => {
  const { code, report } = await runDry(t, "developer-role");
  assert.equal(code, 1);
  assert.ok(typeof report === "object" && report !== null && "diagnostics" in report && "codexAttempts" in report);
  assert.equal(report.codexAttempts, 0);
  assert.deepEqual(report.diagnostics, { child: child(1), relay: { ...relay(2, 1, [200, 400]),
    refused: { auth: 0, model: 0, shape: 1, provider: 0 }, shape: { ...noShape, body: 1 },
    firstShape: { messages: 2, roles: "ux", text: 3, prompt: 1, reminder: 1, otherText: 1, toolUse: 0, toolResult: 0, otherBlocks: 0 } } });
  const childReturnedAnswer = await answerCheck();
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "call_child", content: "child-answer" }] };
  assert.ok(childReturnedAnswer([result, { role: "system", content: "Later." }], "call_child", "child-answer"));
  assert.ok(!childReturnedAnswer([result, { role: "system", content: [{ type: "image" }] }], "call_child", "child-answer"));
  assert.ok(!childReturnedAnswer([result, { role: "developer", content: "Later." }], "call_child", "child-answer"));
});

it("refuses an Agent result without the answer or over the text cap", async () => {
  const childReturnedAnswer = await answerCheck();
  const answer = "child-answer";
  const messages = (content: unknown) => [{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_child", content }] }];
  assert.equal(childReturnedAnswer(messages([{ type: "text", text: "The child did not answer." }]), "call_child", answer), false);
  assert.equal(childReturnedAnswer(messages([{ type: "text", text: answer }, { type: "text", text: "x".repeat(4000) }]),
    "call_child", answer), false);
});

it("removes the client folder and does not claim live evidence if the client fails", async (t) => {
  assert.deepEqual(await runDry(t, "missing_file"), { code: 1, clientFolders: 1, report: {
    schemaVersion: 3, mode: "dry-run", success: false, codexRequests: 0, codexAttempts: 0, stubReplies: 0,
    steps: [{ step: "main", ok: false }, { step: "subagent", ok: false },
      { step: "invalid_rule", ok: true, rule: "modelRedirects.claude-opus-5-5", sends: 0 }],
    diagnostics: { child: child(2), relay: relay(0, 0, []) },
  } });
});

it("records a fixed class of the client error and no raw stderr", async (t) => {
  const { code, report } = await runDry(t, "unknown-option");
  assert.equal(code, 1);
  assert.ok(typeof report === "object" && report !== null && "diagnostics" in report);
  assert.deepEqual(report.diagnostics, { child: child(1, "unknown_option"), relay: relay(0, 0, []) });
  assert.doesNotMatch(JSON.stringify(report), /max-turns/);
});

it("puts child output in a fixed class", async () => {
  const { classifyText } = await probe();
  assert.equal(classifyText(""), "none");
  assert.equal(classifyText("error: unknown option '--max-turns'"), "unknown_option");
  assert.equal(classifyText("Not logged in · Please run /login"), "auth");
  assert.equal(classifyText("API Error: Connection error."), "connection");
  assert.equal(classifyText("API Error: 400 bad request"), "api_error");
  assert.equal(classifyText("Something else"), "other");
});

const liveIO = {
  env: {}, stdinIsTTY: true, stdoutIsTTY: true, out: () => undefined,
  ask: async () => assert.fail("The input gate must refuse before it asks."),
  run: async () => assert.fail("The input gate must refuse before it runs anything."),
};

it("refuses live input under CI, without both TTYs, and with the wrong phrase", async () => {
  const { main } = await probe();
  const args = ["--live", "--evidence-root", "/unused"];
  assert.equal(await main(args, { ...liveIO, env: { CI: "" } }), 2);
  assert.equal(await main(args, { ...liveIO, stdinIsTTY: false }), 2);
  assert.equal(await main(args, { ...liveIO, stdoutIsTTY: false }), 2);
  assert.equal(await main(args, { ...liveIO, ask: async (prompt) => {
    assert.match(prompt, /start the redirect live check: 6 Codex requests, no retries or refresh/);
    return "wrong phrase";
  } }), 2);
});

it("accepts the live cap phrase and passes the default evidence root to the run stub", async () => {
  const { main } = await probe();
  const seen: LiveArguments[] = [];
  const code = await main(["--live"], {
    ...liveIO,
    ask: async () => "start the redirect live check: 6 Codex requests, no retries or refresh",
    run: async args => { seen.push(args); return true; },
  });
  assert.equal(code, 0);
  assert.deepEqual(seen, [{ mode: "live", evidenceRoot: fileURLToPath(new URL("../../e2e/gates", import.meta.url)) }]);
});
