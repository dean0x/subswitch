import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { listenServer } from "../../src/server.js";
import { close } from "../../e2e/gates/live-check-shared.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { clientGate, main, runCheck, Transcript } from "../../e2e/gates/fallback-live-check.js";
import { captureLimit } from "../../e2e/gates/fallback-limit-capture.js";
import { limitInjector, upstreamBudget } from "../../e2e/gates/fallback-limit-injector.js";

async function directory(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "fallback-dry-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const probePrompt = "Read the first line of package.json.";
const userTurn = { role: "user", content: probePrompt };
const reminder = (size: number) => ({ role: "user", content: `<system-reminder>${"x".repeat(size)}</system-reminder>` });
const system = (content: unknown) => ({ role: "system", content });

async function sendProbe(t: TestContext, messages: readonly unknown[]) {
  const upstream = t.mock.fn((_req: IncomingMessage, res: ServerResponse) => { res.writeHead(204).end(); });
  const transcript = new Transcript({ path: "/fixture", packagePath: "/fixture/package.json", firstLine: "{",
    prompts: [probePrompt, "Continue.", "Finish."] });
  const gate = clientGate(Object.assign(upstream, { close: () => {} }), "Bearer test", "test", transcript, t.signal);
  t.after(() => close(gate));
  assert.ok((await listenServer(gate, 0, "127.0.0.1")).ok);
  const addr = gate.address();
  assert.ok(addr !== null && typeof addr !== "string");
  const response = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
    method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json" }, signal: t.signal,
    body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, system: "Dry fallback probe.", messages }),
  });
  await response.arrayBuffer();
  return { status: response.status, calls: upstream.mock.callCount() };
}

for (const [name, messages] of [
  ["a system message before the first user turn", [system("test"), userTurn]],
  ["two system messages", [userTurn, system("first"), system("second"), reminder(1)]],
  ["a system text block without text", [userTurn, system([{ type: "text" }]), reminder(1)]],
  ["system text over 32 KiB", [userTurn, system([
    { type: "text", text: "x".repeat(32 * 1024) }, { type: "text", text: "y" },
  ]), reminder(1)]],
  ["user text over 64 KiB with reminders", [userTurn, reminder(32 * 1024), reminder(32 * 1024)]],
] as const) {
  it(`refuses ${name} before any upstream call`, async (t) => {
    assert.deepEqual(await sendProbe(t, messages), { status: 400, calls: 0 });
  });
}

it("accepts one later system message and user text at the probe limits", async (t) => {
  const atLimit = reminder(64 * 1024 - probePrompt.length - reminder(0).content.length);
  const messages = [userTurn, atLimit, system("x".repeat(32 * 1024))];
  assert.deepEqual(await sendProbe(t, messages), { status: 204, calls: 1 });
});

for (const gate of ["ci", "no_tty", "phrase_mismatch"] as const) {
  it(`refuses to start when the live gate returns ${gate}`, async (t) => {
    const out: string[] = [];
    const run = t.mock.fn(async () => true);
    const ask = t.mock.fn(async () => "wrong cap");
    assert.equal(await main(["--live"], {
      env: gate === "ci" ? { CI: "" } : {}, stdinIsTTY: gate !== "no_tty", stdoutIsTTY: true,
      ask, out: line => out.push(line), run,
    }), 2);
    assert.deepEqual(out, [`Live check refused: ${gate}.`]);
    assert.equal(run.mock.callCount(), 0);
    assert.equal(ask.mock.callCount(), gate === "phrase_mismatch" ? 1 : 0);
  });
}

it("admits no more than two requests per upstream and four in total", () => {
  const take = upstreamBudget();
  assert.deepEqual([take("codex"), take("codex"), take("codex"), take("anthropic"), take("anthropic"), take("anthropic"), take("codex")],
    [true, true, false, true, true, false, false]);
});

