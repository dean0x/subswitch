/**
 * The Kimi live check: its live gate, its caps, its run rules, its user config check and
 * its evidence check. No test here starts a live probe, reads a real home or sign-in file,
 * or sends a request off the loopback host. Every Kimi value is fabricated.
 */
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, relative } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { actionsDirectory, freePort } from "../../e2e/gates/live-check-shared.js";
import { DEFAULT_PORT, loadConfig, userConfigPath } from "../../src/config.js";
import { KIMI_REGION_TABLE } from "../../src/kimi-constants.js";
import { KIMI_MODELS } from "../../src/kimi-models.js";
import { actionControlPath } from "../../src/routing/action-control.js";
import * as gate from "../../e2e/gates/kimi-live-check.js";
import {
  CAP_LIMITS, COOLDOWN_MS, CapLedger, KIMI_MESSAGES_URL, KIMI_TOKEN_URL, LIVE_PHRASE, MAX_BODY_BYTES, PROBE_MODEL,
  cappedClaudeForwarder, cappedKimiFetch, checkEvidence, checkUserConfig, emptyCounts, liveGate, main, parseArguments,
  reserveDispatch, verdict, type Counts, type Evidence, type Exercise, type GateIO, type DispatchKind, type LiveArguments,
} from "../../e2e/gates/kimi-live-check.js";
import { nativeProcess } from "../../e2e/gates/native-process.js";
import { buildKimiRequest } from "../../src/kimi-request.js";
import { CLIENT_TOOLS, toolCall } from "../fixtures/tool-search.js";
import { cliChildFolders } from "../helpers/cli-child.js";

const ROOT = "/fabricated/evidence";

const gateIO = (overrides: Partial<GateIO> = {}, answer: { readonly line: string | undefined } = { line: LIVE_PHRASE }) => {
  const asked: string[] = [];
  const io: GateIO = {
    env: {}, stdinIsTTY: true, stdoutIsTTY: true,
    ask: async (prompt) => { asked.push(prompt); return answer.line; },
    ...overrides,
  };
  return { asked, io };
};

/** Run main with a recording check in place of the real one. */
const runMain = async (args: readonly string[], overrides: Partial<GateIO> = {}, answer: { readonly line: string | undefined } = { line: LIVE_PHRASE }) => {
  const { asked, io } = gateIO(overrides, answer);
  const runs: LiveArguments[] = [];
  const lines: string[] = [];
  const code = await main(args, { ...io, out: (line) => lines.push(line), run: async (parsed) => { runs.push(parsed); return true; } });
  return { code, runs, asked, lines };
};

describe("Kimi live check: the live gate", () => {
  it("pins the cap phrase to each cap value", () => {
    assert.equal(LIVE_PHRASE,
      "start the Kimi live check: 18 Kimi attempts, 4608 tokens, 256 tokens per request, 8 Claude requests, 1 refresh");
  });

  it("refuses under CI before it asks for the phrase", async () => {
    const { asked, io } = gateIO({ env: { CI: "true" } });
    assert.deepEqual(await liveGate(io), { ok: false, error: "ci" });
    assert.deepEqual(asked, []);
  });

  it("refuses without a TTY on stdin", async () => {
    const { asked, io } = gateIO({ stdinIsTTY: false });
    assert.deepEqual(await liveGate(io), { ok: false, error: "no_tty" });
    assert.deepEqual(asked, []);
  });

  it("refuses without a TTY on stdout", async () => {
    const { asked, io } = gateIO({ stdoutIsTTY: false });
    assert.deepEqual(await liveGate(io), { ok: false, error: "no_tty" });
    assert.deepEqual(asked, []);
  });

  for (const answer of ["yes", LIVE_PHRASE.replace("18", "19"), `${LIVE_PHRASE} now`, "", undefined]) {
    it(`refuses an answer that is not the phrase: ${JSON.stringify(answer)}`, async () => {
      const { io } = gateIO({}, { line: answer });
      assert.deepEqual(await liveGate(io), { ok: false, error: "phrase_mismatch" });
    });
  }

  it("accepts the exact phrase with a TTY on stdin and stdout", async () => {
    const { asked, io } = gateIO({}, { line: `${LIVE_PHRASE}\n` });
    assert.deepEqual(await liveGate(io), { ok: true, value: undefined });
    assert.equal(asked.length, 1);
    assert.ok(asked[0]?.includes(LIVE_PHRASE), "the prompt shows the phrase");
  });
});

