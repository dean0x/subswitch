# Together AI

## Together AI (paid API key)

> **This route costs money.** Together AI bills each request per token to your own
> Together API key. Direct requests require a `providers.together` block.
> An active metered [model redirect](../redirects.md#model-redirect) to Together can use your balance without that block.
> A Together model name is a `together:<model-id>` name, or the id or
> family name of a [registered Together model](#together-models).

The live check against the Together API is not complete. See [Together live check](#together-live-check).

Set the model of a Claude Code subagent to `together:<model-id>`:

```yaml
---
name: together-worker
model: together:<model-id>   # replace with a Together model ID available to your account
---
```

- SubSwitch offers four Together models (see [Together models](#together-models)).
  The full id and `together:<id>` of each row route to Together. If a row has a
  family, its family name and `together:<family>` also route to Together.
  **All of these names use your Together balance.**
- A Together model ID that is not in the table routes to Together only with the
  `together:` prefix. Without the prefix, it does not route to Together.
- `subswitch models` shows the four rows, then the `together:<model-id>` pass-through line
  with the output cap.
- The ID must start with a letter or digit, use only letters, digits and `. _ / : -`, and
  have at most 200 characters. Any other name after `together:` gets a local 400
  (`Invalid model id after the together: qualifier.`). Nothing goes upstream.
- SubSwitch translates the request to Together Chat Completions
  (`<baseUrl>/chat/completions`) and translates the reply back to Anthropic Messages.
  It makes one attempt per request and does not retry. `count_tokens` gets a local
  estimate and makes no upstream call.

### Together models

| Model | Full id | Family | Context (tokens) | Max output (tokens) | Images | Price in / out (USD per 1M tokens) |
|---|---|---|---|---|---|---|
| DeepSeek V4.1 Flash | `deepseek-ai/DeepSeek-V4.1-Flash-1017` | `deepseek-v4.1-flash` | 1,000,000 | 16,384 (UNCONFIRMED) | yes (UNCONFIRMED) | 0.30 / 1.20 (UNCONFIRMED) |
| GLM-5.3 | `zai-org/GLM-5.3` | `glm-5.3` | 1,048,575 | 16,384 (UNCONFIRMED) | no (UNCONFIRMED) | 1.26 / 3.96 (UNCONFIRMED) |
| GLM-5.3 Flash | `zai-org/GLM-5.3-Flash` | `glm-5.3-flash` | 1,048,575 | 16,384 (UNCONFIRMED) | yes (UNCONFIRMED) | 0.15 / 0.50 (UNCONFIRMED) |
| Kimi K3.1 Pro | `moonshotai/Kimi-K3.1-Pro` | none | 1,048,576 | 16,384 (UNCONFIRMED) | yes (UNCONFIRMED) | 2.00 / 10.00 (UNCONFIRMED) |

Together stops these two models. SubSwitch does not offer them:

| Model | Full id | Family | Together stops it on |
|---|---|---|---|
| DeepSeek V4 Pro | `deepseek-ai/DeepSeek-V4-Pro-0813` | `deepseek-v4-pro` | 2026-12-09 |
| Qwen3.8 Flash | `Qwen/Qwen3.8-Flash` | `qwen3.8-flash` | 2027-01-04 |

- The dates come from the [Together deprecations page](https://docs.together.ai/docs/deprecations). It names no replacement.
- Before its date, a model still works with its old names. From that date (UTC), the route answers each of these names with a local 400
  that lists the names that work. Nothing goes upstream.
- `models --json` lists both with `retired: true`. `doctor` reports each agent that uses one of them, and lists the names that work.
- Kimi K3.1 Pro has no Together family name so that Together and Kimi Code use distinct model names.
- The ids, context windows and prices come from Together's public model pages. The
  live check has not run yet, so no price and no image value is confirmed. Each of
  these values has the mark UNCONFIRMED. Check the price on Together's pricing page
  before you use a model.
- Together states no max output value for these models. SubSwitch uses its default
  output cap, 16,384 tokens, as the max output of each row. This value is UNCONFIRMED
  too. SubSwitch sends the smallest of the request `max_tokens`,
  `providers.together.outputCap` and this value.
- If a model does not support pictures, the relay rejects a user picture with HTTP 400
  (`Together model does not support images`). Nothing goes upstream.

### Together key

For a foreground or detached relay, SubSwitch reads the key from one of two sources:

1. `TOGETHER_API_KEY` in the environment of `subswitch serve`.
2. On macOS only, when `TOGETHER_API_KEY` is not set: the Keychain item with service
   `Subswitch Together API key` and account `subswitch`.

Add the Keychain item with this command. Keep `-w` last with no value: `security` then
prompts for the key, so the key stays out of your shell history and the process list.
Never type the key on the command line.

```sh
security add-generic-password -s "Subswitch Together API key" -a subswitch -w
```

- For a manual relay start, set `TOGETHER_API_KEY` only in the environment that starts `subswitch serve`.
  Do not put it in Claude Code settings or in a shared shell profile.
  `subswitch run-action` removes it from the native client's environment.
- The macOS login service uses only the Keychain item. It ignores `TOGETHER_API_KEY`.
- For other relays, a set `TOGETHER_API_KEY` takes precedence, even if its value is malformed.
- Each Together handler reads the key on its first request and keeps it in memory.
  If a reload changes the Together settings, the new handler reads the key on its first request.
  To use a new Keychain key without a config change, run `subswitch restart`.
  A restart keeps the old relay's environment. For a new `TOGETHER_API_KEY`, [stop the relay](../cli.md#stop-a-relay) and start it again.
  For the login service, use the [service restart command](../cli.md#macos-login-service).
  The Keychain read has a 10 s limit. A failed read is not kept: the next Together
  request tries again, so macOS can ask again.
- The key goes only to the Together host, as `authorization: Bearer <key>`. Client
  credentials and client headers never go to Together. The key is not in logs, error
  bodies, `doctor` output, `models --json` or `/__subswitch/health`.
- A missing or malformed key gives a local 401 (`Together key is missing.` or
  `Together key is malformed.`, then the env var and Keychain item names).
  No request goes to Together. Neither case causes the relay to switch to Claude.
  A key is malformed if it has fewer than 16 or more than 512 characters, or has whitespace, control or non-ASCII characters.
  The relay removes one trailing newline.
- `subswitch doctor` reads the key and shows only its source: `OK (env)` or
  `OK (keychain)`. A Together provider block, agent pin or active redirect requires a usable key.
  If one of these needs the key and no key is usable, the check fails.
  `subswitch models` and the health endpoint never read the Keychain.

### Together spend

Together has no budgets and no per-key spend caps, and SubSwitch has no spend counter.

- Use a small prepaid balance and turn auto-recharge off. A prepaid account stops at a
  zero balance, but Together meters usage with a delay, so spend can overshoot the
  balance.
- `providers.together.outputCap` (default `16384` tokens) bounds output only. SubSwitch
  sends the smaller of the request `max_tokens` and the cap (the cap when the request has
  none), and logs `output_cap_clamped` when it lowers the value. Nothing in SubSwitch
  bounds input tokens; only the model's context window does.
- Worst case, with per-token prices from Together's pricing page for the model:

  ```
  worst-case cost = requests × (input tokens × input price + outputCap × output price)
  ```

  Count every request. A Claude Code agent sends one request per model turn, and each
  tool call adds a turn. Use the largest input that you expect, up to the model's
  context window.
- When the balance is too low, Together returns 402. SubSwitch then returns a 402 with
  `Together account balance is insufficient. Add funds before you retry.` and
  `x-should-retry: false`, so the client does not retry. After a top-up, Together can
  continue to return 402 for up to 5 minutes.
- An upstream 504 or 524, and the SubSwitch timeout 504, also send `x-should-retry: false`.

### Together data

Each Together request sends the conversation to Together: the system prompt, the
messages, the tool definitions, the tool results (which can hold the contents of files
that tools read) and supported user pictures. Together's terms and data policies apply to this data.
The relay replaces each picture in a tool result with a short text.
If the model supports pictures, the relay also replaces each user picture that has an invalid source.
If one request needs more than 1,500 replacements, the relay returns HTTP 400. Start a new session.
Together thinking is not shown to the client. SubSwitch keeps the reasoning of a turn in
process memory and sends it back to Together on the next request of the same
conversation:

- Every Together model gets the reasoning of a turn with tool calls back with that turn.
- Kimi K3.1 Pro also gets the reasoning of a text-only turn (a turn with no tool call)
  back. SubSwitch sends it only when the text of that turn in the request is an exact
  match of the stored answer. A changed character or an extra text block sends no
  reasoning.
- Each Together model, an unlisted `together:` model too, gets the reasoning back in the
  `reasoning_content` field of the assistant message.
- Reasoning above the per-turn bound (`reasoningCache.maxTurnBytes`, 1 MiB by default),
  or in a request that SubSwitch cannot link to a conversation, is not kept and is not
  sent back.

A model can use the whole `max_tokens` limit for reasoning and return no text and no tool
call. SubSwitch then returns an error with type `invalid_request_error`, not an empty
answer. `N` is the `max_tokens` value that SubSwitch sent to Together:

```
Together model used the whole max_tokens limit (N tokens) for reasoning and returned no answer. Raise max_tokens or providers.together.outputCap, or use a model that reasons less.
```

- A non-stream request gets a 502 with `x-should-retry: false`, so the client does not
  retry.
- A stream request gets an SSE `error` event with this text. The 200 headers are
  already sent, so this reply can not carry `x-should-retry`.
- When the reply has answer text, SubSwitch returns that text with
  `stop_reason: "max_tokens"`, and no error.

### Together local access

SubSwitch listens on `127.0.0.1` and has no local token. **Any local process can use the Together routes that you enable.** The [`Host`/`Origin` gate](../../SECURITY.md#loopback-hostorigin-gate) stops web
pages, not local processes. Keep the Together balance small.
When you do not use Together, stop the relay. For the login service, use `subswitch service uninstall`.

### Together configuration

To enable direct Together requests, add `"providers": { "together": {} }` to your user config.
An explicit metered redirect permits Together only for that rule.

The whole `providers.together` block loads only from the user configuration
(`$XDG_CONFIG_HOME/subswitch/config.json`, default `~/.config/subswitch/config.json`) or
from the file that `SUBSWITCH_CONFIG` names. A project `subswitch.config.json` that sets
`providers.together`, even to `{}` or `null`, fails at load. Do not copy the
`providers.together` block of the example config into a project file.
Without the block, the relay answers direct requests with a local 400 and reads no key.
Metered redirects use the default settings.

```json
{
  "providers": {
    "together": {
      "outputCap": 8192
    }
  }
}
```

`providers.together.baseUrl` defaults to `https://api.together.ai/v1`. With
`providers.together.allowInsecureBaseUrl: true`, SubSwitch also accepts
`api-inference.together.ai` and `us-api.together.ai` on the default HTTPS port.
Together charges more for the US-only host `us-api.together.ai`.
SubSwitch accepts loopback URLs for tests. All other hosts, such as `api.together.xyz`,
prevent relay startup. A URL with userinfo, a query or a fragment fails at load.
The [config reference](../configuration.md#config-reference) lists every `providers.together` key.

A workspace file can name a Together model, for example in a project
`.claude/agents/*.md` file or a project Claude Code settings file. The name can be a
`together:` name, or the id or family name of a registered Together model. When a key is
available, those requests spend your Together balance and send the conversation to
Together. Before you use Claude Code in a cloned repository, check its agent files and
settings for Together model names. `subswitch doctor` lists a Together agent pin only
when no usable key is found or when Together removes the model.

### Together live check

`npm run probe:together` runs a bounded live check against the Together API. It sends
paid requests with your key, so it needs your spend ceiling in USD before it starts.
`npm test` and CI do not run it. See
[Together live check (paid)](../../e2e/gates/README.md#together-live-check-paid) for the
command, the bounds and the worst-case cost.

The live check has not run yet. Until it runs, the prices, the image support and the max
output of the [registered Together models](#together-models) stay UNCONFIRMED.
