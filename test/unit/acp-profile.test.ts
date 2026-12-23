import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import type { AcpFact } from "../../src/acp-client.js";
import type { AcpProfile } from "../../src/acp-profile.js";
import { object } from "../../src/plain-object.js";
import { err, ok } from "../../src/result.js";
import { allowOnce, fixture, nameCall, named, rejectOnce, sample, selected, server, update } from "../helpers/acp-client.js";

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

it("sends the profile metadata and selects the requested model after a quiet update", async (t) => {
  const f = fixture(t, { profile, afterNew: [update("available_commands_update")] });
  assert.deepEqual(await f.open(), ok(undefined));
  assert.deepEqual(f.sent.map(({ method }) => method), ["initialize", "session/new", "session/set_model"]);
  assert.deepEqual(f.sent[1]?.params, { cwd: "/sample", mcpServers: [server], _meta: { start: ["ssabcdefghijklmnop"] } });
  assert.deepEqual(f.sent[2]?.params, { sessionId: "sample-session", modelId: "sample-model" });
  assert.deepEqual(f.updates, []);
});

it("maps model selection errors with the command and only valid model IDs", async (t) => {
  const f = fixture(t, { profile, peerErrorAt: "session/set_model", models: ["sample-model", "not an ID", "other"] });
  assert.deepEqual(await f.open(), err("model_unavailable"));
  assert.deepEqual(f.failures, [{ error: "model_unavailable", detail: "sample-model: sample-model, other" }]);
});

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

it("uses only this permission request without a pending identity policy", async (t) => {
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

it("continues the prompt after a method refusal when the profile permits it", async (t) => {
  const f = fixture(t, { profile });
  assert.ok((await f.open()).ok);
  const turn = f.prompt();
  f.send({ id: "other", method: "sample/unknown" });
  assert.deepEqual(f.sent.at(-1)?.error, { code: -32601, message: "Method not found" });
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
