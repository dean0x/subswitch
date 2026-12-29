# Grok Build

The Grok route serves Grok models to Claude Code through Grok Build, the `grok` program of xAI.
Its model names start with `grok:`. Bare `grok` selects this route too.

## Set up Grok Build

Use this route from Claude Code. The route is on when the `grok` program is installed. You do not need a config block.
It needs your Grok sign-in.

**All rows of the live check of this route have passed, in two checks on different commits.** Both checks ran on 2026-12-29 with Grok 2.0.25 on macOS. See [what the checks did and did not show](#grok-build-tool-calls-and-chats).

1. Install Grok Build, version 2.0.25 or later in major version 2.
   Subswitch accepts the Homebrew cask `grok-build`. The formula `grok` is a different tool.
2. Start `grok` in your terminal and sign in there.
3. Run `subswitch doctor`. It looks for the program. It does not check your Grok sign-in.
4. Set the model of a Claude Code subagent to `grok:grok`.

Subswitch has no Grok sign-in command, and it does not read or renew your Grok sign-in.
`subswitch login grok` prints one line that tells you where to sign in.
If Subswitch cannot find Grok, the request gets HTTP 503. If you are not signed in, it gets HTTP 401.
Each error says what to do. Some start errors require a 30 s wait before you retry.

With no `providers.grok.binaryPath`, Subswitch looks for `grok` on the `PATH` of the relay.
Then it looks in `~/.local/bin`, `~/.grok/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, in this order.
The login service does not use the `PATH` of your shell.
If Subswitch cannot find Grok, set `providers.grok.binaryPath` to its absolute path.
Then [stop the relay and start it again](../configuration.md#apply-a-setting-that-needs-a-restart).
You or root must own the program and each folder above it. Other users must not have write access.
On Linux, your private group can have write access.
See [Program write access](../../SECURITY.md#program-write-access).
Subswitch does not accept a `grok` that it finds on the `PATH` inside a git repository.
The Homebrew folders, `~/.local/bin` and `~/.grok/bin` are exceptions.
Another admin user of the same Mac can replace Grok Build from Homebrew. See [Homebrew programs](../../SECURITY.md#homebrew-programs).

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
After Grok first starts, a change of another `providers.grok` setting needs a [stop and a start of the relay](../configuration.md#apply-a-setting-that-needs-a-restart).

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
The relay selects the model in Grok before the first prompt. If Grok refuses it, names a different model or has a model list without it, the request gets HTTP 409.
Grok can accept a model and not name it. The log shows this as `grok_model_accepted`.
`subswitch models` lists the three names when the route is on. It does not know what your account offers.
The route ignores `output_config.effort`.
Bare `grok` also selects `grok:grok-4.7`, unless one of your aliases has the name `grok`.
A bare version name, such as `grok-4.7`, goes to Anthropic.
Do not use a `grok:` name as a redirect target or a fallback.

### Grok Build tool calls and chats

Claude Code runs its own tools with its own permissions.
Subswitch refuses the tools of Grok itself. Only its tool lookup runs.
The web, image and subagent tools of Grok do not run.
Before each start, Subswitch tests its tool guard. If the test fails, Grok does not start.
The guard needs `/bin/sh`, `/usr/bin/curl` and `/usr/bin/grep`.
If Grok does not load the guard, the relay does not send your message. Your organization can turn off Grok hooks.
The relay stops the chat if an own tool completes or stays open at the end of a prompt.
It does the same if Grok drops a tool call, exits or gives its place while an own tool is open.
A tool search that adds a tool also starts no new chat then.
It also stops the chat if an own tool fails after it began and the guard has no request to match.
Subswitch refuses a tool call with a `file` or `tool_input_file` key in its input.
It also refuses a call with an input that Grok shortens for its hook.
Subswitch did not test the connectors of a Grok account.

**Live check.** On 2026-12-29, two checks went through the relay with Grok 2.0.25 on macOS.
The first used `grok-4.6` and commit `c6da2dee`. Read, edit and command calls of Claude Code, a large tool result and a second chat passed.
Two rows failed: a message that starts with `/`, and a tool call of more than 5 minutes.
The second used `grok-4.7` and commit `6ef0ea70`, after the repair of both. The two rows passed.
Grok tried 6 of its own tools in these checks, and the hook refused each one.
No check covered `grok-4.5` or another operating system.

Grok runs a prompt that starts with `/` as its own command, and the model does not see it.
Before each later message of a chat, Subswitch puts one line, so your text stays text.
On 2026-12-29, a live check passed with a first and a later message that start with `/`.

Each chat has its own Grok process.
Plan for one tool call at a time, so a task with many calls takes longer.
The tool lookup and Grok's own instructions use input tokens.
After Claude Code replaces the history with a summary, Subswitch starts a new Grok chat.
If a new relay takes over during a Grok turn, tool calls can fail even if you get a reply.
If this occurs, send the message again.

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

The private folder of a chat is `<stateDir>/grok/<port>/<uuid>`.
Subswitch removes it after the chat and its process group end.
If the group does not end in time, or the relay stops by force, the folder can stay.
On the next Grok start on the same port, Subswitch checks old chat folders. It can remove a folder once its old process group ends.
`<stateDir>` is `~/.cache/subswitch` by default, or `subswitch` under an absolute `XDG_CACHE_HOME`.
It must not be in a git repository.

Each recorded prompt adds a line to `<stateDir>/grok-usage/<port>/grok-usage.jsonl`.
A line holds the model, token counts and the outcome. It holds no conversation text.

### Grok Build config keys and limits

At a limit, a new chat can take the place of the chat with the longest wait for a tool result (2 minutes minimum).
That chat starts again with its full history when its tool results arrive, which costs tokens.
If no place is free, the relay returns the busy reply: HTTP 503 with a wait time of 15 s.
Nothing ran for that request, so Claude Code can send it again by itself. Claude Code sets the number of tries.

While a tool call waits for its result, Subswitch sends Grok a sign of life every 15 s.
Grok can still close a long call. Then the Grok chat stops, and Claude Code goes on with the tool.
When the result arrives, a new chat starts with the full history and that result, which costs tokens.
Subswitch does not run the tool again. `holdTimeoutMs` and `requestTimeoutMs` still limit that result.
The message limit also counts the time before the call. So only a call in the first 5 minutes of a message can wait for the full 55 minutes.
On 2026-12-29, a live check lost a call after about 5 minutes. After the repair, a tool call of about 10 minutes stayed open, and its result arrived whole.
Tests with a simulated program cover the new chat. No live check has covered the new chat or a wait near 55 minutes.

| Key or fixed limit | Default | Maximum | Effect |
| --- | --- | --- | --- |
| `providers.grok.enabled` | unset | none | Only `false` turns the route off. |
| `providers.grok.binaryPath` | `grok` on `PATH` or in an install folder | none | Set an absolute path to the program. Subswitch then checks only this path. |
| `providers.grok.startTimeoutMs` | `30000` | `120000` | Stop the start at the time limit. |
| `providers.grok.requestTimeoutMs` | `3600000` | `3600000` | Limit the whole message, with tool calls and permission prompts. |
| `providers.grok.streamIdleTimeoutMs` | `300000` | `900000` | End the turn after this much silence. |
| `providers.grok.holdTimeoutMs` | `3300000` | `3300000` | End the conversation if a tool result does not arrive in time. A permission prompt counts. |
| `providers.grok.conversationIdleMs` | `900000` | `3600000` | Expire an idle conversation. |
| `providers.grok.maxLiveProcesses` | `8` | `16` | At the limit, close an idle process or let an eligible chat give its place. Otherwise return the busy reply. |
| `providers.grok.maxActivePrompts` | `8` | `16` | At the limit, let an eligible chat give its place or return the busy reply. |
| `providers.grok.maxConversations` | `32` | `256` | Refuse a new conversation at the limit. |
| `providers.grok.maxHeldCalls` | `16` | `64` | End the turn at excess simultaneous calls. |
| `providers.grok.toolCallWindowMs` | `150` | `2000` | Collect related tool calls within this time. |
| `providers.grok.maxPromptBytes` | `4194304` | `16777216` | Refuse a prompt over the byte limit. |
| `providers.grok.maxRunOutputTokens` | `32000` | `128000` | Limit reply text by byte count. The request's `max_tokens` can lower the limit. |
| Tool calls in one message | 256 | fixed | End the conversation at the limit. |
| Tool input | 256 KiB | fixed | Refuse an input over the limit. |
| Tool result | 1 MiB | fixed | Refuse a result at or above the limit. |
| Start retry delay | 30 s | fixed | If the relay keeps a start error, return it again until the delay ends. |

## If you used Composer or the Cursor CLI

Subswitch no longer has a route through the Cursor CLI, and Composer goes away.
If you have only the Cursor CLI, install Grok Build and sign in. See [Set up Grok Build](#set-up-grok-build).

Run `subswitch doctor` from your project folder.
It checks the `model:` line in agent files under `.claude/agents` and `~/.claude/agents`.
If it finds a removed model name, it shows the file and model name and exits with code 1.

Doctor does not check Claude Code settings.
Look for `composer` and `cursor:` model names in `~/.claude/settings.json`, `.claude/settings.json` and `.claude/settings.local.json`.
Replace removed names with a model name such as `grok:grok`.

- A saved Grok name still works. Bare `grok` selects Grok Build unless you have an alias named `grok`.
  After `cursor:`, use `grok` or a version such as `grok-4.7`. The old `cursor-` prefix is optional.
  The name can have an optional effort suffix (`-low`, `-medium`, `-high` or `-xhigh`) and an optional final `-fast`.
  Its effort level and `-fast` have no effect. Examples are `cursor:grok`, `cursor:grok-4.7-high` and `cursor:cursor-grok-4.6-low-fast`.
- Composer and each other name of the removed route get HTTP 400. These are bare `composer` and the other `cursor:` names.
  Subswitch starts nothing and sends nothing to Anthropic. The message is:
  "This name belongs to a route that was removed. Subswitch has only Grok models here. Select `grok:grok`."
- `providers.cursor.enabled: false` has no effect. To turn the Grok route off, set `providers.grok.enabled` to `false`.
- An old `providers.cursor` block still loads and does nothing. Its aliases have no effect. You can delete it.
  A project config file still cannot set it.
- An alias whose name starts with `grok:` does not work any more. Rename it.
- A saved redirect to a removed route loads and does nothing.
- A saved `authFallbacks` entry for bare `grok` or a saved Grok name has no effect.
  The relay drops it and logs the reason `source_not_allowed`.
- `subswitch models --json` has no `cursor` field.
- The old state folders stay on the disk. They are `<stateDir>/cursor`, `<stateDir>/cursor-config`,
  `<stateDir>/cursor-cwd` and `<stateDir>/cursor-usage`. Stop the old relay first. You can delete them.
  The Cursor CLI can also keep chat data and MCP approvals under your home folder. Subswitch does not remove them.

`<stateDir>` is in [Grok Build data and local files](#grok-build-data-and-local-files).
