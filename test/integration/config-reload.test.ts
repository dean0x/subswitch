import assert from "node:assert/strict";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { PassThrough, Readable, Writable } from "node:stream";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { cleanUp } from "../helpers/clean-up.js";
import { cliChildFolders, offlineDoctorConfig, readExecLog, runCliChild } from "../helpers/cli-child.js";
import { startRelayChild } from "../helpers/relay-child.js";
import { log as relayLog } from "../helpers/relay-lifecycle.js";
import { resolveConfigCandidates, type LoadConfigOptions } from "../../src/config.js";
import { prepareConfigReload, type ConfigReloadSource } from "../../src/config-reload.js";
import type { KimiStoreDeps } from "../../src/kimi-native-auth.js";
import { createConsoleLogger } from "../../src/logger.js";
import { KimiNativeError } from "../../src/kimi-errors.js";
import { buildTestDeps, refusingProviderDeps } from "../helpers/server-deps.js";
import { messageFrames, nativeEvents } from "../fixtures/native-messages.js";
import { DEVIN_ERRORS } from "../../src/devin-errors.js";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { TOGETHER_API_KEY_ENV } from "../../src/together-auth.js";
import { textTurn } from "../fixtures/together/streams.js";
import { makeAccessToken, makeAuthFileContent, sseHandler, startFakeUpstream, startSubswitch } from "./fake-upstreams.js";
import { err, ok } from "../../src/result.js";
import { prepareCursorWorkspaces } from "../../src/cursor-workspace.js";
import type { CursorArgv, CursorRunner } from "../../src/cursor-runner.js";
import { assistant, CHAT_ID, init, result } from "../fixtures/cursor-events.js";
import { signedInProcess } from "../helpers/cursor-fake-agent.js";
import keys from "../fixtures/zai/keys.json" with { type: "json" };

const healthPath = "/__subswitch/health";
const cursorModel = "cursor:composer-2.5";
const kimiModel = "kimi:k3";
const kimiDisabled = { providers: { kimi: { enabled: false } } };
const kimiOff = (hint: string) => `Kimi is not turned on. ${hint}`;
const geminiBlockForms = [{}, { enabled: true }, { enabled: false }, undefined];
const identitySchema = z.object({ pid: z.number().int().positive(), nonce: z.string().min(1) });
const errorSchema = z.object({ error: z.object({ message: z.string() }) });

const post = (url: string, model: string, path = "/v1/messages", extra: Record<string, unknown> = {}) =>
  fetch(`${url}${path}`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, max_tokens: 1024, messages: [{ role: "user", content: "fixture" }], ...extra }),
    signal: AbortSignal.timeout(5000) });

async function readHealth(url: string): Promise<unknown> {
  const response = await fetch(`${url}${healthPath}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  return response.json();
}

async function expectError(response: Response, status: number, message: string) {
  assert.equal(response.status, status);
  assert.equal(errorSchema.parse(await response.json()).error.message, message);
}

test("serve reloads its explicit file after the gate and keeps the health identity", async t => {
  const initial = { hints: { notEnabled: "First fixture hint." }, ...kimiDisabled,
    codexIngress: { enabled: "invalid", unknown: true } };
  const relay = await startRelayChild({ config: initial });
  t.after(relay.cleanup);
  await relay.waitFor("subswitch ready");
  const url = `http://127.0.0.1:${relay.port}`;
  const before = identitySchema.parse(await readHealth(url));
  assert.equal(before.pid, relay.child.pid);
  await expectError(await post(url, kimiModel), 400, kimiOff(initial.hints.notEnabled));

  const next = { ...initial, codexIngress: null, hints: { notEnabled: "Next fixture hint." } };
  await writeFile(relay.folders.configFile, JSON.stringify({ ...next, port: relay.port }));
  await delay(1050, undefined, { signal: t.signal });
  await expectError(await post(url, kimiModel), 400, kimiOff(next.hints.notEnabled));
  await relay.waitFor("event=config_reloaded");
  const after = identitySchema.parse(await readHealth(url));
  assert.ok(after.nonce === before.nonce, "The health nonce changed after an accepted reload");
  assert.equal(after.pid, before.pid);
  assert.equal(relay.stderr.match(/event=config_reloaded\b/g)?.length, 1);
  assert.doesNotMatch(relay.stderr, /event=config_restart_required\b/);
});

test("TP-6: a reload through every Gemini block form keeps the reply local without a Keychain call", async t => {
  const together = { baseUrl: "http://127.0.0.1:9/v1" };
  const base = { anthropic: { baseUrl: "http://127.0.0.1:9" }, authFallbacks: { carbon: { claudeModel: "opus" } } };
  const relay = await startRelayChild({ config: { ...base, providers: { together } }, offlineDarwin: true });
  t.after(relay.cleanup);
  await relay.waitFor("subswitch ready");
  const url = `http://127.0.0.1:${relay.port}`;
  const stderr = relay.child.stderr;
  assert.ok(stderr);
  const reloadCount = () => relay.stderr.match(/event=config_reloaded\b/g)?.length ?? 0;
  const pollMs = 20;
  const waitMs = 1000;
  for (const [index, gemini] of geminiBlockForms.entries()) {
    const config = { ...base, port: relay.port, providers: { together, gemini }, hints: { notEnabled: `Hint ${index}.` } };
    await writeFile(relay.folders.configFile, JSON.stringify(config));
    await delay(1050, undefined, { signal: t.signal });
    // Receive the HTTP reply before the parent reads the reload log.
    stderr.pause();
    try {
      await expectError(await post(url, "carbon"), 400, "The Gemini route was removed. Subswitch no longer sends the agy sign-in. Use an agy: model with the agy route.");
    } finally {
      globalThis.setImmediate(() => stderr.resume());
    }
    const expected = index + 1;
    const deadline = performance.now() + waitMs;
    for (let attempt = 0; attempt < waitMs / pollMs && reloadCount() < expected; attempt++) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(pollMs, remaining), undefined, { signal: t.signal });
    }
    assert.ok(reloadCount() >= expected, `Expected at least ${expected} reload events after edit ${expected}`);
  }
  assert.equal(reloadCount(), geminiBlockForms.length);
  assert.deepEqual(await readExecLog(relay.folders), ["preload"]);

  // The same child must record a Keychain attempt for a provider that still uses it.
  const control = await post(url, "together:fixture/control");
  await control.arrayBuffer();
  assert.ok((await readExecLog(relay.folders)).includes("execFile /usr/bin/security"));
});

async function configFiles(t: TestContext, implicit = false) {
  const root = await realpath(await mkdtemp(join(process.platform === "darwin" ? tmpdir() : homedir(), "reload-")));
  cleanUp(t, () => rm(root, { recursive: true, force: true }));
  const project = join(root, "subswitch.config.json");
  const user = join(root, "user.json");
  const options: LoadConfigOptions = { cwd: root, env: {}, ...(implicit ? { globalConfigPath: user } : { configPath: user }) };
  const source: ConfigReloadSource = { paths: resolveConfigCandidates(options).paths, load: parse => parse(options) };
  const write = (value: unknown, path = user) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  return { root, user, project, source, write };
}

async function watched(t: TestContext, source: ConfigReloadSource, options: NonNullable<Parameters<typeof startSubswitch>[1]> = {}, onSnapshot?: () => void) {
  let now = 0;
  const logs: string[] = [];
  const relay = await startSubswitch({}, { ...options, logger: createConsoleLogger("info", line => logs.push(line)),
    reload: { source, clock: { monotonic: () => now }, ...(onSnapshot === undefined ? {} : { onSnapshot }) } });
  cleanUp(t, relay.close);
  return { ...relay, nextGate: () => { now += 1000; }, ready: () => readHealth(relay.url),
    events: () => logs.filter(line => /event=config_(?:reload|restart)/.test(line)) };
}

