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

it("serves a tool turn and continuation on Codex, then two turns on Anthropic", async (t) => {
  const evidenceRoot = await directory(t);
  const out: string[] = [];
  assert.equal(await runCheck({ mode: "dry-run", evidenceRoot }, line => out.push(line)), true, out.join("\n"));
  const files = await readdir(evidenceRoot);
  assert.equal(files.length, 1);
  assert.match(files[0] ?? "", /^fallback-dry-run-.*\.json$/);
  const evidence: unknown = JSON.parse(await readFile(join(evidenceRoot, files[0] ?? ""), "utf8"));
  const codex = { route: "codex:messages:gpt-6.2-sol", fallbackTo: "codex:gpt-6.2-sol", status: 200 };
  const primary = { route: "anthropic", attemptOrder: 1, status: 200 };
  assert.deepEqual(evidence, [{ ...codex, attemptOrder: 2 }, { ...codex, attemptOrder: 1 }, primary, primary]);
});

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
