import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { agyRelayFixture, agyRequest } from "../helpers/agy-relay-fixture.js";

it("drains held agy calls, revokes the session, cancels and cleans up before shutdown completes", async (t) => {
  const relay = await agyRelayFixture(t, { prompts: [[{ kind: "mcp", tools: ["Read", "List"] }]], cancel: "unclean", eof: "hold" });
  const response = await relay.post({ ...agyRequest("call the tools", false), tools: ["Read", "List"].map((name) => ({ name, input_schema: { type: "object" } })) });
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), { stop_reason: "tool_use", content: [{ type: "tool_use" }, { type: "tool_use" }] });

  const start = performance.now();
  await relay.shutdown();
  assert.ok(performance.now() - start < 3000);
  assert.deepEqual(await readdir(join(relay.dir, "agy", String(relay.port))), []);
  const trace = await relay.trace();
  assert.equal(trace.match(/"kind":"mcp_result","isError":true/g)?.length, 2);
  assert.match(trace, /"kind":"mcp_close","status":404/);
  assert.match(trace, /"kind":"session\/cancel"/);
  const usageDir = join(relay.dir, "agy-usage", String(relay.port));
  const [file] = await readdir(usageDir);
  assert.ok(file);
  assert.match(await readFile(join(usageDir, file), "utf8"), /"outcome":"error"/);

  const refused = await relay.post(agyRequest("not a new turn"));
  assert.equal(refused.status, 503);
  assert.match(await refused.text(), /The relay will stop/);
  assert.equal(relay.starts, 1);
});
