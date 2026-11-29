import assert from "node:assert/strict";
import { it } from "node:test";
import { refusingProviderDeps } from "../helpers/server-deps.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

const post = (url: string, path: string, model: string) => fetch(`${url}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "Hello" }] }),
  signal: AbortSignal.timeout(5000),
});

it("reports a missing binary from the default Cursor test deps", async () => {
  const refused: string[] = [];
  const { cursor } = refusingProviderDeps(refused);

  assert.deepEqual(await cursor.prepare(3000), { ok: false, error: "binary_missing" });
  assert.deepEqual(refused, []);
});

const notOptedIn = {
  type: "error",
  error: {
    type: "invalid_request_error",
    message: 'Cursor is not turned on. Add a "providers.cursor" block to the user configuration, ' +
      "or to a file selected with SUBSWITCH_CONFIG, then restart subswitch.",
  },
};

it("refuses Cursor messages and token counts locally when not opted in", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(() => upstream.close());
  const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url } });
  t.after(() => relay.close());

  const control = await post(relay.url, "/v1/messages", "composer-2.5");
  assert.equal(await control.text(), "upstream");
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    const response = await post(relay.url, path, "cursor:composer-2.5");
    assert.equal(response.status, 400, path);
    assert.deepEqual(await response.json(), notOptedIn, path);
  }
  assert.equal(upstream.requests.length, 1);
  assert.deepEqual(relay.refusedStoreCalls, []);
});

for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
  it(`refuses ${path} locally when the over-window prefix names Cursor`, async (t) => {
    const relay = await startSubswitch({ limits: { maxBufferedBodyBytes: 64 } });
    t.after(() => relay.close());

    const response = await post(relay.url, path, "cursor:composer-2.5");
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), notOptedIn);
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}

it("does not let an alias send a Cursor request to a different provider", async (t) => {
  const relay = await startSubswitch({ providers: { codex: { aliases: { "cursor:composer-2.5": "gpt-5.6-sol" } } } });
  t.after(() => relay.close());

  const response = await post(relay.url, "/v1/messages/count_tokens", "cursor:composer-2.5");
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), notOptedIn);
  assert.deepEqual(relay.refusedStoreCalls, []);
});

it("refuses an opted-in Cursor request when the binary is absent", async (t) => {
  const relay = await startSubswitch({ providers: { cursor: {} } });
  t.after(() => relay.close());

  const response = await post(relay.url, "/v1/messages", "cursor:composer-2.5");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    type: "error", error: { type: "api_error", message: "Subswitch could not find a usable Cursor CLI binary. Set providers.cursor.binaryPath to its absolute path." },
  });
  assert.deepEqual(relay.refusedStoreCalls, []);
});

for (const active of [false, true]) {
  it(`reports Cursor health without a host or probe when ${active ? "opted in" : "not opted in"}`, async (t) => {
    const relay = await startSubswitch(active ? { providers: { cursor: { binaryPath: "/fixture/bin/agent" } } } : {});
    t.after(() => relay.close());

    const response = await fetch(`${relay.url}/__subswitch/health`, { signal: AbortSignal.timeout(5000) });
    const body: unknown = await response.json();
    assert.ok(body !== null && typeof body === "object" && "providers" in body && Array.isArray(body.providers));
    const providers: readonly unknown[] = body.providers;
    const cursor = providers.find((row) => row !== null && typeof row === "object" && "id" in row && row.id === "cursor");
    assert.deepEqual(cursor, { id: "cursor", configured: active, modelCount: 0 });
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}
