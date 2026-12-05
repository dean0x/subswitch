import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { cappedFetch, createLedger, GENERATE_URL } from "../../e2e/gates/gemini-live-caps.js";
import { cappedClaude, checkEvidence, main, runCheck } from "../../e2e/gates/gemini-live-check.js";
import { createAnthropicForwarder } from "../../src/anthropic-passthrough.js";
import { noopLogger } from "../../src/logger.js";
import { startFakeUpstream } from "./fake-upstreams.js";
import { GEMINI_MODELS } from "../../src/gemini-models.js";
import { isPlainObject } from "../../src/plain-object.js";

const [model, other] = GEMINI_MODELS;
interface DryRun {
  onClientFolder?(folder: string): void;
  alterProbe?(body: string): string;
  dryFetch?(fallback: typeof fetch): typeof fetch;
  models?: readonly string[];
  defaultModels?: boolean;
  sessionOnly?: boolean;
}

async function runDry(t: TestContext, options: DryRun = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "subswitch-gemini-evidence-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transport = globalThis.fetch;
  let offLoopback = 0;
  const loopbackFetch: typeof fetch = async (input, init) => {
    const destination = new URL(input instanceof Request ? input.url : input);
    if (destination.hostname !== "127.0.0.1") {
      offLoopback += 1;
      throw new Error("The dry run must not leave loopback");
    }
    const body = options.alterProbe && destination.pathname === "/v1/messages" && typeof init?.body === "string"
      ? options.alterProbe(init.body) : init?.body;
    return transport(input, { ...init, ...(body === undefined ? {} : { body }), redirect: "error" });
  };
  t.mock.method(globalThis, "fetch", loopbackFetch);
  let clientFolder: string | undefined;
  const lines: string[] = [];
  const out = (line: string) => {
    lines.push(line);
    const prefix = "Client folder: ";
    if (!line.startsWith(prefix)) return;
    clientFolder = line.slice(prefix.length);
    options.onClientFolder?.(clientFolder);
  };
  const selection = options.defaultModels ? [] : ["--models", (options.models ?? [model, other]).join(",")];
  const code = await main(["--dry-run", "--evidence-root", root, ...selection], {
    env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false,
    ask: async () => assert.fail("The dry run must not prompt"), out,
    run: (args) => runCheck(options.sessionOnly ? { ...args, sessionOnly: true } : args, out, options.dryFetch),
  });
  assert.equal(offLoopback, 0);
  const removedFolder = clientFolder;
  if (removedFolder !== undefined) assert.throws(() => lstatSync(removedFolder), { code: "ENOENT" });
  const dirs = await readdir(root);
  assert.equal(dirs.length, 1);
  const folder = join(root, dirs[0] ?? "");
  const report: unknown = JSON.parse(await readFile(join(folder, "report.json"), "utf8"));
  assert.ok(checkEvidence(report) && isPlainObject(report));
  assert.deepEqual(JSON.parse(lines.at(-1) ?? "null"), { success: report["success"], failure: report["failure"], evidence: folder });
  return { code, report, clientFolder };
}

it("TP-47/48: records one probe, four model round trips, and cleanup within ten Google calls", async (t) => {
  const pkg: unknown = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.ok(isPlainObject(pkg) && isPlainObject(pkg["scripts"]) && "probe:gemini" in pkg["scripts"]);
  const defaults = GEMINI_MODELS.filter((id) => id.startsWith("gemini-4-hydrogen-"));
  assert.equal(defaults.length, 4);
  const { code, report, clientFolder } = await runDry(t, { defaultModels: true, onClientFolder(folder) {
    assert.deepEqual(readdirSync(folder), ["package.json"]);
    const userConfigDir = join(folder, "..", "home", ".config", "subswitch");
    assert.throws(() => lstatSync(join(userConfigDir, "config.json")), { code: "ENOENT" });
    // An explicit dry-run config must take precedence over this invalid fixture.
    mkdirSync(userConfigDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(userConfigDir, "config.json"), "not JSON", { mode: 0o600, flag: "wx" });
  } });
  assert.equal(code, 0);
  assert.ok(clientFolder);
  assert.deepEqual(report, {
    success: true, failure: null,
    group: { outcome: "passed", bootstrapDispatches: 1, session: "complete" },
    caps: { probe: { load: 1, generate: 1, output: 2 },
      session: Object.fromEntries(defaults.map((id) => [id, { generate: 2, output: 4 }])), total: 10 },
    probes: [{ name: "stream", status: "2xx", ok: true }],
    models: defaults.map((id) => ({ model: id, dispatches: 2, outputTokens: 4, toolRoundTrip: true, errorReplies: 0,
      statusClasses: ["2xx"], pass: true, outcome: "passed" })),
    cleanupOk: true,
  });
});