it("injects one local limit and refuses a third forwarded request", async (t) => {
  const forward = t.mock.fn<Parameters<typeof limitInjector>[0]["forward"]>((_req, res) => { res.writeHead(204).end(); });
  const server = limitInjector({ authorized: req => req.headers["x-test-probe"] === "test", retryAfter: 1,
    signal: t.signal, take: upstreamBudget(), admit: () => true, forward, refuse: () => {} });
  t.after(() => close(server));
  assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");
  const statuses: number[] = [];
  for (const proof of ["wrong", "test", "test", "test", "test"]) {
    const reply = await fetch(`http://127.0.0.1:${addr.port}/v1/messages`, {
      method: "POST", headers: { "x-test-probe": proof }, signal: t.signal,
    });
    statuses.push(reply.status);
    await reply.arrayBuffer();
  }
  assert.deepEqual(statuses, [400, 429, 204, 204, 400]);
  assert.equal(forward.mock.callCount(), 2);
});

it("writes only unified headers from the first passthrough 429", async (t) => {
  const dir = await directory(t);
  const dest = join(dir, "capture.json");
  const record = { schemaVersion: 1, source: "upstream-response", redacted: true, transport: "http", status: 429,
    body: { message: "test body" }, context: { provider: "claude", product: "anthropic-unknown", protocol: "messages" } };
  const first = { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-5h-reset": "1800000000" };
  await writeFile(join(dir, "events.1.jsonl"), [
    { ...record, context: { ...record.context, product: "claude-code" }, headers: { "anthropic-ratelimit-unified-status": "wrong-leg" } },
    { ...record, status: 529, headers: { "anthropic-ratelimit-unified-status": "wrong-status" } },
    { ...record, headers: { ...first, "request-id": "test-id", "anthropic-ratelimit-unifiedish": "not-a-member",
      "anthropic-ratelimit-unified-user": "unexpected-field", "anthropic-ratelimit-unified-7d-status": "unexpected-value" } },
  ].map(row => JSON.stringify(row)).join("\n"), { mode: 0o600 });
  await writeFile(join(dir, "events.jsonl"), JSON.stringify({ ...record, headers: { "anthropic-ratelimit-unified-status": "later" } }), { mode: 0o600 });
  assert.equal(await captureLimit(dir, dest), "written");
  assert.deepEqual(JSON.parse(await readFile(dest, "utf8")), { ...first, "anthropic-ratelimit-unified-7d-status": "<redacted>" });
  assert.equal(await captureLimit(dir, dest), "failed");
});

const codexRoute = "codex:messages:gpt-6.2-sol";
const codexRow = (model: string, attemptOrder: number) => ({ route: codexRoute, fallbackTo: "codex:gpt-6.2-sol", status: 200, model, attemptOrder });
const primaryRow = (model: string, status = 200) => ({ route: "anthropic", status, model, attemptOrder: 1 });
const limitCase = (name: "limit" | "named", model: string) => ({ name, result: "pass",
  rows: [codexRow(model, 2), codexRow(model, 1), primaryRow(model), primaryRow(model)],
  fallbackReasons: ["limit", "probe", "returned"], ...(name === "named" ? { claudeModel: "claude-haiku-5-5" } : {}),
});
const triggerCase = (status: 200 | 400) => ({ name: "triggers", result: "pass",
  rows: [codexRow("claude-opus-5-5", 2), primaryRow("claude-opus-5-5", status), codexRow("claude-opus-5-5", 2)],
  fallbackReasons: ["overload", "server_error"], anthropicToolTurn: status, toolTurnIsError: status === 400,
});

const rejectToolResult = (req: IncomingMessage, res: ServerResponse) => {
  req.resume();
  res.writeHead(400, { "content-type": "application/json" }).end('{"type":"error","error":{"type":"invalid_request_error","message":"Fixture refusal"}}');
};

// Each dry case starts a child process per turn. The `all` run covers the limit, named and triggers (200) cases
// in one run, so no single-case run repeats them; the 400 run covers the single-case path.
for (const [name, status] of [["triggers", 400], ["all", 200]] as const) {
  it(`records the ${name} dry run with Anthropic tool status ${status}`, { timeout: 25_000 }, async (t) => {
    const evidenceRoot = await directory(t);
    const out: string[] = [];
    const passed = await runCheck({ mode: "dry-run", evidenceRoot, case: name }, line => out.push(line), status === 400 ? rejectToolResult : undefined);
    // A failure shows where the case stopped. The evidence line holds a machine path, so it stays out.
    if (!passed) for (const line of out) if (!line.startsWith("Evidence:")) t.diagnostic(line);
    const [file, extra] = await readdir(evidenceRoot);
    const triggers = triggerCase(status);
    const cases = name === "all" ? [limitCase("limit", "claude-opus-5-5"), limitCase("named", "live-check-named"), triggers] : [triggers];
    const evidence: unknown = file === undefined ? null : JSON.parse(await readFile(join(evidenceRoot, file), "utf8"));
    assert.deepEqual({ passed, file: /^fallback-dry-run-.*\.json$/.test(file ?? ""), extra, evidence,
      summaries: out.filter(line => line.startsWith("case=")) }, {
      passed: true, file: true, extra: undefined, evidence: { cases }, summaries: cases.map(entry =>
        `case=${entry.name} result=pass rows=${entry.rows.map(row => row.route).join(",")}` +
        ("anthropicToolTurn" in entry ? ` anthropicToolTurn=${entry.anthropicToolTurn}` : "")),
    });
  });
}

it("stops all cases at the first failure", async (t) => {
  const evidenceRoot = await directory(t);
  const out: string[] = [];
  const passed = await runCheck({ mode: "dry-run", evidenceRoot, case: "all" }, line => out.push(line), rejectToolResult);
  assert.deepEqual({ passed, summaries: out.filter(line => line.startsWith("case=")) }, {
    passed: false, summaries: [`case=limit result=fail rows=${codexRoute},${codexRoute}`],
  });
  const details = out.filter(line => !line.startsWith("Evidence:") && !line.startsWith("case="));
  assert.equal(details.length, 2);
  assert.match(details[0] ?? "", /^Turn 2 did not pass: exit=1 .* refused=true rows=2 child=fake-client status=400\.$/);
  assert.match(details[1] ?? "", /^Trace: step0:model_fallback,anthropic,1,limit .* step2:request_complete,anthropic,400,1 step2:refused:complete_event\.$/);
  assert.ok(details.every(line => !line.includes("/")), "failure lines hold no paths");
});

for (const [args, expected] of [
  [["--dry-run", "--evidence-root", "/evidence"], "limit"],
  [["--case", "named", "--dry-run", "--evidence-root", "/evidence"], "named"],
  [["--dry-run", "--evidence-root", "/evidence", "--case", "triggers"], "triggers"],
  [["--dry-run", "--case", "unknown", "--evidence-root", "/evidence"], undefined],
  [["--dry-run", "--case", "named", "--evidence-root", "/evidence", "--case", "all"], undefined],
  [["--dry-run", "--evidence-root", "/evidence", "--case"], undefined],
] as const) {
  it(`parses fallback arguments: ${args.join(" ")}`, async (t) => {
    const run = t.mock.fn(async (_args: unknown) => true);
    const exit = await main(args, { env: {}, stdinIsTTY: false, stdoutIsTTY: false, ask: async () => undefined, out: () => {}, run });
    assert.deepEqual({ exit, calls: run.mock.calls.map(call => call.arguments[0]) }, expected === undefined
      ? { exit: 2, calls: [] } : { exit: 0, calls: [{ mode: "dry-run", evidenceRoot: "/evidence", case: expected }] });
  });
}

it("asks for the total cap once before the combined check", async (t) => {
  const phrase = "start the fallback live check: all, 12 upstream requests, no retries or refresh";
  const ask = t.mock.fn(async (_prompt: string) => phrase);
  const run = t.mock.fn(async (_args: unknown) => true);
  const exit = await main(["--live", "--case", "all", "--evidence-root", "/evidence"], {
    env: {}, stdinIsTTY: true, stdoutIsTTY: true, ask, out: () => {}, run,
  });
  assert.deepEqual({ exit, asks: ask.mock.calls.map(call => call.arguments[0]), calls: run.mock.calls.map(call => call.arguments[0]) }, {
    exit: 0, asks: [`Type this line to start the live check with its caps:\n  ${phrase}\n> `],
    calls: [{ mode: "live", evidenceRoot: "/evidence", case: "all" }],
  });
});
