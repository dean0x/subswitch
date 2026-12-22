import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { request } from "node:http";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { ok } from "../../src/result.js";
import { startFakeUpstream } from "./fake-upstreams.js";
import { doctorTag, doctorOwner } from "../helpers/ollama-doctor.js";
import { ollamaShowReply } from "../fixtures/ollama-replies.js";

const mainPath = "../../e2e/gates/ollama-live-check.js";
const safetyPath = "../../e2e/gates/ollama-live-safety.js";
const budget = () => ({ signal: AbortSignal.timeout(2_000), deadline: Date.now() + 2_000 });
const model = "gemma4:latest";
const evidenceRoot = async (t: TestContext) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ollama-gate-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

it("publishes the dry run as a package command", async () => {
  const pkg: { scripts: Record<string, string> } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["probe:ollama"], "tsx e2e/gates/ollama-live-check.ts");
});

const refusals = [
  { code: "ci", env: { CI: "" }, tty: true, answer: "correct", asks: 0 },
  { code: "no_tty", env: {}, tty: false, answer: "correct", asks: 0 },
  { code: "phrase_mismatch", env: {}, tty: true, answer: "wrong", asks: 1 },
] as const;

for (const row of refusals) it(`refuses live mode with ${row.code} before setup`, async () => {
  const { main, LIVE_PHRASE } = await import(mainPath);
  const output: string[] = [];
  let asks = 0;
  let runs = 0;
  const exit = await main(["--live", "--evidence-root", "/scratch", "--model-store", "/models"], {
    env: row.env, stdinIsTTY: row.tty, stdoutIsTTY: row.tty,
    ask: async () => { asks++; return row.answer === "correct" ? LIVE_PHRASE : row.answer; },
    out: (line: string) => output.push(line), run: async () => { runs++; return true; },
  });
  assert.deepEqual({ exit, asks, runs, output }, {
    exit: 2, asks: row.asks, runs: 0, output: [JSON.stringify({ success: false, code: row.code })],
  });
});

it("refuses an address on the default Ollama port before it dials", async () => {
  const { createLedger, gatedConnection } = await import(safetyPath);
  const ledger = createLedger(budget().signal);
  ledger.begin();
  let connected = 0;
  const run = gatedConnection("127.0.0.1:11434", ledger, { proveOwner: doctorOwner, connect: () => {
    connected++; throw new Error("Unexpected dial");
  } });
  const reply = await run("127.0.0.1:11434", budget(), (connection: { readVersion(): Promise<unknown> }) => connection.readVersion());
  assert.deepEqual({ reply, connected, failure: ledger.failure }, {
    reply: { ok: false, error: { code: "invalid_address" } }, connected: 0, failure: "address_refused",
  });
});

it("refuses a busy scratch port", async (t) => {
  const { portFree } = await import(safetyPath);
  const fake = await startFakeUpstream((_req, res) => res.end());
  t.after(fake.close);
  assert.equal(await portFree(Number(new URL(fake.url).port)), false);
  assert.equal(fake.connectionCount, 0);
});

it("stops before the first over-cap request or call", async () => {
  const { createLedger } = await import(safetyPath);
  for (const kind of ["relay", "chats", "tools"] as const) {
    const ledger = createLedger(budget().signal);
    ledger.begin();
    const sent = Array.from({ length: 8 }, () => ledger.admit(kind, 1024)).filter(Boolean);
    assert.equal(sent.length, 6);
    assert.equal(ledger.failure, "case_cap");
  }
  for (const [tool, max] of [[false, 1024], [true, 4096]] as const) {
    const ledger = createLedger(budget().signal);
    ledger.begin(tool);
    assert.equal(ledger.admit("relay", max), true);
    assert.equal(ledger.admit("relay", max + 1), false);
    assert.equal(ledger.admit("relay", 1), false);
  }
});

it("refuses an extra native path before it reaches the fake server", async (t) => {
  const { createLedger, gateSocket } = await import(safetyPath);
  const ledger = createLedger(budget().signal);
  ledger.begin();
  let calls = 0;
  const fake = await startFakeUpstream((_req, res) => { calls++; res.end(); });
  t.after(fake.close);
  const port = Number(new URL(fake.url).port);
  await new Promise<void>(resolve => {
    const req = request({ host: "127.0.0.1", port, path: "/api/ps", signal: budget().signal,
      createConnection: () => gateSocket(port, "127.0.0.1", ledger, () => "/api/version") });
    req.once("error", () => resolve());
    req.once("response", res => { res.resume(); resolve(); });
    req.end();
  });
  assert.deepEqual({ calls, failure: ledger.failure }, { calls: 0, failure: "path_refused" });
});

it("fails the dry gate at the first Anthropic attempt", async (t) => {
  const { runCheck } = await import(mainPath);
  const report = await runCheck({ mode: "dry-run", evidenceRoot: await evidenceRoot(t) }, { fakeFault: "anthropic" });
  assert.equal(report?.failure, "anthropic_send");
  assert.equal(report?.anthropic, 1);
  assert.equal(report?.success, false);
});

it("refuses a seventh tool call before the client can act on it", async (t) => {
  const { runCheck } = await import(mainPath);
  const report = await runCheck({ mode: "dry-run", evidenceRoot: await evidenceRoot(t) }, { fakeFault: "tool_cap" });
  assert.equal(report?.failure, "case_cap");
  assert.deepEqual(report?.cases.find((row: { name: string }) => row.name === "client")?.tools, 6);
  assert.equal(report?.cases.find((row: { name: string }) => row.name === "client")?.relay, 1);
});

