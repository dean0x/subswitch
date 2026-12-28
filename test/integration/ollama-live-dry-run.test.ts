import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { chmod, copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ok } from "../../src/result.js";
import { liveOllamaDeps } from "../../src/server.js";
import { startFakeUpstream } from "./fake-upstreams.js";
import { doctorTag, doctorOwner } from "../helpers/ollama-doctor.js";
import { reserveTestPort } from "../helpers/test-port.js";
import { ollamaShowReply } from "../fixtures/ollama-replies.js";

const mainPath = "../../e2e/gates/ollama-live-check.js";
const binaryPath = "../../e2e/gates/ollama-live-binary.js";
const safetyPath = "../../e2e/gates/ollama-live-safety.js";
const budget = () => ({ signal: AbortSignal.timeout(2_000), deadline: Date.now() + 2_000 });
const model = "gemma4:latest";
const evidenceRoot = async (t: TestContext) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ollama-gate-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};
const reservedPort = async (t: TestContext) => {
  const { port, release } = await reserveTestPort();
  t.after(release);
  return port;
};
/** The check releases its ports before it listens on them. No other test process gets these two ports in between. */
const reservedPorts = async (t: TestContext) => ({ port: await reservedPort(t), relayPort: await reservedPort(t) });
const dryRun = async (t: TestContext, fakes: object = {}) => {
  const { runCheck } = await import(mainPath);
  const ports = await reservedPorts(t);
  return runCheck({ mode: "dry-run", evidenceRoot: await evidenceRoot(t) }, { ...fakes, ports });
};

it("publishes the dry run as a package command", async () => {
  const pkg: { scripts: Record<string, string> } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts["probe:ollama"], "tsx e2e/gates/ollama-live-check.ts");
});

const HASH = "a".repeat(64);
const liveArgs = ["--live", "--evidence-root", "/scratch", "--model-store", "/models", "--ollama-binary", "/ollama/bin/ollama", "--ollama-sha256", HASH];
const without = (name: string) => liveArgs.filter((_, i) => i !== liveArgs.indexOf(name) && i !== liveArgs.indexOf(name) + 1);
const withValue = (name: string, value: string) => liveArgs.map((arg, i) => i === liveArgs.indexOf(name) + 1 ? value : arg);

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
  const exit = await main(liveArgs, {
    env: row.env, stdinIsTTY: row.tty, stdoutIsTTY: row.tty,
    ask: async () => { asks++; return row.answer === "correct" ? LIVE_PHRASE : row.answer; },
    out: (line: string) => output.push(line), run: async () => { runs++; return true; },
  });
  assert.deepEqual({ exit, asks, runs, output }, {
    exit: 2, asks: row.asks, runs: 0, output: [JSON.stringify({ success: false, code: row.code })],
  });
});

const invalid: readonly (readonly [string, readonly string[]])[] = [
  ["no model store", without("--model-store")],
  ["no binary", without("--ollama-binary")],
  ["no hash", without("--ollama-sha256")],
  ["a relative binary path", withValue("--ollama-binary", "bin/ollama")],
  ["a binary path with a parent step", withValue("--ollama-binary", "/ollama/../ollama")],
  ["a short hash", withValue("--ollama-sha256", HASH.slice(1))],
  ["a hash that is not hex", withValue("--ollama-sha256", "z".repeat(64))],
  ["a second binary", [...liveArgs, "--ollama-binary", "/other/ollama"]],
  ["a binary in a dry run", ["--dry-run", ...liveArgs.slice(1)]],
];
for (const [name, args] of invalid) it(`refuses ${name} before the prompt`, async () => {
  const { main } = await import(mainPath);
  const output: string[] = [];
  const exit = await main(args, { env: {}, stdinIsTTY: true, stdoutIsTTY: true, ask: async () => assert.fail("No prompt is permitted"),
    out: (line: string) => output.push(line), run: async () => assert.fail("No run is permitted") });
  assert.deepEqual({ exit, output }, { exit: 2, output: [JSON.stringify({ success: false, code: "invalid_input" })] });
});