const reloaded = "level=info event=config_reloaded";
const restart = "level=info event=config_restart_required";
const rejected = (reason: string) => `level=warn event=config_reload_rejected reason=${reason}`;
const cursorOff = (hint: string) => `Cursor is not turned on. ${hint}`;
const cursorRetry = "Subswitch tries the start again on the next valid request after 30 seconds.";
const cursorBinaryMissing = `Subswitch could not find a usable Cursor CLI binary. ${cursorRetry}`;
const cursorStateFolder = `Subswitch could not use a private Cursor state folder. ${cursorRetry}`;
const cursorStartTimeout = `Subswitch timed out while it prepared Cursor. ${cursorRetry}`;

test("rejects a project alias to Ollama at reload and reports the correction in doctor", async t => {
  const anthropic = await startFakeUpstream((_req, res) => res.end("Anthropic fixture"));
  const codex = await startFakeUpstream((_req, res) => res.end("Codex fixture"));
  t.after(() => Promise.all([anthropic.close(), codex.close()]));
  const files = await configFiles(t, true);
  const initial = { anthropic: { baseUrl: anthropic.url }, providers: {
    ollama: { address: new URL(anthropic.url).host, enabled: true }, codex: { baseUrl: codex.url },
  } };
  await files.write(initial);
  const relay = await watched(t, files.source);
  const aliases = { codex: { aliases: { worker: "ollama:fixture" } } };
  await files.write({ providers: aliases }, files.project);
  await files.write({ ...initial, providers: { ...initial.providers, ollama: { ...initial.providers.ollama, enabled: false } } });
  relay.nextGate();
  await expectError(await post(relay.url, "ollama:fixture", "/v1/messages/count_tokens"), 503,
    "Subswitch could not check who runs the Ollama server. Retry; if it repeats, run subswitch doctor.");
  assert.deepEqual(relay.events(), [rejected("ollama_alias")]);
  for (const upstream of [anthropic, codex]) {
    assert.equal(upstream.requests.length, 0);
    assert.equal(upstream.bytesReceived, 0);
  }

  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  await writeFile(folders.configFile, JSON.stringify({ providers: { ...aliases, ollama: { enabled: false } } }));
  for (const command of ["doctor", "serve"]) {
    const result = await runCliChild(folders, [command], { offlineDarwin: true });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /worker.*Use a modelRedirects rule or put the ollama: name on the model: line\./);
    assert.match(result.stderr, /If a relay is already running, its config did not change\./);
  }
});

test("keeps user alias providers at start and after a project edit", async t => {
  const files = await configFiles(t, true);
  await files.write({ providers: { kimi: { aliases: { worker: "k3.1-pro" } },
    codex: { aliases: { reviewer: "gpt-5.5" } } } });
  await files.write({ providers: { codex: { aliases: { worker: "gpt-6.1-sol" } } } }, files.project);
  const prepared = prepareConfigReload(files.source);
  assert.ok(prepared.ok);
  const logs: string[] = [], refusedStoreCalls: string[] = [];
  const deps = buildTestDeps(prepared.value.initial.config, createConsoleLogger("info", line => logs.push(line)), { refusedStoreCalls });
  assert.ok(deps.ok);
  t.after(deps.value.shutdownProviders);
  let now = 0;
  const check = deps.value.watchConfig(prepared.value, { monotonic: () => now });
  const route = (name: string) => {
    const resolution = check().resolve(name);
    return resolution.kind === "resolved" ? [resolution.target.provider, resolution.target.id] : [resolution.kind];
  };
  assert.deepEqual(route("worker"), ["kimi", "k3.1-pro"]);
  assert.deepEqual(route("reviewer"), ["codex", "gpt-5.5"]);
  await files.write({ providers: { codex: { aliases: {
    worker: "gpt-6.1-sol", reviewer: "k3.1-pro", spare: "gpt-6.1-sol",
  } } } }, files.project);
  now += 1000;
  assert.deepEqual(route("worker"), ["kimi", "k3.1-pro"]);
  assert.deepEqual(route("reviewer"), ["codex", "gpt-5.5"]);
  assert.deepEqual(route("spare"), ["codex", "gpt-6.1-sol"]);
  assert.deepEqual(logs.filter(line => /event=(?:alias_rejected|config_reloaded)\b/.test(line)).map(line =>
    line.match(/event=\w+/)?.[0]), ["event=alias_rejected", "event=alias_rejected", "event=alias_rejected", "event=config_reloaded"]);
  assert.deepEqual(refusedStoreCalls, []);
});

test("refuses taken project alias names and applies a new name when the user file is absent at reload", async t => {
  const files = await configFiles(t, true);
  const prepared = prepareConfigReload(files.source);
  assert.ok(prepared.ok);
  const logs: string[] = [];
  const deps = buildTestDeps(prepared.value.initial.config, createConsoleLogger("info", line => logs.push(line)));
  assert.ok(deps.ok);
  t.after(deps.value.shutdownProviders);
  let now = 0;
  const check = deps.value.watchConfig(prepared.value, { monotonic: () => now });
  const composer = check().resolve("composer");

  await files.write({ providers: { codex: { aliases: {
    "gpt-6.2-sol": "k3.1-pro", composer: "gpt-5.5", fast: "k3.1-pro",
  } } } }, files.project);
  now += 1000;
  assert.deepEqual(check().resolve("sol"), {
    kind: "resolved", target: { provider: "codex", id: "gpt-6.2-sol", family: "sol" },
  });
  assert.deepEqual(check().resolve("composer"), composer);
  const fast = check().resolve("fast");
  assert.equal(fast.kind === "resolved" ? fast.target.provider : fast.kind, "kimi");
  for (const name of ["gpt-6\\.2-sol", "composer"]) {
    assert.ok(logs.some(line => new RegExp(`event=alias_rejected\\b.*\\b${name}\\b.*move it to the user config`).test(line)), name);
  }
  assert.ok(!logs.some(line => /event=alias_rejected\b.*\bfast\b/.test(line)));
  assert.equal(logs.filter(line => line === reloaded).length, 1);
});

test("warns about a Together host override only when the reload accepts it", async t => {
  const files = await configFiles(t);
  const base = { providers: { codex: { authFile: join(files.root, "codex.json") } } };
  await files.write(base);
  const prepared = prepareConfigReload(files.source);
  assert.ok(prepared.ok);
  const logs: string[] = [];
  const deps = buildTestDeps(prepared.value.initial.config, createConsoleLogger("info", line => logs.push(line)));
  assert.ok(deps.ok);
  t.after(deps.value.shutdownProviders);
  let now = 0;
  const check = deps.value.watchConfig(prepared.value, { monotonic: () => now });
  const events = () => logs.filter(line => /event=(?:config_(?:reload|restart)|\w+_(?:base_url_override_detected|insecure_base_url_scheme))/.test(line));
  const override = { ...base, providers: { ...base.providers,
    together: { baseUrl: "https://api-inference.together.ai/v1", allowInsecureBaseUrl: true } } };

  await files.write({ ...override, modelRedirects: { "claude-opus-5-5": { target: "codex:no-such-fixture" } } });
  now += 1000;
  check();
  assert.deepEqual(events(), [rejected("schema")]);

  await files.write({ ...override, anthropic: { baseUrl: "https://restart-only.invalid", allowInsecureBaseUrl: true } });
  now += 1000;
  check();
  assert.deepEqual(events(), [rejected("schema"), "level=warn event=together_base_url_override_detected", restart, reloaded]);
});

test("TP-85: an Ollama address change requires restart and preserves the effective address", async t => {
  const files = await configFiles(t, true);
  const base = { providers: { ollama: { address: "127.5.6.7:11435" } } };
  await files.write(base);
  const prepared = prepareConfigReload(files.source);
  assert.ok(prepared.ok);
  const logs: string[] = [];
  const deps = buildTestDeps(prepared.value.initial.config, createConsoleLogger("info", line => logs.push(line)));
  assert.ok(deps.ok);
  t.after(deps.value.shutdownProviders);
  let now = 0;
  const check = deps.value.watchConfig(prepared.value, { monotonic: () => now });
  const address = check().config.providers.ollama.address;
  assert.deepEqual(address, { host: "127.5.6.7", port: 11435, family: 4 });

  await files.write({ providers: { ollama: { address: "[::1]:11436", enabled: false } } });
  now += 1000;
  const snapshot = check();
  assert.equal(snapshot.config.providers.ollama.address, address);
  assert.equal(snapshot.config.providers.ollama.enabled, false);
  assert.deepEqual(logs.filter(line => /event=config_(?:reload|restart)/.test(line)), [restart, reloaded]);

  await files.write(base, files.project);
  now += 1000;
  assert.equal(check(), snapshot);
  assert.ok(logs.includes(rejected("schema")));
});

