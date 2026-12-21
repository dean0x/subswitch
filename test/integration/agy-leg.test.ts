import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { it } from "node:test";
import { loadConfig } from "../../src/config.js";
import { buildTestDeps } from "../helpers/server-deps.js";

it("PROVIDER-ISOLATION: the agy handler refuses a turn without provider activity", async (t) => {
  const loaded = loadConfig({ configPath: "/fixture/config.json", env: {},
    readFile: () => JSON.stringify({ providers: { agy: {} } }) });
  assert.ok(loaded.ok);
  const refused: string[] = [];
  const deps = buildTestDeps(loaded.value.config, { log: () => {} }, { refusedStoreCalls: refused });
  assert.ok(deps.ok);
  t.after(deps.value.shutdownProviders);
  const req = new IncomingMessage(new Socket());
  t.after(() => req.socket.destroy());
  const res = new ServerResponse(req);

  await deps.value.providers.agy.handleMessages(req, res, Buffer.alloc(0), { model: "agy:fixture", messages: [] }, "fixture");

  assert.equal(res.statusCode, 400);
  assert.deepEqual(refused, []);
});
