# Devin

## Devin (per-conversation route)

**This route is experimental.** A change in the Devin CLI can stop a chat at any time.
Use this route from Claude Code. The route is on by default.
Read [Devin terms and data](#devin-terms-and-data) before you use it.

1. Install the [native Devin CLI](https://docs.devin.ai/cli) with curl or Homebrew (`brew install --cask devin-cli`). Use Devin CLI 3000.17.27 or later.
2. Sign in with `devin auth login`. If you install the CLI or sign in after a failed start, wait 30 s before you retry.

You need no `providers.devin` block and no Subswitch command.
`subswitch login devin` has no step to do. It prints one line and does not check the Devin sign-in.
If Subswitch cannot find the CLI, the request gets HTTP 503. If you are not signed in, it gets HTTP 401.
Each error says what to do.

With no `providers.devin.binaryPath`, Subswitch looks for `devin` on the `PATH` of the relay.
Then it looks in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, in this order.
The login service does not use the `PATH` of your shell.
If Subswitch cannot find the CLI, set `providers.devin.binaryPath` to its absolute path and [restart the relay](../configuration.md#apply-a-setting-that-needs-a-restart).
You or root must own the CLI and the folders above it. Other users must not have write access.
On Linux, your private group can have write access. See [Program write access](../../SECURITY.md#program-write-access).

A local program, or an agent file or settings file in a cloned repository, can start Devin with your sign-in.
The request text then goes to Cognition.
With no `providers.devin` block, text `subswitch doctor` lists the pins that it finds in `.claude/agents`.
It does not check settings files. Check them yourself.
With no block, `doctor` looks only at the CLI installation. It starts no Devin process, and the `devin auth:` row does not change the exit code.
To check the version and the sign-in with `doctor`, set `providers.devin.enabled` to `true`.
To pin the program that runs, set `providers.devin.binaryPath` to its absolute path.
Your user config can hold the Devin settings in any folder, also when `SUBSWITCH_CONFIG` selects it.
A project config file cannot set `providers.devin`. See [Devin CLI sign-in](../../SECURITY.md#devin-cli-sign-in).

After an update, stop the old relay and start it again before you use Devin.
For the login service, use the [service restart command](../cli.md#macos-login-service).
An old relay can refuse the new config or send a `devin:` request to Anthropic.

Another admin user of the same Mac can replace the Devin CLI from Homebrew. See [Homebrew programs](../../SECURITY.md#homebrew-programs).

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
Only the CLI uses your Devin sign-in. See [local effects](../../SECURITY.md#devin-cli-sign-in).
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
The start checks took about 1.0 to 1.2 s to open a session, with [about 6 MB of downloads](../../SECURITY.md#devin-cli-sign-in) for each new private folder.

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
A chat stops if its session mode changes. See the [controls and their limits](../../SECURITY.md#devin-cli-sign-in).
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
See the [Devin live check](../../e2e/gates/README.md#devin-live-check).

To turn the route off, set `providers.devin.enabled` to `false`. If you only remove `providers.devin`, the route stays on.
See [Devin config keys and limits](#devin-config-keys-and-limits).

### Devin usage records

Each recorded prompt adds a line to `<stateDir>/devin-usage/<port>/devin-usage.jsonl`. See the [state folder location](grok.md#grok-build-data-and-local-files).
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

### Devin config keys and limits

| Key or fixed limit | Default | Maximum | Effect |
| --- | --- | --- | --- |
| `providers.devin.enabled` | unset | none | Only `false` turns the route off. |
| `providers.devin.binaryPath` | `devin` on `PATH` or in an install folder | none | Set an absolute path to the native CLI. Subswitch then checks only this path. |
| `providers.devin.aliases` | `{}` | none | Map aliases to CLI model IDs. Omit `devin:` from the keys and values. |
| `providers.devin.termsNotice` | unset | 200 characters | Subswitch accepts it and does not use it. |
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