describe("Kimi live check: the entry", () => {
  it("keeps the live cooldown at 75 seconds", () => {
    assert.equal(COOLDOWN_MS, 75_000);
  });

  it("runs the live check only after the gate passes", async () => {
    const refused = await runMain(["--live", "--evidence-root", ROOT], { stdinIsTTY: false });
    assert.equal(refused.code, 2);
    assert.deepEqual(refused.runs, []);
    assert.deepEqual(refused.lines, [JSON.stringify({ success: false, code: "no_tty" })]);

    const passed = await runMain(["--live", "--evidence-root", ROOT]);
    assert.equal(passed.code, 0);
    assert.deepEqual(passed.runs, [{ mode: "live", evidenceRoot: ROOT, model: "kimi-for-coding" }]);
  });

  it("passes the dry-run arguments through without the live gate", async () => {
    const dry = await runMain(["--evidence-root", ROOT, "--dry-run"], { env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false });
    assert.equal(dry.code, 0);
    assert.deepEqual(dry.asked, [], "the dry run does not ask for the phrase");
    assert.deepEqual(dry.runs, [{ mode: "dry-run", evidenceRoot: ROOT, model: "kimi-for-coding" }]);
  });

  const models = ["kimi-for-coding", "k3.1-pro", "k3.1-pro-highspeed"] as const;

  it("restricts the gate models to the three exact catalog IDs", () => {
    assert.deepEqual(gate.KIMI_PROBE_MODELS, models);
    assert.ok(models.every((model) => KIMI_MODELS.some(({ id }) => id === model)));
  });

  for (const model of models) {
    it(`prompts for the exact phrase for ${model}`, async () => {
      const args = ["--live", "--evidence-root", ROOT, "--model", model];
      const phrase = model === "kimi-for-coding" ? LIVE_PHRASE :
        `start the Kimi live check on ${model}: 18 Kimi attempts, 8 Claude requests, 1 refresh, 1 MiB and 180 s per reply, 15 min session`;
      const result = await runMain(args, {}, { line: phrase });
      assert.equal(result.code, 0);
      assert.deepEqual(result.runs, [{ mode: "live", evidenceRoot: ROOT, model }]);
      assert.equal(result.asked[0]?.split("\n")[1]?.trim(), phrase);
      const refused = await runMain(args, {}, { line: model === "kimi-for-coding" ? "yes" : LIVE_PHRASE });
      assert.equal(refused.code, 2);
      assert.deepEqual(refused.runs, []);
      assert.deepEqual(refused.lines, [JSON.stringify({ success: false, code: "phrase_mismatch" })]);
    });
  }

  for (const modelArgs of [["--model"], ["--model", "k3"], ["--model", "kimi:k3.1-pro"],
    ["--model", "k3.1-pro", "--model", "k3.1-pro"]]) {
    it(`refuses model options ${JSON.stringify(modelArgs)} before the gate`, async () => {
      const result = await runMain(["--live", "--evidence-root", ROOT, ...modelArgs]);
      assert.equal(result.code, 2);
      assert.deepEqual(result.lines, [JSON.stringify({ success: false, code: "invalid_model" })]);
      assert.deepEqual(result.asked, []);
      assert.deepEqual(result.runs, []);
    });
  }

  for (const args of [[], ["--live"], ["--live", "--evidence-root"], ["--live", "--dry-run", "--evidence-root", ROOT],
    ["--live", "--evidence-root", ROOT, "--extra"], ["--live", "--evidence-root", "relative/evidence"],
    ["--live", "--evidence-root", "/fabricated/../evidence"], ["--live", "--evidence-root", "/fabricated/.kimi-code/evidence"],
    ["--live", "--evidence-root", "/fabricated/.claude"], ["--live", "--evidence-root", "/fabricated/evi\ndence"],
    ["--live", "--evidence-root", "--dry-run"]]) {
    it(`refuses the arguments ${JSON.stringify(args)} before the gate`, async () => {
      assert.equal(parseArguments(args), undefined);
      const result = await runMain(args);
      assert.equal(result.code, 2);
      assert.deepEqual(result.runs, []);
      assert.deepEqual(result.asked, []);
    });
  }
});

