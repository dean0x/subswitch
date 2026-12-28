import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { mkdtemp, mkdir, readdir, writeFile, rm, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { AGY_ERRORS } from "../../src/agy-errors.js";
import { inspectGrok, type GrokCommandDeps } from "../../src/grok-doctor.js";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import type { AgyRunner } from "../../src/agy-runner.js";
import { prepareAgyWorkspaces, type AgyWorkspaceFault } from "../../src/agy-workspace.js";
import { listenServer } from "../../src/server.js";
import {
  grokCheck,
  probeSubswitch,
  probeTlsReachable,
  makeLiveHttpGet,
  runDoctor,
  makeLiveListAgentFiles,
  PROVIDER_AUTH_INSPECTORS,
  type DoctorAuthInspection,
  type HttpGetResult,
  type TlsStatus,
  type DoctorIO,
} from "../../src/doctor.js";
import { err, ok } from "../../src/result.js";
import { registerExactCredential } from "../../src/errors.js";
import { loadConfig, providerConfigFor, type Config } from "../../src/config.js";
import { NO_KEY, PROVIDER_KEY_SPECS } from "../../src/api-key-specs.js";
import { PROVIDER_IDS, type ProviderId, type RoutingTable } from "../../src/models.js";
import { checkAgentModels } from "../../src/agent-scan.js";
import { TOGETHER_API_KEY_ENV } from "../../src/together-auth.js";
import { buildTestDeps, refusingProviderDeps } from "../helpers/server-deps.js";
import { parseOllamaTagsReply, projectOllamaShowEvidence } from "../../src/ollama-discovery.js";
import { ollamaSnapshotLocation, stageOllamaSnapshot } from "../../src/ollama-snapshot.js";
import { parseOllamaAddress } from "../../src/ollama-address.js";
import { ollamaShowForbidden, ollamaShowReply } from "../fixtures/ollama-replies.js";
import { doctorEndpoint, doctorEvidence, doctorInstall, doctorOwner, doctorTag, doctorVersion, noOllama } from "../helpers/ollama-doctor.js";

const healthResponse = (modelRedirects?: unknown): DoctorIO["httpGet"] => async () => ({
  ok: true,
  status: 200,
  body: JSON.stringify({ name: "subswitch", version: "0.1.0", modelRedirects }),
});

describe("probeSubswitch", () => {
  it("returns running when the health endpoint responds with the subswitch shape", async () => {
    const httpGet = async (): Promise<HttpGetResult> => ({
      ok: true,
      status: 200,
      body: JSON.stringify({ name: "subswitch", version: "0.1.0" }),
    });
    const result = await probeSubswitch(4141, { httpGet });
    assert.equal(result.kind, "running");
    if (result.kind === "running") {
      assert.equal(result.name, "subswitch");
      assert.equal(result.version, "0.1.0");
    }
  });

  it("parses the live redirect summary at the rule and identifier limits on a browser-excluded port", async (t) => {
    const redirects = Array.from({ length: 16 }, (_, index) => ({
      kind: "on", source: `claude-${String(index).padStart(2, "0")}-${"x".repeat(118)}`,
      provider: "together", id: "x".repeat(191), metered: true,
    }));
    let body = JSON.stringify({ name: "subswitch", version: "test", modelRedirects: redirects });
    const server = createServer((_req, res) => res.end(body));
    const probe = { httpGet: makeLiveHttpGet() };
    for (const port of [10080, 6667, 6000]) {
      const listening = await listenServer(server, port, "127.0.0.1");
      if (!listening.ok && listening.error.code === "EADDRINUSE") continue;
      assert.ok(listening.ok);
      t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
      const result = await probeSubswitch(port, probe);
      assert.equal(result.kind, "running");
      assert.deepEqual(result.redirects, redirects);
      body = body.padEnd(8193, " ");
      assert.deepEqual(await probeSubswitch(port, probe), { kind: "not_subswitch" });
      return;
    }
    assert.fail("No free test port");
  });

  it("discards an invalid redirect summary but still recognizes the live relay", async () => {
    const invalid = [{ kind: "on", source: "claude-opus-5-5", provider: "together", id: "fixture/model", metered: "yes" }];
    const result = await probeSubswitch(9999, { httpGet: healthResponse(invalid) });
    assert.deepEqual(result, { kind: "running", name: "subswitch", version: "0.1.0" });
  });

  it("returns connection_refused when nothing is listening on the port", async () => {
    const httpGet = async (): Promise<HttpGetResult> => ({ ok: false, connectionRefused: true });
    const result = await probeSubswitch(4141, { httpGet });
    assert.equal(result.kind, "connection_refused");
  });

  it("reports a refused connection through the live HTTP probe", async () => {
    const server = createServer();
    assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
    const address = server.address();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.ok(address && typeof address !== "string");

    const result = await probeSubswitch(address.port, { httpGet: makeLiveHttpGet() });
    assert.deepEqual(result, { kind: "connection_refused" });
  });

  it("returns not_subswitch when a different service responds with a non-subswitch body", async () => {
    const httpGet = async (): Promise<HttpGetResult> => ({
      ok: true,
      status: 200,
      body: JSON.stringify({ name: "nginx", version: "1.0.0" }),
    });
    const result = await probeSubswitch(4141, { httpGet });
    assert.equal(result.kind, "not_subswitch");
  });

  it("returns not_subswitch when the response is non-200", async () => {
    const httpGet = async (): Promise<HttpGetResult> => ({
      ok: true,
      status: 404,
      body: "{}",
    });
    const result = await probeSubswitch(4141, { httpGet });
    assert.equal(result.kind, "not_subswitch");
  });

  it("returns not_subswitch when the response body is not JSON", async () => {
    const httpGet = async (): Promise<HttpGetResult> => ({
      ok: true,
      status: 200,
      body: "not json at all",
    });
    const result = await probeSubswitch(4141, { httpGet });
    assert.equal(result.kind, "not_subswitch");
  });

  it("returns not_subswitch on non-connection-refused network errors", async () => {
    const httpGet = async (): Promise<HttpGetResult> => ({
      ok: false,
      connectionRefused: false,
      message: "timeout",
    });
    const result = await probeSubswitch(4141, { httpGet });
    assert.equal(result.kind, "not_subswitch");
  });

  it("uses the correct URL based on the port argument", async () => {
    let capturedUrl = "";
    const httpGet = async (url: string): Promise<HttpGetResult> => {
      capturedUrl = url;
      return { ok: false, connectionRefused: true };
    };
    await probeSubswitch(9999, { httpGet });
    assert.equal(capturedUrl, "http://127.0.0.1:9999/__subswitch/health");
  });
});

describe("probeTlsReachable", () => {
  it("returns reachable when the TLS connect succeeds", async () => {
    const tlsConnect = async (): Promise<TlsStatus> => ({ kind: "reachable" });
    const result = await probeTlsReachable("api.anthropic.com", { tlsConnect });
    assert.equal(result.kind, "reachable");
  });

  it("returns unreachable when the TLS connect fails", async () => {
    const tlsConnect = async (): Promise<TlsStatus> => ({
      kind: "unreachable",
      message: "ECONNREFUSED",
    });
    const result = await probeTlsReachable("api.anthropic.com", { tlsConnect });
    assert.equal(result.kind, "unreachable");
    if (result.kind === "unreachable") {
      assert.equal(result.message, "ECONNREFUSED");
    }
  });

  it("passes the host and port 443 to the tlsConnect dep", async () => {
    let capturedHost = "";
    let capturedPort = 0;
    const tlsConnect = async (host: string, port: number): Promise<TlsStatus> => {
      capturedHost = host;
      capturedPort = port;
      return { kind: "reachable" };
    };
    await probeTlsReachable("chatgpt.com", { tlsConnect });
    assert.equal(capturedHost, "chatgpt.com");
    assert.equal(capturedPort, 443);
  });
});

// ---------------------------------------------------------------------------
// runDoctor — verdict line + exit code tests
// ---------------------------------------------------------------------------

/**
 * Returns a Config built from loadConfig with an empty file — identical to what
 * a user gets with no config options set.  Cannot drift from loadConfig's real
 * defaults because it IS loadConfig's real defaults.
 *
 * Pattern from test/unit/codex-handler.test.ts lines 104-106.
 */
const defaultConfig = (): Config => {
  const result = loadConfig({ configPath: "inline-test.json", readFile: () => "{}", env: {} });
  if (!result.ok) throw new Error(`loadConfig failed with empty config: ${result.error.message}`);
  return result.value.config;
};

const allPassIO = (lines: string[]) => ({
  ollama: noOllama,
  write: (line: string) => lines.push(line),
  readAuthFile: async (): Promise<string> =>
    // Minimal valid auth JSON that inspectAuthFile will parse successfully.
    // AuthFileSchema expects { tokens: { access_token, refresh_token } }.
    JSON.stringify({
      tokens: {
        access_token: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.sig",
        refresh_token: "ref",
      },
      auth_mode: "oauth",
    }),
  httpGet: async (): Promise<HttpGetResult> => ({
    ok: true,
    status: 200,
    body: JSON.stringify({ name: "subswitch", version: "0.1.0" }),
  }),
  tlsConnect: async (): Promise<TlsStatus> => ({ kind: "reachable" }),
  color: false,
  // No agent files by default — tests that need agent scan behaviour inject their own.
  listAgentFiles: async (): Promise<readonly string[]> => [],
  readTextFile: async (): Promise<string> => "",
});

type AgyLayoutFault = Extract<ReturnType<AgyRunner["checkLayout"]>, { ok: false }>["error"];
type AgyVersionFault = Extract<Awaited<ReturnType<AgyRunner["checkVersion"]>>, { ok: false }>["error"];
type AgyDoctorFault = { readonly layout?: AgyLayoutFault; readonly version?: AgyVersionFault; readonly workspace?: AgyWorkspaceFault["cause"] };

const agyDoctor = (fault: AgyDoctorFault = {}) => {
  const calls: string[] = [];
  const binaryPath = "/fixture/bin/agy";
  const install = { binaryPath, layout: "native" as const };
  const workspace = { cwd: "/fixture/workspace", bridgeName: "ssaaaaaaaaaaaaaaaa", evidencePath: "/fixture/evidence" };
  return { calls, binaryPath, deps: {
    runner: {
      checkLayout: () => { calls.push("layout"); return fault.layout ? err(fault.layout) : ok(install); },
      checkVersion: async (cwd: string) => { calls.push(`version ${cwd}`); return fault.version
        ? err(fault.version) : ok({ ...install, version: "1.6.1" }); },
    },
    prepareWorkspaces: async () => ok({
      create: async () => { calls.push("create"); return ok(workspace); },
      check: async () => { calls.push("check"); return fault.workspace
        ? err({ code: "controls_unavailable", cause: fault.workspace } as const) : ok(undefined); },
      remove: async () => { calls.push("remove"); return ok(undefined); },
    }),
  } };
};

it("reports the agy start checks without checking sign-in or claiming live proof", async () => {
  const lines: string[] = [];
  const { binaryPath, deps, calls } = agyDoctor();
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers: { agy: {} } }) });
  assert.ok(loaded.ok);
  const { config, configuredProviders } = loaded.value;
  const exit = await runDoctor(config, "fixture", true, { ...allPassIO(lines), agy: deps }, configuredProviders);
  assert.equal(exit, 0);
  assert.ok(lines.some(line => line.startsWith("  agy.binary:") && line.endsWith(JSON.stringify(binaryPath))));
  const report = lines.join("\n");
  assert.match(report, /^  agy layout:\s+native$/m);
  assert.match(report, /^  agy version:\s+1\.6\.1$/m);
  assert.match(report, /^  agy sign-in:\s+not checked$/m);
  assert.doesNotMatch(report, /agy terms|agy data flow|antigravity\.google\/terms|prompts go to Google/);
  assert.match(report, /^  agy start self-check:\s+OK \(local checks only\)$/m);
  assert.match(report, /^  agy tool prevention:\s+not proven for every tool class$/m);
  assert.deepEqual(lines.filter(line => /^\s*[A-G]\. /.test(line)).map(line => line.trim()), [
    "A. Built-ins with a permission request: unknown",
    "B. Built-ins without a permission request: unknown",
    "C. Built-ins approved by user rules: unknown",
    "D. Reads and writes in the workspace: unknown",
    "E. Tools of user MCP servers: unknown",
    "F. Relay bridge tools: unknown",
    "G. Client-side ACP methods: unknown",
  ]);
  assert.deepEqual(calls, ["layout", "create", "check", "version /fixture/workspace", "remove"]);
});

