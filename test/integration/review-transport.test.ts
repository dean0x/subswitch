import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { rawHttpRequest, startFakeUpstream, startSubswitch } from "./fake-upstreams.js";

describe("shared transport review controls", () => {
  it("strips Connection-nominated headers in both directions while retaining provider headers", async () => {
    const upstream = await startFakeUpstream((_req, res) => {
      res.writeHead(200, ["Connection", "close, X-Origin-Probe", "X-Origin-Probe", "local", "anthropic-beta", "origin-beta"]);
      res.end("unchanged");
    });
    const proxy = await startSubswitch({ anthropic: { baseUrl: upstream.url } });
    try {
      const response = await rawHttpRequest(proxy.url + "/v1/messages", {
        method: "POST",
        body: Buffer.from('{"model":"foreign","messages":[{"role":"user","content":"synthetic"}]}'),
        rawHeaders: ["Connection", "keep-alive, X-Relay-Probe", "X-Relay-Probe", "local", "anthropic-beta", "fixture-beta"],
      });
      assert.equal(response.status, 200);
      assert.equal(response.body.toString(), "unchanged");
      const headers = response.rawHeaders.map(value => value.toLowerCase());
      assert.ok(!headers.includes("x-origin-probe"));
      assert.ok(headers.includes("origin-beta"));
      assert.equal(upstream.requests.length, 1);
      assert.equal(upstream.requests[0]?.headers["x-relay-probe"], undefined);
      assert.equal(upstream.requests[0]?.headers["anthropic-beta"], "fixture-beta");
    } finally { await proxy.close(); await upstream.close(); }
  });

});
