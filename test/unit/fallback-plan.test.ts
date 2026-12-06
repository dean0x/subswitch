import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationKey, decideOutcome, fallbackView, isBoundaryTurn, PinMap, planAttempts } from "../../src/fallback-plan.js";
import type { FallbackTarget, PrimaryRedirect } from "../../src/model-redirect.js";

const first = { provider: "codex", id: "first", marker: "source->codex:first", metered: false } as const;
const second = { provider: "kimi", id: "second", marker: "source->kimi:second", metered: false } as const;
const rule: PrimaryRedirect = {
  kind: "primary", source: "source", marker: "source->anthropic", fallbacks: [first, second], triggers: ["limit"],
};
const guarded = { kind: "primary", mode: "guarded", allowProbe: true };
const normal = { kind: "primary", mode: "normal" };
const hop = (target: FallbackTarget) => ({ kind: "fallback", target });

test("at a boundary the primary can probe and the fallbacks retain rule order", () => {
  assert.deepEqual(planAttempts({ rule, pin: second, boundary: true }), [guarded, hop(first), hop(second)]);
});

test("without a pin the primary is first but cannot probe a non-boundary turn", () => {
  assert.deepEqual(planAttempts({ rule, pin: undefined, boundary: false }), [
    { ...guarded, allowProbe: false }, hop(first), hop(second),
  ]);
});

test("a pinned tool turn prefers the pin, then other fallbacks, then the primary without a hook", () => {
  assert.deepEqual(planAttempts({ rule, pin: second, boundary: false }), [hop(second), hop(first), normal]);
});

test("a pin outside the current rule cannot add a target to the plan", () => {
  const pin = { ...second, id: "outside" };
  assert.deepEqual(planAttempts({ rule, pin, boundary: false }), [
    { ...guarded, allowProbe: false }, hop(first), hop(second),
  ]);
});

const view = (content: unknown) => fallbackView({ messages: [{ role: "user", content }] });

test("a text turn is a boundary, but a tool result with text is not", () => {
  const text = { type: "text", text: "next" };
  assert.equal(isBoundaryTurn(view("next")), true);
  assert.equal(isBoundaryTurn(view([text])), true);
  assert.equal(isBoundaryTurn(view([text, { type: "tool_result", tool_use_id: "id" }])), false);
  assert.equal(isBoundaryTurn(view([{ type: "text" }])), false);
  assert.equal(isBoundaryTurn(fallbackView({ messages: [{ role: "assistant", content: "next" }] })), false);
});

test("conversation keys use the configured source and survive added history", () => {
  const firstUser = { role: "user", content: "start" };
  const start = fallbackView({ model: "typed", messages: [firstUser] });
  const continued = fallbackView({ model: "other", messages: [firstUser, { role: "user", content: "next" }] });
  const key = conversationKey(start, rule.source);
  assert.match(key ?? "", /^[0-9a-f-]{36}$/);
  assert.equal(conversationKey(continued, rule.source), key);
  assert.notEqual(conversationKey(start, "different-source"), key);
});

test("a malformed view or a request without a user message cannot get a key", () => {
  assert.equal(conversationKey(view(null), rule.source), undefined);
  assert.equal(conversationKey(fallbackView({ system: 42, messages: [{ role: "user", content: "x" }] }), rule.source), undefined);
  assert.equal(conversationKey(fallbackView({ messages: [{ role: "assistant", content: "x" }] }), rule.source), undefined);
});

test("pins use 256-entry LRU order and expire after four hours idle", () => {
  let now = 0;
  const pins = new PinMap({ now: () => now, monotonic: () => now, random: () => 0.5 });
  for (let n = 0; n < 256; n++) pins.set(`key-${n}`, rule.source, first);
  now = 1;
  assert.equal(pins.get("key-0")?.target, first);
  pins.set("key-256", rule.source, second);
  assert.equal(pins.get("key-1"), undefined);
  now = 4 * 60 * 60 * 1000;
  assert.equal(pins.get("key-2"), undefined);
  assert.equal(pins.get("key-0")?.target, first);
  assert.equal(pins.get("key-256")?.target, second);
});

test("retention drops only the pin whose source lost the target", () => {
  const pins = new PinMap({ now: () => 0, monotonic: () => 0, random: () => 0.5 });
  pins.set("a", rule.source, first);
  pins.set("b", "other-source", first);
  pins.retain((source, target) => source === "other-source" && target === first);
  assert.equal(pins.get("a"), undefined);
  assert.equal(pins.get("b")?.target, first);
});

test("a close without a head cannot count as success", () => {
  assert.equal(decideOutcome(false, 200), "abort");
  assert.equal(decideOutcome(true, 299), "succeed");
  assert.equal(decideOutcome(true, 300), "fail");
});
