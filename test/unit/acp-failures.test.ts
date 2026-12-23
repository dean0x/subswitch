import assert from "node:assert/strict";
import { it } from "node:test";
import { createAcpFailures } from "../../src/acp-failures.js";
import { hashAcpHistory, prepareAcpRequest, readAcpEnvelope, readAcpHistory } from "../../src/acp-history.js";

const body = (fields: object = {}) => {
  const input = readAcpEnvelope({ model: "sample", max_tokens: 100,
    messages: [{ role: "user", content: "hello" }], ...fields });
  assert.ok(input.ok);
  return input.value;
};

it("keys the stream failure by model, history, tools and system text, not stream mode", () => {
  const original = body({ stream: true });
  const parsed = prepareAcpRequest(original);
  const history = readAcpHistory(original.messages);
  const prior = hashAcpHistory("sample", []);
  const full = history.ok ? hashAcpHistory("sample", history.value) : history;
  assert.ok(parsed.ok && full.ok && prior.ok);
  const store = createAcpFailures(2, () => 0, "any");
  const detail = { error: "sample_error", detail: "Fixed detail." };
  store.record(full.value, parsed.value, detail);
  const same = body({ stream: false });
  assert.deepEqual(store.find(same, prior, same.messages), detail);
  assert.equal(store.find(same, hashAcpHistory("other", []), same.messages), undefined);
  for (const changed of [body({ messages: [{ role: "user", content: "other" }] }),
    body({ system: "Other settings." }), body({ tools: [{ name: "Read", input_schema: {} }] })]) {
    assert.equal(store.find(changed, prior, changed.messages), undefined);
  }
});
