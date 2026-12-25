/**
 * A prompt for a local model leaves this computer only if a rule of the user says so.
 *
 * Each case names a local model in one way and puts the local route in one state.
 * The fake servers of all other providers must then get no byte.
 * The closed lists of this file must name each provider, each config key that accepts
 * a local model name, and each route kind. A new one fails here until someone adds it.
 * This file covers Claude Code requests whose model the relay reads.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { z } from "zod";
import { AuthFallbackRecordSchema, FileConfigSchema, loadConfig, mergeConfigObjects } from "../../src/config.js";
import type { KimiStoreDeps } from "../../src/kimi-native-auth.js";
import {
  buildRoutingTable, MODEL_REGISTRY, PROVIDER_IDS, resolveModel, type AliasesByProvider, type ModelResolution, type ProviderId,
} from "../../src/models.js";
import { OLLAMA_ERRORS, type OllamaErrorCode } from "../../src/ollama-errors.js";
import { withOllamaConnection } from "../../src/ollama-http.js";
import { createOllamaRuntime, type OllamaRuntime } from "../../src/ollama-runtime.js";
import { err, ok } from "../../src/result.js";
import { decideRoute, type Route } from "../../src/router.js";
import { TOGETHER_API_KEY_ENV } from "../../src/together-auth.js";
import { ZAI_KEY_SPEC } from "../../src/zai-auth.js";
import { OLLAMA_DISCOVERY_VERSION, ollamaChatChunk, ollamaShowReply, ollamaTagsRow } from "../fixtures/ollama-replies.js";
import { createFakeHost, fakeCursorDeps } from "../helpers/cursor-fake-host.js";
import {
  END, fault as cursorFault, fixture as cursorRelay, follow, request as cursorRequest, resultFor, say,
} from "../helpers/cursor-leg-fixture.js";
import { toolCall } from "../helpers/cursor-session-rig.js";
import zaiKeys from "../fixtures/zai/keys.json" with { type: "json" };
import { makeAccessToken, makeAuthFileContent, startFakeUpstream, startSubswitch, type FakeUpstream, type UpstreamHandler } from "./fake-upstreams.js";

const MODEL = "ollama:gemma4";
const CANONICAL = "gemma4:latest";
const NEAR_MISSES = ["Ollama:gemma4", "OLLAMA:gemma4", " ollama:gemma4", "\tollama:gemma4"];
const LOCAL_NAMES = [MODEL, ...NEAR_MISSES];
const SOURCE = "claude-sonnet-4-6";
const REMOTE_TARGET = "codex:gpt-6.2-sol";
const ROUTE = "gemma4";
const WINDOW = 16 * 1024;

const home = mkdtempSync(join(tmpdir(), "subswitch-privacy-"));
after(() => rmSync(home, { recursive: true, force: true }));
const codexAuth = join(home, "codex.json");
writeFileSync(codexAuth, makeAuthFileContent(makeAccessToken(Date.now() + 3_600_000)), { mode: 0o600 });

// ---------------------------------------------------------------------------
// The other providers
// ---------------------------------------------------------------------------

interface ProviderFake {
  /** A name that selects this provider. The control test proves that the fake then counts. */
  readonly model: string;
  readonly kind: "server" | "program" | "removed";
  readonly block: (url: string) => Record<string, unknown>;
}

const PROVIDERS = {
  codex: { model: REMOTE_TARGET, kind: "server", block: url => ({ baseUrl: url, oauthTokenUrl: `${url}/token`, authFile: codexAuth }) },
  together: { model: "together:fixture/privacy", kind: "server", block: url => ({ baseUrl: `${url}/v1` }) },
  kimi: { model: "kimi:k3", kind: "server", block: url => ({ baseUrl: url, oauthTokenUrl: url }) },
  gemini: { model: "gemini:gemini-4-neon", kind: "removed", block: url => ({ baseUrl: url }) },
  cursor: { model: "cursor:composer-2.5", kind: "program", block: () => ({}) },
  zai: { model: "zai:glm-5.4", kind: "server", block: url => ({ baseUrl: url }) },
  agy: { model: "agy:gemini-4-neon-high", kind: "program", block: () => ({}) },
  devin: { model: "devin:swe", kind: "program", block: () => ({ enabled: true }) },
} satisfies Record<Exclude<ProviderId, "ollama">, ProviderFake>;
const PROVIDER_FAKES: readonly (readonly [string, ProviderFake])[] = Object.entries(PROVIDERS);