const agyLayoutFaults = ["binary_missing", "launcher_unverified"] as const satisfies readonly AgyLayoutFault[];
const agyWorkspaceFaults = ["hook_path_unsafe", "hook_format_unknown", "workspace_unsafe"] as const satisfies readonly AgyWorkspaceFault["cause"][];
const agyVersionFaults = ["binary_missing", "launcher_unverified", "controls_unavailable", "version_unsupported", "start_failed",
  "start_timeout", "relay_shutting_down"] as const satisfies readonly AgyVersionFault[];

for (const { fault, stage, calls: expected, detail } of [
  ...agyLayoutFaults.map(fault => ({ fault, stage: "layout", calls: ["layout"], detail: fault } as const)),
  ...agyWorkspaceFaults.map(fault => ({ fault, stage: "workspace", calls: ["layout", "create", "check", "remove"],
    detail: `controls_unavailable: ${fault}` } as const)),
  ...agyVersionFaults.map(fault => ({ fault, stage: "version", calls: ["layout", "create", "check", "version /fixture/workspace", "remove"],
    detail: fault } as const)),
]) {
  it(`reports the fixed agy ${stage} failure and stops the check: ${fault}`, async () => {
    const lines: string[] = [];
    const { deps, calls } = agyDoctor({ [stage]: fault });
    const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => '{"providers":{"agy":{}}}' });
    assert.ok(loaded.ok);
    const { config, configuredProviders } = loaded.value;
    const exit = await runDoctor(config, "fixture", true, { ...allPassIO(lines), agy: deps }, configuredProviders);
    assert.equal(exit, 1);
    assert.match(lines.join("\n"), new RegExp(`^  agy start self-check:\\s+FAIL \\(${detail}:`, "m"));
    assert.deepEqual(calls, expected);
  });
}

it("reports the missing agy hook and does not check the version", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-doctor-agy-"));
  t.after(() => rm(dir, { recursive: true }));
  const { deps, calls } = agyDoctor();
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => '{"providers":{"agy":{}}}' });
  assert.ok(loaded.ok);
  const { config, configuredProviders } = loaded.value;
  const lines: string[] = [];
  const agy = { ...deps, prepareWorkspaces: () => prepareAgyWorkspaces(dir, 12345, { entryPath: join(dir, "missing-hook.js") }) };
  assert.equal(await runDoctor(config, "fixture", true, { ...allPassIO(lines), agy }, configuredProviders), 1);
  assert.match(lines.join("\n"), /^  agy start self-check:\s+FAIL \([^\n]*hook_path_unsafe/m);
  assert.deepEqual(calls, ["layout"]);
});

for (const [providers, state] of [[{}, "auto"], [{ agy: { enabled: false } }, "off"], [{ agy: {} }, "configured"]] as const) {
  it(`reports an agy pin against the ${state} route`, async () => {
    const lines: string[] = [];
    const { deps, calls } = agyDoctor();
    const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers }) });
    assert.ok(loaded.ok);
    const { config, configuredProviders } = loaded.value;
    const exit = await runDoctor(config, "fixture", true, { ...allPassIO(lines), agy: deps,
      listAgentFiles: async () => ["/fixture/agent.md"], readTextFile: async () => "---\nmodel: agy:neon\n---\n",
    }, configuredProviders);
    assert.equal(exit, 0);
    const output = lines.join("\n");
    assert.equal(output.includes('model "agy:neon" resolves to "gemini-4-neon" but its provider is not configured'), state === "off");
    assert.equal(output.includes('model "agy:neon" uses your agy sign-in in auto mode'), state === "auto");
    if (state === "off") {
      assert.match(output, /^  agy auth:\s+not turned on \(set `providers\.agy\.enabled` to `true`\)$/m);
      assert.deepEqual(calls, []);
    }
  });
}

for (const [layout, found] of [
  [undefined, "program found; sign-in not checked"],
  ["binary_missing", AGY_ERRORS.binary_missing.text],
  ["launcher_unverified", AGY_ERRORS.launcher_unverified.text],
] as const) {
  it(`in auto, reads only the agy install and keeps exit 0: ${layout ?? "found"}`, async () => {
    const lines: string[] = [];
    const { deps, calls } = agyDoctor(layout === undefined ? {} : { layout });
    const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => "{}" });
    assert.ok(loaded.ok);
    const { config, configuredProviders } = loaded.value;
    const agy = { ...deps, prepareWorkspaces: async () => assert.fail("Auto mode must not make a workspace") };
    assert.equal(await runDoctor(config, "fixture", true, { ...allPassIO(lines), agy }, configuredProviders), 0);
    assert.deepEqual(calls, ["layout"]);
    assert.deepEqual(lines.filter(line => line.startsWith("  agy")), [`  agy auth:           auto (no block); ${found}`]);
  });
}

for (const [providers, auto] of [[{}, true], [{ devin: { enabled: false } }, false]] as const) {
  it(`shows the sign-in row for a devin pin only in auto mode: ${JSON.stringify(providers)}`, async () => {
    const lines: string[] = [];
    const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers }) });
    assert.ok(loaded.ok);
    const { config, configuredProviders } = loaded.value;
    const exit = await runDoctor(config, "fixture", true, { ...allPassIO(lines),
      listAgentFiles: async () => ["/fixture/agent.md"], readTextFile: async () => "---\nmodel: devin:swe\n---\n",
    }, configuredProviders);
    assert.equal(exit, 0);
    assert.equal(lines.join("\n").includes(
      'model "devin:swe" uses your Devin CLI sign-in in auto mode. Set providers.devin.enabled to false to turn it off.'), auto);
  });
}

for (const mismatch of ["foreign spec", "wrong kind"] as const) {
  it(`fails a key table mismatch without a read (${mismatch})`, async (t) => {
    const lines: string[] = [];
    const envRead = t.mock.fn(() => "x".repeat(16));
    const env = Object.defineProperty({}, TOGETHER_API_KEY_ENV, { get: envRead });
    const exec = t.mock.fn(async () => ({ stdout: "" }));
    const exit = await runDoctor(defaultConfig(), "fixture", true, {
      ...allPassIO(lines),
      togetherKeyReader: { env, platform: "darwin", exec, setTimer: () => () => {} },
      providerConfigFor: (config, id) => {
        if (id !== "together") return providerConfigFor(config, id);
        if (mismatch === "wrong kind") return providerConfigFor(config, "codex");
        return { ...providerConfigFor(config, id), keySpec: { ...PROVIDER_KEY_SPECS.together } };
      },
    });

    assert.equal(exit, 1);
    assert.match(lines.join("\n"), /together auth:\s+UNAVAILABLE \(internal key table mismatch\)$/m);
    assert.equal(envRead.mock.callCount(), 0);
    assert.equal(exec.mock.callCount(), 0);
  });
}

it("skips the file inspector when a provider without a key has a key credential", async (t) => {
  const lines: string[] = [];
  const io = allPassIO(lines);
  const readAuthFile = t.mock.fn(io.readAuthFile);
  const exit = await runDoctor(defaultConfig(), "fixture", true, {
    ...io, readAuthFile,
    providerConfigFor: (config, id) => providerConfigFor(config, id === "codex" ? "together" : id),
  });

  assert.equal(exit, 1);
  assert.match(lines.join("\n"), /codex auth:\s+UNAVAILABLE \(internal key table mismatch\)$/m);
  assert.equal(readAuthFile.mock.callCount(), 0);
});

it("rejects a Z.ai credential for Codex without a file, env or Keychain read", async (t) => {
  const lines: string[] = [];
  const io = allPassIO(lines);
  const readAuthFile = t.mock.fn(io.readAuthFile);
  const envRead = t.mock.fn(() => undefined);
  const env = Object.defineProperty({}, "SUBSWITCH_ZAI_API_KEY", { get: envRead });
  const exec = t.mock.fn(async () => ({ stdout: "fixture attributes" }));
  const doctorIO: DoctorIO = {
    ...io, readAuthFile,
    zaiKeyReader: { env, platform: "darwin", exec, setTimer: () => () => {} },
  };

  const active = loadConfig({ configPath: "fixture", env: {}, readFile: () => '{"providers":{"zai":{}}}' });
  assert.ok(active.ok);
  await runDoctor(active.value.config, "fixture", true, doctorIO, active.value.configuredProviders);
  assert.deepEqual([readAuthFile.mock.callCount(), envRead.mock.callCount(), exec.mock.callCount()], [1, 1, 1]);
  readAuthFile.mock.resetCalls();
  envRead.mock.resetCalls();
  exec.mock.resetCalls();
  lines.length = 0;

  const exit = await runDoctor(defaultConfig(), "fixture", true, {
    ...doctorIO,
    providerConfigFor: (config, id) => providerConfigFor(config, id === "codex" ? "zai" : id),
  });

  assert.equal(exit, 1);
  assert.match(lines.join("\n"), /codex auth:\s+UNAVAILABLE \(internal key table mismatch\)$/m);
  assert.deepEqual([readAuthFile.mock.callCount(), envRead.mock.callCount(), exec.mock.callCount()], [0, 0, 0]);
});

it("reports an old block of the removed provider with no sign-in check, file row or host probe (TP-14)", async t => {
  const blocks = [undefined, {}, { enabled: false },
    { allowPaidModels: true, binaryPath: "/fixture/bin/agent", aliases: { quick: "composer" } }];
  for (const block of blocks) {
    const lines: string[] = [];
    const loaded = loadConfig({ env: {}, configPath: "inline-test.json", globalConfigPath: false,
      readFile: () => JSON.stringify({ providers: { cursor: block } }) });
    assert.ok(loaded.ok);
    const { config, configuredProviders } = loaded.value;
    const hosts: string[] = [];
    const io = allPassIO(lines);
    const readAuthFile = t.mock.fn(io.readAuthFile);
    const exit = await runDoctor(config, "inline-test.json", true, {
      ...io, readAuthFile, tlsConnect: async (host) => { hosts.push(host); return { kind: "reachable" }; },
    }, configuredProviders);

    const output = lines.join("\n");
    assert.equal(exit, 0, output);
    assert.match(output, /cursor auth:\s+removed$/m);
    assert.equal(/cursor config:\s+An old `providers\.cursor` block does nothing\. You can delete it\.$/m.test(output),
      block !== undefined, output);
    assert.doesNotMatch(output, /cursor(?:\.authFile|\.binary|\.baseUrl| TLS| sign-in| version| paid models):/);
    assert.deepEqual(hosts.sort(), ["api.anthropic.com", "api.together.ai", "chatgpt.com"]);
    assert.equal(readAuthFile.mock.callCount(), 1);
  }
});

it("gives the removed row for an agent file with Composer and no row of that kind for grok (TP-72)", async () => {
  const lines: string[] = [];
  const pins: Readonly<Record<string, string>> = {
    "/project/.claude/agents/old.md": "---\nmodel: composer\n---\n",
    "/project/.claude/agents/new.md": "---\nmodel: grok\n---\n",
  };
  const exit = await runDoctor(defaultConfig(), "inline-test.json", true, { ...allPassIO(lines),
    listAgentFiles: async () => Object.keys(pins), readTextFile: async (path: string) => pins[path] ?? "" });

  const output = lines.join("\n");
  assert.equal(exit, 1, output);
  assert.ok(output.includes('"/project/.claude/agents/old.md": model "composer". This name belongs to a route that was removed. '
    + "Subswitch has only Grok models here. Select `grok:grok`."), output);
  assert.ok(output.includes('"/project/.claude/agents/new.md": model "grok" uses your Grok sign-in in auto mode.'), output);
});

