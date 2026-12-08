# subswitch end-to-end verification

The [production Codex → Claude path](gates/production-parity.md) passes live native
sub-agent/tool round trips and follow-ups. Enable it with `init --client codex` or
`init --client both`. The [scope matrix](gates/parity-scope.md) records shared
follow-ups outside the current parity implementation.

The instructions below cover the existing Claude Code → OpenAI direction.

Steps 1 to 4 check the default routes against the real Claude Code CLI and upstreams.
Turn off [model redirects](../README.md#model-redirect) before these steps.
Run the steps in order.

## 1. Start the proxy

```sh
npm run serve
```

Expect a `listening` log line for `http://127.0.0.1:4141`.

## 2. Anthropic leg (claude.ai subscription)

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:4141 claude -p "say hi"
```

Must behave identically to running without the proxy. subswitch logs one
`request_complete` line per call with `route=anthropic`. No credential
env vars should be set — the stored claude.ai OAuth login is forwarded
verbatim.

## 3. Codex leg via a subagent

Create a scratch project and copy `agents/gpt-worker.md` into
`.claude/agents/` there:

```sh
mkdir -p /tmp/subswitch-e2e/.claude/agents
cp e2e/agents/gpt-worker.md /tmp/subswitch-e2e/.claude/agents/
cd /tmp/subswitch-e2e
ANTHROPIC_BASE_URL=http://127.0.0.1:4141 claude -p "Use the gpt-worker agent to list files here and summarize"
```

This exercises, in one run:
- the Codex leg (`model: gpt-6-sol` from the agent frontmatter routes to chatgpt.com
  via exact-id routing — the e2e fixture intentionally pins the canonical id to keep
  exact-id routing verified separately from alias routing),
- multi-turn tool calling — the second Codex request must carry the cached
  encrypted reasoning item (watch for `reasoning_cache_miss` warnings in the
  subswitch log; there should be none),
- concurrent `claude-*` utility traffic on the Anthropic leg.

**Alias routing variant (optional):** replace `model: gpt-6-sol` with `model: sol` in the scratch agent.
Repeat the test. Subswitch resolves `sol` to `gpt-6.2-sol` and routes the request to Codex.
The `request_complete` line shows `model=sol` with `route=codex:messages:gpt-6.2-sol`.
The `subswitch models` command shows the effective alias table.
Use it to confirm resolution before the test.

## 4. Per-project wiring (the deliverable)

In any project that should use subswitch, add `.claude/settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:4141"
  }
}
```

No credential variables — the subscription OAuth flows through. Projects
without this setting are completely unaffected.

## Transport finding (2026-07-22, codex-cli 0.144.6)

The Phase A wire capture (2026-07-22) revealed that the real `codex exec` CLI
uses a **WebSocket app-server transport** for AI inference — it does NOT POST
to `/responses` over HTTP. The capture's header comparison was therefore against
the wrong transport for the subswitch Codex leg.

**Consequence for header parity**: subswitch's current `/responses` HTTP headers
(`openai-beta: responses=experimental`, `originator: codex_cli_rs`, `accept:
text/event-stream`, and `session_id` as a request header) are verified working
against the real `/responses` backend (live-verified 2026-07-21) and are NOT
changed. The capture data for `originator`, `openai-beta`, `accept`, and
`session_id` location apply to the WebSocket transport and are not applicable
here.

What WAS applied from the capture findings:

- **`user-agent`** header: added as `codex.userAgent` config knob (default
  `codex_cli_rs/0.144.6`, matching the `originator` subswitch already sends).
  Machine-specific OS/arch/terminal telemetry is intentionally omitted — it
  cannot be honestly populated by a proxy. Override via config if needed.
- **session_id stability**: the real CLI uses a UUID v7 that is stable within
  an invocation and new per invocation. subswitch now derives a deterministic
  v7-shaped UUID from `sha256(model + instructions + first-user-message)`,
  stable across turns of the same conversation and per-invocation-stable from
  Claude Code's perspective.
- **prompt_cache_key**: the backend demonstrates effective prompt caching
  (observed 76% hit in the capture). subswitch now adds `prompt_cache_key` to
  `/responses` request bodies to reinforce cache affinity.

## Codex wire capture

A dev-only recorder tool that sits transparently between subswitch and the real
Codex backend, printing the wire shape of every request and response to
stdout. Credential values are **never** printed — headers like
`authorization`, `cookie`, and `openai-sentinel-*` are replaced with a
structural fingerprint: `<len:N,sha8:XXXXXXXX>`. All other string values in
JSON bodies are replaced with `<len:N>`.

### How to run

In one terminal start the recorder:

```sh
npx tsx e2e/capture/codex-recorder.ts
```

It listens on `http://127.0.0.1:4142` and by default forwards to
`https://chatgpt.com/backend-api/codex`. Override the upstream with the
`CODEX_RECORDER_UPSTREAM` environment variable:

