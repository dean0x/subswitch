import { randomUUID } from "node:crypto";
import { isPlainObject } from "../../src/plain-object.js";

interface Fixture {
  readonly access: string;
  readonly target: string;
  readonly mainPrompt: string;
  readonly childPrompt: string;
  readonly answer: string;
}

/** Exercise the translated wire format, not a separate probe request. */
export const fakeCodex = (fixture: Fixture): typeof fetch => async (_url, init) => {
  const headers = new Headers(init?.headers);
  if (headers.get("authorization") !== `Bearer ${fixture.access}` || headers.get("chatgpt-account-id") !== "dry-run" ||
    typeof init?.body !== "string") return new Response(null, { status: 400 });
  const body: unknown = JSON.parse(init.body);
  if (!isPlainObject(body) || body["model"] !== fixture.target || !Array.isArray(body["input"])) {
    return new Response(null, { status: 400 });
  }
  const input = body["input"].filter(isPlainObject);
  const hasText = (role: string, text: string): boolean => input.some(item => item["role"] === role &&
    Array.isArray(item["content"]) && item["content"].some(part => isPlainObject(part) &&
      part["type"] === "input_text" && typeof part["text"] === "string" && part["text"].includes(text)));
  if (hasText("user", fixture.childPrompt) && body["instructions"] === "Dry subagent system message.") {
    // A real model can add its own words around the value. The probe accepts them up to a fixed cap.
    return reply(fixture.target, { text: `Here is the value: \`${fixture.answer}\`. ${"I used no tools. ".repeat(25)}` });
  }
  if (!hasText("user", fixture.mainPrompt) || body["instructions"] !== "Dry main system prompt." ||
    !Array.isArray(body["tools"]) || !body["tools"].some(tool => isPlainObject(tool) && tool["name"] === "Agent")) {
    return new Response(null, { status: 400 });
  }
  const result = input.find(item => item["type"] === "function_call_output");
  if (result === undefined) return reply(fixture.target, { agentPrompt: fixture.childPrompt });
  const output = result["output"];
  const answered = typeof output === "string" ? output.includes(fixture.answer) : Array.isArray(output) &&
    isPlainObject(output[0]) && typeof output[0]["text"] === "string" && output[0]["text"].includes(fixture.answer);
  return result["call_id"] === "call_dry_agent" && answered
    ? reply(fixture.target, { text: `${fixture.answer}.` }) : new Response(null, { status: 400 });
};

export type ReplyContent = { readonly text: string } | { readonly agentPrompt: string } |
  { readonly call: { readonly name: string; readonly args: object } };
export type ReplyTerminal = "completed" | "incomplete" | "failed" | "eof";

export const reply = (model: string, content: ReplyContent, terminal: ReplyTerminal = "completed"): Response => {
  const id = randomUUID();
  const frames: Record<string, unknown>[] = [{ type: "response.created", response: { id, model } }];
  if (!("text" in content)) {
    const call = "agentPrompt" in content ? { name: "Agent", id: "call_dry_agent",
      args: { subagent_type: "redirect_probe", description: "Run redirect probe", prompt: content.agentPrompt } }
      : { ...content.call, id: "call_dry_tool" };
    const args = JSON.stringify(call.args);
    const item = { type: "function_call", id, call_id: call.id, name: call.name };
    frames.push(
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: id, output_index: 0, delta: args },
      { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: args } },
    );
  } else {
    const item = { type: "message", id, role: "assistant" };
    frames.push(
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_text.delta", item_id: id, output_index: 0, delta: content.text },
      { type: "response.output_item.done", output_index: 0, item },
    );
  }
  if (terminal !== "eof") {
    frames.push({ type: `response.${terminal}`, response: { id, status: terminal, usage: { input_tokens: 1, output_tokens: 1 } } });
  }
  return new Response(frames.map(frame => `event: ${String(frame["type"])}\ndata: ${JSON.stringify(frame)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
};