it("reports the Gemini route as removed with no provider URL or sign-in hint", async () => {
  const cases = [
    { gemini: undefined, ignored: [] },
    { gemini: {}, ignored: [] },
    { gemini: { enabled: true }, ignored: ["  gemini config:      ignored keys: providers.gemini.enabled"] },
    { gemini: { enabled: false }, ignored: ["  gemini config:      ignored keys: providers.gemini.enabled"] },
  ];
  for (const { gemini, ignored } of cases) {
    const loaded = loadConfig({ configPath: "fixture", env: {}, globalConfigPath: false,
      readFile: () => JSON.stringify({ providers: { gemini } }) });
    assert.ok(loaded.ok);
    const lines: string[] = [];
    const { config, configuredProviders } = loaded.value;
    const code = await runDoctor(config, "fixture", true, allPassIO(lines), configuredProviders);
    assert.equal(code, 0);
    assert.deepEqual(lines.filter(line => /^  gemini\b|^  Gemini user agent:/.test(line)), ["  gemini auth:        removed", ...ignored]);
  }
});

it("lists only the Gemini keys in the config file as ignored", async () => {
  const gemini = { signatureCache: { maxEntries: 4 }, baseUrl: "https://example.invalid" };
  const loaded = loadConfig({ configPath: "fixture", env: {}, globalConfigPath: false,
    readFile: () => JSON.stringify({ providers: { gemini } }) });
  assert.ok(loaded.ok);
  const lines: string[] = [];
  const { config, configuredProviders } = loaded.value;
  await runDoctor(config, "fixture", true, allPassIO(lines), configuredProviders);

  assert.deepEqual(lines.filter(line => line.startsWith("  gemini config:")), [
    "  gemini config:      ignored keys: providers.gemini.signatureCache, providers.gemini.baseUrl",
  ]);
  assert.doesNotMatch(lines.join("\n"), /example\.invalid/);
});

it("marks Gemini aliases as removed in the model table", async () => {
  const lines: string[] = [];
  await runDoctor(defaultConfig(), "fixture", true, allPassIO(lines));

  assert.match(lines.join("\n"), /^\s*neon\s+→\s+gemini-4-neon\s+gemini\s+gen:\S*\s+removed\s+\(derived\)$/m);
});

const failingProbeIO = (lines: string[]) => ({
  ...allPassIO(lines),
  httpGet: async (): Promise<HttpGetResult> => ({ ok: false, connectionRefused: true }),
  tlsConnect: async (): Promise<TlsStatus> => ({ kind: "unreachable", message: "ECONNREFUSED" }),
  // ENOENT = unconfigured = informational; other errors = failure.
  // Use a non-ENOENT error so it still contributes a failure for these tests.
  readAuthFile: async (): Promise<string> => {
    const err = new Error("EACCES: permission denied") as Error & { code: string };
    err.code = "EACCES";
    throw err;
  },
});

const enoentAuthIO = (lines: string[]) => ({
  ...allPassIO(lines),
  readAuthFile: async (): Promise<string> => {
    // Simulate an ENOENT (unconfigured provider) — should NOT increment failures.
    const err = new Error("ENOENT: no such file") as Error & { code: string };
    err.code = "ENOENT";
    throw err;
  },
});

// ---------------------------------------------------------------------------
// Alias table and agent-scan tests
// ---------------------------------------------------------------------------

describe("runDoctor", () => {
  it("returns exit code 0 when all checks pass", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, allPassIO(lines));
    assert.equal(exitCode, 0);
  });

  it("includes a verdict line 'all checks passed' on success", async () => {
    const lines: string[] = [];
    await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, allPassIO(lines));
    assert.ok(lines.some((l) => l.includes("all checks passed")), "must include all-pass verdict");
  });

  it("returns exit code 1 when a check fails (subswitch not running + TLS unreachable + auth permission error)", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, failingProbeIO(lines));
    assert.equal(exitCode, 1);
  });

  it("includes a failure verdict line showing problem count", async () => {
    const lines: string[] = [];
    await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, failingProbeIO(lines));
    assert.ok(lines.some((l) => /\d+ problem/.test(l)), "must include problem count in verdict");
  });

  it("hints 'subswitch serve' when proxy is not running", async () => {
    const lines: string[] = [];
    await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      httpGet: async (): Promise<HttpGetResult> => ({ ok: false, connectionRefused: true }),
    });
    assert.ok(lines.some((l) => l.includes("subswitch serve")), "must hint 'subswitch serve' when not running");
  });

  it("returns exit code 0 with no color codes when color=false", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      color: false,
    });
    assert.equal(exitCode, 0);
    for (const line of lines) {
      assert.ok(!line.includes("\x1b"), `line should not have ANSI codes: ${line}`);
    }
  });

  it("includes ANSI escape codes in the verdict line when color=true", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      color: true,
    });
    assert.equal(exitCode, 0);
    const verdictLine = lines.find((l) => l.includes("all checks passed"));
    assert.ok(verdictLine !== undefined, "must include all-pass verdict line");
    assert.ok(verdictLine.includes("\x1b"), "verdict line must contain ANSI escape code when color=true");
  });

  it("prints the alias table rows (one line per alias)", async () => {
    const lines: string[] = [];
    await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, allPassIO(lines));
    assert.match(lines.join("\n"), /^\s*sol\s+→\s+gpt-6\.2-sol\s+codex\s+gen:6\.2\s+enabled\s+\(derived\)$/m);
  });

  it("warns about shadowed and rejected aliases without showing them as active routes", async () => {
    const loaded = loadConfig({ configPath: "/fixture/config.json", env: {}, readFile: () => JSON.stringify({ providers: {
      codex: { "aliases": { "gpt-5.5": "gpt-6.1-sol" } }, together: { aliases: { invalid: "gpt-5.5" } },
    } }) });
    assert.ok(loaded.ok);
    const lines: string[] = [];
    assert.equal(await runDoctor(loaded.value.config, "/fixture/config.json", true, allPassIO(lines)), 0);
    const output = lines.join("\n");
    assert.match(output, /alias warning:.*gpt-5\.5.*shadowed/);
    assert.match(output, /alias warning:.*invalid.*rejected/);
    assert.doesNotMatch(output, /^\s*(?:gpt-5\.5|invalid)\s+→\s+.*\(config\)$/m);
  });

  it("names the recovery step for a refused project alias", async () => {
    const lines: string[] = [];
    const config = { ...defaultConfig(), rejectedProjectAliases: ["composer"] };
    assert.equal(await runDoctor(config, "/path/subswitch.config.json", true, allPassIO(lines)), 0);
    assert.match(lines.join("\n"),
      /alias warning:.*"composer".*would change the provider of an existing route\. Rename the alias, or move it to the user config/);
  });

  // PF-006: unconfigured provider (ENOENT auth file) must NOT increment failures.
  it("does NOT increment failures when provider auth file is absent (ENOENT = unconfigured = informational)", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, enoentAuthIO(lines));
    // Only subswitch probe + TLS checks remain; enoentAuthIO leaves those at pass.
    // So exit code must be 0 (no TLS failure, no subswitch failure, no auth failure).
    assert.equal(exitCode, 0, "ENOENT auth file must not cause failure — it is informational");
    const output = lines.join("\n");
    // Must not emit a FAIL row for auth.
    assert.ok(!output.includes("FAIL"), "ENOENT auth must not produce a FAIL row");
    // Must emit an informational message instead.
    assert.ok(output.includes("unconfigured"), "ENOENT auth must emit an 'unconfigured' informational message (PF-006)");
  });

  const unreadableAuthIO = (lines: string[]): DoctorIO => ({
    ...allPassIO(lines),
    readAuthFile: async (): Promise<string> => {
      const err = new Error("EACCES: permission denied") as Error & { code: string };
      err.code = "EACCES";
      throw err;
    },
  });

  // PF-006: severity depends on whether the user opted into the provider, not on
  // whether the registry happens to contain it.
  it("increments failures when an EXPLICITLY CONFIGURED provider's auth file is unreadable", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(
      defaultConfig(),
      "/path/subswitch.config.json",
      true,
      unreadableAuthIO(lines),
      new Set<ProviderId>(["codex"]),
    );
    assert.equal(exitCode, 1, "a provider the user configured with a broken credential must fail");
    assert.ok(lines.join("\n").includes("UNAVAILABLE"), "must emit an UNAVAILABLE row");
  });

  it("does NOT increment failures when an UNCONFIGURED provider's auth file is unreadable", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(
      defaultConfig(),
      "/path/subswitch.config.json",
      true,
      unreadableAuthIO(lines),
      new Set<ProviderId>(),
    );
    // A Codex-only user must not start failing the moment a second provider ships in
    // the registry and its default auth path happens to be unreadable. (avoids PF-006)
    assert.equal(exitCode, 0, "a provider the user never configured must stay informational");
    const output = lines.join("\n");
    assert.ok(!output.includes("FAIL"), "unconfigured provider must not produce a FAIL row");
    assert.ok(output.includes("unconfigured"), "unconfigured provider must emit an informational row");
  });

  it("fails on an auth file that exists but does not parse, regardless of opt-in", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(
      defaultConfig(),
      "/path/subswitch.config.json",
      true,
      { ...allPassIO(lines), readAuthFile: async (): Promise<string> => "not json at all" },
      new Set<ProviderId>(),
    );
    // A credential file that is present but corrupt is always a real problem —
    // the user clearly has one, whatever the config file says.
    assert.equal(exitCode, 1, "a corrupt auth file must fail even when the provider is not in config");
  });

  it("writes provider rows in PROVIDER_IDS order regardless of I/O completion order", async () => {
    const lines: string[] = [];
    await runDoctor(
      defaultConfig(),
      "/path/subswitch.config.json",
      true,
      allPassIO(lines),
      new Set<ProviderId>(PROVIDER_IDS),
    );
    const codexFile = lines.findIndex((line) => line.includes("codex.authFile:"));
    const codexMode = lines.findIndex((line) => line.includes("codex auth mode:"));
    const together = lines.findIndex((line) => line.includes("together auth:"));
    assert.ok(codexFile >= 0 && codexMode > codexFile && together > codexMode);
  });
});

it("TP-62: reports local status without an auth check or TLS probe to Ollama", async () => {
  const loaded = loadConfig({ configPath: "fixture", env: {},
    readFile: () => '{"providers":{"ollama":{"address":"127.9.8.7:11435"}}}' });
  assert.ok(loaded.ok);
  const lines: string[] = [];
  const hosts: string[] = [];
  const io: DoctorIO = { ...allPassIO(lines), tlsConnect: async host => {
    hosts.push(host);
    return { kind: "reachable" };
  } };
  const { config, configuredProviders } = loaded.value;
  assert.equal(await runDoctor(config, "fixture", true, io, configuredProviders), 0);
  assert.match(lines.join("\n"), /Subswitch found no Ollama that it can start\. To install Ollama, go to https:\/\/ollama\.com\/download/);
  assert.ok(!hosts.includes("127.9.8.7"));
  assert.equal(PROVIDER_KEY_SPECS.ollama, NO_KEY);
});

async function textDoctor(ollama: NonNullable<DoctorIO["ollama"]>, address: string, enabled = true) {
  const loaded = loadConfig({ configPath: "fixture", globalConfigPath: false, env: {}, readFile: () => '{"providers":{"ollama":{}}}' });
  assert.ok(loaded.ok);
  const { config } = loaded.value;
  const endpoint = parseOllamaAddress(address);
  assert.ok(endpoint.ok);
  const lines: string[] = [];
  const code = await runDoctor({ ...config, providers: { ...config.providers,
    ollama: { ...config.providers.ollama, address: endpoint.value, enabled } } },
    "fixture", true, { ...allPassIO(lines), ollama });
  assert.equal(code, 0);
  return lines.join("\n");
}