test("adds and removes the Together fallback row with its block at reload", async t => {
  const files = await configFiles(t, true);
  const model = "together:fixture/reload";
  const base = { authFallbacks: { [model]: { claudeModel: "opus" }, "reload-alias": { claudeModel: "sonnet" } },
    providers: { codex: { authFile: join(files.root, "codex.json") } } };
  await files.write(base);
  const prepared = prepareConfigReload(files.source);
  assert.ok(prepared.ok);
  const logs: string[] = [];
  const deps = buildTestDeps(prepared.value.initial.config, createConsoleLogger("info", line => logs.push(line)));
  assert.ok(deps.ok);
  t.after(deps.value.shutdownProviders);
  let now = 0;
  const check = deps.value.watchConfig(prepared.value, { monotonic: () => now });
  const ignored = "level=warn event=auth_fallback_ignored entry=1 reason=provider_off";
  const events = () => logs.filter(line => /event=(?:config_(?:reload|restart)|auth_fallback)/.test(line));
  const unknownAlias = "level=warn event=auth_fallback_ignored entry=2 reason=unknown_model";
  const initial = check();
  assert.equal(initial.authFallbacks.size, 0);
  assert.deepEqual(events(), [ignored, unknownAlias]);

  await files.write({ ...base, providers: { together: {},
    codex: { ...base.providers.codex, aliases: { "reload-alias": "gpt-6.1-terra" } } } });
  now += 1000;
  const enabled = check();
  assert.deepEqual([...enabled.authFallbacks], [
    [model, { target: { kind: "family", name: "opus" }, identity: { entry: 1 } }],
    ["reload-alias", { target: { kind: "family", name: "sonnet" }, identity: { model: "gpt-6.1-terra" } }],
  ]);
  assert.deepEqual(events(), [ignored, unknownAlias, reloaded]);

  await files.write({ authFallbacks: {} }, files.project);
  now += 1000;
  assert.ok(check() === enabled, "A refused project file changed the snapshot");
  assert.deepEqual(events(), [ignored, unknownAlias, reloaded, rejected("schema")]);

  await unlink(files.project);
  await files.write(base);
  now += 1000;
  assert.equal(check().authFallbacks.size, 0);
  assert.equal(enabled.authFallbacks.size, 2);
  assert.deepEqual(events(), [ignored, unknownAlias, reloaded, rejected("schema"), ignored, unknownAlias, reloaded]);
});

test("TP-94 and TP-95: keeps auto source rows and excludes off and removed sources without reads", async t => {
  const files = await configFiles(t);
  const base = { authFallbacks: {
    "k3.1-pro": { claudeModel: "opus" }, "kimi:k3": { claudeModel: "opus" }, carbon: { claudeModel: "opus" },
  } };
  const off = { ...base, ...kimiDisabled };
  await files.write(off);
  const prepared = prepareConfigReload(files.source);
  assert.ok(prepared.ok);
  const logs: string[] = [], refusedStoreCalls: string[] = [];
  const deps = buildTestDeps(prepared.value.initial.config, createConsoleLogger("info", line => logs.push(line)), { refusedStoreCalls });
  assert.ok(deps.ok);
  t.after(deps.value.shutdownProviders);
  let now = 0;
  const check = deps.value.watchConfig(prepared.value, { monotonic: () => now });
  let logIndex = 0;
  const snapshot = () => {
    const sources = [...check().authFallbacks.keys()];
    const warnings = logs.slice(logIndex).filter(line => line.includes("event=auth_fallback_ignored "));
    logIndex = logs.length;
    return { sources, warnings };
  };
  const initial = snapshot();
  const edits = [];
  for (const gemini of geminiBlockForms) {
    await files.write(gemini === undefined ? base : { ...base, providers: { gemini } });
    now += 1000;
    edits.push(snapshot());
  }
  await files.write(off);
  now += 1000;
  const restored = snapshot();

  const ignored = (source: string) => `level=warn event=auth_fallback_ignored ${source} reason=provider_off`;
  const geminiWarning = ignored("model=gemini-4-carbon");
  const offSnapshot = { sources: [], warnings: [ignored("model=k3.1-pro"), ignored("model=k3"), geminiWarning] };
  const autoSnapshot = { sources: ["k3.1-pro", "kimi:k3"], warnings: [geminiWarning] };
  assert.deepEqual([initial, ...edits, restored], [offSnapshot, ...geminiBlockForms.map(() => autoSnapshot), offSnapshot]);
  assert.deepEqual(refusedStoreCalls, []);
});

test("TP-95 and TP-101: reloads an auto source without a sign-in read until a valid request", async t => {
  const files = await configFiles(t);
  const origin = await startFakeUpstream((_req, res) => res.end("from Claude"));
  t.after(origin.close);
  const model = "k3.1-pro";
  const base = { anthropic: { baseUrl: origin.url }, authFallbacks: { [model]: { claudeModel: "opus" } } };
  await files.write(base);
  const fixture = kimiFixture();
  const read = t.mock.fn(async () => { throw new KimiNativeError("credential_missing"); });
  const relay = await watched(t, files.source, { providerDeps: { kimi: {
    ...fixture, openStore: (file) => ({ ...fixture.openStore(file), read }),
  } } });
  assert.equal(read.mock.callCount(), 0);
  await files.write({ ...base, providers: { kimi: { enabled: false } } });
  relay.nextGate();
  await expectError(await post(relay.url, model), 400, "Kimi is not turned on.");
  await files.write(base);
  relay.nextGate();
  assert.equal(await (await post(relay.url, "claude-opus-5-5")).text(), "from Claude");
  assert.equal(read.mock.callCount(), 0);
  await expectError(await post(relay.url, model), 401,
    "Subswitch did not find the Kimi sign-in file. Run `kimi login` in your own Terminal.");
  assert.equal(read.mock.callCount(), 1);
  assert.equal(origin.requests.length, 1);
  assert.deepEqual(relay.events(), [reloaded, reloaded]);
});

test("requires the Together block before it checks for a key", async t => {
  const files = await configFiles(t);
  const origin = await startFakeUpstream((_req, res) => res.end("from Claude"));
  t.after(origin.close);
  const model = "together:fixture/reload-wire";
  const base = { anthropic: { baseUrl: origin.url }, authFallbacks: { [model]: { claudeModel: "opus" } } };
  await files.write(base);
  const relay = await watched(t, files.source, { providerDeps: { together: { env: {}, platform: "linux", setTimer: () => () => {},
    exec: async () => assert.fail("unexpected Keychain call") } } });
  const missing = 'Together key is missing. Set TOGETHER_API_KEY or add the macOS Keychain item "Subswitch Together API key".';

  await expectError(await post(relay.url, model), 400, "Together is not turned on.");
  assert.equal(origin.requests.length, 0);

  await files.write({ ...base, providers: { together: {} } });
  relay.nextGate();
  await expectError(await post(relay.url, model), 401, missing);
  assert.equal(origin.requests.length, 0);

  await files.write(base);
  relay.nextGate();
  await expectError(await post(relay.url, model), 400, "Together is not turned on.");
  assert.equal(origin.requests.length, 0);
  assert.deepEqual(relay.events(), [reloaded, reloaded]);
});

