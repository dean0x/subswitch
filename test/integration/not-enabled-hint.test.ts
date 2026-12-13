import assert from "node:assert/strict";
import { it } from "node:test";
import { loadConfig } from "../../src/config.js";
import { err } from "../../src/result.js";
import { closeProviders, createProxyServer, listenServer } from "../../src/server.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

const post = (url: string, path: string, model: string, content = "Hello") => fetch(`${url}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content }] }),
  signal: AbortSignal.timeout(5_000),
});

const errorBody = (message: string): string =>
  JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } });

const cases = [
  { route: "bare Kimi", model: "k3", name: "Kimi", key: "kimi" },
  { route: "qualified Kimi", model: "kimi:kimi-for-coding", name: "Kimi", key: "kimi" },
  { route: "bare Gemini", model: "gemini-4-hydrogen-high", name: "Gemini", key: "gemini" },
  { route: "invalid qualified Gemini", model: "gemini:", name: "Gemini", key: "gemini" },
  { route: "buffered Cursor", model: "cursor:composer-2.5", name: "Cursor", key: "cursor" },
  { route: "over-window Cursor", model: "cursor:composer-2.5", name: "Cursor", key: "cursor", overWindow: true },
];

for (const { route, model, name, key, overWindow } of cases) {
  for (const withHint of [false, true]) {
    it(`TP-47: gives the exact ${route} reply ${withHint ? "with a hint" : "with no hint"}`, async (t) => {
      const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
      t.after(upstream.close);
      const relay = await startSubswitch({
        anthropic: { baseUrl: upstream.url },
        providers: { [key]: { enabled: false } },
        ...(overWindow ? { limits: { maxBufferedBodyBytes: 64 } } : {}),
        ...(withHint ? { hints: { notEnabled: "Ask the operator about {id}." } } : {}),
      });
      t.after(relay.close);

      const message = `${name} is not turned on.${withHint ? ` Ask the operator about ${key}.` : ""}`;
      for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
        const reply = await post(relay.url, path, model);
        assert.equal(reply.status, 400, path);
        assert.equal(await reply.text(), errorBody(message), path);
      }
      assert.equal(upstream.requests.length, 0);
      assert.deepEqual(relay.refusedStoreCalls, []);
    });
  }
}

it("uses the current Cursor choice for complete and over-window requests", async (t) => {
  const load = (cursorOn: boolean) => loadConfig({ configPath: "fixture", env: {}, readFile: () => JSON.stringify({
    providers: { cursor: { enabled: cursorOn } },
    limits: { maxBufferedBodyBytes: 256 }, hints: { notEnabled: "Ask about {id}." },
  }) });
  const start = load(true);
  const removed = load(false);
  assert.equal(start.ok, true);
  assert.equal(removed.ok, true);
  const ports: number[] = [];
  const events: string[] = [];
  const built = buildTestDeps(start.value.config, { log: (_level, event) => events.push(event) }, {
    providerDeps: { cursor: { prepare: async (port) => {
      ports.push(port);
      return err("binary_missing");
    } } },
  });
  assert.equal(built.ok, true);
  let current = built.value.initialSnapshot;
  const server = createProxyServer(built.value, () => current);
  t.after(async () => {
    await closeProviders(built.value.providers);
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  });
  assert.equal((await listenServer(server, 0, "127.0.0.1")).ok, true);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const send = (path: string, content?: string) => post(`http://127.0.0.1:${address.port}`, path, "cursor:composer-2.5", content);
  const count = async () => {
    const response = await send("/v1/messages/count_tokens");
    assert.equal(response.status, 200);
    assert.match(await response.text(), /^\{"input_tokens":[1-9][0-9]*\}$/);
  };
  const large = "x".repeat(400);
  await count();
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    const response = await send(path, large);
    assert.equal(response.status, 413);
    await response.text();
  }

  const off = built.value.buildReloadSnapshot(removed.value, start.value, current);
  assert.equal(off.ok, true);
  current = off.value;
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    for (const content of ["Hello", large]) {
      const response = await send(path, content);
      assert.equal(response.status, 400, path);
      assert.equal(await response.text(), errorBody("Cursor is not turned on. Ask about cursor."), path);
    }
  }

  const back = built.value.buildReloadSnapshot(start.value, removed.value, current);
  assert.equal(back.ok, true);
  current = back.value;
  await count();
  assert.deepEqual(ports, []);
  const firstTurn = await send("/v1/messages");
  assert.equal(firstTurn.status, 503);
  assert.deepEqual(await firstTurn.json(), { type: "error", error: {
    type: "api_error",
    message: "Subswitch could not find a usable Cursor CLI binary. Subswitch tries the start again on the next valid request after 30 seconds.",
  } });
  assert.deepEqual(ports, [address.port]);
  assert.ok(!events.includes("config_restart_required"));
});

it("keeps the invalid qualified Gemini reply when the provider is on and the hint is set", async (t) => {
  const relay = await startSubswitch({ providers: { gemini: {} }, hints: { notEnabled: "Ask about {id}." } });
  t.after(relay.close);

  const reply = await post(relay.url, "/v1/messages", "gemini:");
  assert.equal(reply.status, 400);
  assert.equal(await reply.text(), errorBody("Invalid model id after the gemini: qualifier."));
  assert.deepEqual(relay.refusedStoreCalls, []);
});