it("shows checked facts and pending models without show or chat", async (t) => {
  const invalid = "bad\u0001\u202e\u200bname";
  const names = ["ready", "no-tools", "no-capabilities", "short", "pending", "forbidden", "no-runner", "remote", "a:cloud", "new-key"];
  const models = [...names.map(name => doctorTag(name.includes(":") ? name : `${name}:latest`)), doctorTag(invalid)];
  const tags = JSON.stringify({ models: models.map(model => model.name === "remote:latest" ? { ...model, remote_host: "" } :
    model.name === "new-key:latest" ? { ...model, surprise: true } : model) });
  const paths: string[] = [];
  const fake = await doctorEndpoint(t, (req, res) => {
    paths.push(`${req.method} ${req.url}`);
    res.end(req.url === "/api/version" ? JSON.stringify({ version: doctorVersion }) : tags);
  });
  const parsed = parseOllamaTagsReply(tags, fake.address, doctorVersion);
  assert.ok(parsed.ok);
  const evidence = parsed.value.rows.flatMap(row => {
    if (row.kind !== "show" || row.key.canonicalName === "pending:latest") return [];
    const name = row.key.canonicalName;
    if (name === "forbidden:latest") return [projectOllamaShowEvidence(row, 403, ollamaShowForbidden).evidence];
    if (name === "no-tools:latest" || name === "no-capabilities:latest") return [projectOllamaShowEvidence(row, 200,
      JSON.stringify({ ...ollamaShowReply, capabilities: name === "no-tools:latest" ? [] : undefined })).evidence];
    const facts = doctorEvidence(fake.address, name);
    return [{ ...facts, trainedContext: name === "short:latest" ? 16_384 : facts.trainedContext,
      runnerKind: name === "no-runner:latest" ? undefined : facts.runnerKind }];
  });
  const directory = await mkdtemp(join(await realpath(tmpdir()), "doctor-text-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const staged = await stageOllamaSnapshot(directory, fake.address, { serverVersion: doctorVersion, revision: 1, evidence });
  assert.ok(staged.ok);
  assert.ok((await staged.value.publish(() => true)).ok);
  const calls: string[] = [];
  const output = await textDoctor({ binaryFs: doctorInstall(false, calls), proveOwner: doctorOwner, snapshotDirectory: directory }, fake.address);
  assert.deepEqual(calls, []);
  assert.match(output, /ollama status:\s+ready/);
  assert.ok(output.includes(fake.address));
  assert.match(output, /ollama version:\s+0\.40\.23/);
  for (const [name, reason] of [["ready:latest", "context 65536"], ["no-tools:latest", "no tool support"],
    ["no-capabilities:latest", "no tool support"], ["short:latest", "context too short"], ["pending:latest", "pending"],
    ["forbidden:latest", "cannot verify"], ["no-runner:latest", "cannot verify"], ["remote:latest", "runs off this machine"],
    ["a:cloud", "runs off this machine"], ["new-key:latest", "cannot verify"]]) {
    assert.ok(output.includes(`${name} (${reason})`), name);
  }
  assert.match(output, /ollama skipped:\s+1/);
  assert.doesNotMatch(output, /bad.*name|[\u0001\u200b\u202e]/);
  assert.deepEqual(paths, ["GET /api/version", "GET /api/tags"]);
});

it("reports a stopped server and absent or unsafe snapshot without a failed check", async (t) => {
  const fake = await doctorEndpoint(t, (_req, res) => res.end());
  await fake.stop();
  const directory = await mkdtemp(join(await realpath(tmpdir()), "doctor-text-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ollama = { binaryFs: doctorInstall(true), proveOwner: doctorOwner, snapshotDirectory: directory };
  assert.match(await textDoctor(ollama, fake.address), /ollama snapshot:\s+absent/);
  const location = ollamaSnapshotLocation(directory, fake.address);
  assert.ok(location.ok);
  await writeFile(location.value.path, "unsafe fixture", { mode: 0o644 });
  const unsafe = await textDoctor(ollama, fake.address);
  assert.match(unsafe, /ollama snapshot:\s+unsafe/);
  assert.ok(unsafe.includes(location.value.path));
  await rm(location.value.path);
  const staged = await stageOllamaSnapshot(directory, fake.address, { serverVersion: doctorVersion, revision: 1,
    evidence: [doctorEvidence(fake.address)] });
  assert.ok(staged.ok);
  assert.ok((await staged.value.publish(() => true)).ok);
  assert.match(await textDoctor(ollama, fake.address), /ready, server stopped, starts at first use/);
});

it("reports Ollama off without file or socket calls", async () => {
  const calls: string[] = [];
  const ollama = { ...noOllama, binaryFs: doctorInstall(false, calls), readSnapshot: () => assert.fail("No snapshot read") };
  assert.match(await textDoctor(ollama, "127.0.0.1:1", false), /ollama status:\s+not turned on/);
  assert.deepEqual(calls, []);
});

it("shows a model as pending on a newer 0.40 release and cannot verify it on a new line", async (t) => {
  for (const [version, verdict] of [["0.40.27", /llama3:latest \(pending\)/], ["0.41.0", /llama3:latest \(cannot verify\)/]] as const) {
    const fake = await doctorEndpoint(t, (req, res) => res.end(req.url === "/api/version" ? JSON.stringify({ version }) :
      JSON.stringify({ models: [doctorTag()] })));
    const out = await textDoctor({ ...noOllama, connect: createConnection, proveOwner: doctorOwner,
      readSnapshot: () => err("absent") }, fake.address);
    assert.match(out, verdict);
    assert.match(out, /ollama status:\s+unknown/);
  }
});

for (const [reply, message] of [[{ version: "0.40.22" }, /Update Ollama to 0\.40\.23 or a newer 0\.40 release\./],
  [{ version: "0.40.23\u0001\u200b\u202e" }, /did not answer as Ollama\. .*If Ollama runs there, check for a Subswitch update\./],
  [{ error: "secret fixture\u0001\u200b\u202e" }, /did not answer as Ollama/]] as const) {
  it(`rejects an unsupported version reply (${String(message)})`, async (t) => {
    const fake = await doctorEndpoint(t, (_req, res) => res.end(JSON.stringify(reply)));
    const out = await textDoctor({ ...noOllama, connect: createConnection, proveOwner: doctorOwner }, fake.address);
    assert.match(out, message);
    assert.doesNotMatch(out, /secret fixture|[\u0001\u200b\u202e]/);
  });
}

it("does not show the error text of a failed model list", async (t) => {
  const fake = await doctorEndpoint(t, (req, res) => {
    if (req.url === "/api/version") return res.end(JSON.stringify({ version: doctorVersion }));
    return res.writeHead(500).end(JSON.stringify({ error: "secret fixture\u0001\u200b\u202e" }));
  });
  const out = await textDoctor({ ...noOllama, connect: createConnection, proveOwner: doctorOwner }, fake.address);
  assert.match(out, /did not answer as Ollama/);
  assert.doesNotMatch(out, /secret fixture|[\u0001\u200b\u202e]/);
});

describe("runDoctor — model redirects", () => {
  const source = "claude-opus-5-5";
  const codexRule = { [source]: { target: "codex:sol" } };
  const liveCodexRule = { kind: "on", source, provider: "codex", id: "gpt-6.2-sol", metered: false };

  const redirectDoctor = async (
    modelRedirects: Readonly<Record<string, unknown>>,
    live?: unknown,
    overrides: Partial<DoctorIO> = {},
    providers?: unknown,
  ) => {
    const loaded = loadConfig({ configPath: "fixture.json", env: {}, globalConfigPath: false,
      readFile: () => JSON.stringify({ modelRedirects, providers }) });
    assert.ok(loaded.ok);
    const lines: string[] = [];
    const { config, configuredProviders } = loaded.value;
    const code = await runDoctor(config, "fixture.json", true, {
      ...allPassIO(lines), httpGet: healthResponse(live), ...overrides,
    }, configuredProviders);
    return { config, code, output: lines.join("\n") };
  };

  const primaryRule = { [source]: { primary: "anthropic", fallbacks: [
    { target: "codex:sol" }, { target: "together:fixture/fallback", metered: true },
  ] } };

  it("lists enabled rules that name a local model when Ollama is off", async () => {
    const { output } = await redirectDoctor({
      [source]: { primary: "anthropic", fallbacks: [{ target: "ollama:gemma4" }] },
      "claude-sonnet-5-5": { target: "ollama:gemma4" },
      "claude-haiku-5-5": { target: "ollama:gemma4", enabled: false },
    }, undefined, {}, { ollama: { enabled: false } });
    assert.deepEqual(output.split("\n").filter(line => line.includes("Ollama is not turned on.")), [
      `  redirect warning:   ${source}->ollama:gemma4:latest: Ollama is not turned on.`,
      "  redirect warning:   claude-sonnet-5-5->ollama:gemma4:latest: Ollama is not turned on.",
    ]);
  });

  it("lists the file fallbacks in order but ignores live readiness for the restart hint", async () => {
    const { code, output } = await redirectDoctor(primaryRule, [
      { kind: "primary", source, enabled: true, fallbacks: 2, state: "probing" },
    ], { togetherKeyReader: {
      ...refusingProviderDeps([]).together, env: { [TOGETHER_API_KEY_ENV]: "fixture-only-key" }, platform: "linux",
    } });
    assert.equal(code, 0);
    assert.match(output, /^  redirect:\s+claude-opus-5-5 → anthropic; fallbacks: codex:gpt-6\.2-sol, together:fixture\/fallback \(metered\)$/m);
    assert.doesNotMatch(output, /restart the relay to apply the file rules/);
  });

  it("gives a restart hint when the live fallback count differs", async () => {
    const { output } = await redirectDoctor(primaryRule, [
      { kind: "primary", source, enabled: true, fallbacks: 1, state: "ready" },
    ]);
    assert.match(output, /^  live redirect:\s+claude-opus-5-5 \(1 fallback\)$/m);
    assert.match(output, /restart the relay to apply the file rules/);
  });

  it("shows file and live trigger lists and gives a restart hint when only the list differs", async () => {
    const { output } = await redirectDoctor({
      [source]: { ...primaryRule[source], triggers: ["limit", "overload"] },
    }, [{ kind: "primary", source, enabled: true, fallbacks: 2, triggers: ["limit", "server_error"], state: "ready" }]);
    const rows = output.match(/^  (?:redirect:|live redirect:|redirect warning:).*$/gm);
    assert.deepEqual(rows?.map(line => line.trim().replace(/:\s+/, ": ")), [
      "redirect: claude-opus-5-5 → anthropic; fallbacks: codex:gpt-6.2-sol, together:fixture/fallback (metered); triggers: limit, overload",
      "live redirect: claude-opus-5-5 (2 fallbacks); triggers: limit, server_error",
      "redirect warning: restart the relay to apply the file rules",
    ]);
  });

  for (const [liveModel, hint] of [["claude-sonnet-5-5", true], [source, false]] as const) {
    it(`reports a named rule restart hint only when the Claude model differs (live=${liveModel})`, async () => {
      const namedSource = "review-agent";
      const { output } = await redirectDoctor({
        [namedSource]: { primary: "anthropic", claudeModel: source, fallbacks: [{ target: "codex:sol" }] },
      }, [{ kind: "primary", source: namedSource, claudeModel: liveModel, enabled: true, fallbacks: 1, state: "ready" }]);
      assert.equal(output.includes("restart the relay to apply the file rules"), hint);
    });
  }

  it("requires credentials for each active fallback but not for an off rule", async () => {
    const enabled = await redirectDoctor(primaryRule);
    assert.equal(enabled.code, 1);
    assert.match(enabled.output, /together auth:\s+UNAVAILABLE/);
    const off = await redirectDoctor({ [source]: { ...primaryRule[source], enabled: false } });
    assert.equal(off.code, 0);
    assert.match(off.output, /together auth:\s+unconfigured/);
  });

  it("reports an invalid fallback with the startup error and does not probe its inactive provider", async (t) => {
    const tlsConnect = t.mock.fn(async (_host: string): Promise<TlsStatus> => ({ kind: "reachable" }));
    const storeCalls: string[] = [];
    const { code, output, config } = await redirectDoctor({ [source]: { primary: "anthropic", fallbacks: [
      { target: "kimi:kimi-for-coding" },
    ] } }, undefined, { tlsConnect, kimiStore: refusingProviderDeps(storeCalls).kimi });
    const built = buildTestDeps(config, { log: () => {} });
    assert.equal(built.ok, false);
    assert.equal(code, 1);
    assert.equal(output.match(/^  redirect:\s+FAIL \((.+)\)$/m)?.[1], built.error);
    assert.match(built.error, /fallbacks\.0: target provider is inactive/);
    assert.deepEqual(storeCalls, []);
    assert.equal(tlsConnect.mock.calls.some(({ arguments: [host] }) => host.includes("kimi")), false);
  });

  it("shows a dead rule without a failure or a restart hint when the live rule agrees", async () => {
    const target = "gemini:carbon";
    const { code, output } = await redirectDoctor({ [source]: { target } }, [{ kind: "dead", source, target }]);
    assert.equal(code, 0);
    assert.match(output, /^  redirect:\s+claude-opus-5-5 → gemini:carbon \(dead: route removed; turns stay on Claude\)$/m);
    assert.doesNotMatch(output, /live redirect:|restart the relay to apply the file rules/);
  });

  it("marks a dead rule in the live report when the file rule differs", async () => {
    const { output } = await redirectDoctor(codexRule, [{ kind: "dead", source, target: "gemini:carbon" }]);
    assert.match(output, /^  live redirect:\s+claude-opus-5-5 → gemini:carbon \(dead: route removed; turns stay on Claude\)$/m);
    assert.match(output, /restart the relay to apply the file rules/);
  });

  it("shows an off rule without requiring its target to resolve", async () => {
    const { code, output } = await redirectDoctor({ [source]: { target: "retired:model", enabled: false } });
    assert.equal(code, 0);
    assert.match(output, /redirect:\s+claude-opus-5-5 → retired:model \(off\)$/m);
  });

  it("reports one info row for an uncatalogued source without a failure", async () => {
    const { code, output } = await redirectDoctor({ "claude-fixture-v1": { target: "codex:sol" } });
    assert.equal(code, 0);
    assert.equal(output.match(/redirect info:\s+claude-fixture-v1 is not in the Claude catalog$/gm)?.length, 1);
  });

  for (const enabled of [true, false]) {
    it(`accepts an agent's named rule without an agent or catalog row (enabled=${enabled})`, async () => {
      const { code, output } = await redirectDoctor({
        "review-agent": { primary: "anthropic", claudeModel: source, fallbacks: [{ target: "codex:sol" }], enabled },
      }, undefined, {
        listAgentFiles: async () => ["/project/.claude/agents/review.md"],
        readTextFile: async () => "---\nmodel: review-agent\n---\n",
      });
      assert.deepEqual([code, output.match(/^  (?:agent model|redirect info):.*$/gm) ?? []], [0, []]);
    });
  }

  it("fails with the same invalid-rule message as relay start", async () => {
    const { code, output, config } = await redirectDoctor({ [source]: { target: "codex:not-in-registry" } });
    const built = buildTestDeps(config, { log: () => {} });
    assert.equal(built.ok, false);
    assert.equal(code, 1);
    const fail = output.match(/^  redirect:\s+FAIL \((.+)\)$/m);
    assert.equal(fail?.[1], built.error);
  });

  it("names an inactive target without a credential read or TLS probe for its provider", async (t) => {
    const storeCalls: string[] = [];
    const kimi = refusingProviderDeps(storeCalls).kimi;
    assert.ok(kimi);
    const openStore = t.mock.fn(kimi.openStore);
    const tlsConnect = t.mock.fn(async (_host: string): Promise<TlsStatus> => ({ kind: "reachable" }));
    const { code, output } = await redirectDoctor({ [source]: { target: "kimi:kimi-for-coding" } }, [], {
      kimiStore: { ...kimi, openStore }, tlsConnect,
    });
    assert.match(output, /redirect:\s+FAIL \(Invalid modelRedirects: modelRedirects\.claude-opus-5-5: target provider is inactive\)/);
    assert.equal(code, 1);
    assert.equal(openStore.mock.callCount(), 0);
    assert.deepEqual(storeCalls, []);
    assert.equal(tlsConnect.mock.calls.some(({ arguments: [host] }) => host.includes("kimi")), false);
  });

  it("requires the destination credential for an active redirect but not a disabled one", async () => {
    for (const enabled of [false, true]) {
      const { code, output } = await redirectDoctor({ [source]: { target: "together:fixture/model", metered: true, enabled } });
      assert.equal(code, enabled ? 1 : 0);
      assert.match(output, enabled ? /together auth:\s+UNAVAILABLE/ : /together auth:\s+unconfigured/);
    }
  });

  it("shows metered file and live rules despite usable auth and warns without a failure when they differ", async () => {
    const { code, output } = await redirectDoctor({ [source]: { target: "together:fixture/new", metered: true } }, [
      { kind: "on", source, provider: "together", id: "fixture/old", metered: true },
    ], { togetherKeyReader: {
      ...refusingProviderDeps([]).together,
      env: { [TOGETHER_API_KEY_ENV]: "FAKE-TOGETHER-KEY-doctor-redirect" }, platform: "linux",
    } });
    assert.equal(code, 0);
    assert.match(output, /together auth:\s+OK \(env\)/);
    assert.match(output, /^  redirect:\s+claude-opus-5-5 → together:fixture\/new \(metered\)$/m);
    assert.match(output, /^  live redirect:\s+claude-opus-5-5 → together:fixture\/old \(metered\)$/m);
    assert.match(output, /restart the relay to apply the file rules/);
  });

  it("shows the canonical target and gives no hint when live and file rules agree in another order", async () => {
    const offSource = "claude-haiku-5-5";
    const { code, output } = await redirectDoctor({ ...codexRule, [offSource]: { target: "retired:model", enabled: false } }, [
      { kind: "off", source: offSource, target: "retired:model" }, liveCodexRule,
    ]);
    assert.equal(code, 0);
    assert.match(output, /^  redirect:\s+claude-opus-5-5 → codex:gpt-6\.2-sol$/m);
    assert.doesNotMatch(output, /live redirect:|restart the relay to apply the file rules/);
  });

  it("gives a restart hint when an older relay does not report the configured rules", async () => {
    const { code, output } = await redirectDoctor(codexRule);
    assert.equal(code, 0);
    assert.match(output, /live redirect:\s+not reported/);
    assert.match(output, /restart the relay to apply the file rules/);
  });

  it("gives no hint when neither the file nor an older relay has rules", async () => {
    const { code, output } = await redirectDoctor({});
    assert.equal(code, 0);
    assert.doesNotMatch(output, /redirect:|restart the relay to apply the file rules/);
  });

  it("shows the stale live rule when the file has no rules", async () => {
    const { code, output } = await redirectDoctor({}, [liveCodexRule]);
    assert.equal(code, 0);
    assert.match(output, /live redirect:\s+claude-opus-5-5 → codex:gpt-6\.2-sol/);
    assert.match(output, /restart the relay to apply the file rules/);
  });

  it("shows an explicit empty live rule list as no rules", async () => {
    const { code, output } = await redirectDoctor(codexRule, []);
    assert.equal(code, 0);
    assert.match(output, /live redirect:\s+\(no rules\)/);
    assert.match(output, /restart the relay to apply the file rules/);
  });
});

describe("runDoctor — agent model scan", () => {
  it("fails an inexact Ollama pin with the correct form", async () => {
    const lines: string[] = [];
    const code = await runDoctor(defaultConfig(), "fixture", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/worker.md"],
      readTextFile: async () => '---\nmodel: " OlLaMa:fixture"\n---\n',
    });
    assert.match(lines.join("\n"), /agent model:\s+FAIL .*Use ollama:<name> with a lower-case prefix and no leading space\./);
    assert.equal(code, 1);
  });

  it("fails a Gemini pin with the removed notice", async () => {
    const lines: string[] = [];
    const code = await runDoctor(defaultConfig(), "fixture", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/worker.md"],
      readTextFile: async () => "---\nmodel: neon\n---\n",
    });

    assert.deepEqual({ code, agentRows: lines.filter(line => line.startsWith("  agent model:")) }, {
      code: 1,
      agentRows: ['  agent model:        FAIL "/project/.claude/agents/worker.md": model "neon". The Gemini route was removed. Subswitch no longer sends the agy sign-in. Use an agy: model with the agy route.'],
    });
  });

  it("reports a Kimi auto pin on one info row and exits zero", async () => {
    const lines: string[] = [];
    const code = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/ne\u0085on\nworker.md"],
      readTextFile: async () => "---\nmodel: k3\n---\n",
    });
    assert.deepEqual({ code, agentRows: lines.filter(line => line.startsWith("  agent model:")) }, {
      code: 0,
      agentRows: ['  agent model:        info "/project/.claude/agents/ne?on\\nworker.md": model "k3" uses your Kimi sign-in in auto mode. Set providers.kimi.enabled to false to turn it off.'],
    });
  });

  it("reports a project agent file that selects Devin in auto mode on one info row and exits zero", async () => {
    const lines: string[] = [];
    const code = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/worker.md"],
      readTextFile: async () => "---\nmodel: devin:swe\n---\n",
    });
    assert.deepEqual({ code, agentRows: lines.filter(line => line.startsWith("  agent model:")) }, {
      code: 0,
      agentRows: ['  agent model:        info "/project/.claude/agents/worker.md": model "devin:swe" uses your Devin CLI sign-in in auto mode. Set providers.devin.enabled to false to turn it off.'],
    });
  });

  it("returns exit code 1 when an agent file has an unresolvable model", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/bad-agent.md"],
      readTextFile: async () => "---\nmodel: totally-unknown-model\n---\n",
    });
    assert.equal(exitCode, 1, "unresolvable agent model should cause exit code 1");
  });

  it("emits a FAIL row for an unresolvable agent model", async () => {
    const lines: string[] = [];
    const agentFile = join(homedir(), ".claude", "agents", "bad-agent.md");
    await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async (dir: string): Promise<readonly string[]> => {
        return dir.includes(join(".claude", "agents")) ? [agentFile] : [];
      },
      readTextFile: async () => "---\nmodel: totally-unknown-model\n---\n",
    });
    const output = lines.join("\n");
    assert.ok(
      output.includes("totally-unknown-model"),
      "output must mention the problematic model name",
    );
    // A file discovered under both agent dirs must produce exactly ONE FAIL row.
    const failRows = lines.filter((l) => l.includes("totally-unknown-model"));
    assert.equal(failRows.length, 1, "a file discovered under both agent dirs must report once");
  });

  it("does not increment failures for an Anthropic tier name in agent frontmatter", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/claude-main.md"],
      readTextFile: async () => "---\nmodel: sonnet\n---\n",
    });
    assert.equal(exitCode, 0, "Anthropic tier names should not cause failures");
  });

  it("does not fail when the agents directory is absent (listAgentFiles returns empty)", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => [],
      readTextFile: async () => "",
    });
    assert.equal(exitCode, 0, "absent agents directory should not cause a failure");
  });

  it("labels only the first agent finding row with 'agent model:'; subsequent rows use a blank label", async () => {
    const lines: string[] = [];
    await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => [
        "/project/.claude/agents/bad-agent-1.md",
        "/project/.claude/agents/bad-agent-2.md",
      ],
      readTextFile: async (path): Promise<string> => {
        if (path.endsWith("bad-agent-1.md")) return "---\nmodel: unknown-model-alpha\n---\n";
        return "---\nmodel: unknown-model-beta\n---\n";
      },
    });
    const firstRow = lines.find((l) => l.includes("unknown-model-alpha"));
    const secondRow = lines.find((l) => l.includes("unknown-model-beta"));
    assert.ok(firstRow !== undefined, "first finding row must appear in output");
    assert.ok(secondRow !== undefined, "second finding row must appear in output");
    assert.ok(firstRow.includes("agent model:"), "first finding must carry the 'agent model:' label");
    assert.ok(!secondRow.includes("agent model:"), "subsequent findings must not repeat the 'agent model:' label");
  });

  it("does not increment failures for a provider_unconfigured finding (informational)", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...enoentAuthIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/worker.md"],
      readTextFile: async () => "---\nmodel: gpt-6.2-sol\n---\n",
    });
    assert.match(lines.join("\n"), /agent model:\s+info .*model "gpt-6\.2-sol" resolves to "gpt-6\.2-sol" but its provider is not configured/);
    assert.equal(exitCode, 0, "provider_unconfigured finding must not cause failure");
  });

  it("names the models that work for a retired Together pin, and keeps the general text for other providers", async () => {
    const lines: string[] = [];
    const pins: Record<string, string> = { "/a/together.md": "qwen3.8-flash", "/a/codex.md": "gpt-5.5" };
    await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...enoentAuthIO(lines),
      listAgentFiles: async () => Object.keys(pins),
      readTextFile: async (path: string) => `---\nmodel: ${pins[path]}\n---\n`,
    });
    const retiredText = (path: string) => lines.find((line) => line.includes(path) && line.includes("which is retired"))?.split("which is retired")[1]?.trimEnd();
    assert.deepEqual({ together: retiredText("/a/together.md"), codex: retiredText("/a/codex.md") }, {
      together: " — use one of these model names: together:deepseek-v4.1-flash, together:glm-5.3, together:glm-5.3-flash, together:moonshotai/Kimi-K3.1-Pro",
      codex: " — switch to an active model",
    });
  });

  // ---------------------------------------------------------------------------
  // unknown_provider severity — ADR-010: informational, not exit-1
  //
  // Non-vacuity requirement: the exit-0 test below is VACUOUS without a positive
  // control proving doctor CAN exit 1. That control is the existing
  // "returns exit code 1 when an agent file has an unresolvable model" test above —
  // it uses the same IO wiring and a different model to prove exit 1 is reachable.
  // Both tests together prove the distinction is real, not an accident of the harness.
  // ---------------------------------------------------------------------------

  it("unknown_provider finding alone does NOT cause exit code 1 (ADR-010: relay cannot honestly call this a failure)", async () => {
    // "not-a-provider:other-model" has an unknown_qualifier resolution — the prefix
    // "not-a-provider" is not in PROVIDER_IDS and never will be. subswitch forwards it to
    // Anthropic unchanged, so flagging it as a failure would be a lie (ADR-010). The finding must be severity "info" → exit 0.
    //
    // Mutation that MUST turn this RED: change `severity: "info"` back to `severity: "fail"`
    // in the unknown_qualifier arm of checkAgentModels → exitCode becomes 1 → assertion fails.
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/exotic.md"],
      readTextFile: async () => "---\nmodel: not-a-provider:other-model\n---\n",
    });
    assert.equal(exitCode, 0, "unknown_provider finding must not cause exit code 1 — it is informational (ADR-010)");
  });

  it("unknown_provider finding renders with 'info' tag, not 'FAIL'", async () => {
    // Mutation that MUST turn this RED: change severity back to "fail" → doctor renders
    // FAIL (or whatever failStr emits) instead of "info" → the includes-check fails.
    const lines: string[] = [];
    await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/exotic.md"],
      readTextFile: async () => "---\nmodel: not-a-provider:other-model\n---\n",
    });
    const output = lines.join("\n");
    assert.ok(output.includes("not-a-provider:other-model"), "output must mention the model name");
    assert.ok(output.includes("not-a-provider"), "output must mention the unknown qualifier");
    // Must NOT emit a FAIL row for unknown_provider (it is info).
    const findingLine = lines.find((l) => l.includes("not-a-provider:other-model"));
    assert.ok(findingLine !== undefined, "must have a line for the unknown_provider finding");
    assert.ok(
      !findingLine.includes("FAIL"),
      "unknown_provider finding line must not carry 'FAIL' — it is informational",
    );
  });

  // ---------------------------------------------------------------------------
  // ambiguous severity — must remain "fail" and produce exit 1
  //
  // runDoctor builds its routing table from the REAL MODEL_REGISTRY, which has no
  // ambiguous families (each family is unique to one provider). To exercise the
  // ambiguous → exit-1 path, we call checkAgentModels — the same function runDoctor
  // invokes — with a custom table that has an ambiguous family. This tests the
  // contract that doctor enforces: any finding whose severity is "fail" increments
  // failures, and failures > 0 → exit 1.
  //
  // Mutation that MUST turn this RED: change the `ambiguous` arm in src/agent-scan.ts
  // from `severity: "fail"` to `severity: "info"` → finding.severity becomes "info"
  // → the assert.equal("fail") assertion fails.
  // ---------------------------------------------------------------------------

  it("ambiguous finding has severity 'fail', which causes doctor exit code 1", () => {
    const ambiguousTable: RoutingTable = {
      byId: new Map([["gpt-5.6-sol", "codex"] as const]),
      byFamily: new Map([["sol", { kind: "ambiguous", providers: ["codex", "codex"] as readonly ["codex", "codex"] }]]),
      byQualified: new Map(),
      byAlias: new Map(),
      devinAliases: new Map(),
      closedQualifiers: new Set(),
    };
    const files = [{ path: "/agent.md", text: "---\nmodel: sol\n---\n" }];
    const findings = checkAgentModels(files, ambiguousTable, new Set());
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.kind, "ambiguous");
    assert.equal(
      findings[0]!.severity,
      "fail",
      "ambiguous finding must remain severity 'fail' — doctor increments failures++ for each 'fail' finding, which produces exit 1",
    );
    // Verify the exit-1 contract directly: doctor exits 1 iff failures > 0,
    // and failures increments for every finding with severity "fail".
    const wouldFailures = findings.filter((f) => f.severity === "fail").length;
    assert.equal(wouldFailures, 1, "ambiguous finding must contribute exactly one failure increment → exit 1");
  });
});