const kimiDeps: KimiStoreDeps = {
  openStore: () => ({ coordinationKey: "privacy-fixture", readMarker: async () => undefined,
    read: async () => ({ raw: "{}", record: { access_token: randomUUID(), refresh_token: randomUUID(), scope: "fixture",
      token_type: "Bearer", expires_at: 2_000_000_000, expires_in: 3600 } }),
    withLease: async () => assert.fail("Unexpected Kimi renewal") }),
  fetch, now: () => 1_900_000_000_000,
};

const explicitRoutes = (url: string) => ({
  configVersion: 2,
  accessProfiles: { remote: { provider: "codex", product: "chatgpt-codex", billing: "subscription", account: "fixture",
    credential: { kind: "native-oauth", authFile: codexAuth }, baseUrl: url } },
  routes: { [ROUTE]: { clients: ["claude-code"], primary: { profile: "remote", model: "gpt-6-sol", effort: "high" } } },
});

// ---------------------------------------------------------------------------
// The states of the local route
// ---------------------------------------------------------------------------

type Reply = readonly [status: number, text: string];
const errorReply = (code: OllamaErrorCode): Reply => [OLLAMA_ERRORS[code].status, OLLAMA_ERRORS[code].text];

const ROW = { ...ollamaTagsRow, name: CANONICAL, model: CANONICAL };
const CHUNK = { ...ollamaChatChunk, model: CANONICAL, message: { role: "assistant", content: "local answer" } };
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const chatReply = (status: number, body: string): UpstreamHandler => (_req, res) => {
  res.writeHead(status, { "content-type": "application/x-ndjson" }).end(body);
};
const servedChat = chatReply(200, line({ ...CHUNK, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 }));

interface State {
  readonly reply: Reply;
  /** The reply to each later request, if it is different. */
  readonly nextReply?: Reply;
  readonly off?: true;
  readonly stopped?: true;
  readonly owner?: "owner_refused" | "owner_unverified";
  readonly tags?: readonly unknown[];
  /** The reply to a chat. A state without it must send no prompt to the local server. */
  readonly chat?: UpstreamHandler;
  /** Reset the connection after the relay gets the first part of the chat reply. */
  readonly reset?: true;
}

const STATES = {
  ready: { reply: [200, "local answer"], chat: servedChat },
  off: { reply: errorReply("off"), off: true },
  "busy with 429": { reply: errorReply("busy"), chat: chatReply(429, "{}") },
  "busy with 503": { reply: errorReply("busy"), chat: chatReply(503, "{}") },
  "stopped and not startable": { reply: errorReply("not_installed"), nextReply: errorReply("start_failed"), stopped: true },
  "owner refused": { reply: errorReply("owner_refused"), owner: "owner_refused" },
  "owner not proved": { reply: errorReply("owner_unverified"), owner: "owner_unverified" },
  "model removed": { reply: errorReply("model_not_found"), tags: [] },
  "remote model": { reply: errorReply("cloud_refused"), tags: [{ ...ROW, remote_host: "https://remote.invalid" }] },
  "bad reply": { reply: errorReply("bad_reply"), chat: chatReply(200, "{\n") },
  "sign-in refused": { reply: errorReply("request_refused"), chat: chatReply(401, "{}") },
  "reset during the reply": { reply: errorReply("stream_error"), reset: true, chat: (_req, res) => {
    res.writeHead(200, { "content-type": "application/x-ndjson" }).write(line(CHUNK));
  } },
} satisfies Record<string, State>;

// ---------------------------------------------------------------------------
// The ways to name a local model
// ---------------------------------------------------------------------------

type Body = (prompt: string, stream: boolean) => string;
const chat = (model: string, extra: Record<string, unknown> = {}): Body => (prompt, stream) =>
  JSON.stringify({ model, stream, max_tokens: 32, messages: [{ role: "user", content: prompt }], ...extra });
