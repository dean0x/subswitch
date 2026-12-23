import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { loadConfig } from "../../src/config.js";
import { createConsoleLogger, type Logger } from "../../src/logger.js";
import { TOGETHER_API_KEY_ENV } from "../../src/together-auth.js";
import { startRelayChild } from "../helpers/relay-child.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { textTurn } from "../fixtures/together/streams.js";
import {
  makeAccessToken, makeAuthFileContent, sseHandler, startFakeUpstream, startSubswitch, type UpstreamHandler,
} from "./fake-upstreams.js";

const SOURCE = "claude-opus-5-5";
const TARGET = "codex:sol";
const CANONICAL = "gpt-6.2-sol";
const MARKER = `${SOURCE}->codex:${CANONICAL}`;
const TOGETHER_ID = "fixture/redirect-test";
const TOGETHER_TARGET = `together:${TOGETHER_ID}`;
const redirects = { [SOURCE]: { target: TARGET } };
const message = { model: SOURCE, max_tokens: 64, messages: [{ role: "user", content: "Hello" }] };
const body = JSON.stringify(message);
const headers = {
  "content-type": "application/json", "anthropic-beta": "fixture-a,fixture-b",
  authorization: "Bearer fabricated-client-auth", "x-api-key": "fabricated-client-key",
};

const fixture = async (t: TestContext, options: {
  readonly modelRedirects?: unknown;
  readonly aliases?: Readonly<Record<string, string>>;
  readonly window?: number;
  readonly logger?: Logger;
  readonly codexHandler?: UpstreamHandler;
  readonly withTogether?: boolean;
  readonly ollamaOff?: true;
  readonly origin?: UpstreamHandler;
} = {}) => {
  const anthropic = await startFakeUpstream(options.origin ?? ((_req, res, data) => res.end(data)));
  t.after(anthropic.close);
  const sse = await readFile(new URL("../fixtures/response/text-only.sse", import.meta.url), "utf8");
  const codex = await startFakeUpstream((req, res, data, index) => {
    if (req.url === "/v1/responses") { res.end(data); return; }
    (options.codexHandler ?? sseHandler(sse))(req, res, data, index);
  });
  t.after(codex.close);
  const together = await startFakeUpstream(sseHandler(textTurn("stop")));
  t.after(together.close);
  const authDir = await mkdtemp(join(tmpdir(), "subswitch-redirect-"));
  t.after(() => rm(authDir, { recursive: true, force: true }));
  const authFile = join(authDir, "codex.json");
  await writeFile(authFile, makeAuthFileContent(makeAccessToken(Date.now() + 3_600_000)), { mode: 0o600 });
  const logs: string[] = [];
  const fakeKey = options.withTogether ? crypto.randomUUID() : undefined;
  const proxy = await startSubswitch({
    modelRedirects: options.modelRedirects ?? redirects,
    anthropic: { baseUrl: anthropic.url },
    providers: {
      codex: { baseUrl: codex.url, oauthTokenUrl: `${codex.url}/token`, authFile, aliases: options.aliases },
      together: { baseUrl: `${together.url}/v1` },
      ...(options.ollamaOff ? { ollama: { enabled: false } } : {}),
    },
    codexIngress: { enabled: true, apiBaseUrl: `${codex.url}/v1`, subscriptionBaseUrl: `${codex.url}/backend-api/codex` },
    limits: { maxBufferedBodyBytes: options.window },
  }, {
    logger: options.logger ?? createConsoleLogger("info", line => logs.push(line)),
    ...(fakeKey === undefined ? {} : { providerDeps: { together: {
      env: { [TOGETHER_API_KEY_ENV]: fakeKey }, platform: "linux",
      exec: async () => assert.fail("Unexpected Keychain call"), setTimer: () => () => {},
    } } }),
  });
  t.after(proxy.close);
  const post = (data = body, path = "/v1/messages", signal = t.signal) =>
    fetch(`${proxy.url}${path}`, { method: "POST", headers, body: data, signal });
  return { anthropic, codex, together, post, logs, fakeKey, proxy };
};

const upstreamModels = (requests: readonly { readonly body: Buffer }[]): unknown[] =>
  requests.map(({ body: bytes }) => {
    const parsed: unknown = JSON.parse(bytes.toString());
    assert.ok(typeof parsed === "object" && parsed !== null && "model" in parsed);
    return parsed.model;
  });

