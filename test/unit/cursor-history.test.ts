import assert from "node:assert/strict";
import { test } from "node:test";
import type { AnthropicMessage } from "../../src/anthropic-wire-types.js";
import { CURSOR_ERRORS } from "../../src/cursor-errors.js";
import { hashCursorHistory, matchCursorToolResults, newCursorChatTurn, splitCursorResume } from "../../src/cursor-history.js";

const model = "cursor:fixture-model";
const user = (content: AnthropicMessage["content"]): AnthropicMessage => ({ role: "user", content });
const assistant = (content: AnthropicMessage["content"]): AnthropicMessage => ({ role: "assistant", content });
const text = (value: string) => ({ type: "text", text: value });
const call = (id: string, name = "read_fixture", input = { key: "value" }) => ({ type: "tool_use", id, name, input });
const result = (id: string, content: unknown = "done") => ({ type: "tool_result", tool_use_id: id, content });
const hash = (messages: readonly AnthropicMessage[], route = model) => {
  const outcome = hashCursorHistory(route, messages);
  assert.equal(outcome.ok, true);
  return outcome.value;
};

test("a move of cache control and removal of thinking preserve the history hash", () => {
  const cache_control = { type: "ephemeral" };
  const prior = [user([{ ...text("hi"), cache_control }]), assistant([
    { type: "thinking", thinking: "hidden", signature: "fixture" }, { type: "redacted_thinking", data: "fixture" },
    text("reply"), call("a"),
  ]), user([result("a", [{ ...text("done"), cache_control }])])];
  const current = [user("hi"), assistant([{ ...text("reply"), cache_control }, call("a")]),
    user([result("a", [text("done")])])];
  assert.match(hash(prior), /^[a-f0-9]{64}$/);
  assert.equal(hash(prior), hash(current));
  assert.notEqual(hash(prior), hash(current.slice(0, -1)));
});

test("the canonical model and full reply separate histories with the same first turn", () => {
  const history = [user("hi"), assistant("reply")];
  assert.notEqual(hash(history), hash(history, "cursor:other-model"));
  assert.notEqual(hash(history), hash([user("hi"), assistant("other reply")]));
});

test("text beyond 16 KiB changes the history hash", () => {
  const prefix = "a".repeat(16 * 1024);
  assert.notEqual(hash([user(prefix + "A")]), hash([user(prefix + "B")]));
});

test("every tool call field and result content contribute to the history hash", () => {
  const original = hash([assistant([call("a")]), user([result("a")])]);
  for (const block of [call("b"), call("a", "other"), call("a", "read_fixture", { key: "changed" })]) {
    assert.notEqual(hash([assistant([block]), user([result("a")])]), original);
  }
  assert.notEqual(hash([assistant([call("a")]), user([result("b")])]), original);
  assert.notEqual(hash([assistant([call("a")]), user([result("a", "other")])]), original);
});

test("object key order does not change tool input, but nested data and array order do", () => {
  const withInput = (input: Record<string, unknown>) => hash([assistant([{ ...call("a"), input }])]);
  const original = withInput({ a: [1, 2], z: { a: 1, cache_control: "payload" } });
  assert.equal(original, withInput({ z: { cache_control: "payload", a: 1 }, a: [1, 2] }));
  assert.notEqual(original, withInput({ a: [2, 1], z: { a: 1, cache_control: "payload" } }));
  assert.notEqual(original, withInput({ a: [1, 2], z: { a: 1 } }));
});

test("unknown history blocks and non-text result content fail closed", () => {
  assert.deepEqual(hashCursorHistory(model, [user([{ type: "image" }])]),
    { ok: false, error: "history_mismatch" });
  assert.deepEqual(hashCursorHistory(model, [user([result("a", [{ type: "document" }])])]),
    { ok: false, error: "history_mismatch" });
});

test("deep or non-finite tool input cannot produce a resumable hash", () => {
  const input = JSON.parse(`{"nested":${"[".repeat(129)}0${"]".repeat(129)}}`) as unknown;
  for (const invalid of [input, { n: Infinity }]) {
    assert.deepEqual(hashCursorHistory(model, [assistant([{ ...call("a"), input: invalid }])]),
      { ok: false, error: "history_mismatch" });
  }
});