it("fails on a new top-level client key", async (t) => {
  const { runCheck } = await import(mainPath);
  const report = await runCheck({ mode: "dry-run", evidenceRoot: await evidenceRoot(t) }, { fakeFault: "unknown_key" });
  assert.equal(report?.failure, "body_keys");
  assert.equal(report?.success, false);
  assert.ok(report?.bodies.some((body: { top: string[] }) => body.top.includes("new_field")));
});

it("does not signal a listener without the recorded start", async () => {
  const { stopOwned } = await import(safetyPath);
  let stops = 0;
  const child = { pid: 101, startedMs: 1, stop: async () => { stops++; return true; } };
  assert.equal(await stopOwned(child, [102]), false);
  assert.equal(stops, 0);
  assert.equal(await stopOwned(child, [101]), true);
  assert.equal(stops, 1);
});

describe("fresh native proof", () => {
  for (const name of ["probe:cloudy", model]) it(`sends no chat after a failed proof for ${name}`, async (t) => {
    const { createLedger, gatedConnection, directChat, readTags } = await import(safetyPath);
    const ledger = createLedger(budget().signal);
    ledger.begin();
    const calls: string[] = [];
    const fake = await startFakeUpstream((req, res) => {
      const path = req.url ?? "";
      calls.push(path);
      const reply = path === "/api/version" ? { version: "0.40.25" } : path === "/api/tags" ?
        { models: [doctorTag(name)] } : { ...ollamaShowReply, remote_host: "" };
      req.resume();
      res.end(JSON.stringify(reply));
    });
    t.after(fake.close);
    const address = new URL(fake.url).host;
    const wire = gatedConnection(address, ledger, { proveOwner: doctorOwner });
    const tags = await wire(address, budget(), async (connection: Parameters<typeof readTags>[0]) => ok(await readTags(connection, address)));
    assert.equal(tags.ok, true);
    const initialCalls = calls.length;
    const result = await directChat(wire, address, budget(), name, doctorTag(name).digest, { options: { num_predict: 1 } });
    assert.equal(result.result, "not_covered");
    assert.deepEqual(calls.slice(initialCalls), name === model ? ["/api/version", "/api/tags", "/api/show"] : []);
  });
});

it("records simulated reload, reuse, body keys, second model and fixed load without text", async (t) => {
  const { main, runCheck, Evidence } = await import(mainPath);
  const root = await evidenceRoot(t);
  const code = await main(["--evidence-root", root], {
    env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false, ask: async () => assert.fail("The dry run must not prompt"),
    out: () => {}, run: async (args: Parameters<typeof runCheck>[0]) => (await runCheck(args))?.success === true,
  });
  assert.equal(code, 0);
  const [folder] = await readdir(root);
  assert.ok(folder);
  assert.deepEqual(await readdir(join(root, folder)), ["report.json"]);
  const raw = await readFile(join(root, folder, "report.json"), "utf8");
  const report = Evidence.parse(JSON.parse(raw));
  assert.equal(report.mode, "dry-run");
  assert.equal(report.anthropic, 0);
  const cases = Object.fromEntries(report.cases.map((row: { name: string; result: string }) => [row.name, row]));
  assert.deepEqual([cases["reload"].result, cases["reuse"].result, cases["client"].result,
    cases["second_model"].result, cases["stream"].result], Array(5).fill("passed"));
  assert.equal(cases["reload"].automaticContext, 4096);
  assert.equal(cases["stream"].fixedContext, 65536);
  assert.ok(cases["stream"].vramBytes > 0);
  assert.ok(report.bodies.length >= 2);
  assert.ok(report.bodies.every((body: { firstModel: boolean }) => body.firstModel));
  assert.doesNotMatch(raw, /dry probe input|dry probe reply|probe-[\da-f]{8}|package\.json|toolu_|\/Users\//);
});

it("lets the sandboxed client open only the relay port", { skip: process.platform !== "darwin" }, async (t) => {
  const { clientProfile } = await import(safetyPath);
  const allowed = await startFakeUpstream((_req, res) => res.end());
  const other = await startFakeUpstream((_req, res) => res.end());
  t.after(() => Promise.all([allowed.close(), other.close()]));
  const ports = [allowed, other].map(({ url }) => Number(new URL(url).port));
  const script = `for (const port of [${ports.join()}]) {
    const socket = require("node:net").connect(port, "127.0.0.1");
    socket.once("connect", () => { console.log(port, "open"); socket.destroy(); });
    socket.once("error", ({ code }) => console.log(port, code));
  }`;
  const { stdout } = await promisify(execFile)("/usr/bin/sandbox-exec",
    ["-p", clientProfile(ports[0], "/Users/fixture"), process.execPath, "-e", script], { timeout: 10_000 });
  assert.deepEqual(stdout.trim().split("\n").sort(), [`${ports[0]} open`, `${ports[1]} EPERM`].sort());
});

it("stops a recorded child that its launcher released", async () => {
  const { trackChild } = await import(safetyPath);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true });
  const tracked = trackChild(child);
  const started = await tracked.seen;
  child.unref();
  assert.equal(started.pid, child.pid);
  assert.equal(await tracked.stop(), true);
  assert.equal(child.signalCode, "SIGTERM");
});
