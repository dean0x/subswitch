# Configure Subswitch

## Configuration

Optional configuration goes in the user config or in a project `subswitch.config.json`
(gitignored). See [`subswitch.config.example.json`](../subswitch.config.example.json) for
examples and defaults. Some keys load only from the user config or an explicit file.
Without a provider block, Kimi (global), Cursor, Antigravity and Devin use auto mode for direct requests.
An empty block or `enabled: true` configures the provider explicitly. Remove the block to return to auto mode.
Ollama is off without a `providers.ollama` block. See [Ollama configuration](providers/ollama.md#ollama-local-models).
Grok Build is off without a `providers.grok` block. See [Grok Build config keys](providers/grok.md#grok-build-config-keys-and-limits).
See [Removed Gemini route](providers.md#removed-gemini-route) for old `providers.gemini` blocks.
Set `enabled: false` in the provider's block to turn it off. Older relays reject these keys and `providers.cursor.aliases`.

The config file is located by the following precedence (highest wins):

1. `SUBSWITCH_CONFIG` env var: absolute or `~`-relative path; **a missing file is a load error**.
2. Permitted settings from `subswitch.config.json` in the current directory, merged over the user fallback
3. `$XDG_CONFIG_HOME/subswitch/config.json` (default `~/.config/subswitch/config.json`), then built-in defaults.
   SubSwitch uses `XDG_CONFIG_HOME` only when it is an absolute path. A relative or empty value is ignored.

Each Subswitch config must be a regular file of at most 1 MiB. `init` checks this limit before it writes a config.
An explicit `SUBSWITCH_CONFIG` file is authoritative and is not merged with the user fallback.
Explicit config paths passed by callers of `loadConfig` also bypass the merge.
Without `--json`, `doctor` displays every loaded source, and errors identify source paths.

`accessProfiles`, `routes`, `modelRedirects`, `hints`, and the whole `providers.together`,
`providers.kimi`, `providers.gemini`, `providers.cursor`, `providers.zai`, `providers.agy`, `providers.ollama`, `providers.devin`, and `providers.grok` blocks
load only from the user configuration or an explicit file.
This rule includes each profile's `allowInsecureBaseUrl` value.
A project file that declares any of these keys fails with an error, even for an empty value.
Move those keys to the user file, or select the file with `SUBSWITCH_CONFIG`.
Use `configVersion: 2` for explicit profiles and routes.
The [Wave 1 example](../subswitch.wave1.example.json) shows their format. See [Explicit routes](#wave-1-explicit-routes).

Sign-in addresses, credential files and the `allowInsecureBaseUrl` opt-ins also load
only from the user configuration or an explicit file. These keys are
`anthropic.baseUrl`, `providers.codex.baseUrl`, `providers.codex.oauthTokenUrl`,
`providers.codex.authFile`, and `allowInsecureBaseUrl` in `anthropic` and `providers.codex`.
A project file that sets one of these or a retired sign-in key fails with an error that names the key.
Set the key in the user file, or select the file with `SUBSWITCH_CONFIG`.
The example file lists these keys, so do not copy all of it into a project file.

A project alias with a new name applies to a model of any provider.
If the provider stays the same, a project alias can also override a user alias or a built-in name.
If a project alias would change the provider of an existing name, the relay drops it at load and reload and reports `alias_rejected`.
To keep the alias, rename it, or move it to the user config.
Other project settings retain their merge behavior, except the `run-action` port.
`run-action` uses the user or explicit file's port, then the built-in default.
It does not use the project port to select an existing proxy.
Set the same port in the user file or `SUBSWITCH_CONFIG` when an action must use a custom-port proxy.

**An unrecognised key is rejected, not ignored.** Two checks run against the raw file
before it is parsed, and a hit on either is a hard load failure: subswitch prints the
offending key and exits 1 rather than starting:

1. **Keys from an older layout.** A top-level `codex` block or a `codex.models` key is
   rejected with a message naming exactly where each key moved.
2. **Unknown provider ids.** A `providers.<id>` block whose id this build does not ship
   (a typo like `providers.codexx`, or a provider from a future release) is rejected, and
   the message lists the known ids: `codex`, `together`, `kimi`, `gemini`, `cursor`, `zai`, `agy`, `ollama`, `devin`, and `grok`.
   Set `providers.cursor`, `providers.zai`, `providers.agy`, `providers.ollama`, `providers.devin` and `providers.grok` only in the user configuration or a file selected with `SUBSWITCH_CONFIG`.

This is deliberate, and the reason is the same in both cases: the config schema **strips**
keys it does not recognise instead of reporting them, so the only alternative to failing
the load is a config file that still sits on disk looking correct while the proxy runs
entirely on defaults: custom aliases gone, `baseUrl` silently back to the public
endpoint, `userAgent` back to the built-in value, and your configured provider reported as
absent. A stripping schema can never tell you what it discarded, which is why the check has
to run on the raw file first and why a refusal to start is the better failure.

### Wave 1 explicit routes

Version 2 access profiles, action-scoped failover, recovery behavior, configuration examples
and current evidence gates are described in [the Wave 1 notes](../e2e/gates/wave1.md).
Explicit routes use Claude and Codex subscription sign-ins only.
Each profile uses `native-oauth` and `billing: "subscription"`. Explicit routes do not support provider keys or paid fallback.
Fallback between subscription profiles remains available. A Codex HTTP 429 with `usage_limit_reached` counts as a quota limit.
See the [evidence manifest](../e2e/gates/wave1-evidence.json) for past runs.

A single-target explicit Claude route to `https://api.anthropic.com` can accept
complete native Messages history from before proxy startup, after a restart, or after
cache eviction. Signed blocks reach Anthropic unchanged for validation. An active
cold import reserves its signatures until that attempt completes or releases them.
Emitted signatures retain their provenance through a failed or cancelled response.
SubSwitch records signature ownership only for first-party destinations that validate signatures.
Other destinations get no ownership claim, so replay from another scope fails with 409.
Claude subscription routes with custom endpoints retain exact same-scope continuation after a successful response.
Cross-scope replay returns 409 without an upstream request.
This does not restore translated continuation handles or import signed history into
fallback routes.

For Claude Code ingress on an explicit Messages route, SubSwitch appends each leading
system entry to the top-level `system` field. A leading entry comes before the first
user or assistant message. A later text-only `role: "system"` entry keeps its position,
role and content in `messages[]`. This form is not live-verified.
SubSwitch refuses a system entry with a non-text block before it sends the request.
SubSwitch does not send `context_management` or the `thinking.display` values that need a beta header, for example `updates`.
The values `summarized` and `omitted` go to the target. Without `context_management`, the target uses its own default for earlier thinking.
The explicit Messages probe supports only [simulated dry runs](../e2e/README.md#explicit-messages-route-probe).

A custom endpoint can ignore the entry without an error. If it returns 400
`invalid_request_error`, SubSwitch returns 400 `invalid_request_error` with
`route_invalid_request` and does not try a fallback.

The [2026-10-19 offline record](../e2e/gates/native-thinking-continuity-offline-2026-10-19.json)
describes source commit `a1e2471` only. Its hashes and results do not qualify the current
HEAD. The run does not cover `test/integration/native-messages-aggregation.test.ts` or
later replay changes.

### Reload the config

`subswitch serve` checks for config changes as requests arrive, at most once per second.
The first request at least 1 s after a write can use an accepted change without a restart.
An idle relay checks on its next request, not in the background.
A request in progress keeps the config it got at the start.

The relay checks only the file paths it selects at startup. It can load a new file at one of those paths.
It detects changes to the device, inode, size, modification time, or status change time (`ctime`).
If a source from the last accepted load can no longer be read, the relay keeps that config.
It does not replace the missing source with defaults.

| Settings that apply on reload | Scope |
| --- | --- |
| `modelRedirects`, `authFallbacks`, `hints.notEnabled` | Claude Code model rules, sign-in fallbacks and provider-off hints |
| `providers.codex.aliases` | Codex model aliases on the Claude Code path |
| `providers.together` | Removal turns off direct requests and Together sources in `authFallbacks`. An explicit metered redirect still applies. |
| `providers.kimi` | Provider settings for Kimi |
| `providers.cursor` mode, `aliases`, `allowPaidModels` and `maxRunOutputTokens` | See [Cursor configuration](providers/grok.md#cursor-configuration) |
| `providers.agy.enabled` | Route state. Only `enabled: false` turns off the `agy` route. |
| `providers.ollama` except `address` | On or off and time limits for the local route |
| `providers.devin.enabled` and `aliases` | Route state and aliases. Only `enabled: false` turns off the `devin` route. |
| `providers.grok` block and `enabled` | Route state. `enabled: false` or a removed block turns off the route and stops the Grok processes at once. |
| `limits.maxBufferedBodyBytes` | Claude Code requests |

These keys need a relay restart: `port`, `logLevel`, `configVersion`, `accessProfiles`, `routes`,
`anthropic`, `limits.pingIntervalMs`, `providers.ollama.address`, and all `providers.codex` keys except `aliases`.
The relay keeps the start values for these keys. After Cursor first starts, its other keys also need a restart.
After `agy` first starts, changes to its binary path and limits also need a restart.
After Devin first starts, changes to its binary path and limits also need a restart.
After Grok first starts, changes to its binary path and limits also need a restart.
To apply start values with the same Subswitch version, [stop the relay](cli.md#stop-a-relay) and start it again.
A handover keeps the old port. To change ports, stop the old relay and start a relay on the new port.

A rejected reload keeps the last accepted config. See [Log events](logging.md#log-events) for the reason codes.
If the reload would leave more than 32 old provider instances in use or not yet closed, the relay defers it.
It keeps the current config and tries again at a later check.

`doctor` reads the files on disk, so its result can differ from the relay after a rejection.
Reload adds no fields to the health reply or to `doctor --json`.
For Cursor on and off by reload, check for `version` 0.13.0 or later in `/__subswitch/health`.

### Config reference

Minimal example. Override only what you need:

```json
{
  "providers": {
    "codex": {
      "aliases": {
        "fast": "gpt-6.2-sol"
      }
    }
  }
}
```

All keys and their defaults:

| Key | Default | Description |
|-----|---------|-------------|
| `port` | `4141` | Port the proxy listens on |
| `logLevel` | `"info"` | Log verbosity: `debug`, `info`, `warn`, or `error` |
| `modelRedirects` | `{}` | Up to 16 exact Claude Code source names. Use `target` or `primary: "anthropic"` with `fallbacks`. A named source also needs `claudeModel`. The `enabled` field defaults to `true`. See [Model redirect](redirects.md#model-redirect). |
| `providers.gemini` | not set | Accepted for compatibility. No key can enable the route. |
| `authFallbacks` | `{}` | Up to 64 exact request model names. Each entry specifies a `claudeModel`. Use the user config or `SUBSWITCH_CONFIG`. See [Switch to Claude when a provider sign-in fails](redirects.md#switch-to-claude-when-a-provider-sign-in-fails). |
| `hints.notEnabled` | not set | Text after the first sentence of a Together, Kimi, Cursor or Ollama reply when that provider is off. Gemini, `agy`, Devin and Grok ignore this hint. |
| `anthropic.baseUrl` | `"https://api.anthropic.com"` | Anthropic passthrough base URL |
| `anthropic.connectTimeoutMs` | `10000` (10 s) | **Anthropic leg only:** DNS resolution and TCP connection establishment timeout (see note below) |
| `anthropic.maxUpstreamSockets` | `256` | **Anthropic leg only:** max sockets in the keep-alive pool (see note below) |
| `anthropic.allowInsecureBaseUrl` | `false` | **Security opt-in:** when false (the default), the relay does not start if `anthropic.baseUrl` points at a host other than `api.anthropic.com`. `subswitch service install` also refuses and writes no plist. Set to `true` only when routing through a trusted proxy in front of Anthropic's API. Loopback addresses are always exempt. |
| `providers.codex.baseUrl` | `"https://chatgpt.com/backend-api/codex"` | Codex backend base URL. Override it to route subswitch through the wire recorder |
| `providers.codex.oauthTokenUrl` | `"https://auth.openai.com/oauth/token"` | Token refresh endpoint for the Codex OAuth flow |
| `providers.codex.authFile` | `"~/.codex/auth.json"` | Path to the Codex credential file written by `codex login` |
| `providers.codex.userAgent` | `"codex_cli_rs/0.177.3"` | User-agent string sent on Codex leg requests |
| `providers.codex.aliases` | `{}` | Custom alias overrides: map a short name to a canonical model id. Wins over derived family aliases; loses to exact registry ids. |
| `providers.codex.reasoningCache.maxEntries` | `4096` | Maximum LRU entries in the reasoning round-trip cache |
| `providers.codex.reasoningCache.maxBytes` | `67108864` (64 MiB) | Maximum total byte footprint of the reasoning cache |
| `providers.codex.requestTimeoutMs` | `600000` (10 min) | Wall-clock time limit per Codex request |
| `providers.codex.streamIdleTimeoutMs` | `300000` (5 min) | Codex stream idle timeout. It resets on each SSE chunk |
| `providers.codex.maxSseEventBytes` | `4194304` (4 MiB) | Maximum bytes per individual SSE event from the Codex upstream |
| `providers.codex.maxAggregateBytes` | `67108864` (64 MiB) | Maximum total accumulated frame bytes for non-streaming response aggregation; exceeding this returns 502 |
| `providers.codex.allowInsecureBaseUrl` | `false` | **Security opt-in:** when false (the default), the relay does not start if `providers.codex.baseUrl` or `providers.codex.oauthTokenUrl` points at a host other than `chatgpt.com` or `auth.openai.com`. `subswitch service install` also refuses and writes no plist. This prevents credential forwarding to an untrusted host. Set to `true` only when routing through a trusted proxy. Loopback addresses are always exempt. |
| `providers.together.baseUrl` | `"https://api.together.ai/v1"` | Together AI base URL; requests go to `<baseUrl>/chat/completions`. **User config or `SUBSWITCH_CONFIG` only:** a project file that sets any `providers.together` key fails at load. HTTPS only (HTTP on loopback); no userinfo, query or fragment. |
| `providers.together.allowInsecureBaseUrl` | `false` | **Security opt-in:** when `true`, the relay also accepts `api-inference.together.ai` and `us-api.together.ai` on the default HTTPS port. SubSwitch accepts loopback URLs for tests. All other hosts, such as `api.together.xyz`, prevent relay startup. |
| `providers.together.aliases` | `{}` | Alias targets must be one of the six registered Together model ids (see [Together models](providers/together.md#together-models)). Any other target is rejected with an `alias_rejected` warning; use `together:<model-id>` for other Together models. |
| `providers.together.outputCap` | `16384` | Maximum `max_tokens` sent to Together per request. Bounds output tokens only, not input tokens or spend. |
| `providers.together.reasoningCache.maxEntries` | `1024` | Maximum LRU entries in the Together reasoning cache |
| `providers.together.reasoningCache.maxBytes` | `16777216` (16 MiB) | Maximum total byte footprint of the Together reasoning cache |
| `providers.together.reasoningCache.maxTurnBytes` | `1048576` (1 MiB) | Maximum reasoning bytes kept for one turn (at most 1 MiB); larger reasoning is not kept |
| `providers.together.requestTimeoutMs` | `600000` (10 min) | Wall-clock time limit per Together request |
| `providers.together.streamIdleTimeoutMs` | `300000` (5 min) | Together stream idle timeout. It resets on each SSE chunk |
| `providers.together.maxSseEventBytes` | `4194304` (4 MiB) | Maximum bytes per individual SSE event from Together |
| `providers.together.maxAggregateBytes` | `67108864` (64 MiB) | Maximum total accumulated frame bytes for non-streaming response aggregation; exceeding this returns 502 |
| `providers.kimi` | not set | Auto mode without the block. Set only in the user config or a file that `SUBSWITCH_CONFIG` names. |
| `providers.kimi.enabled` | not set | Set to `false` for a fixed local off reply. An empty block enables explicit diagnostics. |
| `providers.kimi.region` | `"global"` | `global` (`api.kimi.ai`, `auth.kimi.ai`) or `mainland-cn` (`api.kimi.com`, `auth.kimi.com`). Selects the Kimi hosts and the Kimi CLI sign-in file. |
| `providers.kimi.baseUrl` | `"https://api.kimi.ai/coding/v1"` (global), `"https://api.kimi.com/coding/v1"` (mainland-cn) | Kimi coding API base URL; requests go to `<baseUrl>/messages?beta=true`. Must use the HTTPS host of the region on the default port. |
| `providers.kimi.oauthTokenUrl` | `"https://auth.kimi.ai/api/oauth/token"` (global), `"https://auth.kimi.com/api/oauth/token"` (mainland-cn) | Kimi sign-in renewal endpoint. Must use the HTTPS sign-in host of the region on the default port. |
| `providers.kimi.authFile` | `"~/.kimi-code/credentials/kimi-code-env-0e4f99c69cc27850.json"` (global), `"~/.kimi-code/credentials/kimi-code.json"` (mainland-cn) | The Kimi CLI sign-in file. Must be an absolute or `~` path that ends in `credentials/` and the file name of the region. Set it when the Kimi CLI uses `KIMI_CODE_HOME`. |
| `providers.kimi.aliases` | `{}` | Custom aliases: map a short name to a Kimi model id. Exact registry ids win over an alias. |
| `providers.kimi.reasoningCache.maxEntries` | `1024` | Maximum LRU entries in the Kimi thinking cache |
| `providers.kimi.reasoningCache.maxBytes` | `16777216` (16 MiB) | Maximum total byte footprint of the Kimi thinking cache |
| `providers.kimi.reasoningCache.maxTurnBytes` | `1048576` (1 MiB) | Maximum thinking bytes kept for one turn (at most 1 MiB); larger thinking is not kept |
| `providers.kimi.requestTimeoutMs` | `600000` (10 min) | Wall-clock time limit per Kimi request |
| `providers.kimi.streamIdleTimeoutMs` | `300000` (5 min) | Kimi stream idle timeout. It resets on each SSE chunk |
| `providers.kimi.maxSseEventBytes` | `4194304` (4 MiB) | Maximum bytes per individual SSE event from Kimi |
| `providers.kimi.maxAggregateBytes` | `67108864` (64 MiB) | Maximum total accumulated frame bytes for non-streaming response aggregation; exceeding this returns 502 |
| `providers.cursor` | not set | Auto mode without the block. Set only in the user config or a file that `SUBSWITCH_CONFIG` names. |
| `providers.cursor.enabled` | not set | Set to `false` for a fixed local off reply. An empty block enables explicit diagnostics. |
| `providers.cursor.aliases` | `{}` | Map a name under `cursor:` to a Cursor family, version or CLI ID. Changes apply at reload. |
| `providers.cursor.binaryPath` | not set | Absolute path to the Cursor CLI. If unset, look for `agent`, then `cursor-agent`, on `PATH`. |
| `providers.cursor.allowPaidModels` | `false` | Set to `true` to permit verified paid Cursor models. Unknown or unverified models always get a local 400. |
| `providers.cursor.requestTimeoutMs` | `600000` (10 min) | Wall-clock limit per Cursor Messages request. |
| `providers.cursor.streamIdleTimeoutMs` | `300000` (5 min) | Idle limit for a Cursor run. |
| `providers.cursor.maxRunOutputTokens` | `32000` | Maximum estimated output tokens per run. This is not a hard CLI cap. |
| `providers.cursor.maxConversationTokens` | `2000000` | Refuse a resume if the conversation token sum exceeds this limit. |
| `providers.cursor.toolCallWindowMs` | `150` | Time to collect related tool calls before the run stops. Maximum `2000` ms. |
| `providers.cursor.maxConversations` | `32` | Maximum retained Cursor conversations per relay. |
| `providers.cursor.conversationIdleMs` | `14400000` (4 h) | Idle age after which a Cursor conversation cannot resume. |
| `providers.cursor.maxConcurrentRuns` | `4` | Maximum concurrent Cursor inference requests per relay. |
| `providers.grok` | not set | Off without the block. An empty block turns the route on. Set only in the user config or a file that `SUBSWITCH_CONFIG` names. See [Grok Build](providers/grok.md#grok-build-config-keys-and-limits). |
| `providers.ollama` | not set | Off without the block. An empty block turns the route on. Set only in the user config or a file that `SUBSWITCH_CONFIG` names. See [Ollama](providers/ollama.md#ollama-local-models). |
| `providers.ollama.enabled` | on with the block | Boolean. Set to `false` to turn the route off. |
| `providers.ollama.address` | `127.0.0.1:11434` | Loopback IP literal and port from `1` to `65535`. An address change needs a relay restart. |
| `providers.ollama.requestTimeoutMs` | `1800000` (30 min) | Total request time. Integer from `1` to `2147483647`. |
| `providers.ollama.streamIdleTimeoutMs` | `600000` (10 min) | Stream idle limit after the first complete reply line. Integer from `1` to `2147483647`. |
| `providers.ollama.connectTimeoutMs` | `1000` (1 s) | Time to connect for a chat. Integer from `1` to `2147483647`. |
| `providers.ollama.startTimeoutMs` | `30000` (30 s) | Time for Ollama to start and become ready. Integer from `1` to `120000`. |
| `limits.maxBufferedBodyBytes` | `33554432` (32 MiB) | Maximum request body bytes the relay buffers. For a larger body, the relay can identify the model only if `model` is the first field. On a supported path, a `target` match or a selected translated route can give `413 request_too_large`. For a `primary` match, the relay streams the body to Anthropic. See [Server connection tuning](#server-connection-tuning) and the [Ollama guard limit](providers/ollama.md#ollama-local-models). |
| `limits.pingIntervalMs` | `15000` (15 s) | Interval between SSE ping frames sent to clients during long Codex streams |

Set `hints.notEnabled` in the user config or a file selected with `SUBSWITCH_CONFIG`.
The relay adds the hint after the sentence that says the provider is not turned on.
Without a hint, the reply has only that sentence.
Use 1 to 200 characters on one line. Use `{id}` for the provider ID. Do not use other braces.

```json
{
  "hints": {
    "notEnabled": "Ask the relay operator about {id}."
  }
}
```

An older relay refuses a config file with the `hints` key.

> **Transport scope**: `anthropic.*` transport limits apply to the raw HTTP pool.
> Translated requests use `fetch` and their own request and idle limits.

> **Operator caveats for `connectTimeoutMs`**: (1) **No effect on pooled sockets.**
> With `maxUpstreamSockets: 256` and keep-alive on, steady-state traffic reuses
> existing connections, and there is no connect phase, so the budget does nothing after
> warm-up. (2) **TLS negotiation is not covered.** On `https://api.anthropic.com`,
> the budget ends when the TCP connection is established (`'connect'` event); the TLS
> handshake occurs after and is not bounded by this knob.

> **BREAKING (0.4.0):** Use `limits.maxBufferedBodyBytes` in place of `limits.maxBodyBytes`.
> If your config contains `limits.maxBodyBytes`, subswitch refuses to start and shows the replacement key.
> For Anthropic-bound bodies above the window, subswitch streams the body to `api.anthropic.com`.
> Anthropic enforces its own payload limits. The relay does not return `413 request_too_large` for these bodies.

> **BREAKING (0.3.0):** Two config keys were removed: `anthropic.streamIdleTimeoutMs`
> and `limits.maxConcurrentRequests`. If your config contains either of these,
> `subswitch` will refuse to start and print a message naming each offending key. Delete
> them from your config to continue. See the
> [0.3.0 changelog](../CHANGELOG.md#030---2026-08-20) for details.

> **Behavior when an upstream connects but never responds**: the Anthropic leg has no
> relay-side timer on the response phase. If an upstream accepts the TCP connection and
> request body but then goes silent, the client will receive no response until its own
> timeout fires (measured: `STATUS=000 TOTAL=20s curl_rc=28` with a 20 s curl timeout).
> This is deliberate: a relay that invents a 504 for a wedged origin produces a
> status the origin never emitted. A direct connection to api.anthropic.com would hang
> the same way. `server.requestTimeout` (600 s, above) bounds only request _receipt_,
> not the response, so nothing relay-side fires in this case.

### Server connection tuning

subswitch configures its inbound `http.Server` with the following fixed values:

| Property | Value | Rationale |
|----------|-------|-----------|
| `requestTimeout` | `600 000` ms (10 min) | Bounds **receipt of the request only.** It stops once the request body has arrived, so it can never cut short a slow completion or a long stream. On expiry subswitch returns an Anthropic-shaped `408`. |
| `headersTimeout` | `120 000` ms (2 min) | Bounds receipt of the **request headers** only. Same `408` on expiry. |
| `keepAliveTimeout` | `300 000` ms (5 min) | **Deliberately long.** Claude Code's connection pool keeps sockets open for reuse. At Node's default 5 s, an idle socket gets a FIN/RST from subswitch; if that close races an outgoing POST, undici will **not** retry the resulting ECONNRESET for a non-idempotent request. 300 s means sockets outlive any realistic inter-request gap. |
| `maxRequestsPerSocket` | `0` (unlimited) | Prevents connection cycling on long-lived agents |
| `maxHeaderSize` | `65 536` bytes (64 KiB) | Anthropic's own limit; subswitch returns a `431 Request Header Fields Too Large` (Anthropic-shaped) when exceeded |

If the relay selects an enabled translated route for a body above `limits.maxBufferedBodyBytes`, it returns HTTP 413.
The relay drains the remaining upload bytes before it closes the connection. This lets the client read the reply.
For Anthropic-bound bodies above the window, subswitch streams the body unchanged except
for the first top-level `model` value of a named match.
See [Use a named source for a subagent](redirects.md#use-a-named-source-for-a-subagent).
Anthropic enforces its own payload limits. To route an over-window body, the relay must read
enough bytes to identify the model; a client that declares a large
Content-Length and then dribbles data slowly will hold the connection open until
`server.requestTimeout` (10 min). This is inherent to needing the model name for routing.

For Kimi, Together, and Z.ai, the relay accepts up to 8,192 array entries per Messages request.
This total includes messages, tool definitions, system blocks, and message content blocks.
The relay returns HTTP 400 if the request exceeds this limit.
