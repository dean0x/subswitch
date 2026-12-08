import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuthFallbackEntry } from "../../src/auth-fallback.js";
import { checkAuthFallbackEligibility } from "../../src/auth-fallback-eligibility.js";
import { ParsedJsonBody } from "../../src/json-members.js";

const entry: AuthFallbackEntry = { target: { kind: "family", name: "opus" }, identity: { model: "gpt-6.1-terra" } };
const model = "terra";
const simple = '{"model":"terra","messages":[]}';
const slash = String.fromCharCode(92);
const check = (text: string, source = model, row = entry, headers: readonly string[] = []) => {
  const bytes = Buffer.from(text);
  const document = ParsedJsonBody.parse(bytes);
  assert.ok(document);
  const result = checkAuthFallbackEligibility(document, headers, source, row);
  assert.deepEqual(bytes, Buffer.from(text));
  assert.deepEqual(document.value, JSON.parse(text));
  return result;
};

test("changes only the model literal and content length", () => {
  const literal = `"terr${slash}u0061"`;
  const text = String.raw` { "model" : ${literal}, "n":9007199254740993123, "messages":[{"content":"héllo\n"}] } `;
  const expected = Buffer.from(text.replace(literal, '"claude-opus-5-5"'));
  const headers = ["Anthropic-Beta", "example", "Content-Length", String(Buffer.byteLength(text))];
  assert.deepEqual(check(text, model, entry, headers), {
    ok: true, value: { body: { kind: "complete", bytes: expected }, rawHeaders: ["Anthropic-Beta", "example", "content-length", String(expected.length)] },
  });
});

for (const [label, text] of [
  ["root key", '{"model":"terra","extra":1,"extra":2}'],
  ["model key", `{"model":"terra","mo${slash}u0064el":"terra"}`],
  ["messages key", `{"model":"terra","messages":[{"content":[{"type":"thinking"}]}],"mes${slash}u0073ages":[]}`],
  ["content key", `{"model":"terra","messages":[{"role":"user","content":[{"type":"thinking"}],"co${slash}u006etent":"hello"}]}`],
  ["message role", '{"model":"terra","messages":[{"role":"user","role":"assistant","content":"hello"}]}'],
  ["block type", `{"model":"terra","messages":[{"content":[{"type":"thinking","ty${slash}u0070e":"text"}]}]}`],
  ["block text", '{"model":"terra","messages":[{"content":[{"type":"text","text":"first","text":"last"}]}]}'],
  ["duplicate before thinking check", '{"model":"terra","messages":[{"content":[{"type":"thinking"}]},{"content":[],"content":[]}]}'],
] as const) {
  test(`declines an ambiguous ${label}`, () => {
    assert.deepEqual(check(text), { ok: false, error: "ambiguous" });
  });
}

for (const type of ["thinking", "redacted_thinking"]) {
  test(`declines direct ${type} blocks in the history`, () => {
    const text = `{"model":"terra","messages":[{"content":"hello"},{"content":[{"type":"text"},{"type":"${type}"}]}]}`;
    assert.deepEqual(check(text), { ok: false, error: "history_thinking" });
  });
}

test("checks the message path without another decode of the tool payload", t => {
  const payload = "opaque tool payload";
  const document = ParsedJsonBody.parse(Buffer.from(JSON.stringify({ model, messages: [
    { role: "assistant", content: [{ type: "tool_use", input: { text: payload } }] },
  ] })));
  assert.ok(document);
  const parse = t.mock.method(JSON, "parse");
  assert.ok(checkAuthFallbackEligibility(document, [], model, entry).ok);
  assert.ok(!parse.mock.calls.some(call => call.arguments[0].includes(payload)));
});

test("declines invalid UTF-8 even when the ordinary routing parse accepts it", () => {
  const bytes = Buffer.concat([Buffer.from('{"model":"terra","text":"'), Buffer.from([0xff]), Buffer.from('"}')]);
  const document = ParsedJsonBody.parse(bytes);
  assert.ok(document);
  assert.deepEqual(checkAuthFallbackEligibility(document, [], model, entry), { ok: false, error: undefined });
});

test("allows tool values with thinking data and duplicate keys", () => {
  const text = '{"model":"terra","messages":[{"content":[{"type":"tool_use","input":{"type":"thinking","x":1,"x":2}}]},{"content":[{"type":"tool_result","content":[{"type":"thinking","type":"redacted_thinking"}]}]}]}';
  const result = check(text);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.value.body.bytes.toString(), text.replace('"terra"', '"claude-opus-5-5"'));
});

test("declines without a reason when the Claude target does not resolve", () => {
  assert.deepEqual(check(simple, model, { ...entry, target: { kind: "catalog", id: "not-a-claude-model" } }),
    { ok: false, error: undefined });
});

test("declines without a reason when the source literal does not match", () => {
  assert.deepEqual(check(simple, "not-terra"), { ok: false, error: undefined });
});

test("declines without a reason when there is no source literal", () => {
  assert.deepEqual(check('{"messages":[]}'), { ok: false, error: undefined });
});

test("does not report thinking when the splice also fails", () => {
  assert.deepEqual(check('{"model":"terra","messages":[{"content":[{"type":"thinking"}]}]}', "not-terra"),
    { ok: false, error: undefined });
});
