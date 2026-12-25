# subswitch

[![CI](https://github.com/dean0x/subswitch/actions/workflows/ci.yml/badge.svg)](https://github.com/dean0x/subswitch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node 22.15+ or 24+](https://img.shields.io/badge/node-22.15%2B%20or%2024%2B-brightgreen.svg)](https://nodejs.org/)

**Route Claude Code requests to OpenAI models and other providers.**

Subswitch is a local proxy. It selects the provider by model name.
Claude Code keeps its agents, tools, permissions and execution loop.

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
  See [Together AI (paid API key)](#together-ai-paid-api-key).
- **Claude Code → Kimi Code:** A Kimi request uses your Kimi CLI sign-in.
  The global region does not need a config block. See [Kimi Code](#kimi-code-kimi-cli-sign-in).
- **Claude Code → Cursor:** A `cursor:` or `grok-build:` request uses your Cursor plan through the Grok Build SDK.
  Sign in one time with `subswitch login cursor`. No config block is required.
  Paid models need explicit opt-in and can incur charges. See [Cursor (Grok Build SDK)](#cursor-grok-build-sdk).
- **Claude Code → Z.ai:** Select a qualified `zai:` model after you opt in.
  Read the [Z.ai terms and setup](#zai-glm-coding-plan) first. The live protocol check is still pending.
- **Claude Code → agy:** Opt in with `subswitch login agy` and use a listed `agy:` name.
  This route is experimental. See [agy (per-turn route)](#agy-per-turn-route).
- **Claude Code → Ollama:** Use an `ollama:` model name for [local models](#ollama-local-models).
  This route is off by default. Add a `providers.ollama` block to turn it on. A live check is still pending.
- **Claude Code → Devin CLI:** See the experimental [opt-in Devin route](#devin-per-conversation-route) for `devin:` names.

Default routing does not switch models or billing modes after a failure.
Opt-in explicit routes can select another subscription profile before response commitment.
An unknown model with no other route goes to Anthropic. The relay does not patch client binaries.

```
Claude Code ──► SubSwitch ──► OpenAI for selected OpenAI models
                         ├─► Together for together: models (your paid key)
                         ├─► Kimi for Kimi models
                         ├─► Cursor for cursor: and grok-build: models
                         ├─► Z.ai for zai: models (opt-in)
                         ├─► agy for agy: models (opt-in)
                         ├─► Ollama for ollama: models (local, opt-in)
                         ├─► Devin CLI for devin: models (opt-in, experimental)
                         └─► Anthropic for other requests
```

## Model redirect

Use `modelRedirects` to select the provider for an exact Claude Code model name.
A rule can affect both the main session and subagents.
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
   This example sends requests for `claude-opus-5-6` to the Codex backend:

   ```json
   {
     "modelRedirects": {
       "claude-opus-5-6": { "target": "codex:gpt-6.2-sol" }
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

- Use the exact source name that Claude Code sends. A rule for `opus` does not match `claude-opus-5-6`.
  A rule does not follow a model family or a pattern. When Claude Code changes to a new model, add a rule with the exact new name.
  A `target` rule requires a reserved Claude name. A `primary` rule can also use a [named source](#use-a-named-source-for-a-subagent).
  A source cannot also be a `routes` key.
- Use `provider:model` for the target. Use a registered ID or a built-in family such as `codex:sol`.
  Redirects ignore config aliases. An explicit route name or another Claude model cannot be a target.
  An `ollama:` target needs a `providers.ollama` block. Its model must pass the local checks at request time.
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
    "claude-opus-5-6": {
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
Kimi requires `providers.kimi`. An `ollama:` fallback requires `providers.ollama` and must pass the same local checks as a direct Ollama request.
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
      "claudeModel": "claude-opus-5-6",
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
  The relay does not match the replacement model against another rule. Rules do not chain.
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
| Cursor | `subswitch login cursor` |

After you sign in again, retry the request. The next request can use the new sign-in without a relay restart.
For Cursor, this can take up to 30 seconds.
An HTTP 401 from a setup call or a token service does not qualify.
An HTTP 403 from the model call does not cause a switch. The relay never switches after it starts the client reply.
Only complete Claude Code `/v1/messages` requests within `limits.maxBufferedBodyBytes` can switch.
The switch does not apply to `count_tokens` or a primary-rule hop.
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
- Optional, for `cursor:` models: a Cursor plan with SDK access, and the default npm install with [the Cursor SDK](#cursor-install)
- Optional, for `ollama:` models: a supported [local Ollama install](#ollama-local-models)

## Quick start

**1. Install** — use it on demand with `npx`, or install the CLI globally:

```sh
npm install -g subswitch          # then run `subswitch <command>`
# or, without installing, prefix any command with npx, e.g. `npx subswitch serve`
```

The install includes the Cursor SDK, about 37 to 43 MB on disk, also if you do not use `cursor:` models. See [Cursor install](#cursor-install).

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
subswitch — local subscription-routing proxy for Claude Code

Usage: subswitch [command] [flags]

Commands:
  serve     Start the proxy (default command)
  stop      Stop a verified local relay
  restart   Hand over the port to this version of subswitch
  service install     Install the macOS login service
  service uninstall   Remove the macOS login service
  doctor    Check config, sign-in, network reachability, and local Ollama status
            --json   Report provider sign-in and local Ollama status as JSON. Do not use with --client.
  init      Interactive setup for Claude Code
  login zai [--accept-terms]
  login agy [--accept-terms]
  login cursor
  login devin [--accept-terms]
            Turn on a provider and set up its sign-in
  models    Show model aliases and checked local Ollama models
            --json   Output model registry as JSON (no color, no TTY check)
            --schema-version 3 --client claude-code --json   Common route discovery
            --schema-version 4 --json   Claude Code picker catalog
  limits    Show recorded upstream limit/error formats (--json, --port <n>)
  run-action [--client claude-code] [--conversation <id>] -- <native command>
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
      --client claude-code  Select Claude Code (default)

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
| `enabled` | Always `true` for Codex and `false` for Gemini. For Devin, `true` only with `enabled: true`. For other providers, `true` only if their block is in the config file and not explicitly off. Kimi and Cursor can serve direct requests in auto mode even when this field is `false`. |
| `state` | Result of the local check. See the states below. |
| `expiresAt` | Access-token expiry in UTC, or `null`. It can be in the past even when the state is `signed_in`. |
| `renewable` | Whether the local sign-in record has data for a renewal. |
| `sdk` | Only in the Cursor row. The state of the Cursor SDK in this install. See below. |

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

The command checks the Cursor sign-in and the Cursor SDK even without a Cursor block.
The two checks are local. They do not load the SDK, start its process, or read the content of the sign-in file.

- `state` is `signed_in` if `CURSOR_API_KEY` is set in this shell, or if the file of `subswitch login cursor` exists.
  A stored sign-in after its end date still shows `signed_in`. A key with a wrong form gives `unknown`.
- `sdk` is `present`, `absent`, `incompatible` or `unknown`. Only `present` can serve requests.
  To correct `absent` or `incompatible`, see [Cursor install](#cursor-install).

With an enabled Cursor block, the text doctor starts the SDK process to check the SDK and the sign-in.
It shows the SDK version and the end date of the stored sign-in. It sends nothing to Cursor.
Thus the two views can report different states.

| Text doctor row | Meaning |
|-----------------|---------|
| `cursor SDK:` | The SDK version, or `FAIL` with the reason. |
| `cursor sign-in:` | `CURSOR_API_KEY (from this shell; Cursor did not check it)`, or `stored sign-in (expires <time>)`, or `FAIL` with the command to run. |
| `cursor host:` | Only after another fault of the SDK process, for example a state folder that is not private. |
| `cursor paid models:` | `enabled` or `disabled`, from `providers.cursor.allowPaidModels`. |

The Gemini, Cursor and `agy` JSON rows always have `expiresAt: null` and `renewable: false`.
The `agy` row reports `not_checked`. It does not check the executable or sign-in.
The Devin row reports `not_checked` when off. When on, it checks for a regular sign-in file without opening it.
Its `expiresAt` is `null` and its `renewable` is `false`. The text doctor checks the CLI version and calls `devin auth status`.
Subswitch never turns a provider off because of a row state.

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

A restart does not move open Cursor chats. You can continue your session.
At the next message or tool result, the new relay starts a new Cursor chat with the full history as text.
This uses the input tokens of the history again.

### macOS login service

Use `subswitch service install` to install and start one service per user.
The service starts at login and restarts after an unsuccessful exit.

Use a regular config file that you own. The file must have one link and no group or other write bits.
Use parent folders that you or root own. These folders must have no symbolic links or group or other write bits.
The service checks the file and its parent folders on each start.
The default file is `~/.config/subswitch/config.json`. If it is absent, install makes it with an empty JSON object, which uses the defaults.
Use `--config <path>` to select a different absolute path. That file must exist.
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
For Cursor requests, use the stored sign-in of `subswitch login cursor`, not `CURSOR_API_KEY`.
The service does not use the environment of your shell. See [Cursor sign-in](#cursor-sign-in).

`subswitch restart` does not restart the installed service. To restart it, run:

```sh
launchctl kickstart -k "gui/$(id -u)/com.subswitch.relay"
```

Use `subswitch service uninstall` to unload the service and remove its plist.
The command keeps the logs. See [Relay files and exit events](#relay-files-and-exit-events).

Live macOS checks for install, restart, uninstall and Keychain access are manual and have no results yet.

### Recording real request limits

`serve` automatically saves private, sanitized observations of upstream HTTP and SSE errors.
View the latest records with:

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
the relay does not inspect compressed SSE. Recording covers only traffic through the relay.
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

The live check against the Together API is not complete. See [Together live check](#together-live-check).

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

The Kimi route works on macOS and Linux. The automated tests use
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
It shows `(not turned on)` for `enabled: false`. With an enabled block, it shows the host or `Grok Build SDK`.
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
Do not use Z.ai as a redirect target, fallback target, or `authFallbacks` source.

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

> The route is off by default. A `providers.ollama` block in the user config turns it on.
> Direct requests select it only with an `ollama:` model name.
> If the route is on and no saved model list exists, the relay can start your installed Ollama to read its models.

**Turn it on.** Put this block in the user config or in the file that `SUBSWITCH_CONFIG` names:

```json
{ "providers": { "ollama": {} } }
```

**After an update.** Stop the old relay and start it again before you first use an `ollama:` name.
A relay of version 0.15.1 or earlier does not know these names and sends the request to Anthropic.
`subswitch doctor` and the `version` field of `/__subswitch/health` show the version of the relay that runs.
Do not use `subswitch restart` for this step, because the old relay can still serve an open connection.
For the login service, use the [service restart command](#macos-login-service).

**Requirements.** Install [Ollama](https://ollama.com/download) yourself on macOS or Linux.
Subswitch supports Ollama `0.40.23` or a newer 0.40 release. It does not support release candidates.
A new line such as 0.41 needs an update of Subswitch.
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

**Turn it off.** Remove the `providers.ollama` block, or set `providers.ollama.enabled: false` in it:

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
The relay refuses a model that Ollama marks as remote and a tag that contains `cloud` or equals `local`.
The tag check ignores case.

**Names and paths.** Write the name as `ollama:<name>`, with a lower-case prefix and no leading space.
The relay refuses another spelling of the prefix, for example `Ollama:`.
An alias cannot target an `ollama:` model. Use a `modelRedirects` rule or the `model:` line.

The route serves `POST /v1/messages` and `POST /v1/messages/count_tokens`.
On other `POST` paths that start with `/v1/messages`, the relay refuses a top-level `ollama:` model name.
The relay does not check a name on any other path, for example `/v1/complete`, or a name inside a batch body.
Those requests go to Anthropic.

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
| The server did not answer as Ollama | Check `providers.ollama.address`, or stop the other program on that port. If Ollama runs there, check for a Subswitch update. |
| Subswitch cannot verify this model with this version of Ollama | Check for a Subswitch update, or pick a model that `subswitch doctor` lists as routable. |
| Ollama sent a reply that Subswitch cannot read | Check for a Subswitch update. |
| No usable saved Ollama models | Run `subswitch doctor`. |
| Subswitch could not save its relay record | The route stays off. Correct the state folder, then restart Subswitch. |
| Ollama is not turned on | Turn the route on. If the error names a rule, you can change that rule instead. |
| Ollama is too old | Update Ollama to `0.40.23` or a newer 0.40 release. |
| Ollama runs as another user | Run Ollama as your own user. |
| Ollama listens beyond this computer | Set Ollama to listen on this computer only. |
| The relay cannot check the owner | Retry. If the error repeats, run `subswitch doctor`. |
| The model does not fit in memory | Close other models in Ollama, or select a smaller model. |
| The prompt is too long | Shorten the prompt or start a new chat. |

**Configuration.** Only an address change needs a relay restart. The other keys apply on reload.
All timeout values are whole milliseconds.

| Key | Default | Limits and effect |
| --- | --- | --- |
| `providers.ollama.enabled` | on with the block | Boolean. Set to `false` for a local off reply. |
| `providers.ollama.address` | `127.0.0.1:11434` | A literal `127.x.x.x` or `[::1]` with a port from `1` to `65535`. |
| `providers.ollama.requestTimeoutMs` | `1800000` (30 min) | `1` to `2147483647`. Total request time. |
| `providers.ollama.streamIdleTimeoutMs` | `600000` (10 min) | `1` to `2147483647`. The idle limit applies after the first complete reply line. |
| `providers.ollama.connectTimeoutMs` | `1000` (1 s) | `1` to `2147483647`. Time to connect for a chat. |
| `providers.ollama.startTimeoutMs` | `30000` (30 s) | `1` to `120000`. Time for Ollama to start and become ready. |

**Limits.**

- A model can change between the last check and the chat. The two operations are separate.
  The relay ends the reply if it detects remote use, but it cannot take back a prompt.
  It then refuses later chats with that model. The next refresh saves this block, usually within about 60 s.
  A restart before the save removes the block. If the save fails, a restart also removes it.
  The block also ends when the model leaves the Ollama list, or when the model, the Ollama version, or the Subswitch version changes.
- We compared the source text of Ollama 0.40.23 to 0.40.26. A newer 0.40 release can act differently.
  For example, it can cut a long prompt with no error. Subswitch does not find such a cut.
- An unverified request field or reply field can stop the request or reply.
  Models on a new Ollama line, or on a release with a new reply form, can stay unavailable until you update Subswitch.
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

The `agy:` route uses your own unmodified Antigravity CLI from Claude Code.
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

**This route is experimental.** A change in the Devin CLI can stop a chat at any time.
Use this route from Claude Code. The route is off by default.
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

All tool results of one reply must come back in about 90 s by default. This time includes each permission prompt. Subagents and long builds often take longer.
Devin closed a held call 107 to 122 s after the prompt started, in one test with CLI 3000.18.2.
The relay uses a shorter limit so it can report the cause. A larger value does not make Devin wait longer.
One message can run for at most 30 minutes and at most 256 tool calls. Then the Devin conversation ends.
These two times are defaults. The hold timer applies to each pending call. The relay does not sum waits across successive tool results.
The server list (`mcp_list_servers`) and the tool list (`mcp_list_tools`) do not count toward the message's tool call limit.
The server list must have empty input. If it has input, the relay ignores the call and the chat continues.
By default, 15 minutes without a Devin update ends an active turn. This timer pauses while Claude Code runs tools.
The route refuses images, documents, stop sequences and forced tool choices.
A picture or document gives HTTP 400, also in a tool result or an earlier message of the same chat. Nothing goes to Devin.

If the reply is still open, Claude Code gets an error when the message time, call count, or silence reaches its limit.
Tool changes that already occurred stay.
After the hold limit, a late result gets: “This tool call took longer than the time limit (90 s by default), with its permission prompt. Devin does not wait longer for a result. Send your message again. Start long work in the background.”
If the call ends for another reason, a late result gets: “The Devin conversation can not use this tool result. Send a new message.”
The next user message starts a new Devin process with the full conversation as text.

If a tool search adds a tool, the relay also starts a new Devin process with the full conversation. This uses Devin quota again.
The start checks took about 1.0 to 1.2 s to open a session, with [about 6 MB of downloads](SECURITY.md#devin-cli-sign-in) for each new private folder.

### Devin tool controls and live status

Claude Code runs its own tools with its own permissions. The bridge can return results to the same Devin prompt.
The first text to Devin names the client tools, tells how to call them, and says that its own tools are off.
If a tool of Devin itself starts, runs or gives output, the relay stops the turn. It does the same for a call to a different MCP server.
A finished call report with no server name does not stop the turn. The session has no other MCP server.
If a call is refused, or failed before it started, only that call is lost and the chat continues. This applies to each tool name.
Examples are a client tool that the request does not offer, a call that comes too late, and a report in an unexpected form.
For a tool of Devin itself, this needs a failed report with no input, no output and no file place. The relay can not prove that such a tool did not run.
If Devin asks for a permission for a tool of its own, or asks the relay for a file or a terminal, the relay refuses and stops the turn.
It does the same for a permission request with a file change, a file place or a tool kind. In live runs, Devin sent only the ID.
A call through the bridge always needs the permissions of Claude Code, also after such a report.
A report has no ID in common with the call on the bridge. So Devin can report a call as failed and Claude Code can still run it.
If Devin then calls the tool again, the action can occur twice.
The limit of 256 tool calls for one message includes the refused calls.
A call ID that Devin repeats counts one time.
If a turn has no text and lost its only calls, Claude Code gets an error: “Devin ended the turn with no text and no valid tool call. Send a new message.”
A chat stops if its session mode changes. See the [controls and their limits](SECURITY.md#devin-cli-sign-in).
Tests with a simulated CLI do not prove that the real CLI refuses a tool.

**The live check is not complete.** The start checks passed on CLI 3000.18.2.
Seven runs of the live check sent 40 real prompts in total, the last on 2026-12-24.
Runs 6 and 7 used the full check (step 2). They did not pass.
In both runs, the tool round trip and the cancel check passed. The `edit` check passed only in run 6.
The check of one slow tool call passed in run 7.
No live run has passed the check of parallel tool calls or the check of two slow tool calls in sequence.
Six more live runs used the real Claude Code with the real Devin. The first one stopped after 3 seconds, and the relay was then corrected.
The other five, on 2026-12-25, completed the same task with 32 to 39 tool calls, in about 6 minutes each.
In these five runs, Devin ran its calls one after the other, so a task takes longer. No two calls reached Claude Code together.
In three of them, Devin refused 15 to 33 calls, most of them from replies with two calls. The first text to Devin now asks for one call in each reply.
Only the last two runs used this text, and Devin refused no call in them.
No built-in tool reported a start. The check found no change to a test file.
No live run has confirmed the block of `read`, `edit`, `exec` or any other specific built-in tool.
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
| `countScope` | Optional, only with `source` `acp`. `prompt`: the counts cover all model requests of this prompt, and no other prompt. Subswitch does not write this field yet |
| `outcome` | `end_turn`, `max_tokens`, `refusal`, `cancelled`, `error` or `quota` |
| `limitBasis` | Only with `quota`. `reported`: Devin reported a limit. `empty_reply`: the prompt ended with no text and no tool call, also no refused one. This does not prove a limit |
| `retryAfterSeconds` | Optional, only with `quota`. The wait time that Devin sent |

An `acp` record has the last counts that Devin sent in the prompt. In live runs, `inputTokens` and `outputTokens` were too small for the sum of all model requests of a prompt with tool calls.
Both counts looked like the last model request only.
If an `acp` record has no `countScope` field, do not add its counts to the counts of other records.
Rotation keeps eight files of up to 2 MiB each, or 16 MiB per port. Read the files before rotation removes them.
A prompt can lose its record if the relay cannot put the record in the queue before the shutdown deadline.

<a id="cursor-cli"></a>

## Cursor (Grok Build SDK)

This route lets Claude Code use Grok and Composer models through your own Cursor plan.
[Cursor is now Grok Build](https://grok.com/news/cursor-is-now-grok-build).
Subswitch uses the official SDK, `@cursor/sdk`. It does not use the Cursor command-line program.
Claude Code still runs each tool with its own permissions. The model gets each result as a tool result.

> **Cursor uses auto mode without a config block.** The route needs a sign-in before it sends a prompt.
> Set `providers.cursor.enabled: false` to turn Cursor off. Cursor never falls back to Anthropic.
> If a body exceeds `limits.maxBufferedBodyBytes` and `model` is not its first field,
> Subswitch streams the body to Anthropic unmodified.

1. Install Subswitch with npm. The SDK comes with it. See [Cursor install](#cursor-install).
2. In your own terminal, run `subswitch login cursor`. See [Cursor sign-in](#cursor-sign-in).
3. Start the relay with `subswitch serve`.
4. Set the model of a Claude Code subagent to `cursor:grok-4.7`. Keep the small, fast model on Anthropic.
5. To let `subswitch doctor` check the SDK and the sign-in, add this block to your user config
   or to the file that `SUBSWITCH_CONFIG` names. The route itself does not need the block.

   ```json
   { "providers": { "cursor": {} } }
   ```

   If the relay is already on, it can apply this change at the next [config check](#reload-the-config).

One small live check passed. See the [Cursor live status](#cursor-live-status) for the parts with no live test.

### Cursor install

The SDK is an optional npm dependency of Subswitch. npm installs it by default, so there is no extra step.

- The version is exactly `1.6.1`. Subswitch refuses every other version. A new SDK version needs a new Subswitch release.
- The SDK adds about 37 to 43 MB on disk and about 10 to 12 MB to the download, also if you never use this route.
- License of the SDK: "© Anysphere Inc. All rights reserved. Use is subject to Cursor's [Terms of Service](https://cursor.com/terms-of-service)."
  npm gets the package from its publisher. Subswitch contains no SDK file.
- The route works with `npm install -g subswitch` and with `npx subswitch`.
  An install with pnpm, Yarn, Bun or Volta, a source checkout, or an install in a project does not find the SDK.
- npm ignores `--omit=optional` for the dependencies of a global package, so this option does not leave the SDK out.
- If npm can not get the SDK, it still installs Subswitch, and all other routes work.
  A `cursor:` request then gets HTTP 503: `The Cursor SDK is missing. To add it, reinstall Subswitch with optional dependencies.`
- If the SDK has another version, another file layout or unsafe file permissions, the reply is HTTP 503:
  `The Cursor SDK is not compatible. Subswitch supports version 1.6.1. Reinstall Subswitch with optional dependencies.`

The old route through the Cursor command-line program is gone. Subswitch 0.17.0 is the last version that has it.
A plan with no SDK access can not use the new route. This includes the Legacy Start plan.
It is not known if the X Subscription plans have SDK access.

### Cursor sign-in

Sign in one time with this command in your own terminal:

```sh
subswitch login cursor
```

1. The command prints a URL. Open it in your browser and sign in to Cursor. You have 25 minutes.
2. Wait for the line `The Cursor sign-in is stored.`

The sign-in is valid for 90 days. Then run the same command again. `subswitch doctor` shows the end date.
A relay that runs uses the new sign-in for new conversations, with no restart.
After a refused request, this can take up to 30 seconds.

The old command `agent login` has no effect on Subswitch. If you used it before, run `subswitch login cursor` one time.

**With a key.** You can use a Cursor API key and no sign-in. Set `CURSOR_API_KEY` in the environment of the relay, then start the relay.
The key has priority over the stored sign-in. If the key has a wrong form, the relay refuses it and does not use the stored sign-in.
A relay keeps the key that it had at its start. To change the key, run `subswitch restart` from a shell with the new key.

**Same home folder.** The command and the relay must use the same `HOME` and `XDG_CACHE_HOME`.
The [macOS login service](#macos-login-service) gets no `CURSOR_API_KEY` and no `XDG_CACHE_HOME` from your shell.
For the service, use the stored sign-in in the default folder.

**To end the sign-in.** There is no logout command.

1. In the folder `~/.cache/subswitch/cursor-sdk/home`, delete the file `.cursor/sdk/auth.json`.
   If you set `XDG_CACHE_HOME`, use the folder `subswitch/cursor-sdk/home` in it.
2. Revoke the key in the [list of API keys](https://grok.com/dashboard/api-keys). Without this step, the key stays valid until its end date.

After step 1, a tool call that waits can still get its result. Each new message gets HTTP 401.

### Cursor models

- Use `cursor:<id>` or `grok-build:<id>`. Both names select the same model with the same sign-in, usage and rules.
  Subswitch prints names with `cursor:`. The JSON reports give the second prefix as `aliasQualifier`.
- Use `composer` or `grok` to select a Cursor family. `composer` selects Composer 2.5.
  `grok` selects Grok 4.7 and defaults to `high`. Existing bare aliases keep priority.
  Use `cursor:composer` or `cursor:grok` to select Cursor directly.
- Bare `astra` goes to Codex. To select a Cursor model, use a qualified name such as `cursor:gpt-6.3-astra`.
  Bare `opus`, `sonnet`, `haiku`, `fable`, `best`, `inherit` and `claude-*` go to Anthropic.
  These routes do not change when you turn a provider off.
- After the prefix, use a family, a version or an exact model ID. Names are case-sensitive.
  If a family has a verified included version, it selects the newest such version.
  The paid option does not change this choice.
- Use `output_config.effort` to select `low`, `medium`, `high`, `xhigh`, or `max`, if the version supports it.
  For example, `cursor:grok-4.6` with `medium` selects the ID `cursor-grok-4.6-medium`.
  If a version does not support the requested effort, Subswitch uses the default.
  An exact effort ID, such as `cursor:grok-4.7-high`, ignores the request effort.
- To use a verified paid model, set `providers.cursor.allowPaidModels` to `true` and select a specific version or model ID.
  For example, select `cursor:claude-opus-5-5-high` for a paid Opus pin.
  A paid-only family name such as `cursor:opus` does not select a version.
  Subswitch refuses unknown and unverified IDs, even when the paid setting is `true`.

| Cursor models in the compiled table | Billing |
| --- | --- |
| Composer 2.5 and Grok 4.5, 4.6, and 4.7 (including listed Fast variants) | Included |
| Claude Opus 5 and 5.5, Sonnet 5.5, Fable 5.2, and Haiku 5.5 | Paid only |
| GPT-6.3 Astra | Paid only |
| Gemini 4 Carbon and Neon | Paid only |

Only Composer and Grok are in the base pool. The relay checks the final model ID after effort selection.

Text `subswitch models` prints one Cursor line. It starts with `cursor:<model-id> or grok-build:<model-id>`.

- Without a block, the line ends with `auto (no block)`. With `enabled: false`, it ends with `turned off (enabled: false)`.
- With a block, the command asks Cursor for the models of your account. It shows the known versions in the groups `base pool` and `paid`.
  The paid group shows only with `allowPaidModels`. The account list does not show what your plan includes.
- If the command can not get the list, the line shows `model list unknown` and the reason.

The relay does not ask for this list.

### Cursor requests and recovery

The first valid Cursor Messages request starts one child process with the SDK. This process serves all Cursor conversations of the relay.
Token counts, health checks and config reloads do not start it. `count_tokens` gives a local estimate.
Streamed and JSON reply IDs start with `msg_cursor_`.

**Tool calls.** When the model calls a tool, its run waits. Claude Code runs the tool, and the same run gets the result with its error mark.

| Limit of a run | Value |
| --- | --- |
| Time that a tool call can wait for its result, with each permission prompt | 30 minutes, or `conversationIdleMs` if it is shorter |
| Tool calls that can wait at the same time | 32 |
| Tool calls in one run | 256 |
| Model calls in one run | 256 |
| One tool result | 1 MiB |
| Input of one tool call | 256 KiB |
| Prompt text, with the history of a new conversation | 4 MiB |
| Tools in one request | 256, with at most 64 KiB for each description |

At 200 tool calls, 200 model calls or 200,000 output tokens, the next tool results start a new run with the full history.
A run that waits for a tool result counts for `maxConcurrentRuns`. If all places are in use, a new request ends the oldest waiting run.
If a result comes after its run ended, Subswitch starts a new conversation with the full history as text. No tool runs again.
Text that Claude Code sends after tool results goes into the last tool result, after the line `Additional user text follows:`.

**Conversations.** Subswitch keeps a conversation open for the next message. It finds the conversation by its content:
the model ID, the history, the system text and the tool list. It does not use a client session ID.

In these cases, Subswitch starts a new Cursor conversation and sends the full history as text.
The history uses input tokens again. You do not have to do anything:

- a relay start or [restart](#restart-a-relay)
- an edit or a rewind of the history
- another model or another effort
- a stop at `max_tokens`, or a run that failed
- a tool that a tool search in Claude Code added
- a conversation that expired, or that made room for another one

After a cancel, the conversation can continue. If the system text or the tool list changes in an open conversation,
the request gets HTTP 409. Send the message again to start a new conversation.
Two sessions with the same content match the same conversation. If both send a message at the same time, one of them can get HTTP 429.

**Not supported.** The route refuses image and document blocks, `stop_sequences`, and the `tool_choice` types `"tool"` and `"any"`.
This also applies to an image in a tool result or in the history. The `"none"` type removes the tool list.
The route ignores `temperature`, `top_p`, `top_k` and `thinking`. It gives no thinking text to the client.
A tool name can have 1 to 128 letters, digits, underscores or hyphens. The name `task` is reserved.

### Cursor failures

Subswitch gives fixed messages. It never switches to another model or provider, and it does not send a failed request to Cursor again.

| HTTP | Message or cause | What to do |
| --- | --- | --- |
| 401 | `Subswitch has no valid Cursor sign-in.` The sign-in is absent or its 90 days are over. | Run `subswitch login cursor`. |
| 401 | `Cursor refused the key, or the form of the key is wrong.` | Check `CURSOR_API_KEY`, or sign in again. |
| 403 | `Your Cursor plan does not permit this request through the Cursor SDK.` | Check the plan in your Cursor account. |
| 404 | `Cursor did not accept this model for this account.` | Select another Cursor model. |
| 409 | The model provider refused the request. See the message below. | Change your message, start a new session or select another model. |
| 409 | `Cursor tried to use a tool of its own, outside the allowed set.` Subswitch stopped the run. | Send a new message. |
| 429 | `Your Cursor account has reached a usage limit. Check the usage in your Cursor account.` | Check your account. |
| 429 | `Cursor limits the number of requests at this time.` | Wait, then send the message again. |
| 429 | The relay reached `maxConcurrentRuns` or `maxConversations`. | Wait, or increase the limit. |
| 502 | `The connection to Cursor failed.` | Check your network, then send the message again. |
| 503 | The SDK is missing or not compatible, or the state folder or the sign-in file is not private. | Follow the message. |
| 504 | The start, the reply or the wait for an update took too long. | Send a new message. |

If the model provider refuses a request, you see this message:

> The model provider refused this request under its usage guidelines. Subswitch did not send it again, did not change it and
> did not use another model. Change your message, start a new session or select another model.

The cause can be your message, or the text of a file or a tool result. An equal request in the next 60 seconds usually gets the same message, with no new model call.

If the SDK process does not start, the relay waits 30 seconds before it tries again. The first valid request after that time starts it.
If the model writes a refusal as normal text, the relay passes that text through unchanged.
Subswitch does not put text of the SDK in an error or in a log.

### Cursor usage and cost

- Included models use the included usage of your own plan. Subswitch adds no charge. It can not see how much usage is left.
- When the included usage ends, Cursor can charge money if on-demand usage is on in your Cursor account.
  Subswitch can not see or stop these charges. Turn off on-demand usage or set a spend limit in your Cursor account.
- Paid-only models cost money from the first request. Subswitch refuses them unless you set `allowPaidModels`.
- The first use of each tool in a conversation usually costs one more model call, because the SDK lets the model read the tool form first.
- A new conversation with a full history costs the input tokens of that history again.
- In the live check, three small tasks used 3 to 5 model calls and about 49,000 to 86,000 input tokens each. Cached tokens are in these numbers.

The output limit of a reply is the lower of `max_tokens` and `providers.cursor.maxRunOutputTokens`. Hidden thinking and tool input count too.
Subswitch stops the run at a local estimate, so the real count can be a little higher.

The token numbers in a reply are partly an estimate, because the SDK gives the count of a model call only after its tools end.
The usage file has the counts of the SDK. If they are not complete, it has an estimate.

The conversation sum includes input, output, and cache writes, but not cache reads.
If the sum exceeds `providers.cursor.maxConversationTokens`, Subswitch refuses the next message or tool result with HTTP 409.
This is not a hard spend cap. There is no daily cap.

Each recorded run adds a line to `<stateDir>/cursor-usage/<port>/cursor-usage.jsonl`. One run can include many tool calls.
Each line has a `runId` UUID for readers to identify repeats. The `source` field is
`result` for the counts of the SDK, or `estimate`. Rotation keeps eight files of up to 2 MiB each, or 16 MiB per
port. Read the files before rotation removes them. A run can lose its record if it
cannot put the record in the queue before the shutdown deadline.

### Cursor data and local access

**What goes to Cursor.** The SDK sends your prompt, the system text, the tool definitions and the tool results to Cursor.
The system text of Claude Code can include your `CLAUDE.md` files. Tool results can contain file contents.
Subswitch does not change or shorten the system text. Cursor's terms and data policies apply.

**Hosts.** The SDK connects to `api2.cursor.sh`. Subswitch uses the SDK to list the models of your account, and that list comes from `api.cursor.com`.
The route has no proxy support.

**Telemetry.** The SDK sends its own telemetry to Cursor. For each run, this includes IDs, the model, the length and a SHA-256 hash of the prompt,
the result, error codes and times. Subswitch has no setting to turn this off. Subswitch itself sends no telemetry.

**The child process.** The SDK runs only in a child process of Subswitch, not in the relay.

- It gets only these names from the environment of the relay: `USER`, `LOGNAME`, `LANG`, `LC_*` and `TMPDIR`.
  It does not get the keys of other providers. Subswitch gives `CURSOR_API_KEY` to it through a private channel, not in its environment.
- It has its own private home folder and working folder. The path of these folders usually contains your account name.
- The file tools, shell, settings, hooks and MCP servers of the SDK are off. The model can use only the tools of Claude Code.
  If it tries another tool, Subswitch stops the run.
- Subswitch blocks program starts in this process.

**This is not a sandbox of the operating system.** The SDK code runs with the rights of your account.
It could read each file that your account can read. The fixed version, and the check of the owner and permissions of its files, make this risk smaller. They do not remove it.

**Local access.** Any local process that can reach the relay can submit a Cursor request when the route is on.
Such requests can use your base pool or incur charges on your Cursor account.

**Terms.** Use the route only with your own account and for your own work.
Cursor's [Acceptable Use Policy](https://cursor.com/acceptable-use-policy) limits automated access.
Many subagents at the same time can send more requests than a person types. `maxConcurrentRuns` limits them.

**Local files.** `<stateDir>` is `~/.cache/subswitch` by default, or `subswitch` under an absolute
`XDG_CACHE_HOME`. It must be private and outside each git repository. The route uses these folders in it:

| Folder | Content |
| --- | --- |
| `cursor-sdk/home` | The home folder of the SDK, with the sign-in file `.cursor/sdk/auth.json` |
| `cursor-sdk/<port>` | The working folder and the conversation store of the SDK for one relay |
| `cursor-sdk/commands` | The same folders for `login`, `doctor` and `models` |
| `cursor-usage/<port>` | The [usage records](#cursor-usage-and-cost) |

The SDK writes conversation data and transcripts to a private store under `cursor-sdk/<port>/store`.
Subswitch removes the host's store when its child process ends.
When port cleanup is enabled, it also removes that port's project under `.cursor/projects` in the folder `cursor-sdk/home`.
If the relay crashes, chat text can stay on disk until a Cursor start on the same port can safely remove it.
The stored sign-in and the SDK's `.gitignore` can stay in the SDK home.

### Cursor configuration

The whole `providers.cursor` block loads only from the user config or from the file
that `SUBSWITCH_CONFIG` names. A project file that sets the block fails at load.
The [config reference](#config-reference) lists every key. Cursor does not use a
`baseUrl` or `accessProfiles` route.

Set `providers.cursor.enabled: false` to turn Cursor off with no restart.
After the off setting takes effect, new Cursor requests get a local 400 (`Cursor is not turned on.`). The relay appends `hints.notEnabled`
if you set it. A reply that already started can finish. A later tool result gets the same local 400. The relay does not log a restart
notice for this change. Set `enabled: true` to turn Cursor on. If Cursor already started,
the relay uses the same Cursor instance. Remove the block to return to auto mode.
The relay keeps Cursor conversations when you turn Cursor off, until they expire.

Set `providers.cursor.aliases` to map a name under `cursor:` or `grok-build:` to a Cursor family, version or model ID.
For example, `"aliases": { "quick": "grok" }` makes `cursor:quick` and `grok-build:quick` select the Grok family.
The alias does not apply to bare `quick`. The relay follows one alias only.
Alias keys and targets must be valid Cursor IDs and must not use reserved Claude names.
The Cursor model and billing checks still apply to the final ID.

An alias key of another provider can not take a Cursor prefix. If `providers.codex.aliases` has the key `grok-build:x`, that name now selects Cursor.

`providers.cursor.binaryPath` has no effect. A config with this key still loads, and you can remove the key.
The relay logs the warning `cursor_binary_path_ignored` at its start and at each accepted reload.
Text `doctor` says: `The Cursor route does not use providers.cursor.binaryPath. You can remove this key.`

`aliases`, `allowPaidModels` and `maxRunOutputTokens` use the config in effect at the start of each request.
The relay keeps the first Cursor start values for `requestTimeoutMs`, `streamIdleTimeoutMs`,
`maxConversationTokens`, `toolCallWindowMs`, `maxConversations`, `conversationIdleMs`, and `maxConcurrentRuns`.
If the new values differ from the first start values, the relay logs `config_restart_required`.
This rule also applies when you remove the block to return to auto mode. It does not apply when you turn Cursor off.

Paid model runs need `providers.cursor.allowPaidModels: true`. No restart is necessary.
To turn off paid runs, remove the key or set it to `false`. The change applies after the reload, also to the next tool result of an open run.
A reply that already started can finish and incur charges.
The paid model limit does not apply to `count_tokens`.
Without the block, Cursor uses auto mode and does not permit paid models.

### Cursor live status

One live check passed on 2026-12-25 with Claude Code 2.1.358 and `cursor:grok-4.7` at low effort.
It covered file reads, a plugin tool through tool search, text during the work, and a list of denied commands.

**Not tested live:** file edits, Bash, subagents, auto mode, cancel, a usage limit, an expired key, long sessions, other models and other effort levels.
Tests with a simulated SDK are the only evidence for some of these parts. The [live check guide](e2e/gates/README.md#cursor-live-check) describes the check.

## Removed Codex client

Subswitch no longer gives Claude models to the Codex CLI. You can still use OpenAI models in Claude Code.
At its next start, Subswitch removes its own line from your Codex config, and keeps a copy next to it: `config.toml.subswitch-backup-1` (up to `-5`). Then restart Codex.
If Subswitch stops in the middle, a file `config.toml.subswitch-<random>.tmp` can stay in the same folder. You can delete it.
Subswitch changes the file only if the line is exactly its own and has the port of this relay. To remove it yourself, delete `openai_base_url = "http://127.0.0.1:4141/codex/backend-api/codex"`, or the form that ends in `/codex/v1`.
If a Codex agent file names a Claude model, such as `sonnet`, change it to an OpenAI model.
An old `codexIngress` block still loads. Only `codexIngress.claude.aliases` still has an effect, on routes with a Claude target.

Keep the old block if it has an earlier Codex address that you still need. The repair can restore that address.
If a route uses an alias from this block, write the full Claude model ID in the route before you remove the block.
A route that lists only `codex` is not used. A route that lists both clients applies only to Claude Code.

If your relay uses a port other than `4141`, use that port to identify the line.
Until you restart Codex, requests to the old address get a local reply with restart instructions.
Run `subswitch doctor` without `--json` to see a saved copy or a remaining line. The check does not change the file.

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
Ollama is off without a `providers.ollama` block. See [Ollama configuration](#ollama-local-models).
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
The [Wave 1 example](subswitch.wave1.example.json) shows their format. See [Explicit routes](#wave-1-explicit-routes).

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

### Wave 1 explicit routes

Version 2 access profiles, action-scoped failover, recovery behavior, configuration examples
and current evidence gates are described in [the Wave 1 notes](e2e/gates/wave1.md).
Explicit routes use Claude and Codex subscription sign-ins only.
Each profile uses `native-oauth` and `billing: "subscription"`. Explicit routes do not support provider keys or paid fallback.
Fallback between subscription profiles remains available. A Codex HTTP 429 with `usage_limit_reached` counts as a quota limit.
See the [evidence manifest](e2e/gates/wave1-evidence.json) for past runs.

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

### Routable set and aliases

The **built-in model registry** includes nine active Codex IDs:
`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`,
`gpt-6-luna` and `gpt-5.6-luna`. It also includes the [Kimi models](#kimi-models),
the [Together models](#together-models),
and the qualified [Z.ai models](#zai-glm-coding-plan).
Routing follows the registry so a new model becomes available on upgrade with no config edit.
An undeclared, non-reserved model ID that has no other route goes to Anthropic unchanged.
The relay logs one `model_unresolved` warning for it.
Cursor claims `composer`, `grok` and the `cursor:` and `grok-build:` qualifiers. It sends a model to the SDK after its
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

The Codex rows other than `astra` and `terra` match the
[Codex catalog](https://learn.chatgpt.com/docs/models) as of 2026-11-18.

| Client | Agent model | Default upstream model |
| --- | --- | --- |
| Claude Code | `sol` | `gpt-6.2-sol` |
| Claude Code | `astra` | `gpt-6.3-astra` |
| Claude Code | `luna` | `gpt-6-luna` |
| Claude Code | `terra` | `gpt-6.1-terra` |
| Claude Code | `kimi` | `k3.1-pro` |
| Claude Code | `kimi-highspeed` | `k3.1-pro-highspeed` |

Both `astra` and `codex:astra` select `gpt-6.3-astra` by default.
OpenAI documents Codex CLI 0.177.1 or later for Astra 6.3.
Use the full ID to pin Astra 6.2 or GPT-6 Astra.

Both `terra` and `codex:terra` select `gpt-6.1-terra` by default.
On 2026-12-06, the relay sent its then-default user agent, `codex_cli_rs/0.144.6`.
Terra 6.1 returned a streamed tool call with the expected argument.
The relay sent the linked tool result, and the model returned the exact final answer with a completed terminal event.
This check applies to the relay. The Codex catalog lists Codex CLI 0.159.0 or later for Terra 6.1.
Set `providers.codex.userAgent` to change the relay value.

Run `subswitch models` to see the catalog and aliases. Add `--json` for machine-readable output.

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
`anthropic`, `limits.pingIntervalMs`, `providers.ollama.address`, and all `providers.codex` keys except `aliases`.
The relay keeps the start values for these keys. After Cursor first starts, its other keys, except `binaryPath`, also need a restart.
After `agy` first starts, changes to its binary path and limits also need a restart.
After Devin first starts, changes to its binary path and limits also need a restart.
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
| `providers.cursor.aliases` | `{}` | Map a name under `cursor:` or `grok-build:` to a Cursor family, version or model ID. Changes apply at reload. |
| `providers.cursor.binaryPath` | not set | No effect. The relay logs `cursor_binary_path_ignored`. You can remove this key. A value must still be an absolute path. |
| `providers.cursor.allowPaidModels` | `false` | Set to `true` to permit verified paid Cursor models. Unknown or unverified models always get a local 400. |
| `providers.cursor.requestTimeoutMs` | `600000` (10 min) | Time limit for one Cursor reply. The time that a tool call waits for its result does not count. |
| `providers.cursor.streamIdleTimeoutMs` | `300000` (5 min) | Longest time with no update from Cursor during a reply. |
| `providers.cursor.maxRunOutputTokens` | `32000` | Maximum estimated output tokens per reply. A lower `max_tokens` of the request applies first. |
| `providers.cursor.maxConversationTokens` | `2000000` | Refuse the next message or tool result if the conversation token sum exceeds this limit. |
| `providers.cursor.toolCallWindowMs` | `150` | Time to collect parallel tool calls after the first one, before the reply ends. Maximum `2000` ms. |
| `providers.cursor.maxConversations` | `32` | Maximum open Cursor conversations per relay. A new one replaces the oldest idle one. |
| `providers.cursor.conversationIdleMs` | `14400000` (4 h) | Idle age after which a conversation closes. The next message then starts a new one with the full history. A value below 30 minutes also limits the wait for a tool result. |
| `providers.cursor.maxConcurrentRuns` | `4` | Maximum open Cursor runs per relay. A run that waits for a tool result counts. |
| `providers.ollama` | not set | Off without the block. An empty block turns the route on. Set only in the user config or a file that `SUBSWITCH_CONFIG` names. See [Ollama](#ollama-local-models). |
| `providers.ollama.enabled` | on with the block | Boolean. Set to `false` to turn the route off. |
| `providers.ollama.address` | `127.0.0.1:11434` | Loopback IP literal and port from `1` to `65535`. An address change needs a relay restart. |
| `providers.ollama.requestTimeoutMs` | `1800000` (30 min) | Total request time. Integer from `1` to `2147483647`. |
| `providers.ollama.streamIdleTimeoutMs` | `600000` (10 min) | Stream idle limit after the first complete reply line. Integer from `1` to `2147483647`. |
| `providers.ollama.connectTimeoutMs` | `1000` (1 s) | Time to connect for a chat. Integer from `1` to `2147483647`. |
| `providers.ollama.startTimeoutMs` | `30000` (30 s) | Time for Ollama to start and become ready. Integer from `1` to `120000`. |
| `limits.maxBufferedBodyBytes` | `33554432` (32 MiB) | Maximum request body bytes the relay buffers. For a larger body, the relay can identify the model only if `model` is the first field. On a supported path, a `target` match or a selected translated route can give `413 request_too_large`. For a `primary` match, the relay streams the body to Anthropic. See [Server connection tuning](#server-connection-tuning) and the [Ollama guard limit](#ollama-local-models). |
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

An older relay refuses a config file with the new `hints` key.

> **Transport scope**: `anthropic.*` transport limits apply to the raw HTTP pool.
> Translated requests use `fetch` and their own request and idle limits.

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
> [0.3.0 changelog](CHANGELOG.md#030---2026-08-20) for details.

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
| `providers.devin.holdTimeoutMs` | `90000` | `170000` | End the conversation if a held result does not arrive in time. A permission prompt counts. A larger value does not extend Devin's wait. |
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
| Error output of a Devin chat | 64 KiB | fixed | Keep the first part, count and drop the rest. The chat continues. |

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
It makes no network calls, reads no credentials, and does not start the Cursor SDK.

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
    { "id": "cursor", "displayName": "Grok Build SDK", "routing": "registry" }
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
      "source": "claude-opus-5-6",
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
    "aliasQualifier": "grok-build:",
    "active": false,
    "allowPaidModels": false,
    "basePool": ["composer-2.5", "grok-4.7-high", "cursor-grok-4.6-high"]
  }
}
```

**Field notes**:

- `schemaVersion` is an integer. A change that breaks compatibility increases it.
  For the default or `--client claude-code` output, check `schemaVersion === 1` first.
- `modelRedirects` and `cursor` are new keys in schema 1. If either key is absent, the CLI is an older version.
  `cursor.aliasQualifier` is also new in schema 1.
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
  For Z.ai and Ollama, use `subswitch models --json --schema-version 4`. Schema 1 omits these providers.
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
| `aliasQualifier` | `"grok-build:"`. The second prefix for the same models. |
| `active` | `true` when the config has a `providers.cursor` block that is not explicitly off. It does not report the sign-in or the state of the SDK. |
| `allowPaidModels` | The boolean value of `providers.cursor.allowPaidModels`. The default is `false`. |
| `basePool` | The model IDs compiled into subswitch. This list is not a live Cursor catalog. |

**Explicit route report (schema 3)**

Use `subswitch models --json --schema-version 3 --client claude-code` to discover explicit routes.
The report has `schemaVersion: 3` and `client: "claude-code"`.
Its provider IDs are `codex` and `claude`. The `models` object lists the IDs for each provider.
Each `profiles` entry reports `availability: "unknown"`. The `routes` array lists only Claude Code routes.
The report does not check sign-in, quota or model access.

**Claude Code picker catalog (schema 4)**

```sh
subswitch models --json --schema-version 4
```

Schema 4 accepts only the Claude Code client, which is the default. It returns one compact JSON line.
It uses the compiled catalog, local config, and the saved Ollama snapshot for the configured address.
It does not read sign-in data, start a provider, or make network calls. Schema 1 keeps its format.

- `providers` lists the qualifiers and config enablement. Kimi and Cursor show `enabled: true` in auto mode.
  Gemini shows `enabled: false` and `state: "removed"`. Its rows have `picker: false`.
  Cursor also reports `aliasQualifier` and `allowPaidModels`.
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

## Logging

Structured single-line logs with a closed field set (model, path, route,
status, latency, event/error codes). Token material and request/response
content are unrepresentable in the logger *by type* — nothing sensitive can be
logged. When stderr is a TTY and `NO_COLOR` is unset, level and event tokens
are colorized and a timestamp prefix is added; the key=value structure is
unchanged.

If the relay stops an `agy` or Devin chat because of its protocol or a tool call, `stopSource` gives the check that stopped it.
If the relay ignores or refuses one message of Devin and the chat continues, the event `devin_report_skipped` gives the reason in `skipSource`.
The relay writes at most 256 of these events for each Devin process.
Each value is a fixed word. For a Devin chat, `errorOutputBytes` gives the size of the error output of the CLI, but no text.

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
| `cursor:{endpoint}:{model}` | Cursor route, for example `cursor:messages:composer-2.5`. A `grok-build:` name has the same label. Direct requests can use auto mode. |
| `zai:{endpoint}:{model}` | Z.ai route, for example `zai:messages:glm-5.4`. Direct requests require opt-in. |
| `agy:{endpoint}:{model}` | Antigravity route, for example `agy:messages:gemini-4-hydrogen`. Direct requests require opt-in. |
| `ollama:{endpoint}:{model}` | Local Ollama route, for example `ollama:messages:gemma4:latest`. The label also applies if the route is off. |
| `devin:{endpoint}:{model}` | Devin route, for example `devin:messages:swe`. Direct requests require opt-in. |
| `ollama:unread_model` | The model is unread, but the Ollama guard finds an `ollama:` name. The relay returns a local 400. |
| `ollama:unsupported_path` | A `/v1/messages` path that the Ollama route does not serve names an `ollama:` model. The relay returns a local 400. |
| `ollama:redirect_off` | A `target` rule selects an `ollama:` model, but the route is off. The relay returns a local 400. |
| `invalid_qualified` | Malformed ID after `together:`, `cursor:`, `grok-build:`, `ollama:`, or `devin:`, an inexact `ollama:` prefix, or an unsupported `zai:` or `agy:` name. The relay returns a local 400. |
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
| `cursor_binary_path_ignored` | `warn` | path | The config has `providers.cursor.binaryPath`, which has no effect. The relay logs this at startup and on each accepted reload. |
| `cursor_summary_started` | `info` | — | The Cursor SDK makes a long conversation shorter. |
| `host_rejected` | `warn` | path, errorCode, status | The [loopback `Host`/`Origin` gate](#loopback-hostorigin-gate) refused the request. `errorCode` is the reason (`missing_host`, `foreign_host`, `foreign_origin`) followed by the offending value, lower-cased, restricted to the authority charset and capped at 64 characters. The value appears here and nowhere else — it is never reflected into the response body. |

Cursor errors use events such as `cursor_signed_out`, `cursor_key_refused`, `cursor_plan_no_sdk`, `cursor_provider_refused`,
`cursor_usage_limit`, `cursor_sdk_missing`, and `cursor_host_start_failed`. See [Cursor failures](#cursor-failures).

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
- **Cursor-leg responses**: SubSwitch converts the output of the Cursor SDK to Messages replies.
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

- One small live check passed. Most parts have only tests with a simulated SDK. See the [Cursor live status](#cursor-live-status).
- The SDK is one fixed version. If Cursor ends support for it, the route needs a new Subswitch release.
- The SDK process is not a sandbox of the operating system. See [Cursor data and local access](#cursor-data-and-local-access).
- The route has no proxy support and accepts no images or documents.
- Subswitch can not see the usage that is left in your plan, and it can not stop on-demand charges.
- Subswitch recognizes a refusal of the model provider by a phrase in the SDK error. If Cursor changes that phrase,
  you get a general provider error (HTTP 502) instead.
- After a reply reaches its time limit, one more run than `maxConcurrentRuns` can start for a few seconds.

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
`Origin` header, when present, must be a loopback origin. The relay returns HTTP 403 for other values.
It uses an Anthropic error body, or an OpenAI error body for the old Codex address.
The relay sends nothing upstream and does not use provider credentials. This rule also applies to `/__subswitch/*`.
Clients that talk to the proxy directly (Claude Code, `curl`) send a loopback
`Host` and no `Origin` at all, so they are unaffected, and a page served from
another loopback port keeps working — the gate stops the cross-site case, not
local development. For the same reason, the gate does not stop a local process: any
process on the machine can send a Together request that spends your Together key.

## License

[MIT](LICENSE) © 2026 dean0x
