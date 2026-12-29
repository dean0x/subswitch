# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.19.0] - 2026-12-29

### Added

- **The Grok Build route is on by default.** If you are signed in to the `grok` program of Grok Build, its `grok:` names work with no login command, notice or question. The text of a request that uses such a name goes to xAI.
  To turn the route off, add `"grok": { "enabled": false }` to the `providers` object of the config file that your relay reads. The default file is `~/.config/subswitch/config.json`. A project config file cannot hold this setting.
  A `providers.grok` block only changes settings.
  After the update, stop the old relay and start it again.
- Grok Build needs version 2.0.25 or later in major version 2. All rows of its live check have passed on macOS, in two checks on different commits. No live check covered a wait near 55 minutes or a late result in a new chat. See [Grok Build](docs/providers/grok.md#grok-build).
- The models are `grok:grok-4.7`, `grok:grok-4.6` and `grok:grok-4.5`. `grok:grok` selects `grok:grok-4.7`.
- Tool calls of a Grok chat run one after the other. The route takes no images, documents or effort levels. Grok keeps its chats in `~/.grok/sessions`.
- A local program, or an agent file or settings file in a cloned repository, can start `grok` with your sign-in. With no `providers.grok` block, text `subswitch doctor` lists the pins that it finds in `.claude/agents`. It does not check settings files. Check them yourself. Its check of the program then looks only at the installation and does not change the exit code.
- `subswitch models`, its `--json` form, the start banner and the health reply of the relay show the three Grok Build models by default, also when the program is not installed. `models --json` then also has a top-level `grok` object. With no block, the health reply has `state: "on"` and `configured: false`.
- `subswitch login grok` has no step to do. It prints one line that tells you where to sign in, and exits 0.
- `subswitch doctor --json` adds a `grok` row. Its `program` field reports `found`, `not_found`, `unknown` or `null` if the route is off. The check starts no program.
- `subswitch models --json --schema-version 4` adds a Grok provider row. When the route is on, `families` has one row for `grok` and one for each of its three models.

### Changed

- `subswitch restart` no longer reports `already_current`. A successful restart always reports `done`.

### Removed

- **BREAKING:** The route through the Cursor CLI. Composer goes away. The `providers.cursor` block has no effect, and Subswitch does not start the Cursor CLI.
  If you have only the Cursor CLI, install Grok Build and sign in. See [Set up Grok Build](docs/providers/grok.md#set-up-grok-build).
  - `providers.cursor.enabled: false` has no effect. To turn the Grok route off, set `providers.grok.enabled` to `false`.
  - Saved names such as bare `grok` and `cursor:grok-4.7-high` now select Grok Build by default. Requests on this route go to xAI instead of Cursor and use your Grok sign-in. The effort level and `-fast` have no effect.
  - Bare `composer` and each other `cursor:` name get HTTP 400: "This name belongs to a route that was removed. Subswitch has only Grok models here. Select `grok:grok`." Subswitch sends nothing to Anthropic for them.
  - An alias whose name starts with `grok:` does not work any more. Rename it.
  - A saved redirect to a removed route loads and does nothing. A config that loaded before still loads.
  - The relay drops a saved `authFallbacks` entry for bare `grok` or a saved Grok name, and logs the reason `source_not_allowed`.
  - `subswitch models --json` removed the top-level `cursor` field but kept `schemaVersion: 1`. Check that a provider field is present before you use it.
  - In `subswitch models --json --schema-version 4`, the `cursor` provider row has no `allowPaidModels` field. `families` has no Cursor rows, and `billing` no longer has the value `paid`.
  - In `subswitch doctor --json`, the `cursor` row now has `state: "removed"` and `enabled: false` instead of a sign-in result.
  - The old state folders stay on the disk: `cursor`, `cursor-config`, `cursor-cwd` and `cursor-usage` in `~/.cache/subswitch`, or in `subswitch` under `XDG_CACHE_HOME`. Stop the old relay first. You can delete them.

### Fixed

- `subswitch restart` always starts a new relay, also when the old relay runs the same version. So a new key in Keychain or a changed setting takes effect. Open requests finish first, for up to 900 seconds. The new relay keeps the port and the environment of the old one.
- The Antigravity and Devin errors for a missing program now name the restart command. After `subswitch login zai` with an environment key, the text now tells you to stop the relay and start it from a shell that has the key. The Z.ai key errors tell the two cases apart.

## [0.18.0] - 2026-12-26

### Changed

- **The Antigravity and Devin routes are on by default.** If you are signed in to the `agy` CLI or the Devin CLI, its `agy:` or `devin:` names work with no login command, notice or question. The text of a request that uses such a name goes to Google or to Cognition. Both routes stay experimental.
  To turn a route off, add its line to the `providers` object of the config file that your relay reads. The default file is `~/.config/subswitch/config.json`. A project config file cannot hold these lines.
  - Antigravity: `"agy": { "enabled": false }`
  - Devin: `"devin": { "enabled": false }`

  If the file has no other settings, this text turns off both: `{ "providers": { "agy": { "enabled": false }, "devin": { "enabled": false } } }`.
  If you have a `providers.agy` or `providers.devin` block, set `enabled` to `false` in it.
  Check your config, because a route is on now in these cases:
  - You removed the `providers.agy` or `providers.devin` block to turn the route off.
  - Your `providers.devin` block has no `enabled` key. Text `subswitch doctor` now also checks the version and the sign-in of Devin, and exits 1 if a check fails.

  After the update, stop the old relay and start it again.
- Antigravity needs `agy` 1.6.1 or later, from the installer of Antigravity. The route does not accept the start script of the Homebrew cask `antigravity-cli`. The live check passed on 2026-12-26 with `agy` 1.6.4 on macOS. See [agy terms and data](docs/providers/agy.md#agy-terms-and-data) and [what the check does not prove](docs/providers/agy.md#agy-tool-controls-and-live-status).
- Devin needs the Devin CLI 3000.17.27 or later. Its live check is not complete. See [Devin terms and data](docs/providers/devin.md#devin-terms-and-data) and the [live check status](docs/providers/devin.md#devin-tool-controls-and-live-status).
- A local program, or an agent file or settings file in a cloned repository, can start `agy` or Devin with your sign-in. With no block for the provider, text `subswitch doctor` lists the pins that it finds in `.claude/agents`. It does not check settings files. Check them yourself. Its check of the provider then looks only at the installation and does not change the exit code.
- `subswitch models`, its `--json` form, the start banner and the health reply of the relay show the models of both routes by default, also when the program is not installed. With no block, the health reply has `state: "on"` and `configured: false`.
- `subswitch login agy` and `subswitch login devin` have no step to do. Each prints one line and exits 0.
- Your user config can hold the Devin settings in any folder, also when `SUBSWITCH_CONFIG` selects it.
- The start banner, the relay log and the provider rows of `subswitch doctor` show no terms or data flow lines for Antigravity, Devin and GLM. The docs page of each provider keeps these facts. For a project agent file with a `zai:` model, `doctor` still says that it can send workspace content to your plan.
- `subswitch doctor --json` checks for a GLM key also with no `providers.zai` block. It does not check with `enabled: false`. The route stays off.
- With no `binaryPath`, Subswitch looks for `agy` and the Devin CLI on its `PATH`, then in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`. The login service can thus find an install in these folders. When Subswitch cannot find a program, the error tells you to set its `binaryPath`. When it does not accept an installation, the error says which install to use, who must own it and who must not have write access. The general `agy` error tells you to sign in if you are not signed in.
- The README is a short overview. The setup, limits, terms and data notes of each provider are in [docs/providers.md](docs/providers.md) and the pages that it links.

### Added

- `subswitch doctor --json` shows if the Antigravity and Devin programs are installed. The `agy` and `devin` rows have the field `program`: `found`, `not_found`, `unknown`, or `null` when the route is off. The check starts no program.

### Fixed

- On Linux, the `agy:`, Devin and Cursor routes now accept an install that your private group can write to, as with umask 0002. You must own the files and folders, your group must have no other user, and other users must not have write access. Subswitch reads only `/etc/passwd` and `/etc/group`, so it cannot see users from a network directory who have the same primary group. See [Program write access](SECURITY.md#program-write-access).
- A waiting Antigravity or Devin chat now continues if Claude Code changes the input of an earlier tool call in its history.

## [0.17.1] - 2026-12-25

### Changed

- A small Ollama update no longer needs a Subswitch update each time. The `ollama:` route now accepts Ollama 0.40.23 and each newer 0.40 release.
  Release candidates stay refused, and a new line such as 0.41 needs an update of Subswitch.
  If a newer 0.40 release changes its replies, its models can stay unavailable until you update Subswitch.
  We compared the source text of 0.40.23 to 0.40.26. A newer release can also act differently, for example cut a long prompt with no error.
  No live run with a real Ollama server has been done yet.
- If Ollama marks a chat reply as remote, the relay now also refuses later chats with that model.
  The block ends if the model, the Ollama version or the Subswitch version changes. A restart soon after the reply can also remove it.
- Some Ollama error texts now tell you to check for a Subswitch update.
  If no saved Ollama model is usable, `subswitch models` tells you to run `subswitch doctor`.
- DeepSeek V4 Pro is gone at Together since 2026-12-09, and Qwen3.8 Flash goes on 2027-01-04. `subswitch models` no longer offers them.
  `subswitch models --json` still lists them, with `retired: true`. Together names no replacement for the two models.
  `qwen3.8-flash` still works until 2027-01-04. From its date (UTC), an old name gets a local error that lists the names that work:
  `together:deepseek-v4.1-flash`, `together:glm-5.3`, `together:glm-5.3-flash` and `together:moonshotai/Kimi-K3.1-Pro`.
  `subswitch doctor` shows each agent that uses an old name, with the same list.
- The README shows the Together list price of GLM-5.3 from 2026-12-25: 1.26 USD in and 3.96 USD out for each 1M tokens.

## [0.17.0] - 2026-12-25

### Added

- Use the models of your Devin subscription in Claude Code with `devin:` names, for example `devin:swe`.
  This route is experimental and off by default. Subswitch runs your own Devin CLI, and Claude Code runs its own tools with its own permissions.
  To turn it on:
  1. Stop the old relay and start it again. An old relay can refuse the new config or send a `devin:` request to Anthropic.
  2. Install the Devin CLI, version 3000.17.27 or later, and sign in with `devin auth login`.
  3. Run `subswitch login devin`, read the terms notice and accept it. The notice names a risk for your Devin account. The full request text goes to Cognition through Devin.

  All tool results of one reply must come back in about 90 s by default, with each permission prompt.
  One message can run for at most 30 minutes and at most 256 tool calls.
  The route refuses pictures, documents, stop sequences and forced tool choices.
  See [Devin setup](docs/providers/devin.md#devin-per-conversation-route) and the [live check status](docs/providers/devin.md#devin-tool-controls-and-live-status). The live check is not complete.
- The text output of `subswitch doctor` warns if an alias of your own, or its target, starts with `devin:`. Such an alias now selects the Devin route.
- The `ollama:` route accepts Ollama 0.40.26. No live run with this version has been done yet.

## [0.16.0] - 2026-12-25

### Added

- Add an opt-in Z.ai GLM Coding Plan route for Claude Code. `subswitch login zai` shows the plan terms and turns on the route.
  Use `zai:` model names for Z.ai. Bare `glm-5.3` and `glm-5.3-flash` still select Together.
  The live protocol check is still pending. The `probe:zai` dry run uses simulated replies.
- Opt-in `agy:` per-turn routes for Claude Code. Sign in to `agy`, then run `subswitch login agy`.
  For scripts without a terminal, use `subswitch login agy --accept-terms`.
  The turn limit includes all tool calls and permission prompts. The default hold limit is 150 s per wait for a tool result.
  Several subagents can start at the same time, within the configured limits.
  The route requires a new hook record before it sends each tool call to Claude Code.
  The route does not offer the deferred tool placeholder of Claude Code to `agy`.
  If your plan does not offer the model, the error names the model and the listed models of the same tier.
- If `agy` tries a tool of its own, the turn stops with one error that gives the reason. Subswitch does not start `agy` again for the repeat that Claude Code sends after an error in an open stream.
- The `agy` live check ran three times and has not passed as a whole yet. In the third check, text, cancel and Read calls passed.
  The run with a blocked web search was not confirmed on the Claude Code side. Two tool calls at the same time have no live proof. Prevention remains unknown for every class in the [control matrix](docs/providers/agy.md#agy-tool-controls-and-live-status).
  Treat the route as experimental until that check passes.
- Subswitch accepts Node, Subswitch and Ollama from the standard Homebrew folders for these new routes.
  Another admin user of the same Mac can replace these programs. See [Homebrew programs](SECURITY.md#homebrew-programs).
- Add local Ollama models for Claude Code. Use an `ollama:` model name to select the route.
  The route is off by default. To turn it on, add `"ollama": {}` to `providers` in your user config.
  When the route is on, the relay can start an installed Ollama for a chat, or to read its models if no saved list exists. It never installs Ollama or pulls a model.
  On macOS, this includes the Homebrew formula `ollama` in its standard location.
  After the update, stop the old relay and start it again before you use an `ollama:` name. An old relay sends the request to Anthropic.
  The route accepts the system messages and the tools on demand that Claude Code 2.1.355 sends.
  No live check has run yet. The `probe:ollama` dry run uses simulated replies.
- Add Claude Opus 5.6 and Claude Sonnet 5.6 to the Claude model list. The README examples use these names.
  A `modelRedirects` rule matches one exact name. If you have a rule for `claude-opus-5-5`, add a rule for `claude-opus-5-6` too.
  In `authFallbacks`, the families `opus` and `sonnet` now select these models. To keep an older model, use its exact ID.

### Removed

- **BREAKING:** Subswitch no longer gives Claude models to the Codex CLI. This removes `--client codex`, `all` and `both`, the `codexIngress` health field, and `models` schema 2. The `/codex` address gives only a local reply with the next steps. OpenAI models in Claude Code work as before.
  At its next start, Subswitch removes its own line from your Codex config, and keeps a copy. If you had another address before, it puts that address back.
  Restart Codex. Change Claude model names in your Codex agent files to OpenAI models.
  If you do not start Subswitch again, remove the `openai_base_url` line from your Codex `config.toml` if its address starts with `http://127.0.0.1:4141/codex/`. If your relay uses another port, look for that port.
  An old config still loads. In `codexIngress`, `claude.aliases` still works for routes with a Claude target.
  The repair reads `subscriptionBaseUrl`, `apiBaseUrl` and `allowInsecureBaseUrl` to put an earlier address back. All other `codexIngress` settings have no effect: `enabled`, `connectTimeoutMs`, `maxUpstreamSockets` and the other `claude` settings.
  To go back to 0.15.1, run `subswitch init --client codex` again there.
- **BREAKING:** The Gemini sign-in route and the Gemini live check. Subswitch no longer uses your `agy` sign-in to call Google.
  Requests for `gemini:` names, registered bare Gemini IDs, `hydrogen`, `neon` or `carbon` get HTTP 400 with a fixed removal reply.
  If you used this route:
  1. Run `subswitch doctor`. It lists each agent that names a removed Gemini model.
  2. Change these names in your agent files. To continue with Gemini models, run `subswitch login agy` and use `agy:` names, such as `agy:hydrogen`.
     This is a different route and it is experimental. See [agy](docs/providers/agy.md#agy-per-turn-route).
  3. Before you start the new relay, remove each `gemini:` fallback from your enabled `primary` rules. The relay does not start with such a rule.
  4. Remove `gemini:` targets from `modelRedirects`, and remove the `providers.gemini` block. They have no effect.

### Changed

- **Pictures now go to OpenAI on the Codex route.** This applies to inline pictures in user messages and tool results. Before, the relay removed them.
  There is no setting for this. To keep pictures from OpenAI, turn off each redirect and fallback rule with a Codex target, and do not use a Codex model in a conversation that has pictures.
  This includes pictures from earlier Claude turns, also after a redirect to Codex or a fallback to Codex.
  A redirect or fallback rule from before the update also sends them.
  It gives a short reason for each picture or document it cannot send. Its token estimate excludes base64 data and adds a fixed cost per picture.
  The default request body limit is 32 MiB. Each picture data URL can have at most 20,971,520 characters.
  The public API limit is 1,500 pictures per request. The relay does not count pictures against that limit.
  The limits of the Codex plan are not confirmed. More than 1,500 replaced blocks in one request cause HTTP 400.
  A damaged picture or an animated GIF can fail on each turn. Go back to a turn before the picture or use `/clear`.
  See [Pictures on the Codex route](docs/providers/codex.md#pictures-on-the-codex-route) for the recovery in a subagent or after a fallback.
  On 2026-12-23, a live check with two requests passed for pictures in a user message and in an error tool result.
- If the relay reads an `ollama:` model on a `POST` path that starts with `/v1/messages`, the request stays on this computer.
  This rule also applies when the route is off.
  The relay does not check a name on another path or inside a batch body. An alias cannot target an `ollama:` model.
  Schema 4 reports checked local models and the snapshot revision. Relay health adds an `ollama` status object.
- Gemini auto mode is not available. Existing `providers.gemini` blocks still load, but `doctor` and the serve banner list the keys you set as ignored.
- If a subagent names a removed Gemini model, text `doctor` reports the pin as a failure and exits with code 1.
- An enabled redirect to a registered `gemini:` target is a dead rule. Its turns stay on Claude.
  An enabled `primary` rule with a `gemini:` fallback stops config load with `target route was removed`. An off rule stays off.
- The 0.15.1 CLI cannot stop or restart a relay from this release.
  Before you install an earlier CLI, stop the foreground or detached relay with this release's `subswitch stop`.

### Fixed

- `subswitch service install` works for a new user. If `~/.config/subswitch/config.json` is absent, the command makes it with the default settings and prints its path.
  Before, the command stopped. A file that you select with `--config` must still exist.
- A session continues after a tool search of Claude Code 2.1.355 on the Cursor, `agy`, Together, Codex, Ollama, Kimi and Z.ai routes, and on a configured routing group.
  The model gets the name of each found tool as text. The route offers a tool on demand only after a search found it.
  If the tool list grows by a found tool, the Cursor and `agy` routes start a new chat with the full conversation. This uses input tokens again.
  Any other change of the tool list gives the same error as before.
- The Kimi and Z.ai routes send a system message inside the conversation as a reminder in the user message before it.
  They do not send the `display` value for thinking.
- A configured routing group with a Claude target does not send `context_management` or the thinking display values `updates` and `titles`.
  These need a beta header, and the group does not send the header of the client. Without the header, Claude can refuse the request.
  The Kimi and Z.ai routes do not send `context_management` either.
- The Ollama route accepts the `summarized` display value for thinking.
- A turn with parallel tools on the Cursor route continues when the tool results come in a different order than the calls.
  Before, the relay stopped the turn with HTTP 400. Cursor gets the results in the order of its calls.
- The Together route uses a short text for a picture in a tool result or a user picture with an invalid source.
  More than 1,500 replaced pictures in one request cause HTTP 400.
  If the model does not support pictures, a user picture still causes HTTP 400.
- If an OpenAI target of a configured routing group reports a failure in the middle of a reply, Claude Code gets all text that came before the report.
  Before, some of that text could get lost. The group could then send the request to the next target. If the connection breaks instead, some text can still get lost.
- On the Codex route, the text of a failed tool result now starts with `[Tool error]`. Before, the model saw a failed tool result as a success.
  A routing group with an OpenAI target sends this one marker in place of two.
- The Codex route no longer follows a redirect answer.
- The Codex sign-in renewal goes only to the sign-in address.

## [0.15.1] - 2026-12-14

### Added

- Each row of `subswitch models --json --schema-version 4` has a `billing` value: `included`, `paid` or `unknown`.
  Cursor plan pool families (composer and grok) say `included`, and Cursor paid-only families say `paid`.
  All other rows, unverified Cursor versions included, say `unknown`. Schema 4 keeps all other fields.

## [0.15.0] - 2026-12-13

### Added

- `subswitch restart [--port N] [--by label]` hands the port to this version of Subswitch.
  The old relay lets open requests finish for up to 900 seconds, then has up to 30 more seconds to close its resources.
  New connections can continue.
  If the handover fails before the new relay takes ownership, the old relay stays in service.
  The command uses fixed exit codes and prints one JSON line on success. Health reports `handover: 1`.
  A 0.14.0 relay gets a hint only. The command does not restart launchd relays or move open Cursor chats.
- Set `providers.cursor.aliases` to add names under `cursor:`. Alias edits apply at reload.
- `subswitch models --json --schema-version 4` emits a Claude Code picker catalog without provider checks.
- Relay health reports `inFlight`, the count of active requests outside `/__subswitch/`.
  A 0.14.0 CLI cannot verify or stop a 0.15.0 relay.
- The relay logs `model_unresolved` when it sends an undeclared, non-reserved model ID to Anthropic.
- Six registered Together models: Qwen3.8 Flash (`Qwen/Qwen3.8-Flash`), DeepSeek V4
  Pro (`deepseek-ai/DeepSeek-V4-Pro-0813`), DeepSeek V4.1 Flash
  (`deepseek-ai/DeepSeek-V4.1-Flash-1017`), GLM-5.3 (`zai-org/GLM-5.3`), GLM-5.3 Flash
  (`zai-org/GLM-5.3-Flash`) and Kimi K3.1 Pro (`moonshotai/Kimi-K3.1-Pro`). The README
  table gives the context, max output, image support and price of each model. It lists
  five family names. Kimi K3.1 Pro has no Together family name. A full id or a family
  from the table uses your Together balance, the same as `together:<id>`. To select an
  unlisted model ID, use the `together:` prefix. The prices, image support and max output
  (16,384 tokens, the default output cap) are UNCONFIRMED until the live check runs.
- A request with an image to GLM-5.3 or DeepSeek V4 Pro gets a local 400. Nothing goes
  upstream.
- Subswitch sends the reasoning of a turn with tool calls back to Together on the next
  request. Kimi K3.1 Pro also gets the reasoning of a text-only turn back, but only when
  the turn text is an exact match of the stored answer. DeepSeek V4 Pro gets the
  reasoning in the `reasoning` field; the other models get it in `reasoning_content`.
- When a Together model uses the whole `max_tokens` limit for reasoning and returns no
  answer, Subswitch returns an error that names the limit, not an empty answer. A
  non-stream request gets a 502 with `x-should-retry: false`. A stream request gets an
  SSE `error` event.
- `npm run probe:together` runs a bounded, paid live check against the Together API.
  It needs your spend ceiling in USD, and `npm test` and CI do not run it. See
  `e2e/gates/README.md`, "Together live check (paid)".
- The Together route had no paid live check for this release.

### Changed

- `authFallbacks` can switch to Claude only after a model call returns HTTP 401. Cursor never switches.
  A missing or expired sign-in gives local sign-in instructions.
- Gemini, global Kimi, and Cursor accept direct requests without a provider block.
  Set `enabled: false` in the provider block to turn off the route. An auto model can be an `authFallbacks` source.
  Mainland China Kimi still requires a provider block.
  Older relays reject the three new `enabled` keys and `providers.cursor.aliases`.
- A `together:` request now needs the `providers.together` block. Without it, the relay answers 400 and reads no key.
  Add `"providers": { "together": {} }` to your user config to enable direct Together requests.
  The previous release accepted these requests without the block.
- Sign in again to let the next request use the new sign-in without a relay restart.
  Gemini account blocks and persistent Keychain refusals still require a restart.

- Gemini `hydrogen`, `neon` and `carbon` accept `output_config.effort`. Each tier
  defaults to `high`. Exact effort IDs keep their wire behavior.
- The Kimi route sends `low`, `high`, and `max` from `output_config.effort` and omits unsupported values.
  Schema 4 lists these values and reports `high` as the default.
- The model list marks `k3` and `k3-256k` retired. Exact pins still go to Kimi.
  The `kimi` family selects `k3.1-pro`.
- `astra` and `codex:astra` select `gpt-6.3-astra`. Older Astra IDs remain exact pins.
  Unregistered Codex IDs accept the five shared efforts.
- The Codex leg sends `codex_cli_rs/0.177.3` by default. A `providers.codex.userAgent` value still takes precedence.

- Cursor permits only verified base-pool models by default. The pool has Composer and Grok.
  Set `providers.cursor.allowPaidModels` to `true` to permit verified paid models.
  Unknown or unverified models always get a local 400.
- Cursor starts on the first valid Cursor Messages request that passes the model and billing checks.
  It checks sign-in status before each prompt. Token counts do not start Cursor.
- Bare `grok` and `composer` route to Cursor unless a user alias takes priority.
  Bare `astra` stays on Codex. Bare `carbon` and `neon` stay on Gemini.
- `cursor:grok` selects the latest included Grok version. Set `output_config.effort`
  to choose an effort. Exact effort IDs still use the same CLI IDs.
  Start a fresh chat if an effort change selects a different CLI ID.
- `subswitch models` shows the six Together models, then the `together:<model-id>`
  pass-through line with the output cap.
- A `providers.together.aliases` target must be one of the six registered Together
  model ids. Any other target gets an `alias_rejected` warning.
- A project alias with a new name still applies to a model of any provider. If the provider
  stays the same, a project alias can also override a user alias or a built-in name. If a
  project alias would change the provider of an existing name (for example `composer` or
  `grok`), the relay drops it at load or reload and reports `alias_rejected`. To keep the
  alias, rename it, or move it to the user config.
- The relay logs `alias_shadowed` for alias collisions with exact IDs or Cursor families.
- Together ids no longer show in the Codex model lists.

### Fixed

- The serve banner shows auto mode for Kimi, Gemini and Cursor. The Cursor count shows the versions that the current policy permits.
- The serve banner shows Together as `(not turned on)` when the config has no `providers.together` block.
- A request for a paid-only Cursor family gets a local 400. The reply names the paid option or asks for a version or CLI ID.
  The relay does not start the Cursor CLI.

### Removed

- The `auth_fallback` log reasons `credential_missing` and `credential_expired` are removed.
  The only reason is `upstream_auth`.

## [0.14.0] - 2026-12-08

### Added

- `authFallbacks` lets Claude Code switch to Claude on selected Codex, Kimi, Together and Gemini sign-in failures. Each entry matches the exact request model name. The relay can reload the table without a restart.
- If a thinking block stops a switch to Claude, the provider reply tells the client why.
- `npm run probe:auth-fallback` checks one switch through a scratch relay. The dry run uses a fake Anthropic reply. The live check requires typed confirmation and an Anthropic subscription.

### Changed

- Older relays refuse a config file with `authFallbacks`. Set it in the user config or the file that `SUBSWITCH_CONFIG` names, not in a project config.

### Fixed

- A 429 or 408 from the Kimi sign-in service does not indicate an ended sign-in or cause a switch to Claude.

## [0.13.0] - 2026-12-07

### Added

- `subswitch doctor --json` prints one JSON object with the sign-in state of each provider. It exits 0 for provider states, and 2 for a config that stops `serve` at start. `--json` with `--client` is a usage error.
- `hints.notEnabled` adds text after the first sentence of the reply for a Kimi, Gemini or Cursor provider that is not turned on.
- `subswitch serve` checks the config at most once per second when a request arrives. Model rules, hints, and supported provider settings can change without a restart. A rejected change leaves the active config in use.
- Claude Code can use the Cursor short name `cursor:composer`. It selects `composer-2.5` in the Cursor base pool. The bare name `composer` still goes to Anthropic.
- Claude Code can use the Cursor short name `cursor:grok`. It selects the paid model `grok-4.7-high`, which can incur charges on your Cursor account. `allowPaidModels: false` refuses it. The bare name `grok` still goes to Anthropic.

### Changed

- Each config load has a 1 MiB cap. A config source that is not a regular file stops start with a clear reason.
- Older relays refuse a config file with `hints`. A project config file with `hints` stops at start, also with an empty or null value.
- For Kimi, Gemini, and Cursor, the default reply for a route that is off says only that the provider is not turned on.
- The Cursor reply for a missing CLI states the failure in one sentence. Its status, error type, and retry header stay the same.
- The Cursor live check report names the stream check that stopped a failed run, with the schema issue path.

### Fixed

- The Cursor route works again with Cursor CLI 2026.11.22. A Cursor request failed with "Cursor CLI run failed" when the CLI sent a new usage count. Subswitch now ignores new keys in the CLI usage and telemetry events and still checks the known keys.

## [0.12.1] - 2026-12-06

### Added

- Claude Code can use the `kimi` and `kimi-highspeed` short names with Kimi Code.
- Claude Code can use the `hydrogen`, `neon` and `carbon` short names with Gemini at fixed effort `high`.
- `probe:codex-models` adds a bounded Codex model check with an offline dry run and a separate approval for each live stage.

### Changed

- By default, `terra` and `codex:terra` now select `gpt-6.1-terra`. It passed the live tool round trip on 2026-12-06 with the default user agent, `codex_cli_rs/0.144.6`.
- Retire `gpt-5.6-sol` and `gpt-5.6-terra` because the Codex picker removed them on 2026-12-02. Both completed a live request on 2026-12-06. Exact IDs and `codex:` pins still route to Codex. `models --json` marks both IDs as retired.
- A `primary` rule with both `codex:terra` and `codex:gpt-6.1-terra` now fails at startup: `modelRedirects.<source>.fallbacks.1: duplicate fallback target`. Remove one of the two targets.
- A named redirect source that uses one of the five short names now fails to load: `modelRedirects.<name>: source collides with routing name <provider>:<id>`. Rename the redirect source and update the agent that uses it.
- A `codexIngress.claude.aliases` key that uses one of the five short names now fails to load: `Claude aliases must target claude-* IDs and must not claim OpenAI model names`. Rename the alias key and update the agent that uses it.
- By default, bare `kimi` and `kimi-highspeed` select Kimi models `k3.1-pro` and `k3.1-pro-highspeed`. Bare `hydrogen`, `neon` and `carbon` select Google models `gemini-4-hydrogen-high`, `gemini-4-neon-high` and `gemini-4-carbon-high`. Without the provider block, the relay returns a local 400 (`Kimi is not turned on. ...` or `Gemini is not turned on. ...`). Add the provider block to use the new target. To keep the request on Claude, use a Claude model ID instead.
  A configured alias of the same name wins over a bare family.
- Paid Cursor models are allowed by default (`providers.cursor.allowPaidModels` now defaults to `true`).
  A Cursor block with no `allowPaidModels` key now sends requests for models outside the base pool to the Cursor CLI.
  These requests can incur charges on your Cursor account.
  An explicit `false` keeps the local 400. Configs that copied the old example keep paid models off.
  When paid models are allowed, `subswitch doctor` shows a paid Cursor pin as info, not a warning.
  `subswitch models` shows base pool and paid Cursor IDs in separate groups.
- Doctor, the `subswitch serve` banner and the README omit the Gemini terms sentence. The README Gemini section states what data goes to Google.
- The Gemini session-only and Cursor base checks state request counts, CLI starts, local reply bytes, and deadlines in their approval phrases.
- `probe:kimi` accepts `--model` with `kimi-for-coding`, `k3.1-pro`, or `k3.1-pro-highspeed`. Each non-default model has its own approval phrase. The check stops Kimi and Claude replies at the local byte or time limit.
- The docs state the result of the capped fallback live check (2026-12-02). The `limit`, `named` and `triggers` cases passed.
  In that check, Anthropic accepted a tool result for a Codex `tool_use` after an `overload` hop.
  The 429, 529 and 500 replies were synthetic. The real Anthropic limit signature still has no live confirmation.

## [0.12.0] - 2026-12-02

### Added

- Add `modelRedirects` and `cursor` to the Claude Code `subswitch models --json` output. The schema version stays 1.
  The report lists redirect rules with ordered targets and status codes. It also shows the static Cursor policy.
  With `--client all`, only the Claude Code child has these keys.
- Add opt-in `triggers` to Anthropic-first rules for Claude Code. The default stays `["limit"]` for a rejected usage-limit HTTP 429.
  `overload` adds HTTP 529. `server_error` adds HTTP 500 and 503.
  A 500 or 503 can follow a full inference, so the same request can run twice. A metered fallback bills each hop it serves.
  A non-limit hop does not pin the conversation. Anthropic can refuse the next tool turn after an `overload` or `server_error` hop.
  The startup event `model_redirect_metered` has a `triggers` field for each active metered fallback with non-default triggers.
  The new triggers have no live check yet.
- Add named Anthropic-first rules for Claude Code. Each name maps to a Claude catalog ID and its own fallback list.
  A disabled named rule still maps to Anthropic but cannot use a fallback.
  `count_tokens` and requests above the buffer limit cannot use a fallback.
  For a buffered named match, a duplicate top-level `model` key causes a local HTTP 400.
  For a streamed named match, the relay checks only the first field. It does not detect a second top-level `model` key.
  Only Anthropic can receive that body.
  The Claude Code model report and relay health show `claudeModel` for named rules. The named path has no live check yet.

## [0.11.0] - 2026-12-01

### Added

- Add `primary` rules in `modelRedirects` to keep Anthropic as the first choice and list up to three fallback targets.
  Each paid fallback requires its own `metered: true`. The relay keeps the fallback for tool turns and checks recovery on a user text turn.
  Only a specific Anthropic 429 starts fallback. The limit signature has no live confirmation yet.
  The relay returns the fallback error without another hop. A recognized Codex limit puts that fallback in cooldown.
  The relay skips that target until the cooldown ends. Together and Kimi do not record limits for this rule.
  An ordinary 403 or 500 can leave the same fallback eligible for the next request.
  The serve banner, doctor, health and logs show fallback details.
  The fallback route has no live check yet. Tests and a simulated probe cover it.

### Fixed

- Explicit routes treat a Codex `usage_limit_reached` HTTP 429 as a quota limit.

## [0.10.0] - 2026-11-30

### Added

- **Opt-in Gemini route for Claude Code on macOS.** The route lists nine Hydrogen, Neon, and Carbon IDs.
  It uses the User-Agent and request fields from the agy 1.5.20 capture.
  On 2026-11-29, a live check through Subswitch verified the `loadCodeAssist` bootstrap and one streamed reply on `gemini-4-hydrogen-low`.
  Only a check with the real Claude Code client and a fake Google server verified a subagent turn with a `Read` tool round trip.
  A live subagent check stopped on the Google free-tier quota.

  The `gemini-4-hydrogen-medium`, `gemini-4-hydrogen-high`, and `gemini-4-hydrogen-xhigh` models use the same wire format as `gemini-4-hydrogen-low`.
  No live Subswitch check used those three models.
  No live Subswitch check used the Neon or Carbon models on paid plans.

  The code maps a Gemini quota reply with `RESOURCE_EXHAUSTED` from a generate request to HTTP 429 `rate_limit_error` for Claude Code.
  The fixed text is “Gemini has no quota for this request. Retry later.”

- **Cursor CLI route for Claude Code (opt-in).** Set `providers.cursor` in your user
  config and use `cursor:<model-id>` with your Cursor CLI sign-in. Models outside
  the base pool need `providers.cursor.allowPaidModels: true`. The route supports
  streamed and JSON replies and tool-result continuation. The Codex client does not
  use this route. See [Cursor (CLI)](docs/providers/grok.md#cursor-cli) for setup and limits.
- Set `modelRedirects` in the user config to send an exact Claude Code model name to Codex, Kimi or Together.
  Run `subswitch doctor` before you restart the relay. Together rules require `metered: true`.
  A live check covered one Codex target (`codex:gpt-6.2-sol`) with one main turn and one subagent turn.
  The Kimi and Together targets had no live check.

### Fixed

- Explicit Messages routes from Claude Code keep later text-only system entries in place, with their role and content unchanged.
  This fix had no live check. Tests and a simulated probe cover it.

## [0.9.1] - 2026-11-29

### Fixed

- On a Codex route for Claude Code, the usage now reports cached prompt tokens as
  `cache_read_input_tokens`. `input_tokens` now excludes them. The sum of the two is
  equal to the upstream input count. A usage with no cached tokens keeps its shape.

### Changed

- The Kimi docs state the result of the first capped live check (2026-11-29). Only
  `kimi-for-coding` had a live check. The README Known limitations section gives the result.

## [0.9.0] - 2026-11-22

### Added

- `subswitch serve --detach` starts a relay in its own session on macOS and Linux.
  It prints an active relay's PID when the health response matches the record.
  If the macOS service plist exists, it waits for the service and does not start a child.
- `subswitch stop` stops a foreground or detached relay and waits up to 35 seconds for it to exit.
- `subswitch service install` installs and starts the macOS login service.
  The service starts the relay at login.
  `subswitch service uninstall` stops the service and removes it. It keeps the logs.
- Each relay port has a record and a rotating log in `~/.cache/subswitch/relay/<port>/`.
  Detached and service starts save stderr to `boot.log`. The relay log records stops and fatal errors.
- `GET /__subswitch/health` includes the relay PID and nonce.
- **Together AI route for Claude Code (paid, opt-in per model).** A Claude Code
  request for `together:<model-id>` goes to Together Chat Completions with your own
  Together API key. Together bills each request per token. Only `together:<model-id>`
  names route to Together in this version; no Together model IDs are registered.
  Claude Code is the only supported client for this route. The Codex client
  integration does not route to Together. Live behavior against the Together API is
  not verified yet.
- Foreground and detached relays read the Together key from `TOGETHER_API_KEY`. On macOS, when that
  variable is not set, they read the Keychain item `Subswitch Together API key`
  (account `subswitch`). They read the key once and keep it in memory only.
  Use the Keychain item for the login service. `subswitch run-action` removes
  `TOGETHER_API_KEY` from the environment of the native client.
- A missing or malformed Together key gives a local 401. A malformed `together:`
  model name gives a local 400. In both cases Subswitch sends no upstream request and
  does not fall back to Anthropic.
- Each Together request has an output cap, `providers.together.outputCap`, with a
  default of 16384 tokens. The cap does not bound input tokens. Together has no
  budgets or per-key spend caps. Use a small prepaid balance with auto-recharge off.
  The README gives the worst-case cost formula:
  `requests × (input tokens × input price + outputCap × output price)`.
- A Together 402 (balance too low) returns a 402 with
  `Together account balance is insufficient. Add funds before you retry.` and
  `x-should-retry: false`.
- The `providers.together` block loads only from your user config or from the file
  that `SUBSWITCH_CONFIG` names. A project config file that sets it fails at load,
  even for an empty or null value. The default base URL is
  `https://api.together.ai/v1`. With `providers.together.allowInsecureBaseUrl: true`,
  Subswitch also accepts `api-inference.together.ai` and `us-api.together.ai`, and
  no other host.
- `doctor` shows the Together key source (`env` or `keychain`), never the value.
  `subswitch models` shows the `together:<model-id>` pass-through line with the
  output cap.
- Together requests send the conversation to Together, with tool results, file
  contents that tools read, and images.
- Subswitch listens on loopback and has no local token. Any local process can send
  requests that spend the Together key. Keep the Together balance small.
- **Kimi Code route for Claude Code (opt-in).** With a `providers.kimi` block in your
  user config, a Claude Code request for a Kimi model (`k3.1-pro`,
  `k3.1-pro-highspeed`, `k3`, `k3-256k`, `kimi-for-coding`,
  `kimi-for-coding-highspeed`, `kimi:<id>` or a `providers.kimi.aliases` entry) goes
  to the Kimi coding Messages API. Without the block, a Kimi model name gets a local
  400 and Subswitch reads no Kimi file. Claude Code is the only supported client for
  this route. The tests use simulated Kimi servers; live behavior against Kimi is not
  verified yet. The route returns a local 400 for `tool_choice` type `"tool"` and logs
  known upstream error types.
- Sign in with `kimi login` in your own Terminal. Subswitch reads the sign-in file of
  the Kimi CLI (versions 0.38.0 to 2.7.2), renews it when it is due or once after a
  401, and writes it back under the Kimi CLI lock. Subswitch never runs the Kimi CLI.
  It refuses a sign-in file or folder that is not private to your user.
- `providers.kimi.region` is `global` (the default) or `mainland-cn`. The region
  selects the Kimi hosts and the sign-in file. A URL or a file that does not match the
  region fails at load. A project config file that sets `providers.kimi` fails at load.
- The Kimi route has no fallback. A Kimi failure gives a fixed local error, and the
  request does not go to Anthropic or to another provider.
- The serve banner shows `(not turned on)` and no host for a provider without its
  block. `doctor` shows `not turned on` for the Kimi sign-in without the block, and
  with it shows the configured file path, the expiry and whether a renewal is due.
- `npm run probe:kimi` runs the Kimi live check. `--dry-run` uses only fakes and the
  loopback host. `--live` is for the owner: it needs a terminal and a typed phrase, and
  it caps every request.

### Fixed

- A refused stop no longer leaves its request behind.

## [0.8.0] - 2026-11-19

### Changed

- **BREAKING:** A project `subswitch.config.json` can no longer set a sign-in address, a credential file or its `allowInsecureBaseUrl` opt-in. A project config that sets one of these keys now fails at load, and the error names the key. Set these keys in the user config.

### Fixed

- A relative or empty `XDG_CONFIG_HOME` is now ignored, as the XDG Base Directory spec requires. SubSwitch then uses `~/.config/subswitch/config.json`.

## [0.7.0] - 2026-11-18

### Added

- Shared routes with configuration version 2. You can set access profiles for
  your Claude and Codex subscription sign ins. You can also set named routes
  with an ordered list of fallback targets. When one subscription reaches its
  limit, the route uses the next target. A Claude route continues a
  conversation with signed history after the proxy restarts. On a route, a
  native Claude Messages response that is not streamed keeps its signed
  thinking blocks, in the correct order, with complete usage.
- Configs without `configVersion: 2` keep the previous routing.
- Access profiles accept only subscription sign ins. A profile or route that
  names an API key account, an environment credential, API billing or
  `sameModelApi` fails at load. The error names the setting.
- Access profiles and routes load only from your user config or from the file
  that `SUBSWITCH_CONFIG` names. A project config file that sets them fails at
  load.
- The `subswitch models --schema-version 3 --client <client> --json` command
  shows the routes that a client can use.
- The `subswitch run-action` command runs one native client command as one
  routed action. Its tools and child agents use the same route.
- Subswitch records upstream limit errors in a private local store by default.
  The `subswitch limits --json` command shows them. Set
  `SUBSWITCH_LIMIT_DIR` to change the store directory. Set
  `SUBSWITCH_LIMIT_RECORDING=0` to turn the record off.
- Register `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, and `claude-fable-5-2` in the built-in catalogs.
  Explicit `routes` targets accept these IDs with efforts `low`, `medium`, `high`, `xhigh`, and `max`.
  Model lists and doctor use these catalogs.
  Native Codex discovery preserves OpenAI's own rows and adds Claude rows from `CLAUDE_MODELS`.
- Keep Terra 6.1 available by exact ID only through a preview entry.
  The `terra` default stays on `gpt-5.6-terra`.
  The Codex catalog requires Codex CLI 0.159.0 or later for Terra 6.1.
- Apply Fable 5.2 limits on each translated path:
  - The Codex-client reverse leg rejects disabled thinking and forced tool choice with 400.
    It caps output at 128,000 tokens.
  - Claude Code explicit routes reject disabled thinking, forced tool choice, and `max_tokens` above 128,000 with 422 `target_capability_unavailable`.
  - The default Anthropic passthrough applies no local limit.
- Use the Codex effort set for Sol 6.2 and Astra 6.2.
  Their model pages do not confirm `xhigh` or `max` per model.
  These sets are not live-verified.
- Subswitch sends `codex_cli_rs/0.144.6` as its default user agent.
  Access to the new Codex models with this value is not verified.
  Set `providers.codex.userAgent` to change this value.

### Changed

- **The `sol` and `astra` family aliases now resolve to `gpt-6.2-sol` and `gpt-6.2-astra`.**
  Older exact IDs remain routable.
- **The `fable` alias on the Codex-client reverse leg now resolves to `claude-fable-5-2`.**
  Older Fable exact IDs remain routable.
- The lock file uses newer versions of `zod`, `ws` and `@clack/prompts`.

## [0.6.1] - 2026-10-19

### Fixed

- Configured Codex aliases now apply consistently to bare and provider-qualified
  names, including overrides such as `sol` and `codex:sol`.
- Future model IDs declared as alias targets can be requested directly, both as
  the full ID and as `codex:<model-id>`. Registered IDs and existing alias names
  retain their precedence; unrelated unknown IDs remain unresolved.
- `doctor` reports unregistered configured targets as warnings without failing
  the check solely for that reason. Unknown agent model names still fail.

Configured model IDs must be available to the upstream account. Forwarding an
override does not verify availability or add model capability metadata.

## [0.6.0] - 2026-10-08

### Added

- GPT-6.1 Sol (`gpt-6.1-sol`) with reasoning efforts `low`, `medium`, `high`,
  `xhigh`, and `max`. Unsupported efforts are dropped with a warning.
- Claude Sonnet 5.5 (`claude-sonnet-5-5`) and Haiku 5.5 (`claude-haiku-5-5`) on
  the opt-in Codex → Claude leg, including native model discovery, 1M context
  windows, and 128K output ceilings. Haiku defaults to `medium` effort; Sonnet
  defaults to `high`.

### Changed

- **`sol` now routes to `gpt-6.1-sol` without configuration.** `gpt-6-sol` and
  older registered Sol IDs stay directly routable. Config overrides keep precedence.
- **`sonnet` now routes to `claude-sonnet-5-5`; `haiku` routes to
  `claude-haiku-5-5`.** Sonnet 5 remains directly routable. Sonnet 5.5 rejects
  effort `none` and forced tool choice locally, matching its upstream restrictions;
  Haiku 5.5 supports disabled thinking and forced tool choice.
- Verified the remaining defaults: Astra 6, Luna 6, Terra 5.6, Opus 5.5, and
  Fable 5.1. The README lists every family and its default target, and
  `subswitch models --client all` exposes both effective catalogs.
- Clarified that family aliases track the newest model registered in the installed
  SubSwitch release. New provider releases require a SubSwitch update or a config
  alias; the proxy does not discover or guess future versions at startup.

## [0.5.0] - 2026-09-27

### Added

- Astra routing: `gpt-6-astra` and its `astra` family alias, with Astra-specific
  reasoning effort validation.

- Opt-in native Codex → Claude routing for Sonnet, Opus and Fable, while OpenAI
  models continue to OpenAI and Codex retains native agents, tools and permissions.
- Subscription authentication, credential refresh, readable collaboration messages,
  streamed/non-stream responses, prompt caching and bounded process-local replay.
- `init`, `doctor` and `models --client codex|all`, native model discovery, and a
  user configuration fallback. Existing Claude Code setup remains the default.
- Live native acceptance runners and shared parity follow-ups in issues #45–#48.

- `--client all` selects all supported clients; `both` remains a compatibility alias.

- GPT-6 Sol and Luna: `gpt-6-sol` and `gpt-6-luna` join the forward registry. Both
  accept reasoning effort `low`, `medium`, `high`, `xhigh` and `max`; `none` and
  `minimal` are dropped with an `unsupported_effort_dropped` warning.
- Claude Opus 5.5 (`claude-opus-5-5`) on the Codex → Claude leg.
- Per-model Claude capabilities: each registered Claude model declares its output-token
  ceiling, whether it always thinks, whether it accepts forced tool choice, and its default
  reasoning level. Native Codex model discovery advertises that default per model (`medium`
  for Opus 5.5, `high` for the others).
- New reverse-leg 400 errors, returned before any upstream call:
  `reasoning_effort_unsupported_by_model` (effort `none` on a model that always thinks:
  Opus 5.5, Fable 5, Fable 5.1), `tool_choice_unsupported_by_model` (`required` or a named
  tool on Opus 5.5 or Fable 5.1), and `unregistered_claude_model` (a `claude-*` or
  `claude:*` name that no registered model or `codexIngress.claude.aliases` entry routes).

### Changed

- Supported Node versions are `^22.15.0 || >=24`, matching native zstd and runtime dependency requirements.
- Reverse routing includes the documented Claude identity preamble. Durable restart/compaction, setup undo and
  explicit API authentication for translated inference remain separate shared work.

- User-level configuration now participates in every implicit config load, including
  forward-only runs. Project fields override it; explicit config selection bypasses it.
  Invalid user configuration can therefore prevent startup; diagnostics show its source.
- Raw relay headers named by `Connection` are stripped on both legs in both directions.
- Native Codex setup requires explicit trust for a custom upstream host before it writes files.
- `astra` is now a reserved OpenAI model name for claude-ingress aliases (matched
  case-insensitively, including `astra[...]` family-suffix variants); a
  `codexIngress.claude.aliases` entry that claims it is rejected at config load,
  and the relay refuses to start until the alias is removed or renamed.
- **The `sol` and `luna` family aliases now resolve to `gpt-6-sol` and `gpt-6-luna`.**
  `terra` stays on `gpt-5.6-terra`. `gpt-5.6-sol` and `gpt-5.6-luna` still route by exact id
  and appear as `(direct)` rows in `subswitch models`.
- **The `opus` alias on the Codex → Claude leg now resolves to `claude-opus-5-5`.**
  `claude-opus-5` still routes by its exact id.
- `gpt-5.5` is retired ahead of its Codex shutdown on 2026-10-14. It still routes by exact
  id (and as `codex:gpt-5.5`), but it no longer wins a family alias, counts toward the
  routable set (now 6 models) or appears in the `subswitch models` table.
  `models --json` lists it with `retired: true` and `routable: false`, and `doctor` reports
  an agent pinned to it as an info finding.
- `fable` and `best` are reserved Claude Code model names alongside `sonnet`, `opus`,
  `haiku`, `inherit` and `claude-*`, as the exact word or with a `[...]` suffix. They are
  rejected as `providers.codex.aliases` keys or targets, and `doctor` no longer flags an
  agent with `model: fable` as unresolvable.
- Reverse-leg `max_tokens` is capped at the model's output-token ceiling.

### Fixed

- Unregistered `claude-*` model names on the Codex → Claude leg are refused with
  `unregistered_claude_model` instead of being forwarded to OpenAI, on HTTP, WebSocket
  and over-window requests.
- `doctor` recognises `Claude-*` and `claude:*` agent models as Claude names; its check was
  previously case-sensitive and missed the `claude:` form.
- The development HTTP recorder now captures eligible streamed `/responses`
  replies even when the upstream omits `Content-Type`, without inspecting other
  missing-header responses.

- Native Codex conversations can continue after cancelling a Claude response; pending
  replay handles and ordered cancellation notices no longer cause 409/400 failures.
- Missing relay-side Claude credentials produce Claude-specific setup guidance without
  triggering native Codex to refresh its unrelated OpenAI login. Lost continuation
  errors now explain that a new conversation is required.

- Scope native credential substitution to exact Codex endpoints and redact synthesized
  OpenAI errors at the JSON, SSE, and WebSocket render boundaries.
- Use async decompression, one shared continuation/replay budget, bounded upgraded
  sockets, and the shared raw HTTP transport with one credential refresh retry.
- Classify translation, state, internal, and upstream failures explicitly; validate
  malformed history/catalog values and bound recursive protocol traversal.
- Document all ingress configuration keys, model JSON schemas, and ingress log routes.

## [0.4.0] - 2026-09-01

### Changed

- **`limits.maxBodyBytes` no longer applies to Anthropic-bound request bodies; renamed to `limits.maxBufferedBodyBytes`.** The relay buffers up to this many bytes to read the `model` field and route the request; a larger body is now streamed to `api.anthropic.com` verbatim instead of being answered with a relay-synthesized `413 request_too_large`, because Anthropic enforces its own payload limits with authoritative errors and a proxy-invented 413 misattributes proxy policy as upstream state (ADR-010). A body above the window whose leading `model` resolves to a translated provider (Codex) still returns `413 request_too_large` — on that leg subswitch *is* the origin and cannot translate a body it cannot hold.
- **BREAKING:** a config containing `limits.maxBodyBytes` refuses to start with a message naming the replacement key. Peak memory for Anthropic-bound requests with a declared-over-window Content-Length drops from ~2× the body to a bounded ~8 KiB prefix plus stream backpressure; for chunked or undeclared over-window bodies, the relay still buffers up to one routing window plus one socket read before the trip fires.

## [0.3.0] - 2026-08-20

### Fixed

- **Codex auth concurrent-refresh guard** — replaced the lexicographic string `>` comparison
  on `last_refresh` timestamps in `persistTokens` with a refresh-token identity check
  (`fileNow.tokens.refresh_token !== refreshToken`). The old comparison depended on the
  Codex CLI emitting byte-identical ISO-8601 formatting indefinitely; a format divergence
  or same-second collision could cause the guard to miss, letting subswitch clobber the
  CLI's rotated refresh token. The identity check is format-independent and is the
  established idiom already used in the `invalid_grant` retry path. A `Date.parse` numeric
  comparison is kept as a secondary signal for correct ordering when timestamp formats
  differ (e.g. `"…08:00:05.500Z"` vs `"…08:00:05Z"` sorts wrong lexicographically but
  right numerically). (Fixes #26)
- **Codex auth guard bypass on materialFrom failure** — when `fileIsNewer` is true but
  `materialFrom` fails on the newer file, the branch now serves the just-refreshed tokens
  from memory rather than returning an error. The newer file's refresh_token is still never
  clobbered (no write occurs); the request succeeds using the valid tokens we hold.
  Previously, control fell through into the merge and wrote our refresh result anyway,
  defeating the guard even when it had correctly fired.

- **Anthropic passthrough — `connectTimeoutMs` now genuinely bounds DNS resolution and
  TCP establishment** (fixes #27).
  Previously `upstream.setTimeout(connectTimeoutMs)` was called on the `ClientRequest`
  object, but Node's implementation defers that call via an internal `'connect'`
  listener — so it fired only after TCP connect, meaning `connectTimeoutMs` was never in
  force for any measurable interval.  Measured against a blackholed IP (`192.0.2.1`,
  TEST-NET-1) with `connectTimeoutMs=700`, the request previously failed after
  **75 019 ms** (the macOS kernel TCP timeout).  The fix arms the timer **directly on the
  socket** inside the `'socket'` event handler, before DNS resolves, so the budget covers
  the full connect window: DNS lookup plus TCP SYN/ACK.  The same measured scenario now
  fails at ~700 ms.  **Upgrade note:** operators with a slow DNS resolver may now see
  `connectTimeoutMs` 504s that 0.2.0 would have passed through — the budget is now
  enforced for the first time.

- **Anthropic passthrough — `x-subswitch-synthesized: 1` header marks every relay-generated response; stripped from proxied responses** (stacks on #30).
  Previously a relay fault (502 connection failure, 504 timeout, 500 internal proxy error, 413 body too large,
  431 header fields too large) was indistinguishable from an upstream outage on the client side.  Every response the
  relay synthesises itself now carries `x-subswitch-synthesized: 1`; this covers the Anthropic-leg error
  paths, all codex-leg responses (both streaming SSE and aggregated JSON — the codex leg translates
  Codex→Anthropic format so every byte it returns is relay-synthesised), and every relay-generated error in
  `server.ts`.  On the proxied path the header is actively stripped from upstream responses via the hop-by-hop
  filter so an origin that sets it cannot impersonate the relay.  Bodies and status codes are unchanged — the
  header is purely additive.  See the new `## x-subswitch-synthesized` section in the README for the
  operator-facing wire contract.

- **Anthropic passthrough — a pre-header upstream timeout no longer produces a spurious
  `anthropic_upstream_error` warn** (fixes #27).  In 0.2.0, when the Anthropic upstream
  timed out before sending response headers, the relay emitted two simultaneous warn
  events — `anthropic_upstream_timeout` and `anthropic_upstream_error` — because
  destroying the timed-out request caused a second error event that the error handler
  logged unconditionally.  In 0.3.0, at most one warn event fires per upstream request:
  whichever terminal outcome responds first claims the log slot; any subsequent error
  event is silently discarded.

- **404 responses now use the same Anthropic-shaped error body as all other synthesized
  errors.**  Previously an unknown path returned a bare 404 with no body.  The body now
  carries `{ type: "error", error: { type: "not_found_error", message: "…" } }` and the
  `x-subswitch-synthesized: 1` marker, matching every other relay-generated response.

- **Unhandled-exception route labeled `internal_error` in the `request_complete` log.**
  When an unexpected exception occurs during request handling, the `route` field in the
  `request_complete` event is now `"internal_error"` rather than whatever routing label
  was in effect when the exception fired.  This makes relay-side panics distinguishable
  from normal traffic in post-hoc log analysis.

### Changed

- **`anthropic.maxUpstreamSockets` default raised from 32 to 256.**  With no relay-side
  concurrency cap, the old pool of 32 sockets created silent `http.Agent` queuing at
  realistic peak load (~100 concurrent Claude Code sub-agents).  256 gives comfortable
  headroom over realistic peak concurrency.

- **Colon-bearing model names with unknown prefixes now forward to Anthropic** instead of
  returning a relay-invented 400.  When a model name like `claude-sonnet-9:preview`
  contains a colon whose prefix is not a registered provider, the relay logs a diagnostic
  warning and forwards to Anthropic unchanged.  Real `codex:` qualified names continue to
  route to the Codex provider as before.

- **Ambiguous model family names now forward to Anthropic** instead of returning a
  relay-invented error.  When two providers claim the same family name, the relay logs an
  `ambiguous_model_name` warn carrying the provider list and forwards the request to
  Anthropic unchanged (ADR-010: the relay has no authority to adjudicate a registry
  conflict it did not cause).

- **`doctor` `unknown_provider` finding downgraded from `fail` to `info`.** An agent
  frontmatter naming a colon-qualified model with an unknown prefix (e.g. `myco:mymodel`)
  previously produced a severity `fail` finding and caused `subswitch doctor` to exit 1.
  Because the relay now forwards those requests to Anthropic unchanged, the finding is
  informational — the agent works, just not via Codex.  `ambiguous` (two providers claim
  the same family name) remains `fail`: that conflict is relay-derived and will 404 at the
  origin regardless of which upstream handles it.

- **413 now uses error type `request_too_large`** instead of `invalid_request_error`,
  matching the Anthropic API's own error taxonomy for oversized bodies.  A 413 response
  now also drains the remaining upload bytes before closing the connection, with a 2-second
  hard cutoff; in 0.2.0 the connection closed immediately, which could prevent the client
  from reading the 413 body if its TCP write buffer was still filling.

- **`SERVER_TUNING` constants set explicitly on the HTTP server**: `requestTimeout`
  (600 s — Anthropic's own server-side ceiling for long-running requests), `headersTimeout`
  (120 s — maximum time to receive all request headers), `keepAliveTimeout` (300 s —
  matches Anthropic's idle-socket keepalive window so the relay's pool never evicts a
  socket the origin still considers live), `maxRequestsPerSocket` (unlimited, matching
  the Anthropic origin's behaviour), and `maxHeaderSize: 64 * 1024` (raises the inbound
  header ceiling from Node's 16 KiB default to 64 KiB — also determines when the relay
  fires a 431 Header Fields Too Large).  Previously these values were whatever Node's
  built-in defaults happened to be.  Inbound timeouts (`requestTimeout`,
  `headersTimeout`) that expire now return an Anthropic-shaped `408` with
  `x-subswitch-synthesized: 1`; in 0.2.0 Node emitted its own unshapeable bare `408`
  that no relay code produced or logged.

### Added

- `request_too_large` and `not_found_error` added to the internal `AnthropicErrorType` union.
- **`client_disconnected` log event** — emitted (at `info` level) when the client closes the
  connection before any response headers are sent (e.g. a cancelled upload). Fields: `path`,
  `route`, `model` (optional), `latencyMs`. `request_complete` is **not** emitted for the same
  request — the two events are mutually exclusive. This distinguishes an abandoned request from a
  served one: without this event, a vanished client would either produce no log entry or a
  misleading `request_complete status=200` (Node's default initialiser, not a real status).
- **Two new `route` values for fail-open forwards** — `anthropic:ambiguous` (two providers claim
  the same family name) and `anthropic:fallback` (colon-qualified name with an unknown prefix).
  Both carry the `anthropic` prefix so leg-level filtering continues to work; the suffix makes
  fail-open forwards distinguishable from intended Anthropic routes in `request_complete` and
  `client_disconnected` log queries.

### Changed

- **`route` field: three values retired on this branch.** Operators filtering logs on `route`
  should update their queries:
  - `"rate_limited"` — removed with the admission gate; requests are no longer rejected at the
    relay level for rate-limit reasons.
  - `"ambiguous"` — replaced by `"anthropic:ambiguous"` (fail-open forward; see above).
  - `"unknown_provider"` — replaced by `"anthropic:fallback"` (fail-open forward; see above).

### Removed (BREAKING)

- **Two config keys are now fully removed** and produce a hard error on load if present.
  Delete these keys from your `subswitch.config.json` before upgrading:
  - `anthropic.streamIdleTimeoutMs` — the relay does not bound the stream-idle phase on a
    connected client (ADR-010).
  - `limits.maxConcurrentRequests` — the admission gate was removed (ADR-010).

  If your config contains either of these, `subswitch` exits immediately with a message
  naming every offending key.

## [0.2.0] - 2026-08-09

### Upgrading from 0.1.0

**A 0.1.0 `subswitch.config.json` will not start the server.** If you copied the
example config shipped with 0.1.0, or wrote a config in the old layout, the process
exits immediately with:

```
outdated config layout in subswitch.config.json — move `codex` to `providers.codex`; move `reasoningCache` to `providers.codex.reasoningCache`; move `limits.connectTimeoutMs` to `anthropic.connectTimeoutMs`; move `limits.maxUpstreamSockets` to `anthropic.maxUpstreamSockets`; move `limits.streamIdleTimeoutMs` to `anthropic.streamIdleTimeoutMs and/or providers.codex.streamIdleTimeoutMs`; move `limits.requestTimeoutMs` to `providers.codex.requestTimeoutMs`; move `limits.maxSseEventBytes` to `providers.codex.maxSseEventBytes`; move `codex.models` to `(removed — routing now follows the built-in model registry; use providers.codex.aliases for custom names)`. Edit the file to match subswitch.config.example.json, or delete it to run on defaults.
```

> [As of 0.3.0, `anthropic.streamIdleTimeoutMs` was removed — migrate directly to
> `providers.codex.streamIdleTimeoutMs`.]

**Two ways forward:**

1. Edit `subswitch.config.json` to match the new `subswitch.config.example.json` layout
   (the migration table in the Breaking Changes section below lists every key that moved).
2. Delete `subswitch.config.json` and run on defaults — the proxy works out of the box
   once Codex auth is in place.

> **Warning — migrating the `codex` block wholesale:** The migration table's first row
> says `codex.*` moves to `providers.codex.*`. Copying the entire old `codex` block
> as-is carries the removed `codex.models` key along with it. The schema uses strict
> key checking, so `providers.codex.models` produces a second, less helpful error rather
> than the guided migration message above. Drop `models` from the block before copying.

### Breaking Changes

#### Non-default base URL hosts now refused by default

**`subswitch serve` now exits with an error** if `providers.codex.baseUrl`,
`providers.codex.oauthTokenUrl`, or `anthropic.baseUrl` points at a host other than
the provider's expected default (`chatgpt.com`, `auth.openai.com`, and
`api.anthropic.com` respectively), **unless the new opt-in key is set**.

Previously, a non-default host emitted a startup warning and the server started
anyway. A warning is easy to miss in a long `serve` session, and a hostile
`subswitch.config.json` in a cloned repository would silently forward the user's
subscription credentials and OAuth refresh token to an attacker-chosen host.

**If you were intentionally overriding a URL to route through a trusted proxy**, add
the opt-in key to your `subswitch.config.json`:

```json
{
  "providers": {
    "codex": {
      "baseUrl": "https://your-proxy.example.com/...",
      "oauthTokenUrl": "https://your-proxy.example.com/...",
      "allowInsecureBaseUrl": true
    }
  }
}
```

Or for the Anthropic leg:

```json
{
  "anthropic": {
    "baseUrl": "https://your-proxy.example.com/v1",
    "allowInsecureBaseUrl": true
  }
}
```

**Loopback addresses (`127.*`, `localhost`, `::1`) are always exempt** — the e2e
wire-recorder workflow (`http://127.0.0.1:4142`) continues to work without the opt-in.

`oauthTokenUrl` is also gated because it carries the long-lived OAuth refresh token —
more damaging to expose than the short-lived access token in `baseUrl`.

#### Config file format restructured

**This is a breaking change if you have an existing `subswitch.config.json`.** There
is no automatic migration and no compatibility shim. A compatibility shim was not
written because Zod's default behaviour strips unknown keys — a shim would have
silently reverted any custom settings the old keys held to their defaults rather than
carrying them forward, which is worse than a hard error. The change is enforced loudly
at load instead.

What moved and what was removed:

| Old key | New location |
|---------|-------------|
| `codex.*` (entire block) | `providers.codex.*` |
| `reasoningCache.*` (top-level) | `providers.codex.reasoningCache.*` |
| `limits.connectTimeoutMs` | `anthropic.connectTimeoutMs` |
| `limits.maxUpstreamSockets` | `anthropic.maxUpstreamSockets` |
| `limits.streamIdleTimeoutMs` | `anthropic.streamIdleTimeoutMs` and/or `providers.codex.streamIdleTimeoutMs` |
| `limits.requestTimeoutMs` | `providers.codex.requestTimeoutMs` |
| `limits.maxSseEventBytes` | `providers.codex.maxSseEventBytes` |
| `codex.models` | **Removed** — routing now follows the built-in model registry; use `providers.codex.aliases` for custom names |

> [As of 0.3.0, `anthropic.streamIdleTimeoutMs` was removed — migrate directly to
> `providers.codex.streamIdleTimeoutMs`.]

Two `subswitch init` flags were also removed:

| Old flag | Replacement |
|----------|-------------|
| `--codex-model <name>` | **Removed** — use `providers.codex.aliases` in config to map custom model names |
| `--codex-models <csv>` | **Removed** — use `providers.codex.aliases` in config to map custom model names |

An old config file is **rejected at load** with an error that names each key and its
replacement. This is intentional: Zod's default behaviour strips unknown keys, so
without the detection gate every custom setting would silently revert to defaults.

For the same reason, a `providers.<id>` block written under an id subswitch does not
ship — a typo like `providers.codexx`, or a provider from a future release — is also
**rejected at load**, naming the offending key and listing the known provider ids.
Such a block would otherwise be stripped by the schema and do nothing at all.

### Added

- **`providers.codex.allowInsecureBaseUrl`** (default `false`): opt-in that permits
  `providers.codex.baseUrl` or `providers.codex.oauthTokenUrl` to point at a
  non-default host. When the gate fires, the error message names the offending host,
  the config key, and this opt-in key.
- **`anthropic.allowInsecureBaseUrl`** (default `false`): same gate for the Anthropic
  passthrough leg.
- **`providers.codex.maxAggregateBytes`** (default `67108864`, 64 MiB): maximum total
  byte budget for a non-streaming Codex response. Responses that exceed this limit are
  rejected with a 502 rather than accumulating unbounded memory.
- **`codex_base_url_host_rejected`** log event (error level): emitted when the
  host-rejection gate fires for a Codex URL. Event name is a compile-time template
  literal over the `ProviderId` union — part of the log-injection barrier.
- **`anthropic_base_url_host_rejected`** log event (error level): emitted when the
  gate fires for the Anthropic leg.
- **Model family aliases**: `sol`, `terra`, and `luna` are now valid `model:` values
  in agent frontmatter. Each alias resolves to the highest-generation canonical id
  for that family (e.g. `sol` → `gpt-5.6-sol`). Resolution follows five rules in
  priority order: exact registry id, custom alias override, qualified `provider:name`,
  family (unique claimant), then unresolved (passes to Anthropic).
- **`subswitch models`**: new subcommand that prints the effective model registry and
  alias resolution table under the current config. `--json` emits a machine-readable
  document (see README §`subswitch models --json`) with an integer `schemaVersion`
  contract. `gen` is an integer tuple (`[5, 6]`) rather than a string (`"5.6"`)
  because string comparison sorts `"5.10"` before `"5.9"`. `preview` and `retired`
  are always-present booleans. Anthropic is listed with zero model rows — we
  prefix-match Claude names and cannot enumerate them; fabricating a list would be a
  lie consumers cache.
- **`providers.codex.aliases`** config key: free-form map of custom model name
  overrides. Aliases win over derived family aliases but never over exact registry ids.
  Neither key nor target may be an Anthropic model name; such a config is rejected at
  load because either side would route main-agent traffic to Codex.
- **`subswitch doctor`** per-provider diagnostics: doctor fans out to all configured
  providers, prints a per-provider ready banner on startup, and scans `.claude/agents/`
  and `~/.claude/agents/` for six finding kinds: `unresolvable`, `ambiguous`,
  `unknown_provider`, `retired`, `provider_unconfigured`, and `preview_only`.
  Anthropic-named subagents are skipped. Finding severity follows provider configuration
  — a provider the user never configured stays informational; only explicitly configured
  providers can fail the exit code.
- **`limits.maxConcurrentRequests`** (default: `32`): in-flight request ceiling. Requests
  above this limit receive an immediate 503. Protects against burst overload and makes
  resource usage predictable.
- **`providers.codex.requestTimeoutMs`**, **`providers.codex.streamIdleTimeoutMs`**,
  **`providers.codex.maxSseEventBytes`**: three per-Codex-leg timeout/size limits,
  split out from the old flat `limits.*` block.
- **`writeFrame` abort safety**: the SSE frame drain wait is now raced against the
  request abort signal, preventing a hang when the client disconnects mid-stream.
- **`/health` endpoint `providers[]`**: the health JSON now includes a `providers`
  array so monitoring scripts can check provider-level ready state without parsing
  server logs.
- **New modules**: `anthropic-wire-types.ts`, `anthropic-parse.ts`,
  `provider-transport.ts`, `provider-handler.ts`, `provider-auth.ts`,
  `provider-events.ts`, `models.ts`, `agent-scan.ts` — provider-neutral seams,
  the pure model registry, and the agent frontmatter scanner.

### Changed / Behavior

- **`codex.models` deleted**: the user-maintained model allowlist is gone. The compiled-in
  `MODEL_REGISTRY` is now the sole source of the routable set, built into a
  `RoutingTable` once at startup by `buildRoutingTable`. This is not a capability loss:
  every Codex route traces back to a model name the user wrote in agent frontmatter,
  and Codex auth is already a second gate. A `providers.codex.aliases` entry (rule 2)
  shadows a derived family alias but can never shadow an exact registry id (rule 1).
- **`subswitch init` no longer asks about model selection** and no longer writes a
  `codex.models` key to config. The routing decision belongs to the agent frontmatter.
- **`decideRoute` takes a typed `ModelResolution`** instead of a raw string. The router
  can no longer receive an unvalidated name via the deleted `?? model` fallback. The
  `Route` type is widened to four arms — `provider`, `anthropic`, `ambiguous`, and
  `unknown_provider` — handled by an exhaustive `switch` with a `never` default.
- **Log field `route`** now folds the canonical model id: `route=codex:messages:gpt-5.6-sol`.
  The closed `FIELD_KEYS` allow-list is unchanged; the model id rides inside the
  existing `route` value.
- **Per-provider ready banner**: startup now prints one line per provider with model
  count and target hostname, rather than a single Codex-only line.
- **Renames**: `codexStatusToAnthropicError` → `upstreamStatusToAnthropicError`;
  `isAnthropicModelName` → `isReservedAnthropicName`.
- **Resolved config is keyed by provider id**: the runtime `Config` now exposes
  `providers.<id>.*` instead of a top-level `codex` block, matching the on-disk shape.
  `anthropic` deliberately stays top-level — it is the privileged default leg, not a
  peer provider. Provider totality is now compile-enforced at every site (schemas,
  resolvers, accessors, alias records, handler table), replacing two comments that
  asked contributors to remember. The **on-disk format is unchanged** by this.
- **The provider handler is genuinely provider-neutral**: it receives its own config
  slice rather than the whole `Config`, takes a required `providerId` from the closed
  `ProviderId` union rather than an optional display name no caller ever set, and
  derives its log event names from that id. The Codex leg's output and log records are
  byte-identical — `codex_effort_applied` and friends are unchanged.
- **Log event tokens are sanitized** the same way field values already were (newlines
  stripped, whitespace/`=` quoted). The closed `FIELD_KEYS` allow-list is untouched;
  this is a different axis. Every event name is a compile-time string literal, so a
  config-supplied or request-supplied string cannot become an event name. All 19
  provider-scoped names — including the 7 auth events previously hardcoded as `codex_*`
  literals in `codex-auth.ts` — are derived from the `ProviderId` union via
  `providerEvents`.
- **Provider credentials are branded with the provider they belong to**: the auth seam
  is now `ProviderAuth<P>`/`ProviderCredential<P>`, and the handler's `providerId` and
  `auth` share one type parameter. Wiring one provider's credential into another
  provider's handler is a compile error at the wiring site rather than a subscription
  token sent to a third-party host. The seam carries auth headers only — protocol
  constants stay with the handler that owns the transport. Codex sends the same values,
  in the same positions.
- **The SSE parser is linear in stream length**: undelivered text is held as an array of
  segments and joined only on the chunk that completes an event, instead of being
  concatenated into one string per chunk. Frame boundaries are unchanged by construction
  and pinned by a golden captured from the previous parser — 16,269 two-way and 49,770
  three-way splits, every one asserted to reproduce the same frame sequence. 8 MiB in
  8 KiB chunks went from 570 ms to 15 ms. No correctness test can see this change in
  either direction, so `test/tools/sse-parser.bench.ts` is the artifact that guards it.
- **Family derivation has exactly one implementation**: `selectFamilyWinners` returns the
  per-provider partition and the collapsed per-family verdict in one pass, and the router
  and the display both read it. Previously each side derived "newest non-preview,
  non-retired wins" for itself.
- **`buildHeaders` outgoing header order**: credential headers (from `authHeaders`) now
  seed the outgoing object first; the six transport constants (`openai-beta`, `originator`,
  `session_id`, `accept`, `content-type`, `user-agent`) are appended after via a `put()`
  guard that silently skips any name the credential already owns, compared lowercased.
  This restores the auth-first ordering live-verified in the `b337a75` era and hedges
  against upstream fingerprinting changes. **The ordering change is precautionary — live
  tests against both the pre-fix build (transport constants first) and the post-fix build
  (credential headers first) returned HTTP 200 with identical response headers, SSE event
  sequence, and `usage`.** The substantive correctness fix — the shadowing guard — is
  listed under Fixed below.
- **Unresolvable 401 names the login command**: when a credential refresh succeeds but the
  upstream still responds 401, the client-visible error message is now suffixed with
  `` — run `codex login` ``. The command name is sourced from
  `providerConfigFor(config, "codex").loginCommand`; it is never synthesized from the
  provider id.

### Fixed

- **A Codex stream that ended with content blocks still open returned HTTP 200 with
  empty content, silently discarding text the upstream had produced.** The
  non-streaming aggregator materialises a content block only when it sees that block's
  `content_block_stop`, and the translator emitted `content_block_stop` only from
  `response.output_item.done`. Any stream that ended without a matching done event —
  `response.completed` with items still open, an item id or `output_index` that resolved
  to no block, or a mid-stream truncation, abort, or idle timeout after `message_start` —
  therefore produced a **200 whose `content` was empty**, with no error anywhere. The
  streaming path was unaffected and showed the correct text, which is why no streaming
  unit test and no streaming e2e could see it.
  The translator now reconciles blocks the upstream left open at the terminal event, and
  the same turn returns a **502 carrying an error frame** when its content cannot be
  recovered at all. Specifically:
  - Open blocks that received at least one delta are closed with a synthesised
    `content_block_stop`, emitted **in band, before `message_delta`/`message_stop`** — a
    streaming client that receives a `content_block_stop` after the terminal frame sees a
    corrupt stream. Open blocks that received zero deltas are discarded rather than
    appended as a spurious empty text block.
  - A delta that matched no block is a dropped delta. When no block received any content,
    the turn is unrecoverable and now yields an error frame instead of an empty 200; when
    other blocks did receive content, it degrades gracefully and the real content is
    returned.
  - A stream that opened but produced no recoverable content and no terminal lifecycle
    event now yields an error frame rather than a 200 with empty or null content.
  - A tool-use block whose accumulated arguments are non-empty but unparseable now returns
    502 instead of a 200 with `input: {}` — the client no longer acts on invented empty
    arguments. A genuinely empty argument string still yields `input: {}`, which is
    correct for a zero-argument call.
- **A credential that cannot be refreshed is no longer refreshed anyway**: the 401
  retry guard read `attempt === 0` while the retry budget was `refreshable ? 2 : 1`, so
  a static-credential provider spent a refresh its budget of one attempt did not allow
  and the client received a synthesised "authentication failed after refresh" instead of
  the upstream's own 401. The Codex leg sets `refreshable: true` and is unaffected — its
  request sequence and error text are unchanged.
- **Credential redaction in client-visible error messages**: `redactCredentials` is now
  applied inside `toAnthropicErrorBody` — the chokepoint both upstream-text relay paths
  funnel through (the handler's body peek and `codex-response.ts`'s SSE `response.failed`
  interpolation). Bearer tokens and JWTs are stripped before the text reaches the client.
- **Temp file writes use O_EXCL and are unlinked on failure**: `codex-auth.ts` and
  `src/init.ts` temp writes now both use `open(tmp, "wx", 0o600)` (O_EXCL) — files are
  created exclusively with `0o600` permissions and the temp is unlinked on any write
  failure, closing the predictable-temp-path and world-readable race conditions.
- **Case-variant header shadowing**: previously a credential that supplied a header name
  that matched a transport constant under a different case (e.g., `Content-Type` vs
  `content-type`) caused both to be emitted; undici comma-joins duplicate header names
  into a single malformed value. The `put()` guard compares names lowercased before
  writing, so exactly one value is emitted and the credential's version wins.

### Known limitations and deferred work

These items are deliberately deferred — they are real constraints that should be fixed
before adding a second production provider:

- **`PROVIDER_IDS[0]`-vs-declaring-provider and per-provider default-host checks are
  unfalsifiable with one provider id.** Both are correct by inspection and by an
  out-of-tree probe, but no in-suite test can distinguish them until a second id ships.
  The tests that touch these axes say so at the assertion site; do not read their green
  as coverage.
- **`e2e/capture/codex-recorder.ts` cannot capture SSE from the live backend**: its
  detection gates on `contentType.includes("text/event-stream")`, but the production
  `/responses` stream sends no `Content-Type` header at all, so the recorder silently
  degrades to pass-through mode and captures no events and no `usage`. It works correctly
  only against local fixture upstreams, which do set the header. A one-line
  `|| contentType === ""` relaxation fixes it. Anyone repeating the live-capture protocol
  with the checked-in recorder will get empty event captures and may wrongly conclude the
  stream is broken. ([#21](https://github.com/dean0x/subswitch/issues/21))
- **`e2e/README.md` parity-gaps table is derived from the wrong transport**: the
  six-row table was measured against HTTP analytics REST calls from `codex exec`, which
  routes AI inference over a WebSocket app-server transport — not the HTTP `/responses`
  endpoint that subswitch emulates. Applying any of the listed "Fix" entries would
  overwrite live-verified working header constants and break the Codex leg. The README
  flags this with a warning box next to the table.
- **No `Origin` / `Sec-Fetch-Site` check on `/v1/messages`**: a cross-origin
  `text/plain` POST from a page the user visits while the proxy is running can drive the
  proxy and consume Codex quota at the user's cost. CORS prevents the page from reading
  the response, and the server binds to loopback only, so there is no credential exposure
  or data exfiltration risk — but quota and cost abuse is possible. Pre-existing since
  0.1.0, not a regression from this release.
  ([#20](https://github.com/dean0x/subswitch/issues/20))
- **Kimi provider leg** is a separate branch, gated on a five-question live probe
  requiring a real subscription.

## [0.1.0] - 2026-07-24

### Added

- **Proxy core**: local subscription-routing proxy that splits Claude Code traffic
  by model name — requests whose `model` matches the `codex.models` list are
  translated and forwarded to the Codex backend; everything else is relayed to
  Anthropic verbatim.
- **`subswitch serve`**: starts the proxy on `127.0.0.1:4141` (configurable with
  `--port`); accepts `--verbose` / `--quiet` log-level overrides for the session.
- **`subswitch doctor`**: preflight health check that reports config, codex auth
  status, subswitch-running probe, and TLS reachability for both upstream hosts.
- **`subswitch init`**: interactive wizard (powered by `@clack/prompts`) that
  writes `subswitch.config.json` and wires `ANTHROPIC_BASE_URL` into the Claude
  Code settings file; supports `--yes` for non-interactive execution and `--dry-run`
  to preview the planned writes without touching the filesystem.
- **Codex leg**: full Anthropic Messages → OpenAI Responses translation including
  system prompts, tool calling, reasoning round-trip cache (bounded LRU), and
  effort-control forwarding (`output_config.effort` → `reasoning.effort`).
- **Codex OAuth**: reads `~/.codex/auth.json`, proactively refreshes access
  tokens, and retries once on a 401.
- **`subswitch.config.json`**: optional project-level config for port, log level,
  model list, reasoning cache limits, and upstream socket pool size.

### Changed / Behavior

- **`doctor` exits non-zero when any check fails** — exit code 0 means all
  checks passed; exit code 1 means at least one check failed. This makes
  `subswitch doctor` usable as a preflight gate in scripts and CI pipelines.
  (Note: do not invoke `doctor` bare under `set -e` in CI — in CI environments
  the live checks will always fail because the proxy is not running and codex
  auth is not configured. Use `subswitch --version` for a "binary resolves"
  smoke check instead.)
- **Strict per-command flag rejection** — a known flag passed to the wrong
  command (e.g. `doctor --verbose`) now produces a clean error and exits 1
  instead of being silently accepted or ignored.
- **`init` fails closed on non-TTY / CI** — running `subswitch init` without
  `--yes` in a non-interactive environment (no TTY, or `CI` env var set) exits 1
  immediately and writes no files. Use `--yes` to opt in to non-interactive mode
  with explicit intent. `--dry-run` is the only exception — it works in all
  contexts because it writes nothing.
- **Misapplied and unknown flags produce clean `subswitch:`-prefixed errors** —
  no stack traces; exit code 1 with a human-readable message and a pointer to
  `--help`.
