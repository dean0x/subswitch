import assert from "node:assert/strict";
import { it } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, loadConfigCandidate } from "../../src/config.js";
import { prepareConfigReload } from "../../src/config-reload.js";
import { createConsoleLogger } from "../../src/logger.js";
import { missingCursorSdkDeps } from "../helpers/cursor-fake-host.js";
import { buildTestDeps } from "../helpers/server-deps.js";

function parsed(input: object) {
  const result = loadConfig({ configPath: "fixture.json", env: {}, readFile: () => JSON.stringify(input) });
  assert.equal(result.ok, true);
  return result.value;
}

function fixture(initial: object = {}, portOverride?: number, options?: Parameters<typeof buildTestDeps>[2]) {
  const previous = parsed(initial);
  const start = { ...previous.config, port: portOverride ?? previous.config.port };
  const lines: string[] = [];
  const built = buildTestDeps(start, createConsoleLogger("info", line => lines.push(line), false), options);
  assert.equal(built.ok, true);
  const deps = built.value;
  assert.equal(typeof deps.buildReloadSnapshot, "function", "buildDeps supplies a reload builder");
  const reload = (input: object, file = previous, snapshot = deps.initialSnapshot) =>
    deps.buildReloadSnapshot(parsed(input), file, snapshot);
  return { deps, previous, reload, lines };
}

const restart = "level=info event=config_restart_required";
const ignoredPath = "level=warn event=cursor_binary_path_ignored path=providers.cursor.binaryPath";
const routePolicy = { clients: ["claude-code"], primary: { profile: "fixture", model: "gpt-6.2-sol", effort: "high" } };
const profile = { provider: "codex", product: "chatgpt-codex", billing: "subscription", account: "fixture",
  credential: { kind: "native-oauth", authFile: "/synthetic/auth.json" } };
const namedRule = { primary: "anthropic", claudeModel: "claude-opus-5-5", fallbacks: [{ target: "codex:sol" }] };

it("keeps restart-only settings and writes one fixed line for their changes", () => {
  const { deps, reload, lines } = fixture({ port: 22001 });
  const result = reload({
    port: 22002, logLevel: "error", limits: { pingIntervalMs: 1234 },
    anthropic: { connectTimeoutMs: 1234 },
    configVersion: 2, accessProfiles: { fixture: profile }, routes: { explicit: routePolicy },
    providers: { codex: { requestTimeoutMs: 1234, aliases: { "fixture-alias": "gpt-6.2-sol" } } },
  });
  assert.equal(result.ok, true);
  const next = result.value;
  assert.deepEqual(next.config, {
    ...deps.config,
    providers: { ...deps.config.providers, codex: { ...deps.config.providers.codex, aliases: { "fixture-alias": "gpt-6.2-sol" } } },
  });
  assert.equal(next.resolve("fixture-alias").kind, "resolved");
  assert.deepEqual(lines, [restart]);
});

it("compares the candidate port with the previous file port, not the bound port", () => {
  const { reload, lines } = fixture({ port: 22001 }, 22003);
  const moved = parsed({ port: 22002 });
  assert.equal(reload({ port: 22001 }).ok, true);
  const first = reload({ port: 22002 });
  assert.equal(first.ok, true);
  assert.equal(reload({ port: 22002 }, moved, first.value).ok, true);
  assert.equal(first.value.config.port, 22003);
  assert.deepEqual(lines, [restart]);
});

