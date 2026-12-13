import assert from "node:assert/strict";
import { once } from "node:events";
import { get, IncomingMessage } from "node:http";
import { finished } from "node:stream/promises";
import { it } from "node:test";
import { loadConfig } from "../../src/config.js";
import { createProxyServer } from "../../src/server.js";
import { buildTestDeps } from "../helpers/server-deps.js";

it("counts an open response during drain and cuts its connection at the deadline", async (t) => {
  const config = loadConfig({ configPath: "inline-drain.json", readFile: () => "{}" });
  assert.ok(config.ok);
  const deps = buildTestDeps(config.value.config, { log: () => {} });
  assert.ok(deps.ok);
  const server = createProxyServer({
    ...deps.value,
    forwardAnthropic: (_req, res) => { res.write("first chunk"); },
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    return deps.value.shutdownProviders();
  });

  const signal = AbortSignal.timeout(5_000);
  const listening = once(server, "listening", { signal });
  server.listen(0, "127.0.0.1");
  await listening;
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const client = get(`http://127.0.0.1:${address.port}`, { agent: false });
  t.after(() => { client.destroy(); });
  const [response]: unknown[] = await once(client, "response", { signal });
  assert.ok(response instanceof IncomingMessage);
  assert.equal(response.statusCode, 200);
  response.resume();

  server.stopAccepting(() => {});
  assert.equal(server.connectionCount(), 1, "the active connection must survive stopAccepting");

  const clientCut = finished(response, { signal });
  const serverClosed = once(server, "close", { signal }).then(() => true, () => false);
  server.destroyConnections();
  await assert.rejects(clientCut, { code: /^(ECONNRESET|ERR_STREAM_PREMATURE_CLOSE)$/ });
  assert.ok(await serverClosed, "the server must close after the connection is cut");
  assert.equal(server.connectionCount(), 0, "the closed connection must leave the count");
});