describe("Kimi live check: the caps", () => {
  it("pins the caps and the hard-coded Kimi URLs", () => {
    assert.deepEqual(CAP_LIMITS, { kimi: 18, kimiTokens: 4608, claude: 8, refresh: 1, loopback: 32 });
    assert.equal(MAX_BODY_BYTES, 4 * 1024 * 1024);
    assert.equal(KIMI_MESSAGES_URL, "https://api.kimi.ai/coding/v1/messages?beta=true");
    assert.equal(KIMI_TOKEN_URL, "https://auth.kimi.ai/api/oauth/token");
  });

  it("reserves one Kimi attempt and its token cap, and does not change the input counts", () => {
    const before = emptyCounts();
    assert.deepEqual(reserveDispatch(before, "kimi", 256), { ok: true, value: { ...emptyCounts(), kimi: 1, kimiTokens: 256 } });
    assert.deepEqual(before, emptyCounts());
  });

  it("admits the last Kimi attempt at the token cap and refuses the next one", () => {
    const last = reserveDispatch({ ...emptyCounts(), kimi: 17, kimiTokens: 4352 }, "kimi", 256);
    assert.deepEqual(last, { ok: true, value: { ...emptyCounts(), kimi: 18, kimiTokens: 4608 } });
    assert.deepEqual(reserveDispatch({ ...emptyCounts(), kimi: 1, kimiTokens: 4608 }, "kimi", 1), { ok: false, error: "cost_cap" });
  });

  const full: ReadonlyArray<readonly [DispatchKind, Counts]> = [
    ["kimi", { ...emptyCounts(), kimi: 18, kimiTokens: 18 }],
    ["claude", { ...emptyCounts(), claude: 8 }],
    ["claude_count", { ...emptyCounts(), claude: 8 }],
    ["refresh", { ...emptyCounts(), refresh: 1 }],
    ["loopback", { ...emptyCounts(), loopback: 32 }],
  ];
  for (const [kind, counts] of full) {
    it(`refuses a ${kind} dispatch past its cap with cost_cap`, () => {
      assert.deepEqual(reserveDispatch(counts, kind, 1), { ok: false, error: "cost_cap" });
    });
  }

  for (const cap of [0, -1, 257, 1.5, Number.NaN, Number.POSITIVE_INFINITY, undefined, "256"]) {
    it(`refuses the per-request output cap ${String(cap)} with request_cap`, () => {
      assert.deepEqual(reserveDispatch(emptyCounts(), "kimi", cap), { ok: false, error: "request_cap" });
      assert.deepEqual(reserveDispatch(emptyCounts(), "claude", cap), { ok: false, error: "request_cap" });
    });
  }

  it("needs no output cap for a token request, a count_tokens request or a loopback call", () => {
    for (const kind of ["refresh", "claude_count", "loopback"] as const) {
      assert.equal(reserveDispatch(emptyCounts(), kind, undefined).ok, true, kind);
    }
  });

  for (const counts of [{ kimi: -1 }, { kimi: 1.5 }, { kimi: Number.NaN }, { kimi: 19 }, { kimiTokens: 4609 }, { loopback: 33 }]) {
    it(`refuses a bad counter ${JSON.stringify(counts)} with broken_cap`, () => {
      assert.deepEqual(reserveDispatch({ ...emptyCounts(), ...counts }, "loopback"), { ok: false, error: "broken_cap" });
    });
  }
});

