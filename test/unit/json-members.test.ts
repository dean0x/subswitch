import assert from "node:assert/strict";
import { test } from "node:test";
import { arrayElements, objectMembers } from "../../src/json-members.js";

test("object members keep byte order and decode repeated keys", () => {
  const escapedKey = `cl${"\\"}u00e9`;
  const bytes = Buffer.from(String.raw` {"clé" : "é,}\"[", "9": [1, {"x":2}] , "${escapedKey}": null, "2":900719925474099312345 }`);
  const result = objectMembers(bytes, 0);
  assert.ok(result.ok);
  assert.deepEqual(result.value.map(({ key, value }) => [key, bytes.toString("utf8", value.start, value.end)]), [
    ["clé", String.raw`"é,}\"["`], ["9", '[1, {"x":2}]'], ["clé", "null"], ["2", "900719925474099312345"],
  ]);
});

test("array elements include the final scalar and keep absolute byte spans", () => {
  const bytes = Buffer.from('{"é": [ {"x":["],}"]} , "x" , true , -1.5e+2 \t] , "y":0}');
  const start = bytes.indexOf("[");
  const result = arrayElements(bytes, start);
  assert.ok(result.ok);
  assert.deepEqual(result.value.map(({ start, end }) => [start, bytes.toString("utf8", start, end)]), [
    [9, '{"x":["],}"]}'], [25, '"x"'], [31, "true"], [38, "-1.5e+2"],
  ]);
  assert.deepEqual(objectMembers(bytes, 9), { ok: true, value: [{ key: "x", value: { start: 14, end: 21 } }] });
});

test("empty containers have no spans", () => {
  assert.deepEqual(objectMembers(Buffer.from(" {\n}"), 0), { ok: true, value: [] });
  assert.deepEqual(arrayElements(Buffer.from(" [\t]"), 0), { ok: true, value: [] });
});

test("object members refuse malformed JSON inside a value span", () => {
  const bytes = Buffer.from('{"ok":1,"bad":{"x":01}}');
  assert.deepEqual(objectMembers(bytes, 0), { ok: false, error: "malformed" });
});

test("array elements refuse a value with an invalid string escape", () => {
  const bytes = Buffer.from(String.raw`[1, "\q"]`);
  assert.deepEqual(arrayElements(bytes, 0), { ok: false, error: "malformed" });
});

test("a member key must be valid UTF-8 before it can be decoded", () => {
  const bytes = Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x30, 0x7d]);
  assert.deepEqual(objectMembers(bytes, 0), { ok: false, error: "malformed" });
});

test("walkers reject a trailing comma, not just a missing value span", () => {
  assert.deepEqual(objectMembers(Buffer.from('{"x":1,}'), 0), { ok: false, error: "malformed" });
  assert.deepEqual(arrayElements(Buffer.from("[1,]"), 0), { ok: false, error: "malformed" });
});
