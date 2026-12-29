---
feature: grok-route
name: Grok Build route
description: "Use for the Grok Build route, ACP start and turns, the tool guard, model checks or fake program tests. Keywords: grok, ACP, MCP, hooks, cached_token."
category: architecture
directories: [src, test/helpers, test/unit, test/integration]
created: 2026-12-28
updated: 2026-12-29
---

# Grok Build route

## Rules
- **KB-INV-1** Grok is direct only. No block means `auto`; `enabled: false` turns it off. Keep it out of redirects and fallbacks, as source or target. `PROJECT_REFUSED_KEYS` in `src/config.ts` bars a project block.
- **KB-INV-2** Keep the saved model map separate from `grok:` resolution. Only the saved names lose effort and speed suffixes. See `resolveSavedGrokModelId` in `src/grok-models.ts` and `resolveModel` in `src/models.ts`.
- **KB-INV-3** Keep the second executable check in `createGrokRunner`. The version and hook self-test apply only to the file that passed them.
- **KB-INV-4** Require proof of `SessionStart` and a nonempty known tool list before the first prompt. Check the pinned files after the wait. See `confirmStart` and `checkControls` in `src/grok-leg.ts`.
- **KB-INV-5** Grok must name the requested model, or accept the selection of a listed model with no name while nothing names a different one. An error, `Err` or another name refuses it. Reject later model changes. See `modelCheck` in `src/grok-profile.ts`.
- **KB-INV-6** Check the hook reply against the pinned private value. A successful HTTP request alone gives no permission. Keep the transport time limit below the hook limit. See `hookCommand` and `curlConfig`.
- **KB-INV-7** A guard decision permits one bridge call with the same tool name and input. `guardedBind` consumes the decision before it holds the call for Claude Code.
- **KB-INV-8** `arm` starts a new guard generation after the self-test. `endPrompt` starts another generation and clears unused decisions. A request body from an old generation cannot grant a call. See `src/grok-guard.ts`.
- **KB-INV-9** Read a call name from `_meta["x.ai/tool"].name` before `title`. Merge partial reports by call ID. Keep identity parts, not tool arguments, in `partialCalls` in `src/grok-profile.ts`.
- **KB-INV-10** Keep the Grok profile options local. Do not change ACP defaults for Antigravity or Devin. `test/unit/acp-golden.test.ts` pins Antigravity bytes.
- **KB-INV-11** Prefer an idle chat if it can give the needed place. Otherwise, only a chat that waits for a tool result can give its place. Resume it only with a full batch of its own tool result IDs. A held call that Grok closes resumes the same way, until the hold limit or the message limit. The same holds if Grok ends its prompt with `end_turn` or exits while a call waits, but never after another fault. Before each resume, and before a new chat replaces a held chat because a tool search added a tool, `checkOwnCalls` must find no open own call; else the chat stops as `builtin_tool_blocked`. The Grok bridge also sends signs of life on a held call. See `oldestHeld`, `giveUp`, `stopResumable` and `yieldedResult` in `src/acp-conversation.ts` and `keepOpen` in `src/acp-bridge.ts`.
- **KB-INV-12** Never start a Grok prompt with the text of the user. Grok takes a leading `/` as its own command. The guide or the history preface starts the first message, and `messagePreface` in `src/grok-profile.ts` starts each later one.
- **KB-AP-1** Do not use an ACP tool report as proof that the hook gave permission. The hook checks before a tool runs; `ownCalls` checks what Grok reports. Keep both controls.
- **KB-AP-2** Do not admit a new own tool name on the strength of a list or a fake. Require live proof of hook refusal and a failed report first. Add only proven names to `GROK_OWN_TOOL_NAMES`. Never add a web tool.
- **KB-AP-3** Do not start an installed program in tests. Keep the fake-only start exception in `test/helpers/deny-exec-file.ts` and the loopback guard in `test/helpers/network-guard.mjs`.

## Overview

Grok Build serves Claude Code through an ACP child and a chat-specific HTTP MCP bridge. Claude Code runs the tools it offers. Grok does not get direct access to the workspace of the caller.

| Files | Job |
| --- | --- |
| `src/config.ts`, `src/models.ts`, `src/server.ts`, `src/provider-opt-in.ts` | Route state, model names, relay endpoints and the fixed reply for the removed route. |
| `src/grok-contract.ts`, `src/grok-runner.ts`, `src/grok-workspace.ts` | Start arguments, executable checks, private chat folders and pins for the hooks. |
| `src/grok-guard.ts`, `src/grok-leg.ts`, `src/grok-profile.ts` | Hook decisions, bridge admission and ACP checks for each chat. |
| `src/acp-client.ts`, `src/acp-conversation.ts`, `src/acp-leg.ts`, `src/acp-profile.ts` | Shared wire client, turn state, leg lifecycle and profile contract. |
| `src/grok-models.ts`, `src/grok-errors.ts`, `src/grok-doctor.ts`, `src/doctor.ts` | Model rules, fixed errors and local install checks. |