const PADDING = { padding: "x".repeat(WINDOW) };

interface LocalRequest {
  readonly body: Body;
  readonly path?: string;
  /** The reply when the route is on and when it is off. By default, the state gives the reply. */
  readonly on?: Reply;
  readonly off?: Reply;
}
const refused = (reply: Reply, body: Body, path?: string): LocalRequest =>
  ({ body, on: reply, off: reply, ...(path === undefined ? {} : { path }) });

interface Way {
  readonly config?: (codexUrl: string) => Record<string, unknown>;
  /** The rule of the user names Anthropic first. Anthropic then answers with its limit reply. */
  readonly anthropicFirst?: true;
  readonly requests: readonly LocalRequest[];
}

const COUNT = "/v1/messages/count_tokens";
const TOO_LARGE: Reply = [413, "request body exceeds"];
const OTHER_PATHS = ["/v1/messages/batches", "/v1/messages/", `${COUNT}/other`];
const redirect = { modelRedirects: { [SOURCE]: { target: MODEL } } };

const WAYS = {
  "direct name": { requests: [{ body: chat(MODEL) }, { body: chat(`ollama:${CANONICAL}`), path: "/v1/messages?beta=true" }] },
  "redirect target": { config: () => redirect, requests: [{ body: chat(SOURCE) }] },
  "fallback target": { anthropicFirst: true, requests: [{ body: chat(SOURCE) }],
    config: () => ({ modelRedirects: { [SOURCE]: { primary: "anthropic", triggers: ["limit", "overload", "server_error"],
      fallbacks: [{ target: MODEL }, { target: REMOTE_TARGET }, { target: PROVIDERS.together.model, metered: true }] } } }) },
  "sign-in fallback source": { config: () => ({ authFallbacks: { [MODEL]: { claudeModel: "sonnet" } } }), requests: [{ body: chat(MODEL) }] },
  "alias key": { requests: [{ body: chat(MODEL) }], config: () => {
    const alias = (target: string) => ({ aliases: { [MODEL]: target } });
    return { codexIngress: { claude: alias("claude-opus-5-5") }, providers: { codex: alias("gpt-6.2-sol"),
      together: alias("fixture/privacy"), kimi: alias("k3"), gemini: alias("gemini-4-neon") } };
  } },
  "explicit route": { config: explicitRoutes, requests: [{ body: chat(MODEL) }] },
  "inexact name": { requests: NEAR_MISSES.flatMap(name => [
    refused(errorReply("invalid_qualifier"), chat(name)),
    refused(errorReply("invalid_qualifier"), chat(name), COUNT),
    refused(errorReply("invalid_qualifier"), chat(name, PADDING)),
  ]) },
  "token count": { config: () => redirect, requests: [MODEL, SOURCE].map(model =>
    ({ body: chat(model), path: COUNT, on: [200, '"input_tokens"'] })) },
  "other path": { config: () => redirect, requests: OTHER_PATHS.flatMap(path => [
    ...LOCAL_NAMES.map(name => refused(errorReply("unsupported_path"), chat(name), path)),
    refused(errorReply("unsupported_path"), chat(MODEL, PADDING), path),
    refused([400, "Model redirect is not available for this request."], chat(SOURCE), path),
  ]) },
  "body over the buffer window": { config: () => redirect, requests: [MODEL, SOURCE].map(model =>
    ({ body: chat(model, PADDING), on: TOO_LARGE })) },
  "unread model": { requests: [
    refused(errorReply("unread_model"), prompt => `{"model":"${MODEL}","messages":["${prompt}"`),
    refused(errorReply("unread_model"), prompt => JSON.stringify({ model: [MODEL], prompt })),
    refused(errorReply("unread_model"), prompt => JSON.stringify({ prompt, model: MODEL, ...PADDING })),
    refused(errorReply("unread_model"), prompt => JSON.stringify({ prompt, model: MODEL, ...PADDING }), COUNT),
  ] },
} satisfies Record<string, Way>;

// ---------------------------------------------------------------------------
// The relay with all fakes
// ---------------------------------------------------------------------------

