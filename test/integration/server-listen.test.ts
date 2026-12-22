import { describe, it } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { startRelayChild } from "../helpers/relay-child.js";
import { listenServer } from "../../src/server.js";
import { startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

describe("listenServer", () => {
  it("returns ok when the port is free", async () => {
    const server = http.createServer();
    const result = await listenServer(server, 0, "127.0.0.1");
    assert.ok(result.ok);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("returns err with code EADDRINUSE when the port is already taken", async () => {
    // Occupy an ephemeral port with a raw TCP server.
    const occupier = net.createServer();
    await new Promise<void>((resolve) => occupier.listen(0, "127.0.0.1", resolve));
    const { port } = occupier.address() as AddressInfo;

    try {
      const server = http.createServer();
      const result = await listenServer(server, port, "127.0.0.1");
      assert.ok(!result.ok);
      assert.equal(result.error.code, "EADDRINUSE");
    } finally {
      await new Promise<void>((resolve) => occupier.close(() => resolve()));
    }
  });
});

it("does not probe Ollama after a failed relay bind", async t => {
  const occupier = http.createServer();
  t.after(() => new Promise<void>(resolve => occupier.close(() => resolve())));
  const fake = await startFakeUpstream((_req, res) => res.end());
  t.after(() => fake.close());
  const relay = await startRelayChild({ config: { providers: { ollama: { address: new URL(fake.url).host } } },
    async prepare(_folders, port) { assert.ok((await listenServer(occupier, port, "127.0.0.1")).ok); },
  });
  t.after(() => relay.cleanup());
  assert.deepEqual(await relay.exited, [1, null]);
  assert.match(relay.stderr, /already in use/);
  assert.equal(fake.connectionCount, 0);
});

it("keeps the translated limit and byte-exact passthrough below the guard window", async t => {
  const upstream = await startFakeUpstream((_req, res, body) => res.end(body));
  t.after(() => upstream.close());
  const ss = await startSubswitch({ anthropic: { baseUrl: upstream.url }, limits: { maxBufferedBodyBytes: 128 } });
  t.after(() => ss.close());
  const send = (model: string) => {
    const body = `{"model":"${model}","padding":"${"x".repeat(129)}"}`;
    return { body, reply: fetch(`${ss.url}/v1/messages`, { method: "POST", body, signal: AbortSignal.timeout(3000) }) };
  };
  const rejected = await send("gpt-5.6-sol").reply;
  assert.equal(rejected.status, 413);
  assert.match(await rejected.text(), /request body exceeds 128 bytes/);
  assert.equal(upstream.connectionCount, 0);
  const { body, reply } = send("claude-sonnet-4-6");
  const forwarded = await reply;
  assert.equal(forwarded.status, 200);
  assert.equal(await forwarded.text(), body);
  assert.deepEqual(upstream.requests.map(req => req.body), [Buffer.from(body)]);
});

it("starts with valid and malformed local auth fallback sources", async t => {
  const ss = await startSubswitch({ authFallbacks: {
    "ollama:gemma4": { claudeModel: "sonnet" },
    "ollama:../fixture": { claudeModel: "opus" },
  } });
  t.after(() => ss.close());
  const response = await fetch(`${ss.url}/__subswitch/health`, { signal: AbortSignal.timeout(3000) });
  assert.equal(response.status, 200);
  await response.text();
});