it("refuses to start with a named error for an invalid redirect rule", () => {
  const modelRedirects = { [SOURCE]: { target: "codex:not-in-registry" } };
  const loaded = loadConfig({
    configPath: "fixture.json", env: {}, globalConfigPath: false, readFile: () => JSON.stringify({ modelRedirects }),
  });
  assert.ok(loaded.ok);
  const built = buildTestDeps(loaded.value.config);
  assert.equal(built.ok, false);
  assert.equal(built.error, `Invalid modelRedirects: modelRedirects.${SOURCE}: target does not resolve to a model`);
});

it("shows the redirect rule in the serve banner", async (t) => {
  const relay = await startRelayChild({
    config: {
      anthropic: { baseUrl: "http://127.0.0.1:9" },
      providers: { codex: { baseUrl: "http://127.0.0.1:9/backend-api/codex" } },
      codexIngress: { enabled: false },
      modelRedirects: redirects,
    },
    env: { NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" },
  });
  t.after(relay.cleanup);
  await relay.waitFor("  run `subswitch doctor` to verify setup\n");
  const rows = relay.stderr.split("\n").filter(row => row.startsWith("  redirect  "));
  assert.deepEqual(rows, ["  redirect  claude-opus-5-5 → codex:gpt-6.2-sol"]);
});

it("logs one startup warning for each uncatalogued source", async (t) => {
  const source = `${SOURCE}[1m]`;
  const lines: string[] = [];
  await fixture(t, {
    modelRedirects: { ...redirects, [source]: { target: TARGET } },
    logger: createConsoleLogger("warn", line => lines.push(line)),
  });
  assert.deepEqual(lines.filter(line => line.includes("event=model_redirect_source_not_catalog")), [
    `level=warn event=model_redirect_source_not_catalog model=${source}`,
  ]);
});

it("logs one startup warning per enabled metered rule at warn level", async (t) => {
  const second = "claude-haiku-5-5";
  const lines: string[] = [];
  await fixture(t, {
    modelRedirects: {
      [SOURCE]: { target: TOGETHER_TARGET, metered: true },
      [second]: { target: TOGETHER_TARGET, metered: true },
      "claude-sonnet-5-5": { target: TOGETHER_TARGET, metered: true, enabled: false },
      "claude-fable-5-2": { target: TARGET },
    },
    logger: createConsoleLogger("warn", line => lines.push(line)),
  });
  assert.deepEqual(lines.filter(line => line.includes("event=model_redirect_metered")), [
    `level=warn event=model_redirect_metered model=${SOURCE}->${TOGETHER_TARGET}`,
    `level=warn event=model_redirect_metered model=${second}->${TOGETHER_TARGET}`,
  ]);
});

const LOCAL_TARGET = "ollama:gemma4";
const offMessage = `Ollama is not turned on. Model redirect rule: ${SOURCE}.`;

async function expectLocalOff(response: Response) {
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    type: "error", error: { type: "invalid_request_error", message: offMessage },
  });
}

it("names the target rule when Ollama is off without forwarding any bytes", async t => {
  const { post, anthropic, codex, together, logs, proxy } = await fixture(t, {
    ollamaOff: true, modelRedirects: { [SOURCE]: { target: LOCAL_TARGET } }, window: 4096,
  });
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    await expectLocalOff(await post(body, path));
    await expectLocalOff(await post(JSON.stringify({ ...message, padding: "x".repeat(5000) }), path));
  }
  for (const upstream of [anthropic, codex, together]) {
    assert.equal(upstream.requests.length, 0);
    assert.equal(upstream.bytesReceived, 0);
  }
  assert.deepEqual(proxy.refusedStoreCalls, []);
  assert.deepEqual(logs.filter(line => line.includes("event=model_redirect_ollama_off")), [
    `level=warn event=model_redirect_ollama_off model=${SOURCE}->ollama:gemma4:latest`,
  ]);
});

