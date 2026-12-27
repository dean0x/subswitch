// Base capture from d65b686. Keep these literals independent of the source.
export const routingGolden = {
  banner: `subswitch ready — http://127.0.0.1:<port>
  cursor  0 models  (removed)
  agy  12 models  → agy CLI
  run \`subswitch doctor\` to verify setup

`,

  routingTable: `composer: {"kind":"resolved","target":{"provider":"cursor","id":"composer"}}
cursor:composer: {"kind":"resolved","target":{"provider":"cursor","id":"composer"}}
cursor:composer-2.5: {"kind":"resolved","target":{"provider":"cursor","id":"composer-2.5"}}
cursor:sample: {"kind":"resolved","target":{"provider":"cursor","id":"sample"}}
cursor:unlisted: {"kind":"resolved","target":{"provider":"cursor","id":"unlisted"}}
neon: {"kind":"resolved","target":{"id":"gemini-4-neon","provider":"gemini","family":"neon"}}
agy:neon: {"kind":"resolved","target":{"id":"gemini-4-neon","provider":"agy"}}
agy:gemini-4-neon-high: {"kind":"resolved","target":{"id":"gemini-4-neon-high","provider":"agy"}}
agy:sample: {"kind":"invalid_qualified","provider":"agy"}
agy:unlisted: {"kind":"invalid_qualified","provider":"agy"}
sample: {"kind":"unresolved"}
grok: {"kind":"resolved","target":{"provider":"grok","id":"grok-4.7"}}
cursor:grok-4.7-high: {"kind":"resolved","target":{"provider":"grok","id":"grok-4.7"}}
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
agy:carbon: {"kind":"resolved","target":{"id":"gemini-4-carbon","provider":"agy"}}`,

  modelsText: `subswitch models
  →  agy:gemini-4-hydrogen-low  agy  gen:  enabled  (direct)
  →  agy:gemini-4-hydrogen-medium  agy  gen:  enabled  (direct)
  →  agy:gemini-4-hydrogen-high  agy  gen:  enabled  (direct)
  →  agy:gemini-4-hydrogen-xhigh  agy  gen:  enabled  (direct)
  →  agy:gemini-4-neon-high  agy  gen:  enabled  (direct)
  →  agy:gemini-4-neon-xhigh  agy  gen:  enabled  (direct)
  →  agy:gemini-4-carbon-low  agy  gen:  enabled  (direct)
  →  agy:gemini-4-carbon-medium  agy  gen:  enabled  (direct)
  →  agy:gemini-4-carbon-high  agy  gen:  enabled  (direct)
  →  agy:gemini-4-hydrogen  agy  gen:4  enabled  (direct)
  →  agy:gemini-4-neon  agy  gen:4  enabled  (direct)
  →  agy:gemini-4-carbon  agy  gen:4  enabled  (direct)
  agy  12 models  → agy CLI
  cursor:<model-id>  →  removed
  Devin families. Subswitch does not know what the account offers.
  devin:swe
  devin:fable
  devin:opus
  devin:sonnet
  devin:gemini
  devin:gpt
  devin:claude
  Grok models. Subswitch does not know what the account offers.
  grok:grok-4.7
  grok:grok-4.6
  grok:grok-4.5
`,

  modelsLegacy: `{
  "providers": [
    {"id":"cursor","displayName":"Cursor CLI","routing":"registry","state":"removed"},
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
  "devin": {"qualifier":"devin:","state":"on","modelCount":7,"families":["swe","fable","opus","sonnet","gemini","gpt","claude"]},
  "grok": {"qualifier":"grok:","state":"on","modelCount":3,"families":["grok-4.7","grok-4.6","grok-4.5"]}
}`,

  modelsDiscovery: `{
  "providers": [],
  "models": {},
  "kind": "models",
  "schemaVersion": 3,
  "client": "claude-code",
  "profiles": [],
  "routes": [],
  "lifecycle": {"nativeCertification":"unverified","explicit":"run-action","interactiveBoundary":"one-native-invocation"}
}`,

  modelsPicker: `{
  "providers": [
    {"id":"cursor","qualifier":"cursor:","enabled":false,"state":"removed"},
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
    {"provider":"agy","family":"carbon","bareName":null,"routedName":"agy:carbon","modelLine":"agy:carbon","resolvedId":"gemini-4-carbon","efforts":["low","medium","high"],"defaultEffort":"high","contextWindow":null,"aliases":[],"routable":true,"retired":false,"picker":true,"billing":"unknown"}
  ],
  "kind": "models",
  "schemaVersion": 4,
  "subswitchVersion": "<version>",
  "client": "claude-code",
  "danglingAliases": []
}`,

  doctorJsonOn: `{"id":"cursor","enabled":false,"state":"removed","expiresAt":null,"renewable":false}
{"id":"agy","enabled":true,"state":"not_checked","expiresAt":null,"renewable":false,"program":"not_found"}`,

  doctorOff: `1
  cursor auth:        removed
  cursor config:      An old \`providers.cursor\` block does nothing. You can delete it.
  agy auth:           not turned on (set \`providers.agy.enabled\` to \`true\`)`,

  doctorJsonOff: `{"id":"cursor","enabled":false,"state":"removed","expiresAt":null,"renewable":false}
{"id":"agy","enabled":false,"state":"not_checked","expiresAt":null,"renewable":false,"program":null}`,

  doctorReady: `1
  cursor auth:        removed
  cursor config:      An old \`providers.cursor\` block does nothing. You can delete it.
  agy.binary:         "/mock/bin/agy"
  agy layout:         native
  agy version:        <version>
  agy sign-in:        not checked
  agy start self-check: OK (local checks only)
  agy tool prevention: not proven for every tool class
                      A. Built-ins with a permission request: unknown
                      B. Built-ins without a permission request: unknown
                      C. Built-ins approved by user rules: unknown
                      D. Reads and writes in the workspace: unknown
                      E. Tools of user MCP servers: unknown
                      F. Relay bridge tools: unknown
                      G. Client-side ACP methods: unknown`,

  removedPaid: `400 Bad Request
connection: keep-alive
content-type: application/json
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

{"type":"error","error":{"type":"invalid_request_error","message":"This name belongs to a route that was removed. Subswitch has only Grok models here. Select \`grok:grok\`."}}`,

  removedBadId: `400 Bad Request
connection: keep-alive
content-type: application/json
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

{"type":"error","error":{"type":"invalid_request_error","message":"This name belongs to a route that was removed. Subswitch has only Grok models here. Select \`grok:grok\`."}}`,

  agyOff: `400 Bad Request
connection: keep-alive
content-type: application/json
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-subswitch-synthesized: 1

{"type":"error","error":{"type":"invalid_request_error","message":"agy is not turned on. Set \`providers.agy.enabled\` to \`true\`."}}`,

  agyBadId: `400 Bad Request
connection: keep-alive
content-type: application/json
date: <time>
keep-alive: timeout=300
transfer-encoding: chunked
x-should-retry: false
x-subswitch-synthesized: 1

{"type":"error","error":{"type":"invalid_request_error","message":"The agy: qualifier must name a listed agy model ID."}}`,

} as const;
