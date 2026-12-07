import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuthFallbackEntry } from "../../src/auth-fallback.js";
import { checkAuthFallbackEligibility } from "../../src/auth-fallback-eligibility.js";

const entry: AuthFallbackEntry = { target: { kind: "family", name: "opus" }, identity: { model: "gpt-6.1-terra" } };
const model = "terra";
const simple = '{"model":"terra","messages":[]}';
const slash = String.fromCharCode(92);
const check = (text: string, source = model, row = entry, headers: readonly string[] = []) => {
  const parsed: unknown = JSON.parse(text);
  const bytes = Buffer.from(text);
  const result = checkAuthFallbackEligibility(bytes, headers, parsed, source, row);
  assert.deepEqual(bytes, Buffer.from(text));
  assert.deepEqual(parsed, JSON.parse(text));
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
