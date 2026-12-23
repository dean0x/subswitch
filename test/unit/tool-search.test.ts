import assert from "node:assert/strict";
import { it } from "node:test";
import type { AnthropicMessage, AnthropicRequest } from "../../src/anthropic-wire-types.js";
import { translateRequest } from "../../src/codex-request.js";
import { ReasoningCache } from "../../src/reasoning-cache.js";
import { translateTogetherRequest } from "../../src/together-request.js";
import { onlyFoundToolsAdded, readToolSearch, toolReferenceText, withReferenceText } from "../../src/tool-search.js";
import { CLIENT_TOOLS, clientTool, FOUND_TOOLS, PLACEHOLDER, reference, searchResult, toolCall } from "../fixtures/tool-search.js";

const user = (content: AnthropicMessage["content"]): AnthropicMessage => ({ role: "user", content });
const assistant = (content: AnthropicMessage["content"]): AnthropicMessage => ({ role: "assistant", content });
const searched = (...names: string[]): AnthropicMessage[] => [user("question"), assistant([toolCall("call_s", "ToolSearch")]),
  user([searchResult("call_s", ...names)])];
const namesOf = (tools: readonly { readonly name: string }[]) => tools.map(({ name }) => name);
const digest = (tools: readonly object[]) => JSON.stringify(tools);
const listOf = (tools: readonly { readonly name: string }[]) => ({ names: new Set(namesOf(tools)), digest: digest(tools) });

it("offers a deferred tool only after a search found it, and never the placeholder", () => {
  const tools = [...FOUND_TOOLS, clientTool("Other", true)];
  assert.deepEqual(namesOf(readToolSearch(tools, [user("question")]).offered), ["Read", "ToolSearch"]);
  assert.deepEqual(namesOf(readToolSearch(tools, searched("WebFetch", PLACEHOLDER.name)).offered), ["Read", "ToolSearch", "WebFetch"]);
});

it("reads a found tool only from a result block of a user message", () => {
  const block = searchResult("call_s", "WebFetch");
  const elsewhere = [user("Tool found: WebFetch"), assistant([block]), user([reference("WebFetch")]),
    user([{ type: "tool_result", tool_use_id: "call_s", content: "WebFetch" }]), null, { role: "user", content: [null, 1] },
    user([{ type: "tool_result", tool_use_id: "call_s", content: [null, { type: "tool_reference" }, { type: "tool_reference", tool_name: 1 }] }])];
  assert.deepEqual([...readToolSearch(FOUND_TOOLS, elsewhere).found], []);
  assert.deepEqual([...readToolSearch(FOUND_TOOLS, [user([block])]).found], ["WebFetch"]);
});

it("says that a tool is not available if the list does not have it", () => {
  const { listed } = readToolSearch(FOUND_TOOLS, []);
  assert.equal(toolReferenceText("WebFetch", listed), "Tool found: WebFetch");
  for (const name of ["Missing", PLACEHOLDER.name]) {
    assert.equal(toolReferenceText(name, listed), `Tool not available: ${name}. It is not in the tool list.`);
  }
  assert.deepEqual(withReferenceText([{ type: "text", text: "one" }, { type: "tool_reference", tool_name: "WebFetch" }], listed),
    [{ type: "text", text: "one" }, { type: "text", text: "Tool found: WebFetch" }]);
  assert.equal(withReferenceText("one", listed), "one");
});

const [first, second, added] = [clientTool("A"), clientTool("B"), clientTool("New")];
const found = new Set(["New"]);
for (const [label, now, names, expected] of [
  ["a found tool at the end", [first, second, added], found, true],
  ["a found tool in the middle", [first, added, second], found, true],
  ["a tool that no search found", [first, second, added], new Set<string>(), false],
  ["a found tool and another new tool", [first, second, added, clientTool("Other")], found, false],
  ["a found tool in place of an old tool", [first, added], found, false],
  ["a found tool and a changed old tool", [first, { ...second, description: "changed" }, added], found, false],
  ["a found tool and a new order", [second, first, added], found, false],
  ["an old tool two times", [first, second, second, added], found, false],
  ["a changed old tool that a search found", [first, { ...second, description: "changed" }], new Set(["B"]), false],
] as const) {
  it(`${expected ? "accepts" : "refuses"} a list with ${label}`, () => {
    assert.equal(onlyFoundToolsAdded(listOf([first, second]), { offered: now, found: names }, digest), expected);
  });
}

const bodies = {
  Together: (request: AnthropicRequest) => {
    const result = translateTogetherRequest(request, { model: "org/fixture" });
    assert.ok(result.ok);
    const { body, warnings } = result.value;
    return { tools: body.tools?.map(({ function: { name } }) => name), warnings,
      results: body.messages.flatMap((message) => message.role === "tool" ? [message.content] : []) };
  },
  Codex: (request: AnthropicRequest) => {
    const result = translateRequest(request, new ReasoningCache(4, 1024));
    assert.ok(result.ok);
    const { body, warnings } = result.value;
    return { tools: (body["tools"] as { name: string }[] | undefined)?.map(({ name }) => name),
      warnings: warnings.filter((code) => code !== "reasoning_cache_miss"),
      results: (body["input"] as { type: string; output?: string }[]).flatMap(({ type, output }) => type === "function_call_output" ? [output] : []) };
  },
};
for (const [route, read] of Object.entries(bodies)) {
  it(`gives the model of the ${route} route the found tools through a whole session`, () => {
    const base = { model: "fixture", max_tokens: 100 };
    const history = searched("WebFetch", "Missing");
    const text = "Tool found: WebFetch\nTool not available: Missing. It is not in the tool list.";
    assert.deepEqual(read({ ...base, tools: CLIENT_TOOLS, messages: [user("question")] }), { tools: ["Read", "ToolSearch"], warnings: [], results: [] });
    assert.deepEqual(read({ ...base, tools: FOUND_TOOLS, messages: history }),
      { tools: ["Read", "ToolSearch", "WebFetch"], warnings: [], results: [text] });
    const later = [...history, assistant([toolCall("call_f", "WebFetch")]), user([{ type: "tool_result", tool_use_id: "call_f", content: "page" }]),
      assistant("answer"), user("next")];
    assert.deepEqual(read({ ...base, tools: FOUND_TOOLS, messages: later }),
      { tools: ["Read", "ToolSearch", "WebFetch"], warnings: [], results: [text, "page"] });
  });

  it(`warns of a reference without a name on the ${route} route`, () => {
    const messages = [...searched().slice(0, 2), user([{ type: "tool_result", tool_use_id: "call_s", content: [{ type: "tool_reference" }] }])];
    const output = route === "Codex" ? "content not sent: type not supported" : "";
    assert.deepEqual(read({ model: "fixture", tools: CLIENT_TOOLS, messages }),
      { tools: ["Read", "ToolSearch"], warnings: ["unsupported_block_dropped"], results: [output] });
  });
}