// ---------------------------------------------------------------------------
// PROVIDER_AUTH_INSPECTORS — totality anchor (ARCH-01)
// ---------------------------------------------------------------------------
// Mutation-proof control: removing a key from PROVIDER_AUTH_INSPECTORS is a
// compile error (Record<ProviderId, …> requires all keys). This runtime test
// additionally proves the harness can reach each entry — i.e. that the record
// is not a Partial accidentally cast to Readonly<Record<…>>. (avoids PF-011)
//
describe("PROVIDER_AUTH_INSPECTORS", () => {
  it("has an inspector function for every ProviderId", () => {
    for (const id of PROVIDER_IDS) {
      assert.equal(
        typeof PROVIDER_AUTH_INSPECTORS[id],
        "function",
        `PROVIDER_AUTH_INSPECTORS must have an inspector function for provider "${id}"`,
      );
    }
  });
});

describe("doctor auth inspector dispatch", () => {
  const neutralInspection: DoctorAuthInspection = {
    kind: "oauth-file",
    authFile: "/fixture/other/credential.json",
    loginCommand: "fixture login",
    result: ok({
      identity: [{ label: "fixture identity:", value: "first", pass: true }],
      expiresAt: "2031-02-03T04:05:06.000Z",
      renewal: [{ label: "fixture renewal:", value: "due" }],
    }),
  };
  const presentKey: DoctorAuthInspection = { kind: "api-key", key: { kind: "present", source: "env" } };

  it("calls each provider's own inspector once with that provider's config slice and the doctor io", async (t) => {
    const config = defaultConfig();
    const io = allPassIO([]);
    const codex = t.mock.method(PROVIDER_AUTH_INSPECTORS, "codex", async () => neutralInspection);
    const together = t.mock.method(PROVIDER_AUTH_INSPECTORS, "together", async () => presentKey);
    await runDoctor(config, "fixture", true, io);
    assert.deepEqual(codex.mock.calls.map((call) => call.arguments.length), [2]);
    assert.equal(codex.mock.calls[0]?.arguments[0], config.providers.codex);
    assert.equal(codex.mock.calls[0]?.arguments[1], io);
    assert.deepEqual(together.mock.calls.map((call) => call.arguments.length), [2]);
    assert.equal(together.mock.calls[0]?.arguments[0], config.providers.together);
    assert.equal(together.mock.calls[0]?.arguments[1], io);
  });

  it("writes an oauth-file row from the neutral row: its lines, the expiry line, then its renewal lines", async (t) => {
    const lines: string[] = [];
    t.mock.method(PROVIDER_AUTH_INSPECTORS, "codex", async () => neutralInspection);
    const exitCode = await runDoctor(defaultConfig(), "fixture", true, allPassIO(lines), new Set<ProviderId>(["codex"]));
    const start = lines.findIndex((line) => line.startsWith("  codex.authFile:"));
    assert.deepEqual(lines.slice(start, start + 4), [
      `${"  codex.authFile:".padEnd(22)}/fixture/other/credential.json`,
      `${"  fixture identity:".padEnd(22)}first`,
      `${"  token expires:".padEnd(22)}2031-02-03T04:05:06.000Z`,
      `${"  fixture renewal:".padEnd(22)}due`,
    ]);
    assert.match(lines[start + 4] ?? "", /^ {2}together auth:/, "the Codex rows end after the renewal lines");
    assert.equal(exitCode, 0);
  });

  const fakeJwt = `eyJfixture.${randomUUID()}.fakesignature`;

  it("scrubs the label and value of a neutral auth field", async (t) => {
    const fakeExact = `FAKE-TOGETHER-KEY-${randomUUID()}`;
    assert.equal(registerExactCredential("together", fakeExact), true);
    t.mock.method(PROVIDER_AUTH_INSPECTORS, "codex", async (): Promise<DoctorAuthInspection> => ({
      ...neutralInspection,
      result: ok({
        identity: [{ label: `fixture account ${fakeJwt}:`, value: fakeExact, pass: true }],
        expiresAt: undefined,
        renewal: [],
      }),
    }));
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "fixture", true, allPassIO(lines));
    const line = lines.find((text) => text.startsWith("  fixture account ")) ?? "";
    assert.equal(line.includes(fakeJwt) || line.includes(fakeExact), false, "Doctor must scrub both auth field parts");
    assert.match(line, /^ {2}fixture account <redacted-jwt>:\s*<redacted>$/);
    assert.equal(exitCode, 0);
  });

  it("scrubs a credential marker in the Z.ai auth row", async (t) => {
    const marker = `FIXTURE-ZAI-MARKER-${randomUUID()}`;
    assert.equal(registerExactCredential("zai", marker), true);
    const inspect = t.mock.method(PROVIDER_AUTH_INSPECTORS, "zai", async (): Promise<DoctorAuthInspection> => ({
      ...neutralInspection,
      result: err({ kind: "invalid", message: `fixture error for ${marker}` }),
    }));
    const lines: string[] = [];
    await runDoctor(defaultConfig(), "fixture", true, allPassIO(lines));

    assert.equal(inspect.mock.callCount(), 1);
    const line = lines.find((text) => text.startsWith("  zai auth:")) ?? "";
    assert.ok(/^ {2}zai auth:\s+INVALID \(fixture error for <redacted>\)$/.test(line),
      "The Z.ai auth row must replace the marker with <redacted>");
  });

  it("scrubs the invalid auth message and keeps exit code 1", async (t) => {
    t.mock.method(PROVIDER_AUTH_INSPECTORS, "codex", async (): Promise<DoctorAuthInspection> => ({
      ...neutralInspection,
      result: err({ kind: "invalid", message: `fixture error for ${fakeJwt}` }),
    }));
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "fixture", true, allPassIO(lines));
    const line = lines.find((text) => text.startsWith("  codex auth:")) ?? "";
    assert.equal(line.includes(fakeJwt), false, "Doctor must scrub the invalid auth message");
    assert.match(line, /^ {2}codex auth:\s+INVALID \(fixture error for <redacted-jwt>\)$/);
    assert.equal(exitCode, 1);
  });
});

