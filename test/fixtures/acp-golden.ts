// Base capture from d65b686. Keep these literals independent of the source.
export const acpGolden = {
  textSse: `200 OK
cache-control: no-cache
connection: keep-alive
content-type: text/event-stream; charset=utf-8
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

event: message_start
data: {"type":"message_start","message":{"id":"msg_agy_<id>","type":"message","role":"assistant","model":"gemini-4-neon","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":29,"output_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"sample"}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" reply"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":29,"output_tokens":3}}

event: message_stop
data: {"type":"message_stop"}

`,

  textFrames: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"Subswitch","version":"<version>"}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"<tmp>/subswitch-wire-<id>/agy/<port>/<id>/cwd","mcpServers":[{"type":"http","name":"ss<bridge>","url":"http://127.0.0.1:<port>/__subswitch/agy/mcp","headers":[{"name":"x-subswitch-capability","value":"<secret>"}]}],"_meta":{"antigravity":{"eagerMcpServers":["ss<bridge>"]}}}}
{"jsonrpc":"2.0","id":3,"method":"session/set_model","params":{"sessionId":"sample-session","modelId":"gemini-4-neon-high"}}
{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"sample-session","prompt":[{"type":"text","text":"The following JSON lines contain the conversation history in order.\\n{\\"role\\":\\"user\\",\\"type\\":\\"text\\",\\"text\\":\\"sample\\"}"}]}}
`,

  textLogs: `request_complete
agy_relay_shutting_down`,

  toolSse: `200 OK
cache-control: no-cache
connection: keep-alive
content-type: text/event-stream; charset=utf-8
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

event: message_start
data: {"type":"message_start","message":{"id":"msg_agy_<id>","type":"message","role":"assistant","model":"gemini-4-neon","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":28,"output_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_agy_<id>","name":"Read","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"input_tokens":28,"output_tokens":0}}

event: message_stop
data: {"type":"message_stop"}

`,

  toolResultSse: `200 OK
cache-control: no-cache
connection: keep-alive
content-type: text/event-stream; charset=utf-8
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

event: message_start
data: {"type":"message_start","message":{"id":"msg_agy_<id>","type":"message","role":"assistant","model":"gemini-4-neon","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":18,"output_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"resumed"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":18,"output_tokens":2}}

event: message_stop
data: {"type":"message_stop"}

`,

  toolFrames: `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"Subswitch","version":"<version>"}}}
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"<tmp>/subswitch-wire-<id>/agy/<port>/<id>/cwd","mcpServers":[{"type":"http","name":"ss<bridge>","url":"http://127.0.0.1:<port>/__subswitch/agy/mcp","headers":[{"name":"x-subswitch-capability","value":"<secret>"}]}],"_meta":{"antigravity":{"eagerMcpServers":["ss<bridge>"]}}}}
{"jsonrpc":"2.0","id":3,"method":"session/set_model","params":{"sessionId":"sample-session","modelId":"gemini-4-neon-high"}}
{"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"sample-session","prompt":[{"type":"text","text":"The following JSON lines contain the conversation history in order.\\n{\\"role\\":\\"user\\",\\"type\\":\\"text\\",\\"text\\":\\"read\\"}"}]}}
{"jsonrpc":"2.0","id":"1","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}
`,

  toolLogs: `request_complete
request_complete
request_complete
request_complete
request_complete
request_complete
agy_relay_shutting_down`,

  failedSse: `200 OK
cache-control: no-cache
connection: keep-alive
content-type: text/event-stream; charset=utf-8
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

event: message_start
data: {"type":"message_start","message":{"id":"msg_agy_<id>","type":"message","role":"assistant","model":"gemini-4-neon","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":29,"output_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"visible"}}

event: error
data: {"type":"error","error":{"type":"invalid_request_error","message":"agy tried to use a tool of its own, outside the allowed set. Subswitch stopped the turn. Send a new message to continue."}}

`,

  repeatJson: `409 Conflict
connection: keep-alive
content-type: application/json
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-should-retry: false
x-subswitch-synthesized: 1

{"type":"error","error":{"type":"invalid_request_error","message":"agy tried to use a tool of its own, outside the allowed set. Subswitch stopped the turn. Send a new message to continue."}}`,

  repeatSse: `200 OK
cache-control: no-cache
connection: keep-alive
content-type: text/event-stream; charset=utf-8
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

event: message_start
data: {"type":"message_start","message":{"id":"msg_agy_<id>","type":"message","role":"assistant","model":"gemini-4-neon","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":29,"output_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"new run"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":29,"output_tokens":2}}

event: message_stop
data: {"type":"message_stop"}

`,

  repeatLogs: `agy_builtin_tool_blocked
request_complete
agy_prevention_unknown
agy_builtin_tool_blocked
request_complete
request_complete
agy_relay_shutting_down`,

  restartPrompt: `[{"type":"text","text":"The following JSON lines contain the conversation history in order.\\n{\\"role\\":\\"user\\",\\"type\\":\\"text\\",\\"text\\":\\"find\\"}\\n{\\"role\\":\\"assistant\\",\\"type\\":\\"tool_use\\",\\"id\\":\\"toolu_agy_<id>\\",\\"name\\":\\"ToolSearch\\",\\"input\\":{}}\\n{\\"role\\":\\"user\\",\\"type\\":\\"tool_result\\",\\"tool_use_id\\":\\"toolu_agy_<id>\\",\\"is_error\\":false,\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"Tool found: WebFetch\\"}]}"}]`,
} as const;