```sh
CODEX_RECORDER_UPSTREAM=https://chatgpt.com/backend-api/codex \
  npx tsx e2e/capture/codex-recorder.ts
```

#### Which upstreams are accepted

The recorder forwards `authorization`, `chatgpt-account-id` and `cookie` to the
upstream verbatim — the redaction rules govern the transcript, not the wire — so
the upstream URL is a credential-bearing URL and is vetted before anything listens
(ADR-009):

| Upstream | Accepted |
|---|---|
| Any scheme to a loopback host (`127.x.y.z`, `localhost`, `[::1]`) | always |
| `https:` to `chatgpt.com` | always — this is the default |
| `https:` to any other host | only with `CODEX_RECORDER_ALLOW_INSECURE_UPSTREAM=1` |
| `http:` to a non-loopback host | never — the opt-in does not relax this |
| Anything that is not an `http:`/`https:` URL | never |

A refused upstream is fatal at construction, before a port is bound: the CLI prints
the refusal and exits `1`, and `createCodexRecorderServer` throws (its in-process
form of the opt-in is `{ allowInsecureUpstream: true }`). Loopback is matched with
the project's exact-form `isLoopbackHost` predicate from `src/config.ts`, so
`127.0.0.1.evil.test` is not loopback (PF-026).

### Routing subswitch through the recorder

Edit (or create) the user config (`~/.config/subswitch/config.json`) or a file that
you select with `SUBSWITCH_CONFIG`. Set `providers.codex.baseUrl` to point at the
recorder instead of directly to Codex. A project `subswitch.config.json` can not set
this key:

```json
{
  "providers": {
    "codex": {
      "baseUrl": "http://127.0.0.1:4142"
    }
  }
}
```

Then start subswitch as normal (`npm run serve`). Every Codex-leg request will
flow through the recorder, which logs the wire details and forwards them to
the real backend transparently.

### Using the recorder from a test

The module is import-safe: importing it binds no port and installs no process
handlers. Only running it directly (`npx tsx e2e/capture/codex-recorder.ts`) listens
on 4142 and installs the `uncaughtException` and `SIGINT` handlers, and the
`CODEX_RECORDER_*` environment variables configure that CLI path alone — a caller of
the factory passes its upstream and its opt-in explicitly. Tests drive the exported
factory instead — see `test/integration/codex-recorder.test.ts`:

```ts
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { createCodexRecorderServer, type RecorderOutput } from "../../e2e/capture/codex-recorder.js";

const output: string[] = [];
const sink: RecorderOutput = (line) => output.push(line);
const recorder = createCodexRecorderServer(upstreamUrl, sink);

// The factory returns a plain http.Server that is not listening yet.
recorder.listen(0, "127.0.0.1");
await once(recorder, "listening");
const { port } = recorder.address() as AddressInfo;
// ...drive `http://127.0.0.1:${port}`, assert on `output`, then:
recorder.close();
```

`createCodexRecorderServer(upstreamUrl, output?, options?)` takes:

- `upstreamUrl` — vetted immediately against the table above; a refused URL throws
  rather than returning a server.
- `output` — a `RecorderOutput`, i.e. `(line: string) => void`, called once per
  transcript line. This is where every captured line goes, so a test asserts on the
  array it collects instead of on stdout. Defaults to stdout.
- `options.allowInsecureUpstream` — the in-process form of
  `CODEX_RECORDER_ALLOW_INSECURE_UPSTREAM=1`, for pointing a test at a stand-in
  https backend.

Request numbering (`REQUEST #n`) is per server, so two recorders in one process
each start at `#1`.

