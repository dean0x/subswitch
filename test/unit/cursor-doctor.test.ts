import assert from "node:assert/strict";
import { it } from "node:test";
import { formatCursorModels } from "../../src/cli-report.js";
import { loadConfig } from "../../src/config.js";
import { CURSOR_COMMAND_ERRORS } from "../../src/cursor-errors.js";
import type { CursorHostFault } from "../../src/cursor-host.js";
import { runDoctor, type DoctorIO } from "../../src/doctor.js";
import { err, ok } from "../../src/result.js";

type Cursor = NonNullable<DoctorIO["cursor"]>;
type SignIn = Awaited<ReturnType<Cursor["signInState"]>>;
interface Providers { readonly cursor?: { readonly enabled?: boolean; readonly allowPaidModels?: boolean } }

const SIGNED_IN: SignIn = ok({ source: "stored", expiresAtMs: Date.UTC(2099, 0, 2) });
const load = (providers: Providers) => {
  const loaded = loadConfig({ configPath: "fixture.json", globalConfigPath: false, env: {}, homeDir: "/fixture/home",
    readFile: () => JSON.stringify({ providers }) });
  assert.ok(loaded.ok);
  return loaded.value;
};

const examine = async (providers: Providers, pins: readonly string[] = [], signIn: SignIn = SIGNED_IN,
  sdk: ReturnType<Cursor["locateSdk"]> = ok({ version: "1.6.1" })) => {
  const loaded = load(providers);
  const lines: string[] = [];
  const hosts: string[] = [];
  const calls: string[] = [];
  const files = new Map(pins.map((model, i) => [`agent-${i}.md`, `---\nmodel: ${model}\n---\n`]));
  const code = await runDoctor(loaded.config, "fixture.json", true, {
    write: (line) => lines.push(line),
    readAuthFile: async () => { throw Object.assign(new Error("fixture"), { code: "ENOENT" }); },
    httpGet: async () => ({ ok: true, status: 200, body: '{"name":"subswitch","version":"0.0.0"}' }),
    tlsConnect: async (host) => { hosts.push(host); return { kind: "reachable" }; },
    color: false, listAgentFiles: async () => [...files.keys()], readTextFile: async (path) => files.get(path) ?? "",
    cursor: {
      locateSdk: () => { calls.push("sdk"); return sdk; },
      signInState: async () => { calls.push("host"); return signIn; },
    },
  }, loaded.configuredProviders);
  return { code, report: lines.filter((line) => !line.startsWith("  codex.authFile:")).join("\n"), hosts, calls };
};
const rowsOf = (report: string) => report.split("\n").filter((line) => /^ {2}cursor[ .]/.test(line));

it("shows the SDK, the source and the end of the sign-in and the paid setting, and asks no Cursor address", async () => {
  const stored = await examine({ cursor: {} });
  assert.equal(stored.code, 0);
  assert.deepEqual(rowsOf(stored.report), ["  cursor SDK:         1.6.1",
    "  cursor sign-in:     stored sign-in (expires 2099-01-02T00:00:00.000Z)",
    "  cursor paid models: disabled — providers.cursor.allowPaidModels"]);
  assert.deepEqual(stored.hosts, ["api.anthropic.com", "chatgpt.com", "api.together.ai"]);
  assert.deepEqual(stored.calls, ["sdk", "host"]);
  const env = await examine({ cursor: { allowPaidModels: true } }, [], ok({ source: "env" }));
  assert.equal(env.code, 0);
  assert.deepEqual(rowsOf(env.report).slice(1), ["  cursor sign-in:     CURSOR_API_KEY (from this shell; Cursor did not check it)",
    "  cursor paid models: enabled — providers.cursor.allowPaidModels"]);
});

it("fails with the fixed row of each host fault, and a signed-out state says how to sign in", async () => {
  const out = await examine({ cursor: {} }, [], ok({ source: "signed_out" }));
  assert.equal(out.code, 1);
  assert.equal(rowsOf(out.report)[1],
    "  cursor sign-in:     FAIL (Subswitch has no valid Cursor sign-in. Run `subswitch login cursor`, or set CURSOR_API_KEY.)");
  const labels: Partial<Record<CursorHostFault, string>> = { sdk_missing: "SDK", sdk_incompatible: "SDK",
    signed_out: "sign-in", key_refused: "sign-in", auth_file_unavailable: "sign-in", auth_file_unsafe: "sign-in" };
  for (const [code, text] of Object.entries(CURSOR_COMMAND_ERRORS)) {
    const fault = code as CursorHostFault;
    const result = await examine({ cursor: {} }, [], err(fault));
    assert.equal(result.code, 1, code);
    assert.equal(rowsOf(result.report)[1], `  ${`cursor ${labels[fault] ?? "host"}:`.padEnd(19)} FAIL (${text})`);
  }
});

