import assert from "node:assert/strict";
import { it } from "node:test";
import { modelAnswerReader, type ModelAnswer } from "../../e2e/gates/grok-live-model.js";

const ID = "grok-4.6", OLD = "grok-4.7";
const session = { id: 1, result: { sessionId: "private", models: { currentModelId: OLD, availableModels: [{ modelId: OLD }, { modelId: ID }] } } };
const read = (options: { readonly asked?: string; readonly opened?: object; readonly before?: readonly object[]; readonly reply?: object; readonly after?: readonly object[] }) => {
  let clock = 100;
  const reader = modelAnswerReader(options.asked ?? ID, () => clock);
  reader.sent({ id: 1, method: "session/new", params: {} });
  reader.received({ ...options.opened ?? session });
  reader.sent({ id: 2, method: "session/set_model", params: { sessionId: "private", modelId: ID } });
  for (const row of options.before ?? []) reader.received({ ...row });
  clock += 25;
  if (options.reply !== undefined) reader.received({ id: 2, ...options.reply });
  for (const row of options.after ?? []) reader.received({ ...row });
  return reader.answer();
};
const update = (fields: object) => ({ method: "session/update", params: { sessionId: "private", update: fields } });
const vendor = (model_id: string) => ({ method: "x.ai/session_notification", params: { update: { sessionUpdate: "model_changed", model_id } } });
const quiet: ModelAnswer = { sentIdMatches: true, listState: "listed", currentBefore: "other", replyKind: "result", errorCode: null,
  replyModels: "absent", replyTop: "absent", replyMeta: "absent", updateBeforeReply: "none", configOption: "none", vendorNotice: "none",
  lateNotice: "none", replyMs: 25 };

for (const { name, options, change } of [
  { name: "an empty result", options: { reply: { result: {} } }, change: {} },
  { name: "an error with a code", options: { reply: { error: { code: -32602, message: "private" } } }, change: { replyKind: "error", errorCode: -32602 } },
  { name: "an error with no number", options: { reply: { error: { code: "private" } } }, change: { replyKind: "error" } },
  { name: "a reply with no object", options: { reply: { result: null } }, change: { replyKind: "invalid" } },
  { name: "no reply", options: {}, change: { replyKind: "none", replyMs: null } },
  { name: "an Err", options: { reply: { result: { _meta: { model: { Err: "private" } } } } }, change: { replyMeta: "err" } },
  { name: "an Ok with the name", options: { reply: { result: { _meta: { model: { Ok: ID } } } } }, change: { replyMeta: "ok_same" } },
  { name: "an Ok with another name", options: { reply: { result: { _meta: { model: { Ok: "private" } } } } }, change: { replyMeta: "ok_other" } },
  { name: "an Ok with no text", options: { reply: { result: { _meta: { model: { Ok: { id: ID } } } } } }, change: { replyMeta: "unreadable" } },
  { name: "the name as text", options: { reply: { result: { _meta: { model: ID } } } }, change: { replyMeta: "text_same" } },
  { name: "another name as text", options: { reply: { result: { _meta: { model: "private" } } } }, change: { replyMeta: "text_other" } },
  { name: "names in the two other places", options: { reply: { result: { models: { currentModelId: 7 }, currentModelId: OLD } } },
    change: { replyModels: "unreadable", replyTop: "other" } },
  { name: "notices before the reply", options: { reply: { result: {} }, before: [update({ sessionUpdate: "current_model_update", currentModelId: ID }),
    update({ sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "x" }, { id: "model", currentValue: OLD }] }), vendor(ID)] },
    change: { updateBeforeReply: "same", configOption: "other", vendorNotice: "same" } },
  { name: "a late notice of the vendor", options: { reply: { result: {} }, after: [vendor(ID)] }, change: { lateNotice: "same" } },
  { name: "a late update with another name", options: { reply: { result: {} }, after: [update({ currentModelId: OLD })] }, change: { lateNotice: "other" } },
  { name: "a session with no model list", options: { opened: { id: 1, result: {} }, reply: { result: {} } }, change: { listState: "no_list", currentBefore: "none" } },
  { name: "a session that does not list the model", options: { opened: { id: 1, result: { models: { currentModelId: ID, availableModels: [{ modelId: OLD }] } } },
    reply: { result: {} } }, change: { listState: "not_listed", currentBefore: "same" } },
  { name: "a request for another model", options: { asked: OLD, reply: { result: {} } }, change: { sentIdMatches: false } },
] satisfies readonly { name: string; options: Parameters<typeof read>[0]; change: Partial<ModelAnswer> }[]) {
  it(`shows the form of ${name} with no name and no text`, () => {
    const answer = read(options);
    assert.deepEqual(answer, { ...quiet, ...change });
    assert.equal(/private|grok/u.test(JSON.stringify(answer)), false);
  });
}
