# Limits

Each provider page also has the limits of its route. See [Providers](providers.md) and [Grok Build limits](providers/grok.md#grok-build-config-keys-and-limits).

## Known limitations

- The live check of the Grok Build route did not cover a wait near 55 minutes, `grok-4.5` or an operating system other than macOS. The route runs one Grok process for each chat, and it takes no images or documents.
  See [Grok Build tool calls and chats](providers/grok.md#grok-build-tool-calls-and-chats).

- [Token counts on the Codex leg](providers/codex.md#token-counting-on-the-codex-leg) are estimates, not exact counts.
- `max_tokens` is not forwarded: the Codex backend rejects `max_output_tokens`
  with a 400 (verified live). Server-side truncation still maps to
  `stop_reason: "max_tokens"`.
- The Codex backend API is undocumented and can change without notice; unknown
  SSE event types are logged at debug level and ignored.
- One subswitch instance holds the reasoning cache in memory; restarting it
  mid-conversation degrades the next Codex turn to a cache miss.
- The Together AI route is not live-verified. Some Together wire details, such as
  stream usage and `tool_choice` values, are not confirmed. The prices, the image
  support and the max output of the six registered Together models are UNCONFIRMED
  until the live check runs. The Together key stays in
  process memory until the relay stops. The output cap does not limit input tokens.
- The wire recorder is HTTP-only. It inspects explicit SSE responses and successful
  streamed `POST .../responses` requests whose upstream omits `Content-Type`; other
  missing-header responses remain transparent pass-through.
- The Kimi route has a capped live check with the model `kimi-for-coding` (2 runs on
  2026-11-29, the same result).
  - The 6 HTTP probes through SubSwitch passed: stream, JSON, tool call, tool result,
    `count_tokens` (a local estimate) and cancel.
  - One renewal of the Kimi sign-in returned a success status in each run.
  - In the Claude Code run, a Claude Code subagent on Kimi made a tool call, and Kimi got
    its result. The subagent gave the expected value. The session had no error reply.
  - The parent Claude model added words around that value in its final answer. So the
    exact text match of the check did not pass.
  - Claude Code printed an `unrecognized_model` notice for `kimi-for-coding`.
  - For the 2026-12-06 checks, see [Kimi models](providers/kimi.md#kimi-models).
- SubSwitch supports the sign-in files of Kimi CLI versions 0.38.0 to 2.7.2. It refuses
  other file layouts.
- One SubSwitch process supports one Kimi account. The error-text scrub keeps only the
  current and the previous Kimi token.
- SubSwitch cannot detect `KIMI_DISABLE_OAUTH_LOCK` in the Kimi CLI environment. Do not
  set it while SubSwitch uses the same sign-in, because both can then renew at the same
  time and end the sign-in.
- A Kimi home folder made under umask 002 is open to group writes, so SubSwitch refuses
  its sign-in file. Run `chmod g-w` on the folder, or use umask 022 before `kimi login`.
- The Kimi device id is new for each SubSwitch process.
- Kimi does not support `accessProfiles` (configVersion 2) routes.
  Select a Kimi model directly or with a model redirect.
- The Kimi route has no failover, also after the first turn of a conversation. A Kimi
  failure goes back to the client.
- Kimi gets no `anthropic-beta` value. A value is added only after a live check shows that Kimi
  accepts that value.
- The [local Ollama route](providers/ollama.md#ollama-local-models) has no live verification yet. It is for Claude Code only.