it("gives the exact binary and its hash to the live run", async () => {
  const { main, LIVE_PHRASE } = await import(mainPath);
  const runs: unknown[] = [];
  const exit = await main(liveArgs, { env: {}, stdinIsTTY: true, stdoutIsTTY: true, ask: async () => LIVE_PHRASE, out: () => {},
    run: async (args: unknown) => { runs.push(args); return true; } });
  assert.equal(exit, 0);
  assert.deepEqual(runs, [{ mode: "live", evidenceRoot: "/scratch",
    live: { modelStore: "/models", binary: { path: "/ollama/bin/ollama", sha256: HASH } } }]);
});

describe("exact binary", () => {
  const { binaryFs } = liveOllamaDeps();
  const FACT_LINES = 5;
  // The fake server records its path, its arguments and its environment. Then it waits. It starts no other process.
  const script = (out: string) => `#!/bin/sh\nprintf '%s\\n' "$0" "$*" "cloud=$OLLAMA_NO_CLOUD" "host=$OLLAMA_HOST" "models=$OLLAMA_MODELS" > '${out}'\nexec sleep 20\n`;
  const setup = async (t: TestContext, content = script) => {
    const root = await evidenceRoot(t);
    const bin = join(root, "bin");
    await mkdir(bin, { mode: 0o700 });
    const path = join(bin, "ollama");
    const out = join(root, "out");
    await writeFile(path, content(out), { mode: 0o700 });
    const sha256 = createHash("sha256").update(await readFile(path)).digest("hex");
    return { root, bin, path, out, sha256 };
  };
  const launchCounter = (before = () => {}, after = () => {}) => {
    const children: ChildProcess[] = [];
    const signals: unknown[] = [];
    return { children, signals, launch: (path: string) => {
      before();
      const child = spawn(path, ["serve"], { stdio: "ignore" });
      children.push(child);
      const kill = child.kill.bind(child);
      child.kill = signal => { signals.push(signal); return kill(signal); };
      after();
      return child;
    } };
  };
  const recorded = async (out: string) => {
    for (let poll = 0; poll < 100; poll++) {
      const lines = (await readFile(out, "utf8").catch(() => "")).split("\n");
      if (lines.length > FACT_LINES) return lines.slice(0, FACT_LINES);
      await sleep(50);
    }
    return assert.fail("The fake server did not start");
  };

  const refused: readonly (readonly [string, (files: Awaited<ReturnType<typeof setup>>) => Promise<{ path?: string; sha256?: string }>])[] = [
    ["a wrong hash", async () => ({ sha256: HASH })],
    ["a missing file", async ({ root }) => ({ path: join(root, "none") })],
    ["a relative path", async ({ path }) => ({ path: relative(process.cwd(), path) })],
    ["a link to the file", async ({ root, path }) => { await symlink(path, join(root, "link")); return { path: join(root, "link") }; }],
    ["a link to its folder", async ({ root, bin }) => { await symlink(bin, join(root, "dir")); return { path: join(root, "dir", "ollama") }; }],
    ["a second hard link", async ({ root, path }) => { await link(path, join(root, "hard")); return {}; }],
    ["a file that the group can write", async ({ path }) => { await chmod(path, 0o720); return {}; }],
    ["a file that all users can write", async ({ path }) => { await chmod(path, 0o702); return {}; }],
    ["a folder that the group can write", async ({ bin }) => { await chmod(bin, 0o770); return {}; }],
    ["a file that is not executable", async ({ path }) => { await chmod(path, 0o600); return {}; }],
  ];
  for (const [name, change] of refused) it(`does not start ${name}`, async (t) => {
    const { startPinned } = await import(binaryPath);
    const files = await setup(t);
    const binary = { path: files.path, sha256: files.sha256, ...await change(files) };
    const { children, launch } = launchCounter();
    assert.deepEqual(startPinned(binary, binaryFs, launch), { ok: false, error: "binary_refused" });
    assert.equal(children.length, 0);
  });

  const exchanges: readonly (readonly [string, (files: Awaited<ReturnType<typeof setup>>) => readonly [() => void, (() => void)?]])[] = [
    ["is replaced", ({ root, path }) => [() => renameSync(join(root, "other"), path)]],
    ["is replaced and put back", ({ root, path }) => [
      () => { renameSync(path, join(root, "saved")); renameSync(join(root, "other"), path); },
      () => { renameSync(path, join(root, "other")); renameSync(join(root, "saved"), path); }]],
    ["is in a folder that is replaced and put back", ({ root, bin }) => [
      () => { renameSync(bin, join(root, "saved")); mkdirSync(bin); renameSync(join(root, "other"), join(bin, "ollama")); },
      () => { renameSync(bin, join(root, "swap")); renameSync(join(root, "saved"), bin); }]],
    ["gets new content", ({ root, path }) => [() => copyFileSync(join(root, "other"), path)]],
    ["is removed", ({ path }) => [() => {}, () => rmSync(path)]],
  ];
  for (const [name, change] of exchanges) it(`stops the child if the file ${name} after the hash`, async (t) => {
    const { startPinned } = await import(binaryPath);
    const files = await setup(t, () => "#!/bin/sh\nexec sleep 20\n");
    await copyFile(files.path, join(files.root, "other"));
    // Linux can move file times in steps of some milliseconds. The change must fall in a later step.
    await sleep(20);
    const { children, signals, launch } = launchCounter(...change(files));
    assert.deepEqual(startPinned(files, binaryFs, launch), { ok: false, error: "binary_refused" });
    const [child] = children;
    assert.ok(child);
    if (child.exitCode === null && child.signalCode === null) await once(child, "exit", { signal: AbortSignal.timeout(5_000) });
    // A shell can end by itself before the signal, because it opens its script again.
    assert.deepEqual(signals, ["SIGKILL"]);
  });

  const context = () => ({ ...budget(), epoch: 0, address: { host: "127.0.0.1", family: 4, port: 11500 } as const, allowed: () => true });
  it("starts the exact binary with no cloud access from the relay launcher", async (t) => {
    const { pinnedPlan, pinnedSpawn } = await import(binaryPath);
    const { trackChild } = await import(safetyPath);
    const files = await setup(t);
    const home = join(files.root, "home");
    await mkdir(home, { mode: 0o700 });
    let tracked: { stop(): Promise<boolean> } | undefined;
    const pinned = pinnedSpawn(files, binaryFs, () => assert.fail("The binary is correct"));
    const product = liveOllamaDeps({ env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_CACHE_HOME: join(home, ".cache"),
      PATH: "/usr/bin:/bin", OLLAMA_MODELS: "/models" }, home, childSpawn: (file, args, options) => {
      const child = pinned(file, args, options);
      tracked = trackChild(child);
      return child;
    } });
    const started = await product.spawn(pinnedPlan(files), context());
    t.after(() => tracked?.stop());
    assert.equal(started.ok, true);
    assert.deepEqual(await recorded(files.out), [files.path, "serve", "cloud=1", "host=127.0.0.1:11500", "models=/models"]);
  });

  it("starts the exact binary with no cloud access from the script", async (t) => {
    const { pinnedPlan, pinnedSpawn } = await import(binaryPath);
    const { startChild } = await import(safetyPath);
    const files = await setup(t);
    const child = startChild(pinnedPlan(files), files.root, "/models", pinnedSpawn(files, binaryFs, () => assert.fail("The binary is correct")));
    t.after(() => child.stop());
    assert.deepEqual(await recorded(files.out), [files.path, "serve", "cloud=1", "host=127.0.0.1:11500", "models=/models"]);
  });

  it("reports a refusal to the check and starts nothing from the relay launcher", async (t) => {
    const { pinnedPlan, pinnedSpawn } = await import(binaryPath);
    const files = await setup(t);
    let refusals = 0;
    let launches = 0;
    const launch = () => { launches++; return assert.fail("No start is permitted"); };
    const start = async (command: string, sha256: string) => {
      const binary = { path: files.path, sha256 };
      const product = liveOllamaDeps({ env: { HOME: files.root, PATH: "/usr/bin:/bin" }, home: files.root,
        childSpawn: pinnedSpawn(binary, binaryFs, () => { refusals++; }, launch) });
      return product.spawn({ ...pinnedPlan(binary), command }, context());
    };
    assert.deepEqual(await start(files.path, HASH), { ok: false, error: "start_failed" });
    assert.deepEqual(await start("/usr/local/bin/ollama", files.sha256), { ok: false, error: "start_failed" });
    assert.deepEqual({ refusals, launches }, { refusals: 2, launches: 0 });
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

for (const busy of ["port", "relayPort"] as const) it(`stops the live check before setup with a busy ${busy}`, async (t) => {
  const { runCheck } = await import(mainPath);
  const { SCRATCH_PORT } = await import(safetyPath);
  const relayPort = await reservedPort(t);
  let connections = 0;
  const holder = createServer(socket => { connections++; socket.destroy(); });
  holder.listen(busy === "port" ? SCRATCH_PORT : relayPort, "127.0.0.1");
  await once(holder, "listening");
  t.after(() => holder.close());
  const root = await evidenceRoot(t);
  // The store does not exist. Without the port check, the run stops with a different code and starts nothing.
  const report = await runCheck({ mode: "live", evidenceRoot: root, live: { modelStore: join(root, "none"),
    binary: { path: join(root, "none"), sha256: HASH } } }, { ports: { port: SCRATCH_PORT, relayPort } });
  assert.deepEqual({ success: report?.success, failure: report?.failure, cases: report?.cases, starts: report?.starts },
    { success: false, failure: "busy_port", cases: [], starts: [] });
  assert.equal(connections, 0);
});

it("stops before the first over-cap request or call", async () => {
  const { createLedger, LONG_TOKENS, OVERFLOW } = await import(safetyPath);
  for (const [kind, limits, max] of [["relay", {}, 6], ["chats", {}, 6], ["tools", {}, 6],
    ["relay", OVERFLOW, 8], ["chats", OVERFLOW, 6], ["tools", OVERFLOW, 6]] as const) {
    const ledger = createLedger(budget().signal);
    ledger.begin(limits);
    const sent = Array.from({ length: 10 }, () => ledger.admit(kind, 1024)).filter(Boolean);
    assert.equal(sent.length, max);
    assert.equal(ledger.failure, "case_cap");
  }
  for (const [limits, max, ms] of [[{}, 1024, 300_000], [{ tokens: LONG_TOKENS }, 4096, 300_000], [OVERFLOW, 4096, 1_500_000]] as const) {
    const ledger = createLedger(budget().signal);
    const left = ledger.begin(limits).budget.deadline - Date.now();
    assert.ok(left > ms - 5000 && left <= ms);
    assert.equal(ledger.admit("relay", max), true);
    assert.equal(ledger.admit("relay", max + 1), false);
    assert.equal(ledger.admit("relay", 1), false);
  }
});

// Claude Code 2.1.355 sends these events.
const CUT = "API Error: Claude's response exceeded the 4096 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.";
const status = (fields: object) => ({ type: "system", subtype: "status", status: null, ...fields });
const cut = status({ compact_result: "failed", compact_error: CUT });
const ended = (result: string) => ({ type: "result", subtype: "success", is_error: true, result });
const cutEnd = ended(`Prompt is too long · automatic compaction failed: ${CUT}`);
const boundary = { type: "system", subtype: "compact_boundary" };
const lines = (events: readonly unknown[]) => events.map(event => JSON.stringify(event)).join("\n");

it("separates a summary that did not end from a client that does not compact", async () => {
  const { compactionOf } = await import(safetyPath);
  const serverFault = status({ compact_result: "failed", compact_error: "API Error: 500 server_error" });
  const rows: readonly (readonly [string, readonly unknown[]])[] = [
    ["passed", [status({ status: "compacting" }), status({ compact_result: "success" }), boundary]],
    ["passed", [cut, status({ compact_result: "success" }), boundary]],
    ["unproven", [status({ status: "compacting" }), cut, cutEnd]],
    ["unproven", [serverFault, cut, cutEnd]],
    ["failed", [cut, serverFault, ended("Prompt is too long · automatic compaction failed: API Error: 500 server_error")]],
    ["failed", [cut, serverFault, cutEnd]],
    ["failed", [cut, ended("API Error: 502")]],
    ["failed", [cut, cutEnd, ended("API Error: 502")]],
    ["failed", [cut]],
    ["failed", [status({ compact_result: "failed", compact_error: "too_few_groups" })]],
    ["failed", [{ type: "result", subtype: "success", result: "compact_boundary: exceeded the 4096 output token maximum" }]],
    ["failed", [status({ compact_result: "success" })]],
    ["failed", []],
  ];
  for (const [expected, events] of rows) assert.equal(compactionOf(lines(events)), expected);
});

describe("overflow with a simulated client", () => {
  interface Start { readonly argv: readonly string[]; readonly tokens: number; readonly timeoutMs: number; send(body: object): Promise<{ status: number }> }
  const after = (argv: readonly string[], flag: string) => argv[argv.indexOf(flag) + 1];
  const SHORT = { messages: [{ role: "user", content: "short" }] };
  /** The first start sends one request. The second start sends `sends` requests, and then gives `events`. */
  const check = async (t: TestContext, events: readonly unknown[], sends = 0) => {
    const starts: Start[] = [];
    const replies: number[] = [];
    const report = await dryRun(t, { fakeClient: async (start: Start) => {
      starts.push(start);
      const resumed = start.argv.includes("--resume");
      for (let sent = 0; sent < (resumed ? sends : 1); sent++) {
        // The first request of the second start has the long prompt. The relay refuses it.
        const body = resumed && sent < 2 ? { messages: [{ role: "user", content: start.argv.at(-1) }] } : SHORT;
        replies.push((await start.send({ ...body, max_tokens: start.tokens })).status);
      }
      return { code: resumed ? 1 : 0, signal: null, stdout: resumed ? lines(events) : "", stderr: "" };
    } });
    return { report, starts, replies, row: report?.cases.find((item: { name: string }) => item.name === "overflow") };
  };

  it("continues one session with a prompt larger than the context, within the limits of the case", async (t) => {
    const { report, starts, replies, row } = await check(t, [status({ compact_result: "success" }), boundary], 6);
    assert.deepEqual({ success: report?.success, failure: report?.failure }, { success: true, failure: undefined });
    assert.deepEqual({ result: row?.result, compaction: row?.compaction, relay: row?.relay, chats: row?.chats },
      { result: "passed", compaction: "passed", relay: 8, chats: 6 });
    assert.deepEqual(replies, [200, 400, 400, 200, 200, 200, 200]);
    assert.deepEqual(starts.map(({ tokens, timeoutMs }) => ({ tokens, timeoutMs })), Array(2).fill({ tokens: 4096, timeoutMs: 1_500_000 }));
    const [first, second] = starts;
    assert.ok(first && second);
    assert.equal(after(second.argv, "--resume"), after(first.argv, "--session-id"));
    assert.ok(starts.every(({ argv }) => !argv.includes("--no-session-persistence") && after(argv, "--output-format") === "stream-json"));
    assert.ok((second.argv.at(-1)?.length ?? 0) / 4 > 65_536);
  });

  it("stops at the ninth relay request", async (t) => {
    const { report, row } = await check(t, [boundary], 7);
    assert.deepEqual({ failure: report?.failure, relay: row?.relay, result: row?.result }, { failure: "case_cap", relay: 8, result: "failed" });
  });

  for (const [name, events, expected] of [
    ["a summary that did not end", [cut, cutEnd], { failure: "summary_incomplete", result: "unproven", compaction: "unproven" }],
    ["a client that does not compact", [status({ compact_result: "failed", compact_error: "too_few_groups" })], { failure: "case_failed", result: "failed", compaction: "failed" }],
    ["a different error after a summary that did not end", [cut, ended("API Error: 502")], { failure: "case_failed", result: "failed", compaction: "failed" }],
  ] as const) it(`gives ${expected.failure} for ${name}`, async (t) => {
    const { report, row } = await check(t, events);
    assert.equal(report?.success, false);
    assert.deepEqual({ failure: report?.failure, result: row?.result, compaction: row?.compaction }, expected);
  });
});

for (const [name, fault, direct, failure] of [
  ["passes the overflow cases when the server refuses a long history", undefined, "passed", undefined],
  ["fails the overflow cases when the server cuts a long history and replies with status 200", "cut_prompt", "failed", "case_failed"],
] as const) it(name, async (t) => {
  const report = await dryRun(t, { fakeFault: fault });
  for (const id of ["overflow", "second_model"]) {
    const row = report?.cases.find((item: { name: string }) => item.name === id);
    assert.deepEqual({ result: row?.result, direct: row?.direct, relayOverflow: row?.relayOverflow, chats: row?.chats },
      { result: direct, direct, relayOverflow: "passed", chats: 1 }, id);
  }
  assert.equal(report?.failure, failure);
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
  const report = await dryRun(t, { fakeFault: "anthropic" });
  assert.equal(report?.failure, "anthropic_send");
  assert.equal(report?.anthropic, 1);
  assert.equal(report?.success, false);
});

it("refuses a seventh tool call before the client can act on it", async (t) => {
  const report = await dryRun(t, { fakeFault: "tool_cap" });
  assert.equal(report?.failure, "case_cap");
  assert.deepEqual(report?.cases.find((row: { name: string }) => row.name === "client")?.tools, 6);
  assert.equal(report?.cases.find((row: { name: string }) => row.name === "client")?.relay, 1);
});

it("fails on a new top-level client key", async (t) => {
  const report = await dryRun(t, { fakeFault: "unknown_key" });
  assert.equal(report?.failure, "body_keys");
  assert.equal(report?.success, false);
  assert.ok(report?.bodies.some((body: { top: string[] }) => body.top.includes("new_field")));
});

it("finds the process of a real listener", { skip: process.platform !== "darwin" }, async (t) => {
  const { listenerPids } = await import(safetyPath);
  const holder = createServer();
  holder.listen(0, "127.0.0.1");
  await once(holder, "listening");
  t.after(() => holder.close());
  const address = holder.address();
  assert.ok(typeof address === "object" && address !== null);
  assert.deepEqual(await listenerPids(address.port), [process.pid]);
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
  const ports = await reservedPorts(t);
  const root = await evidenceRoot(t);
  const code = await main(["--evidence-root", root], {
    env: { CI: "true" }, stdinIsTTY: false, stdoutIsTTY: false, ask: async () => assert.fail("The dry run must not prompt"),
    out: () => {}, run: async (args: Parameters<typeof runCheck>[0]) => (await runCheck(args, { ports }))?.success === true,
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
  assert.ok(report.bodies.every((body: { thinking: string[]; tool: string[] }) =>
    body.thinking.includes("display") && body.tool.includes("defer_loading")));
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