test("resume uses the prefix hash and requires a final user turn", () => {
  const history = [user("hi"), assistant("reply")];
  const turn = user("next");
  assert.deepEqual(splitCursorResume(model, [...history, turn]), { ok: true, value: { history: hash(history), turn } });
  assert.deepEqual(splitCursorResume(model, history), { ok: false, error: "history_mismatch" });
  assert.deepEqual(splitCursorResume(model, [turn]), { ok: false, error: "history_mismatch" });
});

test("ordered results retain their content and come before trailing user text", () => {
  assert.deepEqual(matchCursorToolResults(user([result("a"), { ...result("b"), is_error: true }, text("next")]), ["a", "b"]),
    { ok: true, value: { results: [result("a"), { ...result("b"), is_error: true }], trailingText: ["next"] } });
  assert.deepEqual(matchCursorToolResults(user("next"), []),
    { ok: true, value: { results: [], trailingText: ["next"] } });
});

test("results in the order in which the tools end go to Cursor in the order of its calls", () => {
  const sent = [result("c", "third"), { ...result("a", "first"), is_error: true }, result("b", "second")];
  assert.deepEqual(matchCursorToolResults(user([...sent, text("next")]), ["a", "b", "c"]),
    { ok: true, value: { results: [sent[1], sent[2], sent[0]], trailingText: ["next"] } });
});

test("wrong, missing, repeated, or extra result IDs give the fixed 400 in each order", () => {
  for (const ids of [[], ["a", "c"], ["c", "a"], ["a"], ["b"], ["a", "a"], ["b", "b"], ["a", "b", "c"], ["c", "b", "a"], ["b", "a", "b"]]) {
    const match = matchCursorToolResults(user(ids.map((id) => result(id))), ["a", "b"]);
    assert.deepEqual(match, { ok: false, error: "tool_results_mismatch" });
    assert.equal(CURSOR_ERRORS[match.error].status, 400);
    assert.match(CURSOR_ERRORS[match.error].text, /Start a new session, or use \/compact\.$/);
  }
});

test("interleaved text and a result without a pending call cannot resume", () => {
  assert.deepEqual(matchCursorToolResults(user([text("next"), result("a")]), ["a"]),
    { ok: false, error: "tool_results_mismatch" });
  assert.deepEqual(matchCursorToolResults(user([result("b"), text("next"), result("a")]), ["a", "b"]),
    { ok: false, error: "tool_results_mismatch" });
  assert.deepEqual(matchCursorToolResults(user([result("a")]), []), { ok: false, error: "tool_results_mismatch" });
});

const system = (content: AnthropicMessage["content"]): AnthropicMessage => ({ role: "system", content });

test("joins user and later system text messages into one new-chat turn, in order", () => {
  assert.deepEqual(newCursorChatTurn([user([text("reminder")]), user("prompt"), system("later")]),
    { role: "user", content: [text("reminder"), text("prompt"), text("later")] });
  const single = user("prompt");
  assert.equal(newCursorChatTurn([single]), single);
  assert.equal(newCursorChatTurn([]), undefined);
  assert.equal(newCursorChatTurn([system("only")]), undefined);
  assert.equal(newCursorChatTurn([user("prompt"), system([{ type: "image" }])]), undefined);
  assert.equal(newCursorChatTurn([user("prompt"), assistant("answer"), user("next")]), undefined);
  assert.equal(newCursorChatTurn([{ role: "developer", content: "x" }, user("prompt")]), undefined);
});

test("resume splits after the last assistant turn and joins later system text", () => {
  const history = [user("hi"), system("note"), assistant("reply")];
  assert.ok(hashCursorHistory(model, history).ok);
  assert.notDeepEqual(hash([user("hi"), user("note"), assistant("reply")]), hash(history));
  assert.deepEqual(splitCursorResume(model, [...history, user([result("a")]), system("later")]),
    { ok: true, value: { history: hash(history), turn: { role: "user", content: [result("a"), text("later")] } } });
  assert.deepEqual(splitCursorResume(model, [...history, system("later")]), { ok: false, error: "history_mismatch" });
  assert.deepEqual(splitCursorResume(model, [...history, user("next"), system([{ type: "image" }])]),
    { ok: false, error: "history_mismatch" });
});