test("reloads the Z.ai block but keeps the loaded key until restart", async t => {
  const files = await configFiles(t);
  const active = { providers: { zai: {} } };
  await files.write({});
  let storedKey = keys.primary;
  let keyReads = 0;
  const bearers: (string | null)[] = [];
  const options = { providerDeps: { zai: {
    transport: "live" as const,
    reader: { env: {}, platform: "darwin" as const, setTimer: () => () => {}, exec: async () => {
      keyReads++;
      return { stdout: storedKey };
    } },
    fetch: (async (url, init) => {
      assert.equal(String(url), "https://api.z.ai/api/anthropic/v1/messages");
      bearers.push(new Headers(init?.headers).get("authorization"));
      return new Response(messageFrames(nativeEvents([{ type: "text", text: "Z.ai fixture" }])).join(""),
        { headers: { "content-type": "text/event-stream" } });
    }) satisfies typeof fetch,
  } } };
  const relay = await watched(t, files.source, options);
  const off = "Z.ai is not turned on. Run `subswitch login zai`.";
  const model = "zai:glm-5.4";
  await expectError(await post(relay.url, model), 400, off);
  assert.equal(keyReads, 0);

  await files.write(active);
  relay.nextGate();
  assert.match(await (await post(relay.url, model)).text(), /Z\.ai fixture/);
  assert.equal(keyReads, 1);

  storedKey = keys.secondary;
  await files.write({ providers: { zai: { requestTimeoutMs: 5000 } } });
  relay.nextGate();
  assert.match(await (await post(relay.url, model)).text(), /Z\.ai fixture/);
  assert.deepEqual(bearers, [keys.primary, keys.primary].map(key => `Bearer ${key}`));
  assert.equal(keyReads, 1);

  await files.write({});
  relay.nextGate();
  await expectError(await post(relay.url, model), 400, off);
  assert.equal(keyReads, 1);
  assert.deepEqual(relay.events(), [reloaded, reloaded, reloaded]);

  await files.write(active);
  const restarted = await watched(t, files.source, options);
  assert.match(await (await post(restarted.url, model)).text(), /Z\.ai fixture/);
  assert.equal(bearers.at(-1), `Bearer ${keys.secondary}`);
  assert.equal(keyReads, 2);
});

test("omits fallback keys from stderr and health and keeps the normal Together reply", async t => {
  const origin = await startFakeUpstream((_req, res) => res.end("unexpected upstream request"));
  t.after(origin.close);
  const model = "together:path-fixture/private-model";
  const markers = [model, "shape-fixture-A1b2C3d4", "acct_fixture_probe"];
  const authFallbacks = Object.fromEntries(markers.map(key => [key, { claudeModel: "sonnet" }]));
  const relay = await startRelayChild({ config: { anthropic: { baseUrl: origin.url }, authFallbacks } });
  t.after(relay.cleanup);
  await relay.waitFor("subswitch ready");
  const ignored = relay.stderr.match(/level=warn event=auth_fallback_ignored[^\n]*/g);
  assert.deepEqual(ignored, [
    "level=warn event=auth_fallback_ignored entry=1 reason=provider_off",
    "level=warn event=auth_fallback_ignored entry=2 reason=unknown_model",
    "level=warn event=auth_fallback_ignored entry=3 reason=unknown_model",
  ]);
  const url = `http://127.0.0.1:${relay.port}`;
  const health = JSON.stringify(await readHealth(url));
  for (const marker of markers) assert.ok(!`${relay.stderr}\n${health}`.includes(marker), "A source key reached an output");

  await expectError(await post(url, model), 400, "Together is not turned on.");
  assert.equal(origin.requests.length, 0);
});

test("accepts a new user file, refuses project hints, and keeps the last config after source loss", async t => {
  const files = await configFiles(t, true);
  const signedOut: KimiStoreDeps = { ...kimiFixture(), openStore: file => ({
    ...kimiFixture().openStore(file), read: async () => { throw new KimiNativeError("credential_missing"); },
  }) };
  const relay = await watched(t, files.source, { providerDeps: { kimi: signedOut } });
  const hint = "User fixture hint.";
  await files.write({ ...kimiDisabled, hints: { notEnabled: hint } });
  await expectError(await post(relay.url, kimiModel), 401,
    "Subswitch did not find the Kimi sign-in file. Run `kimi login` in your own Terminal.");
  relay.nextGate();
  await expectError(await post(relay.url, kimiModel), 400, kimiOff(hint));

  await files.write({ hints: {} }, files.project);
  relay.nextGate();
  await expectError(await post(relay.url, kimiModel), 400, kimiOff(hint));
  await unlink(files.project);
  await unlink(files.user);
  relay.nextGate();
  await expectError(await post(relay.url, kimiModel), 400, kimiOff(hint));
  relay.nextGate();
  await relay.ready();
  assert.deepEqual(relay.events(), [reloaded, rejected("schema"), rejected("read")]);
});

test("keeps a loaded source that vanishes between stat and load", async t => {
  const files = await configFiles(t, true);
  await files.write({ ...kimiDisabled, hints: { notEnabled: "Keep this hint." } });
  let removeBeforeRead = false;
  const { unlinkSync } = await import("node:fs");
  const relay = await watched(t, { ...files.source, load: parse => {
    if (removeBeforeRead) unlinkSync(files.user);
    return files.source.load(parse);
  } });
  await files.write({});
  removeBeforeRead = true;
  relay.nextGate();
  await expectError(await post(relay.url, kimiModel), 400, kimiOff("Keep this hint."));
  assert.deepEqual(relay.events(), [rejected("read")]);
});

test("launchd refuses unsafe pinned files and accepts a mode-only repair", async t => {
  const relay = await startRelayChild({ env: { SUBSWITCH_MANAGED_BY: "launchd" },
    config: { ...kimiDisabled, hints: { notEnabled: "Safe fixture hint." } } });
  t.after(relay.cleanup);
  await relay.waitFor("subswitch ready");
  const { configFile, home } = relay.folders;
  const send = async (hint: string) => {
    await delay(1050, undefined, { signal: t.signal });
    await expectError(await post(`http://127.0.0.1:${relay.port}`, kimiModel), 400, kimiOff(hint));
  };
  await writeFile(configFile, JSON.stringify({ ...kimiDisabled, port: relay.port, hints: { notEnabled: "Repaired fixture hint." } }));
  await chmod(configFile, 0o620);
  await send("Safe fixture hint.");
  await chmod(configFile, 0o600);
  await send("Repaired fixture hint.");
  await link(configFile, join(home, "peer.json"));
  await send("Repaired fixture hint.");
  assert.ok(relay.child.kill("SIGTERM"));
  assert.deepEqual(await relay.exited, [0, null]);
  const events = (await relayLog(relay)).split("\n").flatMap(line => line.match(/level=\w+ event=config_reload\S*(?: reason=\w+)?/) ?? []);
  assert.deepEqual(events, [rejected("read"), reloaded, rejected("read")]);
});

const claude = "claude-opus-5-5";
const togetherFixture = { env: { [TOGETHER_API_KEY_ENV]: "fixture-only-key" }, platform: "linux" as const,
  exec: async () => assert.fail("Unexpected Keychain call"), setTimer: () => () => {} };
const redirectsSchema = z.object({ modelRedirects: z.array(z.unknown()).optional() });

test("an accepted redirect edit changes routing and health; a bad edit changes neither", async t => {
  const origin = await startFakeUpstream((_req, res) => res.end("origin"));
  t.after(origin.close);
  const next = await startFakeUpstream(sseHandler(textTurn("stop")));
  t.after(next.close);
  const files = await configFiles(t);
  const base = { anthropic: { baseUrl: origin.url }, providers: { together: { baseUrl: `${next.url}/v1` } } };
  await files.write(base);
  const relay = await watched(t, files.source, { providerDeps: { together: togetherFixture } });
  assert.equal(await (await post(relay.url, claude)).text(), "origin");
  assert.equal(redirectsSchema.parse(await relay.ready()).modelRedirects, undefined);

  await files.write({ ...base, modelRedirects: { [claude]: { target: "together:fixture/reload", metered: true } } });
  relay.nextGate();
  assert.match(await (await post(relay.url, claude)).text(), /fixture\/reload/);
  const summary = [{ kind: "on", source: claude, provider: "together", id: "fixture/reload", metered: true }];
  assert.deepEqual(redirectsSchema.parse(await relay.ready()).modelRedirects, summary);
  await files.write({ ...base, modelRedirects: { [claude]: { target: "codex:no-such-fixture" } } });
  relay.nextGate();
  const reply = await post(relay.url, claude);
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /fixture\/reload/);
  assert.deepEqual(redirectsSchema.parse(await relay.ready()).modelRedirects, summary);
  assert.equal(origin.requests.length, 1);
  assert.equal(next.requests.length, 2);
  assert.deepEqual(relay.events(), [reloaded, rejected("schema")]);
});

