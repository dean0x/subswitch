import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { IncomingMessage, Server, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import * as check from "../../e2e/gates/gemini-live-check.js";
import { DEFAULT_PORT, userConfigPath } from "../../src/config.js";
import { GEMINI_MODELS } from "../../src/gemini-models.js";

const { checkEvidence, liveGate, LIVE_PHRASE, main } = check;
import { BOOTSTRAP_URL, cappedFetch, createLedger, emptyCounts, GENERATE_URL } from "../../e2e/gates/gemini-live-caps.js";
import { freePort, type GateIO } from "../../e2e/gates/live-check-shared.js";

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

it("asks for the seven-request session-only phrase for three models", async () => {
  const phrase = "start the Gemini live check: session only: 1 loadCodeAssist, 0 onboardUser, 0 probe calls; " +
    "2 calls per model; 7 Google requests, 32 Claude requests, 128 loopback calls, " +
    "1 MiB and 60 s per reply, 15 min session, 0 cancel runs, 0 agy runs";
  const models = ["gemini-4-hydrogen-high", "gemini-4-neon-high", "gemini-4-carbon-high"];
  const code = await main(["--live", "--session-only", "--models", models.join(","), "--evidence-root", tmpdir()], {
    env: {}, stdinIsTTY: true, stdoutIsTTY: true,
    ask: async (prompt) => { assert.ok(prompt.includes(phrase)); return phrase; },
    out: (line) => assert.fail(line),
    run: async (args) => { assert.deepEqual(args, { mode: "live", sessionOnly: true, models, evidenceRoot: tmpdir() }); return true; },
  });
  assert.equal(code, 0);
});

it("refuses session-only mode without explicit models before the prompt", async () => {
  const lines: string[] = [];
  const code = await main(["--live", "--session-only", "--evidence-root", tmpdir()], {
    env: {}, stdinIsTTY: true, stdoutIsTTY: true, ask: async () => assert.fail("Do not prompt"),
    out: (line) => lines.push(line), run: async () => assert.fail("Do not run"),
  });
  assert.equal(code, 2);
  assert.deepEqual(lines, ['{"success":false,"code":"invalid_models"}']);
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
  const four = GEMINI_MODELS.slice(0, 4);
  assert.equal(await main([...base, "--models", four.join(",")], io), 0);
  assert.deepEqual(models, four);
  for (const flags of [["--models"], ["--models", ""], ["--models", "unknown"], ["--models", `${first},${first}`],
    ["--models", `${first},`], ["--models", `${first}, ${second}`], ["--models", [...GEMINI_MODELS, first].join(",")],
    ["--models", `${first}`, "--models", `${second}`]]) {
    assert.equal(await main([...base, ...flags], { ...io, ask: async () => assert.fail("Do not prompt") }), 2);
    assert.equal(lines.at(-1), '{"success":false,"code":"invalid_models"}');
  }
});

async function scratchConfig(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "subswitch-gemini-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, SUBSWITCH_CONFIG: join(home, "gemini-check.json") };
  const port = await freePort();
  assert.notEqual(port, DEFAULT_PORT);
  const userFile = userConfigPath(env, home);
  await mkdir(dirname(userFile), { recursive: true });
  await writeFile(env.SUBSWITCH_CONFIG, JSON.stringify({ port }));
  return { home, env, port, userFile };
}

it("uses the scratch port instead of the relay port in the default user config", async (t) => {
  const { home, env, port, userFile } = await scratchConfig(t);
  await writeFile(userFile, JSON.stringify({ port: DEFAULT_PORT }));
  assert.deepEqual(check.checkUserConfig(env, home), { ok: true, value: { port } });
});

it("refuses a Gemini block in the default user config even if SUBSWITCH_CONFIG names another file", async (t) => {
  const { home, env, userFile } = await scratchConfig(t);
  for (const gemini of [{}, { enabled: false }]) {
    await writeFile(userFile, JSON.stringify({ port: DEFAULT_PORT, providers: { gemini } }));
    assert.deepEqual(check.checkUserConfig(env, home), { ok: false, error: "user_config_has_gemini_block" });
  }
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

it("records a Gemini session timeout when the transport rejects before headers", async () => {
  const [model = ""] = GEMINI_MODELS;
  const ledger = createLedger();
  const send = cappedFetch(ledger, () => ({ phase: "session", model, tools: false, deadline: performance.now() + 100 }),
    async (_url, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      await sleep(1000, undefined, { signal });
      assert.fail("The transport must abort before it returns headers");
    });
  await assert.rejects(send(GENERATE_URL, generateInit(model, 1)), { message: "reply_timeout" });
  assert.equal(ledger.failure, "reply_timeout");
});

it("cancels the body of Gemini session headers that arrive after the deadline", async () => {
  const [model = ""] = GEMINI_MODELS;
  const ledger = createLedger();
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  const send = cappedFetch(ledger, () => ({ phase: "session", model, tools: false, deadline: performance.now() + 100 }),
    async (_url, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      await sleep(1000, undefined, { signal }).catch(() => undefined);
      assert.equal(signal.aborted, true);
      return new Response(body);
    });
  await assert.rejects(send(GENERATE_URL, generateInit(model, 1)), { message: "reply_timeout" });
  assert.equal(ledger.failure, "reply_timeout");
  assert.equal(cancelled, true);
});

it("preserves a plain 503 reply in a Gemini session", async () => {
  const [model = ""] = GEMINI_MODELS;
  const ledger = createLedger();
  const send = cappedFetch(ledger, () => ({ phase: "session", model, tools: false, deadline: performance.now() + 5000 }),
    async () => new Response("Unavailable", { status: 503 }));
  const reply = await send(GENERATE_URL, generateInit(model, 1));
  assert.equal(reply.status, 503);
  assert.equal(await reply.text(), "Unavailable");
  assert.equal(ledger.failure, undefined);
});

it("stops a Gemini session on a 403 reply with RESOURCE_EXHAUSTED", async () => {
  const [model = ""] = GEMINI_MODELS;
  const ledger = createLedger();
  const send = cappedFetch(ledger, () => ({ phase: "session", model, tools: false, deadline: performance.now() + 5000 }),
    async () => Response.json({ error: { status: "RESOURCE_EXHAUSTED" } }, { status: 403 }));
  const reply = await send(GENERATE_URL, generateInit(model, 1));
  assert.equal(reply.status, 429);
  assert.equal(ledger.failure, "quota");
  assert.equal(ledger.signal.aborted, true);
});

it("states the exact caps in the live phrase", () => {
  assert.equal(LIVE_PHRASE, "start the Gemini live check: 1 loadCodeAssist, 0 onboardUser, " +
    "1 stream probe, 64 probe output tokens, no probe tools, 30 s, 1 MiB; " +
    "2 calls, 2048 output tokens with thinking per model; " +
    "10 Google requests, 32 Claude requests, 128 loopback calls, 60 s per request, 15 min session, 0 cancel runs, 0 agy runs");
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
    for (const cap of phase === "probe" ? [5000] : [5000, 1]) await (await send(GENERATE_URL, generateInit(model, cap))).text();
    assert.deepEqual(limits, phase === "probe" ? [limit] : [limit, 1]);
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

it("sends ten Google requests and refuses the eleventh even for a fresh model", async () => {
  const ledger = createLedger();
  let sent = 0;
  const transport: typeof fetch = async (input) => {
    sent++;
    return input === BOOTSTRAP_URL ? new Response(null) : usageReply(1, 0);
  };
  const [first, second, third, fourth, fifth] = GEMINI_MODELS;
  assert.ok(first && second && third && fourth && fifth);
  const send = (phase: "probe" | "session", model: string) => cappedFetch(ledger, () => ({ phase, model, tools: false,
    deadline: performance.now() + 5000 }), transport);
  const probe = send("probe", first);
  await probe(BOOTSTRAP_URL, { method: "POST", body: "{}" });
  await (await probe(GENERATE_URL, generateInit(first, 64))).text();
  for (const model of [first, second, third, fourth]) {
    for (let i = 0; i < 2; i++) await (await send("session", model)(GENERATE_URL, generateInit(model, 2048))).text();
  }
  assert.equal(sent, 10);
  await assert.rejects(send("session", fifth)(GENERATE_URL, generateInit(fifth, 2048)), { message: "cost_cap" });
  assert.equal(sent, 10);
  assert.equal(ledger.used.total, 10);
});

it("allows five Google requests and refuses the sixth in a two-model session", async () => {
  const ledger = createLedger(emptyCounts(), 2);
  const [first, second, extra] = GEMINI_MODELS;
  assert.ok(first && second && extra);
  let sent = 0;
  const send = (model: string) => cappedFetch(ledger, () => ({ phase: "session", model, tools: true,
    deadline: performance.now() + 5000 }), async (input) => {
    sent++;
    return input === BOOTSTRAP_URL ? new Response(null) : usageReply(1, 0);
  });
  await send(first)(BOOTSTRAP_URL, { method: "POST", body: "{}" });
  for (const model of [first, second]) {
    for (let i = 0; i < 2; i++) await (await send(model)(GENERATE_URL, generateInit(model, 2048))).text();
  }
  assert.equal(ledger.used.total, 5);
  await assert.rejects(send(extra)(GENERATE_URL, generateInit(extra, 2048)), { message: "cost_cap" });
  assert.equal(sent, 5);
});

it("refuses probe transport in session-only mode", async () => {
  const ledger = createLedger(emptyCounts(), 2);
  const send = cappedFetch(ledger, () => ({ phase: "probe", tools: false, deadline: performance.now() + 5000 }),
    async () => assert.fail("Do not send a probe"));
  await assert.rejects(send(BOOTSTRAP_URL, { method: "POST", body: "{}" }), { message: "cost_cap" });
  assert.equal(ledger.used.total, 0);
});

it("TP-45: reserves each dispatch and refuses the third send for a model", async () => {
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
  await (await probe(GENERATE_URL, generateInit(first, 64))).text();
  assert.equal(ledger.used.probe.generate, 1);
  assert.equal(sent, 2);
  const session = (model: string) => cappedFetch(ledger, () => ({ phase: "session", model, tools: true,
    deadline: performance.now() + 5000 }), transport);
  for (const model of [first, second]) {
    for (let i = 0; i < 2; i += 1) await (await session(model)(GENERATE_URL, generateInit(model, 2048))).text();
  }
  assert.equal(sent, 6);
  await assert.rejects(session(first)(GENERATE_URL, generateInit(first, 2048)), { message: "cost_cap" });
  assert.equal(sent, 6);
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
  for (const [url, init] of [[BOOTSTRAP_URL, { method: "POST", body: "{}" }], [GENERATE_URL, generateInit(model, 1)]] as const) {
    let sent = 0;
    const send = cappedFetch(createLedger(), () => budget, async (input) => {
      sent++;
      return input === BOOTSTRAP_URL ? new Response(null) : usageReply(1, 0);
    });
    await (await send(url, init)).text();
    await assert.rejects(send(url, init), { message: "cost_cap" });
    assert.equal(sent, 1);
  }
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
  const model = GEMINI_MODELS[0] ?? "";
  const half = 512 * 1024;
  const frame = usageFrame(1, 0);
  for (const excess of [0, 1]) {
    const ledger = createLedger();
    const send = cappedFetch(ledger, () => ({ phase: "probe", model, tools: false, deadline: performance.now() + 5000 }),
      async (url) => url === BOOTSTRAP_URL ? new Response(new Uint8Array(half)) : new Response(frame + " ".repeat(half - frame.length + excess)));
    assert.equal((await (await send(BOOTSTRAP_URL, { method: "POST", body: "{}" })).arrayBuffer()).byteLength, half);
    const response = await send(GENERATE_URL, generateInit(model, 64));
    if (excess === 0) assert.equal((await response.arrayBuffer()).byteLength, half);
    else {
      await assert.rejects(response.arrayBuffer(), { message: "cost_cap" });
      assert.equal(ledger.failure, "cost_cap");
    }
  }
});

function requestHandler(handle: (req: IncomingMessage, res: ServerResponse, maxTokens?: number) => void) {
  return (path: string, method = "POST", maxTokens?: number) => {
    const socket = new Socket();
    const req = new IncomingMessage(socket);
    req.url = path;
    req.method = method;
    req.push(null);
    const res = new ServerResponse(req);
    handle(req, res, maxTokens);
    assert.ok(res.writableEnded);
    res.emit("close");
    socket.destroy();
    return res.statusCode;
  };
}

function fakeClaude(mode: "dry-run" | "live", session: boolean) {
  const ledger = createLedger();
  const calls: string[] = [];
  const forward = check.cappedClaude((req, res) => {
    calls.push(req.url ?? "");
    res.writeHead(200).end();
  }, mode, ledger, () => session);
  const send = requestHandler((req, res, maxTokens) => forward(req, res, {
    kind: "complete", bytes: Buffer.from(JSON.stringify({ max_tokens: maxTokens })),
  }));
  return { send, calls, ledger };
}

it("allows Claude output limits 1 and 2048 and refuses request 33", () => {
  const { send, calls, ledger } = fakeClaude("live", true);
  assert.equal(send("/v1/messages/count_tokens"), 200);
  for (let call = 2; call <= 32; call++) {
    assert.equal(send("/v1/messages", "POST", call === 32 ? 2048 : 1), 200, `request ${call}`);
  }
  assert.equal(calls.length, 32);
  assert.equal(send("/v1/messages/count_tokens"), 400);
  assert.equal(calls.length, 32);
  assert.equal(ledger.failure, "cost_cap");
});

for (const [name, mode, session, path, method, tokens] of [
  ["zero tokens", "live", true, "/v1/messages", "POST", 0],
  ["2049 tokens", "live", true, "/v1/messages", "POST", 2049],
  ["a wrong path", "live", true, "/v1/complete", "POST", 1],
  ["a wrong method", "live", true, "/v1/messages/count_tokens", "GET", undefined],
  ["dry mode", "dry-run", true, "/v1/messages", "POST", 1],
  ["probe phase", "live", false, "/v1/messages", "POST", 1],
] as const) {
  it(`refuses a Claude send with ${name}`, () => {
    const { send, calls, ledger } = fakeClaude(mode, session);
    assert.equal(send(path, method, tokens), 400);
    assert.deepEqual(calls, []);
    assert.equal(ledger.failure, "cost_cap");
  });
}

it("allows the 128th loopback call and refuses the 129th", (t) => {
  const ledger = createLedger();
  let calls = 0;
  const server = new Server((_req, res) => { calls++; res.writeHead(200).end(); });
  const inbound = check.watchInbound(server, ledger);
  assert.ok(inbound);
  const send = requestHandler((req, res) => { server.emit("request", req, res); });
  assert.equal(send("/v1/models"), 400);
  assert.equal(send("/v1/messages", "GET"), 400);
  assert.equal(calls, 0);
  assert.equal(send("/v1/messages"), 200);
  const stop = new AbortController();
  t.after(() => stop.abort());
  void inbound.wait(stop.signal);
  assert.equal(send("/v1/messages"), 400);
  const path = "/__subswitch/action/10000000-1000-1000-1000-100000000000/ingress/v1/messages";
  for (let call = 2; call <= 128; call++) assert.equal(send(path), 200, `request ${call}`);
  assert.equal(calls, 128);
  assert.equal(send(path), 400);
  assert.equal(calls, 128);
  assert.equal(ledger.failure, "cost_cap");
});

const [wireModel = "", otherWireModel = ""] = GEMINI_MODELS;
for (const [name, model, tools, error] of [
  ["a model mismatch", otherWireModel, undefined, "broken_cap"], ["probe tools", wireModel, [], "cost_cap"],
] as const) {
  it(`refuses ${name} in the wire body before transport`, async () => {
    let calls = 0;
    const send = cappedFetch(createLedger(), () => ({ phase: "probe", model: wireModel, tools: false, deadline: performance.now() + 5000 }),
      async () => { calls++; return usageReply(1, 0); });
    await assert.rejects(send(GENERATE_URL, { method: "POST", body: JSON.stringify({ model,
      request: { tools, generationConfig: { maxOutputTokens: 1 } } }) }), { message: error });
    assert.equal(calls, 0);
  });
}

it("TP-46: accepts fixed evidence only", async () => {
  const row = { model: GEMINI_MODELS[0], dispatches: 0, outputTokens: 0, toolRoundTrip: false, errorReplies: 0, statusClasses: [],
    pass: false, outcome: "check_failed" };
  const report = { success: false, failure: "probe_failed", caps: emptyCounts(), probes: [], models: [row], cleanupOk: true,
    group: { outcome: "check_failed", bootstrapDispatches: 0, session: "not_started" } };
  assert.equal(checkEvidence(report), true);
  for (const text of ["a free text message", "/fixture/record.json", "fixture@example.invalid", "Bearer fixture.value", "fixture-project-001"]) {
    assert.equal(checkEvidence({ ...report, failure: text }), false);
    assert.equal(checkEvidence({ ...report, models: [{ ...row, model: text }] }), false);
    assert.equal(checkEvidence({ ...report, probes: [{ name: "stream", status: text, ok: false }] }), false);
    assert.equal(checkEvidence({ ...report, caps: { ...report.caps, session: { [text]: { generate: 1, output: 1 } } } }), false);
  }
  assert.equal(checkEvidence({ ...report, projectId: "fixture" }), false);
});