describe("Kimi live check: the capped Kimi fetch", () => {
  const body = (extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ model: PROBE_MODEL, max_tokens: 256, stream: true, messages: [{ role: "user", content: "hi" }], ...extra });
  const recorder = (reply: () => Promise<Response> = async () => new Response("{}", { status: 200 })) => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const transport: typeof fetch = async (input, init) => { calls.push({ url: String(input), init }); return reply(); };
    return { calls, transport };
  };
  // No redirect value here: the capped fetch sets it, so the check below proves the override.
  const post = (text: string | URLSearchParams): RequestInit =>
    ({ method: "POST", headers: { authorization: "Bearer fabricated-kimi-access" }, body: text });

  it("reserves before it sends, and keeps the reservation when the send fails", async () => {
    const ledger = new CapLedger();
    const { calls, transport } = recorder(async () => { throw new TypeError("fabricated transport failure"); });
    await assert.rejects(cappedKimiFetch(ledger, transport)(KIMI_MESSAGES_URL, post(body())), /fabricated transport failure/);
    assert.deepEqual(ledger.counts, { ...emptyCounts(), kimi: 1, kimiTokens: 256 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.init?.redirect, "error");
  });

  it("refuses past the attempt cap with cost_cap, sends nothing and stops the check", async () => {
    const ledger = new CapLedger();
    ledger.counts = { ...emptyCounts(), kimi: 18, kimiTokens: 18 * 256 };
    const { calls, transport } = recorder();
    await assert.rejects(cappedKimiFetch(ledger, transport)(KIMI_MESSAGES_URL, post(body())), { message: "cost_cap" });
    assert.equal(calls.length, 0);
    assert.equal(ledger.failure, "dispatch_refused");
    assert.equal(ledger.stop.signal.aborted, true);
    assert.deepEqual(ledger.refusals, ["cost_cap"]);
  });

  it("refuses a bad counter with broken_cap and sends nothing", async () => {
    const ledger = new CapLedger();
    ledger.counts = { ...emptyCounts(), kimi: -1 };
    const { calls, transport } = recorder();
    await assert.rejects(cappedKimiFetch(ledger, transport)(KIMI_MESSAGES_URL, post(body())), { message: "broken_cap" });
    assert.equal(calls.length, 0);
  });

  for (const url of ["https://api.kimi.com/coding/v1/messages?beta=true", "https://api.kimi.ai/coding/v1/messages",
    "https://api.kimi.ai:444/coding/v1/messages?beta=true", "http://api.kimi.ai/coding/v1/messages?beta=true",
    "https://user@api.kimi.ai/coding/v1/messages?beta=true", `${KIMI_TOKEN_URL}?extra=1`, "https://auth.kimi.com/api/oauth/token",
    "https://api.anthropic.com/v1/messages", "http://127.0.0.1:9/coding/v1/messages?beta=true"]) {
    it(`refuses the destination ${url} before it sends`, async () => {
      const ledger = new CapLedger();
      const { calls, transport } = recorder();
      await assert.rejects(cappedKimiFetch(ledger, transport)(url, post(body())), { message: "unknown_destination" });
      assert.equal(calls.length, 0);
      assert.deepEqual(ledger.counts, emptyCounts());
    });
  }

  it("accepts the body that the Kimi route builds from the new forms of Claude Code", async () => {
    const ledger = new CapLedger();
    ledger.phase = "session";
    const { calls, transport } = recorder();
    const { body: sent } = buildKimiRequest({ model: PROBE_MODEL, max_tokens: 256, tools: CLIENT_TOOLS,
      thinking: { type: "adaptive", display: "omitted" }, messages: [
        { role: "user", content: "read the file" }, { role: "system", content: "note" },
        { role: "assistant", content: [toolCall("toolu_read", "Read")] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: "fixture output" }] },
        { role: "system", content: [{ type: "text", text: "late note" }] },
      ] }, { model: PROBE_MODEL, getThinking: () => undefined });
    assert.doesNotMatch(JSON.stringify(sent), /DeferredToolPlaceholder|"system"|display/);
    const reply = await cappedKimiFetch(ledger, transport, "fixture output")(KIMI_MESSAGES_URL, post(JSON.stringify(sent)));
    assert.equal(reply.status, 200);
    assert.equal(calls.length, 1);
    assert.deepEqual(ledger.refusals, []);
  });

  it("refuses a GET to the Kimi URL", async () => {
    const ledger = new CapLedger();
    const { calls, transport } = recorder();
    await assert.rejects(cappedKimiFetch(ledger, transport)(KIMI_MESSAGES_URL, { method: "GET" }), { message: "unknown_destination" });
    assert.equal(calls.length, 0);
  });

  it("refuses the default body when a different model is selected", async () => {
    const ledger = new CapLedger();
    const { calls, transport } = recorder();
    const send = cappedKimiFetch(ledger, transport, undefined, { model: "k3.1-pro" });
    assert.equal((await send(KIMI_MESSAGES_URL, post(body({ model: "k3.1-pro" })))).status, 200);
    await assert.rejects(send(KIMI_MESSAGES_URL, post(body())), { message: "unexpected_model" });
    assert.equal(calls.length, 1);
  });

  it("records a reply timeout when the transport rejects before headers", async () => {
    const ledger = new CapLedger();
    const send = cappedKimiFetch(ledger, async (_url, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      await sleep(1000, undefined, { signal });
      assert.fail("The transport must abort before it returns headers");
    }, undefined, { timeoutMs: 30 });
    await assert.rejects(send(KIMI_MESSAGES_URL, post(body())), { message: "reply_timeout" });
    assert.deepEqual(ledger.refusals, ["reply_timeout"]);
  });

  const replyBytes = 1024 * 1024;
  for (const variant of ["exact", "over", "stall"] as const) {
    it(`checks the Kimi reply cutoff: ${variant}`, async () => {
      let cancelled = false;
      const upstream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(replyBytes));
          if (variant === "over") controller.enqueue(new Uint8Array(1));
          if (variant === "exact") controller.close();
        },
        cancel() { cancelled = true; },
      });
      const ledger = new CapLedger();
      const { transport } = recorder(async () => new Response(upstream));
      const send = cappedKimiFetch(ledger, transport, undefined, variant === "stall" ? { timeoutMs: 30 } : undefined);
      const reply = await send(KIMI_MESSAGES_URL, post(body()));
      if (variant === "exact") assert.equal((await reply.arrayBuffer()).byteLength, replyBytes);
      else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const guard = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("test_timeout")), 500); });
        try {
          await assert.rejects(Promise.race([reply.arrayBuffer(), guard]),
            { message: variant === "over" ? "cost_cap" : "reply_timeout" });
        } finally {
          clearTimeout(timer);
        }
      }
      assert.equal(cancelled, variant !== "exact");
      assert.deepEqual(ledger.refusals, variant === "exact" ? [] : [variant === "over" ? "cost_cap" : "reply_timeout"]);
    });
  }

  const refusedBodies: ReadonlyArray<readonly [string, string, string]> = [
    ["a body over 4 MiB", body({ padding: "x".repeat(MAX_BODY_BYTES) }), "invalid_body"],
    ["a body that is not JSON", "not json", "invalid_body"],
    ["an output cap over 256", body({ max_tokens: 257 }), "request_cap"],
    ["no output cap", body({ max_tokens: undefined }), "request_cap"],
    ["a model other than the probe model", body({ model: "k3" }), "unexpected_model"],
  ];
  for (const [name, text, code] of refusedBodies) {
    it(`refuses ${name} with ${code} and sends nothing`, async () => {
      const ledger = new CapLedger();
      const { calls, transport } = recorder();
      await assert.rejects(cappedKimiFetch(ledger, transport)(KIMI_MESSAGES_URL, post(text)), { message: code });
      assert.equal(calls.length, 0);
    });
  }

  const sessionRead = '1\t{"name":"probe-this-run"}';
  for (const [phase, content] of [["probe", "blue"], ["session", sessionRead]] as const) {
    it(`forwards the exact ${phase} result and nothing from the other phase`, async () => {
      const ledger = new CapLedger();
      ledger.phase = phase;
      const { calls, transport } = recorder();
      const send = cappedKimiFetch(ledger, transport, sessionRead);
      const result = (value: string) => body({ messages: [{ role: "user", content: [{
        type: "tool_result", tool_use_id: "toolu_fixture", content: value,
      }] }] });
      assert.equal((await send(KIMI_MESSAGES_URL, post(result(content)))).status, 200);
      assert.equal(ledger.dispatches[0]?.toolResult, true);
      await assert.rejects(send(KIMI_MESSAGES_URL, post(result(phase === "probe" ? sessionRead : "blue"))),
        { message: "broken_cap" });
      assert.equal(calls.length, 1);
      assert.deepEqual(ledger.refusals, ["broken_cap"]);
    });
  }

  it("admits one token request and refuses a second one", async () => {
    const ledger = new CapLedger();
    const { calls, transport } = recorder();
    const grant = () => post(new URLSearchParams({ grant_type: "refresh_token", refresh_token: "fabricated-kimi-refresh" }));
    assert.equal((await cappedKimiFetch(ledger, transport)(KIMI_TOKEN_URL, grant())).status, 200);
    // The Kimi sign-in manager reads a TypeError with this cause code as "the request did not
    // leave", so a refused renewal leaves no recovery state in the Kimi home.
    await assert.rejects(cappedKimiFetch(ledger, transport)(KIMI_TOKEN_URL, grant()),
      (error: unknown) => error instanceof TypeError && error.message === "cost_cap" &&
        (error.cause as { code?: unknown } | undefined)?.code === "ECONNREFUSED");
    assert.equal(calls.length, 1);
    assert.equal(ledger.counts.refresh, 1);
  });
});

