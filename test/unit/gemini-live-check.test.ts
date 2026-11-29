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
    const budget = { phase: "probe", output: 1, thinking: 0, tools: false, deadline: performance.now() + 5000 } as const;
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
  const send = cappedFetch(ledger, () => ({ phase: "probe", output: 1, thinking: 0, tools: false,
    deadline: performance.now() + 5000 }), async () => Response.json({ error: { status: "RESOURCE_EXHAUSTED" } }, { status: 403 }));
  await send(BOOTSTRAP_URL, { method: "POST", body: "{}" });
  assert.equal(ledger.failure, "quota");
  assert.equal(ledger.signal.aborted, true);
});

it("classifies a second bootstrap after a 401 as a terminal sign-in failure", async () => {
  const ledger = createLedger();
  let unauthorized = false;
  const send = cappedFetch(ledger, () => ({ phase: "probe", output: 1, thinking: 0, tools: false, unauthorized,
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

it("refuses a live generate request without an explicit wire thinking bound", async () => {
  const ledger = createLedger();
  const send = cappedFetch(ledger, () => ({ phase: "probe", model: GEMINI_MODELS[0] ?? "", output: 1, thinking: 0,
    tools: false, deadline: performance.now() + 5000 }), async () => new Response(null), { verifyWireCaps: true });
  await assert.rejects(send(GENERATE_URL, { method: "POST", body: JSON.stringify({ model: GEMINI_MODELS[0],
    request: { generationConfig: { maxOutputTokens: 1, thinkingConfig: { includeThoughts: true } } } }) }),
  { message: "thinking_cap_unavailable" });
});

it("stops before the next Google send when the total cap is full", async () => {
  const ledger = createLedger({ ...emptyCounts(), total: 40 });
  const send = cappedFetch(ledger, () => ({ phase: "probe", output: 1, thinking: 0, tools: false,
    deadline: performance.now() + 5000 }), async () => assert.fail("Do not send"));
  await assert.rejects(send(BOOTSTRAP_URL, { method: "POST", body: "{}" }), { message: "cost_cap" });
});

it("TP-45: reserves bootstrap, generation, tokens and cancel before the send boundary", async () => {
  const ledger = createLedger();
  let sent = 0;
  const transport: typeof fetch = async () => {
    sent += 1;
    assert.equal(ledger.used.total, sent);
    return new Response(null);
  };
  const init = { method: "POST", body: "{}", redirect: "error" } as const;
  const probe = cappedFetch(ledger, () => ({ phase: "probe", output: 21, thinking: 0, tools: false,
    deadline: performance.now() + 10_000 }), transport);
  await probe(BOOTSTRAP_URL, init);
  for (let i = 0; i < 3; i += 1) await probe(GENERATE_URL, init);
  assert.equal(ledger.used.probe.generate, 3);
  assert.equal(sent, 4);
  const [one, two] = GEMINI_MODELS;
  for (const model of [one, two]) {
    assert.ok(model);
    const session = cappedFetch(ledger, () => ({ phase: "session", model, output: 682, thinking: 341, tools: true,
      deadline: performance.now() + 5000 }), transport);
    for (let i = 0; i < 3; i += 1) await session(GENERATE_URL, init);
  }
  const session = cappedFetch(ledger, () => ({ phase: "session", model: one ?? "", output: 1, thinking: 0, tools: false,
    deadline: performance.now() + 5000 }), transport);
  assert.equal(sent, 10);
  assert.deepEqual(ledger.reserveCancel(), { ok: true, value: undefined });
  await assert.rejects(session(GENERATE_URL, init), { message: "cost_cap" });
  assert.deepEqual(ledger.reserveCancel(), { ok: false, error: "cost_cap" });
});

it("stops active and later calls after the first refused operation", async () => {
  const ledger = createLedger();
  const signals: AbortSignal[] = [];
  const send = cappedFetch(ledger, () => ({ phase: "probe", output: 1, thinking: 0, tools: false,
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

it("refuses extra operations independently of the other caps", () => {
  const budget = { phase: "probe", output: 1, thinking: 0, tools: false, deadline: performance.now() + 5000 } as const;
  for (const kind of ["load", "generate"] as const) {
    const ledger = createLedger();
    for (let i = 0; i < (kind === "load" ? 1 : 3); i++) assert.ok(ledger.reserve(kind, budget).ok);
    assert.deepEqual(ledger.reserve(kind, budget), { ok: false, error: "cost_cap" });
  }
  const ledger = createLedger();
  assert.ok(ledger.reserveCancel().ok);
  assert.deepEqual(ledger.reserveCancel(), { ok: false, error: "cost_cap" });
});

it("TP-45: denies a bad counter, an expired deadline or excess tokens without a send", async () => {
  const base = { phase: "probe", output: 64, thinking: 0, tools: false, deadline: performance.now() + 5000 } as const;
  const init = { method: "POST", body: "{}", redirect: "error" } as const;
  for (const [budget, ledger, message] of [
    [base, createLedger({ ...emptyCounts(), probe: { ...emptyCounts().probe, generate: NaN } }), "broken_cap"],
    [{ ...base, deadline: performance.now() - 1 }, createLedger(), "cost_cap"],
    [{ ...base, tools: true }, createLedger(), "cost_cap"],
    [{ ...base, output: 65 }, createLedger(), "cost_cap"],
    [{ ...base, phase: "session", model: GEMINI_MODELS[0] ?? "", output: 2049 }, createLedger(), "cost_cap"],
    [{ ...base, phase: "session", model: GEMINI_MODELS[0] ?? "", thinking: 1025 }, createLedger(), "cost_cap"],
  ] as const) {
    const send = cappedFetch(ledger, () => budget, async () => assert.fail("A refused request must not reach the transport"));
    await assert.rejects(send(GENERATE_URL, init), { message });
  }
});

it("TP-45: caps total output and thinking tokens across sends", async () => {
  for (const [phase, output, thinking] of [["probe", 33, 0], ["session", 1025, 0], ["session", 1, 513]] as const) {
    const ledger = createLedger();
    let sent = 0;
    const send = cappedFetch(ledger, () => ({ phase, model: GEMINI_MODELS[0] ?? "", output, thinking, tools: false,
      deadline: performance.now() + 5000 }),
      async () => { sent += 1; return new Response(null); });
    const init = { method: "POST", body: "{}", redirect: "error" } as const;
    await send(GENERATE_URL, init);
    await assert.rejects(send(GENERATE_URL, init), { message: "cost_cap" });
    assert.equal(sent, 1);
  }
});

it("rejects a redirected reply before the byte counter can hide its origin", async () => {
  const ledger = createLedger();
  const redirected = Object.defineProperty(new Response("fixture"), "redirected", { value: true });
  const send = cappedFetch(ledger, () => ({ phase: "probe", output: 1, thinking: 0, tools: false,
    deadline: performance.now() + 5000 }), async () => redirected);
  await assert.rejects(send(BOOTSTRAP_URL, { method: "POST", body: "{}" }), { message: "broken_cap" });
  assert.equal(ledger.failure, "broken_cap");
});

it("TP-45: bounds the total probe reply bytes at 1 MiB", async () => {
  const ledger = createLedger();
  const send = cappedFetch(ledger,
    () => ({ phase: "probe", output: 1, thinking: 0, tools: false, deadline: performance.now() + 5000 }),
    async () => new Response(new Uint8Array(512 * 1024)));
  const init = { method: "POST", body: "{}", redirect: "error" } as const;
  for (const url of [BOOTSTRAP_URL, GENERATE_URL]) assert.equal((await (await send(url, init)).arrayBuffer()).byteLength, 512 * 1024);
  const response = await send(GENERATE_URL, init);
  await assert.rejects(response.arrayBuffer(), { message: "cost_cap" });
  assert.equal(ledger.failure, "cost_cap");
});

it("TP-46: accepts fixed evidence only", async () => {
  const row = { model: GEMINI_MODELS[0], dispatches: 0, toolRoundTrip: false, errorReplies: 0, statusClasses: [], pass: false };
  const report = { success: false, failure: "probe_failed", caps: emptyCounts(), probes: [], models: [row], cleanupOk: true };
  assert.equal(checkEvidence(report), true);
  for (const text of ["a free text message", "/fixture/record.json", "fixture@example.invalid", "Bearer fixture.value", "fixture-project-001"]) {
    assert.equal(checkEvidence({ ...report, failure: text }), false);
    assert.equal(checkEvidence({ ...report, models: [{ ...row, model: text }] }), false);
    assert.equal(checkEvidence({ ...report, probes: [{ name: "stream", status: text, ok: false }] }), false);
    assert.equal(checkEvidence({ ...report, caps: { ...report.caps, session: { [text]: { generate: 1, output: 1, thinking: 0 } } } }), false);
  }
  assert.equal(checkEvidence({ ...report, projectId: "fixture" }), false);
});
