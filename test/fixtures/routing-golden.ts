// Base capture from d65b686. Keep these literals independent of the source.
export const routingGolden = {
  banner: `subswitch ready — http://127.0.0.1:<port>
  codex     9 models  → 127.0.0.1
  together  6 models  → 127.0.0.1
  kimi      4 models  (auto)
  gemini    0 models  (removed)
  cursor    4 models  → Cursor CLI
  zai       3 models  (not turned on)
  agy       12 models  → agy CLI
  ollama    0 models  (not turned on)
  run \`subswitch doctor\` to verify setup

`,

  routingTable: `composer: {"kind":"resolved","target":{"id":"composer-2.5","provider":"cursor"}}
cursor:composer: {"kind":"resolved","target":{"id":"composer-2.5","provider":"cursor"}}
cursor:composer-2.5: {"kind":"resolved","target":{"id":"composer-2.5","provider":"cursor"}}
cursor:sample: {"kind":"resolved","target":{"id":"composer-2.5","provider":"cursor"}}
cursor:unlisted: {"kind":"resolved","target":{"id":"unlisted","provider":"cursor"}}
neon: {"kind":"resolved","target":{"id":"gemini-4-neon","provider":"gemini","family":"neon"}}
agy:neon: {"kind":"resolved","target":{"id":"gemini-4-neon","provider":"agy"}}
agy:gemini-4-neon-high: {"kind":"resolved","target":{"id":"gemini-4-neon-high","provider":"agy"}}
agy:sample: {"kind":"invalid_qualified","provider":"agy"}
agy:unlisted: {"kind":"invalid_qualified","provider":"agy"}
sample: {"kind":"unresolved"}
agy:gemini-4-hydrogen-low: {"kind":"resolved","target":{"id":"gemini-4-hydrogen-low","provider":"agy"}}
agy:gemini-4-hydrogen-medium: {"kind":"resolved","target":{"id":"gemini-4-hydrogen-medium","provider":"agy"}}
agy:gemini-4-hydrogen-high: {"kind":"resolved","target":{"id":"gemini-4-hydrogen-high","provider":"agy"}}
agy:gemini-4-hydrogen-xhigh: {"kind":"resolved","target":{"id":"gemini-4-hydrogen-xhigh","provider":"agy"}}
agy:gemini-4-neon-xhigh: {"kind":"resolved","target":{"id":"gemini-4-neon-xhigh","provider":"agy"}}
agy:gemini-4-carbon-low: {"kind":"resolved","target":{"id":"gemini-4-carbon-low","provider":"agy"}}
agy:gemini-4-carbon-medium: {"kind":"resolved","target":{"id":"gemini-4-carbon-medium","provider":"agy"}}
agy:gemini-4-carbon-high: {"kind":"resolved","target":{"id":"gemini-4-carbon-high","provider":"agy"}}
agy:gemini-4-hydrogen: {"kind":"resolved","target":{"id":"gemini-4-hydrogen","provider":"agy"}}
agy:gemini-4-neon: {"kind":"resolved","target":{"id":"gemini-4-neon","provider":"agy"}}
agy:gemini-4-carbon: {"kind":"resolved","target":{"id":"gemini-4-carbon","provider":"agy"}}
agy:hydrogen: {"kind":"resolved","target":{"id":"gemini-4-hydrogen","provider":"agy"}}
agy:carbon: {"kind":"resolved","target":{"id":"gemini-4-carbon","provider":"agy"}}
grok: {"kind":"resolved","target":{"id":"grok-4.7","provider":"cursor"}}
cursor:grok: {"kind":"resolved","target":{"id":"grok-4.7","provider":"cursor"}}`,

  modelsText: `subswitch models
  astra                →  gpt-6.3-astra                         codex     gen:6.3  enabled  (derived)
  sol                  →  gpt-6.2-sol                           codex     gen:6.2  enabled  (derived)
  terra                →  gpt-6.1-terra                         codex     gen:6.1  enabled  (derived)
  luna                 →  gpt-6-luna                            codex     gen:6    enabled  (derived)
  qwen3.8-flash        →  Qwen/Qwen3.8-Flash                    together  gen:1    enabled  (derived)
  deepseek-v4-pro      →  deepseek-ai/DeepSeek-V4-Pro-0813      together  gen:1    enabled  (derived)
  deepseek-v4.1-flash  →  deepseek-ai/DeepSeek-V4.1-Flash-1017  together  gen:1    enabled  (derived)
  glm-5.3              →  zai-org/GLM-5.3                       together  gen:1    enabled  (derived)
  glm-5.3-flash        →  zai-org/GLM-5.3-Flash                 together  gen:1    enabled  (derived)
  kimi                 →  k3.1-pro                              kimi      gen:3.1  enabled  (derived)
  kimi-highspeed       →  k3.1-pro-highspeed                    kimi      gen:3.1  enabled  (derived)
  hydrogen             →  gemini-4-hydrogen                     gemini    gen:4    removed  (derived)
  neon                 →  gemini-4-neon                         gemini    gen:4    removed  (derived)
  carbon               →  gemini-4-carbon                       gemini    gen:4    removed  (derived)
  zai:glm              →  zai:glm-5.4                           zai       gen:5.4  enabled  (derived)
  zai:glm-flash        →  zai:glm-5.3-flash                     zai       gen:5.3  enabled  (derived)
                       →  gpt-6.2-astra                         codex     gen:6.2  enabled  (direct)
                       →  gpt-6.1-sol                           codex     gen:6.1  enabled  (direct)
                       →  gpt-6-astra                           codex     gen:6    enabled  (direct)
                       →  gpt-6-sol                             codex     gen:6    enabled  (direct)
                       →  gpt-5.6-luna                          codex     gen:5.6  enabled  (direct)
                       →  moonshotai/Kimi-K3.1-Pro              together  gen:1    enabled  (direct)
                       →  kimi-for-coding                       kimi      gen:     enabled  (direct)
                       →  kimi-for-coding-highspeed             kimi      gen:     enabled  (direct)
                       →  gemini-4-hydrogen-low                 gemini    gen:     removed  (direct)
                       →  gemini-4-hydrogen-medium              gemini    gen:     removed  (direct)
                       →  gemini-4-hydrogen-high                gemini    gen:     removed  (direct)
                       →  gemini-4-hydrogen-xhigh               gemini    gen:     removed  (direct)
                       →  gemini-4-neon-high                    gemini    gen:     removed  (direct)
                       →  gemini-4-neon-xhigh                   gemini    gen:     removed  (direct)
                       →  gemini-4-carbon-low                   gemini    gen:     removed  (direct)
                       →  gemini-4-carbon-medium                gemini    gen:     removed  (direct)
                       →  gemini-4-carbon-high                  gemini    gen:     removed  (direct)
                       →  zai:glm-5.3                           zai       gen:5.3  enabled  (direct)
                       →  agy:gemini-4-hydrogen-low             agy       gen:     enabled  (direct)
                       →  agy:gemini-4-hydrogen-medium          agy       gen:     enabled  (direct)
                       →  agy:gemini-4-hydrogen-high            agy       gen:     enabled  (direct)
                       →  agy:gemini-4-hydrogen-xhigh           agy       gen:     enabled  (direct)
                       →  agy:gemini-4-neon-high                agy       gen:     enabled  (direct)
                       →  agy:gemini-4-neon-xhigh               agy       gen:     enabled  (direct)
                       →  agy:gemini-4-carbon-low               agy       gen:     enabled  (direct)
                       →  agy:gemini-4-carbon-medium            agy       gen:     enabled  (direct)
                       →  agy:gemini-4-carbon-high              agy       gen:     enabled  (direct)
                       →  agy:gemini-4-hydrogen                 agy       gen:4    enabled  (direct)
                       →  agy:gemini-4-neon                     agy       gen:4    enabled  (direct)
                       →  agy:gemini-4-carbon                   agy       gen:4    enabled  (direct)
  agy       12 models  → agy CLI
  cursor:<model-id>  →  base pool only; base pool: cursor:composer-2.5
  together:<model-id>  →  any Together AI model (pass-through; output cap 16384 tokens)
`,

  modelsLegacy: `{
  "providers": [
    {"id":"cursor","displayName":"Cursor CLI","routing":"registry"},
    {"id":"agy","displayName":"agy","routing":"registry","state":"on","modelCount":12}
  ],
  "models": [
    {"provider":"agy","id":"gemini-4-hydrogen-low","aliases":[],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-hydrogen-medium","aliases":[],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-hydrogen-high","aliases":[],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-hydrogen-xhigh","aliases":[],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-neon-high","aliases":[],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-neon-xhigh","aliases":[],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-carbon-low","aliases":[],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-carbon-medium","aliases":[],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-carbon-high","aliases":[],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-hydrogen","aliases":[],"gen":[4],"reasoningEfforts":["low","medium","high","xhigh"],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-neon","aliases":[],"gen":[4],"reasoningEfforts":["high","xhigh"],"routable":true,"preview":false,"retired":false,"source":"registry"},
    {"provider":"agy","id":"gemini-4-carbon","aliases":[],"gen":[4],"reasoningEfforts":["low","medium","high"],"routable":true,"preview":false,"retired":false,"source":"registry"}
  ],
  "kind": "models",
  "schemaVersion": 1,
  "subswitchVersion": "<version>",
  "name": "subswitch",
  "fallbackProvider": "anthropic",
  "configPath": "<tmp>/subswitch-cli-child-<id>/subswitch-test-config.json",
  "configFileFound": true,
  "modelRedirects": [],
  "cursor": {"qualifier":"cursor:","active":true,"allowPaidModels":false,"basePool":["composer-2.5","composer-2.5-fast","grok-4.7-high","grok-4.7-low","grok-4.7-medium","grok-4.7-xhigh","grok-4.7-low-fast","grok-4.7-medium-fast","grok-4.7-high-fast","grok-4.7-xhigh-fast","cursor-grok-4.6-high","cursor-grok-4.6-low","cursor-grok-4.6-medium","cursor-grok-4.6-xhigh","cursor-grok-4.6-low-fast","cursor-grok-4.6-medium-fast","cursor-grok-4.6-high-fast","cursor-grok-4.6-xhigh-fast","cursor-grok-4.5-high","cursor-grok-4.5-low","cursor-grok-4.5-medium","cursor-grok-4.5-low-fast","cursor-grok-4.5-medium-fast","cursor-grok-4.5-high-fast"]}
}`,

  modelsDiscovery: `{"kind":"models","schemaVersion":3,"client":"claude-code","providers":[{"id":"codex","products":["chatgpt-codex"],"protocols":["responses"],"compatibility":"existing-translators"},{"id":"claude","products":["claude-code"],"protocols":["messages"],"compatibility":"existing-translators"}],"models":{"codex":["gpt-6.3-astra","gpt-6.2-sol","gpt-6.2-astra","gpt-6.1-terra","gpt-6.1-sol","gpt-6-astra","gpt-6-sol","gpt-6-luna","gpt-5.6-sol","gpt-5.6-terra","gpt-5.6-luna","gpt-5.5"],"claude":["claude-fable-5-2","claude-sonnet-5-5","claude-haiku-5-5","claude-sonnet-5","claude-opus-5","claude-opus-5-5","claude-fable-5","claude-fable-5-1"]},"profiles":[],"routes":[],"lifecycle":{"nativeCertification":"unverified","explicit":"run-action","interactiveBoundary":"one-native-invocation"}}
`,

  modelsPicker: `{
  "providers": [
    {"id":"cursor","qualifier":"cursor:","enabled":true,"allowPaidModels":false},
    {"id":"agy","qualifier":"agy:","enabled":true,"state":"on","modelCount":12}
  ],
  "families": [
    {"provider":"agy","family":null,"bareName":null,"routedName":"agy:gemini-4-hydrogen-low","modelLine":"agy:gemini-4-hydrogen-low","resolvedId":"gemini-4-hydrogen-low","efforts":[],"defaultEffort":null,"contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":false,"billing":"unknown"},
    {"provider":"agy","family":null,"bareName":null,"routedName":"agy:gemini-4-hydrogen-medium","modelLine":"agy:gemini-4-hydrogen-medium","resolvedId":"gemini-4-hydrogen-medium","efforts":[],"defaultEffort":null,"contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":false,"billing":"unknown"},
    {"provider":"agy","family":null,"bareName":null,"routedName":"agy:gemini-4-hydrogen-high","modelLine":"agy:gemini-4-hydrogen-high","resolvedId":"gemini-4-hydrogen-high","efforts":[],"defaultEffort":null,"contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":false,"billing":"unknown"},
    {"provider":"agy","family":null,"bareName":null,"routedName":"agy:gemini-4-hydrogen-xhigh","modelLine":"agy:gemini-4-hydrogen-xhigh","resolvedId":"gemini-4-hydrogen-xhigh","efforts":[],"defaultEffort":null,"contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":false,"billing":"unknown"},
    {"provider":"agy","family":null,"bareName":null,"routedName":"agy:gemini-4-neon-high","modelLine":"agy:gemini-4-neon-high","resolvedId":"gemini-4-neon-high","efforts":[],"defaultEffort":null,"contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":false,"billing":"unknown"},
    {"provider":"agy","family":null,"bareName":null,"routedName":"agy:gemini-4-neon-xhigh","modelLine":"agy:gemini-4-neon-xhigh","resolvedId":"gemini-4-neon-xhigh","efforts":[],"defaultEffort":null,"contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":false,"billing":"unknown"},
    {"provider":"agy","family":null,"bareName":null,"routedName":"agy:gemini-4-carbon-low","modelLine":"agy:gemini-4-carbon-low","resolvedId":"gemini-4-carbon-low","efforts":[],"defaultEffort":null,"contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":false,"billing":"unknown"},
    {"provider":"agy","family":null,"bareName":null,"routedName":"agy:gemini-4-carbon-medium","modelLine":"agy:gemini-4-carbon-medium","resolvedId":"gemini-4-carbon-medium","efforts":[],"defaultEffort":null,"contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":false,"billing":"unknown"},
    {"provider":"agy","family":null,"bareName":null,"routedName":"agy:gemini-4-carbon-high","modelLine":"agy:gemini-4-carbon-high","resolvedId":"gemini-4-carbon-high","efforts":[],"defaultEffort":null,"contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":false,"billing":"unknown"},
    {"provider":"agy","family":"hydrogen","bareName":null,"routedName":"agy:hydrogen","modelLine":"agy:hydrogen","resolvedId":"gemini-4-hydrogen","efforts":["low","medium","high","xhigh"],"defaultEffort":"high","contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":true,"billing":"unknown"},
    {"provider":"agy","family":"neon","bareName":null,"routedName":"agy:neon","modelLine":"agy:neon","resolvedId":"gemini-4-neon","efforts":["high","xhigh"],"defaultEffort":"high","contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":true,"billing":"unknown"},
    {"provider":"agy","family":"carbon","bareName":null,"routedName":"agy:carbon","modelLine":"agy:carbon","resolvedId":"gemini-4-carbon","efforts":["low","medium","high"],"defaultEffort":"high","contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":true,"billing":"unknown"},
    {"provider":"cursor","family":"composer","bareName":"composer","routedName":"cursor:composer","modelLine":"composer","resolvedId":"composer-2.5","efforts":[],"defaultEffort":null,"contextWindow":200000,"aliases":[{"name":"sample","source":"config"},{"name":"composer","source":"derived"}],"routable":true,"retired":false,"picker":true,"billing":"included"},
    {"provider":"cursor","family":"grok","bareName":"grok","routedName":"cursor:grok","modelLine":"grok","resolvedId":"grok-4.7","efforts":["low","medium","high","xhigh"],"defaultEffort":"high","contextWindow":256000,"aliases":[{"name":"grok","source":"derived"}],"routable":true,"retired":false,"picker":true,"billing":"included"},
    {"provider":"cursor","family":"opus","bareName":null,"routedName":"cursor:opus","modelLine":"cursor:opus","resolvedId":"claude-opus-5-5","efforts":["low","medium","high","xhigh","max"],"defaultEffort":"high","contextWindow":300000,"aliases":[],"routable":false,"retired":false,"picker":false,"billing":"paid"},
    {"provider":"cursor","family":"sonnet","bareName":null,"routedName":"cursor:sonnet","modelLine":"cursor:sonnet","resolvedId":"claude-sonnet-5-5","efforts":["low","medium","high","xhigh","max"],"defaultEffort":"high","contextWindow":200000,"aliases":[],"routable":false,"retired":false,"picker":false,"billing":"paid"},
    {"provider":"cursor","family":"fable","bareName":null,"routedName":"cursor:fable","modelLine":"cursor:fable","resolvedId":"claude-fable-5-2","efforts":["low","medium","high","xhigh","max"],"defaultEffort":"high","contextWindow":300000,"aliases":[],"routable":false,"retired":false,"picker":false,"billing":"paid"},
    {"provider":"cursor","family":"haiku","bareName":null,"routedName":"cursor:haiku","modelLine":"cursor:haiku","resolvedId":"claude-haiku-5-5","efforts":["low","medium","high","xhigh","max"],"defaultEffort":"high","contextWindow":300000,"aliases":[],"routable":false,"retired":false,"picker":false,"billing":"paid"},
    {"provider":"cursor","family":"astra","bareName":null,"routedName":"cursor:astra","modelLine":"cursor:astra","resolvedId":"gpt-6.3-astra","efforts":["low","medium","high","xhigh","max"],"defaultEffort":"high","contextWindow":272000,"aliases":[],"routable":false,"retired":false,"picker":false,"billing":"paid"},
    {"provider":"cursor","family":"carbon","bareName":null,"routedName":"cursor:carbon","modelLine":"cursor:carbon","resolvedId":"gemini-4-carbon","efforts":["low","medium","high"],"defaultEffort":"high","contextWindow":200000,"aliases":[],"routable":false,"retired":false,"picker":false,"billing":"paid"},
    {"provider":"cursor","family":"neon","bareName":null,"routedName":"cursor:neon","modelLine":"cursor:neon","resolvedId":"gemini-4-neon","efforts":["low","medium","high","xhigh"],"defaultEffort":"high","contextWindow":200000,"aliases":[],"routable":false,"retired":false,"picker":false,"billing":"paid"}
  ],
  "kind": "models",
  "schemaVersion": 4,
  "subswitchVersion": "<version>",
  "client": "claude-code",
  "danglingAliases": []
}`,

  doctorJsonOn: `{"id":"cursor","enabled":true,"state":"unknown","expiresAt":null,"renewable":false}
{"id":"agy","enabled":true,"state":"not_checked","expiresAt":null,"renewable":false}`,

  doctorOff: `1
  cursor auth:        not turned on (add a "providers.cursor" block to the user configuration or to a file selected with SUBSWITCH_CONFIG)
  agy auth:           not turned on (run \`subswitch login agy\`)`,

  doctorJsonOff: `{"id":"cursor","enabled":false,"state":"unknown","expiresAt":null,"renewable":false}
{"id":"agy","enabled":false,"state":"not_checked","expiresAt":null,"renewable":false}`,

  doctorReady: `1
  cursor.binary:      "/fixture/bin/cursor-agent"
  cursor version:     <version>
  cursor sign-in:     signed in
  cursor paid models: disabled (1 base pool available) — providers.cursor.allowPaidModels
  agy.binary:         "/mock/bin/agy"
  agy layout:         native
  agy version:        <version>
  agy sign-in:        not checked
  agy start self-check: OK (local checks only)
  agy data flow:      prompts go to Google through agy
  agy terms:          https://antigravity.google/terms
  agy tool prevention: live check not done
                      A. Built-ins with a permission request: unknown
                      B. Built-ins without a permission request: unknown
                      C. Built-ins approved by user rules: unknown
                      D. Reads and writes in the workspace: unknown
                      E. Tools of user MCP servers: unknown
                      F. Relay bridge tools: unknown
                      G. Client-side ACP methods: unknown`,

  cursorPaid: `400 Bad Request
connection: keep-alive
content-type: application/json
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-should-retry: false
x-subswitch-synthesized: 1

{"type":"error","error":{"type":"invalid_request_error","message":"This model is not in the Cursor base pool. To use paid models, set providers.cursor.allowPaidModels to true."}}`,

  cursorBadId: `400 Bad Request
connection: keep-alive
content-type: application/json
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-should-retry: false
x-subswitch-synthesized: 1

{"type":"error","error":{"type":"invalid_request_error","message":"Subswitch has no verified billing for this Cursor model."}}`,

  agyOff: `400 Bad Request
connection: keep-alive
content-type: application/json
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

{"type":"error","error":{"type":"invalid_request_error","message":"agy is not turned on. Run \`subswitch login agy\`."}}`,

  agyBadId: `400 Bad Request
connection: keep-alive
content-type: application/json
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-should-retry: false
x-subswitch-synthesized: 1

{"type":"error","error":{"type":"invalid_request_error","message":"The agy: qualifier must name a listed agy model ID."}}`,

  cursorTextSse: `200 OK
cache-control: no-cache
connection: keep-alive
content-type: text/event-stream; charset=utf-8
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

event: message_start
data: {"type":"message_start","message":{"id":"msg_cursor_<id>","type":"message","role":"assistant","model":"composer-2.5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"sample reply"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":17,"output_tokens":11,"cache_read_input_tokens":23,"cache_creation_input_tokens":7}}

event: message_stop
data: {"type":"message_stop"}

`,

  cursorToolSse: `200 OK
cache-control: no-cache
connection: keep-alive
content-type: text/event-stream; charset=utf-8
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

event: message_start
data: {"type":"message_start","message":{"id":"msg_cursor_<id>","type":"message","role":"assistant","model":"composer-2.5","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":0,"output_tokens":0}}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_<id>","name":"alpha","input":{}}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"name\\":\\"alpha\\"}"}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":4}}

event: message_stop
data: {"type":"message_stop"}

`,

  cursorRestart: `The following JSON lines contain the conversation history in order.
{"role":"user","type":"text","text":"find"}
{"role":"assistant","type":"tool_use","id":"toolu_<id>","name":"ToolSearch","input":{"name":"ToolSearch"}}
{"role":"user","type":"tool_result","tool_use_id":"toolu_<id>","content":[{"type":"text","text":"Tool found: WebFetch"}]}
{"role":"system","type":"text","text":"after search"}`,
} as const;
