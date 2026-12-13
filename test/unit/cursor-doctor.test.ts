import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { loadConfig } from "../../src/config.js";
import { createCursorRunner, type CursorSpawn } from "../../src/cursor-runner.js";
import { runDoctor, type DoctorIO } from "../../src/doctor.js";
import { err, ok } from "../../src/result.js";

const binaryPath = "/fixture/canonical/fake-cursor-agent";
const neutralCwd = "/fixture/state/cursor-cwd";
const cliConfigDir = "/fixture/state/cursor-config/3000/cli";
const catalog = "Available models\n\ncomposer-2.5 - ​Fixture label\nclaude-opus-5-5-high - Fixture label\nunknown-model - Fixture label\n\nTip: fixture tip\n";
const replies = { "--version": "2026.11.9-build Fixture account\n", status: "Logged in\n", models: catalog };

type Replies = Readonly<Record<string, string | null>>;
const fixture = (output: Replies = replies) => {
  const calls: Parameters<CursorSpawn>[] = [];
  const commands = new Map<number, string>();
  const signals: Array<readonly [string | undefined, NodeJS.Signals | 0]> = [];
  const runner = createCursorRunner(binaryPath, { neutralCwd, cliConfigDir }, {
    env: { HOME: "/fixture/home", LC_ALL: "C", CURSOR_CONFIG_DIR: "/fixture/ignored", UNSHARED: "fixture" },
    spawn: (...args) => {
      calls.push(args);
      const pid = 12345 + calls.length;
      const command = args[1][0] ?? "";
      commands.set(pid, command);
      const child = Object.assign(new EventEmitter(), {
        pid, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      child.stdin.once("finish", () => {
        const text = output[command];
        if (text === null) return;
        child.stdout.end(text ?? "");
        child.stderr.end("Fixture stderr");
        child.emit("close", 0, null);
      });
      return child;
    },
    signalGroup: (pid, signal) => { signals.push([commands.get(pid), signal]); return false; },
  });
  return { calls, signals, cursorRunner: ok({ binaryPath, runner }) };
};

const examine = async (cursorRunner: NonNullable<DoctorIO["cursorRunner"]>,
  providers: { readonly cursor?: { readonly enabled?: boolean; readonly allowPaidModels?: boolean };
    readonly gemini?: { readonly enabled?: boolean } } = { cursor: { allowPaidModels: false } },
  pins: readonly string[] = []) => {
  const loaded = loadConfig({ configPath: "fixture.json", globalConfigPath: false, env: {}, homeDir: "/fixture/home",
    readFile: () => JSON.stringify({ providers }) });
  assert.ok(loaded.ok);
  const lines: string[] = [];
  const hosts: string[] = [];
  let keychainCalls = 0;
  const files = new Map(pins.map((model, i) => [`agent-${i}.md`, `---\nmodel: ${model}\n---\n`]));
  const code = await runDoctor(loaded.value.config, "fixture.json", true, {
    write: (line) => lines.push(line),
    readAuthFile: async () => { throw Object.assign(new Error("fixture"), { code: "ENOENT" }); },
    httpGet: async () => ({ ok: true, status: 200, body: '{"name":"subswitch","version":"0.0.0"}' }),
    tlsConnect: async (host) => { hosts.push(host); return { kind: "reachable" }; },
    color: false, listAgentFiles: async () => [...files.keys()], readTextFile: async (path) => files.get(path) ?? "",
    cursorRunner,
    keychainReader: { probe: async () => { keychainCalls++; return err("missing"); } },
  }, loaded.value.configuredProviders);
  return { code, report: lines.filter((line) => !line.startsWith("  codex.authFile:")).join("\n"), hosts, keychainCalls };
};

it("shows only checked Cursor values and uses the neutral runner forms", async () => {
  const { calls, cursorRunner } = fixture();
  const { code, report, hosts } = await examine(cursorRunner);
  assert.equal(code, 0);
  assert.match(report, /cursor\.binary: +"?\/fixture\/canonical\/fake-cursor-agent"?/);
  assert.match(report, /cursor version: +2026\.11\.9\n/);
  assert.match(report, /cursor sign-in: +signed in\n/);
  assert.match(report, /cursor paid models: +disabled .*1 base pool available.*providers\.cursor\.allowPaidModels/);
  assert.doesNotMatch(report, /Fixture|cursor TLS:|cursor\.baseUrl:/);
  assert.deepEqual(hosts, ["api.anthropic.com", "chatgpt.com", "api.together.ai"]);
  const env = { HOME: "/fixture/home", LC_ALL: "C", PATH: "/fixture/canonical:/usr/bin:/bin:/usr/sbin:/sbin",
    CURSOR_CONFIG_DIR: cliConfigDir };
  assert.deepEqual(calls, ["--version", "status", "models"].map((arg) => [binaryPath, [arg], { cwd: neutralCwd, env }]));
});

it("reports sign-in from a masked status capture without account or team text", async () => {
  const status = "\r\n  \r\n✓ Logged in as [masked account]\r\nTeam: [masked team]\r\n";
  const { cursorRunner } = fixture({ ...replies, status, "--version": "Fixture build 2026.11.9\n" });
  const { code, report } = await examine(cursorRunner);
  assert.match(report, /cursor sign-in: +signed in\n/);
  assert.match(report, /cursor version: +unknown\n/);
  assert.doesNotMatch(report, /masked account|masked team|Fixture build|Team:/);
  assert.equal(code, 0);
});

for (const [label, status] of [["plain", "Not logged in\n"], ["marked", "✗ Not logged in\n"]] as const) {
  it(`fails a ${label} signed-out status`, async () => {
    const { cursorRunner } = fixture({ ...replies, status });
    const { code, report } = await examine(cursorRunner);
    assert.match(report, /cursor sign-in: +FAIL .*signed out/);
    assert.equal(code, 1);
  });
}

for (const [label, status] of [
  ["empty", " \n\t\n"], ["garbled", "�@!\n"], ["later match", "Unexpected line\nLogged in\n"],
  ["partial match", "Logged in as \n"], ["leading letters", "错误 Logged in\n"],
] as const) {
  it(`warns for ${label} status output`, async () => {
    const { cursorRunner } = fixture({ ...replies, status });
    const { code, report } = await examine(cursorRunner);
    assert.match(report, /cursor sign-in: +WARN .*unknown/);
    assert.equal(code, 0);
  });
}

for (const [name, response] of [["byte cap", `Logged in\n${"x".repeat(4 * 1024)}`], ["timeout", null]] as const) {
  it(`stops a status command at the ${name} and warns`, { timeout: 9000 }, async () => {
    const { cursorRunner, signals } = fixture({ ...replies, status: response });
    const { code, report } = await examine(cursorRunner);
    assert.match(report, /cursor sign-in: +WARN .*unknown/);
    assert.deepEqual(signals.filter(([, signal]) => signal !== 0), [["status", "SIGTERM"]]);
    assert.equal(code, 0);
  });
}

for (const [fault, text] of [["binary_missing", /providers\.cursor\.binaryPath/],
  ["state_folder", /Subswitch could not use a private Cursor state folder\./]] as const) {
  it(`fails doctor with fixed text for ${fault}`, async () => {
    const { code, report } = await examine(err(fault));
    assert.match(report, /cursor\.binary: +FAIL/);
    assert.match(report, text);
    assert.doesNotMatch(report, /cursor (version|sign-in|paid models):/);
    assert.equal(code, 1);
  });
}

it("reports a paid pin as info and leaves the three exact base pool pins alone (TP-93)", async () => {
  const { cursorRunner } = fixture();
  const { code, report } = await examine(cursorRunner, { cursor: { allowPaidModels: true } }, ["cursor:claude-opus-5-5-high", "cursor:composer-2.5",
    "cursor:cursor-grok-4.5-high", "cursor:cursor-grok-4.6-high"]);
  assert.match(report, /agent model: +info .*cursor:claude-opus-5-5-high" is outside the Cursor base pool and can incur charges on your Cursor account\n/);
  assert.doesNotMatch(report, /agent-[123]\.md/);
  assert.equal(code, 0);
});

it("does not report charges for a paid pin with explicit opt-out (TP-100)", async () => {
  const { cursorRunner } = fixture();
  const { report } = await examine(cursorRunner, { cursor: { allowPaidModels: false } }, ["cursor:claude-opus-5-5-high"]);
  assert.doesNotMatch(report, /agent model:/);
});

it("TP-128: text doctor accepts auto provider pins without a sign-in check", async () => {
  const { calls, cursorRunner } = fixture();
  const pins = ["gemini:carbon", "cursor:composer", "kimi", "cursor:claude-opus-5-5-high"];
  const { code, report, hosts, keychainCalls } = await examine(cursorRunner, {}, pins);
  assert.equal(code, 0);
  assert.doesNotMatch(report, /provider is not configured|can incur charges|cursor sign-in:/);
  assert.equal(keychainCalls, 0);
  assert.equal(calls.length, 0);
  assert.ok(!hosts.includes("api.kimi.ai") && !hosts.includes("daily-cloudcode-pa.googleapis.com"));

  const configured = await examine(cursorRunner, { cursor: {}, gemini: {} }, pins);
  assert.match(configured.report, /cursor sign-in: +signed in/);
  assert.equal(configured.keychainCalls, 1);
  assert.deepEqual(calls.map(([, args]) => args[0]), ["--version", "status", "models"]);
});

it("TP-128: explicit off does not suppress an unconfigured agent finding", async () => {
  const { calls, cursorRunner } = fixture();
  const result = await examine(cursorRunner, { cursor: { enabled: false }, gemini: { enabled: false } },
    ["gemini:carbon", "cursor:composer"]);
  assert.equal(result.code, 1);
  assert.equal(result.report.match(/provider is not configured/g)?.length, 2);
  assert.equal(result.keychainCalls, 0);
  assert.deepEqual(calls, []);
});

it("gives no paid-model finding for an agent pinned to cursor:composer (TP-48)", async () => {
  const { cursorRunner } = fixture();
  const { code, report } = await examine(cursorRunner, { cursor: {} }, ["cursor:composer"]);
  assert.doesNotMatch(report, /agent model:/);
  assert.equal(code, 0);
});

it("counts only verified paid CLI IDs and checks pins at their default wire ID", async () => {
  const { cursorRunner } = fixture();
  const { code, report } = await examine(cursorRunner, { cursor: { allowPaidModels: true } },
    ["cursor:grok", "cursor:claude-opus-5-5", "cursor:unknown-model"]);
  assert.match(report, /cursor paid models: +enabled \(1 paid available\)/);
  assert.doesNotMatch(report, /agent-0\.md/);
  assert.match(report, /"cursor:claude-opus-5-5" is outside the Cursor base pool and can incur charges/);
  assert.match(report, /"cursor:unknown-model" has no verified Cursor billing and cannot run/);
  assert.equal(code, 0);
});