// ---------------------------------------------------------------------------
// credentialUsable → providersWithCredentials (CPLX-03 regression)
// ---------------------------------------------------------------------------
// Mutation-proof control: if credentialUsable is stuck at false, every resolved
// codex model would produce a provider_unconfigured finding. (avoids PF-011)
//
describe("runDoctor — credentialUsable drives providersWithCredentials", () => {
  it("a provider with a valid auth file is in providersWithCredentials — its agent models are not flagged as provider_unconfigured", async () => {
    const lines: string[] = [];
    const exitCode = await runDoctor(defaultConfig(), "/path/subswitch.config.json", true, {
      ...allPassIO(lines),
      listAgentFiles: async () => ["/project/.claude/agents/worker.md"],
      readTextFile: async () => "---\nmodel: gpt-6.2-sol\n---\n",
    });
    assert.equal(exitCode, 0, "a provider with valid credentials must not trigger provider_unconfigured");
    assert.doesNotMatch(lines.join("\n"), /agent model:.*provider is not configured/,
      "a provider whose auth file is valid must not produce a 'not configured' agent finding");
  });
});

// ---------------------------------------------------------------------------
// makeLiveListAgentFiles — factory-level absolute path resolution (item 1 guard)
// ---------------------------------------------------------------------------

describe("makeLiveListAgentFiles — absolute path deduplication", () => {
  it("resolves both a relative and the matching absolute path to the same absolute entry so Set deduplication fires", async () => {
    // Canonicalize before chdir: on macOS /var is a symlink to /private/var, so
    // mkdtemp returns /var/folders/... but process.cwd() returns /private/var/folders/...
    // after chdir.  Resolving the symlink up front ensures both strings match.
    const tmpDirRaw = await mkdtemp(join(tmpdir(), "croxy-doctor-factory-test-"));
    const tmpDir = await realpath(tmpDirRaw);
    const originalCwd = process.cwd();
    try {
      process.chdir(tmpDir);
      // Create .claude/agents/test.md under tmpDir (which is now cwd).
      await mkdir(join(tmpDir, ".claude", "agents"), { recursive: true });
      await writeFile(join(tmpDir, ".claude", "agents", "test.md"), "---\nmodel: test\n---\n", "utf8");

      const listAgentFiles = makeLiveListAgentFiles();
      // Relative path — points at cwd/.claude/agents (cwd === canonical tmpDir)
      const relPath = join(".", ".claude", "agents");
      // Absolute path — the same physical directory, now also canonical
      const absPath = join(tmpDir, ".claude", "agents");

      const relResult = await listAgentFiles(relPath);
      const absResult = await listAgentFiles(absPath);

      assert.ok(relResult.length > 0, "relative path must return at least one file");
      assert.ok(absResult.length > 0, "absolute path must return at least one file");

      // Both calls must return identical absolute path strings for the same file.
      const combined = new Set([...relResult, ...absResult]);
      assert.equal(
        combined.size,
        1,
        `both relative and absolute paths for the same directory must yield identical absolute paths so the Set collapses them to one entry; got: ${JSON.stringify([...combined])}`,
      );
    } finally {
      process.chdir(originalCwd);
      await rm(tmpDirRaw, { recursive: true, force: true });
    }
  });
});

