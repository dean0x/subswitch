import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import type { AcpFact } from "../../src/acp-client.js";
import type { AcpProfile } from "../../src/acp-profile.js";
import { object } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
import { allowOnce, fixture, nameCall, named, rejectOnce, sample, selected, update } from "../helpers/acp-client.js";

const profile: AcpProfile<"sample_error"> = {
  newSessionMeta: ({ name }) => ({ start: [name] }),
  selectModel: true,
  bridgeTool: sample.bridgeTool,
  admitPermission: sample.admitPermission,
  maxTurnBytes: sample.maxTurnBytes,
  pickAllow: ([first]) => first,
  clientMethod: () => "continue",
  peerError: ({ code }, command) => code === -32000 && command === "session/set_model" ? "model_unavailable" : "sample_error",
  failureDetail: (error, model, listed) => error === "model_unavailable" ? `${model}: ${listed.join(", ")}` : undefined,
  transportEnd: "partial_line",
};

it("maps peer error data to a row without exposing peer text", async (t) => {
  const facts: AcpFact[] = [];
  const f = fixture(t, { peerErrorAt: "session/new", hooks: { onFact: (fact) => facts.push(fact) }, profile: {
    ...sample,
    peerError: (error) => object(error.data)?.reason === "private-sample-reason" ? "sample_error" : "acp_protocol",
  } });
  assert.deepEqual(await f.open(), err("sample_error"));
  assert.deepEqual(f.failures, [{ error: "sample_error", detail: "Safe sample detail." }]);
  assert.deepEqual(facts, [{ kind: "step", step: "initialize" }, { kind: "step", step: "session/new" }]);
  assert.deepEqual(f.updates, []);
});

for (const models of [["other"], ["sample-model"], []]) {
  it(`checks advertised models without model selection: ${models.join(", ") || "empty list"}`, async (t) => {
    const f = fixture(t, { profile: { ...profile, selectModel: false }, models });
    const unavailable = models.includes("other");
    assert.deepEqual(await f.open(), unavailable ? err("model_unavailable") : ok(undefined));
    assert.deepEqual(f.failures, unavailable ? [{ error: "model_unavailable", detail: "sample-model: other" }] : []);
    assert.deepEqual(f.sent.map(({ method }) => method), ["initialize", "session/new"]);
  });
}

for (const selectModel of [false, true]) {
  for (const models of [["sample-model"], ["other"]]) {
    it(`keeps start fault order with model selection ${selectModel} and models ${models.join(", ")}`, async (t) => {
      const f = fixture(t, { profile: { ...profile, selectModel }, models, afterNew: [update("tool_call")] });
      const expected = selectModel && models.includes("other") ? "model_unavailable" : "builtin_tool_blocked";
      assert.deepEqual(await f.open(), err(expected));
      assert.deepEqual(f.failures, [{ error: "builtin_tool_blocked", detail: undefined }]);
      assert.deepEqual(await f.prompt(), err("builtin_tool_blocked"));
      assert.deepEqual(f.sent.map(({ method }) => method), ["initialize", "session/new"]);
    });
  }
}

it("uses only the tool name in the permission request", async (t) => {
  const f = fixture(t, { profile });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send(nameCall("call"));
  f.permission("unnamed", [allowOnce, rejectOnce]);
  f.permission("named", [allowOnce, { ...allowOnce, optionId: "other" }, rejectOnce], named);
  assert.deepEqual(f.replies("unnamed"), [selected("no")]);
  assert.deepEqual(f.replies("named"), [selected("yes")]);
  f.finish();
  assert.ok((await turn).ok);
});

for (const partial of [true, false]) {
  it(`checks for a partial line at the end of stdout: ${partial}`, async (t) => {
    const f = fixture(t, { profile });
    assert.ok((await f.open()).ok);
    const ended = once(f.stdout, "end");
    f.stdout.end(partial ? "{" : "");
    await ended;
    assert.deepEqual(f.failures, partial ? [{ error: "acp_protocol", detail: undefined }] : []);
  });
}