### What the output means

For each round-trip the recorder prints two sections separated by a
horizontal rule.

**REQUEST block** — logged before forwarding:
- `REQUEST HEADERS` — all headers in original casing and order; sensitive
  headers shown as `<len:N,sha8:XXXXXXXX>` (length + first 8 hex of SHA-256)
- `REQUEST BODY SHAPE` — structural skeleton of the JSON body. Every string
  value is replaced with `<len:N>`. JWT-looking strings get
  `<jwt,len:N,sha8:XXXXXXXX>`. Arrays appear as `{ "_array": N, "_item": <shape> }`.
  Numbers are shown verbatim and booleans as `<bool:true>` / `<bool:false>`
  (non-sensitive). Capped at 100 fields / depth 6.

**RESPONSE block** — logged while streaming:
- `RESPONSE HEADERS` — same redaction rules as request headers
- `SSE EVENTS` — one `  [n] type=<type>` line per event, showing the `type` field
  from the JSON `data` payload; `response.completed` events carry a `usage={…}`
  suffix with that event's token counts. Only the first 200 events are **printed**:
  the event that crosses the cap emits a single
  `... (cap: first 200 events printed; counting only)` line and later events are
  counted but not printed. Both the type and the usage are upstream-controlled, so
  they pass through capture hygiene — control characters are stripped, a type longer
  than 128 characters is truncated with `…`, and only finite numbers survive from
  `usage` (nested objects up to 3 levels, 32 fields).
- `TERMINAL USAGE` — printed at most once per response, on the first
  `response.completed` that carries a `usage` object. Deliberately decoupled from the
  200-event print cap: the line still appears when that completion arrives past the
  cap, and when it arrives as the final block flushed at end of stream.
- `<cap:sse-residual>` — printed if 4 Mi chars accumulate with no SSE event
  boundary (a 2xx body that is eligible by request shape but carries no blank line
  at all). Capture stops for that response; every byte still reaches the client
  untouched.
- `SSE TOTAL` — total event count for the response, counting events past the print
  cap.

The recorder inspects explicit `text/event-stream` responses. When an upstream
omits `Content-Type`, it additionally inspects only a successful 2xx response to
a JSON `POST` whose path ends in `/responses` and has `stream: true`. Other
missing-header responses remain pass-through. The recorder is HTTP-only and does
not capture WebSocket traffic.

### Bounds and safety

| Limit | Value |
|---|---|
| Max body-shape fields | 100 |
| Max body-shape depth | 6 |
| SSE events printed | 200 (counter continues; terminal usage is not capped) |
| SSE capture buffer | 4 Mi chars (residual dropped; bytes still forwarded) |
| Max captured event-type chars | 128 (tail elided with `…`) |
| Max usage fields / depth | 32 / 3 (non-numeric leaves dropped) |

The recorder never writes files. All output goes to stdout.

### Live-capture findings (Phase A — codex-cli 0.144.6)

> WARNING: This table uses FABRICATED example values for all credential fields.
> Never commit actual captured output.

Captured 2026-07-22 by driving `codex exec "say hi"` through the recorder with
`OPENAI_API_KEY=""` and `chatgpt_base_url="http://127.0.0.1:4142"`.

#### Architecture finding

`codex exec` uses **WebSocket app-server transport** (`rpc_transport: "app_server"`)
for all AI inference — it does NOT POST to `/backend-api/codex/responses` over
HTTP. The HTTP REST calls captured are analytics, plugin lists, and session
management — not the inference leg. As a consequence:
- `/responses` body field inventory, prompt_cache_key, and SSE event sequence
  cannot be captured via HTTP interception of `codex exec`.
