import { object } from "../plain-object.js";
import { toolReferenceName } from "../tool-search.js";
import { RoutingError, type Item } from "./routing-types.js";

export interface PortableTranscript {
  instructions: unknown;
  entries: readonly Item[];
  tools: readonly Item[];
  hasThinking: boolean;
}
/** Decode supported native history once. Destination-owned reasoning remains opaque. */
export function decodePortableHistory(
  body: Item,
): PortableTranscript {
  const entries = Array.isArray(body["messages"])
    ? body["messages"].map((v) => object(v) ?? fail())
    : fail();
  const calls = new Set<string>(),
    results = new Set<string>();
  let hasThinking = false;
  const textContent = (
    content: unknown,
    types: readonly string[],
  ) => {
    if (typeof content === "string") return;
    if (!Array.isArray(content)) fail();
    for (const value of content) {
      const block = object(value) ?? fail();
      if (
        !types.includes(String(block["type"])) ||
        typeof block["text"] !== "string"
      )
        fail();
    }
  };
  const tools = Array.isArray(body["tools"])
    ? body["tools"].map((v) => object(v) ?? fail())
    : [];
  const call = (id: unknown) => {
    if (typeof id !== "string" || !id || calls.has(id)) fail();
    calls.add(id);
  };
  const result = (id: unknown) => {
    if (typeof id !== "string" || !calls.has(id) || results.has(id)) fail();
    results.add(id);
  };
  for (const entry of entries) {
    if (Array.isArray(entry["content"])) {
      if (!["user", "assistant", "system"].includes(String(entry["role"])))
        fail();
      for (const value of entry["content"]) {
        const block = object(value) ?? fail();
        if (
          ![
            "text",
            "tool_use",
            "tool_result",
            "thinking",
            "redacted_thinking",
          ].includes(String(block["type"]))
        )
          fail();
        if (entry["role"] === "system" && block["type"] !== "text") fail();
        if (block["type"] === "text" && typeof block["text"] !== "string")
          fail();
        if (
          block["type"] === "thinking" ||
          block["type"] === "redacted_thinking"
        )
          hasThinking = true;
        if (block["type"] === "tool_use") call(block["id"]);
        if (block["type"] === "tool_result")
          result(block["tool_use_id"]);
        if (block["type"] === "tool_result") {
          const content = block["content"] ?? "";
          textContent(
            Array.isArray(content)
              ? content.filter((part) => toolReferenceName(part) === undefined)
              : content,
            ["text"],
          );
        }
      }
    } else if (
      typeof entry["content"] !== "string" ||
      !["user", "assistant", "system"].includes(String(entry["role"]))
    )
      fail();
  }
  if ([...calls].some((id) => !results.has(id)))
    throw new RoutingError("continuity_unavailable", 409);
  if (tools.length > 1024) fail();
  for (const tool of tools) {
    if (typeof tool["name"] !== "string" || tool["type"] !== undefined) fail();
  }
  const instructions = body["system"];
  if (instructions !== undefined && instructions !== null)
    textContent(instructions, ["text", "input_text"]);
  return {
    instructions,
    entries,
    tools,
    hasThinking,
  };
}
function fail(): never {
  throw new RoutingError("unsupported_routed_content");
}
