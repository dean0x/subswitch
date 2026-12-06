import assert from "node:assert/strict";
import { it } from "node:test";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

const post = (url: string, path: string, model: string) => fetch(`${url}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "Hello" }] }),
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
        ...(overWindow ? { limits: { maxBufferedBodyBytes: 64 } } : {}),
        ...(withHint ? { hints: { notEnabled: "Ask the operator about {id}." } } : {}),
      });
      t.after(relay.close);

      const detail = withHint ? `Ask the operator about ${key}.`
        : `Add a "providers.${key}" block to the user configuration, ` +
          "or to a file selected with SUBSWITCH_CONFIG, then restart subswitch.";
      for (const path of ["/v1/messages", "/v1/messages/count_tokens"]) {
        const reply = await post(relay.url, path, model);
        assert.equal(reply.status, 400, path);
        assert.equal(await reply.text(), errorBody(`${name} is not turned on. ${detail}`), path);
      }
      assert.equal(upstream.requests.length, 0);
      assert.deepEqual(relay.refusedStoreCalls, []);
    });
  }
}

it("keeps the invalid qualified Gemini reply when the provider is on and the hint is set", async (t) => {
  const relay = await startSubswitch({ providers: { gemini: {} }, hints: { notEnabled: "Ask about {id}." } });
  t.after(relay.close);

  const reply = await post(relay.url, "/v1/messages", "gemini:");
  assert.equal(reply.status, 400);
  assert.equal(await reply.text(), errorBody("Invalid model id after the gemini: qualifier."));
  assert.deepEqual(relay.refusedStoreCalls, []);
});
