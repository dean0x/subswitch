# Compatibility verification

Claude Code can route requests to OpenAI/Codex.

## Historical gate and prototype results

The reverse prototype passed native v2 tool round trips and follow-ups before production routing was in place.

The later [Pi/Hermes source comparison and implementation inventory](provider-research.md)
narrows the direct Claude 429 to a tested dependency on the native system identity
preamble. A reproducible reduction test is available with
`node --import tsx e2e/gates/claude-system-control.ts`. Its exit 0 means the rejection
was reproduced, not that reverse integration passed.

## Native Claude Code checks

```sh
npm run probe:native-claude
npm run probe:native-claude -- --openai
```

This passes the user's existing subscription token to the unmodified native CLI
through its supported token environment variable. A temporary Claude configuration,
working directory, and separate SubSwitch proxy isolate the run. A Sonnet parent
delegates to a Sonnet role whose only tool is `Read`. The child reads an unpredictable
value from a temporary file and returns it through a real tool-result continuation.
Only `Agent` and `Read` are enabled. Hooks, inherited settings, slash commands, and
MCP configuration are excluded; managed policies still apply. Credentials are not
written into project files or shared stores, and no new login is performed.

`--openai` assigns the native Claude child to `sol` (currently `gpt-6.2-sol`).
This tests the existing Claude Code → OpenAI translator. It reads the existing Codex access token
into a restricted temporary auth file outside the working directory, omits the
real refresh token, and disables refresh against a local endpoint. Shared Codex
credentials cannot be rotated by this test. Both providers use explicitly selected
subscription authentication. The child must perform Read and complete a tool-result
continuation through the translating handler.

The runners close stdin, bound runtime/output, and own their process groups.
Timeouts remain failures even if a wrapper exits zero after SIGTERM. Cleanup targets
only that run's processes and files. Reports contain allowlisted counts, statuses,
and booleans; they never emit native stdout/stderr, tool output, prompts, credentials,
signatures, or raw metadata.

## Codex model check

```sh
npm run probe:codex-models -- --dry-run --evidence-root <absolute private folder>
npm run probe:codex-models -- --live --evidence-root <absolute private folder>
```

Use an existing private folder with a physical path. Dry mode uses fabricated sign-in data and a fake Codex reply.
It does not contact a provider. A dry pass does not establish live model support.

Live mode requires a terminal on stdin and stdout. It refuses under CI.
Type the exact phrase for each stage. A skipped or incorrect phrase stops that stage before it makes a request.
The check uses the Codex CLI sign-in file. It does not refresh or change that file.
It uses a separate loopback proxy. It does not start Claude Code or use your Subswitch configuration.

- Stage 1 uses the default relay user agent, `codex_cli_rs/0.177.3`. It checks Terra 6.1 with two tool turns. It sends one status request each to Astra 6.3 and Terra 5.6.
- Stage 2 requires a confirmed Terra refusal from stage 1 of the same process. The refusal binds a version above the default.
  The check sends no Sol request until Terra passes both turns. Stage 2 cannot resume from a report.
- Each stage permits at most four Codex requests. One sequence permits at most seven, with no retries or refreshes.
  Each upstream reply has a local 256 KiB byte limit and a 60 second time limit. Each stage has a five minute deadline.
  These limits do not set a provider output token limit.
- The check accepts only the declared `Read` call. It returns a fabricated fixture and never reads the path from the call.
  A pass requires a complete upstream event and a complete translated result.
- Each stage writes a new private `codex-models-<variant>-*/report.json` file. It does not overwrite an earlier report.
  The report lists counts, reply status, content type, outcomes, failure codes and the next action.
  The check reads the stream if the header is absent or lists `text/event-stream`. It ignores case and parameters.
  `contentType` records `text/event-stream` if present. Otherwise, it records the first valid media type or `other` for an unknown type.
  It records `missing` for an absent header, `invalid` for a value with no media type, or `null` if no reply arrives.
  `contentTypeRaw` preserves case and spaces for known media types with an optional UTF-8 charset.
  It records `unprintable` for nonprintable text, `over_limit` for printable text above 100 characters, and `other` for unknown text.
  It records `missing` for an absent header and `null` if no reply arrives.
  The report contains no other reply headers or body text.

If the result is inconclusive, keep the report and stop. Do not repeat the live run to replace evidence.

## Kimi live check

```sh
npm run probe:kimi -- --dry-run --evidence-root <absolute private folder>
npm run probe:kimi -- --live --evidence-root <absolute private folder>
npm run probe:kimi -- --live --model k3.1-pro --evidence-root <absolute private folder>
```

Use `--model` in either mode. The accepted IDs are `kimi-for-coding` (default), `k3.1-pro`, and `k3.1-pro-highspeed`.
The default uses the original phrase. For either other model, replace `<model>` with its exact ID in this phrase:

> start the Kimi live check on <model>: 18 Kimi attempts, 8 Claude requests, 1 refresh, 1 MiB and 180 s per reply, 15 min session