it("starts no host when the SDK is absent or not compatible", async () => {
  for (const fault of ["sdk_missing", "sdk_incompatible"] as const) {
    const { code, report, calls } = await examine({ cursor: {} }, [], SIGNED_IN, err(fault));
    assert.equal(code, 1);
    assert.deepEqual(rowsOf(report), [`  cursor SDK:         FAIL (${CURSOR_COMMAND_ERRORS[fault]})`]);
    assert.deepEqual(calls, ["sdk"]);
  }
});

it("reports a paid pin as info and leaves the three exact base pool pins alone (TP-93)", async () => {
  const { code, report } = await examine({ cursor: { allowPaidModels: true } }, ["cursor:claude-opus-5-5-high", "cursor:composer-2.5",
    "cursor:cursor-grok-4.5-high", "cursor:cursor-grok-4.6-high"]);
  assert.match(report, /agent model: +info .*cursor:claude-opus-5-5-high" is outside the Cursor base pool and can incur charges on your Cursor account\n/);
  assert.doesNotMatch(report, /agent-[123]\.md/);
  assert.equal(code, 0);
});

it("does not report charges for a paid pin with explicit opt-out (TP-100)", async () => {
  const { report } = await examine({ cursor: { allowPaidModels: false } }, ["cursor:claude-opus-5-5-high"]);
  assert.doesNotMatch(report, /agent model:/);
});

it("TP-128: text doctor accepts auto provider pins without a sign-in check", async () => {
  const pins = ["cursor:composer", "kimi", "cursor:claude-opus-5-5-high"];
  const { code, report, hosts, calls } = await examine({}, pins);
  assert.equal(code, 0);
  assert.doesNotMatch(report, /provider is not configured|can incur charges|cursor sign-in:/);
  assert.deepEqual(calls, []);
  assert.deepEqual(hosts, ["api.anthropic.com", "chatgpt.com", "api.together.ai"]);

  const configured = await examine({ cursor: {} }, pins);
  assert.match(configured.report, /cursor sign-in: +stored sign-in/);
  assert.deepEqual(configured.calls, ["sdk", "host"]);
});

it("TP-128: reports an unconfigured Cursor pin without a sign-in check", async () => {
  const result = await examine({ cursor: { enabled: false } }, ["cursor:composer"]);
  assert.equal(result.code, 0);
  assert.match(result.report, /agent model: +info .*provider is not configured/);
  assert.deepEqual(result.calls, []);
});

it("gives no paid-model finding for an agent pinned to cursor:composer (TP-48)", async () => {
  const { code, report } = await examine({ cursor: {} }, ["cursor:composer"]);
  assert.doesNotMatch(report, /agent model:/);
  assert.equal(code, 0);
});

it("checks pins at their default wire ID", async () => {
  const { code, report } = await examine({ cursor: { allowPaidModels: true } },
    ["cursor:grok", "cursor:claude-opus-5-5", "cursor:unknown-model"]);
  assert.doesNotMatch(report, /agent-0\.md/);
  assert.match(report, /"cursor:claude-opus-5-5" is outside the Cursor base pool and can incur charges/);
  assert.match(report, /"cursor:unknown-model" has no verified Cursor billing and cannot run/);
  assert.equal(code, 0);
});

it("models gives one row for each host fault and the plan sentence only with an account list", () => {
  const { config } = load({ cursor: {} });
  for (const [code, text] of Object.entries(CURSOR_COMMAND_ERRORS)) {
    assert.deepEqual(formatCursorModels(config, err(code as CursorHostFault)),
      [`  cursor:<model-id> or grok-build:<model-id>  →  base pool only; model list unknown: ${text}`]);
  }
  assert.equal(formatCursorModels(config, ok([])).length, 2);
  assert.equal(formatCursorModels(config).length, 1);
  // A list for a route that is off changes nothing.
  assert.deepEqual(formatCursorModels(load({ cursor: { enabled: false } }).config, ok([{ id: "grok-4.7", name: "Fixture" }])),
    ["  cursor:<model-id> or grok-build:<model-id>  →  turned off (enabled: false)"]);
});