it("doctor checks Together once through its injected Keychain seam and reports only the source", async (t) => {
  const key = "FAKE-TOGETHER-KEY-doctor";
  const exec = t.mock.fn(async () => ({ stdout: `${key}\n` }));
  const lines: string[] = [];
  const loaded = loadConfig({ configPath: "fixture", readFile: () => "{}", env: {} });
  assert.ok(loaded.ok);
  const exitCode = await runDoctor(loaded.value.config, "fixture", true, {
    ...allPassIO(lines), togetherKeyReader: { env: {}, platform: "darwin", exec, setTimer: () => () => {} },
  });
  assert.equal(exec.mock.callCount(), 1);
  assert.equal(exitCode, 0);
  assert.match(lines.join("\n"), /together auth:\s+OK \(keychain\)$/m);
  assert.ok(!lines.join("\n").includes(key));
});

// ---------------------------------------------------------------------------
// Codex auth row text — byte-for-byte pin, colour on
// ---------------------------------------------------------------------------
// The doctor auth seam must leave every Codex row exactly as it was: the same
// labels, padding, colour codes, order, hints and exit codes.

describe("doctor Codex auth row text", () => {
  const authFilePath = "/fixture/codex/auth.json";
  const jwt = (claims: Record<string, unknown>): string =>
    `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
  const fullToken = jwt({ exp: 1_893_456_000, "https://api.openai.com/auth": { chatgpt_account_id: "acct-fixture-123456" } });
  const fullFile = JSON.stringify({
    auth_mode: "chatgpt", last_refresh: "2026-01-02T03:04:05Z", tokens: { access_token: fullToken, refresh_token: "ref" },
  });
  const bareFile = JSON.stringify({ tokens: { access_token: jwt({ sub: "fixture" }), refresh_token: "ref" } });
  const failure = (message: string, code?: string): Error => Object.assign(new Error(message), code === undefined ? {} : { code });
  const label = (text: string): string => `  ${text}`.padEnd(22);
  const green = (text: string): string => `\u001b[32m${text}\u001b[39m`;
  const red = (text: string): string => `\u001b[31m${text}\u001b[39m`;
  const dim = (text: string): string => `\u001b[2m${text}\u001b[22m`;
  const fileRow = `${label("codex.authFile:")}${authFilePath}`;
  interface CodexRowCase {
    readonly name: string;
    readonly read: () => Promise<string>;
    readonly optedIn: boolean;
    readonly exit: number;
    readonly lines: readonly string[];
  }
  const rows: readonly CodexRowCase[] = [
    {
      name: "a full auth file", read: async () => fullFile, optedIn: false, exit: 0,
      lines: [fileRow, `${label("codex auth mode:")}${green("chatgpt")}`, `${label("codex account:")}…123456`,
        `${label("token expires:")}2030-01-01T00:00:00.000Z`, `${label("last refresh:")}2026-01-02T03:04:05Z`],
    },
    {
      name: "an auth file with no mode, account, expiry or refresh time", read: async () => bareFile, optedIn: true, exit: 0,
      lines: [fileRow, `${label("codex auth mode:")}${green("unknown")}`, `${label("codex account:")}(none)`,
        `${label("token expires:")}(no exp claim)`, `${label("last refresh:")}(unknown)`],
    },
    {
      name: "an auth file that does not parse", read: async () => "not json", optedIn: false, exit: 1,
      lines: [fileRow, `${label("codex auth:")}${red("INVALID (codex auth file is not valid JSON — run `codex login`)")}`],
    },
    {
      name: "an unreadable auth file and no codex block", read: async () => { throw failure("EACCES: permission denied", "EACCES"); },
      optedIn: false, exit: 0,
      lines: [fileRow, `${label("codex auth:")}${dim("unconfigured")} (run \`codex login\` to enable codex routing)`],
    },
    {
      name: "a missing auth file and a codex block", read: async () => { throw failure("ENOENT: no such file", "ENOENT"); },
      optedIn: true, exit: 1,
      lines: [fileRow, `${label("codex auth:")}${red("UNAVAILABLE")} (no auth file — run \`codex login\`)`,
        "  note: the Anthropic leg works without codex auth; only codex models are affected"],
    },
    {
      name: "a missing auth file named only in the error message and a codex block",
      read: async () => { throw failure("ENOENT: no such file"); }, optedIn: true, exit: 1,
      lines: [fileRow, `${label("codex auth:")}${red("UNAVAILABLE")} (no auth file — run \`codex login\`)`,
        "  note: the Anthropic leg works without codex auth; only codex models are affected"],
    },
    {
      name: "an unreadable auth file and a codex block", read: async () => { throw failure("EACCES: permission denied", "EACCES"); },
      optedIn: true, exit: 1,
      lines: [fileRow, `${label("codex auth:")}${red("UNAVAILABLE")} (cannot read auth file — run \`codex login\`)`,
        "  note: the Anthropic leg works without codex auth; only codex models are affected"],
    },
  ];

  for (const row of rows) {
    it(`writes the same Codex rows and exit code for ${row.name}`, async (t) => {
      const loaded = loadConfig({ configPath: "fixture", env: {},
        readFile: () => JSON.stringify({ providers: { codex: { authFile: authFilePath } } }) });
      assert.ok(loaded.ok);
      const lines: string[] = [];
      const readAuthFile = t.mock.fn(row.read);
      const exitCode = await runDoctor(loaded.value.config, "fixture", true,
        { ...allPassIO(lines), color: true, readAuthFile },
        new Set<ProviderId>(row.optedIn ? ["codex"] : []));
      const start = lines.indexOf(fileRow);
      const end = lines.findIndex((line, index) => index > start && line.startsWith("  together"));
      assert.ok(start >= 0 && end > start, lines.join("\n"));
      assert.deepEqual(lines.slice(start, end), row.lines);
      assert.equal(exitCode, row.exit);
      assert.deepEqual(readAuthFile.mock.calls.map((call) => call.arguments), [[authFilePath]]);
    });
  }
});

describe("doctor Together key severity matrix", () => {
  const key = "FAKE-TOGETHER-KEY-doctor-matrix";
  const envOnly = /\(Set TOGETHER_API_KEY \(environment variable only on this platform\)\.\)/;
  const keychainHint = /\(Set TOGETHER_API_KEY or add the macOS Keychain item "Subswitch Together API key"\.\)/;
  const rows = [
    { name: "no block, pin or key", block: false, pin: false, value: undefined, platform: "linux", exit: 0, auth: /together auth:\s+unconfigured /, hint: envOnly },
    { name: "a block and no key", block: true, pin: false, value: undefined, platform: "linux", exit: 1, auth: /together auth:\s+UNAVAILABLE /, hint: envOnly },
    { name: "a pin and no key", block: false, pin: true, value: undefined, platform: "linux", exit: 1, auth: /together auth:\s+unconfigured /, hint: envOnly },
    { name: "a block and a malformed key", block: true, pin: false, value: `${key} x`, platform: "linux", exit: 1, auth: /together auth:\s+UNAVAILABLE \(key is malformed\) /, hint: envOnly },
    { name: "a pin and an env key", block: false, pin: true, value: key, platform: "linux", exit: 0, auth: /together auth:\s+OK \(env\)$/m, hint: undefined },
    { name: "no block and no key on macOS", block: false, pin: false, value: undefined, platform: "darwin", exit: 0, auth: /together auth:\s+unconfigured /, hint: keychainHint },
  ] as const;

  for (const row of rows) {
    it(`exits ${row.exit} for ${row.name}`, async (t) => {
      const lines: string[] = [];
      const exec = t.mock.fn(async (): Promise<{ stdout: string }> => { throw new Error("item not found"); });
      const loaded = loadConfig({ configPath: "fixture", env: {},
        readFile: () => JSON.stringify(row.block ? { providers: { together: {} } } : {}) });
      assert.ok(loaded.ok);
      const exitCode = await runDoctor(loaded.value.config, "fixture", true, {
        ...allPassIO(lines),
        togetherKeyReader: { env: row.value === undefined ? {} : { [TOGETHER_API_KEY_ENV]: row.value },
          platform: row.platform, exec, setTimer: () => () => {} },
        listAgentFiles: async () => (row.pin ? ["/project/.claude/agents/worker.md"] : []),
        readTextFile: async () => "---\nmodel: together:fixture/unlisted\n---\n",
      }, loaded.value.configuredProviders);
      const output = lines.join("\n");
      assert.equal(exitCode, row.exit, output);
      assert.match(output, row.auth);
      if (row.hint !== undefined) assert.match(output, row.hint);
      if (row.platform === "linux") assert.doesNotMatch(output, /Keychain/);
      assert.equal(exec.mock.callCount(), row.platform === "darwin" ? 1 : 0);
      const agentRow = /agent model:\s+FAIL \/project\/\.claude\/agents\/worker\.md: model "together:fixture\/unlisted"/;
      if (row.pin && row.value === undefined) assert.match(output, agentRow);
      else assert.doesNotMatch(output, /agent model:/);
      assert.ok(!output.includes(key), "doctor must never print the key value");
    });
  }
});

describe("doctor Z.ai plan", () => {
  const cases = [
    ["without a block", undefined, "off"],
    ["with the route off", { enabled: false }, "off"],
    ["with an env key", {}, "env"],
    ["with a Keychain item", {}, "keychain"],
    ["without a key", {}, "missing"],
  ] as const;
  for (const [label, zai, source] of cases) {
    it(`reports auth, TLS and pins, and no terms row, ${label}`, async () => {
      const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers: { zai } }) });
      assert.ok(loaded.ok);
      const lines: string[] = [];
      const hosts: string[] = [];
      const calls: string[][] = [];
      let reads = 0;
      const env = Object.defineProperty({}, "SUBSWITCH_ZAI_API_KEY", { get: () => {
        reads++;
        return source === "env" ? "X".repeat(16) : undefined;
      } });
      const result = await runDoctor(loaded.value.config, "fixture", true, {
        ...allPassIO(lines),
        tlsConnect: async host => { hosts.push(host); return { kind: "reachable" }; },
        listAgentFiles: async dir => dir.startsWith("/") ? ["/user/home-agent.md"] : ["/project/workspace-agent.md"],
        readTextFile: async () => "---\nmodel: zai:glm\n---\n",
        togetherKeyReader: { env: {}, platform: "darwin", setTimer: () => () => {}, exec: async () => {
          throw Object.assign(new Error("item not found"), { code: 44 });
        } },
        zaiKeyReader: { env, platform: "darwin", setTimer: () => () => {}, exec: async (_file, args) => {
          calls.push(args);
          if (source !== "keychain") throw Object.assign(new Error("fixture"), { code: 44 });
          return { stdout: "fixture attributes" };
        } },
      }, loaded.value.configuredProviders);
      const output = lines.join("\n");
      const active = source !== "off";
      assert.equal(reads, active ? 1 : 0);
      assert.equal(hosts.includes("api.z.ai"), active);
      assert.equal(lines.some(line => line.startsWith("  zai terms:")), false);
      const authText = (provider: string) => {
        const prefix = `  ${provider} auth:`;
        return lines.find(line => line.startsWith(prefix))?.slice(prefix.length).trim();
      };
      const expectedAuth = {
        off: "not turned on (run `subswitch login zai`)",
        env: "OK (env)",
        keychain: "OK (keychain)",
        missing: "UNAVAILABLE (Run `subswitch login zai`, then `subswitch restart`. If you use `SUBSWITCH_ZAI_API_KEY`, stop the relay and start it from a shell that has the key.)",
      };
      assert.equal(authText("zai"), expectedAuth[source]);
      assert.equal(authText("together"), 'unconfigured (Set TOGETHER_API_KEY or add the macOS Keychain item "Subswitch Together API key".)');
      assert.equal(authText("kimi"), 'not turned on (add a "providers.kimi" block to the user configuration or to a file selected with SUBSWITCH_CONFIG)');
      assert.deepEqual(calls, source === "keychain" || source === "missing" ?
        [["find-generic-password", "-s", "Subswitch Z.ai Coding Plan key", "-a", "subswitch"]] : []);
      assert.equal(lines.filter(line => /can send workspace content/.test(line)).length, 1);
      assert.ok(/agent model:\s+info "\/project\/workspace-agent\.md".*can send workspace content/.test(output),
        "The project pin must show an info row");
      assert.ok(!/home-agent\.md.*can send workspace content|X{16}/.test(output),
        "The output must not show a home pin notice or a key value");
      const pinFailures = lines.filter(line => line.endsWith("but its provider is not configured")).map(line => line.trim());
      assert.deepEqual(pinFailures, source === "missing" || source === "off" ? [
        'FAIL /project/workspace-agent.md: model "zai:glm" resolves to "glm-5.4" but its provider is not configured',
        'FAIL /user/home-agent.md: model "zai:glm" resolves to "glm-5.4" but its provider is not configured',
      ] : []);
      assert.equal(result, source === "missing" || source === "off" ? 1 : 0);
    });
  }
});

