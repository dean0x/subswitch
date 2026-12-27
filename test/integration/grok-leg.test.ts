import assert from "node:assert/strict";
import { it } from "node:test";
import { GROK_ERRORS } from "../../src/grok-errors.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

it("PROVIDER-ISOLATION: a grok: turn is refused locally and reaches no other provider", async t => {
  const upstream = await startFakeUpstream((_req, res) => res.writeHead(200).end("fixture"));
  t.after(upstream.close);
  const proxy = await startSubswitch({ anthropic: { baseUrl: upstream.url }, providers: { grok: {} } }, {});
  t.after(proxy.close);

  const reply = await fetch(`${proxy.url}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer FAKE-CLIENT-SIGN-IN" },
    body: JSON.stringify({ model: "grok:grok", max_tokens: 16,
      messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "private", signature: "fixture" }] }] }),
    signal: AbortSignal.timeout(5_000),
  });

  assert.equal(reply.status, 400);
  assert.deepEqual(await reply.json(),
    { type: "error", error: { type: "invalid_request_error", message: GROK_ERRORS.route_off.text } });
  assert.equal(upstream.requests.length, 0);
});