async function start(t: TestContext, way: Way, state: State) {
  const logs: string[] = [];
  const programs = new Map<string, number>();
  const startProgram = <E extends string>(id: string, error: E) => async () => {
    programs.set(id, (programs.get(id) ?? 0) + 1);
    return err(error);
  };
  let userRuleBytes = 0;
  const limit: UpstreamHandler = (_req, res) => {
    // The rule allows only the first request. Count each later byte.
    userRuleBytes ||= servers.get("anthropic")?.bytesReceived ?? 0;
    res.writeHead(429, { "anthropic-ratelimit-unified-status": "rejected" }).end("fixture limit");
  };
  const servers = new Map<string, FakeUpstream>();
  for (const id of ["anthropic", ...PROVIDER_FAKES.filter(([, fake]) => fake.kind !== "program").map(([id]) => id)]) {
    const server = await startFakeUpstream(id === "anthropic" && way.anthropicFirst ? limit : (_req, res) => res.writeHead(400).end("{}"));
    t.after(server.close);
    servers.set(id, server);
  }
  const url = (id: string) => servers.get(id)?.url ?? "";

  let chatSocket: Socket | undefined;
  const local = await startFakeUpstream((req, res, body, index) => {
    const json = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    switch (req.url) {
      case "/api/version": return json({ version: OLLAMA_DISCOVERY_VERSION });
      case "/api/tags": return json({ models: state.tags ?? [ROW] });
      case "/api/show": return json(ollamaShowReply);
      default:
        chatSocket = req.socket;
        return (state.chat ?? servedChat)(req, res, body, index);
    }
  });
  t.after(local.close);
  const address = new URL(local.url).host;
  let runtime: OllamaRuntime | undefined;
  let refresh = true;
  const absent = () => { throw new Error("ENOENT"); };
  const createRuntime = () => {
    const created = createOllamaRuntime(address, {
      now: Date.now, after: () => () => {}, snapshotDirectory: "unused-fixture", readSnapshot: () => err("unsafe"),
      binaryFs: { uid: 501, realpath: absent, lstat: absent, readlink: absent, checkExecutable: absent, readBundleExecutable: absent },
      spawn: async () => assert.fail("Unexpected local start"),
      proveOwner: async () => state.owner === undefined ? ok({ pid: process.pid }) : err(state.owner),
      withConnection: (host, budget, use, deps) => {
        // The first connection is the background refresh. These tests do not need it.
        const refuseDial = refresh || state.stopped === true;
        refresh = false;
        if (refuseDial) return Promise.resolve(err({ code: "unreachable", connectCause: "refused" }));
        return withOllamaConnection(host, budget, use, { ...deps, connect: (port, address) => {
          const socket = createConnection(port, address);
          if (state.reset) socket.on("data", bytes => { if (bytes.includes("local answer")) chatSocket?.resetAndDestroy(); });
          return socket;
        } });
      },
    });
    if (created.ok) runtime = created.value;
    return created;
  };

  const config = mergeConfigObjects({
    anthropic: { baseUrl: url("anthropic") }, limits: { maxBufferedBodyBytes: WINDOW },
    providers: { ...Object.fromEntries(PROVIDER_FAKES.map(([id, fake]) => [id, fake.block(url(id))])),
      ollama: { address, ...(state.off ? { enabled: false } : {}) } },
  }, way.config?.(url("codex")) ?? {});
  const configPath = join(home, `config-${randomUUID()}.json`);
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const relay = await startSubswitch({}, {
    reload: { source: { paths: [configPath], load: parse => parse({ configPath, env: {} }) }, clock: { monotonic: () => 0 } },
    logger: { log: (level, event, fields) => { logs.push(JSON.stringify([level, event, fields])); } },
    checkConfig: resolved => assert.doesNotMatch(JSON.stringify(resolved), /https:\/\//, "Point each server address at a fake"),
    providerDeps: {
      together: { env: { [TOGETHER_API_KEY_ENV]: randomUUID() }, platform: "linux", setTimer: () => () => {},
        exec: async () => assert.fail("Unexpected Keychain call") },
      kimi: kimiDeps, zai: { transport: "fake", fetch, keyEnv: { [ZAI_KEY_SPEC.envName]: zaiKeys.primary } },
      cursor: fakeCursorDeps(createFakeHost({ prepare: startProgram("cursor", "sdk_missing") })), agy: { prepare: startProgram("agy", "binary_missing") },
      devin: { prepare: startProgram("devin", "binary_missing") }, ollama: createRuntime,
    },
  });
  t.after(relay.close);
  assert.ok(runtime?.activate().ok);

  return {
    local, logs, relay,
    send: async (body: string, path = "/v1/messages") => {
      const response = await fetch(relay.url + path, { method: "POST", body, signal: AbortSignal.timeout(5_000),
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization: "Bearer fixture" } });
      return { status: response.status, text: await response.text() };
    },
    /** What each other provider got: bytes for a server, starts for a program. */
    received: () => Object.fromEntries([
      ...[...servers].map(([id, server]) => [id, server.bytesReceived - (id === "anthropic" ? userRuleBytes : 0)] as const),
      ...[...servers].map(([id, server]) => [`${id} connections`,
        server.connectionCount - (id === "anthropic" && userRuleBytes > 0 ? 1 : 0)] as const),
      ...PROVIDER_FAKES.filter(([, fake]) => fake.kind === "program").map(([id]) => [id, programs.get(id) ?? 0] as const),
    ].filter(([, count]) => count !== 0)),
  };
}