interface GrokDoctorFault {
  readonly layout?: "binary_missing" | "launcher_unverified";
  readonly version?: "version_unsupported" | "version_untested" | "start_timeout";
  readonly missing?: readonly string[];
}

/** Fake checks of the Grok route. They record each call and start no program. */
const grokDoctor = async (t: TestContext, fault: GrokDoctorFault = {}) => {
  const stateDir = await realpath(await mkdtemp(join(tmpdir(), "subswitch-doctor-grok-")));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const calls: string[] = [];
  const folders: string[] = [];
  const binaryPath = "/fixture/bin/grok";
  const deps: GrokCommandDeps = {
    stateDir,
    runner: () => ({
      checkLayout: () => { calls.push("layout"); return fault.layout === undefined ? ok({ binaryPath }) : err(fault.layout); },
      checkVersion: async ({ cwd, tmp }) => {
        calls.push("version");
        folders.push(cwd, tmp);
        assert.deepEqual([await readdir(cwd), await readdir(tmp)], [[], []], "The version check gets empty folders");
        return fault.version === undefined ? ok({ binaryPath, version: "2.0.25" }) : err(fault.version);
      },
    }),
    executable: path => { calls.push(`tool ${path}`); return !fault.missing?.includes(path); },
  };
  return { deps, calls, folders, stateDir, binaryPath };
};
const grokTools = ["/bin/sh", "/usr/bin/curl", "/usr/bin/grep"];
/** A config with a Grok block. `null` is a config with no block. */
const grokBlock = (grok: Record<string, unknown> | null = {}) => {
  const providers = grok === null ? {} : { grok };
  const loaded = loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({ providers }) });
  assert.ok(loaded.ok);
  return loaded.value;
};
const grokReport = async (deps: GrokCommandDeps, extra: Partial<DoctorIO> = {}, grok: Record<string, unknown> | null = {}) => {
  const lines: string[] = [];
  const { config, configuredProviders } = grokBlock(grok);
  const exit = await runDoctor(config, "fixture", true, { ...allPassIO(lines), ...extra, grok: deps }, configuredProviders);
  return { exit, output: lines.join("\n") };
};

describe("runDoctor — Grok route", () => {
  it("checks the layout, the guard programs and the version of a configured route, and reads no sign-in", async (t) => {
    const { deps, calls, folders, binaryPath } = await grokDoctor(t);
    const authReads: string[] = [];
    const { readAuthFile } = allPassIO([]);
    const { exit, output } = await grokReport(deps, { readAuthFile: async path => { authReads.push(path); return readAuthFile(); } });
    assert.ok(output.split("\n").some(line => line.startsWith("  grok.binary:") && line.endsWith(JSON.stringify(binaryPath))));
    assert.match(output, /^  grok version:\s+2\.0\.25$/m);
    assert.match(output, /^  grok sign-in:\s+not checked$/m);
    assert.doesNotMatch(output, /grok.*signed in|grok guard:/i);
    assert.deepEqual(calls, [...grokTools.map(path => `tool ${path}`), "layout", "version"]);
    for (const folder of folders) await assert.rejects(readdir(folder), { code: "ENOENT" });
    assert.deepEqual(authReads.filter(path => path.includes(".grok")), []);
    assert.equal(exit, 0, output);
  });

  for (const [fault, text] of [
    [{ layout: "binary_missing" }, GROK_ERRORS.binary_missing.text],
    [{ layout: "launcher_unverified" }, GROK_ERRORS.launcher_unverified.text],
    [{ version: "version_unsupported" }, GROK_ERRORS.version_unsupported.text],
    [{ version: "version_untested" }, GROK_ERRORS.version_untested.text],
    [{ version: "start_timeout" }, GROK_ERRORS.start_timeout.text],
  ] as const) {
    it(`fails a configured route with the fixed text: ${JSON.stringify(fault)}`, async (t) => {
      const { deps, calls } = await grokDoctor(t, fault);
      const { exit, output } = await grokReport(deps);
      assert.ok(output.split("\n").some(line => line.startsWith("  grok version:") && line.endsWith(`FAIL (${text})`)), output);
      assert.equal(calls.includes("version"), "version" in fault);
      assert.equal(exit, 1);
    });
  }

  it("fails a configured route when a program of the tool guard is missing", async (t) => {
    const { deps } = await grokDoctor(t, { missing: ["/usr/bin/curl", "/usr/bin/grep"] });
    const { exit, output } = await grokReport(deps);
    assert.match(output, /^  grok guard:\s+FAIL \(the tool guard of Subswitch needs \/usr\/bin\/curl, \/usr\/bin\/grep\)$/m);
    assert.equal(exit, 1);
  });

  it("starts no program when the state folder is in a repository", async (t) => {
    const { deps, calls, stateDir } = await grokDoctor(t);
    await mkdir(join(stateDir, ".git"));
    const { exit, output } = await grokReport(deps);
    assert.match(output, /^  grok state:\s+FAIL \(The Subswitch state folder is in a git repository/m);
    assert.ok(!calls.includes("version") && !calls.includes("layout"), calls.join());
    assert.equal(exit, 1);
  });

  it("makes no check of a route that is off", async (t) => {
    const { deps, calls } = await grokDoctor(t, { layout: "binary_missing" });
    const { exit, output } = await grokReport(deps, {}, { enabled: false });
    assert.match(output, /^  grok auth:\s+not turned on \(set `providers\.grok\.enabled` to `true`\)$/m);
    assert.deepEqual(calls, []);
    assert.equal(exit, 0);
  });

  for (const [fault, found] of [
    [{}, "program found; sign-in not checked"],
    [{ layout: "binary_missing" }, GROK_ERRORS.binary_missing.text],
    [{ layout: "launcher_unverified" }, GROK_ERRORS.launcher_unverified.text],
  ] as const) {
    it(`starts no program in auto and does not fail: ${JSON.stringify(fault)}`, async (t) => {
      const { deps, calls } = await grokDoctor(t, fault);
      const check = grokCheck(await inspectGrok("auto", grokBlock().config.providers.grok, deps), false);
      assert.deepEqual(check.lines, [`  grok auth:`.padEnd(22) + `auto (no block); ${found}`]);
      assert.equal(check.failed, false);
      assert.deepEqual(calls, [...grokTools.map(path => `tool ${path}`), "layout"]);
    });
  }

  it("warns about a missing guard program in auto and does not fail", async (t) => {
    const { deps } = await grokDoctor(t, { missing: ["/usr/bin/curl"] });
    const check = grokCheck(await inspectGrok("auto", grokBlock().config.providers.grok, deps), false);
    assert.deepEqual(check.lines.slice(1), ["  grok guard:".padEnd(22) + "WARN (the tool guard of Subswitch needs /usr/bin/curl)"]);
    assert.equal(check.failed, false);
  });

  for (const layout of ["binary_missing", "launcher_unverified"] as const) {
    it(`gives no warning in auto about the guard programs with no usable Grok program: ${layout}`, async (t) => {
      const { deps } = await grokDoctor(t, { layout, missing: grokTools });
      const check = grokCheck(await inspectGrok("auto", grokBlock().config.providers.grok, deps), false);
      assert.deepEqual(check.lines, [`  grok auth:`.padEnd(22) + `auto (no block); ${GROK_ERRORS[layout].text}`]);
      assert.equal(check.failed, false);
    });
  }

  it("gives no warning and no failure for Grok with no block and no program", async (t) => {
    const { deps, calls } = await grokDoctor(t, { layout: "binary_missing", missing: grokTools });
    const { exit, output } = await grokReport(deps, {}, null);
    assert.deepEqual(output.split("\n").filter(line => /grok/i.test(line)),
      [`  grok auth:`.padEnd(22) + `auto (no block); ${GROK_ERRORS.binary_missing.text}`]);
    assert.deepEqual(calls, [...grokTools.map(path => `tool ${path}`), "layout"]);
    assert.equal(exit, 0, output);
  });

  it("gives a project agent the auto row and the project row with no block", async (t) => {
    const { deps, calls } = await grokDoctor(t);
    const { exit, output } = await grokReport(deps, {
      listAgentFiles: async () => ["/fixture/agent.md"], readTextFile: async () => "---\nmodel: grok:grok-4.6\n---\n",
    }, null);
    const pin = '"/fixture/agent.md": model "grok:grok-4.6"';
    assert.ok(output.includes(`${pin} uses your Grok sign-in in auto mode. Set providers.grok.enabled to false to turn it off.`), output);
    assert.ok(output.includes(`${pin} can send workspace content to your Grok plan.`), output);
    assert.ok(!calls.includes("version"), calls.join());
    assert.equal(exit, 0, output);
  });

  for (const [providers, rows] of [[{ grok: {} }, 1], [{ grok: { enabled: false } }, 0]] as const) {
    it(`names a project agent that uses the Grok plan: ${JSON.stringify(providers)}`, async (t) => {
      const { deps } = await grokDoctor(t);
      const { exit, output } = await grokReport(deps, {
        listAgentFiles: async () => ["/fixture/agent.md"], readTextFile: async () => "---\nmodel: grok:grok-4.6\n---\n",
      }, providers.grok);
      assert.equal(output.split('"/fixture/agent.md": model "grok:grok-4.6" can send workspace content to your Grok plan.').length - 1, rows);
      assert.equal(exit, 0, output);
    });
  }
});
