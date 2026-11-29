import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { it } from "node:test";
import * as check from "../../e2e/gates/gemini-live-check.js";
import { loadConfig, userConfigPath } from "../../src/config.js";
import { GEMINI_MODELS } from "../../src/gemini-models.js";

const { checkEvidence, liveGate, LIVE_PHRASE, main } = check;
import { BOOTSTRAP_URL, cappedFetch, createLedger, emptyCounts, GENERATE_URL } from "../../e2e/gates/gemini-live-caps.js";
import type { GateIO } from "../../e2e/gates/live-check-common.js";

it("TP-44: refuses CI, either missing TTY, and the wrong cap phrase before the check", async () => {
  const terminal: GateIO = { env: {}, stdinIsTTY: true, stdoutIsTTY: true, ask: async () => "wrong" };
  const noPrompt = async () => assert.fail("The gate must not prompt before it checks CI and both TTYs");
  for (const [patch, error] of [
    [{ env: { CI: "" } }, "ci"], [{ env: { GITHUB_ACTIONS: "false" } }, "ci"],
    [{ stdinIsTTY: false }, "no_tty"], [{ stdoutIsTTY: false }, "no_tty"],
  ] as const) assert.deepEqual(await liveGate({ ...terminal, ...patch, ask: noPrompt }), { ok: false, error });
  assert.deepEqual(await liveGate(terminal), { ok: false, error: "phrase_mismatch" });
});

it("passes control to the check after the correct live phrase", async () => {
  const lines: string[] = [];
  const code = await main(["--live", "--evidence-root", tmpdir()], {
    env: {}, stdinIsTTY: true, stdoutIsTTY: true,
    ask: async (prompt) => {
      assert.ok(prompt.includes(LIVE_PHRASE));
      return LIVE_PHRASE;
    },
    out: (line) => lines.push(line),
    run: async (args) => args.mode === "live",
  });
  assert.equal(code, 0);
  assert.deepEqual(lines, []);
});

it("uses the product models in order and refuses incorrect model lists before the prompt", async () => {
  const base = ["--live", "--evidence-root", tmpdir()];
  const [first, second] = GEMINI_MODELS;
  let models: readonly string[] | undefined;
  const lines: string[] = [];
  const io = { env: {}, stdinIsTTY: true, stdoutIsTTY: true, ask: async () => LIVE_PHRASE,
    out: (line: string) => lines.push(line),
    run: async (args: { models: readonly string[] }) => { models = args.models; return true; } };
  assert.equal(await main(base, io), 0);
  assert.deepEqual(models, GEMINI_MODELS.filter((id) => id.startsWith("gemini-4-hydrogen-")));
  assert.equal(await main([...base, "--models", `${second},${first}`], io), 0);
  assert.deepEqual(models, [second, first]);
  assert.equal(await main([...base, "--models", GEMINI_MODELS.join(",")], io), 0);
  assert.deepEqual(models, GEMINI_MODELS);
  for (const flags of [["--models"], ["--models", ""], ["--models", "unknown"], ["--models", `${first},${first}`],
    ["--models", `${first},`], ["--models", `${first}, ${second}`], ["--models", [...GEMINI_MODELS, first].join(",")],
    ["--models", `${first}`, "--models", `${second}`]]) {
    assert.equal(await main([...base, ...flags], { ...io, ask: async () => assert.fail("Do not prompt") }), 2);
    assert.equal(lines.at(-1), '{"success":false,"code":"invalid_models"}');
  }
});

it("refuses a match in the default user config even if SUBSWITCH_CONFIG names another file", () => {
  const homeDir = tmpdir();
  const env = { SUBSWITCH_CONFIG: `${homeDir}/explicit.json` };
  const readFile = (path: string): string => path === userConfigPath(env, homeDir) ? '{"providers":{"gemini":{}}}' : '{"port":49123}';
  assert.equal(typeof check.checkUserConfig, "function");
  const load = (options: Parameters<typeof loadConfig>[0]) => loadConfig({ ...options, readFile });
  assert.deepEqual(check.checkUserConfig(env, homeDir, load), { ok: false, error: "user_config_has_gemini_block" });
  assert.deepEqual(check.checkUserConfig(env, homeDir, (options) => loadConfig({ ...options, readFile: () => '{"port":49123}' })),
    { ok: true, value: { port: 49123 } });
});

