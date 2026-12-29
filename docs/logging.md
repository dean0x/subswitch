# Logs and response headers

## Logging

Structured single-line logs with a closed field set (model, path, route,
status, latency, event/error codes). Token material and request/response
content are unrepresentable in the logger *by type*, so nothing sensitive can be
logged. When stderr is a TTY and `NO_COLOR` is unset, level and event tokens
are colorized and a timestamp prefix is added; the key=value structure is
unchanged.

If the relay stops an `agy`, Devin or Grok chat because of its protocol or a tool call, `stopSource` gives the check that stopped it.
If the relay ignores or refuses a report from Devin or Grok and the chat continues, `skipSource` gives the reason.
Look for `devin_report_skipped` or `grok_report_skipped`. The relay writes at most 256 such events per process.
Each `skipSource` value is a fixed word. If a Devin or Grok chat fails, `errorOutputBytes` can give the size of the CLI error output, but no text.

`grok_held_yield` means a Grok chat that waits for a tool result gave its place to another chat. The event has no fields.
`grok_result_not_used` means a Grok chat closed a tool call or could not use its result. A new chat can still use a result that comes later.
For Grok, `grok_guard_allowed` and `grok_guard_refused` record tool decisions.
`grok_guard_failed` means the tool guard did not pass its test. `grok_guard_timeout` means the test took too long.
`grok_model_confirmed` means Grok named the model of the chat.
`grok_model_accepted` means Grok accepted the model request but did not name the model. It is no proof of the model that answers.
`grok_model_differs` means the usage report lists a different model.
`grok_own_call_unmatched` means an own call failed without a guard match or a prior report that it began. The event has no fields.

Color behavior is controlled by three environment variables (all standard):
`NO_COLOR`: disable color output; `FORCE_COLOR`: force color even when stderr
is not a TTY (useful in terminals that misreport TTY state); `CI`: also suppresses
color and disables interactive `init` prompts (treated as a non-interactive
environment).

### Relay files and exit events

The relay uses `~/.cache/subswitch/relay/<port>/relay.log` for the active log.
`XDG_CACHE_HOME` does not change this path. The other relay files share this port folder.
The port folder has mode `0700`. The relay creates its files with mode `0600`.
Only the owner can have write access to the folders from the home folder to the port folder.

| File | Contents |
|------|----------|
| `relay.json` | The relay record. The relay publishes it atomically after it binds the port. |
| `relay.log` | The active relay log. Each line starts with an ISO 8601 time and has no color codes. |
| `relay.1.log` to `relay.3.log` | Older logs, from newest to oldest. Normal writes limit each log to 4 MiB. |
| `boot.log` | Stderr from detached, takeover and launchd relays, with the ready banner. |
| `stop-request.json` | The target, requester, time and optional `--by` label from `subswitch stop`. |
| `handover-request.json` | The target, requester, time, build paths and optional `--by` label from `subswitch restart`. |

The record fields are `schemaVersion`, `pid`, `port`, `version`, `startedAt`, `managedBy` and `nonce`.
`schemaVersion` is `1`. `managedBy` is `launchd` for a launchd relay and `none` otherwise.
Health returns the same `pid` and `nonce` as the record.
On a stop signal, the relay removes its record before it releases the port.
On a fatal error, the relay removes its record at exit if it has not tried before.
The relay removes the record only if the nonce still matches.

Foreground `serve` writes structured logs to stderr and `relay.log`.
Detached and launchd relays write structured logs only to `relay.log` and keep the ready banner on stderr.
At startup, launchd mode truncates a regular stderr file if it exceeds 256 KiB.
If a line would put the file queue over 256 KiB, the relay drops the line.
The next successful write reports the number of dropped lines.
If the file sink fails, the relay reports the fault once on stderr.

| Exit event | Fields and order |
|------------|------------------|
| `relay_stopped` | Time, PID, exit code and signal for `SIGINT`, `SIGTERM` or `SIGHUP`. |
| `relay_fatal` | Time and PID, with no error message or stack. A fatal error writes this line before `relay_stopped`, which has exit code 1 and no signal. |

Each stop signal consumes `stop-request.json` if present.
A `SIGTERM` stop adds numeric `requesterPid` and `requesterPpid` if the target PID and nonce match.
The request must be at most 40 seconds old at the time of the signal.

Use `relay.log` for exit events. A hard kill does not write an exit line or remove the record.

### `route` field values

The `route` field on `request_complete` and `client_disconnected` events identifies
how the request was dispatched. Valid values:

