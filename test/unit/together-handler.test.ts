import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { it } from "node:test";
import { loadConfig } from "../../src/config.js";
import { isAuthFallbackLogTarget, renderLogLine } from "../../src/logger.js";
import { ok } from "../../src/result.js";
import { createTogetherHandler } from "../../src/together-handler.js";

it("uses the safe label in Together provider logs when set", async () => {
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
  const body = { model, max_tokens: 64, messages: [{ role: "user", content: "hi" }] };
  for (const options of [undefined, { logLabel }]) {
    const req = new IncomingMessage(new Socket());
    await handler.handleMessages(req, new ServerResponse(req), Buffer.alloc(0), body, canonical, options);
  }

  assert.deepEqual(logs, [
    `level=warn event=output_cap_clamped model=${model} requestedTokens=64 appliedTokens=32`,
    `level=warn event=together_upstream_error model=${model} status=502`,
    'level=warn event=output_cap_clamped model="entry=3" requestedTokens=64 appliedTokens=32',
    'level=warn event=together_upstream_error model="entry=3" status=502',
  ]);
});
