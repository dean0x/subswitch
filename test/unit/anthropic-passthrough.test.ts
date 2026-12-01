import assert from "node:assert/strict";
import { Agent, IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { test } from "node:test";
import { createAnthropicForwarder } from "../../src/anthropic-passthrough.js";

test("the Anthropic forwarder sends override headers instead of request headers", { timeout: 5_000 }, async t => {
  const socket = new Socket();
  const sent = new Promise<string>(resolve => {
    t.mock.method(socket, "write", (data: string | Buffer) => { resolve(data.toString()); return true; });
  });
  const agent = new Agent();
  agent.createConnection = () => socket;
  const forward = createAnthropicForwarder({ baseUrl: "http://127.0.0.1", connectTimeoutMs: 1_000,
    maxUpstreamSockets: 1, logger: { log: () => {} }, agent });
  t.after(() => forward.close?.());
  const req = new IncomingMessage(new Socket());
  req.rawHeaders = ["Anthropic-Beta", "original"];
  forward(req, new ServerResponse(req), { kind: "complete", bytes: Buffer.alloc(0) }, undefined, [
    "Anthropic-Beta", "override", "Anthropic-Version", "2023-06-01", "anthropic-beta", "second",
  ]);
  assert.match(await sent, /\r\nAnthropic-Beta: override\r\nAnthropic-Version: 2023-06-01\r\nanthropic-beta: second\r\n/);
});