- The captured analytics events DO carry token counts including cache stats.

#### Request headers (names, casing, order)

All chatgpt.com REST calls from `codex exec` carry these headers in this order:

| Header name | Example / shape | Notes |
|---|---|---|
| `authorization` | `Bearer eyJhbGciOiJSUzI1NiJ9.<len:1800>` | JWT; fabricated |
| `chatgpt-account-id` | `00000000-0000-4000-a000-000000000001` | fabricated UUID |
| `oai-product-sku` | `codex` | **MISSING from subswitch** |
| `accept` | `*/*` | subswitch sends `text/event-stream` |
| `originator` | `codex_exec` | subswitch sends `codex_cli_rs` |
| `user-agent` | see below | **MISSING from subswitch** |
| `host` | `127.0.0.1:4142` | set by recorder; real: `chatgpt.com` |

Not present on REST calls: `openai-beta`, `session_id`, `content-type`
(GET/HEAD requests), `accept-encoding` (not set explicitly by CLI).

#### User-agent string

Two distinct forms observed in a single session:

| Call | User-agent |
|---|---|
| First request in session | `codex_exec/0.144.6 (Mac OS 26.2.0; arm64) Apple_Terminal/466` |
| All subsequent requests | `codex_exec/0.144.6 (Mac OS 26.2.0; arm64) Apple_Terminal/466 (codex_exec; 0.144.6)` |

Format: `<product>/<version> (<os> <os-version>; <arch>) <terminal>/<terminal-version>`
Confirmed consistent across two independent capture runs.

#### session_id

| Property | Value |
|---|---|
| Location | Request **body** (analytics events only) — NOT a request header |
| Field path | `events[].event_params.session_id` |
| Format | UUID v7 (time-sortable): `019fXXXX-XXXX-7XXX-XXXX-XXXXXXXXXXXX` |
| Stability | Stable within a single `codex exec` invocation; new value per invocation |
| Example (fabricated) | `019f0000-0000-7000-a000-000000000001` |

subswitch currently sends `session_id` as a **request header** — this is wrong per
the live capture. The real CLI never sends `session_id` as a header on REST calls.

#### Request body field inventory (analytics events)

Fields observed in the analytics event body (`POST /backend-api/codex/ps/event`):

| Field | Shape | Example / notes |
|---|---|---|
| `events[].event_params.session_id` | `<len:36>` | UUID v7 |
| `events[].event_params.thread_id` | `<len:36>` | UUID |
| `events[].event_params.model` | `<len:11>` | `gpt-5.6-sol` |
| `events[].event_params.runtime.codex_rs_version` | `<len:7>` | `0.144.6` |
| `events[].event_params.rpc_transport` | `<len:10>` | `app_server` |
| `events[].event_params.experimental_api_enabled` | `true` | bool |
| `events[].event_params.input_tokens` | number | e.g. 13038 |
| `events[].event_params.cached_input_tokens` | number | e.g. 9984 (76%) |
| `events[].event_params.output_tokens` | number | e.g. 8 |
| `events[].event_params.service_tier` | `<len:7>` | `default` |
| `events[].event_params.reasoning_effort` | `null` | when not set |
| `events[].event_params.reasoning_summary` | `null` | when not set |

`prompt_cache_key` was NOT observed in any captured body (inference goes via
WebSocket, not HTTP POST).

