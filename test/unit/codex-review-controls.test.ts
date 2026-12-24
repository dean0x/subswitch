import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ClaudeCache } from "../../src/claude-cache.js";
import { openaiErrorBody } from "../../src/errors.js";
import { claudeResolver } from "../../src/claude-models.js";

describe("routing review controls", () => {
  it("redacts error messages in the OpenAI JSON reply", () => {
    const secret = "Bearer this-is-a-private-token";
    const wire = openaiErrorBody(secret);
    assert.ok(!wire.includes("this-is-a-private-token")); assert.match(wire, /redacted/);
  });

  it("rejects a snapshot that exceeds the byte budget with Unicode text", () => {
    const cache = new ClaudeCache({ maxEntries: 2, maxBytes: 160 }, true);
    const snapshot = { request: {}, input: [] };
    cache.put("snapshot", "existing", snapshot);
    assert.throws(() => cache.put("snapshot", "oversized", { request: { text: "😀".repeat(30) }, input: [] }),
      /continuation_store_full/);
    assert.equal(cache.get("snapshot", "oversized"), undefined);
    assert.equal(cache.get("snapshot", "existing"), snapshot);
    assert.ok(cache.byteSize <= 160);
  });

  it("reports invalid aliases without throwing", () => {
    const resolve = claudeResolver({ worker: "claude-future", "gpt-claimed": "claude-future", invalid: "gpt-foreign" });
    assert.equal(resolve("worker"), "claude-future"); assert.equal(resolve("gpt-claimed"), undefined);
    assert.deepEqual(resolve.rejectedAliases, ["gpt-claimed", "invalid"]);
  });
});