it("names the fallback rule when Ollama is off and sends no bytes to later targets", async t => {
  const { post, anthropic, codex, together, proxy } = await fixture(t, {
    ollamaOff: true,
    modelRedirects: { [SOURCE]: { primary: "anthropic", fallbacks: [{ target: LOCAL_TARGET }, { target: TARGET }] } },
    origin: (_req, res) => res.writeHead(429, { "anthropic-ratelimit-unified-status": "rejected" }).end("fixture limit"),
  });
  const first = await post();
  assert.equal(codex.requests.length, 0);
  assert.equal(codex.bytesReceived, 0);
  await expectLocalOff(first);
  const { bytesReceived } = anthropic;
  assert.ok(bytesReceived > 0);
  const second = await post();
  for (const upstream of [codex, together]) {
    assert.equal(upstream.requests.length, 0);
    assert.equal(upstream.bytesReceived, 0);
  }
  await expectLocalOff(second);
  assert.deepEqual(anthropic.requests.map(req => req.body), [Buffer.from(body)]);
  assert.equal(anthropic.bytesReceived, bytesReceived);
  assert.deepEqual(proxy.refusedStoreCalls, []);
});

it("sends messages to the canonical target and logs the source and target leg once", async (t) => {
  const { post, codex, anthropic, logs } = await fixture(t);
  const response = await post(JSON.stringify({ ...message, stream: true }), "/v1/messages?beta=true");
  assert.equal(response.status, 200);
  assert.match(await response.text(), /event: message_stop/);
  assert.deepEqual(upstreamModels(codex.requests), [CANONICAL]);
  assert.equal(anthropic.requests.length, 0);
  const complete = logs.filter(line => line.includes("event=request_complete"));
  assert.equal(complete.length, 1);
  assert.ok(complete[0]?.includes(`model=${SOURCE} path=/v1/messages route=codex:messages:${CANONICAL} redirect=${MARKER} `));
});

it("ignores a Codex alias that spells the configured target", async (t) => {
  const aliasTarget = "gpt-6-sol";
  const { post, codex, together, anthropic } = await fixture(t, { aliases: { [TARGET]: aliasTarget } });
  const ordinary = await post(body.replace(SOURCE, TARGET));
  assert.equal(ordinary.status, 200);
  await ordinary.text();
  const redirected = await post();
  assert.equal(redirected.status, 200);
  await redirected.text();
  assert.deepEqual(upstreamModels(codex.requests), [aliasTarget, CANONICAL]);
  assert.equal(together.requests.length + anthropic.requests.length, 0);
});

const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAAN" } };

it("sends a picture from an earlier Claude turn to the redirect target", async (t) => {
  const { post, codex } = await fixture(t);
  const messages = [{ role: "user", content: [picture] }, { role: "assistant", content: "Seen" }, ...message.messages];
  await (await post(JSON.stringify({ ...message, messages }))).text();
  assert.match(codex.requests[0]?.body.toString() ?? "", /"image_url":"data:image\/png;base64,iVBORw0KGgoAAAAN"/);
});

it("answers redirected count_tokens on the target leg without an upstream call", async (t) => {
  const { post, codex, anthropic, logs } = await fixture(t);
  const response = await post(body, "/v1/messages/count_tokens");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { input_tokens: Math.ceil(Buffer.byteLength(body) / 4) });
  assert.equal(codex.requests.length + anthropic.requests.length, 0);
  assert.ok(logs.some(line => line.includes(`route=codex:count_tokens:${CANONICAL} redirect=${MARKER} `)));
});

for (const enabled of [true, false]) {
  it(enabled ? "passes a nonmatching model and beta header to Anthropic unchanged" :
    "passes the source of a disabled rule to Anthropic unchanged", async (t) => {
    const { post, anthropic, codex, logs } = await fixture(t, { modelRedirects: { [SOURCE]: { target: TARGET, enabled } } });
    const model = enabled ? `${SOURCE}[1m]` : SOURCE;
    const data = `{ "model" : "${model}", "extra" : [1, 2] }\n`;
    const response = await post(data);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), data);
    assert.equal(anthropic.requests[0]?.body.toString(), data);
    assert.equal(anthropic.requests[0]?.headers["anthropic-beta"], headers["anthropic-beta"]);
    assert.equal(codex.requests.length, 0);
    assert.ok(logs.some(line => line.includes("event=request_complete") && line.includes("route=anthropic ") && !line.includes(" redirect=")));
  });
}

it("refuses the old path without dispatching a redirect", async (t) => {
  const { post, anthropic, codex, logs } = await fixture(t);
  const data = `{ "model": "${SOURCE}", "input": "untouched" }`;
  const response = await post(data, "/codex/v1/responses");
  assert.equal(response.status, 400);
  assert.match(await response.text(), /subswitch_codex_client_removed/);
  assert.equal(codex.connectionCount, 0);
  assert.equal(anthropic.requests.length, 0);
  const complete = logs.filter(line => line.includes("event=request_complete"));
  assert.equal(complete.length, 1);
  assert.ok(complete[0]?.includes("route=codex_removed "));
  assert.ok(!complete[0]?.includes(" redirect="));
  const control = await post();
  assert.equal(control.status, 200);
  await control.text();
  assert.equal(codex.requests.length, 1);
});

