# subswitch

[![CI](https://github.com/dean0x/subswitch/actions/workflows/ci.yml/badge.svg)](https://github.com/dean0x/subswitch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node 22.15+ or 24+](https://img.shields.io/badge/node-22.15%2B%20or%2024%2B-brightgreen.svg)](https://nodejs.org/)

**Route native sub-agents between Claude Code and Codex, using your subscriptions.**

SubSwitch is a local protocol bridge. Claude Code can delegate a sub-agent to an
OpenAI model; Codex can delegate a native sub-agent to a Claude model. Routing is
selected by the requested model. The originating client keeps its agents, tools,
permissions, and execution loop.

## Model-based routing

- **Claude Code → Codex:** SubSwitch translates registered OpenAI models and aliases
  to Responses.
- **Claude Code → Anthropic:** By default, SubSwitch sends the request body to Anthropic unchanged.
  For a named match on this path, SubSwitch replaces the model value with `claudeModel` and adjusts `content-length` as needed.
  It preserves all other body bytes. An off named rule still selects `claudeModel`, but it cannot use a fallback.
  A [model redirect](#model-redirect) can send a request to a different provider.
- **Claude Code → Together AI (paid):** Direct requests require a `providers.together` block.
  With this block, `together:<model-id>` names, registered Together IDs and registered family names go to Together Chat Completions.
  Together charges your balance for each request.
  Claude Code is the only supported client for this route; the Codex client integration
  does not route to Together. See [Together AI (paid API key)](#together-ai-paid-api-key).
- **Claude Code → Kimi Code:** A Kimi request uses your Kimi CLI sign-in.
  The global region does not need a config block. See [Kimi Code](#kimi-code-kimi-cli-sign-in).
- **Claude Code → Cursor CLI:** A Cursor request uses your Cursor CLI sign-in. No config block is required.
  Paid models need explicit opt-in and can incur charges. See [Cursor (CLI)](#cursor-cli).
- **Claude Code → Z.ai:** Select a qualified `zai:` model after you opt in.
  Read the [Z.ai terms and setup](#zai-glm-coding-plan) first. The live protocol check is still pending.
- **Claude Code → agy:** Opt in with `subswitch login agy` and use a listed `agy:` name.
  See [agy (per-turn route)](#agy-per-turn-route).
- **Claude Code → Ollama:** Use an `ollama:` model name for [local models](#ollama-local-models).
  This route is on by default. A live check is still pending.
- **Claude Code → Devin CLI:** See the [opt-in Devin route](#devin-per-conversation-route) for `devin:` names.
- **Codex → Claude:** registered Claude models and aliases are translated to
  Messages. OpenAI models continue to OpenAI. Reverse-enabled sessions adapt the
  collaboration namespace so cross-provider task messages are readable.

Default routing does not switch models or billing modes after a failure.
Opt-in explicit routes can select another subscription profile before response commitment.
Unknown models retain their originating provider's fallback behavior, except that an unregistered
`claude-*` or `claude:*` name sent by Codex is refused rather than forwarded to OpenAI. Native
settings and client binaries are not patched or downgraded.

```
Claude Code ──► SubSwitch ──► OpenAI for selected OpenAI models
                         ├─► Together for together: models (your paid key)
                         ├─► Kimi for Kimi models
                         ├─► Cursor CLI for cursor: models
                         ├─► Z.ai for zai: models (opt-in)
                         ├─► agy for agy: models (opt-in)
                         ├─► Ollama for ollama: models (local)
                         ├─► Devin CLI for devin: models (opt-in)
                         └─► Anthropic for other requests

Codex ───────► SubSwitch ──► Anthropic for selected Claude models
                         └─► OpenAI for other requests
```

## Model redirect

Use `modelRedirects` to select the provider for an exact Claude Code model name.
A rule can affect both the main session and subagents. It does not affect the Codex client.
A live check covered one Codex target (`codex:gpt-6.2-sol`) with one main turn and one subagent turn.
The Kimi and Together targets and longer sessions had no live check.

**Pictures.** The provider of the target route also gets the pictures in the conversation.
This includes pictures from earlier Claude turns. It also applies to a rule that you made in an earlier Subswitch version.
Together and Ollama get a short text in place of each picture in a tool result.
To keep pictures from these providers, turn the rule off. See [Pictures on the Codex route](#pictures-on-the-codex-route) and [Together data](#together-data).

> **The Claude Code harness works best with Claude models.** The target can have a
> smaller context window. The target does not receive Claude's signed `thinking`
> and `redacted_thinking` blocks. Start a new Claude Code session after each rule change.

### Turn a redirect on or off

1. Add a rule to your [user config](#configuration) or to a file selected with `SUBSWITCH_CONFIG`.
   A project config cannot set `modelRedirects`, even to an empty object.
   This example sends requests for `claude-opus-5-5` to the Codex backend:

   ```json
   {
     "modelRedirects": {
       "claude-opus-5-5": { "target": "codex:gpt-6.2-sol" }
     }
   }
   ```

2. Run `subswitch doctor` with the same config file as the relay.
   Check the `redirect:` rows for the file rules.
   If the active rules differ from the file rules, `doctor` shows `live redirect:` rows.
3. Wait at least 1 s after the file write.
   Start a new Claude Code session on the source model.
   The relay can apply valid rule changes with no restart. See [Reload the config](#reload-the-config).

To turn a rule off, set `"enabled": false`. A disabled named rule still selects its Claude model.
To stop that model selection too, remove the rule.
Check the file rules with `subswitch doctor`. Wait at least 1 s after the write. Start a new Claude Code session.

### Rule and request behavior

- Use the exact source name that Claude Code sends. A rule for `opus` does not match `claude-opus-5-5`.
  A `target` rule requires a reserved Claude name. A `primary` rule can also use a [named source](#use-a-named-source-for-a-subagent).
  A source cannot also be a `routes` key.
- Use `provider:model` for the target. Use a registered ID or a built-in family such as `codex:sol`.
  Redirects ignore config aliases. An explicit route name or another Claude model cannot be a target.
  An `ollama:` target does not need a provider block. Its model must pass the local checks at request time.
  If Ollama is off, the relay keeps the rule and `doctor` shows a `redirect warning:` row.
  A request that the rule sends to Ollama then gets a local 400 that names the rule.
  A `cursor:` model cannot be a target.
  Kimi needs a `providers.kimi` block. The relay refuses an invalid active rule at startup.
- An enabled redirect to a removed Gemini model loads as a dead rule. It does not match requests.
  The banner and `doctor` mark the rule as dead. A disabled rule stays off.
- The health reply includes `modelRedirects` only if the relay has rules.
  This list includes disabled and dead rules.
- **Paid use requires opt-in.** Direct requests require a `providers.together` block. Use `together:<model-id>` for an unregistered model.
  If a rule to a paid target has `"metered": true`, requests for the rule's Claude source model can incur charges.
  See [Together spend](#together-spend).
- If a request matches a `target` rule, it never reaches Anthropic. This rule has no fallback list.
  `POST /v1/messages` uses the target model. `POST /v1/messages/count_tokens` gives a local estimate.
  Other `/v1/messages` paths that match this rule get a local 400.
- For a `target` rule, the response `model` is the target ID, not the source name.
  For a `target` rule to Codex, the relay uses the model ID from the upstream reply if it is present.
- If a body exceeds `limits.maxBufferedBodyBytes`, a `target` match on either supported path gives a local 413.
  If the relay cannot read the model from the body prefix, it skips the rule and sends the body to Anthropic.
  If any `target` rule is on or a named rule exists, the relay logs `model_redirect_unsniffed` for that request.

### Use Anthropic first, with model fallback

Use a `primary` rule to keep Anthropic as the first choice. A match can reach Anthropic.
Use the same config and reload steps as for a `target` rule.

```json
{
  "modelRedirects": {
    "claude-opus-5-5": {
      "primary": "anthropic",
      "fallbacks": [
        { "target": "codex:gpt-6.2-sol" },
        { "target": "together:ORG/MODEL", "metered": true }
      ]
    }
  }
}
```

List one to three distinct `provider:model` entries in order. Use exact model IDs or built-in families, not config aliases.
For an enabled rule, the relay resolves each entry at startup and on reload. Two entries cannot resolve to the same target.
Replace `ORG/MODEL` with the exact model ID from Together.
For each paid entry, set its own `"metered": true`. Do not set `metered` on the rule.
Kimi requires `providers.kimi`. An `ollama:` fallback must pass the same local checks as a direct Ollama request.
If Ollama is off, a hop to that fallback gets a local 400 and the relay tries no later target.
The relay refuses Anthropic and Cursor as fallback targets.
An enabled rule with a removed Gemini fallback stops load with `target route was removed`.
Set `"enabled": false` to stop fallbacks for this rule.

**Triggers.** The default is `["limit"]`. Set `triggers` on a `primary` rule to opt in to other Anthropic replies.
Each list must include `limit`. Use only these values, with no duplicates:

- `limit`: HTTP 429 with at least one accepted unified status header. All accepted values in the reply must be `rejected`.
  The accepted headers are `anthropic-ratelimit-unified-status` and the `-5h-status`, `-7d-status`,
  `-7d-sonnet-status` and `-7d-opus-status` forms of that prefix.
- `overload`: HTTP 529 only.
- `server_error`: HTTP 500 or 503 only.

For example, use `"triggers": ["limit", "overload"]` to add HTTP 529.
A generic 429, blocked-model refusal, HTTP 502 or 504, transport error or error in a 200 stream does not start a fallback.
A hop requires a complete `POST /v1/messages` body and must start before the reply reaches the client.
Larger request bodies, `count_tokens` and other `/v1/messages` paths go to Anthropic without fallback.
If the Anthropic reply exceeds 64 KiB, the relay sends the original reply to the client.

**Order and return.** A new conversation tries Anthropic first. If a trigger matches, the relay checks the fallback list in order.
It skips targets in cooldown, targets with a probe in progress, and targets that do not pass the dispatch checks.
If no fallback can serve, the client gets the original Anthropic reply.
If a fallback returns an error, the client gets that error without another hop.
After a non-limit hop returns an error, the client does not get the original Anthropic error.
The client does not run its overload retry for the original error.

After a successful limit hop, the next tool turn tries that target first.
A hop for `overload` or `server_error` does not pin the conversation to the fallback target.
If the hop serves the request, the relay clears the older pin for that conversation unless a newer pin exists.
The next tool turn can return to Anthropic.
If Anthropic refuses that turn as invalid, the relay returns the refusal and the subagent run ends.
In the live check of 2026-12-02, Anthropic accepted a tool result for a Codex `tool_use` after an `overload` hop (HTTP 200).
That was one run with one `Read` call. It does not prove that Anthropic always accepts such a turn.
A new user text turn with no tool result tries Anthropic again if it is ready or can accept a recovery probe.
If Anthropic is still unavailable, that turn uses list order and can move from a later fallback to an earlier one.

Only a recognized Codex limit starts a cooldown for a ready fallback. The relay skips that target until the cooldown ends.
Together and Kimi do not record limits for this rule. An ordinary 403 or 500 can leave the same fallback eligible for the next request.
The relay caps limit cooldowns at one hour. An ordinary `overload` or `server_error` reply starts no cooldown.
If an Anthropic recovery probe gets an `overload` or `server_error` reply, the relay caps the wait before the next probe at 60 seconds.
A `limit` reply keeps the one-hour cap.
A restart clears cooldowns and conversation pins.
A reload keeps a fallback pin if its source still has a `primary` rule with the same target.
If the rule loses the target, the relay drops that pin. A request that finishes later cannot restore it.

Use **one account per relay**. Two Anthropic sign-ins share the same cooldown for a source model.
A capped live check on 2026-12-02 covered the fallback route and the opt-in triggers, with `codex:gpt-6.2-sol` as the target.
In that check, a local injector sent a synthetic 429, 529 and 500 in place of Anthropic. Real Anthropic and real Codex served the other requests.
The `limit` hop, the tool-turn pin, the recovery probe and the return to Anthropic passed.
The `overload` and `server_error` hops passed with no pin.
The Anthropic limit signature still has no live confirmation. A real 529, 500 or 503 from Anthropic had no live check.
Tests also cover the opt-in triggers and the limit path. See the [model fallback probe](e2e/README.md#model-fallback-probe).

**Cost and context.** An HTTP 500 or 503 can follow a full inference. The same request can run twice.
A metered fallback bills each hop it serves.
Each affected session can start a cold cache on the other provider.
The target gets the full context apart from signed `thinking` and `redacted_thinking` blocks.
A paid target can charge for that full input and its output. See [Together spend](#together-spend).

**Pictures.** The provider of each fallback target that the relay tries also gets the pictures in the conversation.
This includes pictures from earlier Claude turns. It also applies to a rule that you made in an earlier Subswitch version.
Together and Ollama get a short text in place of each picture in a tool result.
To keep pictures from these providers, turn the rule off. See [Pictures on the Codex route](#pictures-on-the-codex-route) and [Together data](#together-data).

**Reports.** The fallback reply names the target model.
The serve banner and `subswitch doctor` list the targets in order for enabled file rules.
Both show triggers only if the list differs from the default.
Health shows the number of targets, the Anthropic state and non-default triggers, but not the target IDs.
For a named rule, health also reports `claudeModel`.
An older CLI can detect a newer relay but cannot verify live redirect rules if health reports named sources or non-default triggers.

### Use a named source for a subagent

Use a named `primary` rule to give a subagent its own fallback list.
Put `model: review-with-fallback` in the agent file. The relay matches the rule only if Claude Code sends that exact name.
A capped live check on 2026-12-02 passed for a named rule with `claudeModel` `claude-haiku-5-5`.
In that check, the client sent the named source with `--agent`. Real Anthropic accepted the rewritten body.
The relay logs kept the named source. The limit hop, pin and return to Anthropic passed as for a reserved source.

```json
{
  "modelRedirects": {
    "review-with-fallback": {
      "primary": "anthropic",
      "claudeModel": "claude-opus-5-5",
      "fallbacks": [{ "target": "codex:gpt-6.2-sol" }]
    }
  }
}
```

- Use a Claude catalog ID for `claudeModel`. Tier names, bracket forms and IDs outside the catalog do not qualify.
  A new Claude model needs a subswitch release that lists it. Do not set `claudeModel` on a reserved source.
- Choose a source of at most 128 characters. Start with a lowercase letter or digit.
  Use only lowercase letters, digits, `.`, `_`, `[`, `]` and `-`.
  Do not reuse a model ID, model family, provider alias, Claude ingress alias or explicit `routes` key.
  The config load fails on a collision, even if the rule is off. A registry upgrade can cause this failure by design.
- A named match uses the rule, not an explicit route or alias. Explicit routes stay in the separate schema 3 contract.
  The relay does not match the replacement model against another rule. Rules do not chain or apply to Codex client ingress.
- The relay replaces only the `model` value for Anthropic and adjusts `content-length` as needed. Logs keep the original name.
  Set `"enabled": false` to keep the model rewrite but stop all fallbacks for this name.
  `subswitch doctor` accepts this name in an agent file whether the rule is on or off.
  On a machine without the rule, the name resolves like any other model name.
- Fallback pins and the Anthropic cooldown are per source name, not per `claudeModel`.
  Two named rules for the same Claude model do not share pins.
- The relay also rewrites `count_tokens` and bodies above `limits.maxBufferedBodyBytes`. Neither can use fallback.
  For a buffered named match, two top-level `model` keys give a local 400 with no upstream request.
  Above the buffer limit, the relay can rewrite only a first top-level `model` field that fits in the first 8 KiB.
  If the prefix does not identify a model, the relay sends the body unchanged to Anthropic. If a match cannot be rewritten, it returns 400.
  The relay cannot detect a duplicate in the rest of the streamed body. Only Anthropic can receive that body.

### Switch to Claude when a provider sign-in fails

Set `authFallbacks` in the user config or the file that `SUBSWITCH_CONFIG` names. A project config cannot set it.
An older relay refuses a config file with this key.

```json
{
  "authFallbacks": {
    "terra": { "claudeModel": "haiku" },
    "gpt-6.1-terra": { "claudeModel": "claude-haiku-5-5" }
  }
}
```

- Use the model name exactly as the client sends it. A short name and its full ID are two separate keys.
  In this example, `terra` resolves to `gpt-6.1-terra`. Each key selects only its own entry.
- The key must resolve to a non-Claude provider target. The request must use that same target.
  Without a matching entry, the relay does not switch.
  A catalog ID is not required. A redirect does not let a request use the entry for its destination name.
- Use a Claude catalog ID or one of the Claude families `opus`, `sonnet` and `haiku` for `claudeModel`.
  The relay resolves the family when it switches. It does not apply user aliases or model redirects to that choice.
- The relay checks up to 64 entries in file order. The one-based position counts all entries, even ignored entries.
  A repeated source key rejects the config, even if one spelling uses JSON escapes.
- The relay ignores an entry if the source does not resolve, its provider is off, or the Claude model is not valid.
  A Kimi or Cursor source does not need a provider block. An explicit off setting excludes the source.
  Together needs its block for direct requests and for this table.
  Z.ai, `agy`, and Devin cannot be sources. A `zai:`, `agy:`, or `devin:` entry fails config load.
  The relay ignores an `ollama:` source, because a local model has no sign-in.
  A request for a removed Gemini model gets the removal reply, not a switch to Claude.

| Provider | When the relay can switch to Claude |
| --- | --- |
| Codex, Kimi, Together | A final model call returns HTTP 401. |
| Cursor | The relay does not switch on a Cursor failure. |

A missing or expired sign-in returns the provider's sign-in instructions. It does not cause a switch.
Run the command for your provider in your own terminal:

| Provider | Sign-in command |
| --- | --- |
| Codex | `codex login` |
| Kimi (global) | `kimi login` |
| Kimi (mainland China) | `kimi login --region mainland-cn` |
| Cursor | `agent login` |

After you sign in again, retry the request. The next request can use the new sign-in without a relay restart.
An HTTP 401 from a setup call or a token service does not qualify.
An HTTP 403 from the model call does not cause a switch. The relay never switches after it starts the client reply.
Only complete Claude Code `/v1/messages` requests within `limits.maxBufferedBodyBytes` can switch.
The switch does not apply to `count_tokens`, a primary-rule hop, or the Codex client ingress.
A duplicate key on the message path stops the switch. The client gets the normal provider reply.

Any `thinking` or `redacted_thinking` block in the history stops the switch, even if a Claude model wrote it.
For example, a `/model` change in the same session does not remove blocks from a turn with extended thinking.
If the switch would run without that block, the client gets the normal provider error with this sentence added:

> The switch to Claude did not run because the conversation holds thinking blocks.

If the switch runs, the relay sends one request to Anthropic with the client's sign-in.
It changes only the model value in the request body. It keeps the history and does not retry if Anthropic refuses the request.
The relay leaves Claude's reply body unchanged. The switch appears in the `auth_fallback` warning and the `auth_fallback:{provider}` route label.
With thinking on, Anthropic may refuse a tool turn that has no thinking block. This case has no live confirmation.
See [Log events](#log-events) for the switch, ignored entries and the history stop.

## Requirements

- Node 22.15 or newer within Node 22, or Node 24+ (native zstd support); Node 23 is unsupported
- A claude.ai subscription login in Claude Code (no `ANTHROPIC_API_KEY` set)
- Codex CLI logged in (`codex login` → `~/.codex/auth.json`)
- Optional, for the paid Together AI route only: your own Together API key
- Optional, for `ollama:` models: a supported [local Ollama install](#ollama-local-models)

## Quick start

**1. Install** — use it on demand with `npx`, or install the CLI globally:

```sh
npm install -g subswitch          # then run `subswitch <command>`
# or, without installing, prefix any command with npx, e.g. `npx subswitch serve`
```

**2. Run interactive setup:**

```sh
subswitch init
```

`init` walks you through port selection and model configuration, then writes
`ANTHROPIC_BASE_URL` into `.claude/settings.local.json` (per-developer, typically
gitignored — safe default) and saves `subswitch.config.json` in your project directory.

> **Non-interactive / CI:**
> ```sh
> subswitch init --yes --port 4141 --settings-target local
> ```
> `--settings-target local` (default) writes `.claude/settings.local.json` — per-developer,
> typically gitignored. Use `--settings-target shared` to write `.claude/settings.json`
> instead (committed, visible to all team members).
>
> `init` without `--yes` refuses to write anything when stdin is not a TTY (e.g., in CI)
> and exits with code 1. Use `--dry-run` to preview what would be written without actually
> writing — `--dry-run` works in non-TTY and CI contexts.

**3. Start the proxy and verify your setup:**

```sh
subswitch serve      # starts on 127.0.0.1:4141
subswitch doctor     # checks config + codex auth + network (exits non-zero on problems)
```

**4. Route a subagent to Codex** — add a `model:` line to the subagent's frontmatter:

```yaml
---
name: gpt-worker
model: sol   # newest Sol generation registered in your installed SubSwitch
effort: low  # optional reasoning effort (see Effort control below)
---
```

That subagent alone now runs on Codex; your main agent and every other request stay
on Claude.

### CLI reference

```
subswitch — local subscription-routing proxy for Claude Code and Codex

Usage: subswitch [command] [flags]

Commands:
  serve     Start the proxy (default command)
  stop      Stop a verified local relay
  restart   Hand over the port to this version of subswitch
  service install     Install the macOS login service
  service uninstall   Remove the macOS login service
  doctor    Check config, sign-in, network reachability, and local Ollama status
            --json   Report provider sign-in and local Ollama status as JSON. Do not use with --client.
  init      Interactive setup — wires the selected client(s)
  login zai [--accept-terms]
  login agy [--accept-terms]
  login devin [--accept-terms]
            Turn on a provider and set up its sign-in
  models    Show model aliases and checked local Ollama models
            --json   Output model registry as JSON (no color, no TTY check)
            --schema-version 3 --client <client> --json   Common route discovery
            --schema-version 4 --json   Claude Code picker catalog
  limits    Show recorded upstream limit/error formats (--json, --port <n>)
  run-action --client <client> [--conversation <id>] -- <native command>
            Scope one native invocation, including its tools and children

Flags (global):
  -h, --help       Show this help message
  -v, --version    Print version

Flags (serve):
      --verbose    Set log level to debug for this run
      --quiet      Set log level to warn for this run
      --port <n>   Override listen port (default: 4141)
      --detach     Start the proxy in its own session and print its PID

Flags (stop):
      --port <n>   Select the relay port (default: user config port or 4141)
      --by <label> Add a label to the stop request (1 to 32 lowercase letters,
                   digits, dots, underscores or dashes)

Flags (restart):
      --port <n>   Select the relay port (default: user config port or 4141)
      --by <label> Add a label to the restart request (1 to 32 lowercase letters,
                   digits, dots, underscores or dashes)

Flags (service install):
      --port <n>       Override the config port
      --config <path>  Use an absolute config path instead of the user config

Flags (init):
  -y, --yes                  Non-interactive mode — use flags + defaults
      --dry-run              Show what would be written; writes nothing
      --port <n>             Proxy port (default: 4141)
      --settings-target <t>  "local" (.claude/settings.local.json, default)
                             or "shared" (.claude/settings.json)

Flags (init, doctor, models):
      --client <client>     "claude-code", "codex", or "all"
                            init/models default to claude-code; doctor defaults to all
                            all selects supported clients; both is a compatibility alias

Examples:
  subswitch serve                      # start proxy on port 4141
  subswitch serve --port 8080          # start proxy on a custom port
  subswitch init                       # interactive setup
  subswitch init --yes                 # non-interactive with defaults
  subswitch init --dry-run             # preview what would be written
  subswitch doctor                     # check config, sign-in, and provider status
  subswitch models                     # show aliases and checked local Ollama models

Environment:
  NO_COLOR      Disable color output (also respected as standard)
  FORCE_COLOR   Force color output even when not a TTY
  CI            Non-interactive detection — init refuses without --yes
  SUBSWITCH_LIMIT_RECORDING=0   Disable private limit observations (enabled by default)
  SUBSWITCH_LIMIT_DIR           Override private observation root directory

```

**Exit codes:**

Detach, stop and restart check the PID and nonce in the relay's health response against its record.
To verify a relay, they also require a live record PID.
Health reports `inFlight`, the number of active requests outside `/__subswitch/`.
The `ollama` object reports `enabled`, `endpointId`, and `snapshotRevision` for the relay's local catalog.
A 0.14.0 CLI cannot verify a 0.15.0 relay and refuses to stop it. Use the 0.15.0 CLI to stop that relay.

| Command | Condition | Code |
|---------|-----------|------|
| `serve` | The relay stops normally after a stop signal. | 0 |
| `serve` | Startup fails, shutdown times out or the relay exits after a fatal error. | 1 |
| `serve --detach` | The command finds a verified relay. Stdout contains its PID. | 0 |
| `serve --detach` | A legacy relay responds without a record and there is no service plist. Stdout is empty. | 0 |
| `serve --detach` | `port_in_use`: A different listener answers on the port. | 1 |
| `serve --detach` | `child_exited`: The child cannot start or exits before it is ready. | 1 |
| `serve --detach` | `not_ready`: The new relay is not ready within 8 seconds. | 1 |
| `serve --detach` | `identity_mismatch`: The new relay's record or health response does not match, or its record PID is not live. | 1 |
| `serve --detach` | `unsafe_path`: The command cannot use a relay file or folder. | 1 |
| `serve --detach` | `service_not_ready`: The macOS service plist exists, but the command finds no verified launchd relay on the selected port within 8 seconds. | 1 |
| `serve --detach` | The CLI reports an argument, port, config, platform or entry point error. | 1 |
| `stop` | The relay exits, or the PID check during the wait returns `EPERM`. | 0 |
| `stop` | The connection is refused and no record exists, or the recorded PID is absent and the probe gets no answer. | 0 |
| `stop` | The relay is legacy or uses launchd, a different listener uses the port, or the relay changes before the signal. | 1 |
| `stop` | The record is unreadable, or an unanswered probe does not let the command confirm that the relay is absent. | 1 |
| `stop` | Invalid arguments, unavailable requester data, a request, signal or PID check error, or a stop wait timeout. | 1 |
| `restart` | The new relay is ready (`done`), or the selected relay already runs this version (`already_current`). | 0 |
| `restart` | The command fails. Stderr includes the boot log tail if available for a handover failure. | 1 |
| `restart` | The verified relay has no handover capability. | 3 |
| `restart` | No relay, a legacy, foreign, unverified or launchd relay, or an identity change before the signal. | 4 |
| `service install` | The command writes and loads the plist and finds a verified launchd relay. | 0 |
| `service install` | The command cannot complete the install. | 1 |
| `service uninstall` | No service exists, or the command unloads the service and removes its plist. | 0 |
| `service uninstall` | The command fails, for example if launchctl cannot confirm unload or the plist cannot be removed. | 1 |
| `doctor` | all checks pass | 0 |
| `doctor` | any check fails | 1 |
| `init` | success (interactive, non-interactive, or dry-run) | 0 |
| `init` | cancel at any prompt / empty selection / write failure / invalid flag | 1 |
| `init` | non-TTY or CI without `--yes` (fail-closed, zero writes) | 1 |
| unknown command or flag | always | 1 |

Use `doctor` without `--json` as a preflight check. It exits 1 if any check fails.
For Ollama, it reports the server status and model checks from live tags and the saved snapshot.
It looks for an install that Subswitch can start only if the server refuses the connection.
It uses the same short loopback probe as `doctor --json`. It never starts Ollama.
`init` without `--yes` refuses to write anything when stdin is not a TTY (e.g. in CI) and exits 1 immediately with no filesystem side effects.

### `subswitch doctor --json`

Use `subswitch doctor --json` for a local report. It uses the config file for this shell, not the config of the active relay.
It does not search the shell's `PATH` for provider CLIs, renew tokens, write files, or check the relay port.
It makes no network call except to check the local Ollama server when the route is on.
The Ollama check reads version and tags over one loopback connection, with a one-second deadline that includes the owner check.
On macOS, the owner check uses bounded `lsof` calls. On Linux, it reads local process and socket data.
The probe never starts Ollama or sends a model details or chat request.

The JSON line has `schema` (always `1`), `version` (Subswitch version), `checkedAt` (UTC time) and a `providers` array.
The rows are in this order: Codex (`codex`), Together (`together`), Kimi (`kimi`), Gemini (`gemini`), Cursor (`cursor`), Z.ai (`zai`), `agy`, Ollama (`ollama`), and Devin (`devin`).
The Z.ai row reports `not_checked` unless the route is on. It checks only the environment key or Keychain item presence.

| Row field | Meaning |
|-----------|---------|
| `id` | Provider ID. |
| `enabled` | Always `true` for Codex and `false` for Gemini. For Ollama, `true` unless explicitly off. For Devin, `true` only with `enabled: true`. For other providers, `true` only if their block is in the config file and not explicitly off. Kimi and Cursor can serve direct requests in auto mode even when this field is `false`. |
| `state` | Result of the local check. See the states below. |
| `expiresAt` | Access-token expiry in UTC, or `null`. It can be in the past even when the state is `signed_in`. |
| `renewable` | Whether the local sign-in record has data for a renewal. |

| State | Meaning |
|-------|---------|
| `signed_in` | The local check found a sign-in or API key. This does not confirm that the provider accepts it. |
| `signed_out` | The local check did not find a sign-in or API key. |
| `expired` | The Kimi sign-in file marks the sign-in as ended. |
| `unknown` | The command could not determine the sign-in state. |
| `not_checked` | The command did not check the provider's sign-in store. |
| `removed` | The Gemini route is not available. The command makes no Gemini check. |

For Ollama, `signed_in` means ready: the report has at least one checked local model.
If the server is stopped and Subswitch can start Ollama, the saved snapshot can still give this result. It does not confirm the server is up.
`signed_out` means that the server is stopped and Subswitch found no Ollama that it can start. `not_checked` means off. `unknown` covers every other state.
The Ollama row has `expiresAt: null` and `renewable: false`.

`doctor --json` reads and parses the Kimi sign-in file through the Kimi store, even without a Kimi block.
It takes no Kimi lock, writes no file, does not renew the sign-in and prints no tokens.

The command checks for a Cursor sign-in even without a Cursor block.
On macOS, the command queries only Keychain item attributes for Cursor. It does not read the item value.
For Cursor, it can also use one `lstat` to check for a regular sign-in file. It does not open the file.
The text doctor uses `cursor-agent status` for a configured Cursor provider. The JSON doctor never runs the Cursor CLI.
The two views use different evidence and can report different states.
The Gemini, Cursor and `agy` JSON rows always have `expiresAt: null` and `renewable: false`.
The `agy` row reports `not_checked`. It does not check the executable or sign-in.
The Devin row reports `not_checked` when off. When on, it checks for a regular sign-in file without opening it.
Its `expiresAt` is `null` and its `renewable` is `false`. The text doctor checks the CLI version and calls `devin auth status`.
Cursor `signed_out` can also mean that Cursor moved its sign-in store. Subswitch never turns a provider off because of a row state.

In a test on macOS 27.2.1 with a locked keychain, the Cursor check showed no dialog and still gave a result.
A locked keychain can still give `signed_in` because the lookup checks only if the item exists.
This result is not a macOS guarantee.

**Exit codes:**

- **0:** Stdout has one JSON line, for any provider state.
- **2:** Stdout is empty. Stderr has `subswitch: config <reason>`. The reason is `parse`, `schema`, `read`, `size` or `host`.
  Exit 2 covers every config that `serve` refuses at start.
- **1:** Stdout is empty. If you use `--client`, stderr has `subswitch: doctor --json does not accept --client`.
  If the command cannot make a report, stderr has `subswitch: doctor <reason>`.
  The reason is `provider_limit`, `output_limit` or `invalid_clock`.

### Start a relay in its own session

On macOS and Linux, use `subswitch serve --detach` to start a relay in its own session.
It can stay active after its launcher exits.
Use `--port` to select the port. Detach ignores the project config port.
The child uses the caller's current folder and can load other project settings.

If the macOS service plist exists, detach waits up to 8 seconds for the launchd relay on the selected port.
It does not start a child. Select the service port with `--port` if it differs from your config port.

On success with a verified relay, stdout contains only the PID and a newline.
If another verified relay starts first, detach can print that relay's PID.
If the version differs, stderr also shows a notice.
For a legacy relay without the service plist, stderr asks you to restart it to get the PID.
Stop that relay by its original method, then start it again. `subswitch restart` does not support a legacy relay.

On failure, stderr shows one of the reason codes above or a CLI error message.
After a child exit, stderr can also show a line from `boot.log`.
After `not_ready`, the child can stay active.

Leave `SUBSWITCH_MANAGED_BY` unset for foreground use.
The detach launcher sets `detach`. The login service sets `launchd`.
`serve` accepts only those two values or an unset variable.

### Stop a relay

Use `subswitch stop` for a foreground or detached relay with a current record.
Use `--port <n>` if the relay uses a different port.
Without `--port`, stop uses the config port, but ignores the project port.
If config load fails, stop uses port `4141`.

`stop` writes `stop-request.json` before it sends `SIGTERM` to a verified relay.
Use `--by <label>` to add a label to the request.
The command waits up to 35 seconds for the relay to exit. It does not send a second signal.
`stop` reports an idle port only if the connection is refused.
If the recorded PID is absent and the health probe times out, exit code 0 does not mean the port is idle.
To stop a login service relay, use `subswitch service uninstall` instead.

### Restart a relay

Use `subswitch restart [--port N] [--by label]` to hand the port to the version of Subswitch you invoke.
Without `--port`, restart follows the same port selection rules as stop.
New connections can continue during the handover.
The old relay lets open requests finish for up to 900 seconds. It cuts any stream still open at that limit.
The old relay has up to 30 more seconds to close its resources before it exits.
An idle keep-alive connection can stay with the old relay for up to 300 seconds.

The command waits up to 35 seconds for the new record and health to agree.
On success, stdout has one JSON line with `result`, `pid`, `version`, `previousPid` and `previousVersion`.
If the relay already runs this version, the command reports `already_current` and does not replace it.

The old relay keeps the port if the handover fails before the new relay takes ownership.
A stop signal before the new relay takes ownership cancels the handover. The old relay stops after the new relay exits.
After the new relay takes ownership, the old relay ignores stop signals. It exits when its drain ends.
If the new relay exits after it takes ownership, start a relay again.
For a 0.14.0 relay, the command gives a hint only. Restart when no session is busy.
For a relay that launchd manages, use the [service restart command](#macos-login-service).

A restart does not move open Cursor chats. A Cursor tool result for the old chat gets HTTP 400 from the new relay.
Start a new chat, or use `/compact`.

### macOS login service

Use `subswitch service install` to install and start one service per user.
The service starts at login and restarts after an unsuccessful exit.

Use a regular config file that you own. The file must have one link and no group or other write bits.
Use parent folders that you or root own. These folders must have no symbolic links or group or other write bits.
The service checks the file and its parent folders on each start.
The default file is `~/.config/subswitch/config.json`. An empty JSON object uses defaults.
Use `--config <path>` to select a different absolute path.
Install ignores the project config and does not use `SUBSWITCH_CONFIG` to select the file.
Use `--port <n>` to override the config port.
Install can stop a verified foreground or detached relay on that port.

The service plist is `~/Library/LaunchAgents/com.subswitch.relay.plist`.
Install sets the Node and CLI paths, config path and port in the plist.
If `NODE_EXTRA_CA_CERTS` is set, install checks its file and parent folders by the same rules as the config.
A successful install saves that absolute path in the plist and prints it.
Node reads the certificate file at each service start.
Run install again if those paths or the port change.
To remove the extra certificate path, run install again with `NODE_EXTRA_CA_CERTS` unset.
For Together requests, use the [Keychain item](#together-key), not `TOGETHER_API_KEY`.
The service does not use your shell's `PATH`. For Cursor, set `providers.cursor.binaryPath`
to the absolute path of the CLI if the service cannot find it.

`subswitch restart` does not restart the installed service. To restart it, run:

```sh
launchctl kickstart -k "gui/$(id -u)/com.subswitch.relay"
```

Use `subswitch service uninstall` to unload the service and remove its plist.
The command keeps the logs. See [Relay files and exit events](#relay-files-and-exit-events).

Live macOS checks for install, restart, uninstall and Keychain access are manual and have no results yet.

### Recording real request limits

`serve` automatically saves private, sanitized observations of upstream HTTP errors,
SSE errors and native WebSocket errors. View the latest records with:

```sh
subswitch limits --json
subswitch limits --json --port 8080
```

Records live under `~/.cache/subswitch/limits/<port>/` (four files, at most 8 MiB per
port). They include provider/access product, available target/attempt metadata,
status, validated retry/reset headers and the sanitized JSON structure. Known public
error codes and known limit-message prefixes are retained. Arbitrary strings,
unknown field names, prompts, tool contents and credentials are omitted; unknown
string codes receive a fingerprint. No raw body archive is created.

Set `SUBSWITCH_LIMIT_DIR` to choose the storage root or
`SUBSWITCH_LIMIT_RECORDING=0` to disable recording. Files use owner-only permissions.
Observation does not change provider responses, trigger retries or authorize paid
fallback. Unknown formats remain unknown until their contract is verified.

Body capture is capped at 64 KiB. Oversized, truncated or undecodable errors are
marked explicitly. Compressed HTTP error bodies are decoded within that cap;
compressed native SSE and raw compressed WebSocket messages are not inspected.
A native WebSocket coverage gap produces `limit_observation_partial`. Recording
covers traffic through the relay; direct native-client traffic is outside its view.
Programmatic servers can opt in by supplying a logger from `withLimitRecorder`.

Automatic subscription re-entry applies to explicit routes on a subsequent eligible
action, using one ordinary request to check recovery. Active fallback actions remain
pinned. It does not restart an interrupted response, rerun completed tools, retry a
finished invocation indefinitely, or restore relay state after a restart.

### Advanced: manual setup

If you prefer to configure manually instead of using `init`:

**Point Claude Code at subswitch** in your project's `.claude/settings.local.json`
(recommended, gitignored) or `.claude/settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:4141"
  }
}
```

Optionally create `subswitch.config.json` in your project root for custom port or
model selection (all fields optional — see
[`subswitch.config.example.json`](subswitch.config.example.json)).
A project file can not set sign-in addresses, credential files or `allowInsecureBaseUrl`
opt-ins. The example file also lists these keys. Set them in the user config (see
[Configuration](#configuration)).

### Run from source

```sh
git clone https://github.com/dean0x/subswitch.git
cd subswitch
npm install
npm run serve      # same as `subswitch serve`
npm run doctor     # same as `subswitch doctor`
```

## Together AI (paid API key)

> **This route costs money.** Together AI bills each request per token to your own
> Together API key. Direct requests require a `providers.together` block.
> An active metered [model redirect](#model-redirect) to Together can use your balance without that block.
> A Together model name is a `together:<model-id>` name, or the id or
> family name of a [registered Together model](#together-models).

Claude Code is the only supported client for this route. The Codex client integration
does not route to Together. This section describes the configured behavior; a live
check against the Together API is not done yet (see
[Together live check](#together-live-check)).

Set the model of a Claude Code subagent to `together:<model-id>`:

```yaml
---
name: together-worker
model: together:<model-id>   # replace with a Together model ID available to your account
---
```

- SubSwitch registers six Together models (see [Together models](#together-models)).
  The full id and `together:<id>` of each row route to Together. If a row has a
  family, its family name and `together:<family>` also route to Together.
  **All of these names use your Together balance.**
- A Together model ID that is not in the table routes to Together only with the
  `together:` prefix. Without the prefix, it does not route to Together.
- `subswitch models` shows the six rows, then the `together:<model-id>` pass-through line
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
| Qwen3.8 Flash | `Qwen/Qwen3.8-Flash` | `qwen3.8-flash` | 1,000,000 | 16,384 (UNCONFIRMED) | yes (UNCONFIRMED) | 0.15 / 0.47 (UNCONFIRMED) |
| DeepSeek V4 Pro | `deepseek-ai/DeepSeek-V4-Pro-0813` | `deepseek-v4-pro` | 1,048,576 | 16,384 (UNCONFIRMED) | no (UNCONFIRMED) | 1.32 / 3.96 (UNCONFIRMED) |
| DeepSeek V4.1 Flash | `deepseek-ai/DeepSeek-V4.1-Flash-1017` | `deepseek-v4.1-flash` | 1,000,000 | 16,384 (UNCONFIRMED) | yes (UNCONFIRMED) | 0.30 / 1.20 (UNCONFIRMED) |
| GLM-5.3 | `zai-org/GLM-5.3` | `glm-5.3` | 1,048,575 | 16,384 (UNCONFIRMED) | no (UNCONFIRMED) | 1.40 / 4.40 (UNCONFIRMED) |
| GLM-5.3 Flash | `zai-org/GLM-5.3-Flash` | `glm-5.3-flash` | 1,048,575 | 16,384 (UNCONFIRMED) | yes (UNCONFIRMED) | 0.15 / 0.50 (UNCONFIRMED) |
| Kimi K3.1 Pro | `moonshotai/Kimi-K3.1-Pro` | — | 1,048,576 | 16,384 (UNCONFIRMED) | yes (UNCONFIRMED) | 2.00 / 10.00 (UNCONFIRMED) |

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
  To use a new key without a config change, [stop the relay](#stop-a-relay) and start it again.
  A handover keeps the old relay's environment.
  For the login service, use the [service restart command](#macos-login-service).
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
- DeepSeek V4 Pro gets the reasoning back in the `reasoning` field of the assistant
  message. All other models, an unlisted `together:` model too, get it in the
  `reasoning_content` field.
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

SubSwitch listens on `127.0.0.1` and has no local token. **Any local process can use the Together routes that you enable.** The [`Host`/`Origin` gate](#loopback-hostorigin-gate) stops web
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
The [config reference](#config-reference) lists every `providers.together` key.

A workspace file can name a Together model, for example in a project
`.claude/agents/*.md` file or a project Claude Code settings file. The name can be a
`together:` name, or the id or family name of a registered Together model. When a key is
available, those requests spend your Together balance and send the conversation to
Together. Before you use Claude Code in a cloned repository, check its agent files and
settings for Together model names. `subswitch doctor` lists a Together agent pin only
when no usable key is found.

### Together live check

`npm run probe:together` runs a bounded live check against the Together API. It sends
paid requests with your key, so it needs your spend ceiling in USD before it starts.
`npm test` and CI do not run it. See
[Together live check (paid)](e2e/gates/README.md#together-live-check-paid) for the
command, the bounds and the worst-case cost.

The live check has not run yet. Until it runs, the prices, the image support and the max
output of the [registered Together models](#together-models) stay UNCONFIRMED.

## Kimi Code (Kimi CLI sign-in)

> **Kimi uses auto mode without a config block.** Only a Kimi request reads the global sign-in.
> Add a user config block for mainland China or for a [model redirect](#model-redirect) to Kimi.
> Set `providers.kimi.enabled: false` to turn Kimi off.

Claude Code is the only supported client for this route. The Codex client integration
does not route to Kimi. The Kimi route works on macOS and Linux. The automated tests use
simulated Kimi servers. See [Kimi models](#kimi-models) for the live check results.

1. Sign in with `kimi login` in your own Terminal. For the mainland China region, use
   `kimi login --region mainland-cn`. SubSwitch supports the files of Kimi CLI versions
   0.38.0 to 2.7.2.
2. For a custom setup, add a block to your user configuration (`~/.config/subswitch/config.json`):

   ```json
   {
     "providers": {
       "kimi": {}
     }
   }
   ```

   If the relay is already on, it can apply this change at the next [config check](#reload-the-config).

3. Set a Claude Code subagent to a Kimi model. For example, use `model: kimi`.

Text `subswitch doctor` checks the Kimi sign-in only with an enabled block.
Health reports `configured: false` for Kimi and Cursor in auto mode or when the route is off.
For an enabled Kimi block, health checks if the sign-in file exists.
The serve banner shows `(auto)` for Kimi and Cursor without a provider block.
It shows `(not turned on)` for `enabled: false`. With an enabled block, it shows the host or `Cursor CLI`.
The Cursor count shows the compiled model versions that the current policy permits.
If a Claude Code agent selects Kimi or Cursor with no provider block, text `doctor` shows an `agent model:` info row.
This row identifies the provider in auto mode. It does not check the sign-in or cause `doctor` to fail.

### Kimi sign-in

- SubSwitch never runs the Kimi CLI and never starts a sign-in. It reads the sign-in file
  that the Kimi CLI writes for the region, under `~/.kimi-code/credentials/`.
- SubSwitch renews the sign-in when the Kimi CLI does: when less than 300 s, or less than
  half of the token life, is left. It also renews once after Kimi refuses an access token
  (401), then sends the request once more. Each renewal runs under the Kimi CLI lock in
  `~/.kimi-code/oauth/`, and SubSwitch writes the new sign-in back to the same file, with
  every key of the file. So the Kimi CLI and SubSwitch can share one sign-in.
- SubSwitch keeps a small renewal record beside the lock (a file that ends in
  `.subswitch-renewal.json`). A renewal that may have reached Kimi is not sent again.
  If the sign-in expires, the reply tells you to run `kimi login` for `global`.
  For `mainland-cn`, it tells you to run `kimi login --region mainland-cn`.
- The sign-in file and its folders must be private to your user: mode 0700 on the folders,
  mode 0600 on the file, owned by you, with no links. A folder above them must not be open
  to writes by other users. Otherwise SubSwitch refuses the file with a local 401.
- SubSwitch does not read `KIMI_CODE_HOME`. If you set it for the Kimi CLI, set
  `providers.kimi.authFile` to the sign-in file in that folder.
- The Kimi token goes only to the Kimi hosts of the region. Client headers and client
  credentials never go to Kimi. Kimi gets the name and version of SubSwitch and a random
  device id that is new for each process. The relay refuses HTTP redirects from Kimi. The token is
  not in logs, error bodies, `doctor` output, `models --json` or the health endpoint.
- `subswitch doctor` reads the file with the same checks and shows the expiry and whether a
  renewal is due. It never renews and takes no lock.

### Kimi models

- The active Kimi models are `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding` and
  `kimi-for-coding-highspeed`. Use the exact ID or `kimi:<id>` to pin a model.
  You can also set a `providers.kimi.aliases` entry.
- The short name `kimi` selects `k3.1-pro`. The registry marks `k3` and `k3-256k` retired. Exact pins still go to Kimi.
- The short name `kimi-highspeed` selects `k3.1-pro-highspeed`.
- `kimi-highspeed` works only on a Kimi plan that includes `k3.1-pro-highspeed`. Other plans get the Kimi refusal.
- The Kimi route accepts `low`, `high`, and `max` in `output_config.effort`. The Kimi default is `high`.
  If the effort is unsupported, the relay omits it and logs one `unsupported_effort_dropped` warning.
  The relay keeps the other `output_config` fields.
- On 2026-12-06, `k3.1-pro` passed the live check. The test account plan refused `k3.1-pro-highspeed` with a 403 `permission_error`.
  See [Known limitations](#known-limitations) for the earlier `kimi-for-coding` check.
- SubSwitch sends the request to `<baseUrl>/messages?beta=true`. `count_tokens` gets a
  local estimate and makes no Kimi call.
- Thinking blocks in the client history are not sent to Kimi, because their signatures
  belong to another service. Kimi thinking is not shown to the client. SubSwitch keeps the
  Kimi thinking of a tool turn in process memory and sends it back only to Kimi.
- Claude Code loads some tools only when it needs them. Kimi gets such a tool after a tool search finds it.
  A system message inside the conversation goes to Kimi as a reminder in the user message before it.
  The `context_management` field of Claude Code does not go to Kimi, because it needs a beta header that the relay does not send.

### Kimi failures

A Kimi failure gives a fixed local error unless it qualifies for [a switch to Claude](#switch-to-claude-when-a-provider-sign-in-fails).
The relay can renew the sign-in once after a 401 and try Kimi again.
A 429 or 408 from the token service does not mean the sign-in has ended and does not cause a switch.
If the Kimi CLI marked the sign-in file as ended, the relay does not switch.
`subswitch doctor --json` shows `expired`, and the client gets the normal Kimi reply.

The Kimi route refuses `tool_choice` type `"tool"` with a local HTTP 400. Types `"auto"`,
`"any"` and `"none"` pass through unchanged. The live check sends only `"auto"`.
No live run tested `"any"` or `"none"`.

The `kimi_request_rejected` warning has `errorCode=forced_tool_choice` for this refusal.
The `kimi_upstream_error` warning includes `upstreamErrorType`: a known Anthropic error
type, `other` for an unknown type string, or `none` when the first 2 KiB of the body is
not a JSON object with a string `error.type`.

### Kimi data

Each Kimi request sends the conversation to Kimi: the system prompt, the messages, the tool
definitions, the tool results (which can hold the contents of files that tools read) and
images. Kimi's terms and data policies apply to this data.

### Kimi configuration

The whole `providers.kimi` block loads only from the user configuration or from the file
that `SUBSWITCH_CONFIG` names. A project `subswitch.config.json` that sets
`providers.kimi`, even to `{}` or `null`, fails at load.

- `providers.kimi.region` is `global` (the default: `api.kimi.ai` and `auth.kimi.ai`) or
  `mainland-cn` (`api.kimi.com` and `auth.kimi.com`). The region selects the Kimi hosts
  and the Kimi CLI sign-in file.
- `baseUrl` and `oauthTokenUrl` must use the HTTPS host of the region on the default port.
  `authFile` must end in `credentials/<file of the region>`. Any other value fails at load.
  The Kimi block has no `allowInsecureBaseUrl` key.
  A loopback URL passes the config load but prevents relay startup.
- The [config reference](#config-reference) lists every `providers.kimi` key.

## Z.ai (GLM Coding Plan)

**Terms.** [Z.ai subscription terms, section 4.2](https://docs.z.ai/legal-agreement/subscription-terms):

> You understand and agree that the usage quota under GLM Coding Plan is only used within officially supported tools. If the system detects usage through unauthorized or unsupported tools (such as SDK-based access or other third-party integrations), some subscription benefits may be restricted to ensure fairness and service stability.
>
> You shall not use the GLM Coding Plan quota for general-purpose API access or any scenarios outside such tools, including but not limited to directly invoking model APIs from your own applications, bots, websites, SaaS products or other systems, unless you have entered into a separate written agreement with Z.ai.

The [Z.ai usage policy](https://docs.z.ai/devpack/usage-policy) says: “Accounts with more than three violations may be banned.”
Claude Code is a supported tool, but the terms do not name Subswitch.
Z.ai can restrict plan benefits or ban your account if it treats this relay as an unsupported tool.
Subswitch identifies itself to Z.ai. Turn on this route only if you accept this risk.

**Before setup.** Use a GLM Coding Plan key. A Standard key can charge your Z.ai balance.
Subswitch checks the key format locally. It cannot tell the two key types apart.
Remove the Z.ai `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` values from your Claude Code settings.
Use the usual [Subswitch setup](#quick-start) for Claude Code.

A workspace agent or settings file can select a `zai:` model after you turn on the route.
Review the `.claude/agents/` files and Claude Code settings before you use a workspace you do not control.
Each Z.ai request sends the system prompt, messages, tool definitions, tool results, and any images to Z.ai.
Tool results can contain file contents. Z.ai terms and data policies apply to this data.

**Setup.** On macOS, run `subswitch login zai` in a terminal.
Read the terms and the charge notice. Type `yes` only if you agree. Enter your key at the masked prompt.
The command saves the key to the `Subswitch Z.ai Coding Plan key` item in macOS Keychain (account `subswitch`).

For scripts or other systems:

1. Export `SUBSWITCH_ZAI_API_KEY` from a secret store. Do not type the key on the command line.
2. If you accept the terms, run `subswitch login zai --accept-terms`.
3. Start the relay from an environment that supplies the same key.

The environment key takes precedence over the Keychain item. The macOS login service uses the Keychain item, not the shell key.
Both setup methods write the opt-in to your user config or the explicit `SUBSWITCH_CONFIG` file.
An environment key alone does not turn on the route. Login makes no network call.
Use `subswitch doctor` to see the route status and terms notice. Restart the relay after you replace the key.

**Model names.** Use `zai:glm-5.4`, `zai:glm-5.3`, `zai:glm-5.3-flash`, `zai:glm`, or `zai:glm-flash` on a Claude Code subagent's `model:` line.
Bare `glm-5.3` and `glm-5.3-flash` still select Together and use your Together balance if that route is on.
This route uses the international endpoint only. It does not accept `[1m]` names or custom aliases.
Do not use Z.ai as a redirect target, fallback target, or `authFallbacks` source. The Codex client cannot use this route.

**Tools and system messages.** Claude Code loads some tools only when it needs them. Z.ai gets such a tool after a tool search finds it.
A system message inside the conversation goes to Z.ai as a reminder in the user message before it.
The `context_management` field of Claude Code does not go to Z.ai, because it needs a beta header that the relay does not send.

**Failures.**

| What you see | What to do |
| --- | --- |
| Route not on | Run `subswitch login zai`. |
| HTTP 401 | Replace the key, then restart the relay. |
| Plan quota, balance, spend limit, expired plan, or model not in plan | Check your plan and balance. The relay tells Claude Code not to retry when it can still set reply headers. |
| Rate limit or temporary overload | Retry later. The relay passes a numeric retry delay only if Z.ai supplies a valid `Retry-After` header on an HTTP error. |

The relay does not send a failed request to another provider. After a stream starts, it can send only an error frame, not a new status or retry header.

**Undo.**

1. Remove the `providers.zai` block from the config file.
2. Delete the `Subswitch Z.ai Coding Plan key` item from macOS Keychain Access if you stored a key there.

**Verification.** The live protocol check is still pending. The automated tests use simulated replies.
From a source checkout, run `npm run probe:zai -- --dry-run --evidence-root "$evidence_root"` with a private, absolute evidence folder.
The dry run makes no provider calls. To check the protocol with your own plan key, use `--live` instead of `--dry-run`.
Live mode refuses CI and requires a terminal and consent to the limits.
It sends at most seven requests with up to 256 output tokens each, with no retries.
The last request to the relay has the fields that Claude Code sends, and it continues a conversation after a tool search. The other requests are simple.
If Z.ai refuses the last request, the report shows the HTTP status and an error class. The result `accepted_but_cut` means that Z.ai accepted the request, but the reply used all output tokens. This result is a pass.
The check uses its own config and client folder. It tests the Messages protocol, not a native Claude Code session.

## Ollama (local models)

> The route is on by default. No config block is necessary.
> Direct requests select it only with an `ollama:` model name.
> If no saved model list exists, the relay can start your installed Ollama to read its models.

**After an update.** Stop the old relay and start it again before you first use an `ollama:` name.
A relay of version 0.15.1 or earlier does not know these names and sends the request to Anthropic.
`subswitch doctor` and the `version` field of `/__subswitch/health` show the version of the relay that runs.
Do not use `subswitch restart` for this step, because the old relay can still serve an open connection.
For the login service, use the [service restart command](#macos-login-service).

**Requirements.** Install [Ollama](https://ollama.com/download) yourself on macOS or Linux.
Subswitch supports Ollama versions `0.40.23`, `0.40.24`, and `0.40.25`.
To let Subswitch start Ollama, use a trusted `/Applications/Ollama.app` on macOS,
a trusted `ollama` executable at `/usr/local/bin/ollama`, or the Homebrew formula `ollama` on macOS.
Homebrew must use its standard location, `/opt/homebrew` or `/usr/local`, with its standard folder permissions.
Another admin user of the same Mac can replace a Homebrew program. See [Homebrew programs](SECURITY.md#homebrew-programs).
Subswitch does not search `PATH`.
Use a local model with tool support, a verified runner, and at least 32,768 tokens of context.
Subswitch never installs or updates Ollama and never pulls a model.

**Use a model.**

1. Pull the model in Ollama yourself.
2. Put `ollama:<name>` on a Claude Code agent's `model:` line. For example:

   ```yaml
   model: ollama:gemma4:latest
   ```

3. Use `subswitch models` to list checked local models from the relay's saved snapshot.
   Use `subswitch doctor` to check the server and model status.
   If a model is pending after a pull, wait a few seconds and retry.

If the server refuses the connection, a chat can start a trusted install.
The chat waits until Ollama is ready, up to `startTimeoutMs`.
After a failed start, the relay waits 30 s before it can start Ollama again.

The first background refresh can also start Ollama if the server refuses the connection and no saved list exists.
The relay does this one time after it starts, and again after you turn the route off and on.
Later refreshes run every 60 s and do not start Ollama.
The relay updates the list when the server answers. Neither `models` nor `doctor` starts Ollama.

**Turn it off.** Set `providers.ollama.enabled: false` to turn it off.
Put this block in the user config or in the file that `SUBSWITCH_CONFIG` names:

```json
{ "providers": { "ollama": { "enabled": false } } }
```

When the route is off, an `ollama:` name gets a local error.
A model redirect or fallback that selects an `ollama:` model also gets a local error. This error names the rule.
If an alias targets an `ollama:` model, the config is invalid. A reload keeps the old config, so the route can stay on.
Remove that alias to turn the route off.
The off route does not contact Ollama or read its install or snapshot files.
A server that already runs stays up. Subswitch never stops an Ollama server.

**Before a chat.** The relay checks the server owner on each connection.
The server must run as your user and listen only on this computer.
The relay reads the version, model list, and model details again before it sends a chat.
These checks add time to each chat. Together they have a limit of 10 s, with a new limit after a start.
If they do not finish in that time, the chat gets a local error and the relay does not retry.
The relay refuses a model that runs off this computer and a tag that contains `cloud` or equals `local`.
The tag check ignores case.

**Names and paths.** Write the name as `ollama:<name>`, with a lower-case prefix and no leading space.
The relay refuses another spelling of the prefix, for example `Ollama:`.
An alias cannot target an `ollama:` model. Use a `modelRedirects` rule or the `model:` line.

The route serves `POST /v1/messages` and `POST /v1/messages/count_tokens`.
On other `POST` paths that start with `/v1/messages`, the relay refuses a top-level `ollama:` model name.
The relay does not check a name on any other path, for example `/v1/complete`, or a name inside a batch body.
Those requests go to Anthropic. A Codex client request goes to OpenAI, because the Codex client does not support `ollama:` models.

Local-only routing applies to requests whose model the relay reads. The unread-model guard checks only the first 8 KiB
of a Messages or token count body. It refuses an unread model if it finds a quoted `ollama:` name there.
Other bodies with an unread model keep normal passthrough.

**Failures.**

| What you see | What to do |
| --- | --- |
| Subswitch found no Ollama that it can start | Start Ollama yourself, or install it in a trusted location. |
| Ollama is still starting | Retry in a few seconds. |
| Ollama did not start | Open Ollama once, then retry. |
| Subswitch could not reach the server | Run `subswitch doctor`. |
| The server did not answer as Ollama | Check `providers.ollama.address`, or stop the other program on that port. |
| Subswitch could not save its relay record | The route stays off. Correct the state folder, then restart Subswitch. |
| Ollama is not turned on, and the error names a rule | Turn the route on, or change that rule. |
| Ollama is too old | Update to a supported version. |
| Ollama runs as another user | Run Ollama as your own user. |
| Ollama listens beyond this computer | Set Ollama to listen on this computer only. |
| The relay cannot check the owner | Retry. If the error repeats, run `subswitch doctor`. |
| The model does not fit in memory | Close other models in Ollama, or select a smaller model. |
| The prompt is too long | Shorten the prompt or start a new chat. |

**Configuration.** Only an address change needs a relay restart. The other keys apply on reload.
All timeout values are whole milliseconds.

| Key | Default | Limits and effect |
| --- | --- | --- |
| `providers.ollama.enabled` | on | Boolean. Set to `false` for a local off reply. |
| `providers.ollama.address` | `127.0.0.1:11434` | A literal `127.x.x.x` or `[::1]` with a port from `1` to `65535`. |
| `providers.ollama.requestTimeoutMs` | `1800000` (30 min) | `1` to `2147483647`. Total request time. |
| `providers.ollama.streamIdleTimeoutMs` | `600000` (10 min) | `1` to `2147483647`. The idle limit applies after the first complete reply line. |
| `providers.ollama.connectTimeoutMs` | `1000` (1 s) | `1` to `2147483647`. Time to connect for a chat. |
| `providers.ollama.startTimeoutMs` | `30000` (30 s) | `1` to `120000`. Time for Ollama to start and become ready. |

**Limits.**

- A model can change between the last check and the chat. The two operations are separate.
  The relay ends the reply if it detects remote use, but it cannot take back a prompt.
- An unverified request field or reply field can stop the request or reply.
  Models on a newer Ollama version can stay unavailable until you update Subswitch.
  After an update of Subswitch, the relay checks a blocked model again.
- A difference in effective options between Subswitch and another client can cause a model reload.
  Subswitch sets a fixed context. Ollama can also reuse a loaded model.
  A projector change or a failed check can cause a reload even if the options match.
- If a model does not fit in memory, Subswitch does not retry with a smaller context.
- The route refuses server tools such as web search, forced tool choice, and documents.
  The client does not see the model's thinking.
- Claude Code loads some tools only when it needs them. The model gets such a tool after a tool search finds it.
  After Claude Code compacts the conversation, the model must search for the tool again.
- Claude Code can put a system message in the conversation. The model gets its text as a reminder in a user message, at the same place.
- On Linux, the relay refuses a system service that runs as another user.
  If many first chats start at once, a server process with a name other than `ollama` can fail the owner check. Retry.
- A server that Subswitch starts has no output log. This route is for Claude Code only.

**Verification.** No live check with a real Ollama server has run yet. The tests use simulated servers.
The macOS app start has only a simulated process test.
The request timeout, stream idle timeout, and 15 min `keep_alive` are initial estimates.
Use `npm run probe:ollama` in a source checkout for the [dry run](e2e/gates/README.md#ollama-live-check).
Pass an absolute private evidence folder with `-- --evidence-root`.

## Removed Gemini route

The Gemini sign-in route is removed. It is not available in auto mode or with a provider block.
The relay returns HTTP 400 with a removal message for these model names:
`gemini:` names, registered bare Gemini IDs, and the short names `hydrogen`, `neon` and `carbon`.
Legacy aliases that resolve to Gemini also get this reply. For Antigravity, use the separate [agy route](#agy-per-turn-route).

An existing `providers.gemini` block still loads. The serve banner and text `doctor` show the route as removed.
Each also lists the keys you set as ignored. Health and the model reports mark Gemini as removed.
If an agent names a removed Gemini model, text `doctor` reports that pin as a failure.
See [Model redirect](#model-redirect) for the effects on existing rules.

## agy (per-turn route)

The `agy:` route uses your own unmodified Antigravity CLI from Claude Code. It does not support the Codex client.
The route is off by default. The live check with a real `agy` sign-in has not passed yet. Treat the route as experimental until that check passes.

1. Sign in to `agy` with the Antigravity CLI.
2. Run `subswitch login agy` and accept the terms notice.

For scripts without a terminal, use `subswitch login agy --accept-terms`. The notice still appears.
Login checks the installed executable and version, then updates the Subswitch config. It does not check your `agy` sign-in.
Use a supported native install of `agy` 1.6.1 or later. Subswitch does not start unverified layouts.
Run `subswitch doctor` with the same Node install as the relay.
If it reports `hook_path_unsafe`, check the paths to Node, Subswitch and the private state folder.
Spaces in these paths can prevent startup.
Node from Homebrew works, and so does Subswitch in the global npm folder of Homebrew, such as `/opt/homebrew/lib/node_modules`.
Homebrew must have its standard location and folder permissions.
Another admin user of the same Mac can replace these programs. See [Homebrew programs](SECURITY.md#homebrew-programs).
If `agy` reports the ACP sign-in error during a turn, the route returns `agy_not_signed_in`.
If `agy` reports the failure in another form, the route can return `agy_error` instead.
To turn the route off, remove `providers.agy` from your Subswitch config or set its `enabled` field to `false`.

### agy terms and data

[Section 6 of the Antigravity terms](https://antigravity.google/terms) states:

> However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is permitted.

[The same terms](https://antigravity.google/terms) forbid:

> (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend

The route keeps the `agy` agent loop. Claude Code tools reach it through an internal MCP bridge.
Google can still decide that this route is a proxy. The risk stays with your `agy` account.

**Data flow.** The full Claude Code request text, `CLAUDE.md` files, tool descriptions and tool results go to Google through `agy`.
Only `agy` sends data to Google. Subswitch does not read the `agy` sign-in.
Claude Code runs its own tools with its own permissions and hooks. The result goes back to the same `agy` turn.

**Local effects.** Your user-level `agy` hooks, MCP servers, rules, skills and tool permissions still load.
`agy` keeps its own history, can retain sessions on disk, and rewrites its own settings file.
Subswitch does not change those settings. It uses its own private state folder and a read-only turn workspace.
If `schedule` or `manage_task` runs before a stop, it can leave state on your account.

### agy models and turn limits

Use an `agy:` name in a Claude Code subagent `model:` field or as an explicit model name.
Do not use it as a redirect target or fallback. Bare Gemini names still get the removal reply.
For a tier name, the relay uses the requested effort if the tier supports it. Otherwise it uses `high`.
A fixed-effort ID takes precedence over the request effort. Keep the same effort until all tool results return.

| Tier | Qualified names | Fixed-effort IDs |
| --- | --- | --- |
| Hydrogen | `agy:hydrogen`, `agy:gemini-4-hydrogen` | `agy:gemini-4-hydrogen-low`, `agy:gemini-4-hydrogen-medium`, `agy:gemini-4-hydrogen-high`, `agy:gemini-4-hydrogen-xhigh` |
| Neon | `agy:neon`, `agy:gemini-4-neon` | `agy:gemini-4-neon-high`, `agy:gemini-4-neon-xhigh` |
| Carbon | `agy:carbon`, `agy:gemini-4-carbon` | `agy:gemini-4-carbon-low`, `agy:gemini-4-carbon-medium`, `agy:gemini-4-carbon-high` |

Your Antigravity plan decides which models `agy` offers. The [Antigravity model list](https://antigravity.google/docs/models) gives Hydrogen to all plans.
Neon and Carbon need a paid plan. To see your models, run `agy models`.
If `agy` does not offer or accept the model, the route returns `not_found_error` (HTTP 404). The text names the listed models of the same tier.

The turn limit (`requestTimeoutMs`) covers the whole agent turn. It includes all tool calls and permission prompts.
The stream idle limit (`streamIdleTimeoutMs`) does not count the time while Claude Code runs a tool.
By default, a Claude Code tool call or permission prompt that takes more than 150 s ends the `agy` conversation with an error.
Several subagents can start at the same time, up to `maxActivePrompts` and `maxLiveProcesses`.

If a tool search in Claude Code adds a tool, the relay ends the `agy` session and starts a new one with the full conversation.
The new session offers the found tool. No tool call runs again, but the conversation goes to the model again and uses quota.
Any other change of the tool list ends the `agy` conversation with an error.
After a relay restart, a result for a held call does not start a new turn. Send a new user message instead.
`tool_choice: none` gives `agy` no relay tools. See the [agy config keys and limits](#agy-config-keys-and-limits).

### agy tool controls and live status

If the hook does not run in `agy`, a built-in tool that `agy` tries before the first bridge call can run.
Subswitch sees the call only when `agy` reports it. A stop does not prove that the tool did not run.

If `agy` tries a tool of its own, the turn stops with one error that gives this reason (HTTP 409 before the reply starts).
Subswitch does not start `agy` again by itself. Send a new message to continue the session.

Before Subswitch sends a tool call to Claude Code, it requires a new hook record for that call.
Without the record, the turn stops with `controls_unavailable`: “Subswitch could not set up the required agy tool controls.”
Subswitch checks the hook files again before each prompt and before it returns tool results.
If the check of the new `agy` process exceeds 2 s, Subswitch returns `process_check_timeout` (HTTP 503).
The client can retry after 30 s.

A stop reaches the process group of `agy`. A command that `agy` starts in its own process group can continue after the stop.
It is not known if `agy` starts commands in separate process groups.

After a Subswitch crash, the next start stops an old `agy` process only if its group ID and start time match the stored values.
If the values do not match or cannot be verified, Subswitch does not stop the process and keeps the private folder.

Only a live refusal from `agy` for the same call can show that `agy` refused it.
A hook record, a local refusal or a fake test does not show that the tool did not run.

| Class | Controls that can prevent the call | Detection or stop | Evidence | Prevention |
| --- | --- | --- | --- | --- |
| A: Built-ins with a permission request | Reject once; private deny hook | Stop on the first tool outside the bridge or on a rejected request | No live refusal yet | `unknown` |
| B: Built-ins without a permission request, such as web search, image generation and subagents | Private deny hook | Stop on the first tool outside the bridge | Two live refusals of a web search (`agy` 1.6.2). No live refusal of the other tools | `unknown` |
| C: Built-ins that user rules permit | Private deny hook | Stop on the first tool outside the bridge | No live case planned | `unknown` |
| D: Workspace reads and writes | Read-only workspace for writes; private deny hook | Stop on the first tool outside the bridge | The planned start check does not test a read or write refusal | `unknown` |
| E: Tools of user MCP servers | Reject once; private deny hook | Stop on the first tool outside the bridge or on a rejected request | No live case planned | `unknown` |
| F: Relay bridge tools | Current tool set; bounded input; one-time approval for a verified call | A new hook record per call; one answer per held call | Two live Read calls, one after the other, each with its hook record (`agy` 1.6.2). No live calls at the same time | `unknown` |
| G: Client-side ACP methods | No client capability; method refusal | No client method dispatch | A local refusal does not prove that `agy` refused a tool | `unknown` |

Live check: it ran three times (`agy` 1.6.2, 2026-12-22). It has not passed as a whole yet.
The first check stopped before a prompt. In the second check, `agy` refused the web search, but the hook also refused each other tool.
Both causes are fixed. In the third check, three of the four runs passed:

- **Passed:** a text reply, a cancel with a follow-up in the same session, and two Read calls of Claude Code with their results.
- **Not confirmed:** the run with the blocked web search. `agy` refused the search, and `agy` reported that it did not run.
  The check could not confirm that Claude Code showed the error. In a rehearsal with a simulated `agy`, Claude Code sent the failed request a second time, and the check did not permit that.
  Subswitch now answers the second request itself. This fix has no live proof yet.
- **Not shown:** two tool calls at the same time. `agy` sent the two Read calls one after the other. Only tests with a simulated `agy` cover calls at the same time.
- **Not tested:** a tool search in Claude Code during an `agy` conversation.

The message order in the tests follows recorded `agy` 1.5.21 sessions and those checks.
The hook format comes from the [Antigravity hooks docs](https://antigravity.google/docs/hooks).
Subswitch follows these docs as of 2026-12-21. On `agy` 1.6.2 the hook ran, its refusal had effect, and it permitted the Read calls.
Subswitch accepts a bridge call by its own name or as `call_mcp_tool` with the bridge and the tool in its input. The live check read the refusal and the usage of `agy` 1.6.2. It does not record which of the two forms `agy` used. The `agy` sign-in error shape still needs live evidence.

## Devin (per-conversation route)

Use this route from Claude Code, not from the Codex client. The route is off by default.
Read [Devin terms and data](#devin-terms-and-data) before you turn it on.

1. Install the [native Devin CLI](https://docs.devin.ai/cli) with curl or Homebrew (`brew install --cask devin-cli`). Use Devin CLI 3000.17.27 or later.
2. Sign in with `devin auth login`. If you install the CLI or sign in after a failed start, wait 30 s before you retry.
3. Use `subswitch login devin [--accept-terms]` and accept the notice. With `--accept-terms`, the command prints the notice but does not ask for a reply.

After an update, stop the old relay and start it again before you turn on Devin.
For the login service, use the [service restart command](#macos-login-service).
An old relay can refuse the new config or send a `devin:` request to Anthropic.

Subswitch checks the executable and version before it saves the config. The command does not check the Devin sign-in.
Alternatively, set `providers.devin.enabled` to `true` in an [accepted config file](SECURITY.md#devin-cli-sign-in).
Without a current notice record, `subswitch doctor` and the relay log show a terms reminder.
Another admin user of the same Mac can replace the Devin CLI from Homebrew. See [Homebrew programs](SECURITY.md#homebrew-programs).

### Devin terms and data

Subswitch runs your own unmodified Devin CLI.
Cognition does not say if this use is permitted. Two clauses can apply:

- [Platform Terms](https://cognition.com/legal/platform-terms-of-service) (2026-11-16):
  > Platform Terms 2.3(iii) forbids to "use the Services to create or develop any competing products or services".
- [Acceptable Use Policy](https://cognition.com/aup) (2026-06-30):
  > The Acceptable Use Policy forbids use "as a part of any effort to compete with us or build a competitive product".

After a breach, Platform Terms 7.2 permits Cognition to suspend or end access "at any time without notice".
Cognition can suspend or end your access without notice. The risk stays with your Devin account.

The full Claude Code request text, CLAUDE.md files, tool descriptions and tool results go to Cognition through Devin.
Only the CLI uses your Devin sign-in. See [local effects](SECURITY.md#devin-cli-sign-in).
Extra usage and auto-reload on your account can cost money. Subswitch can not see them.

### Devin models and message limits

Use a qualified `devin:` name in Claude Code, for example in a subagent `model:` field. Do not use it as a redirect target or fallback.

| Compiled Devin model families |
| --- |
| `devin:swe`, `devin:fable`, `devin:opus`, `devin:sonnet`, `devin:gemini`, `devin:gpt`, `devin:claude` |

You can also request an explicit ID such as `devin:swe-1-6-slow`. Bare Devin names do not select this route.
`subswitch models` does not know which models the account offers. No output format lists Devin aliases.
The text output has no Devin line when the route is off.
The relay checks the session's model before the first prompt and on later model updates. A mismatch gives an error with the requested ID and any listed models.
The refusal fallback model is not known.

All tool results of one reply must come back in about 150 s in total. This time includes each permission prompt. Subagents and long builds often take longer.
One message can run for at most 30 minutes and at most 256 tool calls. Then the Devin conversation ends.
These two times are defaults. The hold timer applies to each pending call. The relay does not sum waits across successive tool results.
The two host list tools do not count toward the message's tool call limit.
By default, 15 minutes without a Devin update ends an active turn. This timer pauses while Claude Code runs tools.
The route refuses images, documents, stop sequences and forced tool choices.
A picture or document gives HTTP 400, also in a tool result or an earlier message of the same chat. Nothing goes to Devin.

If the reply is still open, Claude Code gets an error when the message time, call count, or silence reaches its limit.
Tool changes that already occurred stay.
A late result gets: “The Devin conversation can not use this tool result. Send a new message.”
The next user message starts a new Devin process with the full conversation as text.

If a tool search adds a tool, the relay also starts a new Devin process with the full conversation. This uses Devin quota again.
The start checks took about 1.0 to 1.2 s to open a session, with [about 6 MB of downloads](SECURITY.md#devin-cli-sign-in) for each new private folder.

### Devin tool controls and live status

Claude Code runs its own tools with its own permissions. The bridge can return results to the same Devin prompt.
The relay stops the turn at the first Devin tool call outside the allowed set that it sees.
A chat stops if its session mode changes. See the [controls and their limits](SECURITY.md#devin-cli-sign-in).
A tool round trip with the real Devin CLI is not proved. Tests with a simulated CLI do not prove that the real CLI refuses a tool.

**The live check is not complete.** The start checks passed on CLI 3000.18.2. One live run sent one real prompt, on 2026-12-23.
It stopped there, because Devin reported a list tool in a short form that Subswitch did not accept. Subswitch now accepts this form. No live run has confirmed the change.
See the [Devin live check](e2e/gates/README.md#devin-live-check).

To turn the route off, remove `providers.devin` or set its `enabled` field to `false`.
See [Devin config keys and limits](#devin-config-keys-and-limits).

### Devin usage records

Each recorded prompt adds a line to `<stateDir>/devin-usage/<port>/devin-usage.jsonl`. See the [state folder location](#cursor-data-and-local-access).
A limit before the first prompt also adds a line, with zero counts.

| Field | Content |
| --- | --- |
| `v`, `ts`, `day` | Record version `1`, the UTC time and the UTC day |
| `runId` | A UUID for readers to identify repeats |
| `model` | The model ID that Subswitch requested |
| `resolvedModel` | Optional. The model that the Devin session named |
| `inputTokens`, `outputTokens` | Token counts. See `source` |
| `cacheReadTokens`, `cacheWriteTokens`, `thoughtTokens`, `totalTokens` | Optional. Present only if Devin sent a valid count |
| `source` | `acp`: Devin sent the counts. `estimate`: Subswitch divided the bytes of the text by four and rounded up |
| `countScope` | Optional, only with `source` `acp`. `prompt`: the counts are for this prompt only. Subswitch does not write this field yet |
| `outcome` | `end_turn`, `max_tokens`, `refusal`, `cancelled`, `error` or `quota` |
| `limitBasis` | Only with `quota`. `reported`: Devin reported a limit. `empty_reply`: the prompt ended with no text and no tool call. This does not prove a limit |
| `retryAfterSeconds` | Optional, only with `quota`. The wait time that Devin sent |

It is not known if the `acp` counts are for one prompt or for the full Devin session.
If an `acp` record has no `countScope` field, do not add its counts to the counts of other records.
Rotation keeps eight files of up to 2 MiB each, or 16 MiB per port. Read the files before rotation removes them.
A prompt can lose its record if the relay cannot put the record in the queue before the shutdown deadline.

## Cursor (CLI)

> **Cursor uses auto mode without a config block.** Cursor requires a verified sign-in before it sends a prompt.
> Set `providers.cursor.enabled: false` to turn Cursor off. Cursor never falls back to Anthropic.
> If a body exceeds `limits.maxBufferedBodyBytes` and `model` is not its first field,
> SubSwitch streams the body to Anthropic unmodified.

This route is for Claude Code, not the Codex client. Only macOS Cursor CLI sign-in has
live evidence. See the [Cursor live check](e2e/gates/README.md#cursor-live-check)
for the scope of the check.

1. Install Cursor CLI. Sign in from your terminal with `agent login`.
2. Use the installed SubSwitch package. If you use a source checkout, build it first
   with `npm run build`. The route needs `dist/cursor-mcp.js`.
3. For explicit diagnostics, add this block to your user config or the file that `SUBSWITCH_CONFIG` names.

   ```json
   { "providers": { "cursor": {} } }
   ```

4. Run `subswitch doctor` to check the binary, version, sign-in, and paid model status.
   An unknown sign-in status gives a warning.
   If the relay is already on, it can apply this change at the next [config check](#reload-the-config).
5. Set the model of a Claude Code subagent to `cursor:composer-2.5`. Keep the small,
   fast model on Anthropic to avoid Cursor CLI start and new-chat costs for those requests.

### Cursor models

- Use `composer` or `grok` to select a Cursor family. `composer` selects Composer 2.5.
  `grok` selects Grok 4.7 and defaults to `high`. Existing bare aliases keep priority.
  Use `cursor:composer` or `cursor:grok` to select Cursor directly.
- Bare `astra` goes to Codex. To select a Cursor model, use a qualified name such as `cursor:gpt-6.3-astra`.
  Bare `opus`, `sonnet`, `haiku`, `fable`, `best`, `inherit` and `claude-*` go to Anthropic.
  These routes do not change when you turn a provider off.
- Use `cursor:` before a Cursor version or exact CLI ID. Names are case-sensitive.
  If a family has a verified included version, it selects the newest such version.
  The paid option does not change this choice.
- Use `output_config.effort` to select `low`, `medium`, `high`, `xhigh`, or `max`, if the version supports it.
  For example, `cursor:grok-4.6` with `medium` sends `cursor-grok-4.6-medium` to the CLI.
  If a version does not support the requested effort, Subswitch uses the default.
  An exact effort ID, such as `cursor:grok-4.7-high`, ignores the request effort.
- To use a verified paid model, set `providers.cursor.allowPaidModels` to `true` and select a specific version or CLI ID.
  For example, select `cursor:claude-opus-5-5-high` for a paid Opus pin.
  A paid-only family name such as `cursor:opus` does not select a version.
  Subswitch refuses unknown and unverified IDs, even when the paid setting is `true`.
- `subswitch models` shows verified base-pool and allowed paid CLI IDs in separate groups.
  The relay does not request the catalog for each turn.

| Cursor models in the compiled table | Billing |
| --- | --- |
| Composer 2.5 and Grok 4.5, 4.6, and 4.7 (including listed Fast variants) | Included |
| Claude Opus 5 and 5.5, Sonnet 5.5, Fable 5.2, and Haiku 5.5 | Paid only |
| GPT-6.3 Astra | Paid only |
| Gemini 4 Carbon and Neon | Paid only |

Only Composer and Grok are in the base pool. The relay checks the final CLI ID after effort selection.
Included runs draw from your plan pool. Subswitch cannot see the balance or prevent on-demand charges after the pool runs out.
Legacy Teams plans can have on-demand billing on by default.

### Cursor requests and recovery

| Request | Cursor CLI starts |
| --- | --- |
| New chat | One sign-in status check, one inference run and one `mcp enable`, plus at most one `mcp list` |
| Resume, including a tool result | One sign-in status check and one inference run, plus at most one `mcp list` |
| `count_tokens` | None. SubSwitch returns a local estimate. |
| Paid model refusal on `messages` (default unless `allowPaidModels` is `true`) | None. Subswitch returns a local 400. |

A successful `mcp list` check is shared and stays valid for 30 s. For a tool round trip,
SubSwitch stops the first run after the tool call window. Claude Code executes the tools.
The next request resumes the chat with the results. Streamed and JSON reply IDs start
with `msg_cursor_`.

A new chat holds user messages and later system text messages, with no assistant turn. A
resume continues after the last assistant turn. The messages of a turn join in order into
one prompt, so later system text reaches the Cursor CLI as prompt text. A resume must match the stored history, system
text, tool list, and any pending tool calls. A restart, eviction, cancel, rewind,
`max_tokens` stop, or `/model` switch ends the Cursor chat. If an effort change selects
another CLI ID, start a fresh chat. See [Restart a relay](#restart-a-relay) for tool results after a restart.
If a session cannot resume, start a new session, or use `/compact`.
SubSwitch sends the full conversation to a new Cursor chat only after a tool search in Claude Code adds a tool.
The new chat replaces the old one and offers the found tool. No tool call runs again, but the conversation
uses input tokens again. In every other case, SubSwitch does not replay the conversation.

SubSwitch identifies a Cursor chat by this content only, not by a client session ID.
Two sessions with the same model, history, system text, and tool list match the same
stored chat. For example, a forked session can continue the Cursor chat of the other
session. The other session then gets the resume refusal and must start again.

SubSwitch refuses image and document blocks, `stop_sequences`, and `tool_choice` types
`"tool"` and `"any"`. The `"none"` type removes the tool list. The route ignores
`temperature`, `top_p`, `top_k`, and `thinking`. Each encoded
tool result can use at most 1 MiB. The CLI echoes the prompt as a JSON string.
If that string plus a 1 KiB event allowance exceeds 4 MiB, SubSwitch refuses the request
before the CLI starts. A failure does not route to another model or provider.
If Cursor returns a refusal as assistant text, the relay passes that text through unchanged.
A general CLI run failure gives a fixed 502 error. It names Cursor and lists a usage limit as one possible cause.
Before it sends a prompt, the relay checks the sign-in in the turn's workspace.
If Cursor reports that you are signed out, the relay returns 401 with the `agent login` command.
If the status is unknown, it returns a local 503. The relay also checks the sign-in source at run time.
The relay does not include CLI diagnostics in these errors.

### Cursor usage and cost

The output bound uses the lower of `max_tokens` and `providers.cursor.maxRunOutputTokens`.
The CLI has no hard per-request output cap. SubSwitch stops it at a local estimate that
can pass the bound by one delta. Each CLI start took about 2 to 3 s in early checks.
A new chat took about 6 to 9 s before the first token and used about 8,000 to 14,000
harness tokens. The bounded live check does not measure first-token time.

SubSwitch uses CLI usage when present. If a run stops without usage, SubSwitch estimates
input from stdin bytes divided by four, rounded up. For a new chat it includes the bytes
of the system text and tool file and adds 8,000 harness tokens. The actual harness cost can
be about 6,000 tokens higher. The output estimate divides the characters of text, hidden
thinking, and tool input by four and rounds up.

On resume, the input estimate omits the history that the CLI sends again. The estimate
is correct only if all that history counts as cache reads. A cache miss makes it too low.
The conversation sum includes input, output, and cache writes, but not cache reads.
If the sum exceeds `providers.cursor.maxConversationTokens`, SubSwitch refuses the next
turn. This is not a hard spend cap. There is no daily or per-conversation run cap.

Each recorded run adds a line to `<stateDir>/cursor-usage/<port>/cursor-usage.jsonl`.
Each line has a `runId` UUID for readers to identify repeats. The `source` field is
`result` or `estimate`. Rotation keeps eight files of up to 2 MiB each, or 16 MiB per
port. Read the files before rotation removes them. A run can lose its record if it
cannot put the record in the queue before the shutdown deadline.

### Cursor data and local access

The CLI sends your prompt, system text, tool definitions, and tool results to Cursor.
Tool results can contain file contents. Cursor's terms and data policies apply.
Any local process that can reach the relay can submit a Cursor request when the route is on.
Such requests can use your base pool or incur charges on your Cursor account.

`<stateDir>` is `~/.cache/subswitch` by default, or `subswitch` under an absolute
`XDG_CACHE_HOME`. SubSwitch uses the private `<stateDir>/cursor-cwd` folder for CLI
commands that do not use a chat. Chat workspaces use `<stateDir>/cursor/<port>/<uuid>`.
They hold the system text and tool definitions.

The private `cursor-config` folder holds the CLI config. The inference run,
`agent mcp enable` and the status check for each turn use `<stateDir>/cursor-config/<port>/<uuid>`.
SubSwitch removes that folder with the workspace. The text doctor's `status`, plus
`mcp list`, `models` and `--version`, use `<stateDir>/cursor-config/<port>/cli`.
The first valid Cursor Messages request starts Cursor after the model and billing checks.
This applies in auto mode and with a Cursor block. Token counts do not start Cursor.
This first start removes old workspace and UUID config folders for the relay port but keeps `cli`.

Before each turn, SubSwitch checks `agent status` in the chat workspace without a prompt.
If Cursor reports no sign-in, the relay returns 401 and tells you to run `agent login`.
If the check cannot confirm the sign-in, the relay returns a local error.
The relay checks again on the next request. It never sends a Cursor request to Claude.

### Cursor configuration

The whole `providers.cursor` block loads only from the user config or from the file
that `SUBSWITCH_CONFIG` names. A project file that sets the block fails at load.
The [config reference](#config-reference) lists every key. Cursor does not use a
`baseUrl` or `accessProfiles` route.

Set `providers.cursor.enabled: false` to turn Cursor off with no restart.
After the off setting takes effect, new Cursor requests get a local 400 (`Cursor is not turned on.`). The relay appends `hints.notEnabled`
if you set it. A run that already started can finish. The relay does not log a restart
notice for this change. Set `enabled: true` to turn Cursor on. If Cursor already started,
the relay uses the same Cursor instance. Remove the block to return to auto mode.

The relay keeps Cursor conversations and their workspaces when you turn Cursor off.
A chat can resume after you turn Cursor on again if it has not expired and the request matches.
The relay removes an expired chat when a request tries to resume it. When the relay stores a new chat,
it also removes idle chats. Shutdown removes retained chats and their workspaces.

If Cursor setup fails or times out, the relay waits at least 30 seconds before it tries again.
The next valid Cursor Messages request starts the retry after the previous setup ends.
An off-to-on change does not reset the wait.

Set `providers.cursor.aliases` to map a name under `cursor:` to a Cursor family, version or CLI ID.
For example, `"aliases": { "quick": "grok" }` makes `cursor:quick` select the Grok family.
The alias does not apply to bare `quick`. The relay follows one alias only.
Alias keys and targets must be valid Cursor IDs and must not use reserved Claude names.
The Cursor model and billing checks still apply to the final ID.

`aliases`, `allowPaidModels` and `maxRunOutputTokens` use the config in effect at the start of each request.
The relay keeps the first Cursor start values for `binaryPath`, `requestTimeoutMs`, `streamIdleTimeoutMs`,
`maxConversationTokens`, `toolCallWindowMs`, `maxConversations`, `conversationIdleMs`, and `maxConcurrentRuns`.
If the new values differ from the first start values, the relay logs `config_restart_required`.
This rule also applies when you remove the block to return to auto mode. It does not apply when you turn Cursor off.

Paid model runs need `providers.cursor.allowPaidModels: true`. No restart is necessary.
To turn off paid runs, remove the key or set it to `false`. The change applies after the reload.
A request with an older config can still start or finish a paid run and incur charges.
The paid model limit does not apply to `count_tokens`.
Without the block, Cursor uses auto mode and does not permit paid models.

SubSwitch resolves `agent`, then `cursor-agent`, on the relay's `PATH`, unless you set
`providers.cursor.binaryPath`. Set that key to the absolute binary path if the macOS
login service cannot find the CLI. The service does not use your shell's `PATH`.

SubSwitch refuses the resolved binary path if any folder belongs to an account other
than the relay user or root. It also refuses a group- or world-writable folder without
the sticky bit. This limit does not affect the standard Cursor CLI install.

## Codex → Claude

Sign in normally with both clients, then enable the reverse path:

```sh
subswitch init --client codex
subswitch serve
subswitch doctor --client codex
subswitch models --client codex
```

`init --client codex --dry-run` previews changes. Use `--yes` for non-interactive
setup, or `--client all` to configure native Codex and the existing project-level
Claude Code integration together. The default `init` behavior remains Claude Code.
`all` selects every client supported by this build (currently Claude Code and Codex);
`both` remains accepted as a compatibility alias. New clients require their own adapters.

Codex setup changes only the user-level `openai_base_url` value, preserving other
TOML settings and comments. It writes SubSwitch's user config to
`$XDG_CONFIG_HOME/subswitch/config.json` (default `~/.config/subswitch/config.json`).
Permitted project settings merge over this fallback; explicit `SUBSWITCH_CONFIG`
remains authoritative. Profiles, routes, sign-in addresses, credential files and
`allowInsecureBaseUrl` opt-ins require the user file or an explicit file.
Start the proxy before launching Codex. Existing custom
providers are not replaced. A custom upstream is preserved only when it is loopback or
you have explicitly set `codexIngress.allowInsecureBaseUrl: true` in the SubSwitch user
config or the `SUBSWITCH_CONFIG` file.
Setup names an unapproved host and stops before writing files.

Set the model in a native Codex role file, for example `~/.codex/claude-worker.toml`:

```toml
model = "sonnet"
model_reasoning_effort = "medium"
```

Reference that file from native `~/.codex/config.toml` if the role is not already
configured:

```toml
[agents.claude_worker]
description = "Delegate a task to Claude"
config_file = "claude-worker.toml"
```

Use `sonnet`, `opus`, `fable`, `haiku`, or a listed canonical Claude ID. Custom aliases live
under `codexIngress.claude.aliases`. Canonical IDs retain precedence, and family
aliases select the newest registered generation, as in the forward resolver.
Custom targets outside the registry can route but do not gain invented native
capability metadata; doctor flags them for review. Model registration does not override provider
account availability. Native model discovery preserves OpenAI's catalog and adds
Claude entries. API-authenticated native Codex traffic retains its API endpoint;
translated Claude inference uses the configured subscription, with no billing fallback.

| Canonical ID | Alias | Rejects effort `none` | Forced tool choice | Default effort |
| --- | --- | --- | --- | --- |
| `claude-sonnet-5-5` | `sonnet` | yes | no | `high` |
| `claude-haiku-5-5` | `haiku` | no | yes | `medium` |
| `claude-sonnet-5` | — | no | yes | `high` |
| `claude-opus-5` | — | no | yes | `high` |
| `claude-opus-5-5` | `opus` | yes | no | `medium` |
| `claude-fable-5` | — | yes | yes | `high` |
| `claude-fable-5-1` | — | yes | no | `high` |
| `claude-fable-5-2` | `fable` | yes | no | `high` |

`sonnet` resolves to Sonnet 5.5, `opus` to Opus 5.5, and `fable` to Fable 5.2.
Use an exact ID, such as `claude-sonnet-5`, `claude-opus-5`, or `claude-fable-5-1`, to keep an earlier model.
Sonnet 5.5 rejects disabled thinking;
its upstream `between_tools` setting is not exposed as effort `none`, because it
still permits thinking between tool calls. Native
model discovery advertises each model's default effort, and outgoing `max_tokens` is
capped at the model's output ceiling (128,000 tokens for every model listed). A request
the model cannot honour is refused with a 400 before anything is sent to Claude:

- `reasoning_effort_unsupported_by_model`: effort `none` on a model that always thinks.
  The Codex picker offers only `low` through `max`, so this comes from a hand-written
  `model_reasoning_effort = "none"`.
- `tool_choice_unsupported_by_model`: `required` or a named tool on a model without
  forced tool choice. Use `auto`.
- `unregistered_claude_model`: a `claude-*` (or `claude:*`) name that no registered model
  or alias routes. SubSwitch refuses it rather than forwarding it to OpenAI. To use a
  Claude model before SubSwitch registers it, add an alias that targets it, for example
  `"codexIngress": { "claude": { "aliases": { "sonnet-next": "claude-sonnet-future" } } }`
  (replace the illustrative target with a real model ID available to your account).
  The alias and the target ID then both route. An unregistered target has no capability
  metadata, so SubSwitch neither caps its `max_tokens` nor applies the refusals above.

The reverse path uses the existing Claude Keychain/file credential store and
refreshes it when needed. `codexIngress.claude.configDir` selects a native Claude
configuration directory; if omitted, `CLAUDE_CONFIG_DIR` and then the native default
apply. `codexIngress.claude.authFile` explicitly selects a file-backed store.
Set these two keys in the user config or in a file selected with `SUBSWITCH_CONFIG`.
A project `subswitch.config.json` can not set them.
Automatic prompt caching is enabled, with cached-token counts and a short hashed
native thread identifier available in logs. If native Codex omits its bearer token on the local
endpoint, SubSwitch uses its existing Codex credential manager only when the
native account ID matches. Incoming credentials are never reused for Claude.

Claude subscription requests include a native identity system preamble. This
compatibility behavior is explicit; SubSwitch does not forge billing attestations,
rewrite product names in user instructions, or run a second agent runtime. Provider
credential-use policies still apply. See [security](SECURITY.md) and the
[live verification notes](e2e/gates/production-parity.md).

State is process-local in both directions. Durable restart/resume and translated
compaction are tracked in [#45](https://github.com/dean0x/subswitch/issues/45), setup
undo in [#46](https://github.com/dean0x/subswitch/issues/46), explicit API auth for
both translating paths in [#47](https://github.com/dean0x/subswitch/issues/47), and
broader content/tool support in [#48](https://github.com/dean0x/subswitch/issues/48).
These are not included in the parity release. Missing reverse continuation state
produces an explicit error; keep the proxy running during active translated sessions.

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
The explicit Messages probe supports only [simulated dry runs](e2e/README.md#explicit-messages-route-probe).

A custom endpoint can ignore the entry without an error. If it returns 400
`invalid_request_error`, SubSwitch returns 400 `invalid_request_error` with
`route_invalid_request` and does not try a fallback.

The [2026-10-19 offline record](e2e/gates/native-thinking-continuity-offline-2026-10-19.json)
describes source commit `a1e2471` only. Its hashes and results do not qualify the current
HEAD. The run does not cover `test/integration/native-messages-aggregation.test.ts` or
later replay changes.

## Effort control

The optional `effort` frontmatter field works on the Codex leg too. Claude Code
sends it as `output_config.effort`, and subswitch forwards it as Responses
`reasoning.effort`. The GPT-5.6 models and `gpt-5.5` retain the backend set:
`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` (Claude Code itself
emits only the last five). The GPT-6 entries register `low`, `medium`, `high`, `xhigh`, and `max`:
`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, and `gpt-6-luna`.
Unregistered Codex IDs also use these five efforts.
The Codex leg drops an unsupported value with an `unsupported_effort_dropped` warning.
The backend default then applies.
Explicit `routes` targets instead reject an unsupported value with `unsupported_effort` at config load.
For a forwarded effort, subswitch logs `codex_effort_applied`.

Sol 6.2 and Astra 6.2 use the Codex effort set.
Their model pages do not confirm `xhigh` or `max` per model.
These two effort sets are not live-verified.

## Configuration

Optional configuration goes in the user config or in a project `subswitch.config.json`
(gitignored). See [`subswitch.config.example.json`](subswitch.config.example.json) for
examples and defaults. Some keys load only from the user config or an explicit file.
The Devin block in the example needs an [accepted user config](SECURITY.md#devin-cli-sign-in).
Without a provider block, Kimi (global) and Cursor use auto mode for direct requests.
An empty block or `enabled: true` configures the provider explicitly. Remove the block to return to auto mode.
Ollama is also on without a provider block. See [Ollama configuration](#ollama-local-models).
See [Removed Gemini route](#removed-gemini-route) for old `providers.gemini` blocks.
Set `enabled: false` in the provider's block to turn it off. Older relays reject these new keys and `providers.cursor.aliases`.

The config file is located by the following precedence (highest wins):

1. `SUBSWITCH_CONFIG` env var — absolute or `~`-relative path; **a missing file is a load error**. `subswitch login devin` can create an accepted user config.
2. Permitted settings from `subswitch.config.json` in the current directory, merged over the user fallback
3. `$XDG_CONFIG_HOME/subswitch/config.json` (default `~/.config/subswitch/config.json`), then built-in defaults.
   SubSwitch uses `XDG_CONFIG_HOME` only when it is an absolute path. A relative or empty value is ignored.

Each Subswitch config must be a regular file of at most 1 MiB. `init` checks this limit before it writes a config.
An explicit `SUBSWITCH_CONFIG` file is authoritative and is not merged with the user fallback.
Explicit config paths passed by callers of `loadConfig` also bypass the merge.
Without `--json`, `doctor` displays every loaded source, and errors identify source paths.

`accessProfiles`, `routes`, `modelRedirects`, `hints`, and the whole `providers.together`,
`providers.kimi`, `providers.gemini`, `providers.cursor`, `providers.zai`, `providers.agy`, `providers.ollama`, and `providers.devin` blocks
load only from the user configuration or an explicit file. Devin has [additional config source rules](SECURITY.md#devin-cli-sign-in).
This rule includes each profile's `allowInsecureBaseUrl` value.
A project file that declares any of these keys fails with an error, even for an empty value.
Move those keys to the user file, or select the file with `SUBSWITCH_CONFIG`.
Use `configVersion: 2` for explicit profiles and routes.
The [Wave 1 example](subswitch.wave1.example.json) shows their format.

Sign-in addresses, credential files and the `allowInsecureBaseUrl` opt-ins also load
only from the user configuration or an explicit file. These keys are
`anthropic.baseUrl`, `providers.codex.baseUrl`, `providers.codex.oauthTokenUrl`,
`providers.codex.authFile`, `codexIngress.subscriptionBaseUrl`,
`codexIngress.apiBaseUrl`, `codexIngress.claude.baseUrl`,
`codexIngress.claude.oauthTokenUrl`, `codexIngress.claude.authFile`,
`codexIngress.claude.configDir`, and `allowInsecureBaseUrl` in `anthropic`,
`providers.codex`, `codexIngress` and `codexIngress.claude`. A project file that sets
one of these keys fails with an error that names the key. Set the key in the user file,
or select the file with `SUBSWITCH_CONFIG`.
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
before it is parsed, and a hit on either is a hard load failure — subswitch prints the
offending key and exits 1 rather than starting:

1. **Keys from an older layout.** A top-level `codex` block or a `codex.models` key is
   rejected with a message naming exactly where each key moved.
2. **Unknown provider ids.** A `providers.<id>` block whose id this build does not ship —
   a typo like `providers.codexx`, or a provider from a future release — is rejected, and
   the message lists the known ids: `codex`, `together`, `kimi`, `gemini`, `cursor`, `zai`, `agy`, `ollama`, and `devin`.
   Set `providers.cursor`, `providers.zai`, `providers.agy`, `providers.ollama` and `providers.devin` only in the user configuration or a file selected with `SUBSWITCH_CONFIG`.

This is deliberate, and the reason is the same in both cases: the config schema **strips**
keys it does not recognise instead of reporting them, so the only alternative to failing
the load is a config file that still sits on disk looking correct while the proxy runs
entirely on defaults — custom aliases gone, `baseUrl` silently back to the public
endpoint, `userAgent` back to the built-in value, and your configured provider reported as
absent. A stripping schema can never tell you what it discarded, which is why the check has
to run on the raw file first and why a refusal to start is the better failure.

### Routable set and aliases

The **built-in model registry** includes nine active Codex IDs:
`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`,
`gpt-6-luna` and `gpt-5.6-luna`. It also includes the [Kimi models](#kimi-models),
the [Together models](#together-models),
and the qualified [Z.ai models](#zai-glm-coding-plan).
Routing follows the registry so a new model becomes available on upgrade with no config edit.
An undeclared, non-reserved model ID that has no other route goes to Anthropic unchanged.
The relay logs one `model_unresolved` warning for it.
Cursor claims `composer`, `grok` and the `cursor:` qualifier. It sends the ID to the CLI after its
[model checks](#cursor-models). The registry itself is not configurable. To reach a Codex model before SubSwitch registers it, point a
`providers.codex.aliases` entry at its id (`"sol-next": "gpt-future-sol"`, replacing
the illustrative target with a real model ID available to your account). The alias
routes to Codex, as do its declared full target ID and qualified spellings such as
`codex:sol-next` and `codex:gpt-future-sol`. A family override such as
`"sol": "gpt-future-sol"` also applies to `codex:sol`. Exact registered IDs remain
pinned. `doctor` warns that the target is unregistered without failing that check;
the provider still determines model availability and account access. Run
`subswitch models --json` for the machine-readable registry.

**Family aliases** let you select the newest stable, non-retired generation in your SubSwitch registry. Upgrading SubSwitch advances these defaults without editing agents.
The proxy does not poll provider catalogs or guess future model IDs at startup.
With default routing, each bare name selects its target in the table.
A configured alias of the same name wins over a bare family. Exact model IDs stay pinned.
The relay logs `alias_shadowed` when an exact ID takes precedence over an alias or an existing alias takes precedence over a bare Cursor family.
These collisions do not invalidate alias declarations. A bare Cursor family does not change an existing alias route.
Text `subswitch doctor` warns if a user alias or its target starts with `devin:`.

The Codex rows other than `astra` and `terra`, and the Claude rows, match the
[Codex catalog](https://learn.chatgpt.com/docs/models) and [Claude catalog](https://platform.claude.com/docs/en/models/overview) as of 2026-11-18.

| Client | Agent model | Default upstream model |
| --- | --- | --- |
| Claude Code | `sol` | `gpt-6.2-sol` |
| Claude Code | `astra` | `gpt-6.3-astra` |
| Claude Code | `luna` | `gpt-6-luna` |
| Claude Code | `terra` | `gpt-6.1-terra` |
| Claude Code | `kimi` | `k3.1-pro` |
| Claude Code | `kimi-highspeed` | `k3.1-pro-highspeed` |
| Codex (Claude routing enabled) | `sonnet` | `claude-sonnet-5-5` |
| Codex (Claude routing enabled) | `opus` | `claude-opus-5-5` |
| Codex (Claude routing enabled) | `fable` | `claude-fable-5-2` |
| Codex (Claude routing enabled) | `haiku` | `claude-haiku-5-5` |

Both `astra` and `codex:astra` select `gpt-6.3-astra` by default.
OpenAI documents Codex CLI 0.177.1 or later for Astra 6.3.
Use the full ID to pin Astra 6.2 or GPT-6 Astra.

Both `terra` and `codex:terra` select `gpt-6.1-terra` by default.
On 2026-12-06, the relay sent its then-default user agent, `codex_cli_rs/0.144.6`.
Terra 6.1 returned a streamed tool call with the expected argument.
The relay sent the linked tool result, and the model returned the exact final answer with a completed terminal event.
This check applies to the relay. The Codex catalog lists Codex CLI 0.159.0 or later for Terra 6.1.
Set `providers.codex.userAgent` to change the relay value.

Run `subswitch models --client all` to see both catalogs and effective aliases,
or add `--json` for machine-readable output. Older registered IDs such as
`gpt-6-sol` and `claude-sonnet-5` remain available explicitly.

If no [model redirect](#model-redirect) matches, an exact model ID takes precedence over an alias.
A `providers.codex.aliases` entry cannot use a reserved Claude Code name as its key or target.
Reserved names include `claude-*`, `sonnet`, `opus`, `haiku`, `fable`, `best` and `inherit`.
`fable` and `best` are reserved as exact words or with a `[...]` suffix, so `bestie` stays available.
Use a `target` rule in `modelRedirects` to route a reserved Claude Code name to another provider.
Use a `primary` rule to keep Anthropic first and add fallback targets.

**Retired models.** Exact IDs and `codex:<id>` pins still route to Codex.
Retired models do not win family aliases, count as active, or appear in the default `subswitch models` table.
`models --json` lists these IDs with `retired: true` and `routable: false`.
`doctor` reports an info finding for each agent with a retired pin.

The Codex picker removed `gpt-5.6-sol` and `gpt-5.6-terra` on 2026-12-02.
Both IDs completed a live request on 2026-12-06, but the registry marks both as retired.
`gpt-5.5` is also retired. Codex stopped its service for that ID on 2026-10-14.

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
| `providers.cursor` mode, `aliases`, `allowPaidModels` and `maxRunOutputTokens` | See [Cursor configuration](#cursor-configuration) |
| `providers.agy` opt-in state | Removal or `enabled: false` turns off the `agy` route. |
| `providers.ollama` except `address` | On or off and time limits for the local route |
| `providers.devin.enabled`, `aliases`, and `termsNotice` | Route state, aliases, and the notice record. |
| `limits.maxBufferedBodyBytes` | Claude Code requests |

These keys need a relay restart: `port`, `logLevel`, `configVersion`, `accessProfiles`, `routes`,
`anthropic`, `codexIngress`, `limits.pingIntervalMs`, `providers.ollama.address`, and all `providers.codex` keys except `aliases`.
The relay keeps the start values for these keys. After Cursor first starts, its other keys also need a restart.
After `agy` first starts, changes to its binary path and limits also need a restart.
After Devin first starts, changes to its binary path and limits also need a restart.
If the Codex client ingress is on, a change to `limits.maxBufferedBodyBytes` logs `config_restart_required`.
The new limit applies to Claude Code requests, but the Codex client ingress keeps its start limit.
To apply start values with the same Subswitch version, [stop the relay](#stop-a-relay) and start it again.
A handover keeps the old port. To change ports, stop the old relay and start a relay on the new port.

A rejected reload keeps the last accepted config. See [Log events](#log-events) for the reason codes.
If the reload would leave more than 32 old provider instances in use or not yet closed, the relay defers it.
It keeps the current config and tries again at a later check.

`doctor` reads the files on disk, so its result can differ from the relay after a rejection.
Reload adds no fields to the health reply or to `doctor --json`.
For Cursor on and off by reload, check for `version` 0.13.0 or later in `/__subswitch/health`.

### Config reference

Minimal example — only override what you need:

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
| `modelRedirects` | `{}` | Up to 16 exact Claude Code source names. Use `target` or `primary: "anthropic"` with `fallbacks`. A named source also needs `claudeModel`. The `enabled` field defaults to `true`. See [Model redirect](#model-redirect). |
| `providers.gemini` | not set | Accepted for compatibility. No key can enable the route. |
| `authFallbacks` | `{}` | Up to 64 exact request model names. Each entry specifies a `claudeModel`. Use the user config or `SUBSWITCH_CONFIG`. See [Switch to Claude when a provider sign-in fails](#switch-to-claude-when-a-provider-sign-in-fails). |
| `hints.notEnabled` | not set | Text after the first sentence of a Together, Kimi, Cursor or Ollama reply when that provider is off. Gemini, `agy` and Devin ignore this hint. |
| `anthropic.baseUrl` | `"https://api.anthropic.com"` | Anthropic passthrough base URL |
| `anthropic.connectTimeoutMs` | `10000` (10 s) | **Anthropic leg only** — DNS resolution and TCP connection establishment timeout (see note below) |
| `anthropic.maxUpstreamSockets` | `256` | **Anthropic leg only** — max sockets in the keep-alive pool (see note below) |
| `anthropic.allowInsecureBaseUrl` | `false` | **Security opt-in** — when false (the default), the relay does not start if `anthropic.baseUrl` points at a host other than `api.anthropic.com`. `subswitch service install` also refuses and writes no plist. Set to `true` only when routing through a trusted proxy in front of Anthropic's API. Loopback addresses are always exempt. |
| `providers.codex.baseUrl` | `"https://chatgpt.com/backend-api/codex"` | Codex backend base URL — override to route subswitch through the wire recorder |
| `providers.codex.oauthTokenUrl` | `"https://auth.openai.com/oauth/token"` | Token refresh endpoint for the Codex OAuth flow |
| `providers.codex.authFile` | `"~/.codex/auth.json"` | Path to the Codex credential file written by `codex login` |
| `providers.codex.userAgent` | `"codex_cli_rs/0.177.3"` | User-agent string sent on Codex leg requests |
| `providers.codex.aliases` | `{}` | Custom alias overrides — map a short name to a canonical model id. Wins over derived family aliases; loses to exact registry ids. |
| `providers.codex.reasoningCache.maxEntries` | `4096` | Maximum LRU entries in the reasoning round-trip cache |
| `providers.codex.reasoningCache.maxBytes` | `67108864` (64 MiB) | Maximum total byte footprint of the reasoning cache |
| `providers.codex.requestTimeoutMs` | `600000` (10 min) | Wall-clock time limit per Codex request |
| `providers.codex.streamIdleTimeoutMs` | `300000` (5 min) | Codex stream idle timeout — resets on each SSE chunk |
| `providers.codex.maxSseEventBytes` | `4194304` (4 MiB) | Maximum bytes per individual SSE event from the Codex upstream |
| `providers.codex.maxAggregateBytes` | `67108864` (64 MiB) | Maximum total accumulated frame bytes for non-streaming response aggregation; exceeding this returns 502 |
| `providers.codex.allowInsecureBaseUrl` | `false` | **Security opt-in** — when false (the default), the relay does not start if `providers.codex.baseUrl` or `providers.codex.oauthTokenUrl` points at a host other than `chatgpt.com` or `auth.openai.com`. `subswitch service install` also refuses and writes no plist. This prevents credential forwarding to an untrusted host. Set to `true` only when routing through a trusted proxy. Loopback addresses are always exempt. |
| `providers.together.baseUrl` | `"https://api.together.ai/v1"` | Together AI base URL; requests go to `<baseUrl>/chat/completions`. **User config or `SUBSWITCH_CONFIG` only** — a project file that sets any `providers.together` key fails at load. HTTPS only (HTTP on loopback); no userinfo, query or fragment. |
| `providers.together.allowInsecureBaseUrl` | `false` | **Security opt-in** — when `true`, the relay also accepts `api-inference.together.ai` and `us-api.together.ai` on the default HTTPS port. SubSwitch accepts loopback URLs for tests. All other hosts, such as `api.together.xyz`, prevent relay startup. |
| `providers.together.aliases` | `{}` | Alias targets must be one of the six registered Together model ids (see [Together models](#together-models)). Any other target is rejected with an `alias_rejected` warning; use `together:<model-id>` for other Together models. |
| `providers.together.outputCap` | `16384` | Maximum `max_tokens` sent to Together per request. Bounds output tokens only, not input tokens or spend. |
| `providers.together.reasoningCache.maxEntries` | `1024` | Maximum LRU entries in the Together reasoning cache |
| `providers.together.reasoningCache.maxBytes` | `16777216` (16 MiB) | Maximum total byte footprint of the Together reasoning cache |
| `providers.together.reasoningCache.maxTurnBytes` | `1048576` (1 MiB) | Maximum reasoning bytes kept for one turn (at most 1 MiB); larger reasoning is not kept |
| `providers.together.requestTimeoutMs` | `600000` (10 min) | Wall-clock time limit per Together request |
| `providers.together.streamIdleTimeoutMs` | `300000` (5 min) | Together stream idle timeout — resets on each SSE chunk |
| `providers.together.maxSseEventBytes` | `4194304` (4 MiB) | Maximum bytes per individual SSE event from Together |
| `providers.together.maxAggregateBytes` | `67108864` (64 MiB) | Maximum total accumulated frame bytes for non-streaming response aggregation; exceeding this returns 502 |
| `providers.kimi` | not set | Auto mode without the block. Set only in the user config or a file that `SUBSWITCH_CONFIG` names. |
| `providers.kimi.enabled` | not set | Set to `false` for a fixed local off reply. An empty block enables explicit diagnostics. |
| `providers.kimi.region` | `"global"` | `global` (`api.kimi.ai`, `auth.kimi.ai`) or `mainland-cn` (`api.kimi.com`, `auth.kimi.com`). Selects the Kimi hosts and the Kimi CLI sign-in file. |
| `providers.kimi.baseUrl` | `"https://api.kimi.ai/coding/v1"` (global), `"https://api.kimi.com/coding/v1"` (mainland-cn) | Kimi coding API base URL; requests go to `<baseUrl>/messages?beta=true`. Must use the HTTPS host of the region on the default port. |
| `providers.kimi.oauthTokenUrl` | `"https://auth.kimi.ai/api/oauth/token"` (global), `"https://auth.kimi.com/api/oauth/token"` (mainland-cn) | Kimi sign-in renewal endpoint. Must use the HTTPS sign-in host of the region on the default port. |
| `providers.kimi.authFile` | `"~/.kimi-code/credentials/kimi-code-env-0e4f99c69cc27850.json"` (global), `"~/.kimi-code/credentials/kimi-code.json"` (mainland-cn) | The Kimi CLI sign-in file. Must be an absolute or `~` path that ends in `credentials/` and the file name of the region. Set it when the Kimi CLI uses `KIMI_CODE_HOME`. |
| `providers.kimi.aliases` | `{}` | Custom aliases — map a short name to a Kimi model id. Exact registry ids win over an alias. |
| `providers.kimi.reasoningCache.maxEntries` | `1024` | Maximum LRU entries in the Kimi thinking cache |
| `providers.kimi.reasoningCache.maxBytes` | `16777216` (16 MiB) | Maximum total byte footprint of the Kimi thinking cache |
| `providers.kimi.reasoningCache.maxTurnBytes` | `1048576` (1 MiB) | Maximum thinking bytes kept for one turn (at most 1 MiB); larger thinking is not kept |
| `providers.kimi.requestTimeoutMs` | `600000` (10 min) | Wall-clock time limit per Kimi request |
| `providers.kimi.streamIdleTimeoutMs` | `300000` (5 min) | Kimi stream idle timeout — resets on each SSE chunk |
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
| `providers.ollama` | not set | On without the block. Set only in the user config or a file that `SUBSWITCH_CONFIG` names. See [Ollama](#ollama-local-models). |
| `providers.ollama.enabled` | on | Boolean. Set to `false` to turn the route off. |
| `providers.ollama.address` | `127.0.0.1:11434` | Loopback IP literal and port from `1` to `65535`. An address change needs a relay restart. |
| `providers.ollama.requestTimeoutMs` | `1800000` (30 min) | Total request time. Integer from `1` to `2147483647`. |
| `providers.ollama.streamIdleTimeoutMs` | `600000` (10 min) | Stream idle limit after the first complete reply line. Integer from `1` to `2147483647`. |
| `providers.ollama.connectTimeoutMs` | `1000` (1 s) | Time to connect for a chat. Integer from `1` to `2147483647`. |
| `providers.ollama.startTimeoutMs` | `30000` (30 s) | Time for Ollama to start and become ready. Integer from `1` to `120000`. |
| `limits.maxBufferedBodyBytes` | `33554432` (32 MiB) | Maximum request body bytes the relay buffers. For a larger body, the relay can identify the model only if `model` is the first field. On a supported path, a `target` match or a selected translated route can give `413 request_too_large`. For a `primary` match, the relay streams the body to Anthropic. See [Server connection tuning](#server-connection-tuning) and the [Ollama guard limit](#ollama-local-models). |
| `limits.pingIntervalMs` | `15000` (15 s) | Interval between SSE ping frames sent to clients during long Codex streams |
| `codexIngress.enabled` | `false` | Enable the reserved native Codex ingress endpoints. |
| `codexIngress.subscriptionBaseUrl` | `"https://chatgpt.com/backend-api/codex"` | Native Codex subscription upstream. |
| `codexIngress.apiBaseUrl` | `"https://api.openai.com/v1"` | Native OpenAI API upstream; uses client-supplied credentials. |
| `codexIngress.connectTimeoutMs` | `10000` | TCP connection establishment budget only; no TLS, HTTP-header, or WebSocket-handshake deadline. |
| `codexIngress.maxUpstreamSockets` | `256` | Maximum sockets per raw HTTP upstream pool, plus a shared bound for native upstream WebSocket lifetimes. |
| `codexIngress.allowInsecureBaseUrl` | `false` | **Security opt-in** — allow non-default OpenAI upstream hosts or ports only when trusted. Loopback is exempt. |
| `codexIngress.claude.enabled` | `false` | Enable Claude model resolution, translation, discovery, and collaboration namespace adaptation. |
| `codexIngress.claude.baseUrl` | `"https://api.anthropic.com"` | Claude Messages upstream. |
| `codexIngress.claude.oauthTokenUrl` | `"https://platform.claude.com/v1/oauth/token"` | Claude subscription refresh endpoint. |
| `codexIngress.claude.configDir` | `unset` | Native Claude config directory; otherwise uses `CLAUDE_CONFIG_DIR` or `~/.claude`. |
| `codexIngress.claude.authFile` | `unset` | Explicit credential file; otherwise uses the native macOS Keychain or the config directory credential file. |
| `codexIngress.claude.aliases` | `{}` | Custom aliases targeting `claude-*` IDs; cannot claim OpenAI names. Exact canonical IDs retain precedence. |
| `codexIngress.claude.allowInsecureBaseUrl` | `false` | **Security opt-in** — allow trusted non-default Claude inference/refresh hosts or ports. Loopback is exempt. |
| `codexIngress.claude.requestTimeoutMs` | `600000` | Wall-clock limit for each translated Claude request, including refresh and streaming. |
| `codexIngress.claude.streamIdleTimeoutMs` | `300000` | Maximum upstream SSE idle interval; resets when data arrives. |
| `codexIngress.claude.maxSseEventBytes` | `4194304` | Maximum bytes in one Claude SSE event. |
| `codexIngress.claude.maxAggregateBytes` | `67108864` | Maximum accumulated Claude event bytes per response; excess returns a synthesized 502. |
| `codexIngress.claude.reasoningCache.maxEntries` | `4096` | Shared LRU entry ceiling across continuation snapshots, thinking replay, and adapted-response markers. |
| `codexIngress.claude.reasoningCache.maxBytes` | `67108864` | Shared serialized UTF-8 byte ceiling, including cache keys. Oversized entries are not cached; evicted continuation/replay state returns 409. |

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

An older relay refuses a config file with the new `hints` key.

> **Transport scope**: `anthropic.*` and `codexIngress.*` transport limits control their
> raw HTTP pools. `codexIngress.maxUpstreamSockets` also bounds the total pending/active
> upstream WebSocket connections until they close; waiting clients acquire a slot when
> one closes. Translating provider requests use `fetch` and their own request/idle limits.

> **Operator caveats for `connectTimeoutMs`**: (1) **No effect on pooled sockets.**
> With `maxUpstreamSockets: 256` and keep-alive on, steady-state traffic reuses
> existing connections — there is no connect phase — so the budget does nothing after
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
> [0.3.0 changelog](CHANGELOG.md#030---2026-08-19) for details.

> **Behavior when an upstream connects but never responds**: the Anthropic leg has no
> relay-side timer on the response phase. If an upstream accepts the TCP connection and
> request body but then goes silent, the client will receive no response until its own
> timeout fires (measured: `STATUS=000 TOTAL=20s curl_rc=28` with a 20 s curl timeout).
> This is deliberate: a relay that invents a 504 for a wedged origin produces a
> status the origin never emitted. A direct connection to api.anthropic.com would hang
> the same way. `server.requestTimeout` (600 s, above) bounds only request _receipt_,
> not the response, so nothing relay-side fires in this case.

### agy config keys and limits

| Key or fixed limit | Default | Maximum | Effect |
| --- | --- | --- | --- |
| `providers.agy` | absent | — | `subswitch login agy` sets this in the user or explicit config. Without it, the route is off. |
| `providers.agy.enabled` | unset | — | `false` turns the route off. |
| `providers.agy.binaryPath` | `agy` on `PATH` | — | An absolute path to the native executable. An unverified install gets a fixed reply. |
| `providers.agy.startTimeoutMs` | `30000` | `120000` | Stop the start if it exceeds the time limit. |
| `providers.agy.requestTimeoutMs` | `600000` | `3600000` | Limit the whole agent turn, with all tool calls and permission prompts. |
| `providers.agy.streamIdleTimeoutMs` | `300000` | `900000` | End the turn if `agy` sends no update within the limit. Pause this limit while Claude Code runs a tool. |
| `providers.agy.holdTimeoutMs` | `150000` | `170000` | End the conversation if a held tool result does not arrive in time. |
| `providers.agy.conversationIdleMs` | `900000` | `3600000` | Expire a conversation after this much idle time. |
| `providers.agy.maxLiveProcesses` | `4` | `16` | Close an idle process or refuse a new one at the limit. |
| `providers.agy.maxActivePrompts` | `4` | `16` | Refuse a new prompt at the limit. |
| `providers.agy.maxConversations` | `32` | `256` | Refuse a new conversation at the limit. |
| `providers.agy.maxHeldCalls` | `16` | `64` | End a turn with too many held calls. |
| `providers.agy.toolCallWindowMs` | `150` | `2000` | Collect related calls within the window. Refuse late calls. |
| `providers.agy.maxPromptBytes` | 4 MiB | 16 MiB | Refuse a prompt over the byte limit. |
| `providers.agy.maxRunOutputTokens` | `32000` | `128000` | Stop at the lower of the route limit and the request's `max_tokens`. |
| Tool input | 256 KiB | fixed | Refuse an input over the limit. |
| Tool result | 1 MiB | fixed | Refuse a result at or above the limit. |
| ACP line and turn output | 4 MiB per line; 64 MiB per turn | fixed | Stop on excess output. |
| ACP stderr | 64 KiB | fixed | Stop on excess output. |
| MCP request body | 1 MiB | fixed | Refuse an over-limit request. |
| MCP session count | 1 per process binding | fixed | Refuse a second session. |
| MCP open requests | `maxHeldCalls` plus 2 | fixed formula | Refuse excess open requests. |
| Start retry delay | 30 s | fixed | A later request can try again after the delay. |
| Failed stream requests | 60 s; `maxConversations` records | fixed | Answer a repeat with the first error. |
| Version check | 5 s; 256 bytes | fixed | Refuse an over-limit version check. |
| Cancel grace | 5 s | fixed | Stop the process if the turn does not end cleanly. |

Before the reply starts, a route error returns an HTTP error with `x-should-retry: false`.
After the headers, the stream sends one `error` event and ends.
Claude Code can then send the same request again without a stream. For 60 s, the relay answers it with the same error and does not start `agy`. A new stream request for the same work ends this period.

### Devin config keys and limits

| Key or fixed limit | Default | Maximum | Effect |
| --- | --- | --- | --- |
| `providers.devin.enabled` | unset | — | Only `true` turns the route on. |
| `providers.devin.binaryPath` | `devin` on `PATH` | — | Set an absolute path to the native CLI. |
| `providers.devin.aliases` | `{}` | — | Map aliases to CLI model IDs. Omit `devin:` from the keys and values. |
| `providers.devin.termsNotice` | unset | 200 characters | The login command saves the notice record. |
| `providers.devin.startTimeoutMs` | `30000` | `120000` | Stop the start at the time limit. |
| `providers.devin.requestTimeoutMs` | `1800000` | `3600000` | Limit the whole message, with tool calls and permission prompts. |
| `providers.devin.streamIdleTimeoutMs` | `900000` | `1800000` | End the turn after this much silence. |
| `providers.devin.holdTimeoutMs` | `150000` | `170000` | End the conversation if a held tool result does not arrive in time. |
| `providers.devin.conversationIdleMs` | `900000` | `3600000` | Expire an idle conversation. |
| `providers.devin.maxLiveProcesses` | `4` | `16` | Close an idle process or refuse a new one at the limit. |
| `providers.devin.maxActivePrompts` | `4` | `16` | Refuse a new prompt at the limit. |
| `providers.devin.maxConversations` | `32` | `256` | Refuse a new conversation at the limit. |
| `providers.devin.maxHeldCalls` | `16` | `64` | End the turn at excess simultaneous calls. |
| `providers.devin.toolCallWindowMs` | `150` | `2000` | Collect related tool calls within this time. |
| `providers.devin.maxPromptBytes` | `4194304` | `16777216` | Refuse a prompt over the byte limit. |
| `providers.devin.maxRunOutputTokens` | `128000` | `128000` | Limit reply text by byte count. The request's `max_tokens` can lower the limit. |
| Tool input | 256 KiB | fixed | Refuse an input over the limit. |
| Tool result | 1 MiB | fixed | Refuse a result at or above the limit. |
| Start retry delay | 30 s | fixed | Return the start error again if a new start is due before the delay ends. |
| Failed stream requests | 60 s; `maxConversations` records | fixed | Answer a repeat with HTTP 409 and the first error. Do not start Devin again. |
| Version check | 5 s; 4 KiB | fixed | Refuse an over-limit version check. |

### Server connection tuning

subswitch configures its inbound `http.Server` with the following fixed values:

| Property | Value | Rationale |
|----------|-------|-----------|
| `requestTimeout` | `600 000` ms (10 min) | Bounds **receipt of the request only** — it stops once the request body has arrived, so it can never cut short a slow completion or a long stream. On expiry subswitch returns an Anthropic-shaped `408`. |
| `headersTimeout` | `120 000` ms (2 min) | Bounds receipt of the **request headers** only. Same `408` on expiry. |
| `keepAliveTimeout` | `300 000` ms (5 min) | **Deliberately long.** Claude Code's connection pool keeps sockets open for reuse. At Node's default 5 s, an idle socket gets a FIN/RST from subswitch; if that close races an outgoing POST, undici will **not** retry the resulting ECONNRESET for a non-idempotent request. 300 s means sockets outlive any realistic inter-request gap. |
| `maxRequestsPerSocket` | `0` (unlimited) | Prevents connection cycling on long-lived agents |
| `maxHeaderSize` | `65 536` bytes (64 KiB) | Anthropic's own limit; subswitch returns a `431 Request Header Fields Too Large` (Anthropic-shaped) when exceeded |

If the relay selects an enabled translated route for a body above `limits.maxBufferedBodyBytes`, it returns HTTP 413.
The relay drains the remaining upload bytes before it closes the connection. This lets the client read the reply.
For Anthropic-bound bodies above the window, subswitch streams the body unchanged except
for the first top-level `model` value of a named match.
See [Use a named source for a subagent](#use-a-named-source-for-a-subagent).
Anthropic enforces its own payload limits. To route an over-window body, the relay must read
enough bytes to identify the model; a client that declares a large
Content-Length and then dribbles data slowly will hold the connection open until
`server.requestTimeout` (10 min) — this is inherent to needing the model name for routing.

For Kimi, Together, and Z.ai, the relay accepts up to 8,192 array entries per Messages request.
This total includes messages, tool definitions, system blocks, and message content blocks.
The relay returns HTTP 400 if the request exceeds this limit.

### Token counting on the Codex leg

The Codex leg answers `/v1/messages/count_tokens` locally. It estimates one token per four request bytes, with the result rounded up.
It excludes base64 data in picture and document blocks in messages and tool results.
It adds 3,000 tokens for each picture, even if the relay cannot send it. Other routes do not use this rule.

### `subswitch models --json`

`subswitch models --json` returns one JSON object. It reports the model registry,
aliases, redirect rules, and Cursor policy for the current config.
It makes no network calls, reads no credentials, and does not start the Cursor CLI.

```
subswitch models --json | jq .models[].id
```

**Claude Code schema** (`schemaVersion: 1`, with abbreviated `models` and `basePool` arrays):

```json
{
  "kind": "models",
  "schemaVersion": 1,
  "subswitchVersion": "<installed version>",
  "name": "subswitch",
  "fallbackProvider": "anthropic",
  "configPath": "/path/to/subswitch.config.json",
  "configFileFound": true,
  "providers": [
    { "id": "anthropic", "displayName": "Anthropic", "routing": "passthrough" },
    { "id": "codex", "displayName": "Codex", "routing": "registry" },
    { "id": "together", "displayName": "Together", "routing": "registry" },
    { "id": "kimi", "displayName": "Kimi", "routing": "registry" },
    { "id": "gemini", "displayName": "Gemini", "routing": "registry", "state": "removed" },
    { "id": "cursor", "displayName": "Cursor CLI", "routing": "registry" }
  ],
  "models": [
    {
      "id": "gpt-6.2-sol",
      "provider": "codex",
      "aliases": [{ "name": "sol", "source": "derived" }],
      "family": "sol",
      "gen": [6, 2],
      "reasoningEfforts": ["low", "medium", "high", "xhigh", "max"],
      "routable": true,
      "preview": false,
      "retired": false,
      "source": "registry"
    },
    {
      "id": "gpt-5.5",
      "provider": "codex",
      "aliases": [],
      "gen": [5, 5],
      "routable": false,
      "preview": false,
      "retired": true,
      "source": "registry"
    }
  ],
  "modelRedirects": [
    {
      "source": "claude-opus-5-5",
      "kind": "primary",
      "claudeModel": null,
      "enabled": true,
      "triggers": ["limit"],
      "targets": [{ "provider": "codex", "id": "gpt-6.2-sol", "metered": false }],
      "status": "on",
      "reason": "ok"
    }
  ],
  "cursor": {
    "qualifier": "cursor:",
    "active": false,
    "allowPaidModels": false,
    "basePool": ["composer-2.5", "grok-4.7-high", "cursor-grok-4.6-high"]
  }
}
```

**Field notes**:

- `schemaVersion` is an integer. A change that breaks compatibility increases it.
  For the default or `--client claude-code` output, check `schemaVersion === 1` first.
  The Codex and combined outputs use version 2 and the `client` field.
- `modelRedirects` and `cursor` are new keys in schema 1. If either key is absent, the CLI is an older version.
  Check for each key before use. Do not treat a missing `modelRedirects` key as an empty list.
- `configPath` is a local path. Do not publish it.
- `gen` is an integer tuple (`[5, 6]`), not a string (`"5.6"`). Use it to compare generations as numbers.
  The report omits `gen` when the registry does not give a generation.
- `preview` and `retired` are booleans in every model row.
  A retired entry stays in the report with `routable: false` and no derived alias.
- The report omits `family` when the registry entry has no family (for example, `gpt-5.5`).
- `reasoningEfforts` is an array of strings, present only when the registry entry
  narrows the accepted Responses effort vocabulary below the backend default
  (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Absence means the
  full backend set applies. Every GPT-6 entry declares `low`, `medium`, `high`, `xhigh`, `max`.
- Schema 1 `providers[].id` uses `anthropic`, `codex`, `together`, `kimi`, `gemini`, `cursor`, `agy`, and `devin`.
  The Gemini provider has `state: "removed"`. Its models have `routable: false`.
  The `agy` provider reports opt-in state, not sign-in or readiness.
  The Devin provider reports route state and family count. When on, the top-level `devin` object lists the compiled families.
  `fallbackProvider: "anthropic"` names the default passthrough destination. It has no entries in `models`.
  For Z.ai and Ollama, use `subswitch models --json --schema-version 4`. Schemas 1 and 2 omit these providers.
- `aliases[].source` is `"derived"` for family aliases from the registry, or
  `"config"` for aliases from the provider config.

**Redirect rules (`modelRedirects`)**

The array has one row per rule, in config key order. If there are no rules, it is `[]`.

| Field | Value |
| --- | --- |
| `source` | The source name from the config. |
| `kind` | `"primary"` for an Anthropic-first rule, or `"target"` for a direct redirect. |
| `claudeModel` | The Claude catalog ID for a named rule, even if the rule is off. Other rules report `null`. |
| `enabled` | The rule's boolean flag. The default is `true`. |
| `triggers` | The trigger list for a `primary` rule, in config order. The default is `["limit"]`. A `target` rule reports `[]`. |
| `targets` | One resolved target for `target`, or resolved fallbacks in config order for `primary`. Each entry has only `provider`, `id` (the resolved model ID), and `metered` (a boolean). Dead and invalid rules have `[]`. A disabled rule with a removed target also has `[]`. |
| `status` and `reason` | A valid rule has `"on"` / `"ok"` if enabled, or `"off"` / `"disabled"` if disabled. An enabled `target` rule to a removed route has `"dead"` / `"route_removed"`. An invalid rule has `"invalid"` and one of the codes below. |

| Invalid `reason` | Meaning |
| --- | --- |
| `target_unqualified` | The target does not use a known `provider:model` qualifier. |
| `target_unresolved` | The target does not resolve to a model. |
| `target_provider_mismatch` | The target resolves to a different provider. |
| `target_removed` | An enabled `primary` rule names a removed route as a fallback. |
| `provider_inactive` | The target provider is inactive. |
| `fallback_unsupported` | The target does not support fallback. |
| `redirect_unsupported` | The target provider does not accept redirects. |
| `metered_opt_in_required` | The target requires `metered: true`. |
| `duplicate_target` | Two fallback entries resolve to the same provider and model ID. |

An invalid rule does not stop the report. If the rule is enabled, `serve` refuses to start.
If the rule is disabled, `serve` skips target resolution for that rule, but the report still checks it.
Config load fails on [source collisions or invalid `claudeModel` values](#use-a-named-source-for-a-subagent).
It also fails if a `target` rule sets `triggers` or a `primary` rule has an invalid [trigger list](#use-anthropic-first-with-model-fallback).
On a config load failure, `models --json` exits with code 1 and leaves stdout empty.

Do not copy report fields into a user config. In particular, do not add `metered: true` on the user's behalf.
Only the user can opt in to a metered target. Older releases can reject that config field.
Do not write non-default `triggers` into a user config on the user's behalf. Older releases reject the `triggers` key.
Omit `triggers` to keep the default and support those releases.

**Cursor policy (`cursor`)**

| Field | Value |
| --- | --- |
| `qualifier` | `"cursor:"`. |
| `active` | `true` when the config has a `providers.cursor` block that is not explicitly off. It does not report sign-in or CLI availability. |
| `allowPaidModels` | The boolean value of `providers.cursor.allowPaidModels`. The default is `false`. |
| `basePool` | The model IDs compiled into subswitch. This list is not a live Cursor catalog. |

**Other JSON outputs**

For `--client codex`, version 2 has this shape (model rows are abbreviated):

```json
{"kind":"models","schemaVersion":2,"client":"codex","subswitchVersion":"0.6.0","fallbackProvider":"codex","enabled":true,"models":[{"id":"claude-sonnet-5-5","provider":"claude","registered":true,"aliases":["sonnet"]}]}
```

For `--client all`, version 2 uses `client: "all"` and a `clients` object:
`{"kind":"models","schemaVersion":2,"client":"all","clients":{"claude-code":<version-1 object>,"codex":<version-2 Codex object>}}`.
Check both `schemaVersion` and `client`. Codex rows have `id`, `provider`, `registered`, and `aliases`.
Codex model rows use `provider: "claude"`. Only `clients["claude-code"]` has `modelRedirects` and `cursor`.

Use `subswitch models --json --schema-version 3 --client <client>` to discover explicit routes.
Only schema 3 reports `routes`. Its provider IDs are `codex` and `claude`, not the schema 1 list.

**Claude Code picker catalog (schema 4)**

```sh
subswitch models --json --schema-version 4
```

Schema 4 accepts only the Claude Code client, which is the default. It returns one compact JSON line.
It uses the compiled catalog, local config, and the saved Ollama snapshot for the configured address.
It does not read sign-in data, start a provider, or make network calls. Schemas 1 to 3 keep their formats.

- `providers` lists the qualifiers and config enablement. Kimi and Cursor show `enabled: true` in auto mode.
  Gemini shows `enabled: false` and `state: "removed"`. Its rows have `picker: false`.
  Cursor also reports `allowPaidModels`.
  Ollama reports an opaque `endpointId` and a `snapshotRevision`. The revision is `null` if Ollama is off or no valid snapshot exists.
- `families` includes family winners and models without a family, including all six Together models.
  `modelLine` is the name to put on a Claude Code `model:` line for a picker entry.
  It uses the bare name when that name selects the provider, or a qualified name otherwise.
  Use `picker` to select candidate rows. Not every row is a usable family alias.
  Kimi rows list the effort values the route accepts and report `defaultEffort: "high"`.
  Ollama lists only checked local models with their context limits and qualified names.
  `billing` is `included`, `paid` or `unknown`.
  Cursor plan pool families and local Ollama models say `included`. Cursor paid-only families say `paid`.
  All other rows, including unverified Cursor versions, say `unknown`. Do not read `unknown` as included.
  Together requests use your Together balance.
- `danglingAliases` lists configured aliases whose targets are not in the catalog. They do not add picker rows.

The catalog does not check live access or your account. Your plan can differ from the Cursor billing record.

## How the Codex leg works

- **Auth**: reads `~/.codex/auth.json`, proactively refreshes the OAuth access
  token when it expires within 120 s, and writes back atomically while
  preserving unknown keys. If the Codex CLI rotates tokens concurrently, the
  newer file wins. On a 401 mid-flight, subswitch force-refreshes and retries
  exactly once.
- **Request**: Anthropic Messages → OpenAI Responses (`system` →
  `instructions`, tools → function tools, `tool_use`/`tool_result` →
  `function_call`/`function_call_output`). Always streams upstream with
  `store: false` and `include: ["reasoning.encrypted_content"]`.
- **Reasoning round-trip**: encrypted reasoning items are held in a bounded
  in-memory LRU keyed by tool `call_id` and re-injected directly before the
  matching `function_call` on the follow-up request. A cache miss degrades
  (logged as `reasoning_cache_miss`) rather than breaks.
- **Response**: Responses SSE is translated to the Anthropic SSE event
  sequence, with pings during upstream silence; non-streaming clients get an
  aggregated JSON message.

Codex sign-in errors include these messages:

- “Subswitch did not find the Codex sign-in. Run `codex login` in your own Terminal.”
- “Subswitch cannot read the Codex sign-in. Run `codex login` in your own Terminal.”
- “The Codex sign-in has ended. Run `codex login` in your own Terminal.”
- “Subswitch cannot write the Codex sign-in.”

### Pictures on the Codex route

The relay sends pictures to OpenAI on a direct request, a redirect to Codex, or a fallback to Codex.
This includes pictures from earlier Claude turns. The relay sends inline PNG, JPEG, GIF and WebP pictures in user messages and tool results.
If it cannot send a picture or document in those positions, it gives the model a short reason instead.
Configured routing groups still refuse pictures.

- **Limits:** The default request body limit is 32 MiB. Each picture data URL can have at most 20,971,520 characters.
  The public API limit is 1,500 pictures per request. The relay does not count pictures against that limit.
  More than 1,500 replaced blocks in one request cause HTTP 400. The limits of the Codex plan are not confirmed.
- **Cost:** Each turn sends the pictures again. The prompt cache can serve pictures from earlier turns.
  Public API rules give a cost of at most 3,000 tokens per high-detail picture. No public row confirms this for the newest models.
- **Recovery:** A damaged picture or an animated GIF can fail on each turn. The error starts with `codex upstream error (400)`.
  In the main session, go back to a turn before the picture or use `/clear`.
  A Claude model can also work, if it is not at its limit and no rule sends it to Codex.
  In a subagent, these steps are not available and the run can end. Start a new subagent and tell it not to read that picture.
  After a fallback, the error does not give the reason. If the conversation has a picture, the picture can be the cause.

On 2026-12-23, a live check with `gpt-6.3-astra` and two requests passed for pictures in a user message and in an error tool result.

## How the Claude reverse leg works

- **Auth:** reads native Claude subscription storage and refreshes a rejected token once.
  Requests include the Claude subscription identity preamble and beta headers. Native
  OpenAI credentials never reach Claude; translated failures never switch billing modes.
- **Routing:** HTTP and WebSocket requests use the same resolved Claude destination and
  route decision. Unresolved models retain OpenAI handling, except unregistered
  `claude-*`/`claude:*` names, which return `unregistered_claude_model`. Operator Codex credential
  substitution is limited to exact `/responses`, `/responses/compact`, and `/models` paths
  in subscription mode and requires a matching native account.
- **Translation:** Responses input becomes Messages history. Text streams incrementally;
  executable tool calls commit only after a valid terminal message. Response protocol
  failures return 502; missing process-local continuation or thinking state returns 409
  with guidance to start a new conversation. Missing relay-side Claude credentials return
  503 with Claude-specific sign-in guidance, avoiding an unrelated native OpenAI login refresh.
- **State:** snapshots, authenticated thinking replay, and collaboration adaptation markers
  share one bounded process-local LRU. Interrupted streams retain an empty replay handle
  so native cancellation notices and readable partial text can continue in the same
  conversation. Unfinished thinking and tool calls are not replayed. Restart or eviction
  makes that state unavailable.
- **Collaboration:** when Claude routing is enabled, native collaboration definitions and
  structured calls are adapted for the whole Codex session, including OpenAI turns. The
  affected message arguments use the explicit plaintext tool contract. Existing opaque
  histories and prompt text remain unchanged; encrypted arguments cannot become executable
  plaintext calls. Disabling Claude routing disables this adaptation.
- **Raw relay:** connection-specific headers, including headers named by `Connection`, are
  stripped on both legs in both directions. Other provider headers and payload bytes survive.
  The `/codex` namespace stays reserved when disabled and returns OpenAI-shaped errors.

## Logging

Structured single-line logs with a closed field set (model, path, route,
status, latency, event/error codes). Token material and request/response
content are unrepresentable in the logger *by type* — nothing sensitive can be
logged. When stderr is a TTY and `NO_COLOR` is unset, level and event tokens
are colorized and a timestamp prefix is added; the key=value structure is
unchanged.

Color behavior is controlled by three environment variables (all standard):
`NO_COLOR` — disable color output; `FORCE_COLOR` — force color even when stderr
is not a TTY (useful in terminals that misreport TTY state); `CI` — also suppresses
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
| `cursor:{endpoint}:{model}` | Cursor route, for example `cursor:messages:composer-2.5`. Direct requests can use auto mode. |
| `zai:{endpoint}:{model}` | Z.ai route, for example `zai:messages:glm-5.4`. Direct requests require opt-in. |
| `agy:{endpoint}:{model}` | Antigravity route, for example `agy:messages:gemini-4-hydrogen`. Direct requests require opt-in. |
| `ollama:{endpoint}:{model}` | Local Ollama route, for example `ollama:messages:gemma4:latest`. The label also applies if the route is off. |
| `devin:{endpoint}:{model}` | Devin route, for example `devin:messages:swe`. Direct requests require opt-in. |
| `ollama:unread_model` | The model is unread, but the Ollama guard finds an `ollama:` name. The relay returns a local 400. |
| `ollama:unsupported_path` | A `/v1/messages` path that the Ollama route does not serve names an `ollama:` model. The relay returns a local 400. |
| `ollama:redirect_off` | A `target` rule selects an `ollama:` model, but the route is off. The relay returns a local 400. |
| `invalid_qualified` | Malformed ID after `together:`, `cursor:`, `ollama:`, or `devin:`, an inexact `ollama:` prefix, or an unsupported `zai:` or `agy:` name. The relay returns a local 400. |
| `redirect_refused` | A rule matches, but the request cannot use its route or the relay cannot rewrite a named source. The relay returns a local 400 and sends nothing upstream. |
| `auth_fallback:{provider}` | The relay switches from this provider to Claude. |
| `host_rejected` | Request refused by the loopback `Host`/`Origin` gate before routing; relay returned a synthesized 403 |
| `codex_ingress:subscription:passthrough` | Subscription-mode Codex ingress; the gateway may translate a resolved Claude request. |
| `codex_ingress:api:passthrough` | API-mode Codex ingress; the gateway may translate a resolved Claude request. |
| `codex_ingress:unknown` | Reserved `/codex` path not belonging to either supported endpoint base. |
| `internal_error` | Unhandled exception during request handling; relay returned a synthesized 500 |

All Anthropic route labels start with `anthropic`. Use that prefix to filter for the Anthropic leg. Codex ingress
uses the separate `codex_ingress` prefix; its ingress route label is not a destination-provider label.
When a redirect selects a provider, the relay uses that provider's usual `route` value.
Check `redirect` to identify the match.

### Log events

| Event | Level | Fields | Notes |
|-------|-------|--------|-------|
| `request_complete` | `info` | path, route, model or entry, redirect, attemptOrder, fallbackTo, status, latencyMs | The relay logs this once per request that gets response headers. `attemptOrder` and `fallbackTo` apply to primary rules. |
| `client_disconnected` | `info` | path, route, model or entry, redirect, latencyMs | The relay logs this instead of `request_complete` if the client disconnects before the relay sends response headers. It omits `status`. |
| `config_reloaded` | `info` | — | The relay accepted a config reload. |
| `config_reload_rejected` | `warn` | reason | The relay kept the active config. It logs once per observed file change. `parse`: invalid JSON or not an object; `schema`: invalid config or rule; `ollama_alias`: an alias targets an `ollama:` model or has an inexact `ollama:` prefix; `size`: file over 1 MiB; `host`: a configured address does not meet the provider rules; `read`: a file could not be read or a loaded source is missing. |
| `config_restart_required` | `info` | — | A reload has a change that needs a restart. The relay keeps the value in use for that part. |
| `config_reload_deferred` | `info` | — | The reload would exceed the limit of 32 retired provider instances. The relay logs once per observed file change and tries again at a later check. |
| `model_redirect_metered` | `warn` | model, triggers (optional) | At startup and on an accepted reload, the relay logs one warning for each active metered target. `model` has the form `source->provider:id`. For a `primary` rule with non-default triggers, `triggers` lists them with commas, for example `limit,server_error`. |
| `model_redirect_ollama_off` | `warn` | model | At startup and on an accepted reload, the relay logs each active `ollama:` target while the route is off. `model` has the form `source->ollama:id`. |
| `model_redirect_source_not_catalog` | `warn` | model | At startup and on an accepted reload, the relay logs each reserved source that is not in the Claude catalog. |
| `model_redirect_unsniffed` | `warn` | path | A `target` rule is on or a named rule exists. The prefix of a body above the buffer limit does not identify a model. |
| `model_fallback` | `warn` | route, redirect, attemptOrder, fallbackTo, fallbackReason, cooldownUntil | The primary hits a configured trigger or recovers, a recovery probe starts, or a fallback hits a limit. |
| `auth_fallback_ignored` | `warn` | model or entry, reason | The relay skips an entry at startup or reload: `unknown_model`, `provider_off` or `not_claude`. It uses `model=<catalog id>` if the source resolves to a non-Claude catalog ID. Otherwise it uses `entry=<n>` for the one-based file position. |
| `auth_fallback` | `warn` | provider, model or entry, target, reason | The relay sends one request to Claude. The reason is `upstream_auth`. The `target` field names the source: its non-Claude catalog ID or `entry=<n>`. |
| `auth_fallback_declined` | `warn` | provider, model or entry, reason | A thinking block stops a switch that would run. The reason is `history_thinking`. |
| `ambiguous_model_name` | `warn` | model | Two providers claim the same family name. `model` carries the ambiguous name annotated with the provider list: `"name (p1, p2)"`. Request is forwarded to Anthropic (route `anthropic:ambiguous`). |
| `model_unresolved` | `warn` | model | The relay sends an undeclared model ID to Anthropic (route `anthropic:unresolved`). |
| `unknown_provider_qualifier` | `warn` | model | Colon-qualified model name whose prefix is not a registered provider. `model` is the full as-requested name (e.g. `"kimee:k2"`). Request is forwarded to Anthropic (route `anthropic:fallback`). |
| `host_rejected` | `warn` | path, errorCode, status | The [loopback `Host`/`Origin` gate](#loopback-hostorigin-gate) refused the request. `errorCode` is the reason (`missing_host`, `foreign_host`, `foreign_origin`) followed by the offending value, lower-cased, restricted to the authority charset and capped at 64 characters. The value appears here and nowhere else — it is never reflected into the response body. |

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

Every HTTP response that subswitch generates itself — rather than proxying
verbatim from an upstream — carries the response header:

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
- **Cursor-leg responses**: SubSwitch converts Cursor CLI output to Messages replies.
  The header is present on these replies and on local Cursor errors.
- **Relay management endpoints**: `/__subswitch/health` (200 OK), and any
  unrecognized `/__subswitch/*` path (404 — fixed body, path not reflected).

The header is **absent** on responses proxied verbatim from the Anthropic
origin — including upstream errors (429 rate-limit, 529 overloaded, 500
upstream internal error, etc.).  The header is also **stripped** from any
upstream response that carries it, so the marker is authoritative: its presence
means the relay synthesised the response; its absence means the upstream did.

Operators can use this header in load-balancer health rules, log filters, or
alerting to distinguish relay faults from upstream outages.

## Testing

```sh
npm run check   # tsc --noEmit + unit + integration (fake upstreams, no network)
```

End-to-end verification against the real CLI and real upstreams:
[`e2e/README.md`](e2e/README.md).

## Known limitations

- [Token counts on the Codex leg](#token-counting-on-the-codex-leg) are estimates, not exact counts.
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
  - For the 2026-12-06 checks, see [Kimi models](#kimi-models).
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
- The [local Ollama route](#ollama-local-models) has no live verification yet. It is for Claude Code only.

### Cursor limits

- The base owner live check has three steps: `plain_stream`, `tool_round_trip`, and `paid_refusal`.
  In both modes, `paid_refusal` tests an unknown model and permits no Cursor CLI start.
  `START_CAPS` permits three runs, three status checks, three `mcp list` starts, and two `mcp enable` starts.
- The separate [`--paid-grok` mode](e2e/gates/README.md#paid-mode---paid-grok) requires its own consent phrase.
  After `paid_refusal` passes, `paid_reply` admits one request on the included model `grok-4.7-high`.
  `PAID_START_CAPS` permits one run, one status check, one `mcp list` start, and one `mcp enable` start.
- Neither mode rechecks the CLI's tool rules. Tests with a fake CLI cover parallel runs,
  cancel, shutdown, and orphan cleanup, not which calls the real CLI denies.
- For built-in `read`, `shell`, `edit`, `webFetch`, `grep`, and `glob` calls, SubSwitch
  waits for the result. The run can continue only if the result exactly matches the
  expected denial shape. For `grep` and `glob`, that shape is an empty result.
  Any other built-in result stops the request: `Cursor CLI returned an unexpected built-in tool result.`
- The eighth denied built-in call stops the run. An unknown tool kind or a call to
  another MCP server stops the request as soon as the call starts. The respective log
  events are `cursor_builtin_result_not_denied`, `cursor_denied_builtin_limit`, and
  `cursor_tool_not_allowed` for the unexpected result, denial limit, and disallowed call.
- The CLI uses your home folder. Your Cursor hooks, rules, parent `AGENTS.md` files,
  and global MCP servers can still load. The CLI controls which local files it sends
  to Cursor. SubSwitch cannot prevent the CLI from sending files that your account can read.
- The CLI can keep chat data under its own home folder. SubSwitch does not remove that data.
  `agent mcp enable` saves its approval under your home, outside the per-workspace config.
  SubSwitch cannot remove that approval.
- If the relay crashes, a CLI process can finish its current turn. The next Cursor start
  removes old workspaces for the same port. A chat that cannot resume can retain its
  workspace until eviction, idle cleanup, or shutdown.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for prerequisites, quality gates, and
commit conventions. By participating you agree to the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Security

subswitch is a loopback-only proxy that handles subscription credentials and, for the
Together AI route, a paid API key. It has no local token. Any local process can use the Together routes that you enable.
Keep the Together balance small (see [Together local access](#together-local-access)).
In auto mode, Kimi requests use your global Kimi plan. SubSwitch reads and renews the Kimi CLI sign-in file on request
(see [Kimi sign-in](#kimi-sign-in)). The [Cursor data and local access](#cursor-data-and-local-access)
section describes the same local access for the Cursor route. Report vulnerabilities
privately. See [SECURITY.md](SECURITY.md). Do not open a public issue for security reports.

### Loopback `Host`/`Origin` gate

subswitch listens on `127.0.0.1` and requires no authentication, so reachability is
its only access control — and DNS rebinding defeats reachability. A web page served
from `http://evil.test:4141` whose name resolves to `127.0.0.1` is *same-origin*
with the proxy as far as the browser is concerned: it can send requests **and read
the responses**, including Codex completions billed to your ChatGPT subscription.
The one thing that page cannot change is the `Host` header, which names the domain
the page was loaded from rather than the address it resolved to. So every request
is checked before it is routed: the `Host` must name a loopback address
(`localhost`, `::1`, or any `127.0.0.0/8` address in dotted-quad form), and an
`Origin` header, when present, must be a loopback origin. Anything else is answered
`403` with an Anthropic-shaped `permission_error` body, is never forwarded to an
upstream, and never reaches provider credentials — `/__subswitch/*` included.
Clients that talk to the proxy directly (Claude Code, `curl`) send a loopback
`Host` and no `Origin` at all, so they are unaffected, and a page served from
another loopback port keeps working — the gate stops the cross-site case, not
local development. For the same reason, the gate does not stop a local process: any
process on the machine can send a Together request that spends your Together key.

## License

[MIT](LICENSE) © 2026 dean0x

### Wave 1 explicit routes

Version 2 access profiles, action-scoped failover, recovery behavior, configuration examples
and current evidence gates are described in [the Wave 1 notes](e2e/gates/wave1.md).
Explicit routes use Claude and Codex subscription sign-ins only.
Each profile uses `native-oauth` and `billing: "subscription"`. Explicit routes do not support provider keys or paid fallback.
Fallback between subscription profiles remains available. A Codex HTTP 429 with `usage_limit_reached` counts as a quota limit.
See the [evidence manifest](e2e/gates/wave1-evidence.json) for past runs.
