import assert from "node:assert/strict";
import { request } from "node:http";
import { it } from "node:test";
import { limitInjector, upstreamBudget } from "../../e2e/gates/fallback-limit-injector.js";
import { close } from "../../e2e/gates/live-check-shared.js";
import { listenServer } from "../../src/server.js";

for (const [status, error] of [[529, "overloaded_error"], [500, "api_error"]] as const) {
  it(`injects ${status} locally once with its Anthropic error type`, async (t) => {
    const server = limitInjector({ status, authorized: () => true, retryAfter: 1,
      signal: t.signal, take: upstreamBudget(), admit: () => true,
      forward: (_req, res) => { res.writeHead(204).end(); }, refuse: () => {} });
    t.after(() => close(server));
    assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
    const addr = server.address();
    assert.ok(addr !== null && typeof addr !== "string");
    const send = () => fetch(`http://127.0.0.1:${addr.port}/v1/messages`, { method: "POST", signal: t.signal });
    const first = await send();
    const body = await first.json() as { error: { type: string } };
    const second = await send();
    assert.deepEqual([first.status, first.headers.get("retry-after"), body.error.type, second.status], [status, null, error, 204]);
  });
}

for (const [name, body, chunked] of [
  ["the source model instead of the rewrite", '{"model":"live-check-named"}', false],
  ["a chunked rewrite without content length", '{"model":"claude-haiku-5-5"}', true],
] as const) {
  it(`refuses ${name} before the synthetic reply`, async (t) => {
    const server = limitInjector({ rewrite: { model: "claude-haiku-5-5", maxBytes: 1024 }, authorized: () => true,
      retryAfter: 1, signal: t.signal, take: upstreamBudget(), admit: () => true,
      forward: (_req, res) => { res.writeHead(204).end(); }, refuse: () => {} });
    t.after(() => close(server));
    assert.ok((await listenServer(server, 0, "127.0.0.1")).ok);
    const addr = server.address();
    assert.ok(addr !== null && typeof addr !== "string");
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: addr.port, path: "/v1/messages", method: "POST", signal: t.signal,
        headers: chunked ? { "transfer-encoding": "chunked" } : { "content-length": Buffer.byteLength(body) } }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.once("error", reject);
      req.end(body);
    });
    assert.equal(status, 400);
  });
}
