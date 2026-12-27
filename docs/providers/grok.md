# Grok and Composer

Grok models have a route through Grok Build, the `grok` program of xAI. Its model names start with `grok:`.
An older route serves the short names `grok` and `composer`. This page describes Grok Build first.

## Grok Build

**No live check of this route through the relay has run yet.**
A small check with Grok 2.0.25 tested the program itself, with its hooks and its tool reports.
Tests with a simulated program cover the route.

Use this route from Claude Code. The route is on when the `grok` program is installed. You do not need a config block.
It needs your Grok sign-in.

1. Install Grok Build, version 2.0.25 or later in major version 2.
   Subswitch accepts the Homebrew cask `grok-build`. The formula `grok` is a different tool.
2. Start `grok` in your terminal and sign in there.
3. Run `subswitch doctor`. It looks for the program. It does not check your Grok sign-in.
4. Set the model of a Claude Code subagent to `grok:grok`.

Subswitch has no Grok sign-in command, and it does not read or renew your Grok sign-in.
`subswitch login grok` prints one line that tells you where to sign in.
If Subswitch cannot find Grok, the request gets HTTP 503. If you are not signed in, it gets HTTP 401.
Each error says what to do. After a failed start, wait 30 s before you retry.

With no `providers.grok.binaryPath`, Subswitch looks for `grok` on the `PATH` of the relay.
Then it looks in `~/.local/bin` and `~/.grok/bin`, in this order.
The macOS login service does not use the `PATH` of your shell. For a Homebrew install with the service,
set `providers.grok.binaryPath` to the absolute path of the program and restart the relay.
You or root must own the program and each folder above it. Other users must not have write access.
On Linux, your private group can have write access.
See [Program write access](../../SECURITY.md#program-write-access).
Subswitch does not accept a `grok` that it finds on the `PATH` inside a git repository.
The Homebrew folders and the two install folders above are exceptions.

A project config file cannot set `providers.grok`. See [Grok Build sign-in](../../SECURITY.md#grok-build-sign-in).

A `providers.grok` block only changes settings. With an empty block, `{ "providers": { "grok": {} } }`,
`subswitch doctor` also checks the version of the program and fails if a check fails.
Put the block in your user config or the file that `SUBSWITCH_CONFIG` names.

To turn the route off, set `providers.grok.enabled` to `false`.

```json
{ "providers": { "grok": { "enabled": false } } }
```

A request for a `grok:` name then gets HTTP 400, and Subswitch starts nothing.
At a reload, this setting stops the Grok processes at once.
If you only remove the `providers.grok` block, the route stays on.
The relay applies a change of `enabled` at the next [config check](../configuration.md#reload-the-config).
After Grok first starts, a change of another `providers.grok` setting needs a relay restart.

After an update, stop the old relay and start it again before you use Grok.
An old relay can refuse the new config or send a `grok:` request to Anthropic.

### Grok Build models

| Model name | Grok model |
| --- | --- |
| `grok:grok-4.7` | Grok 4.7 |
| `grok:grok-4.6` | Grok 4.6 |
| `grok:grok-4.5` | Grok 4.5 |

`grok:grok` selects `grok:grok-4.7`.
You can also request another ID that starts with `grok-` and a digit.
The relay confirms each model with Grok before the first prompt. If Grok does not confirm it, the request gets HTTP 409.
`subswitch models` lists the three names when the route is on. It does not know what your account offers.
The route ignores `output_config.effort`.
Bare `grok` selects the older route, and a bare version such as `grok-4.7` goes to Anthropic.
Do not use a `grok:` name as a redirect target or a fallback.

### Grok Build tool calls and chats

Claude Code runs its own tools with its own permissions.
Subswitch refuses the tools of Grok itself. Only its tool lookup runs.
The web, image and subagent tools of Grok do not run.
Before each start, Subswitch tests its tool guard. If the test fails, Grok does not start.
The guard needs `/bin/sh`, `/usr/bin/curl` and `/usr/bin/grep`.
If Grok does not load the guard, the relay does not send your message. Your organization can turn off Grok hooks.
If a call of a tool of Grok itself does not fail, the relay stops the chat.
Subswitch refuses a tool call with a `file` or `tool_input_file` key in its input.
It also refuses a call with an input that Grok shortens for its hook.
Subswitch did not test the connectors of a Grok account.

Each chat has its own Grok process.
Plan for one tool call at a time, so a task with many calls takes longer.
The tool lookup and Grok's own instructions use input tokens.
After Claude Code replaces the history with a summary, Subswitch starts a new Grok chat.

The route refuses images, documents, stop sequences and forced tool choices with HTTP 400.
A tool result must be smaller than 1 MiB.

### Grok Build data and local files

The full Claude Code request text, `CLAUDE.md` files, tool descriptions and tool results go to xAI through your Grok program.
Tool results can contain the contents of your files. The terms and data policies of xAI apply.
Any local process that can reach the relay can use the route when it is on.

- Your own Grok settings and hooks load.
- Grok keeps its chats in `~/.grok/sessions`. Subswitch does not remove them.
- Subswitch does not use `GROK_HOME`. If you keep your sign-in there, Grok looks signed out.
- Subswitch cannot see your Grok balance, or if Grok changes to paid use.

The private folder of a chat is `<stateDir>/grok/<port>/<uuid>`. Subswitch removes it when the chat ends.
After a forced stop of the relay, the next Grok start on the same port stops an old process and removes its folder.
`<stateDir>` is `~/.cache/subswitch` by default, or `subswitch` under an absolute `XDG_CACHE_HOME`.
It must not be in a git repository.

Each recorded prompt adds a line to `<stateDir>/grok-usage/<port>/grok-usage.jsonl`.
A line holds the model, token counts and the outcome. It holds no conversation text.

### Grok Build config keys and limits

| Key or fixed limit | Default | Maximum | Effect |
| --- | --- | --- | --- |
| `providers.grok.enabled` | unset | none | Only `false` turns the route off. |
| `providers.grok.binaryPath` | `grok` on `PATH` or in an install folder | none | Set an absolute path to the program. Subswitch then checks only this path. |
| `providers.grok.startTimeoutMs` | `30000` | `120000` | Stop the start at the time limit. |
| `providers.grok.requestTimeoutMs` | `3600000` | `3600000` | Limit the whole message, with tool calls and permission prompts. |
| `providers.grok.streamIdleTimeoutMs` | `300000` | `900000` | End the turn after this much silence. |
| `providers.grok.holdTimeoutMs` | `1800000` | `1800000` | End the conversation if a tool result does not arrive in time. A permission prompt counts. |
| `providers.grok.conversationIdleMs` | `900000` | `3600000` | Expire an idle conversation. |
| `providers.grok.maxLiveProcesses` | `8` | `16` | Close an idle process or refuse a new one at the limit. |
| `providers.grok.maxActivePrompts` | `8` | `16` | Refuse a new prompt at the limit. |
| `providers.grok.maxConversations` | `32` | `256` | Refuse a new conversation at the limit. |
| `providers.grok.maxHeldCalls` | `16` | `64` | End the turn at excess simultaneous calls. |
| `providers.grok.toolCallWindowMs` | `150` | `2000` | Collect related tool calls within this time. |
| `providers.grok.maxPromptBytes` | `4194304` | `16777216` | Refuse a prompt over the byte limit. |
| `providers.grok.maxRunOutputTokens` | `32000` | `128000` | Limit reply text by byte count. The request's `max_tokens` can lower the limit. |
| Tool calls in one message | 256 | fixed | End the conversation at the limit. |
| Tool input | 256 KiB | fixed | Refuse an input over the limit. |
| Tool result | 1 MiB | fixed | Refuse a result at or above the limit. |
| Start retry delay | 30 s | fixed | Return the start error again if a new start is due before the delay ends. |

## Cursor (CLI)

> **Cursor uses auto mode without a config block.** Cursor requires a verified sign-in before it sends a prompt.
> Set `providers.cursor.enabled: false` to turn Cursor off. Cursor never falls back to Anthropic.
> If a body exceeds `limits.maxBufferedBodyBytes` and `model` is not its first field,
> SubSwitch streams the body to Anthropic unmodified.

Only macOS Cursor CLI sign-in has
live evidence. See the [Cursor live check](../../e2e/gates/README.md#cursor-live-check)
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
   If the relay is already on, it can apply this change at the next [config check](../configuration.md#reload-the-config).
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
another CLI ID, start a fresh chat. See [Restart a relay](../cli.md#restart-a-relay) for tool results after a restart.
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
The [config reference](../configuration.md#config-reference) lists every key. Cursor does not use a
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
than the relay user or root. It also refuses a folder without the sticky bit if other users
can write to it. On Linux, your private group can have write access.
See [Program write access](../../SECURITY.md#program-write-access).
This limit does not affect the standard Cursor CLI install.

### Cursor limits

- The base owner live check has three steps: `plain_stream`, `tool_round_trip`, and `paid_refusal`.
  In both modes, `paid_refusal` tests an unknown model and permits no Cursor CLI start.
  `START_CAPS` permits three runs, three status checks, three `mcp list` starts, and two `mcp enable` starts.
- The separate [`--paid-grok` mode](../../e2e/gates/README.md#paid-mode---paid-grok) requires its own consent phrase.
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