async function keepsLocal(t: TestContext, way: Way, state: State) {
  const rig = await start(t, way, state);
  const prompts: string[] = [];
  let chats = 0;
  const assertNothingLeft = () => assert.deepEqual(rig.received(), {}, "Another provider got a part of a local prompt");
  for (const request of way.requests) {
    // A failure can change the choice for the next request, so send each request twice.
    for (const stream of [false, true]) {
      const prompt = `private-prompt-${randomUUID()}`;
      prompts.push(prompt);
      const stateReply = prompts.length > 1 ? state.nextReply ?? state.reply : state.reply;
      const [status, text] = (state.off ? request.off : request.on) ?? stateReply;
      const reply = await rig.send(request.body(prompt, stream), request.path);
      assertNothingLeft();
      assert.ok(reply.text.includes(text), `${reply.status} ${reply.text}`);
      assert.ok(reply.status === status || (stream && reply.status === 200), `${reply.status} ${reply.text}`);
      if (request.on === undefined && state.chat !== undefined) chats++;
    }
  }
  await rig.relay.close();
  assertNothingLeft();
  assert.deepEqual(rig.relay.refusedStoreCalls, []);
  const withPrompt = rig.local.requests.filter(({ body }) => prompts.some(prompt => body.includes(prompt)));
  assert.deepEqual(withPrompt.map(({ url }) => url), Array<string>(chats).fill("/api/chat"));
  assert.ok(rig.logs.length > 0);
  for (const prompt of prompts) assert.ok(!rig.logs.join("\n").includes(prompt), "A log holds a part of a local prompt");
}

const EACH_STATE: readonly string[] = ["direct name", "redirect target", "fallback target"];
for (const [name, way] of Object.entries<Way>(WAYS)) {
  for (const [label, state] of Object.entries<State>(STATES)) {
    const covered = label === "ready" || label === "off" || EACH_STATE.includes(name) ||
      (name === "sign-in fallback source" && label === "sign-in refused");
    if (covered) test(`keeps the prompt local: ${name}, ${label}`, t => keepsLocal(t, way, state));
  }
}

// ---------------------------------------------------------------------------
// The controls and the closed lists
// ---------------------------------------------------------------------------

const servedBy = (rig: Awaited<ReturnType<typeof start>>) => Object.keys(rig.received()).filter(id => !id.endsWith(" connections"));

test("control: the fake of each other provider counts a request for that provider", async t => {
  assert.deepEqual(PROVIDER_FAKES.map(([id]) => id).sort(), PROVIDER_IDS.filter(id => id !== "ollama").sort());
  const rig = await start(t, { requests: [] }, STATES.ready);
  const expected: string[] = [];
  const reaches = async (id: string | undefined, body: string, path?: string) => {
    await rig.send(body, path);
    if (id !== undefined) expected.push(id);
    assert.deepEqual(servedBy(rig).sort(), [...expected].sort());
  };
  for (const [id, fake] of PROVIDER_FAKES) await reaches(fake.kind === "removed" ? undefined : id, chat(fake.model)("fixture", false));
  await reaches("anthropic", chat(SOURCE)("fixture", false));
  const refusal = await rig.send(JSON.stringify({ model: "gpt-6.2-sol", input: "fixture" }), "/codex/v1/responses");
  assert.equal(refusal.status, 400);
  assert.match(refusal.text, /subswitch_codex_client_removed/);
  assert.deepEqual(servedBy(rig).sort(), [...expected].sort());
});

