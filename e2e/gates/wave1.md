# Wave 1 implementation and gates

Explicit configuration is opt-in with `configVersion: 2`. The relay accepts an old
Subswitch config without a rewrite. Claude Code uses the explicit route dispatcher,
profile authentication, quota store and replay cache. Legacy routes retain
their existing provider handlers and passthrough behavior.

Claude Code is the originating client. OpenAI/Codex remains an active destination.

Use `subswitch.wave1.example.json` as a starting point.
Put `accessProfiles` and `routes` in the user configuration, or select a file with `SUBSWITCH_CONFIG`.
Project files cannot declare these keys, including profile endpoint opt-ins.
A declaration fails the load even when its value is empty.
Model aliases resolve at config load; route references and alias chains are rejected. Each target pins its effort.
Identical targets are deduplicated, with a maximum of eight unique targets. Different
profiles remain distinct. Each profile uses `native-oauth` and `billing: "subscription"`.
The supported products are `claude-code` and `chatgpt-codex`.
Fallback may select another subscription profile. No explicit route uses a provider key.
Removed products such as `kimi-code`, environment credentials, API billing and `sameModelApi` fail config load.
The `baseUrl` override is a product root. Claude appends `/v1/messages`; Codex appends `/responses`.
HTTPS, loopback and host opt-in checks still apply. Unknown config keys fail the load.

## Code structure and reliability review

`src/routing/shared-routing.ts` selects the target and keeps action affinity.
The HTTP adapter controls downstream writes and backpressure. `response-delivery.ts`
limits the non-streamed reply and holds tool completion until the relay commits replay state.
Provider attempts own auth and fetch lifetime. `request-adapter.ts` sets product parameters
and converts the request. `provider-stream.ts` validates upstream events.
The CLI invocation wrapper remains in `src/run-action.ts`.

The code review added atomic replay publication, synchronous replay budget checks,
owned half-open reservations, cancellation-listener cleanup, a bound
on pending executable tool events, terminal/tool identity validation, structural
content validation and setup-failure cleanup for the invocation wrapper. Quota byte
accounting now updates one scope rather than serializing the entire store. Regression
coverage is in the repository's flat test directories. `npm run bench:routing` compares
fixed update work at 512, 1,024, 2,048 and 4,096 scopes; `npm run bench:sse` checks the
existing incremental parser. An earlier review check passed 1,089 tests with no failures
or skipped tests; the build and both benchmarks pass.
A preceding live explicit-profile run rejected an inconsistent tool terminal; the exact
field was not captured. The relay stopped that response. Two subsequent native runs
passed. This observation remains in the evidence manifest rather than being labelled
as a clean run.

The second review used separate security, regression and reuse agents, followed by
integration review. It corrected account-file replacement detection, coordinated
native OAuth refresh across file aliases and legacy/profile callers, and rejected
inherited record properties while permitting explicitly configured labels. Native
credential stores now resolve the physical file before atomic writes, preserving
symlinks and private file permissions.

The relay checks target capabilities before authentication. Tool completion requires
a terminal event and a successful replay commit. The relay uses indexes to match
tool events. A failure revision prevents an older request from clearing a newer
quota failure in the same millisecond.

HTTP and SSE diagnostics share a buffer with a byte limit. Small chunks do not
cause the relay to lose an error that fits the buffer. Replay batch publication checks only affected entries
instead of copying the entire cache, while preserving atomic budgets and eviction
order. Recovery reservations are released even when a consumer stops before the
provider terminal. Regression coverage also preserves pinned fallback credentials,
cancelled selection waiters and Claude tool terminals with output-limit/refusal stops.
An earlier typecheck and full suite passed 1,131 tests with no failures or skips; the
production build, packaged-install smoke check, and routing, limit-observation and
replay benchmarks pass. `npm run bench:replay` checks fixed commit work as cached
history grows. These synthetic checks do not resolve the live acceptance gates below.

## Actions and history

`run-action` selects an existing proxy with the user or explicit configuration port, then the built-in default.
It ignores the project port. Set a custom port in the user file or `SUBSWITCH_CONFIG`.

Run one native invocation as an action:

```sh
subswitch run-action --client claude-code --conversation my-thread -- claude --model subscription-work
```

The immutable prefix includes the native tool loop and children. Separate prompts in
an interactive invocation share one action. Failover requests without an explicit
action receive `action_identity_required`. Native lifecycle certification remains
unresolved; a provider terminal event completes a response, never the action.

Control calls require a process-local capability. `POST /__subswitch/actions` accepts
`client` and `conversationId`, and returns `id` and `ingressPrefix`. Completion closes
admission, finishing after admitted requests settle; cancellation aborts them. The
capability is private and never forwarded or logged. `serve` publishes it in an owner-only
file under `~/.cache/subswitch/actions/<port>/control.json`. The wrapper attaches to that
relay, preserving history across invocations; without a running relay it creates an isolated
relay for the invocation. A restart clears the replay cache.
Complete portable history can start a new action. Durable resume is outside Wave 1.

When an action completes, it rejects new requests and waits for admitted requests.
Cancellation closes active requests and stops their wait for credentials.