describe("Kimi live check: the capped Claude forwarder", () => {
  /** A loopback server whose handler reads the body and calls the capped forwarder, as the proxy does. */
  const serve = async (t: TestContext, ledger: CapLedger) => {
    const forwarded: string[] = [];
    const forward = cappedClaudeForwarder(ledger, (req, res) => {
      forwarded.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => forward(req, res, { kind: "complete", bytes: Buffer.concat(chunks) }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;
    const send = async (path: string, body?: unknown, method = "POST"): Promise<number> =>
      (await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })).status;
    return { forwarded, send };
  };

  it("forwards a Messages request with an output cap of 256 or less, and a count_tokens request", async (t) => {
    const ledger = new CapLedger();
    const { forwarded, send } = await serve(t, ledger);
    assert.equal(await send("/v1/messages", { model: "claude-fixture", max_tokens: 256 }), 200);
    assert.equal(await send("/v1/messages/count_tokens", { model: "claude-fixture" }), 200);
    assert.deepEqual(forwarded, ["/v1/messages", "/v1/messages/count_tokens"]);
    assert.deepEqual(ledger.counts, { ...emptyCounts(), claude: 2 });
  });

  const refused: ReadonlyArray<readonly [string, string, unknown, string, string]> = [
    ["an output cap over 256", "/v1/messages", { max_tokens: 257 }, "POST", "request_cap"],
    ["no output cap", "/v1/messages", { model: "claude-fixture" }, "POST", "request_cap"],
    ["another path", "/v1/complete", { max_tokens: 1 }, "POST", "unexpected_request"],
    ["another method", "/v1/models", undefined, "GET", "unexpected_request"],
  ];
  for (const [name, path, body, method, code] of refused) {
    it(`refuses ${name} with ${code} and forwards nothing`, async (t) => {
      const ledger = new CapLedger();
      const { forwarded, send } = await serve(t, ledger);
      assert.equal(await send(path, body, method), 400);
      assert.deepEqual(forwarded, []);
      assert.deepEqual(ledger.refusals, [code]);
    });
  }

  it("refuses the ninth Claude request with cost_cap and forwards nothing", async (t) => {
    const ledger = new CapLedger();
    ledger.counts = { ...emptyCounts(), claude: 8 };
    const { forwarded, send } = await serve(t, ledger);
    assert.equal(await send("/v1/messages", { max_tokens: 1 }), 400);
    assert.deepEqual(forwarded, []);
    assert.deepEqual(ledger.refusals, ["cost_cap"]);
  });
});

describe("Kimi live check: the run rules", () => {
  const passing = (): Exercise => ({
    probes: [], renewal: { expected: false, tokenPosts: 0, status: "none", storeChanged: false },
    session: { actionStarted: true, outcome: "complete", requests: 1, errorReplies: 0 },
    control: { published: true, removed: true }, cleanupOk: true,
  });
  /** A ledger with one Kimi request of the session that got a 2xx. */
  const sessionLedger = (): CapLedger => {
    const ledger = new CapLedger();
    ledger.phase = "session";
    ledger.record("kimi", false).status = "2xx";
    return ledger;
  };

  it("passes a run whose rules all hold", () => {
    assert.equal(verdict(passing(), sessionLedger()), undefined);
  });

  it("fails a run in which no Claude Code request came through the action ingress", () => {
    const run = passing();
    assert.equal(verdict({ ...run, session: { ...run.session, requests: 0 } }, sessionLedger()), "no_session_requests");
  });

  it("fails a run in which no Kimi request of the session got a 2xx", () => {
    const ledger = new CapLedger();
    ledger.record("kimi", false).status = "2xx";
    ledger.phase = "session";
    ledger.record("kimi", false).status = "4xx";
    assert.equal(verdict(passing(), ledger), "no_kimi_session_dispatch");
  });

  const broken: ReadonlyArray<readonly [string, Partial<Exercise>, string]> = [
    ["a cancelled action", { session: { actionStarted: true, outcome: "cancel", requests: 1, errorReplies: 0 } }, "action_not_completed"],
    ["an error reply to the client", { session: { actionStarted: true, outcome: "complete", requests: 2, errorReplies: 1 } }, "session_error_reply"],
    ["a due sign-in without a renewal", { renewal: { expected: true, tokenPosts: 0, status: "none", storeChanged: false } }, "renewal_missing"],
    ["a refused renewal", { renewal: { expected: false, tokenPosts: 1, status: "4xx", storeChanged: false } }, "renewal_failed"],
    ["a renewal that did not change the file", { renewal: { expected: false, tokenPosts: 1, status: "2xx", storeChanged: false } }, "renewal_failed"],
    ["a control file left in place", { cleanupOk: false }, "cleanup_failed"],
  ];
  for (const [name, change, code] of broken) {
    it(`fails ${name} with ${code}`, () => {
      assert.equal(verdict({ ...passing(), ...change }, sessionLedger()), code);
    });
  }

  it("keeps the first failure of the run", () => {
    const ledger = sessionLedger();
    ledger.fail("probe_failed");
    ledger.fail("session_timeout");
    assert.equal(verdict(passing(), ledger), "probe_failed");
  });
});

describe("Kimi live check: the user config", () => {
  const HOME = "/fabricated-home";
  const loaded = (text: string) => loadConfig({
    env: { HOME }, homeDir: HOME, cwd: "/fabricated-project", allowProjectPort: false,
    readFile: (path) => {
      if (path === `${HOME}/.config/subswitch/config.json`) return text;
      throw Object.assign(new Error("absent"), { code: "ENOENT" });
    },
  });

  it("refuses a user config with a providers.kimi block", () => {
    for (const kimi of [{}, { enabled: false }]) {
      assert.deepEqual(checkUserConfig(loaded(JSON.stringify({ providers: { kimi } }))), { ok: false, error: "user_config_has_kimi_block" });
    }
  });

  it("takes the port from a user config without the block", () => {
    assert.deepEqual(checkUserConfig(loaded(JSON.stringify({ port: 4999 }))), {
      ok: true, value: { port: 4999, configPath: `${HOME}/.config/subswitch/config.json` },
    });
  });

  it("refuses a user config that does not load", () => {
    assert.deepEqual(checkUserConfig(loaded("{ not json")), { ok: false, error: "user_config_invalid" });
  });

  async function scratchConfig(t: TestContext) {
    const folders = await cliChildFolders();
    const { home, configHome, configFile } = folders;
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = { HOME: home, XDG_CONFIG_HOME: configHome, TMPDIR: home, SUBSWITCH_CONFIG: configFile };
    const port = await freePort();
    assert.notEqual(port, DEFAULT_PORT);
    const userFile = userConfigPath(env);
    await mkdir(dirname(userFile), { recursive: true });
    await writeFile(env.SUBSWITCH_CONFIG, JSON.stringify({ port }));
    return { folders, env, port, userFile };
  }

  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

  it("binds the scratch port only when an explicit config exists and neither config has a Kimi block", async (t) => {
    const { folders: { home }, env, port, userFile } = await scratchConfig(t);
    const signIn = join(home, ".kimi-code", "credentials", KIMI_REGION_TABLE.global.credentialFile);
    await mkdir(dirname(signIn), { recursive: true });
    await writeFile(signIn, "");
    for (const [key, value] of Object.entries(env)) {
      const original = process.env[key];
      t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
      process.env[key] = value;
    }
    t.mock.method(process, "cwd", () => repoRoot);
    const ports: unknown[] = [];
    // Refuse at the listen boundary. The check never binds or starts the probe.
    t.mock.method(Server.prototype, "listen", function (this: Server, ...args: unknown[]) {
      ports.push(args[0]);
      this.emit("error", new Error("test bind refused"));
      return this;
    });
    const runSetup = async (label: string): Promise<string> => {
      const evidenceRoot = join(home, label);
      await mkdir(evidenceRoot, { mode: 0o700 });
      const lines: string[] = [];
      assert.equal(await gate.runCheck({ mode: "live", model: PROBE_MODEL, evidenceRoot }, (line) => lines.push(line)), false);
      return lines.at(-1) ?? "";
    };
    await t.test("uses the scratch port", async () => {
      await writeFile(userFile, JSON.stringify({ port: DEFAULT_PORT }));
      assert.match(await runSetup("plain"), /"failure":"listen_failed"/);
      assert.deepEqual(ports, [port]);
    });
    await t.test("refuses a Kimi block in the default user config", async () => {
      await writeFile(userFile, JSON.stringify({ port: DEFAULT_PORT, providers: { kimi: {} } }));
      assert.equal(await runSetup("default-block"), '{"success":false,"code":"user_config_has_kimi_block"}');
    });
    await t.test("refuses a Kimi block in the scratch config", async () => {
      await writeFile(userFile, JSON.stringify({ port: DEFAULT_PORT }));
      await writeFile(env.SUBSWITCH_CONFIG, JSON.stringify({ port, providers: { kimi: {} } }));
      assert.equal(await runSetup("scratch-block"), '{"success":false,"code":"user_config_has_kimi_block"}');
    });
    await t.test("refuses when SUBSWITCH_CONFIG is not set", async () => {
      delete process.env["SUBSWITCH_CONFIG"];
      assert.equal(await runSetup("missing"), '{"success":false,"code":"scratch_config_required"}');
    });
    assert.deepEqual(ports, [port]);
  });

  it("selects the printed scratch config in a shell without SUBSWITCH_CONFIG", async (t) => {
    const { folders: { home, configHome }, port, userFile } = await scratchConfig(t);
    const configPath = join(home, "owner's scratch config.json");
    await writeFile(configPath, JSON.stringify({ port }));
    await writeFile(userFile, JSON.stringify({ port: DEFAULT_PORT }));
    const directory = actionsDirectory(home);
    const selected = actionControlPath(port, directory);
    // Use distinct local refusals. Neither path starts an action or makes a request.
    await mkdir(actionControlPath(DEFAULT_PORT, directory), { recursive: true });
    await mkdir(dirname(selected), { recursive: true });
    await writeFile(selected, "{}", { mode: 0o600 });
    const command = gate.renderLiveCommand(home, relative(repoRoot, configPath), PROBE_MODEL);
    const result = await nativeProcess("/bin/sh", ["-c", command],
      { cwd: home, env: { HOME: home, XDG_CONFIG_HOME: configHome, TMPDIR: home, PATH: home }, timeoutMs: 5000 });
    assert.equal(result.code, 1, result.stderr);
    assert.equal(result.stderr.trim(), "subswitch: invalid_action_control_file");
  });
});

describe("Kimi live check: the evidence", () => {
  const sample = (): Evidence => ({
    schemaVersion: 1, mode: "dry-run", model: "kimi-for-coding", success: true, failure: null, durationMs: 1200, cooldownMs: 75_000,
    caps: { limits: CAP_LIMITS, used: { ...emptyCounts(), kimi: 6, kimiTokens: 1536, refresh: 1, loopback: 9 } },
    refusals: [], probes: [{ name: "stream", status: "2xx", ok: true }, { name: "cancel", status: "2xx", ok: true }],
    renewal: { expected: true, tokenPosts: 1, status: "2xx", storeChanged: true },
    session: { actionStarted: true, outcome: "complete", requests: 1, errorReplies: 0, kimiDispatches: 1, claudeDispatches: 0,
      switchObserved: false, toolRoundTrip: false },
    kimiCodes: ["lock_busy"], control: { published: true, removed: true }, cleanupOk: true,
  });
  const LEAKS = [
    "/Users/someone/.kimi-code/credentials/kimi-code.json", "~/.kimi-code", "C:\\Users\\someone", "relative/folder/file.json",
    "someone@example.com", "sk-ant-oat01-FAKEFAKEFAKEFAKEFAKE", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl",
    "0123456789abcdef0123456789abcdef", "2026-11-20T10:00:00.000Z",
  ];

  it("accepts a report of counts, status classes, fixed codes and booleans", () => {
    assert.equal(checkEvidence(sample()), true);
  });

  it("requires a model from the closed list in the evidence", () => {
    assert.equal(checkEvidence({ ...sample(), model: "k3.1-pro-highspeed" }), true);
    assert.equal(checkEvidence({ ...sample(), model: "dry-run" }), false);
    const { model: _model, ...withoutModel } = sample();
    assert.equal(checkEvidence(withoutModel), false);
  });

  for (const leak of LEAKS) {
    it(`rejects the string ${JSON.stringify(leak)} in any field`, () => {
      const base = sample();
      const reports: unknown[] = [
        { ...base, failure: leak },
        { ...base, probes: [{ name: leak, status: "2xx", ok: true }] },
        { ...base, kimiCodes: [leak] },
        { ...base, session: { ...base.session, outcome: leak } },
        { ...base, refusals: [leak] },
      ];
      for (const report of reports) assert.equal(checkEvidence(report), false, JSON.stringify(report));
    });
  }

  it("rejects a key outside the fixed field set, such as one shaped like a path, an e-mail or a token", () => {
    const base = sample();
    for (const key of ["/Users/someone", "someone@example.com", "sk-ant-oat01-FAKEFAKEFAKE", "note"]) {
      assert.equal(checkEvidence({ ...base, [key]: true }), false, key);
      assert.equal(checkEvidence({ ...base, caps: { ...base.caps, [key]: 1 } }), false, key);
    }
  });

  it("rejects a negative, fractional or unsafe number, and a value of another type", () => {
    const base = sample();
    for (const durationMs of [-1, 1.5, 2 ** 60, Number.NaN]) assert.equal(checkEvidence({ ...base, durationMs }), false, String(durationMs));
    assert.equal(checkEvidence({ ...base, durationMs: 10n }), false);
    assert.equal(checkEvidence({ ...base, cleanupOk: () => true }), false);
  });
});