test("control: the explicit route and each later fallback target can serve a request", async t => {
  const explicit = await start(t, WAYS["explicit route"], STATES.ready);
  await explicit.send(chat(ROUTE)("fixture", false));
  assert.deepEqual(servedBy(explicit), ["codex"]);
  const { modelRedirects: { [SOURCE]: rule } } = WAYS["fallback target"].config();
  assert.ok(rule);
  for (const [index, id] of ["codex", "together"].entries()) {
    const way = { ...WAYS["fallback target"], config: () => ({ modelRedirects: { [SOURCE]: { ...rule, fallbacks: rule.fallbacks.slice(index + 1) } } }) };
    const rig = await start(t, way, STATES.ready);
    await rig.send(chat(SOURCE)("fixture", false));
    assert.deepEqual(servedBy(rig), [id]);
  }
});

/** Each kind that a local name can get. A kind with `false` can go to another provider. */
const RESOLUTION_KINDS = {
  resolved: true, invalid_qualified: true, ambiguous: false, unresolved: false, unknown_qualifier: false,
} satisfies Record<ModelResolution["kind"], boolean>;
const ROUTE_KINDS = {
  provider: true, invalid_qualified: true, anthropic: false, ambiguous: false, unknown_provider: false,
} satisfies Record<Route["kind"], boolean>;

test("gives a local name only the local route or a local refusal", () => {
  const { table } = buildRoutingTable(MODEL_REGISTRY, Object.fromEntries(PROVIDER_IDS.map(id => [id, {}])) as AliasesByProvider);
  const resolutions = [...LOCAL_NAMES, "ollama:", "ollama:../gemma4"].map(name => resolveModel(table, name));
  const routes = resolutions.flatMap(resolution => ["/v1/messages", COUNT].map(path => decideRoute("POST", path, resolution)));
  const allowed = (kinds: Readonly<Record<string, boolean>>) => Object.keys(kinds).filter(kind => kinds[kind]).sort();
  assert.deepEqual([...new Set(resolutions.map(({ kind }) => kind))].sort(), allowed(RESOLUTION_KINDS));
  assert.deepEqual([...new Set(routes.map(({ kind }) => kind))].sort(), allowed(ROUTE_KINDS));
  for (const route of routes) if (route.kind === "provider") assert.equal(route.provider, "ollama");
});

interface ModelKey {
  /** The way that covers an exact name. Without it, the config refuses each local name. */
  readonly way?: keyof typeof WAYS;
  readonly config: (name: string) => unknown;
  /** The config error. Without it, the relay ignores an inexact name. */
  readonly refusal?: RegExp;
}
const INEXACT = /Use ollama:<name> with a lower-case prefix/;
const aliasKey = (config: ModelKey["config"]): ModelKey => ({ way: "alias key", config, refusal: INEXACT });
const aliasTarget = (config: ModelKey["config"]): ModelKey =>
  ({ config, refusal: /An alias cannot target an ollama: model|Use ollama:<name> with a lower-case prefix/ });
const routeModel = (config: ModelKey["config"]): ModelKey => ({ config, refusal: /invalid_target_model/ });
const providerAlias = (id: ProviderId, alias: string, target: string) => ({ providers: { [id]: { aliases: { [alias]: target } } } });
const claudeAlias = (alias: string, target: string) => ({ codexIngress: { claude: { aliases: { [alias]: target } } } });
const { routes: { [ROUTE]: route }, ...profiles } = explicitRoutes("http://127.0.0.1:9");

