import assert from "node:assert/strict";
import { it } from "node:test";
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
];

for (const { route, model, name, key } of cases) {
  for (const withHint of [false, true]) {
    it(`TP-47: gives the exact ${route} reply ${withHint ? "with a hint" : "with no hint"}`, async (t) => {
      const upstream = await startFakeUpstream((_req, res) => res.end("upstream"));
      t.after(upstream.close);
      const relay = await startSubswitch({
        anthropic: { baseUrl: upstream.url },
        providers: { [key]: { enabled: false } },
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

it("names the agy config key and ignores the hint when agy is off", async (t) => {
  const relay = await startSubswitch({
    providers: { agy: { enabled: false } }, hints: { notEnabled: "Ask about {id}." }, limits: { maxBufferedBodyBytes: 256 },
  });
  t.after(relay.close);
  for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
    for (const content of ["Hello", "x".repeat(400)]) {
      const response = await post(relay.url, path, "agy:neon", content);
      assert.equal(response.status, 400);
      assert.equal(await response.text(), errorBody("agy is not turned on. Set `providers.agy.enabled` to `true`."));
    }
  }
  assert.deepEqual(relay.refusedStoreCalls, []);
});

const removedCases = [
  { model: "gemini:carbon", content: "Hello" },
  { model: "gemini-4-hydrogen-high", content: "Hello" },
  { model: "neon", content: "Hello" },
  { model: "fixture-neon", content: "Hello" },
  { model: "gemini:", content: "Hello" },
  { model: "gemini:carbon", content: "x".repeat(400) },
  { model: "gemini:unknown", content: "x".repeat(400) },
];

const REMOVED_TEXTS = {
  gemini: "The Gemini route was removed. Subswitch no longer sends the agy sign-in. Use an agy: model with the agy route.",
  other: "This name belongs to a route that was removed. Subswitch has only Grok models here. Select `grok:grok`.",
};

for (const model of ["composer", "cursor:composer-2.5", "cursor:bad name"]) {
  it(`omits the hint for removed model ${model} with a buffered and an over-window body`, async (t) => {
    const upstream = await startFakeUpstream((_req, res) => res.end("unexpected forward"));
    t.after(upstream.close);
    const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { cursor: { enabled: false } },
      hints: { notEnabled: "Ask about {id}." }, limits: { maxBufferedBodyBytes: 256 } });
    t.after(relay.close);

    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      for (const content of ["Hello", "x".repeat(400)]) {
        const reply = await post(relay.url, path, model, content);
        assert.equal(reply.status, 400, path);
        assert.equal(await reply.text(), errorBody(REMOVED_TEXTS.other), path);
      }
    }
    assert.equal(upstream.requests.length, 0);
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}

for (const { model, content } of removedCases) {
  it(`TP-11: omits the hint for removed model ${model} with ${content.length > 256 ? "an over-window" : "a buffered"} body`, async (t) => {
    const upstream = await startFakeUpstream((_req, res) => res.end("unexpected forward"));
    t.after(upstream.close);
    const relay = await startSubswitch({
      anthropic: { baseUrl: upstream.url },
      providers: { gemini: { aliases: { "fixture-neon": "gemini-4-neon" } } },
      hints: { notEnabled: "Ask about {id}." },
      limits: { maxBufferedBodyBytes: 256 },
    });
    t.after(relay.close);

    for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
      const reply = await post(relay.url, path, model, content);
      assert.equal(reply.status, 400, path);
      assert.equal(await reply.text(), errorBody(REMOVED_TEXTS.gemini), path);
    }
    assert.equal(upstream.requests.length, 0);
    assert.deepEqual(relay.refusedStoreCalls, []);
  });
}