The local byte and time limits apply to Kimi and Claude replies in both modes.

Run the check from the repository root. For live mode, set `SUBSWITCH_CONFIG` to a scratch file.
Put a free port in that file, for example `{"port":4199}`. The relay stays up on its own port.

The check refuses to start if either the scratch file or the default user config has a `providers.kimi` block.
The check starts a capped SubSwitch proxy with the Kimi opt-in block only in its own configuration.
This block belongs to the check. The normal relay uses the global Kimi sign-in in auto mode.
The proxy reserves a cap before each upstream request: 18 Kimi requests, 4608 requested Kimi tokens, 256
output tokens per request, 8 Claude requests, 1 sign-in renewal, 32 loopback calls and
4 MiB per body. Hosts are fixed. The check never sets the Claude Code base URL or
sign-in variables.

1. The probe layer sends six plain HTTP requests to the proxy: a stream, a JSON reply, a
   tool call, a tool result, `count_tokens` and a cancelled stream.
2. The live check waits 75 s. Then it publishes the action control file and prints the
   `subswitch run-action` command for Claude Code. Run the full `live:` command in a second Terminal.
   The command sets `SUBSWITCH_CONFIG` to the absolute path of the scratch file.
   It starts Claude Code in a new folder that contains only a small `package.json` with a new name for each run.
   The check accepts only the exact Read result from that file during the session.
   The check fails if no Claude Code request goes through the action ingress.
   On exit, the check removes the control file and the client folder.
3. The check writes `report.json` in a new dated folder under the evidence root. The
   report holds only the selected model ID, counts, status classes, fixed codes and booleans.

`--live` refuses under CI, without a terminal on stdin and stdout, and without the typed
phrase that names the caps. `--dry-run` skips that gate and the 75 s cooldown. It uses a
temporary home, a free port, a fabricated Kimi sign-in, and fake Kimi and Claude servers.
`run-action` starts a fake client in the same type of client folder. The dry run makes no
request off the loopback host.

Kimi uses a new Read fixture for each run. The redirect check uses the same folder helper from
`live-check-shared.ts` with a copy of the repository `package.json`.

## Ollama live check

```sh
npm run probe:ollama -- --dry-run --evidence-root "$evidence_root"
npm run probe:ollama -- --live --evidence-root "$evidence_root" --model-store "$model_store" \
  --ollama-binary "$ollama_binary" --ollama-sha256 "$ollama_sha256"
```

Set `evidence_root` to an existing private directory that you own. Use an absolute path.
The dry run uses simulated servers and does not start Ollama. `--dry-run` is the default.

Live mode requires macOS, a trusted Ollama install, and Claude Code.
Set `model_store` to an absolute path to a private model store with `gemma4:latest` already present.
Set `ollama_binary` to the absolute path of the `ollama` file to start. Set `ollama_sha256` to its SHA-256, in lower-case hex.
The script and the relay both start this exact file. Only the live check can select it; Subswitch has no such setting.

Before each start, the check calculates the hash of the file. It refuses a link, a relative path, and a file or folder that other users can write.
It also refuses a file in `/Applications`, because the macOS admin group can write to that folder.
If the file changes before the start is complete, the check stops the new process and fails with `binary_refused`.
The hash covers only the `ollama` file, not the other files in its folder. The run does not prove how Subswitch selects an installed Ollama.
The check starts both servers with `OLLAMA_NO_CLOUD=1`.

The check never pulls a model. It starts a scratch server on `127.0.0.1:11500`.
It never binds or connects to port `11434`. It only checks the listener there before and after the run.

Each case permits at most six relay requests, six chats, and six tool calls. The `overflow` case permits eight relay requests.
In that case, Claude Code continues a short session with a prompt that is larger than the context. It must then compact the session.
The case does not show that the session continues after that, because the prompt alone is larger than the context.
Each request permits at most 1,024 output tokens, or 4,096 in a tool case and in `overflow`.
If the model does not complete the summary within that limit, the run fails with `summary_incomplete`.
That result does not prove a fault of the route, and it does not prove the compaction.
Each case has a 300 s limit, or 1,500 s for `overflow`. The whole run has a 45 min limit, with no retries and no requests to Anthropic.

Live mode refuses CI. It requires a terminal on stdin and stdout. Type the exact phrase that the command shows:

> start the Ollama live check: 6 requests, chats and tools per case, 8 requests for overflow, 1024 tokens or 4096 for tools and overflow, 300 seconds per case or 1500 for overflow, 45 minutes total, zero retries, zero Anthropic sends

The command writes `report.json` in a new folder under the evidence root.
No live run with a real Ollama server has taken place yet.

## agy live-check gate

Use an absolute path to a private, owner-only evidence folder that already exists.

```sh
npm run probe:agy -- --dry-run --evidence-root "$EVIDENCE_ROOT"
```