it("keeps the first terminal quota or sign-in stop and does not send again", async () => {
  for (const [status, failure] of [[429, "quota"], [401, "sign_in_expired"]] as const) {
    const ledger = createLedger();
    let sent = 0;
    const budget = { phase: "probe", tools: false, deadline: performance.now() + 5000 } as const;
    const send = cappedFetch(ledger, () => budget, async () => {
      sent += 1;
      return new Response(null, { status });
    });
    await send(BOOTSTRAP_URL, { method: "POST", body: "{}" });
    if (status === 401) {
      assert.equal(typeof check.observeGeminiFailure, "function");
      check.observeGeminiFailure(ledger, 401);
    }
    assert.equal(ledger.failure, failure);
    await assert.rejects(send(GENERATE_URL, { method: "POST", body: "{}" }), { message: failure });
    assert.equal(sent, 1);
  }
});

it("stops on the structured quota error even when the HTTP status is not 429", async () => {
  const ledger = createLedger();
  const send = cappedFetch(ledger, () => ({ phase: "probe", tools: false,
    deadline: performance.now() + 5000 }), async () => Response.json({ error: { status: "RESOURCE_EXHAUSTED" } }, { status: 403 }));
  await send(BOOTSTRAP_URL, { method: "POST", body: "{}" });
  assert.equal(ledger.failure, "quota");
  assert.equal(ledger.signal.aborted, true);
});

it("classifies a second bootstrap after a 401 as a terminal sign-in failure", async () => {
  const ledger = createLedger();
  let unauthorized = false;
  const send = cappedFetch(ledger, () => ({ phase: "probe", tools: false, unauthorized,
    onUnauthorized: () => { unauthorized = true; }, deadline: performance.now() + 5000 }), async () => new Response(null, { status: 401 }));
  const init = { method: "POST", body: "{}" };
  await send(BOOTSTRAP_URL, init);
  assert.equal(ledger.failure, undefined);
  await assert.rejects(send(BOOTSTRAP_URL, init), { message: "sign_in_expired" });
  assert.equal(ledger.used.total, 1);
});

it("requires a dispatch, a tool result and no errors for each model", () => {
  assert.equal(typeof check.modelPassed, "function");
  const pass = { dispatches: 2, toolRoundTrip: true, errorReplies: 0 };
  assert.equal(check.modelPassed(pass), true);
  assert.equal(check.modelPassed({ ...pass, dispatches: 0 }), false);
  assert.equal(check.modelPassed({ ...pass, toolRoundTrip: false }), false);
  assert.equal(check.modelPassed({ ...pass, errorReplies: 1 }), false);
});

const generateInit = (model: string, output: number): RequestInit => ({ method: "POST", body: JSON.stringify({ model,
  request: { generationConfig: { maxOutputTokens: output, thinkingConfig: { includeThoughts: true } } } }) });
const usageFrame = (candidatesTokenCount: number, thoughtsTokenCount: number): string =>
  `data: ${JSON.stringify({ response: { usageMetadata: { candidatesTokenCount, thoughtsTokenCount } } })}\r\n\r\n`;
const usageReply = (candidates: number, thoughts: number): Response => new Response(usageFrame(candidates, thoughts),
  { headers: { "content-type": "text/event-stream" } });

it("names the combined cap in the live phrase", () => {
  assert.match(LIVE_PHRASE, /2048 output tokens with thinking per model/);
  assert.doesNotMatch(LIVE_PHRASE, /1024 thinking tokens/);
});

it("caps the Google body at the remaining output budget and never raises a lower cap", async () => {
  const model = GEMINI_MODELS[0] ?? "";
  for (const [phase, limit] of [["probe", 64], ["session", 2048]] as const) {
    const ledger = createLedger();
    const limits: number[] = [];
    const send = cappedFetch(ledger, () => ({ phase, model, tools: false, deadline: performance.now() + 5000 }), async (_url, init) => {
      assert.equal(typeof init?.body, "string");
      limits.push(JSON.parse(String(init?.body)).request.generationConfig.maxOutputTokens);
      return limits.length === 1 ? usageReply(limit - 10, 7) : usageReply(1, 0);
    });
    for (const cap of [5000, 2048, 1]) await (await send(GENERATE_URL, generateInit(model, cap))).text();
    assert.deepEqual(limits, [limit, 3, 1]);
  }
});

