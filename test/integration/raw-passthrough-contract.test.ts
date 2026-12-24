import assert from "node:assert/strict";
import { it } from "node:test";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { rawHttpRequest, startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

it("passes opaque uploads and a 307 reply through the native Messages route", async t => {
  const destination = "/v1/other";
  const upstream = await startFakeUpstream((_req, res) => res.writeHead(307, { location: destination }).end());
  t.after(upstream.close);
  const relay = await startSubswitch({ anthropic: { baseUrl: upstream.url }, limits: { maxBufferedBodyBytes: 256 } });
  t.after(relay.close);
  const body = Buffer.from(JSON.stringify({ model: "claude-sonnet-5", messages: [{ role: "user", content: "x".repeat(200_000) }] }));
  const uploads: readonly [string, Buffer][] = [
    ["gzip", gzipSync(body)], ["br", brotliCompressSync(body)], ["deflate", deflateSync(body)],
    ["zstd", Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3])], ["identity", Buffer.from("{malformed-json")],
  ];
  for (const [encoding, payload] of uploads) {
    const response = await rawHttpRequest(`${relay.url}/v1/messages`, {
      method: "POST", rawHeaders: ["content-type", "application/json", "content-encoding", encoding], body: payload,
    });
    assert.equal(response.status, 307, encoding);
    const location = response.rawHeaders.findIndex((header, index) => index % 2 === 0 && header.toLowerCase() === "location");
    assert.notEqual(location, -1);
    assert.equal(response.rawHeaders[location + 1], destination);
    assert.equal(response.body.length, 0);
    assert.ok(upstream.requests.at(-1)?.body.equals(payload), `Preserve the ${encoding} bytes`);
    assert.equal(upstream.requests.at(-1)?.headers["content-encoding"], encoding);
  }
  assert.deepEqual(upstream.requests.map(req => req.url), uploads.map(() => "/v1/messages"));
});
