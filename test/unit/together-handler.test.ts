import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { it } from "node:test";
import { loadConfig } from "../../src/config.js";
import { isAuthFallbackLogTarget, renderLogLine } from "../../src/logger.js";
import { ok } from "../../src/result.js";
import { createTogetherHandler } from "../../src/together-handler.js";

it("checks the Messages entry limit before it sends to Together", async (t) => {
  const config = loadConfig({ configPath: "inline-request.json", readFile: () => "{}" });
  assert.ok(config.ok);
  const getCredentials = t.mock.fn(async () => ok({ provider: "together" as const, authHeaders: {} }));
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 502 }));
  const handler = createTogetherHandler({
    provider: config.value.config.providers.together, logger: { log() {} }, fetchImpl,
    auth: { getCredentials, forceRefresh: getCredentials, refreshable: false },
    getReasoning: () => undefined, putReasoning: () => {},
  });
  const req = new IncomingMessage(new Socket());
  const res = new ServerResponse(req);
  const end = t.mock.method(res, "end");
  const body = { model: "together:fixture", messages: [{ role: "user", content: "hello" }],
    system: Array.from({ length: 8193 }, () => ({ type: "text", text: "hello" })) };
  await handler.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, "fixture");

  assert.equal(res.statusCode, 400);
  assert.deepEqual(JSON.parse(String(end.mock.calls[0]?.arguments[0])), { type: "error", error: {
    type: "invalid_request_error", message: "request body is not a valid messages request",
  } });
  assert.equal(getCredentials.mock.callCount(), 0);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

it("answers a removed model locally before a key read, and sends a model before its removal day", async (t) => {
  const config = loadConfig({ configPath: "inline-removed.json", readFile: () => "{}" });
  assert.ok(config.ok);
  const getCredentials = t.mock.fn(async () => ok({ provider: "together" as const, authHeaders: {} }));
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 502 }));
  let day = "2027-01-03";
  const handler = createTogetherHandler({
    provider: config.value.config.providers.together, logger: { log() {} }, fetchImpl, now: () => Date.parse(day),
    auth: { getCredentials, forceRefresh: getCredentials, refreshable: false },
    getReasoning: () => undefined, putReasoning: () => {},
  });
  const send = async (id: string) => {
    const req = new IncomingMessage(new Socket());
    const res = new ServerResponse(req);
    const end = t.mock.method(res, "end");
    const body = { model: `together:${id}`, max_tokens: 64, messages: [{ role: "user", content: "hello" }] };
    await handler.handleMessages(req, res, Buffer.from(JSON.stringify(body)), body, id);
    return { status: res.statusCode, error: JSON.parse(String(end.mock.calls[0]?.arguments[0])).error };
  };

  assert.equal((await send("Qwen/Qwen3.8-Flash")).status, 502);
  assert.deepEqual([getCredentials.mock.callCount(), fetchImpl.mock.callCount()], [1, 1]);
  day = "2027-01-04";
  for (const [id, text] of [["Qwen/Qwen3.8-Flash", "Together removed Qwen3.8 Flash on 2027-01-04."],
    ["deepseek-ai/DeepSeek-V4-Pro-0813", "Together removed DeepSeek V4 Pro on 2026-12-09."]] as const) {
    const { status, error } = await send(id);
    assert.deepEqual([status, error.type], [400, "invalid_request_error"]);
    assert.ok(error.message.startsWith(`${text} Use one of these model names: together:deepseek-v4.1-flash, `), error.message);
  }
  assert.deepEqual([getCredentials.mock.callCount(), fetchImpl.mock.callCount()], [1, 1]);
});

it("logs each Together request warning once and uses the safe label when set", async () => {
  const config = loadConfig({ configPath: "inline-log-label.json", readFile: () => "{}" });
  assert.ok(config.ok);
  const logLabel = "entry=3";
  assert.ok(isAuthFallbackLogTarget(logLabel));
  const logs: string[] = [];
  const getCredentials = async () => ok({ provider: "together" as const, authHeaders: {} });
  const handler = createTogetherHandler({
    provider: { ...config.value.config.providers.together, outputCap: 32 },
    auth: { getCredentials, forceRefresh: getCredentials, refreshable: false },
    logger: { log: (level, event, fields) => logs.push(renderLogLine(level, event, fields)) },
    getReasoning: () => undefined, putReasoning: () => {},
    fetchImpl: async () => new Response(null, { status: 502 }),
  });
  const canonical = "fixture/private-alias";
  const model = `together:${canonical}`;
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "pictureDataMark1" } };
  const document = { type: "document" };
  const result = { type: "tool_result", tool_use_id: "call_a", content: [image, image, document, document] };
  const body = { model, max_tokens: 64, messages: [{ role: "user", content: [result] }] };
  for (const options of [undefined, { logLabel }]) {
    const req = new IncomingMessage(new Socket());
    await handler.handleMessages(req, new ServerResponse(req), Buffer.alloc(0), body, canonical, options);
  }

  assert.deepEqual(logs, [
    `level=warn event=together_translate_warning model=${model} errorCode=image_dropped`,
    `level=warn event=together_translate_warning model=${model} errorCode=unsupported_block_dropped`,
    `level=warn event=output_cap_clamped model=${model} requestedTokens=64 appliedTokens=32`,
    `level=warn event=together_upstream_error model=${model} status=502`,
    'level=warn event=together_translate_warning model="entry=3" errorCode=image_dropped',
    'level=warn event=together_translate_warning model="entry=3" errorCode=unsupported_block_dropped',
    'level=warn event=output_cap_clamped model="entry=3" requestedTokens=64 appliedTokens=32',
    'level=warn event=together_upstream_error model="entry=3" status=502',
  ]);
});