## Order of a start

1. Prepare a private chat folder outside a Git repository. Use its empty work folder as the child cwd. Pin the plugin, hook files and reply files. Use a separate temporary folder for the child.
2. Check the executable and its resolved path. Start the version check and hook self-test at the same time. The unarmed self-test keeps neither start proof nor call permission.
3. Check the executable again. Require the same path and file identity. Arm the guard and launch the ACP child in stdio mode.
4. Send ACP `initialize`. Require the expected protocol version and HTTP MCP support. Send `authenticate` with `methodId: "cached_token"` and `_meta: { headless: true }`.
5. Send `session/new` with the chat MCP server. Check the advertised models, then send `session/set_model`. A nonempty model list must contain the requested model.
6. Confirm the start hook and admit the known tool list, then check the pinned files. Send the first prompt only after these checks. The hook event and the list can already have arrived during setup.

`modelCheck` reads `models.currentModelId` or `currentModelId` from the new-session reply and updates. The model selection reply can name the model in those fields or in `_meta.model` as a string or `{"Ok": …}`. A success reply with no name is the normal form: `SetSessionModelResponse` of the public ACP schema has only an optional `_meta`. ACP 0.13.5 removed this unstable method. With no name in the reply, the requested model must be the last named current model, which logs `grok_model_confirmed`. Else it must be in `availableModels` of the new session, with no `currentModelId` of another model in an update of this session after the session reply, and no value in an unknown form in the reply. The check does not read `configOptions` or the notices of xAI. That logs `grok_model_accepted`, and the usage record gets no `resolvedModel`. The `{"Ok": …}` form comes from the public 1.x source. The fake tests it; there is no live proof for it in 2.x.

`createGrokRunner` uses only an explicit absolute `binaryPath` if one is set. Otherwise it looks for a trusted `grok` on absolute entries of the relay's `PATH`, then in `~/.local/bin`, `~/.grok/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, in that order. It checks the regular executable, its parents and its links. The current user or root must own them. The trust policy limits who can write to them. The repository check covers both the discovered and resolved folder, with exceptions for explicit paths, the home install folders and the standard Homebrew paths. The Homebrew exception is for the `grok-build` cask, not the different `grok` formula. The cask exception does not relax the checks below the shared parent.

## The turn

The relay gives Grok a tool guide with the current bridge and the offered tool names. The bridge holds each admitted call for Claude Code and uses its matching result to resume the prompt. Tool reports do not replace real bridge calls. The report check permits failed reports for own tools or unnamed refusals. A completed own call stops the turn. At prompt end, an own or unknown call without a failed end also stops the chat. A lookup or a call of the connected bridge has a separate class. A sparse update can omit the original name or input. Preserve the earlier identity, and wait for input when a `use_tool` report has none yet.

Only Grok sets `authenticate`, `promptUsage` and `passRequestErrors`. They send the headless sign-in, read usage from prompt metadata and preserve specific continuation errors. Keep those options off for Antigravity and Devin. The profile also selects the model and checks its identity.

Grok and Devin both use sparse report checks, a larger turn-byte budget and a separate allowance for lookups. Both profiles keep finished call IDs for the chat and keep turn limits over a restart. They do not reuse a cancelled chat, and they remember both forms of a failed request. They use recorded usage only and do not add a final status.

## The guard

`permit` admits only these `PreToolUse` forms:

- `GetDynamicTools` with `{}` or exactly `namespace` and `toolName`, both strings. A lookup grants no bridge permission.
- `<bridge>__<offered tool>` with exactly `tool_name` and `tool_input`. The first field must name that same tool, with or without the `mcp__` prefix. The second field must be an object.

Refuse a truncated input. Refuse `file` and `tool_input_file` keys in the tool input object and file-value markers in the hook input. The input must come from the submitted arguments, not from a local file. Refuse the generic hook names `use_tool` and `CallDynamicTool`: only a concrete offered name can grant a call. `use_tool` is still valid as an ACP report name. No own tool is permitted by the hook, even if its name occurs in an accepted start list.

The hook uses a bounded loopback request. A dropped connection fails the transport check. A silent connection reaches the curl time limit first. An incorrect reply fails the size or private-value check, even on HTTP 200. Only the pinned reply proves that the guard allowed this event. The shell prints the decision itself. The tool hook has `failClosed`; the start hook gives proof only and does not decide tool access.