A target and branch own each replay signature. The relay refuses opaque replay across profiles.
The shared replay cache holds up to 2,048 entries and 32 MiB. Each active attempt has
its own copy of the state it needs, with the same limits. The shared cache can evict
the least recently used entries at publication. If a batch alone exceeds the limits,
publication fails. Active actions and affinities have separate limits.
Explicit routes support text and native tools. The relay refuses unsupported multimodal
and compaction content before inference.

## Selection and recovery

Recognized quota/rate-limit failures may advance through the ordered chain before
commitment. Overload and transport require explicit `transientTriggers`. Unknown,
auth, permission, invalid request, protocol and cancellation failures stop selection.
The stream commits on its first valid deliverable event. A later failure cannot replace
that stream. Error inspection and discarded prefixes are bounded; tool completion is
withheld until a validated terminal. No stream is aggregated to repair ordering.

Recovery uses ordinary actions with a single half-open reservation, initial 60-second
cooldown, exponential backoff capped at 15 minutes, and injected jitter. A successful
probe changes subsequent-action preference; active fallback affinities remain pinned.
Independent quota observations survive success as historical blockers with a
serviceability overlay. Reset timestamps are never manufactured from window names.

The automatic metadata driver stays disabled. Recovery uses normal requests. The optional metadata coordinator
supports single-flight queries with 60-second minimum spacing, 8-second timeout and
four concurrent queries. Local CLI-server usage is a separate interface. No background
inference, credit purchase, extra-usage enablement or spending-setting mutation occurs.

Discovery is `subswitch models --schema-version 3 --client claude-code --json`. Listing does not read credentials, refresh auth or query usage. Account
availability is reported as unknown.

## Natural limit-response recording — 2026-10-12

The serve entrypoint enables a private limit/error recorder. Inspect observations
with `subswitch limits --json` (or `--port <n>`). Records live under
`~/.cache/subswitch/limits/<port>/`; `SUBSWITCH_LIMIT_DIR` changes the root and
`SUBSWITCH_LIMIT_RECORDING=0` disables recording. Programmatic servers opt in with
`withLimitRecorder`. Recordings never supply routing or quota state.

Upstream HTTP and SSE errors retain sanitized JSON structure
and known public error codes. The recorder retains only allowed retry/reset headers
with valid values. The configured product, model, ingress/protocol, credential kind,
attempt order and hashed profile/route/scope identify the observation when available.
The recorder excludes free text, unknown string codes/field names, prompts, tools,
credentials and opaque replay. It uses fingerprints for unknown codes.
Nothing is uploaded and no real quota is deliberately exhausted.

Capture is capped at 64 KiB, projection at depth 5 / 128 nodes, pending writes at 32,
and storage at four 2 MiB files per port. Directories/files are owner-only; unsafe
symlinks/hardlinks and foreign ownership are rejected. Compressed HTTP error decoding
is bounded and coordinated with shutdown. Capture/IO failure does not replace an
upstream response or enable fallback. Normal output is not recorded.

Synthetic tests cover native HTTP bytes and immediate SSE delivery. The recorder marks
oversized, truncated or unreadable bodies. For compressed native SSE payloads, the
recorder reports a partial observation and does not inspect the body.
Existing translated error-inspection limits remain in place.

SSE quota classification now carries validated `Retry-After` into the quota store,
matching HTTP failures. An injected-clock test proves that a one-hour provider
constraint is not bypassed by the initial cooldown. Recorder fixtures and benchmarks
are **synthetic**. They establish no natural exhaustion/reset or complete
provider-specific window contract.

Automatic re-entry selects a recovered subscription for a subsequent eligible
explicit action, keeping active fallback actions pinned and completed tools intact.
Queued-job/session auto-resume after exhaustion, interrupted-stream restart and
durable relay restart/resume remain outside Wave 1.

## Evidence and unresolved acceptance

`wave1-evidence.json` records past product, protocol, credential kind, date, version
and evidence class. It is historical evidence, not current route qualification.
The dated JSON evidence files retain their original facts. Unit fixtures are **synthetic**.
The live Claude subscription control and Claude → OpenAI subscription tool control passed
on Claude Code 2.1.296. The explicit OpenAI subscription profile also passed a real native
child read and continuation.

### Historical Codex client results

The simulated Codex 0.162.1 control passed HTTP and WebSocket tool execution,
child delivery, same-child follow-up and parent delivery. It used fabricated
upstream responses and credentials. It also passed with an unrelated explicit route
and with an action-scoped invocation over both transports. With an injected HTTP 426,
the scoped run had 14 rejected upgrades and four client retries before inference.
The unscoped control without an explicit route had two rejected upgrades and no retries.

The WebSocket control with real OpenAI and Claude subscriptions passed a second native read on the same child.
The final HTTP control used a synthetic WebSocket 426 and real upstream inference.
The first child read passed. The follow-up failed with `mid_history_instructions_unimplemented`.
Two bounded diagnostic runs reproduced an unrecognized developer instruction after the first child answer.
It did not match the initial instructions or the pinned source's factual clock markers.
Earlier successful runs do not replace this failure.

### Current scope

Basic protocol probes do not certify tools, replay, native orchestration, quota exhaustion or model equivalence.

Provider-key profiles and paid fallback are outside the supported scope.
Live evidence is required for the specific supported Claude Code route claims.
Synthetic quota injection must remain distinct from real provider behavior.
DeepSeek remains blocked on the relevant Wave 1 exit criteria.