| Value | When |
|-------|------|
| `anthropic` | The relay sends the body to Anthropic unchanged by default. For a named match, it replaces the model value with `claudeModel` and adjusts `content-length` as needed. It preserves all other body bytes. An off named rule still selects `claudeModel`, but it cannot use a fallback. |
| `anthropic:streamed` | The body exceeds the buffer limit. The relay reads the model from the prefix and streams the body to Anthropic. |
| `anthropic:streamed:unsniffed` | The body exceeds the buffer limit. The prefix does not identify a model, so the relay streams the body to Anthropic. |
| `anthropic:unresolved` | The relay sends an undeclared model ID to Anthropic unchanged and logs `model_unresolved` once. Reserved Claude names do not cause this warning. |
| `anthropic:ambiguous` | Fail-open forward: two providers claim the same family name; relay forwards to Anthropic and emits `ambiguous_model_name` warn |
| `anthropic:fallback` | Fail-open forward: colon-qualified name whose prefix is not a registered provider; relay forwards to Anthropic and emits `unknown_provider_qualifier` warn |
| `codex:{endpoint}:{model}` | The relay sends the request to Codex, for example `codex:messages:gpt-6.2-sol` or `codex:count_tokens:gpt-6.2-sol`. |
| `together:{endpoint}:{model}` | Request routed to the paid Together AI leg; `{model}` is the full id of the registered row, or for an unlisted model the id after the `together:` prefix |
| `kimi:{endpoint}:{model}` | Kimi route, for example `kimi:messages:kimi-for-coding`. Direct requests can use auto mode. |
| `cursor:{endpoint}:{model}` | A name of the removed Cursor route, for example `cursor:messages:composer`. The relay returns a local 400. |
| `zai:{endpoint}:{model}` | Z.ai route, for example `zai:messages:glm-5.4`. Direct requests require opt-in. |
| `agy:{endpoint}:{model}` | Antigravity route, for example `agy:messages:gemini-4-hydrogen`. Direct requests can use auto mode. |
| `ollama:{endpoint}:{model}` | Local Ollama route, for example `ollama:messages:gemma4:latest`. The label also applies if the route is off. |
| `devin:{endpoint}:{model}` | Devin route, for example `devin:messages:swe`. Direct requests can use auto mode. |
| `grok:{endpoint}:{model}` | Grok Build route, for example `grok:messages:grok-4.7`. Direct requests can use auto mode. |
| `ollama:unread_model` | The model is unread, but the Ollama guard finds an `ollama:` name. The relay returns a local 400. |
| `ollama:unsupported_path` | A `/v1/messages` path that the Ollama route does not serve names an `ollama:` model. The relay returns a local 400. |
| `ollama:redirect_off` | A `target` rule selects an `ollama:` model, but the route is off. The relay returns a local 400. |
| `invalid_qualified` | Malformed ID after `together:`, `cursor:`, `ollama:`, `devin:` or `grok:`, an inexact `ollama:` prefix, or an unsupported `zai:` or `agy:` name. The relay returns a local 400. |
| `redirect_refused` | A rule matches, but the request cannot use its route or the relay cannot rewrite a named source. The relay returns a local 400 and sends nothing upstream. |
| `auth_fallback:{provider}` | The relay switches from this provider to Claude. |
| `host_rejected` | Request refused by the loopback `Host`/`Origin` gate before routing; relay returned a synthesized 403 |
| `codex_removed` | The relay returns a local HTTP 400 for a request to the old Codex address. |
| `internal_error` | Unhandled exception during request handling; relay returned a synthesized 500 |

All Anthropic route labels start with `anthropic`. Use that prefix to filter for the Anthropic leg.
When a redirect selects a provider, the relay uses that provider's usual `route` value.
Check `redirect` to identify the match.

### Log events

