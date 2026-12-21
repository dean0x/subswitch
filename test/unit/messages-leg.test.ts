import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { it, type TestContext } from "node:test";
import { createMessagesLegHandler } from "../../src/messages-leg.js";
import type { ProviderCredential } from "../../src/provider-auth.js";
import { providerEvents } from "../../src/provider-events.js";
import { ReasoningCache } from "../../src/reasoning-cache.js";
import { err, ok } from "../../src/result.js";

const url = "https://upstream.invalid/messages?beta=true";
const body = { model: "client-model", stream: false, messages: [{ role: "user", content: "hello" }] };
const signInError = { kind: "auth", cause: "credential_refused", message: "Sign-in refused." } as const;
const credential = { provider: "gemini", authHeaders: { "x-fixture-marker": "leg-only" } } as const;

const rig = (t: TestContext, response: Response) => {
  const req = new IncomingMessage(new Socket());
  req.headers = { "x-client-marker": "client-only" };
  const res = new ServerResponse(req);
  const end = t.mock.method(res, "end");
  const fetchImpl = t.mock.fn<typeof fetch>(async () => response);
  const getCredentials = t.mock.fn(async () => ok(credential));
  const buildHeaders = t.mock.fn((value: ProviderCredential<"gemini">) => ({ ...value.authHeaders }));
  const handler = createMessagesLegHandler({
    name: "Example", url, aggregateId: "gemini", events: providerEvents("gemini"),
    bounds: { requestTimeoutMs: 5000, streamIdleTimeoutMs: 5000, maxSseEventBytes: 1024, maxAggregateBytes: 1024, maxTurnBytes: 128 },
    logger: { log() {} }, auth: { refreshable: true, getCredentials, forceRefresh: async () => err(signInError) },
    cache: new ReasoningCache(4, 4096, true), fetchImpl, buildHeaders,
    renderUpstreamError: (status) => ({ status, type: "api_error", message: "Upstream failed." }),
    jsonReplyError: () => ({ status: 502, type: "api_error", message: "Expected an upstream stream." }),
    replyErrors: {
      invalid_request_error: "Invalid request.", authentication_error: "Sign-in refused.",
      permission_error: "Access refused.", not_found_error: "Model not found.", request_too_large: "Request too large.",
      rate_limit_error: "Rate limit reached.", api_error: "Upstream failed.",
    },
    effort: { ids: { high: "high" }, default: "high" },
  });
  return { req, res, end, fetchImpl, getCredentials, buildHeaders, handler };
};

it("sends a stream without client headers and refuses redirects", async (t) => {
  const { req, res, end, fetchImpl, buildHeaders, handler } = rig(t, Response.json({ content: "upstream-only" }));
  await handler.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, "wire-model");

  assert.equal(fetchImpl.mock.callCount(), 1);
  const call = fetchImpl.mock.calls[0];
  assert.ok(call);
  const [sentUrl, init] = call.arguments;
  assert.equal(sentUrl, url);
  assert.equal(init?.redirect, "error");
  assert.deepEqual(buildHeaders.mock.calls.map((entry) => entry.arguments), [[credential]]);
  assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), credential.authHeaders);
  assert.deepEqual(JSON.parse(String(init?.body)), { ...body, model: "wire-model", stream: true });
  assert.equal(res.statusCode, 502);
  assert.deepEqual(JSON.parse(String(end.mock.calls[0]?.arguments[0])), {
    type: "error", error: { type: "api_error", message: "Expected an upstream stream." },
  });
});

it("answers count_tokens without a credential read or a fetch", (t) => {
  const { req, res, end, fetchImpl, getCredentials, handler } = rig(t, new Response(null));
  handler.handleCountTokens(req, res, Buffer.from("123456789"));

  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(String(end.mock.calls[0]?.arguments[0])), { input_tokens: 3 });
  assert.equal(getCredentials.mock.callCount(), 0);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

it("returns a sign-in hand-off without ending the client reply", async (t) => {
  const { req, res, end, fetchImpl, handler } = rig(t, new Response(null, { status: 401 }));
  const outcome = await handler.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, "wire-model", { handOff: { mode: "take" } });

  assert.deepEqual(outcome, { kind: "sign_in_failed", reason: "upstream_auth", error: signInError });
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.equal(end.mock.callCount(), 0);
});
