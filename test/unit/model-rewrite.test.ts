import assert from "node:assert/strict";
import { test } from "node:test";
import { rewriteModel } from "../../src/model-rewrite.js";

const source = "review-agent";
const model = "claude-opus-5-5";
const complete = (text: string, headers: readonly string[] = []) =>
  rewriteModel({ kind: "complete", bytes: Buffer.from(text) }, headers, source, model);
const prefix = (text: string, headers: readonly string[] = [], target = model) =>
  rewriteModel({ kind: "prefix", bytes: Buffer.from(text) }, headers, source, target);
const text = '{"model":"review-agent",';
const rewritten = '{"model":"claude-opus-5-5",';

const bytes = (result: ReturnType<typeof rewriteModel>) => result.ok ? result.value.body.bytes : result.error;
const headers = (result: ReturnType<typeof rewriteModel>) => result.ok ? result.value.rawHeaders : result.error;

test("the complete rewrite changes only the top-level model literal", () => {
  const before = ' { "tools": [{"input":{"model":"review-agent","id":900719925474099312345,"label":"é,}\\\"["}}],\n';
  const after = ' , "messages" : [], "extra": "review-agent" }\n';
  const result = complete(before + '"mo\\u0064el" : "review\\u002dagent"' + after);
  assert.deepEqual(bytes(result), Buffer.from(before + '"mo\\u0064el" : "claude-opus-5-5"' + after));
});

for (const [input, error] of [
  ['{"tools":[{"model":"review-agent"}]}', "missing"],
  ['{"model":"review-agent","mo\\u0064el":"review-agent"}', "duplicate"],
  ['{"model":"other","model":"review-agent"}', "duplicate"],
  ['{"model":"other"}', "mismatch"],
  ['{"model":null}', "mismatch"],
] as const) {
  test(`the complete rewrite returns ${error} for ${input}`, () => {
    assert.deepEqual(complete(input), { ok: false, error });
  });
}

test("a complete rewrite removes every old length and appends the byte length", () => {
  const raw = ["Anthropic-Beta", "feature-1", "Content-Length", "9", "Anthropic-Beta", "feature-2",
    "CONTENT-LENGTH", "invalid", "anthropic-version", "2023-06-01", "X-Label", "ø"];
  assert.deepEqual(headers(complete(text + '"extra":"é"}', raw)), [
    "Anthropic-Beta", "feature-1", "Anthropic-Beta", "feature-2", "anthropic-version", "2023-06-01",
    "X-Label", "ø", "content-length", "40",
  ]);
});

test("a prefix rewrite splices the leading model and does not need the rest of the JSON", () => {
  const suffix = Buffer.from([0x22, 0xc3]);
  const body = { kind: "prefix", bytes: Buffer.concat([Buffer.from(text), suffix]) } as const;
  const result = rewriteModel(body, [], source, model);
  assert.deepEqual(result, { ok: true, value: {
    body: { kind: "prefix", bytes: Buffer.concat([Buffer.from(rewritten), suffix]) }, rawHeaders: [],
  } });
});

test("a prefix rewrite adds the positive byte delta to the declared length", () => {
  assert.deepEqual(headers(prefix(text, ["Anthropic-Beta", "feature", "Content-Length", "100", "X-Foo", "bar"])),
    ["Anthropic-Beta", "feature", "Content-Length", "103", "X-Foo", "bar"]);
});

test("a prefix rewrite subtracts the byte delta for a shorter model", () => {
  assert.deepEqual(headers(prefix(text, ["content-length", "100"], "claude-3")), ["content-length", "96"]);
});

test("a prefix rewrite leaves chunked headers unchanged", () => {
  const raw = ["Transfer-Encoding", "chunked", "Anthropic-Beta", "feature"];
  assert.deepEqual(headers(prefix(text, raw)), raw);
});

for (const [label, raw] of [
  ["a non-decimal length", ["Content-Length", "1e2"]],
  ["a length smaller than the prefix", ["Content-Length", "1"]],
  ["a length that overflows after the splice", ["Content-Length", "9007199254740991"]],
  ["duplicate lengths", ["Content-Length", "100", "content-length", "100"]],
] as const) {
  test(`a prefix rewrite refuses ${label}`, () => {
    assert.deepEqual(prefix(text, raw), { ok: false, error: "invalid_content_length" });
  });
}

for (const [input, error] of [
  ['{"tools":[],"model":"review-agent",', "missing"],
  ['{"model":"review-agent', "missing"],
  ['{"model":"other",', "mismatch"],
] as const) {
  test(`the prefix rewrite returns ${error} for ${input}`, () => {
    assert.deepEqual(prefix(input), { ok: false, error });
  });
}