it("starts a two-model session without a probe and counts its bootstrap", async (t) => {
  const { code, report } = await runDry(t, { sessionOnly: true, alterProbe: () => assert.fail("Do not send a probe") });
  assert.equal(code, 0);
  assert.deepEqual(report["probes"], []);
  assert.deepEqual(report["caps"], {
    probe: { load: 0, generate: 0, output: 0 }, sessionLoad: 1,
    session: Object.fromEntries([model, other].map((id) => [id, { generate: 2, output: 4 }])), total: 5,
  });
});

const replyLimit = 1024 * 1024;
const highModels = ["gemini-4-hydrogen-high", "gemini-4-neon-high", "gemini-4-carbon-high"] as const;

it("records a failed group and no sends for the last model after a partial batch", async (t) => {
  let cancelled = false;
  const { code, report } = await runDry(t, {
    models: highModels, sessionOnly: true,
    dryFetch: (fallback) => async (input, init) => {
      if (input !== GENERATE_URL || !String(init?.body).includes(`"model":"${highModels[1]}"`)) return fallback(input, init);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(replyLimit + 1).fill(32)); },
        cancel() { cancelled = true; },
      }));
    },
  });
  assert.equal(code, 1);
  assert.equal(report["failure"], "cost_cap");
  assert.equal(cancelled, true);
  assert.deepEqual(report["group"], { outcome: "attempted_failed", bootstrapDispatches: 1, session: "incomplete" });
  const rows = report["models"];
  assert.ok(Array.isArray(rows));
  assert.deepEqual(rows.map(({ model, dispatches, outcome }) => ({ model, dispatches, outcome })), [
    { model: highModels[0], dispatches: 2, outcome: "passed" },
    { model: highModels[1], dispatches: 1, outcome: "attempted_failed" },
    { model: highModels[2], dispatches: 0, outcome: "attempted_failed" },
  ]);
});

it("stops a stalled Google session reply at the deadline and cancels the source", { timeout: 2000 }, async () => {
  let cancelled = false;
  const ledger = createLedger();
  const model = highModels[0];
  const deadline = performance.now() + 100;
  const send = cappedFetch(ledger, () => ({ phase: "session", deadline, tools: false, model }), async () =>
    new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } })));
  const response = await send(GENERATE_URL, { method: "POST", body: JSON.stringify({ model,
    request: { generationConfig: { maxOutputTokens: 1 } } }) });
  // AbortSignal.timeout does not keep the process alive.
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(response.arrayBuffer(), { message: "reply_timeout" }); }
  finally { clearTimeout(keepAlive); }
  assert.equal(ledger.failure, "reply_timeout");
  assert.equal(cancelled, true);
});

it("passes an exact-limit Google session reply and still records usage", async () => {
  const ledger = createLedger();
  const model = highModels[0];
  const usage = 'data: {"response":{"usageMetadata":{"candidatesTokenCount":1,"thoughtsTokenCount":1}}}\n\n';
  const send = cappedFetch(ledger, () => ({ phase: "session", deadline: performance.now() + 1000, tools: false, model }), async () =>
    new Response(usage + ":" + " ".repeat(replyLimit - usage.length - 3) + "\n\n"));
  const reply = await send(GENERATE_URL, { method: "POST", body: JSON.stringify({ model,
    request: { generationConfig: { maxOutputTokens: 2 } } }) });
  assert.equal((await reply.arrayBuffer()).byteLength, replyLimit);
  assert.equal(ledger.used.session[model]?.output, 2);
  assert.equal(ledger.failure, undefined);
});