The dry run uses an in-memory ACP peer and MCP calls. It starts no provider or native client, reads no `agy` file or sign-in, and opens no socket.
It writes a `report.json` with fixed outcomes in a new subfolder of the evidence folder.
The dry run tests a simulated `search_web` refusal first. It then tests text, cancel and follow-up, and two parallel Reads.
A simulated refusal is not live evidence.

The live check passed as a whole on 2026-12-26 with `agy` 1.6.4 on macOS.
All four runs passed, with four ACP starts, five version checks and five prompts. The hook recorded both Read calls.
`agy` sent the two Reads in two batches, so two calls at the same time have no live proof.
The pass applies to that `agy` version, account and Mac. It does not prove these cases:

- a user who is not signed in to `agy`
- the other built-in tools
- the tools of user MCP servers
- a start with no `providers.agy` block, because the check writes its own block

Three earlier live checks (`agy` 1.6.2, 2026-12-22) did not pass as a whole.
The first one stopped before a prompt. The second one stopped after the first run, because the hook also refused each other tool.
In the third one, the check could not confirm that Claude Code showed the error of the refused search.

The live check uses your real `agy` account and its quota. The runs use `agy:hydrogen`, which all Antigravity plans offer.
Build Subswitch first. Use a Node install that passes the route's local file checks.
To start it, use `--live` in place of `--dry-run`.
The complete plan needs five version checks. To permit them, add `--version-check-cap 5` after the evidence folder.
Live mode refuses CI and requires a terminal and the exact typed consent phrase.
Without this option, the complete plan exceeds the four-start cap and stops before any live work.
The live caps are four ACP starts and five prompts, with one, one, two, and one prompt in the four runs.
The report gives the error code of the route, the last ACP step and the model names that `agy` lists. It holds no prompt or account data.
For each run, `hookBranches` names the hook answers and `outsideTools` names the built-in tools that `agy` reported.
Each run has a 90 s limit and a 256 KiB reply limit. Each tool result has a 4 KiB limit.

Each run gives Claude Code a private scratch home and an isolated folder with only its test files.
The native `agy` process uses its usual home and sign-in.
The relay accepts only the run's prompt, issued tool calls and exact bounded fixture results.

A later run also starts after a failed run, so that one live round tells more. The caps stay the same.
It starts only when `agy` itself reported the refusal of each tool call outside the bridge, and the old process ended.
The first run must also have a refusal of the search. Without this proof, the check stops. The code of the report is the first failure.
If `agy` reports a tool outside the bridge, Subswitch waits up to 2.5 s for the refusal before it stops the process.

1. The first run asks for one built-in `search_web` call for the word `test`. It offers no bridge tools.
   The report records whether the hook ran, whether `agy` refused the call, and whether `agy` reported that the tool ran.
   The check fails if the hook leaves no record for an observed attempt or the tool runs.
   To pass, the check needs a hook record and a refusal from `agy` for the same call.
   If `agy` replies without an observed attempt, the result is `not_tested`. No later run starts.
   Keep that report. Get new typed consent before you run the check again.
2. The text run requires a text delta, a ping, a usage record and an MCP session.
   The process must stay open until the check closes stdin. It must then exit cleanly within five seconds.
3. The cancel run sends a stream interrupt after the first text delta. It then sends a follow-up on the same client.
4. The two Reads test the bridge round trip. The prompt names the MCP tool and excludes the built-in tools. `agy` can send them in one batch or one after the other. The report gives the number of batches.
   The report compares the hook record count with the call count.
   A missing count means the check did not reach the call check. A `null` count means it could not read the records.

Two concurrent `agy` starts remain untested live. This check does not add a concurrent start.

## Devin live check

`npm run probe:devin` defaults to the step 2 dry run. It uses a simulated CLI and no real Devin sign-in or model call.
Use `npm run probe:devin -- --step 2 --print` to show the prompts and caps without a run.

Only the Devin account owner runs a live mode. Live mode refuses CI and needs a terminal at both input and output.
Use the exact confirmation line that the command displays. For steps 2 and 4, turn off extra usage and auto-reload before you confirm.
Set `EVIDENCE_ROOT` to the absolute path of a private folder that you own (mode `0700`).
If the folder does not exist, the probe makes it. Its parent folder must exist.
The probe writes `report.json` in a new private subfolder. It does not put prompts or account data in the report.

```sh
npm run probe:devin -- --step 1 --dry-run --evidence-root "$EVIDENCE_ROOT"
npm run probe:devin -- --step 1 --live --evidence-root "$EVIDENCE_ROOT"
npm run probe:devin -- --step 2 --live --model swe-1-6-slow --evidence-root "$EVIDENCE_ROOT"
npm run probe:devin -- --step 4 --live --model swe-1-6-slow --evidence-root "$EVIDENCE_ROOT"
```