/** Each config key that accepts a local model name: its model key data, or why it does not name a model for a prompt. */
const CONFIG_KEYS: Readonly<Record<string, ModelKey | string>> = {
  "modelRedirects.{}.target": { way: "redirect target", refusal: INEXACT,
    config: target => ({ modelRedirects: { [SOURCE]: { target } } }) },
  "modelRedirects.{}.fallbacks.[].target": { way: "fallback target", refusal: INEXACT,
    config: target => ({ modelRedirects: { [SOURCE]: { primary: "anthropic", fallbacks: [{ target }] } } }) },
  "modelRedirects.{key}": { refusal: /each source must start with/,
    config: source => ({ modelRedirects: { [source]: { target: REMOTE_TARGET } } }) },
  "providers.codex.aliases.{key}": aliasKey(name => providerAlias("codex", name, "gpt-6.2-sol")),
  "providers.codex.aliases.{}": aliasTarget(name => providerAlias("codex", "local", name)),
  "providers.together.aliases.{key}": aliasKey(name => providerAlias("together", name, "fixture/privacy")),
  "providers.together.aliases.{}": aliasTarget(name => providerAlias("together", "local", name)),
  "providers.kimi.aliases.{key}": aliasKey(name => providerAlias("kimi", name, "k3")),
  "providers.kimi.aliases.{}": aliasTarget(name => providerAlias("kimi", "local", name)),
  "providers.gemini.aliases.{key}": aliasKey(name => providerAlias("gemini", name, "gemini-4-neon")),
  "providers.gemini.aliases.{}": aliasTarget(name => providerAlias("gemini", "local", name)),
  "providers.cursor.aliases.{key}": { refusal: /use valid Cursor model IDs|Use ollama:<name>/,
    config: name => providerAlias("cursor", name, "composer-2.5") },
  "providers.cursor.aliases.{}": aliasTarget(name => providerAlias("cursor", "local", name)),
  "providers.devin.aliases.{key}": "a qualified alias must pass the Devin ID grammar",
  "providers.devin.aliases.{}": "a qualified target must pass the Devin ID grammar",
  "providers.devin.termsNotice": "a notice identifier",
  "codexIngress.claude.aliases.{key}": aliasKey(name => claudeAlias(name, "claude-opus-5-5")),
  "codexIngress.claude.aliases.{}": aliasTarget(name => claudeAlias("local", name)),
  "routes.{}.primary.model": routeModel(model => ({ ...profiles, routes: { [ROUTE]: { ...route, primary: { ...route.primary, model } } } })),
  "routes.{}.fallbacks.[].model": routeModel(model =>
    ({ ...profiles, routes: { [ROUTE]: { ...route, fallbacks: [{ ...route.primary, model }] } } })),
  "authFallbacks.{key}": { way: "sign-in fallback source", config: name => ({ authFallbacks: { [name]: { claudeModel: "sonnet" } } }) },
  "authFallbacks.{}.claudeModel": "the relay ignores an entry whose target is not a Claude model",
  "modelRedirects": "an object, not a string; this walk also reads its schema",
  "accessProfiles.{}.baseUrl": "a server address",
  "accessProfiles.{}.credential.authFile": "a file path",
  "hints.notEnabled": "text for the user",
  "providers.codex.authFile": "a file path",
  "providers.codex.userAgent": "a header value",
  "providers.kimi.authFile": "a file path",
  "providers.ollama.address": "a server address on this computer",
};

/** The schemas behind a transform that the walk cannot read. */
const NESTED: Readonly<Record<string, z.core.$ZodType>> = { authFallbacks: AuthFallbackRecordSchema };