for (const variant of ["exact", "over", "stall"] as const) {
  it(`checks the Claude session reply cutoff: ${variant}`, { timeout: 2000 }, async (t) => {
    let sawClose = (_aborted: boolean): void => undefined;
    const closed = new Promise<boolean>((resolve) => { sawClose = resolve; });
    const upstream = await startFakeUpstream((_req, res) => {
      res.once("close", () => sawClose(!res.writableFinished));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(Buffer.alloc(replyLimit));
      if (variant === "over") res.write("x");
      if (variant === "exact") res.end();
    });
    t.after(() => upstream.close());
    const ledger = createLedger();
    const inner = createAnthropicForwarder({ baseUrl: upstream.url, connectTimeoutMs: 500, maxUpstreamSockets: 1, logger: noopLogger });
    const forward = cappedClaude(inner, "live", ledger, () => true, variant === "stall" ? 300 : undefined);
    t.after(() => forward.close?.());
    const relay = await startFakeUpstream((req, res, bytes) => forward(req, res, { kind: "complete", bytes }));
    t.after(() => relay.close());
    const body = fetch(`${relay.url}/v1/messages`, { method: "POST", body: '{"max_tokens":1}',
      signal: AbortSignal.timeout(1200) }).then((res) => res.arrayBuffer());
    if (variant === "exact") assert.equal((await body).byteLength, replyLimit);
    else await assert.rejects(body);
    assert.equal(ledger.failure, variant === "exact" ? undefined : variant === "over" ? "cost_cap" : "reply_timeout");
    assert.equal(await closed, variant !== "exact");
  });
}

it("refuses a changed session Read result before the fake Gemini transport sees it", async (t) => {
  let toolResults = 0;
  const { code, report } = await runDry(t, {
    onClientFolder: (folder) => writeFileSync(join(folder, "package.json"), '{"name":"probe-from-an-earlier-run"}'),
    dryFetch: (fallback) => async (input, init) => {
      if (input === GENERATE_URL && String(init?.body).includes('"functionResponse":')) toolResults++;
      return fallback(input, init);
    },
  });
  assert.equal(report["failure"], "broken_cap");
  assert.equal(code, 1);
  assert.equal(toolResults, 0);
});

for (const [patch, name] of [[{ model: other }, "a second model"], [{ max_tokens: 0 }, "zero output tokens"]] as const) {
  it(`refuses a probe with ${name} before it reaches the fake Gemini transport`, async (t) => {
    let calls = 0;
    const { code, report } = await runDry(t, {
      alterProbe: (body) => JSON.stringify({ ...JSON.parse(body), ...patch }),
      dryFetch: (fallback) => async (input, init) => { calls++; return fallback(input, init); },
    });
    assert.equal(code, 1);
    assert.equal(report["failure"], "broken_cap");
    assert.equal(calls, 0);
  });
}

for (const [status, failure] of [[503, "model_failed"], [401, "sign_in_expired"]] as const) {
  it(`reports ${failure} for a ${status} reply to the second model's continuation`, async (t) => {
    let errorsSent = 0;
    const { code, report } = await runDry(t, {
      dryFetch: (fallback) => async (input, init) => {
        const text = String(init?.body);
        if (input === GENERATE_URL && text.includes(`"model":"${other}"`) && text.includes('"functionResponse":')) {
          errorsSent++;
          return new Response(null, { status });
        }
        return fallback(input, init);
      },
    });
    assert.equal(code, 1);
    assert.equal(errorsSent, 1);
    assert.equal(report["failure"], failure);
    assert.ok(Array.isArray(report["models"]));
    const [first, failed]: unknown[] = report["models"];
    assert.ok(isPlainObject(first) && isPlainObject(failed));
    assert.equal(first["pass"], true);
    assert.equal(failed["model"], other);
    assert.equal(failed["toolRoundTrip"], true);
    const errors = failed["errorReplies"];
    assert.ok(typeof errors === "number" && errors > 0);
    assert.equal(failed["pass"], false);
  });
}