it("records cumulative candidate and thought usage and stops sends for a model at or above its cap", async () => {
  const [first = "", other = ""] = GEMINI_MODELS;
  for (const excess of [0, 9]) {
    const ledger = createLedger();
    let model = first;
    let sent = 0;
    const send = cappedFetch(ledger, () => ({ phase: "session", model, tools: false, deadline: performance.now() + 5000 }), async () => {
      sent++;
      return new Response(usageFrame(1, 1) + usageFrame(1000, 1048 + excess));
    });
    await (await send(GENERATE_URL, generateInit(first, 2048))).text();
    assert.equal(ledger.used.session[first]?.output, 2048 + excess);
    await assert.rejects(send(GENERATE_URL, generateInit(first, 2048)), { message: "output_cap" });
    assert.equal(sent, 1);
    model = other;
    await (await send(GENERATE_URL, generateInit(other, 2048))).text();
    assert.equal(sent, 2);
  }
});

it("stops another probe if its response already used all 64 output tokens", async () => {
  const model = GEMINI_MODELS[0] ?? "";
  const ledger = createLedger();
  let sent = 0;
  const send = cappedFetch(ledger, () => ({ phase: "probe", model, tools: false, deadline: performance.now() + 5000 }), async () => {
    sent++;
    return usageReply(60, 4);
  });
  await (await send(GENERATE_URL, generateInit(model, 64))).text();
  await assert.rejects(send(GENERATE_URL, generateInit(model, 64)), { message: "output_cap" });
  assert.equal(ledger.used.probe.output, 64);
  assert.equal(sent, 1);
});

it("stops before the next Google send when the total cap is full", async () => {
  const ledger = createLedger({ ...emptyCounts(), total: 40 });
  const send = cappedFetch(ledger, () => ({ phase: "probe", tools: false,
    deadline: performance.now() + 5000 }), async () => assert.fail("Do not send"));
  await assert.rejects(send(BOOTSTRAP_URL, { method: "POST", body: "{}" }), { message: "cost_cap" });
});

it("TP-45: reserves bootstrap, generation and cancel before the send boundary", async () => {
  const ledger = createLedger();
  let sent = 0;
  const transport: typeof fetch = async (url) => {
    sent += 1;
    assert.equal(ledger.used.total, sent);
    return url === BOOTSTRAP_URL ? new Response(null) : usageReply(1, 0);
  };
  const [first = "", second = ""] = GEMINI_MODELS;
  const probe = cappedFetch(ledger, () => ({ phase: "probe", model: first, tools: false, deadline: performance.now() + 5000 }), transport);
  await probe(BOOTSTRAP_URL, { method: "POST", body: "{}" });
  for (let i = 0; i < 3; i += 1) await (await probe(GENERATE_URL, generateInit(first, 64))).text();
  assert.equal(ledger.used.probe.generate, 3);
  assert.equal(sent, 4);
  const session = (model: string) => cappedFetch(ledger, () => ({ phase: "session", model, tools: true,
    deadline: performance.now() + 5000 }), transport);
  for (const model of [first, second]) {
    for (let i = 0; i < 3; i += 1) await (await session(model)(GENERATE_URL, generateInit(model, 2048))).text();
  }
  assert.equal(sent, 10);
  assert.deepEqual(ledger.reserveCancel(), { ok: true, value: undefined });
  await assert.rejects(session(first)(GENERATE_URL, generateInit(first, 2048)), { message: "cost_cap" });
  assert.deepEqual(ledger.reserveCancel(), { ok: false, error: "cost_cap" });
});

it("stops active and later calls after the first refused operation", async () => {
  const ledger = createLedger();
  const signals: AbortSignal[] = [];
  const send = cappedFetch(ledger, () => ({ phase: "probe", tools: false,
    deadline: performance.now() + 5000 }), async (_url, init) => {
    assert.ok(init?.signal);
    signals.push(init.signal);
    return new Response(null);
  });
  const init = { method: "POST", body: "{}" };
  await send(BOOTSTRAP_URL, init);
  await assert.rejects(send(BOOTSTRAP_URL.replace("loadCodeAssist", "onboardUser"), init), { message: "cost_cap" });
  await assert.rejects(send(GENERATE_URL, init), { message: "cost_cap" });
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, true);
});

it("refuses extra operations independently of the other caps", async () => {
  const model = GEMINI_MODELS[0] ?? "";
  const budget = { phase: "probe", model, tools: false, deadline: performance.now() + 5000 } as const;
  for (const [url, init, limit] of [[BOOTSTRAP_URL, { method: "POST", body: "{}" }, 1], [GENERATE_URL, generateInit(model, 1), 3]] as const) {
    const send = cappedFetch(createLedger(), () => budget, async (input) => input === BOOTSTRAP_URL ? new Response(null) : usageReply(1, 0));
    for (let i = 0; i < limit; i++) await (await send(url, init)).text();
    await assert.rejects(send(url, init), { message: "cost_cap" });
  }
  const ledger = createLedger();
  assert.ok(ledger.reserveCancel().ok);
  assert.deepEqual(ledger.reserveCancel(), { ok: false, error: "cost_cap" });
});