/** List each path that accepts a local model name as its value or as its key. */
function localNamePaths(schema: z.core.$ZodType, path: readonly string[] = []): readonly string[] {
  const { def } = (schema as z.core.$ZodTypes)._zod;
  const inside = (child: z.core.$ZodType, ...parts: readonly string[]) => localNamePaths(child, [...path, ...parts]);
  const label = path.join(".");
  switch (def.type) {
    case "object": return [...Object.entries(def.shape).flatMap(([key, child]) => inside(child, key)),
      ...(def.catchall === undefined ? [] : inside(def.catchall, "{}"))];
    case "record": return [...inside(def.keyType, "{key}"), ...inside(def.valueType, "{}")];
    case "array": return inside(def.element, "[]");
    case "union": return def.options.flatMap(option => inside(option));
    case "optional": case "default": case "prefault": case "readonly": return inside(def.innerType);
    case "pipe": return [...inside(def.in), ...inside(def.out)];
    case "number": case "boolean": case "never": case "transform": return [];
    case "unknown": case "string": case "literal": case "enum": {
      const nested = NESTED[label];
      if (def.type === "unknown" && nested !== undefined) return inside(nested);
      // A closed list can also name the local provider without a model.
      const names = def.type === "literal" || def.type === "enum" ? [...LOCAL_NAMES, "ollama"] : LOCAL_NAMES;
      return names.some(name => z.core.safeParse(schema, name).success) ? [label] : [];
    }
    default: return assert.fail(`Teach this walk the schema type ${def.type} at ${label}`);
  }
}

test("knows each config key that accepts a local model name", () => {
  assert.deepEqual([...new Set(localNamePaths(FileConfigSchema))].sort(), Object.keys(CONFIG_KEYS).sort(),
    "Add the new key to CONFIG_KEYS, with the way that covers it or the reason why it names no model");
});

test("refuses a config that gives a local model name to another provider", () => {
  const load = (value: unknown) => loadConfig({ configPath: "inline-test-config.json", globalConfigPath: false, env: {},
    readFile: () => JSON.stringify(value) });
  for (const [path, key] of Object.entries(CONFIG_KEYS)) {
    if (typeof key === "string") continue;
    if (key.way !== undefined) assert.ok(load(key.config(MODEL)).ok, path);
    if (key.refusal === undefined) continue;
    for (const name of key.way === undefined ? LOCAL_NAMES : NEAR_MISSES) {
      const loaded = load(key.config(name));
      assert.ok(!loaded.ok, `${path} accepts ${JSON.stringify(name)}`);
      assert.match(loaded.error.message, key.refusal);
    }
  }
});

// ---------------------------------------------------------------------------
// The Cursor route
// ---------------------------------------------------------------------------

test("keeps the prompt of a Cursor run out of each log, each error and the usage file", async t => {
  const relay = await cursorRelay(t);
  const marks: string[] = [];
  const mark = () => { const text = `private-prompt-${randomUUID()}`; marks.push(text); return text; };
  const seen: string[] = [];
  const read = async (response: Response, status: number) => {
    assert.equal(response.status, status);
    seen.push(await response.text());
  };
  const body = (system = mark()) => ({ ...cursorRequest(mark()), system });
  const first = body();
  const { message } = await relay.hold(first, toolCall(1, 1, { path: mark() }, "alpha"));
  const answer = follow(first, message, [resultFor(message.content[0] ?? {}, mark())]);
  await read(await relay.resume(answer, say("fixture reply"), END), 200);
  const second = body();
  const { message: open } = await relay.hold(second, toolCall(1, 1, { path: mark() }, "alpha"));
  await read(await relay.post({ ...follow(second, open, [resultFor(open.content[0] ?? {}, mark())]), system: mark() }), 409);
  await read(await relay.run(body(), cursorFault("run_failed")), 502);
  await read(await relay.run(body(), cursorFault("provider_refusal")), 409);
  await read(await relay.run({ ...body(), stream: true }, say("visible"), cursorFault("run_failed")), 200);
  await read(await relay.post({ ...body(), max_tokens: 0 }), 400);
  // The first four marks did go through the relay, so the search below can find them.
  const [system = "", prompt = "", input = "", result = ""] = marks;
  assert.ok([system, prompt].every(text => relay.prompts()[0]?.includes(text)));
  assert.ok(JSON.stringify(message).includes(input));
  assert.ok(JSON.stringify(relay.commands("answer")[0]).includes(result));
  await relay.usage();
  const usage = await readFile(join(relay.stateDir, "cursor-usage", String(relay.port), "cursor-usage.jsonl"), "utf8");
  assert.ok(relay.logs.length > 0 && usage.length > 0);
  const output = [...seen, JSON.stringify(relay.logs), usage].join("\n");
  assert.equal(marks.filter(text => output.includes(text)).length, 0, "An output holds a part of the prompt");
});