The relay checks reports independently. It checks for own calls even when Grok reports a call before the hook. `take` matches the full input and removes one decision. The guard record ends with the bridge binding or the child process. At the end of each prompt, the leg clears unused decisions and checks the final report state. It also checks this state before a held chat can resume.

## Known limits

- `grok:grok` selects the first compiled model. `grok:` can also select an unlisted ID of the accepted form; the program must name it, or list and accept it. Bare `grok` can select the route; bare version names do not select it by default.
- Saved `cursor:` names for Grok still select their Grok version. The normalizer accepts the saved `cursor-` model stem and drops the saved effort and `-fast` suffixes. Other valid names of the removed route get a local 400 at both endpoints: “This name belongs to a route that was removed. Subswitch has only Grok models here. Select `grok:grok`.”
- The old `providers.cursor` block parses but does nothing. Doctor says: “An old `providers.cursor` block does nothing. You can delete it.” It does not supply settings to Grok. Saved sign-in fallback rows for the removed qualifier or Grok are not used.
- Auto doctor checks the install layout and guard programs without a process start. Configured text doctor can run the version command in a private folder. Neither checks sign-in. The first direct message starts the chat; `enabled: false` gives a local reply without a start.
- The version check admits 2.x from `GROK_MIN_VERSION`. A later major has no test and is refused. A new own name in the tool list also prevents prompt admission. Before adding one, prove it in the new version with the route's flags and environment. Show that its hook refuses the call and the report ends as `failed`. A list entry gives no permission to run it.
- The route does not support images, documents, stop sequences or forced tool choice. `GROK_ERRORS` gives fixed replies. Only `busy` and `process_cap` permit an automatic retry (503 with `retry-after`), because the relay gives them before a start or a prompt. It does not copy arbitrary peer text into the response.

### Observed with Grok 2.0.25

On 2026-12-29, two checks went through the relay with Grok 2.0.25 on macOS, first at commit `c6da2dee` with `grok-4.6`.
It passed Claude Code tool calls, a large result and a second chat, but failed a `/` message and a call over 5 minutes.
After the repair, both rows passed at `6ef0ea70` with `grok-4.7`, and the hook refused all 6 own tools of the two checks.
No check covered `grok-4.5` or another operating system.

The live check on 2026-12-26 used an earlier hook command and did not go through the relay.
The results below apply only to that live check.

- A bridge Bash call had hook name `<bridge>__Bash` and input `{tool_name, tool_input}`. It reported `use_tool` with the same wrapper in `rawInput` and ended `completed`.
- A tool lookup had hook name `GetDynamicTools` and report name `search_tool`. Ten ended `completed` and two ended `failed`.
- A call to an absent server reported `use_tool` with the other server name and ended `failed`.
- Refused own calls reported `read_file`, `x_search`, `spawn_subagent`, `web_fetch` or `web_search` and ended `failed`. `Execute` and the image tool had a report name that was not a plain word, and ended `failed`.
- The tool stamp supplied the report name when present. Grok sent no permission request. A report could reach `in_progress` before the hook ran.
- One update per chat had `_meta.tools`. It listed 11 own tools with the route settings and no server tools, including tools of the connected bridge.
- Start took about 3.2 seconds, including the `SessionStart` event. Prompt usage appeared in `_meta.usage`, with `modelCalls` and `modelUsage.<model>`.

## How to test

- Use `test/helpers/grok-fake-acp.ts` for a real fake executable with sparse ACP reports by default. Use its full form as a variant. The fake runs the actual hook commands and loads the network guard before it starts. Do not use a real provider or sign-in.
- Use `test/helpers/grok-runner-fixture.ts` for install and start order. Use `test/helpers/grok-relay-fixture.ts` for the whole relay path. Use `test/helpers/grok-guard-server.ts` and `test/helpers/grok-workspaces.ts` for the real local guard and pinned files.
- The child preload in `test/helpers/deny-exec-file.ts` has an explicit `SUBSWITCH_TEST_GROK_FAKE=1` exception. It permits only the adjacent fake through `spawn` and the test chat's hook commands. Keep host programs outside the fixture. Do not relax `test/helpers/network-guard.mjs`.
- Run focused `test/unit/grok-*.test.ts` or `test/integration/grok-*.test.ts` cases with the standard test preloads and `--test-timeout=30000`. Keep child process deadlines. Use events, not a delay, to set the order of a test.
- Use `test/integration/grok-leg.test.ts` for relay requests and tool continuations. Use `test/integration/grok-controls.test.ts` for hook, control file and chat exit checks.
- Use `test/integration/grok-hook.test.ts` for real hook command probes on loopback. Use `test/unit/grok-exec-preload.test.ts` for the start exception. A pass with a fake does not count as live provider proof.
