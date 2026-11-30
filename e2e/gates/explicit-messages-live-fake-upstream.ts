import { isPlainObject } from "../../src/plain-object.js";
import { objectFromJson } from "./live-check-shared.js";

export type DryScenario = "turn" | "refusal" | "unauthorized" | "refresh" | "cap" | "shape" |
  "wrong-path" | "wrong-value" | "oversize-result" | "extra-prompt-text" | "missing-later-system" |
  "oversize-user" | "oversize-system" | "oversize-output" | "relay-auth" | "repeat-after-refusal";

interface FakeUpstream {
  readonly access: string;
  readonly model: string;
  readonly path: string;
  readonly answer: string;
  readonly scenario: DryScenario;
}

export const fakeMessages = (fake: FakeUpstream): typeof fetch => async (_input, init) => {
  const headers = new Headers(init?.headers);
  const body = objectFromJson(init?.body);
  if (headers.get("authorization") !== `Bearer ${fake.access}` || headers.get("anthropic-version") !== "2023-06-01" ||
    body?.["model"] !== fake.model || !Array.isArray(body["messages"])) return new Response(null, { status: 500 });

  if (fake.scenario === "refusal" || fake.scenario === "repeat-after-refusal" || fake.scenario === "unauthorized") {
    const refusal = fake.scenario !== "unauthorized";
    return Response.json({ type: "error", error: { type: refusal ? "invalid_request_error" : "authentication_error",
      message: "Fabricated upstream refusal." } }, { status: refusal ? 400 : 401 });
  }

  const continuation = body["messages"].some(message => isPlainObject(message) && Array.isArray(message["content"]) &&
    message["content"].some(block => isPlainObject(block) && block["type"] === "tool_result"));
  const events = [
    { type: "message_start", message: { type: "message", id: "msg_probe", role: "assistant", model: fake.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: continuation ? { type: "text", text: "" }
      : { type: "tool_use", id: "toolu_probe", name: "Read", input: {} } },
    { type: "content_block_delta", index: 0, delta: continuation ? { type: "text_delta", text: fake.answer }
      : { type: "input_json_delta", partial_json: JSON.stringify({ file_path: fake.path }) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: continuation ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
};