test("checks candidate hosts before redirect collisions and keeps traffic on the start host", async t => {
  const origin = await startFakeUpstream((_req, res) => res.end("start host"));
  t.after(origin.close);
  const other = await startFakeUpstream((_req, res) => res.end("other host"));
  t.after(other.close);
  const files = await configFiles(t);
  await files.write({ anthropic: { baseUrl: origin.url } });
  const relay = await watched(t, files.source);
  const host = `https://unchecked.invalid:${new URL(other.url).port}`;
  await files.write({ anthropic: { baseUrl: host }, modelRedirects: {
    sol: { primary: "anthropic", claudeModel: claude, fallbacks: [{ target: "codex:sol" }] },
  } });
  relay.nextGate();
  assert.equal(await (await post(relay.url, claude)).text(), "start host");
  assert.equal(other.requests.length, 0);
  assert.deepEqual(relay.events(), [rejected("host")]);
});

test("the next request uses the hot body limit without a restart", async t => {
  const files = await configFiles(t);
  const upstream = await startFakeUpstream(sseHandler(textTurn("stop")));
  t.after(upstream.close);
  const base = { providers: { together: { baseUrl: `${upstream.url}/v1` } } };
  await files.write(base);
  const relay = await watched(t, files.source, { providerDeps: { together: togetherFixture } });
  const send = () => post(relay.url, "together:fixture/window", "/v1/messages", { messages: [{ role: "user", content: "x".repeat(1024) }] });
  const before = await send();
  assert.equal(before.status, 200);
  await before.text();
  await files.write({ ...base, limits: { maxBufferedBodyBytes: 256 } });
  relay.nextGate();
  await expectError(await send(), 413, "request body exceeds 256 bytes");
  assert.equal(upstream.requests.length, 1);
  assert.deepEqual(relay.events(), [reloaded]);
});

test("the next translated request uses the edited request timeout", async t => {
  const reply = sseHandler(textTurn("stop"));
  const upstream = await startFakeUpstream((...args) => {
    const timer = setTimeout(() => reply(...args), 1500);
    args[1].once("close", () => clearTimeout(timer));
  });
  t.after(upstream.close);
  const files = await configFiles(t);
  const writeTimeout = (requestTimeoutMs: number) => files.write({
    providers: { together: { baseUrl: `${upstream.url}/v1`, requestTimeoutMs } },
  });
  await writeTimeout(4000);
  const relay = await watched(t, files.source, { providerDeps: { together: togetherFixture } });
  const send = () => post(relay.url, "together:fixture/timeout");
  const before = await send();
  assert.equal(before.status, 200);
  await before.text();

  await writeTimeout(1000);
  relay.nextGate();
  await expectError(await send(), 504, "Together request timed out");
  assert.equal(upstream.requests.length, 2);
  assert.deepEqual(relay.events(), [reloaded]);
});

const kimiReply = messageFrames(nativeEvents([{ type: "text", text: "Kimi fixture output" }])).join("");

const kimiFixture = (...origins: string[]): KimiStoreDeps => ({
  openStore: () => ({ coordinationKey: "reload-fixture", read: async () => ({ raw: "{}", record: {
    access_token: randomUUID(), refresh_token: randomUUID(), scope: "fixture", token_type: "Bearer",
    expires_at: 2_000_000_000, expires_in: 3600,
  } }), readMarker: async () => undefined, withLease: async () => assert.fail("Unexpected Kimi renewal") }),
  async fetch(input, init) {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.ok(origins.includes(url.origin), "Unexpected Kimi fixture origin");
    return fetch(input, init);
  },
  now: () => 1_900_000_000_000,
});

for (const [provider, model, frames] of [
  ["together", "together:fixture/reload", textTurn("stop")],
  ["kimi", "kimi:k3", kimiReply],
] as const) {
  test(`the next ${provider} request uses the edited base URL`, async t => {
    const first = await startFakeUpstream(sseHandler(frames));
    t.after(first.close);
    const next = await startFakeUpstream(sseHandler(frames));
    t.after(next.close);
    const files = await configFiles(t);
    const writeUrl = (url: string) => files.write({ providers: { [provider]: { baseUrl: provider === "together" ? `${url}/v1` : url } } });
    await writeUrl(first.url);
    const relay = await watched(t, files.source, { providerDeps: { together: togetherFixture, kimi: kimiFixture(first.url, next.url) } });
    const send = async () => {
      const reply = await post(relay.url, model);
      assert.equal(reply.status, 200);
      await reply.text();
    };
    await send();
    assert.deepEqual([first.requests.length, next.requests.length], [1, 0]);

    await writeUrl(next.url);
    relay.nextGate();
    await send();
    assert.deepEqual([first.requests.length, next.requests.length], [1, 1]);
    assert.deepEqual(relay.events(), [reloaded]);
  });
}

test("the next request after the gate can turn Kimi on without a restart", async t => {
  const kimi = await startFakeUpstream(sseHandler(kimiReply));
  t.after(kimi.close);
  const files = await configFiles(t);
  const base = { anthropic: { baseUrl: kimi.url }, providers: { kimi: { enabled: false } } };
  await files.write(base);
  const relay = await watched(t, files.source, { providerDeps: { kimi: kimiFixture(kimi.url) } });
  const model = "kimi:k3";
  await expectError(await post(relay.url, model), 400, "Kimi is not turned on.");
  await files.write({ ...base, providers: { kimi: { baseUrl: kimi.url } } });
  relay.nextGate();
  const reply = await post(relay.url, model);
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /Kimi fixture output/);
  assert.equal(kimi.requests.length, 1);
  assert.deepEqual(relay.events(), [reloaded]);
});

const paidModel = "cursor:claude-opus-5-5-high";
const paidRefusal = "This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true.";
const concurrencyRefusal = "Cursor CLI has reached the providers.cursor.maxConcurrentRuns limit.";
const chunkA = "a".repeat(200);
const chunkB = "b".repeat(200);
const outputSchema = z.object({ stop_reason: z.string(), content: z.array(z.object({ type: z.string(), text: z.string() })),
  usage: z.object({ output_tokens: z.number() }) });

function barrier<T = void>() {
  let release = (_value: T) => {};
  const promise = new Promise<T>(resolve => { release = resolve; });
  return { release, wait: async () => {
    const timer = new AbortController();
    try {
      return await Promise.race([promise, delay(4000, undefined, { signal: timer.signal })
        .then(() => assert.fail("The fixture barrier did not open"))]);
    } finally { timer.abort(); }
  } };
}

function cursorProcess(stdout: Readable, killGroup = () => {}) {
  return ok({ stdout, stdin: new Writable({ write(_chunk, _encoding, done) { done(); } }),
    stderr: Promise.resolve(ok(Buffer.alloc(0))), exited: Promise.resolve(ok({ code: 0, signal: null })), killGroup });
}

const frames = (...events: unknown[]) => events.map(event => `${JSON.stringify(event)}\n`);
const cursorReply = (text: string) => Readable.from(frames(init, assistant(text), result));

