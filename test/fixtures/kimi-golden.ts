export const GOLDEN_MODEL = "k3.1-pro";
export const GOLDEN_EVENT_BYTES = 1024;
export const GOLDEN_CONVERSATION = "fixture-conversation";
export const GOLDEN_TOOL = {
  type: "tool_use", id: "toolu_kimi_golden", name: "Read", input: { path: "fixture.txt" },
} as const;

const sse = (event: { readonly type: string } & Readonly<Record<string, unknown>>): string =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

// Each fault follows a closed thinking block and tool call. It must not commit their replay.
const upstreamPrefix = [
  { type: "message_start", message: { id: "msg_kimi_golden", model: "kimi-upstream", usage: { input_tokens: 12, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "FAKE-KIMI-THOUGHT" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "FAKE-KIMI-SIGNATURE" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Read café" } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { ...GOLDEN_TOOL, input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":"fixture.txt"}' } },
  { type: "content_block_stop", index: 2 },
].map(sse).join("");

const upstreamStop = sse({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } }) +
  sse({ type: "message_stop" });

// Capture from the relay and translator. These strings retain the exact UTF-8 body bytes.
const wirePrefix =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_kimi_golden","type":"message","role":"assistant","model":"k3.1-pro","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":12,"output_tokens":1}}}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Read café"}}\n\n' +
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n' +
  'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_kimi_golden","name":"Read","input":{}}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"fixture.txt\\"}"}}\n\n' +
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n';

const requestComplete = ["info", "request_complete", {
  path: "/v1/messages", route: "kimi:messages:k3.1-pro", model: "k3.1-pro", bodyMode: "buffered", status: 200,
}] as const;
const noReplay = { warnings: [], logs: [requestComplete], writes: [] } as const;

export const kimiGolden = [
  {
    name: "thinking and tool call",
    upstream: upstreamPrefix + sse({ type: "fixture_unknown_event" }) + upstreamStop,
    wire: wirePrefix +
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":30}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    warnings: ["unknown_event"],
    logs: [["warn", "kimi_translate_warning", { model: "k3.1-pro", errorCode: "unknown_event" }], requestComplete],
    writes: [["fixture-conversation|toolu_kimi_golden", [
      { type: "thinking", thinking: "FAKE-KIMI-THOUGHT", signature: "FAKE-KIMI-SIGNATURE" },
    ]]],
  },
  {
    name: "malformed line",
    upstream: upstreamPrefix + "event: ping\ndata: {not json\n\n" + upstreamStop,
    wire: wirePrefix + 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Kimi stream contained data that is not JSON"}}\n\n',
    ...noReplay,
  },
  {
    name: "event byte limit",
    // This complete event fits in 1024 characters but its payload exceeds 1024 UTF-8 bytes.
    upstream: upstreamPrefix + sse({ type: "ping", detail: "é".repeat(600) }) + upstreamStop,
    wire: wirePrefix + 'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Kimi stream exceeded the event byte limit"}}\n\n',
    ...noReplay,
  },
  {
    name: "upstream error event",
    upstream: upstreamPrefix + sse({ type: "error", error: { type: "rate_limit_error", message: "FAKE-KIMI-UPSTREAM-DETAIL" } }) + upstreamStop,
    wire: wirePrefix + 'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"Kimi refused the request because of a rate limit. Retry later."}}\n\n',
    ...noReplay,
  },
] as const;