it("sends a metered redirect with the target key and no client credentials", async (t) => {
  const { post, together, anthropic, codex, fakeKey } = await fixture(t, {
    modelRedirects: { [SOURCE]: { target: TOGETHER_TARGET, metered: true } }, withTogether: true,
  });
  const response = await post();
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(upstreamModels(together.requests), [TOGETHER_ID]);
  const call = together.requests[0];
  assert.ok(call && fakeKey);
  assert.equal(call.url, "/v1/chat/completions");
  assert.ok(call.headers.authorization === `Bearer ${fakeKey}`, "use only the injected Together key");
  assert.equal(call.headers["x-api-key"], undefined);
  assert.equal(call.headers["anthropic-beta"], undefined);
  assert.equal(anthropic.requests.length + codex.requests.length, 0);
});

it("refuses a matched source on an unsupported messages path without an upstream call", async (t) => {
  const { post, anthropic, codex, together } = await fixture(t);
  const response = await post(body, "/v1/messages/unsupported");
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("x-subswitch-synthesized"), "1");
  assert.deepEqual(await response.json(), {
    type: "error", error: { type: "invalid_request_error", message: "Model redirect is not available for this request." },
  });
  assert.equal(anthropic.requests.length + codex.requests.length + together.requests.length, 0);
});

it("logs the built redirect marker if the client disconnects before response headers", async (t) => {
  const events = new EventEmitter();
  const controller = new AbortController();
  const complete: string[] = [];
  const { post, anthropic, codex } = await fixture(t, {
    codexHandler: () => { events.emit("upstream_reached"); },
    logger: createConsoleLogger("info", line => {
      if (line.includes("event=client_disconnected")) events.emit("client_disconnected", line);
      if (line.includes("event=request_complete")) complete.push(line);
    }),
  });
  const deadline = AbortSignal.any([t.signal, AbortSignal.timeout(5000)]);
  const reached = once(events, "upstream_reached", { signal: deadline });
  const request = post(body, "/v1/messages", AbortSignal.any([deadline, controller.signal]));
  await Promise.race([reached, request.then(async response => {
    await response.text();
    assert.fail("The client received a response before it could disconnect");
  })]);
  const disconnected = once(events, "client_disconnected", { signal: deadline });
  controller.abort();
  const [, [line]]: [void, unknown[]] = await Promise.all([assert.rejects(request, { name: "AbortError" }), disconnected]);
  assert.ok(typeof line === "string");
  assert.ok(line.includes(`route=codex:messages:${CANONICAL} redirect=${MARKER} `));
  assert.deepEqual(complete, []);
  assert.equal(anthropic.requests.length, 0);
  assert.equal(codex.requests.length, 1);
});

it("returns a local 413 for a sniffed redirect source over the buffer window", async (t) => {
  const { post, anthropic, codex, together } = await fixture(t, { window: 512 });
  const data = JSON.stringify({ model: SOURCE, padding: "x".repeat(1024) });
  const response = await post(data);
  assert.equal(response.status, 413);
  assert.equal(response.headers.get("x-subswitch-synthesized"), "1");
  await response.text();
  assert.equal(anthropic.requests.length + codex.requests.length + together.requests.length, 0);
});

for (const enabled of [true, false]) {
  it(`passes unsniffed bytes to Anthropic with ${enabled ? "one" : "no"} warning`, async (t) => {
    const { post, anthropic, codex, logs } = await fixture(t, {
      window: 512, modelRedirects: { [SOURCE]: { target: TARGET, enabled } },
    });
    const data = JSON.stringify({ padding: "x".repeat(1024), model: SOURCE });
    const response = await post(data, "/v1/messages?fixture=omit-this");
    assert.equal(response.status, 200);
    assert.equal(await response.text(), data);
    assert.equal(anthropic.requests[0]?.body.toString(), data);
    assert.equal(codex.requests.length, 0);
    assert.deepEqual(logs.filter(line => line.includes("event=model_redirect_unsniffed")), enabled ? [
      "level=warn event=model_redirect_unsniffed path=/v1/messages",
    ] : []);
  });
}