> **Warning — wrong transport reference:** `codex exec` inference runs over a
> WebSocket app-server transport (`rpc_transport: app_server`), not over HTTP
> `/responses` — see [Transport finding](#transport-finding-2026-07-22-codex-cli-01446)
> above. Every "Fix" in the table below was derived from HTTP analytics REST captures
> and applies to the wrong transport. Applying any of those fixes would overwrite the
> live-verified `/responses` header constants and break the Codex leg. Do not use this
> table to change header names or values.

#### Parity gaps — subswitch vs real CLI

| # | Field | Real CLI | subswitch current | Fix |
|---|---|---|---|---|
| 1 | `originator` header | `codex_exec` | `codex_cli_rs` | Update `buildHeaders` |
| 2 | `oai-product-sku` header | `codex` | absent | Add to `buildHeaders` |
| 3 | `user-agent` header | `codex_exec/0.144.6 ...` | absent | Add to `buildHeaders` |
| 4 | `openai-beta` header | absent on REST calls | `responses=experimental` | Drop from `buildHeaders` |
| 5 | `accept` header | `*/*` | `text/event-stream` | Update in `buildHeaders` |
| 6 | `session_id` | body field (analytics only) | request header | Remove header; keep body only |

## Model redirect probe

Run `probe:redirect` from the repository root. It starts its own relay with a temporary config.
It uses a separate loopback port and does not use port 4141.

- **Dry run:** The probe uses a fake client, fake upstream replies and a test sign-in file.
  It does not contact a live provider or ask for confirmation.
  Set `evidence_dir` to the absolute path of an existing folder that only you can write to.
  Use its real path, not a symbolic link.

  ```sh
  npm run probe:redirect -- --dry-run --evidence-root "$evidence_dir"
  ```

- **Live:** Install Claude Code and sign in with `codex login` before the check.
  The probe refuses to run under CI or without a terminal on both stdin and stdout.
  Type the cap phrase in the prompt to start the check.

  ```sh
  npm run probe:redirect -- --live
  ```

The live mode starts one Claude Code process in a temporary folder with only a copy of `package.json`.
The client has a temporary home and no Claude sign-in.
The relay translates the real Claude Code request body for Codex. It does not replace the body with a fixed prompt.
Codex receives the system prompt, tool definitions, probe prompt, subagent turn, and parent continuation with the Agent result.
Both the main session and the subagent use `claude-opus-5-5`, which the relay redirects to `codex:gpt-6.2-sol`.

Live mode sends at most six Codex requests, with no retries or sign-in refresh.
The relay sends unmatched Anthropic requests to a local stub, not to the Anthropic API.
The probe also checks that an invalid rule blocks relay startup, names the rule, and sends no upstream request.

Before a request goes to Codex, the probe checks its shape.
The user text must be the probe prompt only. Claude Code `<system-reminder>` blocks are not counted.
All user text in one request, reminders included, has a limit of 64 KiB.
One `system` message with text only is allowed after the prompt, up to 32 KiB. The probe refuses all other message roles.
The Agent result must hold the subagent answer, a random value. The Claude Code `agentId:` note can follow it.
The whole result text, the note included, has a limit of 4,000 characters. The final reply uses the same answer rule.

The report is `redirect-live-<date>.json`. Live mode uses `e2e/gates/` by default.
It records step results, Codex sends and attempts, local stub replies, the `model` and `redirect` log fields, and the invalid rule name.
Its `diagnostics` block records the client exit code, a fixed class of the client error, and relay request counts.
For a refused request, it records the refusal reason and block counts. For a refused Agent result, it records closed facts about its form.
It does not save prompts, request bodies, or client output.

## Model fallback probe

A `target` rule never sends a matched request to Anthropic. A `primary` rule can send it to Anthropic.
This probe tests a `primary` rule. It starts a separate loopback relay and does not use port 4141.
Set `evidence_dir` to the real, absolute path of a private directory that only you can write to.

- **Dry run:** The probe uses a fake client, fake upstreams, and a test sign-in. It does not contact live providers.

  ```sh
  npm run probe:fallback -- --dry-run --evidence-root "$evidence_dir"
  ```

- **Offline client check (macOS):** Run this before the live check. The probe uses the real `claude` binary and a loopback stub.
  It prints the client version and checks the exact source name with `--agent` and with an Agent or Task tool call.

  ```sh
  npm run probe:named-client
  ```

- **Live check:** Wait for the release owner's approval. Install Claude Code and sign in to Claude Code and Codex CLI.
  Run the command in a terminal. The probe refuses to run in CI.

  ```sh
  npm run probe:fallback:all -- --evidence-root "$evidence_dir"
  ```

  Type `start the fallback live check: all, 12 upstream requests, no retries or refresh` at the prompt.

The combined check runs `limit`, `named`, and `triggers` in that order. It stops at the first failure.
Each case has a maximum of two requests to each upstream. The combined maximum is six per upstream.
To select one case, add `--case <limit|named|triggers>` to `npm run probe:fallback -- --live --evidence-root "$evidence_dir"`.
Without `--case`, the probe runs `limit`. The same case option works in a dry run.

The `limit` and `named` cases inject a local 429. Codex serves the first turn and its `Read` result.
After the cooldown, Anthropic must serve two more turns. The probe checks the conversation key and the recovery probe.
The `named` case also checks the Anthropic model and body length, the logged source name, and the rule's health entry.
The `triggers` case injects a local 529 and a local 500. Each starts a hop to Codex.
The tool result goes to Anthropic. The probe records either a 200 or a 400 for that request.

The client uses a temporary home and a directory with only a copy of `package.json`.
The probe uses the subscription credentials only at the upstream transports.
One `fallback-<mode>-<id>.json` file records the route rows and results by case.
A dry pass does not confirm live behavior or the limit signature.

**Live result (2026-12-02, commit 2a6258d):** One combined live run passed all three cases.

| Case | Route rows | Result |
|---|---|---|
| `limit` | Codex, Codex, Anthropic, Anthropic | pass; reasons `limit`, `probe`, `returned` |
| `named` | Codex, Codex, Anthropic, Anthropic | pass; `claudeModel` `claude-haiku-5-5`, rows keep `live-check-named` |
| `triggers` | Codex, Anthropic, Codex | pass; reasons `overload`, `server_error`; Anthropic tool turn 200, `is_error` false |

Every 429, 529 and 500 in this run came from the local injector. The run does not confirm the real limit signature.

**Passive limit capture:** In normal use, wait for a real Anthropic limit reply.
Set `limit_dir` to the relay port's private limit directory. By default, use `~/.cache/subswitch/limits/<port>`.
Use its real, absolute path. Run this command after the release owner's approval:

```sh
npm run probe:fallback -- --capture "$limit_dir" "$evidence_dir/fallback-limit.json"
```

The command makes no network request. It selects the first retained Anthropic passthrough 429.
It saves only the `anthropic-ratelimit-unified*` header names and values. It does not save the body or overwrite a file.
Do not use the synthetic reply from the live return check to confirm the real limit signature.

## Explicit Messages route probe

This probe supports simulated dry runs only. It uses a fake client and a fake upstream.
For explicit Messages routes from Claude Code, SubSwitch moves leading system entries to the top-level `system` field.
Later text-only system entries stay in place in `messages[]`. This form is not live-verified.
A CI pass does not verify live behavior.

Set `evidence_dir` to the absolute path of an existing folder that only you can write to.
Use its real path, not a symbolic link. Run the command from the repository root.

```sh
npm run probe:explicit-messages -- --dry-run --evidence-root "$evidence_dir"
```

The probe starts a separate loopback relay. It does not use port 4141.
It checks the role order on the first turn and on the continuation after a `Read` result.
It sends at most four requests to the fake upstream. It stops after the first upstream error.
One `explicit-messages-live-<date>-<id>.json` report records the simulated result, role orders, status codes and fixed refusal reasons.
The report contains no prompt, system text, tool data or sign-in data.

## Troubleshooting

- `npm run doctor` — prints config plus codex auth state (mode, account
  suffix, token expiry). Never prints token material.
- Codex requests failing 401 after a refresh → run `codex login`, then retry.
- `claude-*` traffic does not use `route=codex:*` unless a model redirect is on for that name.
  Check the `redirect` log field and the file and live rules in `subswitch doctor`.
