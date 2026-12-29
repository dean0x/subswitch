# Antigravity

## agy (per-turn route)

The `agy:` route uses your own unmodified Antigravity CLI from Claude Code.
**This route is experimental.** The route is on by default.
Read [agy terms and data](#agy-terms-and-data) before you use it.

1. Install the native Antigravity CLI with the installer of Antigravity. Use `agy` 1.6.1 or later.
2. Sign in to `agy` with the Antigravity CLI.

You need no `providers.agy` block and no Subswitch command.
`subswitch login agy` has no step to do. It prints one line and does not check your `agy` sign-in.
Subswitch does not start unverified layouts.
For now, the route needs the installer of Antigravity, because it does not accept the start script of the Homebrew cask `antigravity-cli`.
With no `providers.agy.binaryPath`, Subswitch looks for `agy` on the `PATH` of the relay.
Then it looks in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, in this order.
The login service does not use the `PATH` of your shell.
If Subswitch cannot find `agy`, set `providers.agy.binaryPath` to its absolute path and [restart the relay](../configuration.md#apply-a-setting-that-needs-a-restart).

A local program, or an agent file or settings file in a cloned repository, can start `agy` with your sign-in.
The request text then goes to Google.
With no `providers.agy` block, text `subswitch doctor` lists the pins that it finds in `.claude/agents`.
It does not check settings files. Check them yourself.
With no block, `doctor` looks only at the `agy` installation. It starts no `agy` process, and the `agy auth:` row does not change the exit code.
To check the version and the local start requirements with `doctor`, set `providers.agy.enabled` to `true`.
To pin the program that runs, set `providers.agy.binaryPath` to its absolute path.
A project config file cannot set `providers.agy`.

Run `subswitch doctor` with the same Node install as the relay.
If it reports `hook_path_unsafe`, check the paths to Node, Subswitch and the private state folder.
Spaces in these paths can prevent startup.
You or root must own `agy`, Node, Subswitch and the folders above them. Other users must not have write access.
On Linux, your private group can have write access. See [Program write access](../../SECURITY.md#program-write-access).
Node from Homebrew works, and so does Subswitch in the global npm folder of Homebrew, such as `/opt/homebrew/lib/node_modules`.
Homebrew must have its standard location and folder permissions.
Another admin user of the same Mac can replace these programs. See [Homebrew programs](../../SECURITY.md#homebrew-programs).
If `agy` reports the ACP sign-in error during a turn, the route returns `agy_not_signed_in`.
If `agy` reports the failure in another form, the route can return `agy_error` instead.
To turn the route off, set `providers.agy.enabled` to `false`. If you only remove `providers.agy`, the route stays on.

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
| B: Built-ins without a permission request, such as web search, image generation and subagents | Private deny hook | Stop on the first tool outside the bridge | Three live refusals of a web search (`agy` 1.6.2 and 1.6.4). No live refusal of the other tools | `unknown` |
| C: Built-ins that user rules permit | Private deny hook | Stop on the first tool outside the bridge | No live case planned | `unknown` |
| D: Workspace reads and writes | Read-only workspace for writes; private deny hook | Stop on the first tool outside the bridge | The planned start check does not test a read or write refusal | `unknown` |
| E: Tools of user MCP servers | Reject once; private deny hook | Stop on the first tool outside the bridge or on a rejected request | No live case planned | `unknown` |
| F: Relay bridge tools | Current tool set; bounded input; one-time approval for a verified call | A new hook record per call; one answer per held call | Live Read calls, one after the other, each with its hook record (`agy` 1.6.2 and 1.6.4). No live calls at the same time | `unknown` |
| G: Client-side ACP methods | No client capability; method refusal | No client method dispatch | A local refusal does not prove that `agy` refused a tool | `unknown` |

**The live check passed as a whole on 2026-12-26** with `agy` 1.6.4 on macOS. Three earlier checks (`agy` 1.6.2, 2026-12-22) did not pass as a whole.
All four runs passed:

- **Blocked web search:** the hook ran, `agy` refused the search, and `agy` did not report that the search ran.
  Claude Code sent the failed request a second time, got the same error and showed it.
- **Text:** a fixed reply with its usage record and a clean exit.
- **Cancel:** a cancel and a follow-up reply.
- **Reads:** two Read calls of Claude Code with their results, each with its hook record.

The pass applies to this `agy` version, account and Mac. It does not prove these cases:

- a user who is not signed in to `agy`
- the other built-in tools of `agy`
- the tools of your own MCP servers
- two tool calls at the same time. `agy` sent the two Read calls one after the other
- a start with no `providers.agy` block, because the check writes its own block
- a tool search in Claude Code during an `agy` conversation

Tests with a simulated `agy` cover a start with no block and two tool calls at the same time.
One refused tool does not prove a whole class, so the table keeps `unknown` for each class.

The message order in the tests follows recorded `agy` 1.5.21 sessions and those checks.
The hook format comes from the [Antigravity hooks docs](https://antigravity.google/docs/hooks).
Subswitch follows these docs as of 2026-12-21. On `agy` 1.6.2 and 1.6.4 the hook ran, its refusal had effect, and it permitted the Read calls.
Subswitch accepts a bridge call by its own name or as `call_mcp_tool` with the bridge and the tool in its input. The live check read the refusal and the usage of `agy` 1.6.2 and 1.6.4. It does not record which of the two forms `agy` used. The `agy` sign-in error shape still needs live evidence.

### agy config keys and limits

| Key or fixed limit | Default | Maximum | Effect |
| --- | --- | --- | --- |
| `providers.agy` | absent | none | Optional settings in the user or explicit config. Without it, the route is on. |
| `providers.agy.enabled` | unset | none | `false` turns the route off. |
| `providers.agy.binaryPath` | `agy` on `PATH` or in an install folder | none | An absolute path to the native executable. Subswitch then checks only this path. An unverified install gets a fixed reply. |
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