| Event | Level | Fields | Notes |
|-------|-------|--------|-------|
| `request_complete` | `info` | path, route, model or entry, redirect, attemptOrder, fallbackTo, status, latencyMs | The relay logs this once per request that gets response headers. `attemptOrder` and `fallbackTo` apply to primary rules. |
| `client_disconnected` | `info` | path, route, model or entry, redirect, latencyMs | The relay logs this instead of `request_complete` if the client disconnects before the relay sends response headers. It omits `status`. |
| `config_reloaded` | `info` | none | The relay accepted a config reload. |
| `config_reload_rejected` | `warn` | reason | The relay kept the active config. It logs once per observed file change. `parse`: invalid JSON or not an object; `schema`: invalid config or rule; `ollama_alias`: an alias targets an `ollama:` model or has an inexact `ollama:` prefix; `size`: file over 1 MiB; `host`: a configured address does not meet the provider rules; `read`: a file could not be read or a loaded source is missing. |
| `config_restart_required` | `info` | none | A reload has a change that needs a restart. The relay keeps the value in use for that part. |
| `config_reload_deferred` | `info` | none | The reload would exceed the limit of 32 retired provider instances. The relay logs once per observed file change and tries again at a later check. |
| `model_redirect_metered` | `warn` | model, triggers (optional) | At startup and on an accepted reload, the relay logs one warning for each active metered target. `model` has the form `source->provider:id`. For a `primary` rule with non-default triggers, `triggers` lists them with commas, for example `limit,server_error`. |
| `model_redirect_ollama_off` | `warn` | model | At startup and on an accepted reload, the relay logs each active `ollama:` target while the route is off. `model` has the form `source->ollama:id`. |
| `model_redirect_source_not_catalog` | `warn` | model | At startup and on an accepted reload, the relay logs each reserved source that is not in the Claude catalog. |
| `model_redirect_unsniffed` | `warn` | path | A `target` rule is on or a named rule exists. The prefix of a body above the buffer limit does not identify a model. |
| `model_fallback` | `warn` | route, redirect, attemptOrder, fallbackTo, fallbackReason, cooldownUntil | The primary hits a configured trigger or recovers, a recovery probe starts, or a fallback hits a limit. |
| `auth_fallback_ignored` | `warn` | model or entry, reason | The relay skips an entry at startup or reload: `unknown_model`, `source_not_allowed`, `provider_off` or `not_claude`. It uses `model=<catalog id>` if the source resolves to a non-Claude catalog ID. Otherwise it uses `entry=<n>` for the one-based file position. |
| `auth_fallback` | `warn` | provider, model or entry, target, reason | The relay sends one request to Claude. The reason is `upstream_auth`. The `target` field names the source: its non-Claude catalog ID or `entry=<n>`. |
| `auth_fallback_declined` | `warn` | provider, model or entry, reason | A thinking block stops a switch that would run. The reason is `history_thinking`. |
| `ambiguous_model_name` | `warn` | model | Two providers claim the same family name. `model` carries the ambiguous name annotated with the provider list: `"name (p1, p2)"`. Request is forwarded to Anthropic (route `anthropic:ambiguous`). |
| `model_unresolved` | `warn` | model | The relay sends an undeclared model ID to Anthropic (route `anthropic:unresolved`). |
| `unknown_provider_qualifier` | `warn` | model | Colon-qualified model name whose prefix is not a registered provider. `model` is the full as-requested name (e.g. `"kimee:k2"`). Request is forwarded to Anthropic (route `anthropic:fallback`). |
| `host_rejected` | `warn` | path, errorCode, status | The [loopback `Host`/`Origin` gate](../SECURITY.md#loopback-hostorigin-gate) refused the request. `errorCode` is the reason (`missing_host`, `foreign_host`, `foreign_origin`) followed by the offending value, lower-cased, restricted to the authority charset and capped at 64 characters. The value appears here and nowhere else. It is never reflected into the response body. |

Ollama errors use `warn` events such as `ollama_not_installed`, `ollama_owner_refused`, `ollama_listener_exposed`,
`ollama_owner_unverified`, `ollama_model_pending`, `ollama_model_too_large`, and `ollama_prompt_too_long`.
These events include `errorCode`. The `ollama_unread_model` event identifies an unread request without an `errorCode` field.
An off route, an unsupported path, and a missing relay record have no such event.

For a rule match, `model` is the source name. The `redirect` field names `source->provider:id` on a target leg.
On the primary leg of a `primary` rule, `redirect` names `source->anthropic`.
If no rule matches, the relay omits `redirect`. If the relay has no model name, it omits `model`.
When a request uses an `authFallbacks` table entry, the provider lines use the source label, not the raw request name.
The label is the non-Claude catalog ID or `entry=<n>` if the source has no catalog ID.
The request and fallback event fields use `model=<catalog id>` or `entry=<n>` by the same rule.
The provider route uses the same label, for example `codex:messages:entry=2`.

## `x-subswitch-synthesized`

Every HTTP response that subswitch generates itself, rather than proxying
verbatim from an upstream, carries the response header:

```
x-subswitch-synthesized: 1
```

This header is present on:

- **Anthropic-leg relay errors**: 502 (upstream connection failure), 504
  (upstream connect timeout), 413 (request body too large), 431 (request headers
  too large), 408 (inbound request not fully received within `requestTimeout` /
  `headersTimeout`), 400 (malformed request), 500 (internal proxy error).
- **Codex-leg responses**: every byte returned on the codex leg is synthesized
  by the relay (it translates OpenAI Responses format → Anthropic Messages
  format), so the header is present on both streaming and non-streaming codex
  responses, and on all codex-leg error responses.
- **Together-leg responses**: the same rule applies to the Together leg, which
  translates Together Chat Completions → Anthropic Messages.
- **Kimi-leg responses**: the same rule applies to the Kimi leg, which rebuilds the
  Kimi Messages stream before it reaches the client.
- **Removed routes**: the relay writes the reply for a name of a removed route, so the header is present.
- **Relay management endpoints**: `/__subswitch/health` (200 OK), and any
  unrecognized `/__subswitch/*` path (404, fixed body, path not reflected).

The header is **absent** on responses proxied verbatim from the Anthropic
origin, including upstream errors (429 rate-limit, 529 overloaded, 500
upstream internal error, etc.).  The header is also **stripped** from any
upstream response that carries it, so the marker is authoritative: its presence
means the relay synthesised the response; its absence means the upstream did.

Operators can use this header in load-balancer health rules, log filters, or
alerting to distinguish relay faults from upstream outages.