it("TP-45: refuses a bad counter, deadline, probe with tools or invalid wire cap", async () => {
  const model = GEMINI_MODELS[0] ?? "";
  const base = { phase: "probe", model, tools: false, deadline: performance.now() + 5000 } as const;
  for (const [budget, output, ledger, message] of [
    [base, 64, createLedger({ ...emptyCounts(), probe: { ...emptyCounts().probe, generate: NaN } }), "broken_cap"],
    [{ ...base, deadline: performance.now() - 1 }, 64, createLedger(), "cost_cap"],
    [{ ...base, tools: true }, 64, createLedger(), "cost_cap"],
    [base, 0, createLedger(), "broken_cap"],
  ] as const) {
    const send = cappedFetch(ledger, () => budget, async () => assert.fail("A refused request must not reach the transport"));
    await assert.rejects(send(GENERATE_URL, generateInit(model, output)), { message });
  }
});

it("does not send another request for a model if the response has no usage", async () => {
  const model = GEMINI_MODELS[0] ?? "";
  const ledger = createLedger();
  const send = cappedFetch(ledger, () => ({ phase: "session", model, tools: false, deadline: performance.now() + 5000 }),
    async () => new Response("data: {}\n\n"));
  await (await send(GENERATE_URL, generateInit(model, 2))).text();
  await assert.rejects(send(GENERATE_URL, generateInit(model, 2)), { message: "usage_missing" });
  assert.equal(ledger.used.total, 1);
});

it("rejects a redirected reply before the byte counter can hide its origin", async () => {
  const ledger = createLedger();
  const redirected = Object.defineProperty(new Response("fixture"), "redirected", { value: true });
  const send = cappedFetch(ledger, () => ({ phase: "probe", tools: false,
    deadline: performance.now() + 5000 }), async () => redirected);
  await assert.rejects(send(BOOTSTRAP_URL, { method: "POST", body: "{}" }), { message: "broken_cap" });
  assert.equal(ledger.failure, "broken_cap");
});

it("TP-45: bounds the total probe reply bytes at 1 MiB", async () => {
  const ledger = createLedger();
  const model = GEMINI_MODELS[0] ?? "";
  const half = 512 * 1024;
  const frame = usageFrame(1, 0);
  const send = cappedFetch(ledger, () => ({ phase: "probe", model, tools: false, deadline: performance.now() + 5000 }),
    async (url) => url === BOOTSTRAP_URL ? new Response(new Uint8Array(half)) : new Response(frame + " ".repeat(half - frame.length)));
  const init = generateInit(model, 64);
  assert.equal((await (await send(BOOTSTRAP_URL, { method: "POST", body: "{}" })).arrayBuffer()).byteLength, half);
  assert.equal((await (await send(GENERATE_URL, init)).arrayBuffer()).byteLength, half);
  const response = await send(GENERATE_URL, init);
  await assert.rejects(response.arrayBuffer(), { message: "cost_cap" });
  assert.equal(ledger.failure, "cost_cap");
});

it("TP-46: accepts fixed evidence only", async () => {
  const row = { model: GEMINI_MODELS[0], dispatches: 0, outputTokens: 0, toolRoundTrip: false, errorReplies: 0, statusClasses: [], pass: false };
  const report = { success: false, failure: "probe_failed", caps: emptyCounts(), probes: [], models: [row], cleanupOk: true };
  assert.equal(checkEvidence(report), true);
  for (const text of ["a free text message", "/fixture/record.json", "fixture@example.invalid", "Bearer fixture.value", "fixture-project-001"]) {
    assert.equal(checkEvidence({ ...report, failure: text }), false);
    assert.equal(checkEvidence({ ...report, models: [{ ...row, model: text }] }), false);
    assert.equal(checkEvidence({ ...report, probes: [{ name: "stream", status: text, ok: false }] }), false);
    assert.equal(checkEvidence({ ...report, caps: { ...report.caps, session: { [text]: { generate: 1, output: 1 } } } }), false);
  }
  assert.equal(checkEvidence({ ...report, projectId: "fixture" }), false);
});
