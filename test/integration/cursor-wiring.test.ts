import assert from "node:assert/strict";
import { it } from "node:test";
import { missingCursorBinaryDeps, refusingProviderDeps } from "../helpers/server-deps.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

const missingCursorBinary = { providerDeps: { cursor: missingCursorBinaryDeps } };

const post = (url: string, path: string, model: string) => fetch(`${url}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "Hello" }] }),
  signal: AbortSignal.timeout(5000),
});

it("records and throws on a default Cursor test dep call (TP-112)", async () => {
  const refused: string[] = [];
  const { cursor } = refusingProviderDeps(refused);

  await assert.rejects(cursor.prepare(3000), { message: "Unexpected Cursor start: inject the Cursor deps" });
  assert.deepEqual(refused, ["cursor.prepare"]);
});

const notOptedIn = {
  type: "error",
  error: {
    type: "invalid_request_error",
    message: "Cursor is not turned on.",
  },
};

it("refuses Cursor messages and token counts locally when not opted in", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(() => upstream.close());
  const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { cursor: { enabled: false } } });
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
    const relay = await startSubswitch({ limits: { maxBufferedBodyBytes: 64 }, providers: { cursor: { enabled: false } } });
    t.after(() => relay.close());

    const response = await post(relay.url, path, "cursor:composer-2.5");
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), notOptedIn);
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}

it("does not let an alias send a Cursor request to a different provider", async (t) => {
  const relay = await startSubswitch({ providers: { cursor: { enabled: false }, codex: { aliases: { "cursor:composer-2.5": "gpt-5.6-sol" } } } });
  t.after(() => relay.close());

  const response = await post(relay.url, "/v1/messages/count_tokens", "cursor:composer-2.5");
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), notOptedIn);
  assert.deepEqual(relay.refusedStoreCalls, []);
});

it("refuses Cursor but forwards Claude requests when the Cursor binary is absent (TP-20, TP-93)", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(() => upstream.close());
  const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { cursor: {} } }, missingCursorBinary);
  t.after(() => relay.close());

  const response = await post(relay.url, "/v1/messages", "cursor:composer-2.5");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("x-should-retry"), "false");
  assert.deepEqual(await response.json(), {
    type: "error", error: { type: "api_error",
      message: "Subswitch could not find a usable Cursor CLI binary. Subswitch tries the start again on the next valid request after 30 seconds." },
  });
  assert.equal(upstream.requests.length, 0);

  const control = await post(relay.url, "/v1/messages", "claude-sonnet-4-6");
  assert.equal(control.status, 200);
  assert.equal(await control.text(), "upstream");
  assert.equal(upstream.requests.length, 1);
  assert.deepEqual(relay.refusedStoreCalls, []);
});

for (const active of [false, true]) {
  it(`reports Cursor health without a host or probe when ${active ? "opted in" : "not opted in"}`, async (t) => {
    const relay = await startSubswitch(
      active ? { providers: { cursor: { binaryPath: "/fixture/bin/agent" } } } : {},
      active ? missingCursorBinary : {},
    );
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
