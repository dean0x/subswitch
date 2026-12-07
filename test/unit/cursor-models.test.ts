import assert from "node:assert/strict";
import { it } from "node:test";
import { CURSOR_POOL_MODEL_IDS } from "../../src/cursor-models.js";
import { missingCursorBinaryDeps } from "../helpers/server-deps.js";
import { startFakeUpstream, startSubswitch } from "../integration/fake-upstreams.js";

const BASE_POOL_IDS = ["composer-2.5", "cursor-grok-4.5-high", "cursor-grok-4.6-high"] as const;

for (const id of BASE_POOL_IDS) {
  it(`includes ${id} in the Cursor base pool`, () => {
    assert.equal(CURSOR_POOL_MODEL_IDS.has(id), true);
  });
}

for (const id of ["grok-4.7-high", "cursor-grok-4.6-high-fast", "auto", "cursor-grok-4.6-low", "composer-2.5-thinking"]) {
  it(`excludes ${id} from the Cursor base pool`, () => {
    assert.equal(CURSOR_POOL_MODEL_IDS.has(id), false);
  });
}

it("has no other Cursor base pool models", () => {
  assert.deepEqual([...CURSOR_POOL_MODEL_IDS].sort(), [...BASE_POOL_IDS].sort());
});

it("leaves bare grok unresolved and sends it unchanged to Anthropic", async (t) => {
  const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
  t.after(() => upstream.close());
  const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { cursor: {} } },
    { providerDeps: { cursor: missingCursorBinaryDeps } });
  t.after(() => relay.close());
  const body = JSON.stringify({ model: "grok", max_tokens: 16, messages: [{ role: "user", content: "ready" }] });
  const response = await fetch(`${relay.url}/v1/messages`, { method: "POST", body,
    headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "upstream");
  assert.deepEqual(upstream.requests.map(({ body }) => body.toString()), [body]);
});

const cursorText = "The cursor: qualifier must name a valid Cursor model ID.";
const longName = `cursor:${"x".repeat(201)}`;

for (const { label, model, path, windowBytes, text, retry } of [
  { label: "a leading dash", model: "cursor:-invalid", path: "/v1/messages", text: cursorText, retry: "false" },
  { label: "a long name in token count", model: longName, path: "/v1/messages/count_tokens", text: cursorText, retry: "false" },
  {
    label: "a long name in an over-window body", model: longName, path: "/v1/messages", windowBytes: 256,
    text: cursorText, retry: "false",
  },
  {
    label: "an invalid Together name", model: "together:-invalid", path: "/v1/messages",
    text: "Invalid model id after the together: qualifier.", retry: null,
  },
]) {
  it(`returns a fixed local 400 for ${label}`, async (t) => {
    const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
    t.after(() => upstream.close());
    const relay = await startSubswitch({
      anthropic: { baseUrl: upstream.url }, providers: { cursor: {} }, limits: { maxBufferedBodyBytes: windowBytes },
    }, { providerDeps: { cursor: missingCursorBinaryDeps } });
    t.after(() => relay.close());

    const response = await fetch(`${relay.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "x".repeat(256) }] }),
      signal: AbortSignal.timeout(5000),
    });

    assert.equal(response.status, 400);
    assert.equal(await response.text(), JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: text } }));
    assert.equal(response.headers.get("x-should-retry"), retry);
    assert.equal(upstream.requests.length, 0);
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}
