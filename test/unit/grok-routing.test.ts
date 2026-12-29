import assert from "node:assert/strict";
import { it } from "node:test";
import { ModelPeekSchema } from "../../src/anthropic-wire-types.js";
import { aliasesByProvider, loadConfig, providerConfigFor } from "../../src/config.js";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { authFallbackCatalogId } from "../../src/logger.js";
import { buildRedirectTable } from "../../src/model-redirect.js";
import { buildRoutingTable, invalidQualifiedModelError, MODEL_REGISTRY, resolveModel } from "../../src/models.js";
import { readExecLog } from "../helpers/cli-child.js";
import { startRelayChild } from "../helpers/relay-child.js";
import { buildTestDeps } from "../helpers/server-deps.js";

const load = (raw: object) =>
  loadConfig({ configPath: "/fixture/.config/subswitch/config.json", env: {}, readFile: () => JSON.stringify(raw) });

const routing = (codex: Record<string, string> = {}) => {
  const loaded = load({});
  assert.ok(loaded.ok);
  return buildRoutingTable(MODEL_REGISTRY, { ...aliasesByProvider(loaded.value.config), codex }, { bareNames: true });
};

const notGrokNames = ["composer-2.5", "gpt-6.2-sol", "claude-opus-5-5", "Grok-4.7", "GROK", "", `grok-4${"a".repeat(300)}`];

it("the family name selects grok-4.7, and an unlisted name of the Grok form reaches the program", () => {
  const { table } = routing();
  for (const [name, id] of [["grok", "grok-4.7"], ["grok-4.5", "grok-4.5"], ["grok-9", "grok-9"]]) {
    assert.deepEqual(resolveModel(table, `grok:${name}`), { kind: "resolved", target: { id, provider: "grok" } }, name);
  }
});

it("a name of another form after grok: gets one local 400 text", () => {
  const { table } = routing();
  for (const name of notGrokNames) {
    assert.deepEqual(resolveModel(table, `grok:${name}`), { kind: "invalid_qualified", provider: "grok" }, name);
  }
  const reply = invalidQualifiedModelError("grok:composer-2.5", "grok");
  assert.deepEqual([reply.status, reply.type, reply.text, reply.headers],
    [400, "invalid_request_error", "This route has only Grok models.", { "x-should-retry": "false" }]);
});

it("bare grok selects the Grok route, and no bare version name does", () => {
  const { table } = routing();
  assert.deepEqual(resolveModel(table, "grok"), { kind: "resolved", target: { id: "grok-4.7", provider: "grok" } });
  for (const name of ["grok-4.7", "grok-4.6", "grok-4.5"]) assert.deepEqual(resolveModel(table, name), { kind: "unresolved" }, name);
});

it("a user alias can not take the grok: prefix, as its name or as its target", () => {
  const { table, rejectedAliases } = routing({ "grok:fast": "gpt-5.6-sol", quick: "grok:grok-4.7" });
  assert.deepEqual(rejectedAliases, [{ alias: "grok:fast", target: "gpt-5.6-sol" }, { alias: "quick", target: "grok:grok-4.7" }]);
  assert.deepEqual(resolveModel(table, "quick"), { kind: "unresolved" });
  assert.deepEqual(resolveModel(table, "grok:fast"), { kind: "invalid_qualified", provider: "grok" });
});

it("the body peek keeps a very long grok: name for the local refusal", () => {
  assert.ok(ModelPeekSchema.safeParse({ model: `grok:${"x".repeat(300)}` }).success);
});

it("a fallback log line can name a Grok model", () => {
  for (const id of ["grok-4.7", "grok-4.6", "grok-4.5"]) assert.equal(authFallbackCatalogId(id, "grok"), id);
});