async function cursorRig(t: TestContext, initial?: Record<string, unknown>, options: {
  readonly firstPrepare?: () => Promise<void>;
  readonly firstWorkspace?: () => Promise<void>;
  readonly firstRun?: () => Readable;
  readonly firstMissing?: boolean;
  readonly window?: number;
  readonly run?: (form: Extract<CursorArgv, { kind: "run" }>) => ReturnType<CursorRunner["start"]>;
} = {}) {
  const files = await configFiles(t);
  const entryPath = join(files.root, "entry.js");
  const stateDir = join(files.root, "state");
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(entryPath, "// Fixture entry.\n");
  const calls = { starts: [] as number[], prepare: 0, workspaces: 0, runners: 0, closes: 0, stops: 0, runs: [] as CursorArgv[] };
  let onSnapshot = () => {};
  let now = 0;
  const runner: CursorRunner = { start: form => {
    if (form.kind === "status") return ok(signedInProcess());
    if (form.kind !== "run") return cursorProcess(Readable.from([]));
    calls.runs.push(form);
    if (options.run !== undefined) return options.run(form);
    return cursorProcess(calls.runs.length === 1 && options.firstRun !== undefined ? options.firstRun() : cursorReply("Full fixture reply."),
      () => { calls.stops++; });
  } };
  const offHint = "Ask about {id}.";
  const write = (cursor?: Record<string, unknown>) => files.write({ limits: { maxBufferedBodyBytes: options.window },
    hints: { notEnabled: offHint }, providers: { cursor } });
  await write(initial);
  const relay = await watched(t, files.source, { providerDeps: { cursor: {
    now: () => now,
    onStart: port => calls.starts.push(port), onClose: () => { calls.closes++; },
    prepare: async () => {
      calls.prepare++;
      if (calls.prepare === 1) {
        await options.firstPrepare?.();
        if (options.firstMissing) return err("binary_missing");
      }
      return ok({ stateDir, entryPath, runnerFor: () => { calls.runners++; return runner; } });
    },
    prepareWorkspaces: async (...args) => {
      calls.workspaces++;
      const result = await prepareCursorWorkspaces(...args);
      if (calls.workspaces === 1) await options.firstWorkspace?.();
      return result;
    },
  } } }, () => onSnapshot());
  const apply = async (cursor?: Record<string, unknown>) => { await write(cursor); relay.nextGate(); await relay.ready(); };
  return { ...relay, calls, apply, files, write, advanceCursorClock: (ms: number) => { now += ms; },
    expired: () => { now += 2000; }, off: cursorOff("Ask about cursor."),
    send: (model = cursorModel, path = "/v1/messages", extra?: Record<string, unknown>) => post(relay.url, model, path, extra),
    onCapture: (fn: () => void) => { onSnapshot = fn; } };
}

async function expectCursorText(response: Response, text: string) {
  assert.equal(response.status, 200);
  assert.deepEqual(outputSchema.parse(await response.json()).content, [{ type: "text", text }]);
}

function holdUpload(url: string, model: string) {
  const abort = new AbortController();
  const body = JSON.stringify({ model, max_tokens: 1024, messages: [{ role: "user", content: "fixture" }] });
  let release = () => {};
  const upload = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(Buffer.from(body.slice(0, -1)));
    release = () => { controller.enqueue(Buffer.from(body.slice(-1))); controller.close(); };
  } });
  const init: RequestInit & { duplex: "half" } = { duplex: "half", method: "POST", body: upload,
    headers: { "content-type": "application/json" }, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(6000)]) };
  const reply = fetch(`${url}/v1/messages`, init);
  void reply.catch(() => {});
  return { reply, release, close: () => abort.abort() };
}

test("reloads Cursor aliases, but keeps the first Cursor restart settings (TP-47)", async t => {
  const relay = await cursorRig(t, { aliases: { quick: "composer" }, maxConcurrentRuns: 1 });
  await expectCursorText(await relay.send("cursor:quick"), "Full fixture reply.");

  await relay.apply({ aliases: { quick: "grok-4.6", new: "composer" }, maxConcurrentRuns: 2 });

  assert.deepEqual(relay.events(), [restart, reloaded]);
  await expectCursorText(await relay.send("cursor:quick"), "Full fixture reply.");
  await expectCursorText(await relay.send("cursor:new"), "Full fixture reply.");
  assert.deepEqual(relay.calls.runs.flatMap(form => form.kind === "run" ? [form.model] : []),
    ["composer-2.5", "cursor-grok-4.6-high", "composer-2.5"]);
});

test("reports a restart when a return to auto mode keeps the first Devin binary path", async t => {
  const files = await configFiles(t);
  await files.write({ providers: { devin: { binaryPath: "/fixture/devin" } } });
  const paths: (string | undefined)[] = [];
  let now = 0;
  const relay = await watched(t, files.source, { providerDeps: { devin: { now: () => now,
    prepare: async (_port, binaryPath) => { paths.push(binaryPath); return err("binary_missing"); } } } });
  const send = async () => expectError(await post(relay.url, "devin:swe-1-6-slow"), 503, DEVIN_ERRORS.binary_missing.text);
  await send();

  await files.write({});
  relay.nextGate();
  await relay.ready();
  assert.deepEqual(relay.events(), [restart, reloaded]);
  now += 30_000;
  await send();
  assert.deepEqual(paths, ["/fixture/devin", "/fixture/devin"]);
});

test("a held upload keeps the old snapshot while a new request uses the new one", async t => {
  const first = await startFakeUpstream(sseHandler(textTurn("stop")));
  t.after(first.close);
  const next = await startFakeUpstream(sseHandler(textTurn("stop")));
  t.after(next.close);
  const files = await configFiles(t);
  const writeUrl = (url: string) => files.write({ providers: { together: { baseUrl: `${url}/v1` } } });
  await writeUrl(first.url);
  const captured = barrier();
  let onSnapshot = () => {};
  const relay = await watched(t, files.source, { providerDeps: { together: togetherFixture } }, () => onSnapshot());
  onSnapshot = () => captured.release();
  const old = holdUpload(relay.url, "together:fixture/reload");
  try {
    await captured.wait();
    await writeUrl(next.url);
    relay.nextGate();
    const fresh = await post(relay.url, "together:fixture/reload");
    assert.equal(fresh.status, 200);
    await fresh.text();
    assert.deepEqual([first.requests.length, next.requests.length], [0, 1]);
    old.release();
    const held = await old.reply;
    assert.equal(held.status, 200);
    await held.text();
    assert.deepEqual([first.requests.length, next.requests.length], [1, 1]);
  } finally { old.close(); }
});

const cursorLimits = { allowPaidModels: false, maxConcurrentRuns: 1 };

test("the first Cursor reload owns one record through rejection, removal, re-add, and shutdown", async t => {
  const entered = barrier();
  const pipe = new PassThrough();
  t.after(() => { pipe.destroy(); });
  const relay = await cursorRig(t, { enabled: false }, { window: 256, firstRun: () => { entered.release(); return pipe; } });
  await expectError(await relay.send(), 400, relay.off);
  await relay.apply(cursorLimits);
  const old = relay.send();
  try {
    await entered.wait();
    assert.deepEqual(relay.calls.starts, [Number(new URL(relay.url).port)]);
    assert.equal(relay.calls.prepare, 1);
    assert.equal(relay.calls.workspaces, 1);
    await relay.apply({ ...cursorLimits, maxRunOutputTokens: -1 });
    const countPath = "/v1/messages/count_tokens";
    const count = await relay.send(cursorModel, countPath);
    assert.equal(count.status, 200);
    assert.ok(z.object({ input_tokens: z.number().positive() }).safeParse(await count.json()).success);
    await relay.apply({ enabled: false });
    const long = { messages: [{ role: "user", content: "x".repeat(1024) }] };
    for (const path of ["/v1/messages", countPath]) {
      await expectError(await relay.send(cursorModel, path), 400, relay.off);
      await expectError(await relay.send(cursorModel, path, long), 400, relay.off);
    }
    assert.equal(relay.calls.closes, 0);
    assert.equal(relay.calls.stops, 0);
    assert.deepEqual(relay.events(), [reloaded, rejected("schema"), reloaded]);

    await relay.apply({ ...cursorLimits, maxConcurrentRuns: 2 });
    await expectError(await relay.send(), 429, concurrencyRefusal);
    for (const path of ["/v1/messages", countPath]) {
      await expectError(await relay.send(cursorModel, path, long), 413, "request body exceeds 256 bytes");
    }
    assert.deepEqual(relay.events(), [reloaded, rejected("schema"), reloaded, restart, reloaded]);
    pipe.end(frames(init, assistant("Old run finished."), result).join(""));
    await expectCursorText(await old, "Old run finished.");
    await expectCursorText(await relay.send(), "Full fixture reply.");
    assert.equal(relay.calls.starts.length, 1);
    assert.equal(relay.calls.prepare, 1);
    assert.equal(relay.calls.workspaces, 1);
    await relay.apply({ enabled: false });
    await relay.shutdownProviders();
    await relay.shutdownProviders();
    assert.equal(relay.calls.closes, 1);
  } finally {
    pipe.destroy();
    await old.catch(() => {});
  }
});