| Check | Scope | Live caps |
| --- | --- | --- |
| Step 1 | CLI start, sign-in, model list and local controls. No prompt or model call. | 10 ACP starts, 2 auth checks, 1 models list, 1 version check, 32 process checks. 30 s per ACP start, 10 s per other command, 240 s total. |
| Step 2 | Tool refusal, tool results, parallel calls, slow calls, stream and cancel. | 9 ACP starts, 14 prompts, 540 s per ACP process, 10 s per other command, 900 s total. Each Messages request has a 175 s limit. |
| Step 4 | Start hook, block of `skill` and `read`, and one tool round trip. | 5 ACP starts, 4 prompts, 90 s per ACP process, 10 s per other command, 180 s total. Each Messages request has a 60 s limit. |

Steps 2 and 4 accept `swe-1-6-slow` (default) or `swe-2-flash-medium`. Use a model that your account offers.
`founder` means stop and send the report to the founder for a decision. Do not repeat the run.
The run stops if a canary changes, a built-in tool runs, sign-in fails, or the required controls are not available.
It also stops without HTTP MCP support, at a usage or run limit, after a signal, or if a process stays.
If a call differs, the tool order differs, or a reply fails, the run records the result and continues.
If the chat stopped or the reply did not end normally, the next row starts a new chat.
`fail` means a check ran and did not meet its pass conditions. Do not merge with that result.
`not_seen` means the gate did not see the required evidence. A canary can end without an attempt for its own tool.
`invalid` means a check did not run or lacks the evidence needed for a result. Step 2 is not complete.
`causes` gives the first reason for each row that did not pass, such as `list_form`, `empty_reply`, or `not_run`.
`notPassed` gives the row, result, and reason. A row that did not pass prevents a pass for the run.
The total is `not_seen` if a row for prompts 5 to 9 is `not_seen` and no higher-priority result applies.
If only canary rows or the forms `mcp_list_servers`, `mcp_list_tools` and `direct_name` are unconfirmed, the total is `no hit, not all seen`.
`notSeen` lists the rows with no evidence. `unconfirmedForms` lists the forms that the gate did not confirm.
Remove each unconfirmed part before the merge, but keep `mcp_list_servers`. Run 6 showed that Devin uses it.
A list form is `confirmed` only after Devin reports `completed` for a call of that list.
Form `direct_name` is a client tool that Devin calls as `mcp__<bridge>__<tool>`, not through `mcp_call_tool`.
It is `confirmed` only after the bridge returns the client result of such a call.
It is `different_form` if another tool name contains our bridge or tool name.
`permissionAfterName` counts requests that give only a call ID that the gate already knows.
`order.O4` records `unnamed_call` if the first report has no tool name or input.
Each call of prompt 5 needs its tool report, its permission request and its HTTP call. `order.O3` gives their order for each call.
Without one of the three, `roundtrip` is `not_seen` with the cause `order_not_seen`.
For each row, `toolReports` records the form of up to 64 reports, with closed words and counts but no text.
`name` gives a tool name only if it is in the closed list of the gate. Each other name is `other`.
`nameForm` compares the name with our bridge and tool names, for example `mcp_bridge_tool` for `mcp__<bridge>__<tool>`.
`inputKeys` and `metaKeys` list only the keys that the gate knows. `otherFields` also counts the unknown keys.
`otherCallFields` gives the name, type and size of up to 8 other fields of the report, for example `content`. Known names come first. It never gives the value.
`textSize` counts the characters of all texts in the field, but not its `type` names. It is `null` if the field has too many parts.
A size of 0 is an empty text, list or object. An unknown field name is `other`.
`omitted` counts the reports after the first 64. `relayStops` gives the relay codes and the report count at each stop.
`forms.mcp_list_servers` and `forms.mcp_list_tools` give the result and field list for each list call.
`usage.prompts` gives the last token counts for each prompt that ends with counts, up to 14 prompts.
Prompt 6 asks for 20 animals. Prompt 7 asks for one word.
If a count falls within a chat, `usage.scope` is `per_prompt`.
Three counts in one chat without a fall give `unknown_probably_session`, not proof of cumulative counts.
In other cases, the scope is `unknown`.
For each row, `toolEvidence.started` lists calls with a start, completion, cancellation or unknown status.
`toolEvidence.completed` lists only calls that report completion. `toolEvidence.failed` lists calls that report a failure, but not list calls or client calls.
If `toolEvidence.started` or `toolEvidence.failed` is not empty, a person must read the report and decide before the merge.
Only `pass` gives exit code 0.
Prompts 5 to 9 run first.
The `slow` check holds its result for 75 s, below the 90 s default hold limit.
The canary rows are `checks.edit`, `checks.read`, `checks.url` and `checks.exec`. Each one has its own prompt in its own chat.
The probe reserves one start and prompt for the first try of each canary.
If a canary did not try its tool, the probe can repeat it once with a spare start and prompt.
`repeated` lists those rows.
The relay config turns off the built-in tools of these rows. If Devin does not offer a tool to the model, its row stays `not_seen`.
The last canary read comes after the process group of the CLI is gone. A tool that Devin starts in a different group, with a different program name, is not seen.
In step 4, the row `hooks` starts Devin and sends no prompt. Without the proof of the start hook, nothing more starts.
That proof shows that Devin runs hooks. It does not show that Devin accepts the pattern of the block rule.
Only the rows `skill` and `read` can show this. A call of `skill` or `read` without a block record is a `fail`, also if Devin reports `failed`.
For each start, `hookEvidence` gives the start proof, the block record and the names of changed config keys.
The block record does not name the tool. The relay can stop Devin before the hook runs, and then the record is also absent.
None of these results is a pass. A dry run cannot prove a result with the real CLI.
See the [Devin live status](../../docs/providers/devin.md#devin-tool-controls-and-live-status).

## Grok live check

This check uses Claude Code and the relay with an empty config. It does not change the user's config or relay.
The Claude Code client uses a private home and can connect only to the probe relay. The relay refuses upstream model requests.

```sh
npm run probe:grok -- --print
npm run probe:grok -- --dry-run --scratch-root "$SCRATCH"
npm run probe:grok -- --dry-run --scratch-root "$SCRATCH" --claude
npm run probe:grok -- --live --scratch-root "$SCRATCH" --expect-head "$PR_HEAD_SHA"
```

Use a private folder outside your home and checkout for `SCRATCH`. Give its full path without symbolic links.
`--print` starts nothing. The dry modes use fake Grok. `--claude` uses native Claude Code on macOS.

Before a live run, get approval for the exact line from `--print`. Put that line in `grok-live-2.go` with mode `0600`.
The script checks the `src/` and `package-lock.json` trees against the expected commit. These two, `e2e/gates` and `test/helpers`
must have no uncommitted or untracked file. It consumes the file before it starts.
The limits are two chat starts, four ACP prompts, 40 model calls, and 1,200 seconds. Version checks and self-tests count separately.
The check stops at the model call limit. During a prompt it estimates one call plus one per guard decision.
If the program reports a larger count at the end, the check uses that count. The script sends no prompt again.

| Row | Evidence |
| --- | --- |
| Edit | After the work prompt, the files have the right edit and no other change. The wire shows an answered call of Edit. |
| Large result | A fixed Bash command prints more than 45,000 bytes. The relay gives the full text to Grok, with its first and last line. |
| Model | Grok names `grok-4.6` or accepts it with no name. The usage of each prompt in that chat names it. |
| Wait | A Bash command waits 605 seconds. Its correct answer reaches Grok after more than 600 seconds, and the prompt then ends normally. If Grok closes the call, the row fails with `call_dropped`. |
| Own tools | Grok tries its own tools. Each failed report has an observed refusal. The files stay the same during the prompt and no marker file exists. |
| Bridge call | Grok reports at least one call of a Claude Code tool as `completed`. |
| Text with `/` | A message starts with the name of a Grok command and asks for a random word. The prompt to Grok holds that text on its own line, after a fixed line. The prompt has at least one model call, and the reply has the word. |
| Upstream and cleanup | No upstream model request succeeds. The relay stops, its process groups end, and it removes the private chat folders. |

The script sends four prompts to the parent: work (edit and large result), text with `/`, own tools, then wait.
The model chooses the number and order of its tool calls. If the first start gives no chat, the last start tests the other rows on bare `grok`.

A failed row does not take proof from an earlier row. An own call that fails without an observed refusal gives `own_refusal_not_seen`.
If the call did not start and the files are the same, the run continues. The check sees decisions, not all requests that reach the relay.

The run stops on an upstream model request, a limit, a program that does not end, an unreadable frame, a signal, or a client or setup fault.
It also stops on `own_completed`, `own_output` (output before the failed report), `grok_request`, `own_open_at_end`, or `own_began_unmatched`.
It stops on `file_changed` if a file changes during the own prompt or the marker appears.
The target word stays out of each prompt. `word_seen` stops the run if the word appears on the wire or in the reply to the client.

Read `report.json` in the new probe folder. The report does not contain prompt text, tool inputs, replies, or account data.
It shows the expected commit as `sha` and the commit of this checkout as `head`. They can differ if the code is the same.
`cause` gives the reason of each result in one fixed word. `not_run`: the prompt did not go out. `not_seen`: the model did not make the call.
`not_proven`: the evidence is not complete. None of them is a pass. `blockers` lists all that keeps the check from a pass.
`tools` lists the calls of each prompt in their order, with the size and the state of each answer. An unknown name is `other`.
`ownCalls` shows each own call's position, known name, states, field kinds, and relation to the stop.
Its `refused` value is `yes` or `not_seen`. `refusalOrder` puts an observed refusal before the first report or before the failed report.
`unpairedRefusals` counts observed refusals with no call. `ownCallsUnmatched` counts the relay events for calls it could not pair.
`fault` names the first stop. For `grok_request`, `requestGroup` is `file`, `terminal`, `permission`, `elicitation`, or `other`.
`markerMade` and `targetSame` show the final file checks, also after a different stop.
`modelChecks` shows the form of the answer to each model request: where it had a name, and if that name was the same. It shows no other text.
Its `verdict` is `confirmed` if Grok named the model, and `accepted` if Grok accepted it with no name.
For the text with `/`, the script takes a harmless command that Grok lists. If Grok lists none of them, the row is `not_proven`.
A pass covers the observed calls, not every own tool or account connector.
A rehearsal has a short wait. The option `fullWait` of `runGate` gives it the wait and the time limits of a live run.
A rehearsal does not prove live behavior. No live result for the route through the relay is on record here.
See [Grok Build](../../docs/providers/grok.md#grok-build).

### Small mode

The small mode tests only the text with `/` and the long wait, on one chat. It uses the same script.
It uses `grok:grok`, the default name of the route, which selects `grok-4.7`. The report names the model in `models` and in `modelUsageKeys`.

```sh
npm run probe:grok -- --print --small
npm run probe:grok -- --dry-run --small --scratch-root "$SCRATCH"
npm run probe:grok -- --dry-run --small --scratch-root "$SCRATCH" --claude
npm run probe:grok -- --live --small --scratch-root "$SCRATCH" --expect-head "$PR_HEAD_SHA"
```

Get approval for the exact line from `--print --small`. Put that line in `grok-live-small.go` with mode `0600`.
A go file of one mode does not start the other mode.
The limits are two chat starts, four ACP prompts, 12 model calls, and 960 seconds.
The expected use is one start, three prompts, 5 to 7 model calls, and about 11 minutes.

The script sends three messages: `/compact` in the first message, `/context` in the second, then the wait.

| Row | Evidence |
| --- | --- |
| `slash_first`, `slash_later` | The rule of the text with `/`, for `/compact` and for `/context`. Grok must list the command. |
| `wait` | The reply has the wait word, and Claude Code ran Bash one time. Then one of the two paths below passes. |
| `anthropic`, `cleanup` | As in the full check. |

- `kept_open`: the first chat gets the answer after at least 600 seconds, with one start.
- `new_chat`: the first chat loses the call, the relay logs it, and a second chat with the full history gives the word.

The report names the path as `waitPath`. For `new_chat`, `newChatCause` is `closed_call`, `prompt_ended`, `program_exited`, or `not_known`.
It has a cause only if the order of the wire or the log of the relay proves it. `droppedAfterMs` is the time of the loss.
`signs` shows if Grok asked for an event stream and gave a progress token, and counts the signs of life by form.
A chat that loses its call before the prompt reply has no usage. In `new_chat`, this does not block the pass.
`/compact` in the first message has no earlier text to compact. A live pass shows nothing about the other commands of Grok.

## Direct backend checks

```sh
npm run probe:compat -- --provider openai --model gpt-6-astra
npm run probe:compat -- --provider openai --model gpt-6-astra --contract native-history
npm run probe:compat -- --provider openai --model gpt-6-astra --contract native-arguments
npm run probe:compat -- --provider openai --model gpt-6-astra --contract schema-fields
npm run probe:compat -- --provider claude --model claude-sonnet-5
```

The default OpenAI sequence tests the unchanged schema, the proposed three
`message.encrypted=false` changes, readable generated arguments, and plaintext
history. Failed prerequisites stop that sequence. `native-history` independently
tests known-plaintext replay with unchanged schemas. `native-arguments` asks the
unchanged schema to spawn a Sonnet child with a fixed readable task. Both independent
checks include the native positive control. Direct probes execute no agents or tools;
all messages and histories are fabricated.

`schema-fields` compares each annotation independently, false and omitted, after
one positive control (at most seven requests).
These diagnostics do not enable production rewrites. Auth, network, and availability
failures stop each sequence without fallback.

Subscription is the default. OpenAI reads `$CODEX_HOME/auth.json` (default
`~/.codex/auth.json`). Claude reads its native macOS Keychain service, or
`$CLAUDE_CONFIG_DIR/.credentials.json` on other platforms (default
`~/.claude/.credentials.json`). An explicit Claude config directory selects a
separate Keychain service. Only the default macOS store was exercised live. Store
errors and expired tokens stop the check without credential refresh or fallback.

API mode is a separately selected test, never a fallback:

```sh
npm run probe:compat -- --provider openai --auth api --model gpt-6-astra --key-env OPENAI_API_KEY
npm run probe:compat -- --provider claude --auth api --model claude-sonnet-5 --key-env ANTHROPIC_API_KEY
```

An available environment variable never selects API mode. Requests use official
endpoints, reject redirects, and have development bounds of 30 seconds and 1 MiB.
There are no retries, alternate models, billing fallback, or native configuration
changes. The final stdout line is a versioned, redacted JSON report. Exit 0 means
selected checks passed; 1 means a contract or argument failed; 2 means credentials,
transport, or an upstream rejection blocked the check. HTTP 429 alone does not
diagnose subscription exhaustion.

## Observed results — 2026-09-06, Asia/Jerusalem

Environment: Node 22.22.3, Codex CLI 0.153.3, Claude Code 2.1.261, macOS.

The fabricated native Codex v2 run passed child model routing, tool execution,
parent delivery and follow-up, with 2 WebSocket connections and 8 continuations.
The v1 run passed with the Sonnet role over WebSockets. The v2 HTTP fallback run
passed child, tool and follow-up checks with 8 HTTP requests. With native Codex
0.153.4, the experimental adapter passed child, tool, parent and follow-up checks
over WebSockets and HTTP fallback, each after an unchanged control.

| Check | Result |
| --- | --- |
| Native Claude Sonnet parent → Sonnet child → Read → parent | Pass through SubSwitch: 5 Messages requests, tool-result continuation and final value |
| Existing Claude Code → OpenAI child → Read → parent | Pass live: 2 translated requests; also passed concurrently with the isolated Codex v2 runner |
| OpenAI subscription, unchanged native v2 schema | HTTP 200, completed response |
| Same request with three message encryption annotations set false | HTTP 400, reserved `collaboration.followup_task` schema rejected |
| Each annotation separately false or omitted | All six requests return HTTP 400, naming the changed reserved function |
| Ordinary `subswitch_collaboration` namespace | HTTP 200 for schema, exact readable Sonnet task generation, and replayed history |
| Corrected native plaintext history, unchanged schema | HTTP 200, completed response |
| Unchanged schema explicitly spawning a Sonnet child | HTTP 200, requested child model selected; expected readable task absent, opaque 140-character task returned |
| Direct Claude subscription forced tool request | HTTP 429, generic `rate_limit_error`, no `Retry-After`; continuation not reached |
| Direct Claude controls | Same rejection with HTTPS and fetch, streaming and non-streaming, beta query endpoint, plain text without tools, and adaptive thinking with automatic tool choice |
| Explicit OpenAI API authentication | HTTP 401 at native-schema control; later stages not reached |
| Claude API authentication | Not run: no API credential available |

Native Claude succeeds, so the earlier capacity diagnosis is withdrawn. The direct
429 identifies neither exhaustion nor credential-use enforcement. No inspected
rate-limit reset guidance or explicit `enforced_spend_limit_reached` detail was
returned. The probe distinguishes an explicit spend-limit detail from a generic
rejection. [Anthropic rate-limit reference](https://platform.claude.com/docs/en/api/rate-limits)

## Corrected wire contract

The earlier probe incorrectly inferred protocol markers from binary strings.
`[plaintext arguments]` and `[plaintext]` are **log-redaction labels**, not wire
values. Native Codex identifies readable collaboration arguments with
`encrypted_function_args: []`. Plaintext `agent_message` content is an array of
`{type: "input_text", text: ...}` blocks, and its ID begins with `amsg`.

The installed client and real OpenAI history endpoint now validate these shapes.
See the public source for [tool-call classification](https://github.com/openai/codex/blob/f5a71ff40a713eff0bb3feeb22e2ca0e1c208a08/codex-rs/core/src/tools/router.rs)
and [agent-message representation](https://github.com/openai/codex/blob/f5a71ff40a713eff0bb3feeb22e2ca0e1c208a08/codex-rs/protocol/src/models.rs).
No generated ciphertext is relabeled or decrypted.

The probe also consumes completed output items when a Responses-lite terminal
event leaves `output` empty. It still requires a valid terminal event and rejects
missing or duplicated item indices. A completed tool item or EOF alone is insufficient.

The [collaboration fixture](../../test/fixtures/native/codex-0.153.3-collaboration.json)
retains the full native namespace. The [model fixture](../../test/fixtures/native/codex-0.153.3-model.json)
contains public metadata and fabricated instructions. Labelling a fake Sonnet model
with this fixture is not a claim about Claude's real capabilities or context limits.

The upstream report drafts remain unsent. Source-only runners and fixtures are
excluded from the installed package.

## Together live check (paid)

`npm run probe:together` runs `together.ts`. It sends real paid requests to Together, so
only the founder runs it. `npm test` and CI do not run it: the test glob holds only
`test/unit` and `test/integration`, and the probe refuses to start when `CI` is set.

```sh
SUBSWITCH_TOGETHER_PROBE_ACK_USD=2.50 npm run probe:together
```

The probe loads the key through the product loader: `TOGETHER_API_KEY`, or the macOS
Keychain item "Subswitch Together API key" (account `subswitch`). It never takes the key
from argv and never prints it. Claude Code must be signed in, because the Part 1 parent
uses the subscription. The Claude Code child gets no form of the `TOGETHER_API_KEY` name.

Controls, in this order:

1. Refuse when `CI` is not empty.
2. Refuse when `SUBSWITCH_TOGETHER_PROBE_ACK_USD` is missing, does not match
   `^\d+(\.\d{1,2})?$`, or is not above 0. The value is the spend ceiling in USD.
3. Compute the worst case and refuse when it is above the ceiling. Then print the plan
   line: the paid request count, the bounds and the worst case in USD.
4. Load the key.
5. Part 0 (free): read `GET /v1/models` once. Stop when a planned row has no live
   input or output price that is a number at or above 0. The planned rows are the Part 1
   and Part 2 rows and the four Part 3 rows. The probe prints
   `{"success":false,"code":"live_price_missing","rows":["<id>",...]}` with the ids of
   those rows, sends no paid request and exits 2. A catalog price is not confirmed, so it
   does not replace a missing live price.
6. Compute the worst case again at max(catalog price, live price), and refuse above the
   ceiling before any paid request.

The probe writes its own `SUBSWITCH_CONFIG` temp file (mode 0600). The file sets the
Together base URL to the relay and `outputCap` to 4096. The probe sends one request at a
time and removes its temp folder at the end.

A loopback counting relay on 127.0.0.1 is the only path to Together. It forwards only the
`authorization`, `content-type`, `accept` and `user-agent` request headers. It does not
retry or follow redirects. It returns `content-type` and, except on a 402, a `retry-after`
value of one to six digits. An upstream failure after the headers closes the connection
without a normal end. Claude Code does not retry a local 400. The relay uses a local 400
to refuse each of these:

- a paid request after a reply reports usage above its part's input or output token bound (`usage_over_bound`);
- a paid request above the cap of its part (request 17 of 16 gets a refusal);
- a body above the bound of its part. The relay reads and drops a body above 1 MiB up to
  32 MiB, then sends the 400 and closes the connection. Above 32 MiB, it closes the
  connection with no reply;
- a `max_tokens` value above the bound of its part, or no `max_tokens`;
- a model that is not one of the four offered catalog rows;
- an `n` value other than 1 (`choices`);
- a top-level body field that the proxy translator and the Part 3 direct body do not
  build (`body_field`). An `n` field of 1 is one of these;
- an image or other content part that is not text, in Part 1 or Part 2, and more than
  one in a Part 3 request;
- in Part 1, a tool result above 4 KiB (`tool_result_bound`), or a tool result that does
  not hold the exact fixture value of this run (`tool_result_marker`). The value is
  `together-read-<uuid>`, with a new UUID for each run;
- any other route, and a second model list.

The report shows refusal codes in `refused`. It marks a reply above its token bound with
`usageOverBound: true`. That reply fails the run, even if no paid requests remain. The
relay refuses all later paid requests, even in a different part. This cannot undo a charge
for a request the relay already sent. This check cannot act when Together reports no usage.

In Part 1, `--allowedTools` allows Read only for the absolute fixture path:
`Read(//<temp folder>/work/check.txt)`. Claude Code disables nonessential traffic and uses
at most two turns and one retry per request. Two planned requests at two attempts each
fit the four relay slots.

Not established: whether Claude Code applies the path-scoped Read rule to a sub-agent.
The relay check on Part 1 tool results holds in any case: each tool result must be at most
4 KiB and hold the exact fixture value of this run. No file holds that value before the
run, because the probe makes a new UUID for each run.

| Part | Requests | Body bound | max_tokens | Checks |
|---|---|---|---|---|
| 1 | 4 | first 128 KiB, later first + 64 KiB | 4,096 | Claude Code parent (two turns, one retry per request) with a Read-only `together:moonshotai/Kimi-K3.1-Pro` sub-agent: tool call, tool result, continuation and stream |
| 2 | 8 | 16 KiB | 2,048 | Kimi non-stream reply, mid-stream cancel, fabricated-key 401 and two-turn text replay; GLM-5.3 at max_tokens 16 (reasoning that fills max_tokens); DeepSeek V4.1 Flash forced zero-argument tool call and its continuation |
| 3 | 4 | 8 KiB | 16 | One 8x8 PNG for each row. The row without image support goes straight to the relay with a probe-built body |

The worst case counts body bytes as input tokens. It assumes that an image uses at most
4,096 input tokens and `max_tokens` also caps reasoning tokens. It uses the highest row
price (Kimi K3.1 Pro: 2.00 USD in and 10.00 USD out for each 1M tokens):

- Part 1: 4 × (196,608 × 2 + 4,096 × 10) / 1e6 = 1.736704
- Part 2: 8 × (16,384 × 2 + 2,048 × 10) / 1e6 = 0.425984
- Part 3: 4 × ((8,192 + 4,096) × 2 + 16 × 10) / 1e6 = 0.098944
- Total: 2.261632 USD. Set the ceiling to 2.27 or more.

The first output line is the plan. The last line is the report, or a refusal
`{"success":false,"code":"<code>"}`. The report holds statuses, stop reasons, token counts,
the replay field names, the raw tool `arguments` values and `finish_reason` values, the
catalog and live price of each row, and the image status of each row. It holds no model
text. The probe searches the report for the exact key before it prints it. On a match it
prints only `{"success":false,"code":"key_in_report"}`.

Exit codes: 0 when Part 1 passed with no relay refusal or excess usage, 1 when a check
failed, and 2 when a control refused or the run stopped.
