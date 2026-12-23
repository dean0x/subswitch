import assert from "node:assert/strict";
import { once } from "node:events";
import { it } from "node:test";
import type { AcpProfile } from "../../src/acp-profile.js";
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
  peerError: (code, command) => code === -32000 && command === "session/set_model" ? "model_unavailable" : "sample_error",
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