for (const [state, grok, redirectReason, fallbackReason] of [
  ["a configured", { enabled: true }, /does not accept redirects/, /does not support fallback/],
  ["an unconfigured", undefined, /target provider is inactive/, /target provider is inactive/],
] as const) {
  it(`${state} Grok route is no redirect target and no fallback target`, () => {
    for (const [rule, reason] of [[{ target: "grok:grok" }, redirectReason],
      [{ primary: "anthropic", fallbacks: [{ target: "grok:grok" }] }, fallbackReason]] as const) {
      const loaded = load({ providers: { grok }, modelRedirects: { "claude-opus-5-5": rule } });
      assert.ok(loaded.ok);
      const { config } = loaded.value;
      const result = buildRedirectTable(config, id => providerConfigFor(config, id));
      assert.ok(!result.ok);
      assert.match(result.error.join("\n"), reason);
    }
  });
}

for (const [state, grok] of [["no block", undefined], ["a block", {}]] as const) {
  it(`the relay drops a saved grok: sign-in fallback row and logs it, also with ${state}`, async t => {
    const rule = { claudeModel: "claude-opus-5-5" };
    const loaded = load({ providers: { grok }, authFallbacks: { "grok:grok-4.5": rule, terra: rule } });
    assert.ok(loaded.ok);
    const logged: unknown[] = [];
    const built = buildTestDeps(loaded.value.config, { log: (level, event, fields) => {
      if (event === "auth_fallback_ignored") logged.push([level, fields]);
    } });
    assert.ok(built.ok);
    t.after(() => built.value.shutdownProviders());
    assert.deepEqual([...built.value.authFallbacks.keys()], ["terra"]);
    assert.deepEqual(logged, [["warn", { model: "grok-4.5", reason: "source_not_allowed" }]]);
  });
}

it("with enabled false, both endpoints give the off reply for a grok: name and start nothing", async t => {
  const relay = await startRelayChild({ config: () => ({ providers: { grok: { enabled: false }, ollama: { enabled: false } },
    anthropic: { baseUrl: "http://127.0.0.1:9" }, limits: { maxBufferedBodyBytes: 4_096 } }),
    offlineDarwin: true, env: folders => ({ PATH: folders.home }) });
  t.after(relay.cleanup);
  await relay.waitFor("run `subswitch doctor`");
  const post = async (path: string, model: string, text: string) => {
    const reply = await fetch(`http://127.0.0.1:${relay.port}${path}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: text }], max_tokens: 16 }),
      signal: AbortSignal.timeout(5_000),
    });
    return { status: reply.status, retry: reply.headers.get("x-should-retry"), body: await reply.json() };
  };
  const refusal = (message: string) => ({ status: 400, retry: "false",
    body: { type: "error", error: { type: "invalid_request_error", message } } });
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    assert.deepEqual(await post(path, "grok:grok", "fixture"), refusal(GROK_ERRORS.route_off.text), path);
    assert.deepEqual(await post(path, "grok:composer-2.5", "fixture"), refusal(GROK_ERRORS.bad_id.text), path);
  }
  assert.deepEqual(await post("/v1/messages", "grok:grok", "x".repeat(8_192)), refusal(GROK_ERRORS.route_off.text));
  const calls = await readExecLog(relay.folders);
  assert.ok(calls.includes("preload"));
  assert.deepEqual(calls.filter(call => /^(?:exec|spawn|fork|keychain)\b/.test(call)), []);
});

for (const [state, grok] of [["no block", undefined], ["a block", {}]] as const) {
  it(`with ${state} and no program, a grok: message says that the program is missing, and starts nothing`, async t => {
    const relay = await startRelayChild({ config: () => ({ providers: { grok, ollama: { enabled: false } },
      anthropic: { baseUrl: "http://127.0.0.1:9" } }), offlineDarwin: true, env: folders => ({ PATH: folders.home }) });
    t.after(relay.cleanup);
    await relay.waitFor("run `subswitch doctor`");
    const reply = await fetch(`http://127.0.0.1:${relay.port}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "grok:grok", messages: [{ role: "user", content: "fixture" }], max_tokens: 16 }),
      signal: AbortSignal.timeout(5_000),
    });
    assert.deepEqual([reply.status, await reply.json()],
      [503, { type: "error", error: { type: "api_error", message: GROK_ERRORS.binary_missing.text } }]);
    assert.deepEqual((await readExecLog(relay.folders)).filter(call => /^(?:exec|spawn|fork|keychain)\b/.test(call)), []);
  });
}