it("keeps the CLI log level without a restart notice for a hot edit", t => {
  const dir = mkdtempSync(join(tmpdir(), "subswitch-log-level-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, "{}");
  const prepared = prepareConfigReload({ paths: [configPath], load: parse => parse({ configPath, env: {} }) });
  assert.ok(prepared.ok);
  const events: string[] = [];
  const built = buildTestDeps({ ...prepared.value.initial.config, logLevel: "debug" }, { log: (_level, event) => events.push(event) });
  assert.ok(built.ok);
  let now = 0;
  const current = built.value.watchConfig(prepared.value, { monotonic: () => now });
  writeFileSync(configPath, JSON.stringify({ hints: { notEnabled: "Hot edit." } }));
  now = 1000;
  const next = current();
  assert.equal(next.config.logLevel, "debug");
  assert.equal(next.config.hints?.notEnabled, "Hot edit.");
  assert.deepEqual(events, ["config_reloaded"]);
});

it("keeps every enabled provider instance on a hint-only change", () => {
  const initial = { providers: { together: {}, kimi: {}, gemini: {}, cursor: { allowPaidModels: false } } };
  const { deps, reload, lines } = fixture(initial);
  assert.equal(deps.providers.together, deps.togetherRedirect);
  const result = reload({ ...initial, hints: { notEnabled: "Ask about {id}." } });
  assert.equal(result.ok, true);
  for (const id of ["codex", "together", "kimi", "gemini", "cursor"] as const) {
    assert.equal(result.value.providers[id], deps.providers[id], id);
  }
  assert.deepEqual(lines, []);
});

it("publishes a new body cap and Claude aliases when retired values change without a restart", () => {
  const { deps, reload, lines } = fixture({ codexIngress: { enabled: true, claude: { aliases: { worker: "claude-sonnet-5" } } } });
  const result = reload({ codexIngress: { enabled: [], subscriptionBaseUrl: 42, claude: { aliases: { worker: "claude-opus-5" } } },
    limits: { maxBufferedBodyBytes: 64 } });
  assert.equal(result.ok, true);
  assert.equal(result.value.config.limits.maxBufferedBodyBytes, 64);
  assert.deepEqual(result.value.config.claudeAliases, { worker: "claude-opus-5" });
  assert.equal(result.value.providers.codex, deps.providers.codex);
  assert.deepEqual(lines, []);
});

it("vets a raw restart-only host before it checks a redirect collision", (t) => {
  const { deps, lines } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "subswitch-hot-set-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configPath = join(dir, "config.json");
  const options = { configPath, env: {} };
  writeFileSync(configPath, "{}");
  const prepared = prepareConfigReload({ paths: [configPath], load: parse => parse(options) });
  assert.equal(prepared.ok, true);
  let now = 0;
  const get = prepared.value.watch({ initialSnapshot: deps.initialSnapshot, build: deps.buildReloadSnapshot,
    clock: { monotonic: () => now }, logger: deps.logger });
  writeFileSync(configPath, JSON.stringify({
    anthropic: { baseUrl: "https://different.invalid" }, modelRedirects: { sol: namedRule },
  }));
  const startup = loadConfig(options);
  assert.equal(startup.ok, false);
  assert.match(startup.error.message, /source collides with routing name/);
  now = 1000;
  assert.equal(get(), deps.initialSnapshot);
  assert.deepEqual(lines, ["level=warn event=config_reload_rejected reason=host"]);
});

it("checks redirect collisions against the kept routes", () => {
  const { deps, reload, lines } = fixture({
    configVersion: 2, accessProfiles: { fixture: profile }, routes: { explicit: routePolicy },
  });
  const result = reload({ modelRedirects: { explicit: namedRule } });
  assert.equal(result.ok, false);
  assert.equal(result.error, "schema");
  assert.deepEqual(deps.modelRedirects.rules, []);
  assert.deepEqual(lines, []);
});

it("rejects a hot alias that conflicts with a restart-only route", () => {
  const routes = { explicit: routePolicy };
  const aliases = { explicit: "gpt-6.2-sol" };
  const start = { configVersion: 2, accessProfiles: { fixture: profile }, routes };
  const { reload, deps, lines } = fixture(start);
  const invalidFile = { configPath: "fixture.json", env: {},
    readFile: () => JSON.stringify({ ...start, providers: { codex: { aliases } } }) };
  const cold = loadConfig(invalidFile);
  assert.equal(cold.ok, false);
  assert.equal(cold.error.reason, "schema");
  const candidate = loadConfigCandidate(invalidFile);
  assert.ok(candidate.ok);
  const empty = fixture();
  assert.deepEqual(empty.deps.buildReloadSnapshot(candidate.value, empty.previous, empty.deps.initialSnapshot),
    { ok: false, error: "schema" });
  const next = reload({ providers: { codex: { aliases } } });
  assert.equal(next.ok, false);
  assert.equal(next.error, "schema");
  assert.equal(deps.resolve("explicit").kind, "unresolved");
  assert.deepEqual(lines, []);
});

it("gives no binaryPath warning for a reload that serve refuses", () => {
  const { reload, lines } = fixture();
  // The file is valid, but its redirect names a provider with no block.
  const refused = reload({ providers: { cursor: { binaryPath: "/unused/fixture" } },
    modelRedirects: { "claude-opus-5-5": { target: "kimi:kimi-for-coding" } } });
  assert.deepEqual([refused.ok, refused.ok ? undefined : refused.error], [false, "schema"]);
  assert.deepEqual(lines, []);
  assert.equal(reload({ providers: { cursor: { binaryPath: "/unused/fixture" } } }).ok, true);
  assert.deepEqual(lines, [ignoredPath]);
});

it("keeps the restart settings after the first Cursor start attempt", async t => {
  const { deps, reload, lines } = fixture({ providers: { cursor: { allowPaidModels: false, maxConcurrentRuns: 1 } } }, 22001,
    { providerDeps: { cursor: missingCursorSdkDeps() } });
  t.after(deps.shutdownProviders);
  assert.ok(deps.recordBoundPort);
  deps.recordBoundPort(22001);
  const changed = { providers: { cursor: {
    binaryPath: "/unused/fixture", maxConcurrentRuns: 2, allowPaidModels: true, maxRunOutputTokens: 73,
  } } };
  const beforeStart = reload(changed);
  assert.equal(beforeStart.ok, true);
  assert.deepEqual(beforeStart.value.config.providers.cursor, parsed(changed).config.providers.cursor);
  assert.deepEqual(lines.splice(0), [ignoredPath]);

  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const body = { model: "cursor:composer-2.5", max_tokens: 16, messages: [{ role: "user", content: "Fixture" }] };
  await deps.providers.cursor.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, "composer-2.5");
  assert.equal(res.statusCode, 503);
  const startup = "level=warn event=cursor_sdk_missing";
  assert.deepEqual(lines, [startup]);

  const auto = reload({ hints: { notEnabled: "Ask about {id}." } });
  assert.equal(auto.ok, true);
  assert.equal(auto.value.config.providers.cursor.optedIn, false);
  assert.equal(auto.value.config.providers.cursor.maxConcurrentRuns, 1);
  assert.notEqual(auto.value.providers.cursor, deps.providers.cursor);
  assert.deepEqual(lines, [startup, restart]);
  const keyless = reload({ providers: { cursor: { maxConcurrentRuns: 1 } } }, parsed({}), auto.value);
  assert.equal(keyless.ok, true);
  assert.equal(keyless.value.config.providers.cursor.optedIn, true);
  assert.equal(keyless.value.config.providers.cursor.allowPaidModels, false);
  assert.deepEqual(lines, [startup, restart]);
  const on = reload(changed, parsed({}), auto.value);
  assert.equal(on.ok, true);
  assert.deepEqual(on.value.config.providers.cursor, {
    ...deps.config.providers.cursor, optedIn: true, allowPaidModels: true, maxRunOutputTokens: 73,
  });
  assert.notEqual(on.value.providers.cursor, deps.providers.cursor);
  assert.equal(on.value.providers.cursor.close, deps.providers.cursor.close);
  assert.deepEqual(lines, [startup, restart, restart, ignoredPath]);
  const unchanged = reload({ providers: { cursor: { allowPaidModels: true, maxConcurrentRuns: 1 } } });
  assert.equal(unchanged.ok, true);
  assert.deepEqual(lines, [startup, restart, restart, ignoredPath]);
});