test("an empty Cursor block restores the same record after removal", async t => {
  const relay = await cursorRig(t, cursorLimits);
  const first = await relay.send(cursorModel);
  assert.equal(first.status, 200);
  const { content } = outputSchema.parse(await first.json());
  assert.equal(relay.calls.starts.length, 1);
  assert.equal(relay.calls.workspaces, 1);

  await relay.apply({ enabled: false });
  await expectError(await relay.send(cursorModel), 400, relay.off);
  await relay.apply({});
  const next = await relay.send(cursorModel, "/v1/messages", { messages: [
    { role: "user", content: "fixture" }, { role: "assistant", content }, { role: "user", content: "next" },
  ] });

  assert.equal(relay.calls.starts.length, 1);
  assert.equal(relay.calls.workspaces, 1);
  await expectCursorText(next, "Full fixture reply.");
  const resumed = relay.calls.runs.at(-1);
  assert.ok(resumed?.kind === "run" && resumed.resume === CHAT_ID);
});

test("removal of the paid key refuses the next paid request after a reload", async t => {
  const relay = await cursorRig(t, { allowPaidModels: true });
  await expectCursorText(await relay.send(paidModel), "Full fixture reply.");
  assert.equal(relay.calls.runs.length, 1);

  await relay.apply({});

  await expectError(await relay.send(paidModel), 400, paidRefusal);
  assert.equal(relay.calls.runs.length, 1);
  assert.deepEqual(relay.events(), [reloaded]);
});

for (const cursor of [{ allowPaidModels: false }, undefined]) {
  test(`TP-124: paid refusal and token count do not start cold Cursor after reload to ${cursor ? "configured" : "auto"}`, async t => {
    const relay = await cursorRig(t, { allowPaidModels: true });
    await relay.apply(cursor);

    await expectError(await relay.send(paidModel), 400, paidRefusal);
    const count = await relay.send(paidModel, "/v1/messages/count_tokens");
    assert.equal(count.status, 200);
    assert.ok(z.object({ input_tokens: z.number().positive() }).safeParse(await count.json()).success);
    assert.deepEqual(relay.calls.starts, []);
    assert.equal(relay.calls.prepare, 0);
    assert.equal(relay.calls.workspaces, 0);
    assert.deepEqual(relay.calls.runs, []);
  });
}

test("new paid requests stop at the new rule while an upload holds the old rule and output cap", async t => {
  const captured = barrier();
  const relay = await cursorRig(t, { allowPaidModels: true, maxRunOutputTokens: 100 }, {
    run: () => cursorProcess(Readable.from(frames(init, assistant(chunkA), assistant(chunkB), assistant("c".repeat(200)), result))),
  });
  relay.onCapture(() => captured.release());
  const old = holdUpload(relay.url, paidModel);
  try {
    await captured.wait();
    await relay.apply({ allowPaidModels: false, maxRunOutputTokens: 50 });
    await expectError(await relay.send(paidModel), 400, paidRefusal);
    assert.equal(relay.calls.runs.length, 0);
    old.release();
    const first = await old.reply;
    assert.equal(first.status, 200);
    assert.deepEqual(outputSchema.parse(await first.json()), {
      stop_reason: "max_tokens", content: [{ type: "text", text: chunkA + chunkB }], usage: { output_tokens: 100 },
    });
    assert.equal(relay.calls.runs.length, 1);
    const next = await relay.send();
    assert.equal(next.status, 200);
    assert.deepEqual(outputSchema.parse(await next.json()), {
      stop_reason: "max_tokens", content: [{ type: "text", text: chunkA }], usage: { output_tokens: 50 },
    });
    assert.deepEqual(relay.calls.runs.map(form => form.kind === "run" && form.model), ["claude-opus-5-5-high", "composer-2.5"]);
    assert.deepEqual(relay.events(), [reloaded]);
  } finally { old.close(); }
});

test("a first Cursor start still serves each view after removal and re-add", async t => {
  const permit = barrier();
  const entered = barrier();
  const captured = barrier();
  const relay = await cursorRig(t, { enabled: false }, { firstPrepare: async () => { entered.release(); await permit.wait(); } });
  await relay.apply({ allowPaidModels: true });
  assert.deepEqual(relay.calls.starts, []);
  relay.onCapture(() => captured.release());
  const old = relay.send(paidModel);
  try {
    await captured.wait();
    await entered.wait();
    await relay.apply({ enabled: false });
    await expectError(await relay.send(paidModel), 400, relay.off);
    await relay.apply({ allowPaidModels: false });
    await expectError(await relay.send(paidModel), 400, paidRefusal);
    const count = await relay.send(paidModel, "/v1/messages/count_tokens");
    assert.equal(count.status, 200);
    assert.ok(z.object({ input_tokens: z.number().positive() }).safeParse(await count.json()).success);
    assert.equal(relay.calls.starts.length, 1);
    assert.equal(relay.calls.workspaces, 0);
    assert.equal(relay.calls.runs.length, 0);
    permit.release();
    await expectCursorText(await old, "Full fixture reply.");
    assert.equal(relay.calls.runs.length, 1);
    assert.equal(relay.calls.workspaces, 1);
    assert.deepEqual(relay.events(), [reloaded, reloaded, reloaded]);
  } finally { permit.release(); await old.catch(() => {}); }
});

test("Cursor re-add waits for the retry interval and retries only on a valid Messages request", async t => {
  const relay = await cursorRig(t, { enabled: false }, { firstMissing: true });
  await relay.apply(cursorLimits);
  await expectError(await relay.send(), 503, cursorBinaryMissing);
  await relay.apply({ enabled: false });
  await expectError(await relay.send(), 400, relay.off);
  await relay.apply(cursorLimits);
  relay.advanceCursorClock(29_999);
  await expectError(await relay.send(), 503, cursorBinaryMissing);
  assert.equal(relay.calls.starts.length, 1);
  assert.equal(relay.calls.workspaces, 0);
  assert.equal(relay.calls.runs.length, 0);

  relay.advanceCursorClock(1);
  const count = await relay.send(cursorModel, "/v1/messages/count_tokens");
  assert.equal(count.status, 200);
  assert.ok(z.object({ input_tokens: z.number().positive() }).safeParse(await count.json()).success);
  await expectError(await relay.send(cursorModel, "/v1/messages", { max_tokens: 0 }), 400,
    "The request is not a valid Cursor Messages request.");
  await expectError(await relay.send(paidModel), 400, paidRefusal);
  assert.equal(relay.calls.starts.length, 1);

  await expectCursorText(await relay.send(), "Full fixture reply.");
  assert.equal(relay.calls.starts.length, 2);
  assert.equal(relay.calls.workspaces, 1);
  assert.equal(relay.calls.runs.length, 1);
});

test("Cursor retries after setup rejects with a state folder error", async t => {
  const relay = await cursorRig(t, cursorLimits, { firstPrepare: async () => { throw new Error("Fixture setup failure"); } });
  await expectError(await relay.send(), 503, cursorStateFolder);
  relay.advanceCursorClock(30_000);
  await expectCursorText(await relay.send(), "Full fixture reply.");
  assert.equal(relay.calls.starts.length, 2);
  assert.equal(relay.calls.workspaces, 1);
});

test("a Cursor start timeout does not overlap the old workspace sweep or use its result", async t => {
  const release = barrier();
  const relay = await cursorRig(t, { requestTimeoutMs: 500 }, { firstWorkspace: () => release.wait() });
  try {
    await expectError(await relay.send(), 504, cursorStartTimeout);
    assert.equal(relay.calls.workspaces, 1);
    relay.advanceCursorClock(30_000);
    await expectError(await relay.send(), 504, cursorStartTimeout);
    assert.equal(relay.calls.starts.length, 1);
    assert.equal(relay.calls.runs.length, 0);
  } finally { release.release(); }
  await setImmediate();
  assert.equal(relay.calls.runners, 0, "A timed-out sweep must not create a runner");

  await expectCursorText(await relay.send(), "Full fixture reply.");
  assert.equal(relay.calls.starts.length, 2);
  assert.equal(relay.calls.workspaces, 2);
  assert.equal(relay.calls.runs.length, 1);
});

