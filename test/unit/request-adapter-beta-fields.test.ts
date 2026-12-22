/** Synthetic request fixtures: no inference or credentials. */
import assert from "node:assert/strict";
import { it } from "node:test";
import { ClaudeCache } from "../../src/claude-cache.js";
import { ReverseState } from "../../src/claude-state.js";
import { decodePortableHistory } from "../../src/routing/portable-history.js";
import { StagedCache } from "../../src/routing/replay-cache.js";
import { adaptRequest } from "../../src/routing/request-adapter.js";
import type { AccessProfile, Item } from "../../src/routing/routing-types.js";
import { rememberThinking } from "../../src/routing/signed-thinking.js";

const profile: AccessProfile = {
  provider: "claude", product: "claude-code", billing: "subscription", account: "synthetic",
  credential: { kind: "native-oauth", authFile: "/synthetic/never-read.json" },
};
const owner = "synthetic-owner", conversation = "synthetic-conversation";
const adapt = (body: Item, stage = new StagedCache(new ClaudeCache()), target = profile): Item => adaptRequest({
  profile: target, target: { profile: "synthetic", model: "claude-sonnet-5", effort: "high" },
  body, ingress: "messages", protocol: "messages", transcript: decodePortableHistory(body, "messages"),
  stage, state: new ReverseState(), owner, conversation, sessionId: "synthetic-session",
}).outbound;

const context_management = { edits: [{ type: "clear_thinking_20251015", keep: "all" }] };
const body = (fields: Item = {}): Item => ({ model: "work", max_tokens: 1024, messages: [{ role: "user", content: "Read once" }], ...fields });

for (const [label, target] of [["the default", profile], ["a custom", { ...profile, baseUrl: "https://gateway.example" }]] as const) {
  it(`does not send context management to ${label} Messages target`, () => {
    assert.deepEqual(adapt(body({ context_management }), undefined, target), adapt(body(), undefined, target));
  });
}

it("sends only a display value that needs no beta header", () => {
  for (const [display, expected] of [["updates", {}], ["titles", {}], ["later-value", {}], [true, {}],
    ["summarized", { display: "summarized" }], ["omitted", { display: "omitted" }]] as const) {
    assert.deepEqual(adapt(body({ thinking: { type: "adaptive", display } }))["thinking"], { type: "adaptive", ...expected });
  }
  for (const thinking of [{ type: "enabled", budget_tokens: 1024 }, null, "adaptive", ["updates"]]) {
    assert.deepEqual(adapt(body({ thinking }))["thinking"], thinking);
  }
});

it("keeps the replayed thinking and its signature the same with and without the beta fields", () => {
  const history = [
    { type: "thinking", thinking: "synthetic thought", signature: "synthetic-signature" },
    { type: "redacted_thinking", data: "synthetic-redacted" },
    { type: "tool_use", id: "read-1", name: "Read", input: {} },
  ];
  const messages = [{ role: "user", content: "Read once" }, { role: "assistant", content: history },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "read-1", content: "Result" }] }];
  const tools = [{ name: "Read", input_schema: { type: "object" } }];
  const recorded = () => {
    const stage = new StagedCache(new ClaudeCache());
    for (const block of history.slice(0, 2)) rememberThinking(stage, owner, conversation, block);
    return stage;
  };
  const request = body({ messages, tools, context_management, thinking: { type: "adaptive", display: "updates" } });
  const before = structuredClone(request);
  const outbound = adapt(request, recorded());
  assert.deepEqual(outbound["messages"], messages);
  assert.deepEqual(outbound, adapt(body({ messages, tools, thinking: { type: "adaptive" } }), recorded()));
  assert.deepEqual(request, before);
});