test("Cursor does not retry an eligible failed start after provider close", async t => {
  const relay = await cursorRig(t, cursorLimits, { firstMissing: true });
  await expectError(await relay.send(), 503, cursorBinaryMissing);
  relay.advanceCursorClock(30_000);
  await relay.shutdownProviders();

  await expectError(await relay.send(), 503, "The relay is shutting down.");
  assert.equal(relay.calls.starts.length, 1);
  assert.equal(relay.calls.workspaces, 0);
  assert.equal(relay.calls.runs.length, 0);
});

test("the relay child exits cleanly after a failed Grok start", async t => {
  const relay = await startRelayChild({ env: { PATH: "", SUBSWITCH_LIMIT_RECORDING: "0" } });
  t.after(relay.cleanup);
  await relay.waitFor("subswitch ready");
  await expectError(await post(`http://127.0.0.1:${relay.port}`, "grok:grok"), 503, GROK_ERRORS.binary_missing.text);

  const deadline = new AbortController();
  try {
    assert.ok(relay.child.kill("SIGTERM"));
    const exit = await Promise.race([relay.exited, delay(3000, "relay still active", { signal: deadline.signal })]);
    assert.deepEqual(exit, [0, null]);
  } finally { deadline.abort(); }
});

test("shutdown stops publication and program starts before provider close completes", async t => {
  const files = await configFiles(t);
  await files.write({ providers: { kimi: { enabled: false }, devin: { enabled: false } },
    hints: { notEnabled: "Keep this snapshot." } });
  let stopBeforeBuild = () => {};
  let reads = 0;
  let starts = 0;
  const relay = await watched(t, { ...files.source, load: parse => {
    const loaded = files.source.load(parse);
    reads++;
    stopBeforeBuild();
    return loaded;
  } }, { providerDeps: { devin: { prepare: async () => { starts++; return err("binary_missing"); } } } });
  let stopped: Promise<void> | undefined;
  stopBeforeBuild = () => { stopped = relay.shutdownProviders(); };
  await files.write({ providers: { devin: {} } });
  relay.nextGate();
  await expectError(await post(relay.url, "devin:swe-1-6-slow"), 400,
    "Devin is not turned on. Set `providers.devin.enabled` to `true`.");
  assert.ok(stopped !== undefined);
  await stopped;
  await files.write({ hints: { notEnabled: "Do not publish this hint." } });
  relay.nextGate();
  await expectError(await post(relay.url, kimiModel), 400, kimiOff("Keep this snapshot."));
  assert.equal(reads, 2);
  assert.equal(starts, 0);
  assert.ok(!relay.events().includes(reloaded));
});

test("the Codex stream keeps the start ping interval after a file edit", async t => {
  const files = await configFiles(t);
  const stream = await readFile(new URL("../fixtures/response/text-only.sse", import.meta.url), "utf8");
  const terminal = stream.indexOf("event: response.output_item.done");
  assert.ok(terminal > 0);
  const opened = barrier<() => void>();
  const upstream = await startFakeUpstream((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" }).write(stream.slice(0, terminal));
    opened.release(() => res.end(stream.slice(terminal)));
  });
  t.after(upstream.close);
  const authFile = join(files.root, "fixture-auth.json");
  await writeFile(authFile, makeAuthFileContent(makeAccessToken(Date.now() + 3_600_000)), { mode: 0o600 });
  const base = { providers: { codex: { baseUrl: upstream.url, authFile } } };
  await files.write({ ...base, limits: { pingIntervalMs: 25 } });
  const relay = await watched(t, files.source);
  await files.write({ ...base, limits: { pingIntervalMs: 60_000 } });
  relay.nextGate();
  await relay.ready();
  const response = await post(relay.url, "codex:gpt-6.2-sol", "/v1/messages", { stream: true });
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reader = response.body.getReader();
  const finish = await opened.wait();
  let body = "";
  try {
    for (let i = 0; i < 8 && !body.includes("event: ping\n"); i++) {
      const chunk = await reader.read();
      if (chunk.done) break;
      body += Buffer.from(chunk.value).toString();
    }
    assert.match(body, /event: ping\n/);
  } finally { finish(); }
  for (let i = 0; i < 8; i++) {
    const chunk = await reader.read();
    if (chunk.done) break;
    body += Buffer.from(chunk.value).toString();
  }
  assert.match(body, /event: message_stop\n/);
  assert.deepEqual(relay.events(), [restart, reloaded]);
});

test("requests cannot publish a reload while a provider close is open", async t => {
  const files = await configFiles(t);
  await files.write({ ...kimiDisabled, hints: { notEnabled: "Keep this snapshot." } });
  const entered = barrier();
  const release = barrier();
  const relay = await watched(t, files.source, { providerDeps: { ollama: address => {
    const runtime = refusingProviderDeps([]).ollama(address);
    if (runtime.ok) Object.assign(runtime.value, { close: async () => { entered.release(); await release.wait(); } });
    return runtime;
  } } });
  const stop = relay.shutdownProviders();
  try {
    await entered.wait();
    await files.write({ hints: { notEnabled: "Do not publish this hint." } });
    relay.nextGate();
    await expectError(await post(relay.url, kimiModel), 400, kimiOff("Keep this snapshot."));
    assert.deepEqual(relay.events(), []);
    assert.deepEqual(relay.refusedStoreCalls, []);
  } finally {
    release.release();
    await stop;
  }
});

test("Cursor resumes an idle chat after re-add but refuses it after expiry", async t => {
  const settings = { ...cursorLimits, conversationIdleMs: 1000 };
  const relay = await cursorRig(t, settings);
  const fields = (value: unknown) => Object.keys(z.record(z.string(), z.unknown()).parse(value)).sort();
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const offline = await offlineDoctorConfig();
  const doctorFields = async (cursor: Record<string, unknown> | undefined) => {
    await writeFile(folders.configFile, JSON.stringify({ ...offline, providers: { cursor } }));
    const report = await runCliChild(folders, ["doctor", "--json"], { offlineDarwin: true });
    assert.equal(report.code, 0);
    const body: unknown = JSON.parse(report.stdout);
    const row = z.object({ providers: z.array(z.looseObject({ id: z.string(), enabled: z.boolean() })) }).parse(body)
      .providers.find(provider => provider.id === "cursor");
    assert.equal(row?.enabled, cursor !== undefined);
    return [fields(body), fields(row)];
  };
  const healthBefore = fields(await relay.ready());
  const doctorBefore = await doctorFields(settings);
  const first = await relay.send();
  assert.equal(first.status, 200);
  const assistantTurn = outputSchema.parse(await first.json());
  const follow = (content: unknown, text: string) => ({ messages: [
    { role: "user", content: "fixture" }, { role: "assistant", content }, { role: "user", content: text },
  ] });
  await relay.apply({ enabled: false });
  assert.deepEqual(fields(await relay.ready()), healthBefore);
  assert.deepEqual(await doctorFields(undefined), doctorBefore);
  await expectError(await relay.send(cursorModel, "/v1/messages", follow(assistantTurn.content, "next")), 400, relay.off);
  await relay.apply(settings);
  const next = await relay.send(cursorModel, "/v1/messages", follow(assistantTurn.content, "next"));
  assert.equal(next.status, 200);
  const nextTurn = outputSchema.parse(await next.json());
  const resumed = relay.calls.runs.at(-1);
  assert.ok(resumed?.kind === "run" && resumed.resume === CHAT_ID);
  relay.expired();
  const history = [...follow(assistantTurn.content, "next").messages, { role: "assistant", content: nextTurn.content },
    { role: "user", content: "expired" }];
  await expectError(await relay.send(cursorModel, "/v1/messages", { messages: history }), 400,
    "The conversation history does not match an active Cursor session. Start a new session, or use /compact.");
  assert.equal(relay.calls.runs.length, 2);
  assert.deepEqual(fields(await relay.ready()), healthBefore);
});
