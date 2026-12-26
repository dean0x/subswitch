---
feature: cursor-leg
name: Cursor CLI leg
description: "Use when changing the Cursor route: the signed-in Cursor CLI runner, stream tool watch, MCP bridge, chat map, workspaces, usage lines, shutdown, doctor row or live check. Keywords: cursor, agent, runner, mcp, chat."
category: architecture
directories: [src/cursor-, src/server.ts, src/cli.ts, src/doctor.ts, e2e/gates/cursor-live-check.ts, e2e/gates/live-check-shared.ts, test/helpers/cursor-fake-agent.ts, test/fixtures/cursor-events.ts]
created: 2026-11-29
updated: 2026-12-22
---

# Cursor CLI leg

## Rules
- **KB-INV-1** `CursorArgv` in `src/cursor-runner.ts` is a closed union of six forms: `run`, `mcp-enable`, `mcp-list`, `models`, `status`, `version`. `commandArgs` builds each argv and ends in a `never` check. No other code builds an argv or starts the CLI.
- **KB-INV-2** `run`, `mcp-enable` and the turn's `status` use the branded `WorkspaceDir` pair. Doctor `status` and the other three forms use the neutral cwd and the shared `cli` config folder. Only the workspace owner makes a `WorkspaceDir`.
- **KB-INV-3** The child env is built by copy, then `Object.keys` plus `Reflect.deleteProperty` for each name outside `ENV_NAME` (HOME, USER, LOGNAME, LANG, LC_*, TMPDIR). `PATH` and `CURSOR_CONFIG_DIR` are then set by the runner. Do not use `Object.entries` on an env object, and do not add a `shell:` key in `src/server.ts`: the source-text guards refuse both.
- **KB-INV-4** A built-in CLI tool (read, shell, edit, webFetch, grep, glob) does not stop the run at `started`. The run goes on only if the `completed` result is an exact match of the closed denial shape of that kind. Each shape is a strict object, so one extra field stops the run.
- **KB-INV-5** The run stops at the eighth denied built-in attempt (`CURSOR_MAX_DENIED_BUILTIN_ATTEMPTS`, test "continues after seven exact denials and stops on the eighth"). An unknown tool kind, or a `providerIdentifier` other than the bridge name, stops the run at `started`.
- **KB-INV-6** Every final path in `src/cursor-stream.ts` (result, max-token stop, end of the tool window, stream flush) calls `requireBuiltinDenials` first. A pending built-in tool fails the run closed with `builtin_result_not_denied`.
- **KB-INV-7** `src/cursor-mcp.ts` imports only `node:fs`, `node:fs/promises` and `node:path`. It answers `initialize` and `tools/list`, and it never answers `tools/call`: the CLI owns that pending request.
- **KB-INV-8** A chat is identified by content only: the hash of the canonical model and the normalized message history. No header, session field or client id picks a chat. Two chats with the same hash both become unusable.
- **KB-INV-9** The leg start order is fixed (see Component Interactions). Each refusal after a step releases the run slot, the chat lock, the leg ticket and a new workspace in `finally`.
- **KB-INV-10** The server records its TCP port when it binds. The first valid Cursor Messages request calls `startCursor` for that port. Concurrent requests share one start and one workspace sweep. A failed start (`binary_missing`, `state_folder` or `startup_timeout`) is kept only until a stored monotonic deadline (`CURSOR_START_RETRY_DELAY_MS` in `src/cursor-errors.ts`). After it, the next valid Messages request tries again. One attempt runs at a time, no attempt starts while an earlier prepare is unfinished, and none starts after close. No timer exists.
- **KB-INV-11** `closeProviders` starts every provider `close()` before `server.close`. `CursorRegistry.closeAll` stops groups, waits for usage queues, removes workspaces, closes the chat map, then flushes usage, all under one deadline.
- **KB-INV-12** Each started run queues one usage line with a new `runId` (UUID v4). `CursorUsageRecorder` writes through the shared `PrivateJsonlWriter` with `privateRoot` set to the state folder. No disk wait is on the reply path.
- **KB-INV-13** A Cursor reply message id starts with `msg_cursor_`, in the stream and in the `stream:false` reply (`test/unit/message-reply-ids.test.ts`).
- **KB-INV-14** An absent Cursor block selects auto mode. An empty block configures Cursor. Only `enabled: false` turns it off. Both auto and configured Cursor start at the first Messages request that passes validation and the billing check (a failed start can try again at a later one, see KB-INV-10). Bind, reload, health, other requests and token counts do not start Cursor. Text `doctor` and text `models` can probe configured Cursor. `doctor --json` does not run the CLI.
- **KB-INV-15** `refusingProviderDeps` in `test/helpers/server-deps.ts` gives a Cursor dep that records `cursor.prepare` and throws. A test that needs the leg injects its own deps. `buildTestDeps` uses the refusing set.
- **KB-INV-16** The live check uses native Claude Code. In both modes `paid_refusal` uses an unknown ID and permits no CLI start. The base check uses `START_CAPS`. The `--paid-grok` mode uses `PAID_START_CAPS` and permits one included Grok run.
- **KB-AP-1** Do not build a runner outside `src/server.ts` and `src/cursor-runner.ts`, and do not load `node:child_process` in any `src/cursor-*.ts` file. The spawn function comes from `src/server.ts`. A guard in `test/unit/source-text-guards.test.ts` refuses both.
- **KB-AP-2** Do not add `--force`, `--yolo` or `--approve-mcps` to any argv. The guard refuses these literals.
- **KB-AP-3** Do not log or render CLI stdout or stderr text. Stderr is for local classification only. Replies and logs use `CURSOR_ERRORS` rows (fixed text, fixed event name).
- **KB-AP-4** Do not put a chat id, a session id or a file path from the CLI into a client frame or a log line.
- **KB-AP-5** Do not import relay modules into `src/cursor-mcp.ts`. The child must not load the relay import graph.
- **KB-AP-6** Do not run `models` on the request path. Only doctor and `subswitch models` call `readCursorModels`.
- **KB-AP-7** Do not add Cursor test fixtures (the `FAKE-CURSOR` marker) to a shared test file. Keep them in `cursor-*` named files.
- **KB-AP-8** Do not register an abort listener without a prior `signal.aborted` check. A listener on an aborted signal never fires and the wait hangs.

## Overview

The Cursor leg gives Claude Code access to Cursor models through the user's signed-in Cursor CLI (`agent`). Use `cursor:<model-id>` or a bare Cursor family. Subswitch holds no Cursor credential. It starts the CLI as a child process, sends the prompt on stdin, reads `stream-json` on stdout, and turns it into an Anthropic Messages reply (SSE or one JSON message).

The CLI is not a plain model API. It has its own tools, its own chat store and its own permission rules. The leg therefore does four extra jobs: it denies all CLI built-in tools, it offers the client tools through a private MCP bridge, it maps each Anthropic conversation to one CLI chat, and it keeps each chat in its own private workspace folder. Most rules in this KB exist to keep those four jobs safe and bounded.

## System Context

Requests flow: resolver (`src/models.ts`) -> request gate (`src/server.ts`) -> `createCursorLeg` (`src/cursor-leg.ts`) -> `CursorRunner` (`src/cursor-runner.ts`) -> CLI child -> `src/cursor-stream.ts` -> reply.

Routing. The `cursor:` qualifier uses only Cursor aliases and follows one alias. `composer` and `grok` also route bare.
Registry names and legacy aliases keep priority. If a family has a verified included version, it selects the newest such version.
The request handler maps the version to a declared CLI ID by effort. An exact CLI ID does not use the effort map.
A bad ID gets the fixed `bad_id` reply.

Billing. `cursorBilling` checks the final CLI ID. Only Composer and Grok have included rows.
The compiled Claude, GPT and Gemini rows are paid only. Verified paid IDs need `providers.cursor.allowPaidModels: true`.
A paid-only family name gets a local 400 before the relay starts the CLI.
If paid models are off, the reply names the paid setting. If paid models are on, the reply asks for a version or CLI ID.
Unknown or unverified IDs get a local 400. The reply states that the model has no verified billing.

The final CLI ID goes into the history hash and the CLI arguments. An effort change that selects a different ID cannot resume the prior chat.

Sign-in. The relay checks the `system/init` event of every run: `apiKeySource` must be `login`, else the run fails with `sign_in_source`. The text doctor checks the first non-empty `status` line. It reports `Logged in` and `Logged in as ...` as signed in, and `Not logged in` as signed out. Other output gives a warning. It prints no account or team text.

Config. `CursorProviderSchema` in `src/config.ts` is a strict object with defaults for timeouts, token caps, the tool window (`toolCallWindowMs`, with a schema ceiling), chat count, idle time and `maxConcurrentRuns`. The whole `providers.cursor` block, `binaryPath` included, is refused in a project `subswitch.config.json` (`PROJECT_REFUSED_KEYS`). A project file must not choose the binary the relay starts.

## Component Architecture

| Module | Job |
|---|---|
| `cursor-contract.ts` | Names, folder names and shared limits. No I/O imports. |
| `cursor-models.ts` | Qualifier, id grammar, base pool set. |
| `cursor-errors.ts` | `CURSOR_ERRORS`: one row per fixed failure (status, type, text, event, `x-should-retry: false`). |
| `cursor-runner.ts` | Binary resolve, private folders, six argv forms, env, process group, capped output readers, `readCursorModels`. |
| `cursor-stream.ts` | Line parser, event schemas, tool watch, SSE translator, outcome and stats. |
| `cursor-handler.ts` | Pure request rules, prompt render, token budget, local `count_tokens`. |
| `cursor-history.ts` | History hash, system digest, tool digest, resume split, tool result match. |
| `cursor-conversations.ts` | Chat map: lock, collision, idle sweep, capacity. |
| `cursor-registry.ts` | Live process groups, unadopted workspaces, legs that owe usage, shutdown. |
| `cursor-workspace.ts` | Private workspace and config folders, run files, MCP approval, startup sweep. |
| `cursor-mcp-list.ts` | `mcp list` preflight with a pass cache. |
| `cursor-mcp.ts` | Stdio MCP bridge child (built to `dist/cursor-mcp.js`). |
| `cursor-usage.ts` | Usage record schema, estimates, recorder. |
| `cursor-leg.ts` | The request lifecycle that joins all of the above. |

Wiring is in `src/server.ts`: `resolveLiveCursor`, `liveCursorDeps`, `liveCursorCommandDeps`, `createCursorProvider` and `closeProviders`. `src/cli.ts` and `src/doctor.ts` use `liveCursorCommandDeps` for the `models` line and the doctor rows.

### The six argv forms

| Form | Argv | cwd | Config folder |
|---|---|---|---|
| `run` | `-p --output-format stream-json --stream-partial-output --model <id> --trust --sandbox enabled` and, on a resume, `--resume <uuid>` | workspace cwd | workspace config (`cursor-config/<port>/<uuid>`) |
| `mcp-enable` | `mcp enable <bridge name>` | workspace cwd | workspace config |
| `mcp-list` | `mcp list` | neutral cwd (`cursor-cwd`) | `cursor-config/<port>/cli` |
| `models` | `models` | neutral cwd | `cli` config |
| `status` | `status` | chat workspace for a turn; neutral cwd for doctor | chat config for a turn; `cli` config for doctor |
| `version` | `--version` | neutral cwd | `cli` config |

`run` checks the model id against the id grammar (`bad_id`) and the resume id against the UUID shape. Only `run` gets a prompt, and it goes on stdin; the other forms close stdin at once. The CLI grows its config folder for each chat, so each workspace owns one config folder and the owner removes both together. The `cli` folder is shared and the startup sweep never removes it.

### Binary and env

`resolveCursorBinary` takes `providers.cursor.binaryPath`, or it searches `agent` and then `cursor-agent` in the absolute entries of `PATH`. The resolved file must be a regular, executable file that the user or root owns. The user or root must own each folder in the resolved path. Only the owner can have write access to the file and these folders. A folder with the sticky bit is an exception. On Linux, group write is also accepted for a file or folder that the user owns, if its group is the private group of the user (`privateGroupOf` in `src/binary-trust.ts`). World write stays refused.

For the standard versioned launcher, the resolver also checks the bundled `node` and `index.js`. The bundled `node` must be executable. A failure gives `binary_missing`. Server code calls the resolver only after the opt-in gate.

The runner sets `PATH` to the binary folder plus the system path. The server spawn wrapper adds `detached: true` so `process.kill(-pid)` reaches the group. It clears `NODE_V8_COVERAGE`. The runner sends SIGTERM on a stop request or when group members remain after the leader closes. If the group has not stopped, the runner sends SIGKILL after `CURSOR_KILL_GRACE_MS`. The runner waits at most 500 ms for pipe closure after SIGKILL, or after a stop request if the group is already gone. At that limit, the runner closes both output streams and settles `exited` with `run_failed`.

### The stream and the tool watch

`createCursorStream` returns `parser` and `translator`; the leg composes `[stdout, parser, translator]` with `pipeline`. The parser caps one line and the line count, checks the cap before each copy, and fails on invalid UTF-8. The translator uses strict Zod schemas for `init`, the assistant text block and tool events. The `assistant`, `thinking` and `result` events, the assistant `message` and the result `usage` carry telemetry: their schemas check the known keys and drop an unknown key (CLI 2026.11.22 added `usage.reasoningTokens`, 2026-12-07; the relay does not map it). A strict telemetry schema made each new CLI key fail every run. In probe mode, a run that ends with `run_failed` also gives `streamRefusal`: the stream check that refused (`line`, `envelope`, `init`, `init_repeat`, `resume_chat`, `chat_order`, `result`, `thinking`, `assistant`, `tool_input`, `no_result` or `tool_window`) and the name-like code, path and keys of its first schema issue. It never holds a value. The live CLI tool event (run 5, 2026-11-29) also has top-level `call_id` and `model_call_id`; the schema accepts them as optional strings of 1 to 256 characters and still refuses any other key. The tool metadata `startedAtMs` and `completedAtMs` accept a non-negative millisecond count, with or without a fraction, or its int64 JSON string (decimal digits, no leading zero, at most 16 digits); the relay does not use them. The kind payload accepts an optional `description` (a string of at most 262144 characters). The MCP call `args` stay a loose object; the relay reads only `providerIdentifier`, `toolName` and `args`, and checks the live fields of run 7 by type and bound: `name`, `toolCallId` and `serverIdentifier` (strings of at most 256 characters), `smartModeApprovalOnly`, `skipApproval`, `argumentsRepaired` and `refuseSavedSecrets` (booleans), and `symbolicPathArguments` (an array of at most 64 items). In probe mode, a tool refusal also carries `shape`: the JSON type class of each field of the event, `tool_call`, the kind payload and its `args` (expected names first, `absent` when missing, at most 16 per level), and the issues of each check run on its own (at most 12 per check). It never holds a value. The fixture `liveTool` has this form. It stops the run on tool events with an unknown top-level type. It counts and ignores other unknown event types. It counts `interaction_query` separately. With `--stream-partial-output`, deltas carry `timestamp_ms`. The full assistant message that comes later has none and is dropped.

Allowed tools are only the bridge tools (`mcpToolCall` with the bridge `providerIdentifier` and a `toolName` in the request tool list) and `getMcpToolsToolCall` (lookup). The first allowed call opens a window of `toolCallWindowMs`. At the end of the window the translator asks the owner to stop the group (`tool_use` stop) and the calls it kept become `tool_use` blocks with fresh `toolu_` ids. A later sibling call in the same turn adds only its name to `lateSiblingNames`. The leg stores those names and tells the model on the next turn that these tools did not run. A max-token stop keeps no calls and marks the turn partial.

Built-in tools. These are the exact denial shapes, taken from real CLI samples (strict objects):

| Kind | `result` must be |
|---|---|
| `readToolCall` | `error.errorMessage` = `Permission denied` |
| `shellToolCall` | `permissionDenied` with `command`, `workingDirectory`, `isReadonly` and `error` = `Command blocked by permissions configuration` |
| `editToolCall` | `readPermissionDenied` with `path` |
| `webFetchToolCall` | `rejected.reason` = `User Rejected` |
| `globToolCall` | `success` with empty `files`, zero `totalFiles`, both truncation flags false |
| `grepToolCall` | `success` with `workspaceResults`, every entry an empty `content` match set |

The `Read(**)` rule filters grep and glob results to empty, so their "denial" is an empty success. A non-empty list or a non-zero count stops the run. `test/fixtures/cursor-events.ts` holds one denial and one near miss for each kind (`builtins`), and `test/unit/cursor-stream.test.ts` runs both.

Final frames. The translator pushes text frames as they come. It holds tool, stop and message-end frames (`holdFinalFrame`) until the leg has seen a valid CLI exit. The leg then writes them (`flushReply`). For `stream:false` the leg collects all frames and folds them with `aggregateFrames`.

### Workspaces and the MCP bridge

`prepareCursorWorkspaces` runs once. It makes the private folders, sweeps the workspace and UUID config folders left by an earlier relay on this port, and returns `create`, `writeRunFiles`, `enable`, `remove` and `folders`. Every folder must be mode `0700`, owned by the user, and not a link (`isPrivateCursorFolder`). The sweep refuses to remove anything if the folder has more entries than its cap (`MAX_SWEEP_ENTRIES`).

A workspace folder holds `.cursor/cli.json`, `.cursor/mcp.json`, `AGENTS.md` (the system text) and `tools.json` (the client tools). `cli.json` allows only the bridge MCP server and denies Shell, Read, Write, WebFetch and every other MCP server. The two fixed files are written once. The two variable files are rewritten for each run through a temp file and `rename`, with mode `0600` and a stat identity check, so a swapped file refuses the run (`state_folder`).

`mcp.json` starts `dist/cursor-mcp.js` with the absolute `tools.json` path as `argv[2]`. If the built entry is missing, `create` returns `mcp_entry_missing`. The bridge loads the tool file once: a normalized absolute path, a regular file, mode `0600`, one link, owned by the user, size under a cap, no symlink (`O_NOFOLLOW`). Each tool may hold only `name`, `description` and `input_schema`. The bridge caps line size and line count and exits at stdin end. It holds no call state.

`mcp enable` runs once for each new workspace, and callers for the same workspace share one result. The approval it makes lives in the Cursor home, outside the config folder, and the relay cannot remove it (known limit).

`createCursorMcpPreflight` runs `mcp list` before workspace work. Each row must be `<name>: ready` or `<name>: Error: <text>`. Any other row, or a row with the bridge name, refuses the request (`preflight_failed`). Only a pass is cached. One shared flight serves all callers, and one caller can stop waiting without killing the shared child.

## Component Interactions

### Start order in `runTurn` (`src/cursor-leg.ts`)

1. The handler view calls `prepareCursorRequest` before it waits for startup. The core receives the prepared request. Inside `withLegLifecycle`, it checks `active` against `maxConcurrentRuns`, then increments `active` (released in `finally`).
2. `registry.closed` check. System digest, tool digest.
3. A turn is user messages plus system text messages, at least one user message; its blocks join in order, so system text becomes prompt text. Claude Code 2.1.332 sends a later system message after the prompt. A new chat is one turn and no assistant message (`newCursorChatTurn`). Any request with an assistant turn is a resume: `splitCursorResume` splits after the last assistant message (the history hash accepts the `system` role), then `conversations.acquire` (it checks and locks in one synchronous turn), then the conversation token budget. A lease with `restart: true` (a tool search added a tool) makes this run a new chat; steps 6 and 7 then act as for a new chat.
4. Render the prompt: `renderCursorPrompt`, with the late sibling note when needed, or `renderCursorHistory` with the full conversation for a restart. The probe prompt check runs here in the live check.
5. Abort check, then the MCP preflight, then the closed check again.
6. New chat: `workspaces.create`. Both: check `status` in the chat workspace with empty stdin. The check must confirm sign-in before `writeRunFiles`. New chat: `enable`. Concurrent checks share one result only for the same workspace. A later turn checks again.
7. Usage estimate, `registry.registerLeg()`, then `runner.start({ kind: "run", ... })`.
8. `observeRun` pipes the stream, writes text frames, waits for the exit, and classifies the run.
9. A full reply on a new chat calls `conversations.insert`, then `registry.adoptWorkspace`. A full reply on a resume calls `lease.finish` with the new progress. A full reply on a restart first calls `lease.replace()`, which removes the old chat, so `insert` works also at `maxConversations: 1`.
10. `finally`: `options.usage.record(sample)` (only when the child started), `queued()`, `lease.finish(completion)` (default `not_started`, so the chat stays usable), and `registry.removeWorkspace(fresh)` for a workspace the map did not adopt.

A refusal at any step before 7 leaves the chat usable. After the child starts, `completion` is `partial`, so an unfinished turn makes the chat unusable (`history_unusable` on the next request) unless a full reply sets progress. A failed restart is the exception: the old chat did not run, so `completion` stays `not_started` and the client can send the same request again.

### Chat identity

`hashCursorHistory(model, messages)` normalizes each message: text and `tool_use` blocks stay, `tool_result` keeps its id and content (not `is_error`), and thinking blocks are dropped. It sorts object keys, bounds depth, and returns a SHA-256 digest. A message shape outside the schema gives `history_mismatch`. The system text digest and the tool list digest are separate fields. A resume with a changed system text or tool list gets its own fixed 400, because a resumed CLI chat does not take a changed system text or tool list. One change is permitted: the old tools keep content and order, and a search in the history found each new tool (`onlyFoundToolsAdded` in `src/tool-search.ts`). `acquire` then gives a lease with `restart: true`.

The tool search forms of Claude Code (`DeferredToolPlaceholder`, `defer_loading`, `tool_reference`) have one owner for all routes: `src/tool-search.ts`. The history hash keeps the raw `tool_reference`, because its text depends on the current tool list. Only the prompt gets the text.

On a full reply the leg hashes the request messages plus the folded assistant message and stores that hash. The next request must carry the same history. `matchCursorToolResults` checks that the last user turn holds one `tool_result` block for each pending call, in any order, then text only. It matches them by ID and returns them in the order of the calls.

The chat map keeps adopted workspaces only. Idle chats go at the next `insert`, `acquire` match or `sweepIdle()`. Capacity eviction skips a busy chat. A retiring chat keeps its slot until the workspace removal ends. The resumed init event must carry the stored chat id (`expectedChatId`), else the run fails.

### Usage

`CursorUsageRecorder` writes `<state>/cursor-usage/<port>/cursor-usage*.jsonl`. Each line is a strict record: version, UTC time and day, `runId`, unqualified model, four token counts, `source` (`result` or `estimate`) and `outcome` (`end_turn`, `tool_use`, `max_tokens`, `stopped`, `error`). The recorder uses the shared writer in `src/private-jsonl-writer.ts`: one fixed queue, a per-record byte cap, rotation, and one warning per writer. A record that fails the schema is dropped. The conversation token total sums input, output and cache write tokens and leaves out cache reads. A run that the CLI does not finish with a `result` event uses an estimate: bytes divided by a fixed ratio, plus a fixed harness amount for a new chat (constants in `src/cursor-usage.ts`).

### Shutdown

`src/cli.ts` calls `closeProviders(deps.providers)` first in its shutdown handler, and closes the HTTP server after it. `createCursorProvider.close` calls `registry.closeAll(PROVIDER_SHUTDOWN_MS)`. The registry kills every live group (the runner owns the signal steps), waits for legs that owe a usage record under a short limit, removes unadopted workspaces, closes the chat map (which removes its workspaces), and flushes usage. One deadline bounds all of it, and every stage runs even if an earlier one used the whole deadline. New requests during close get `relay_shutting_down`.

## Integration Patterns

### Request gate

`providerState` selects the Cursor route. The server uses `cursorNotOptedInHandler` for explicit off, also for an identified over-window request. Every turn needs a positive status check in its workspace before the prompt. The next turn can use a new sign-in. Cursor never switches to Claude.

### Doctor, models and agent scan

Doctor shows `cursor.binary`, `cursor version`, `cursor sign-in` and `cursor paid models`. A binary fault is a FAIL row with the fixed error text. `signed out` fails, `unknown` warns. `subswitch models` prints one Cursor line with separate base pool and paid groups. The paid group shows only when paid models are allowed. `checkAgentModels` in `src/agent-scan.ts` gives an info finding for a paid Cursor pin when paid models are allowed. It also gives a `provider_auto` info finding for an agent pin on an auto-mode Cursor, Kimi or Devin route. Text doctor shows it as one info row. It reads no sign-in and does not change the exit code. These commands use `liveCursorCommandDeps`: one registered runner, no workspace sweep, no usage recorder.

### Errors

Every failure is a `CURSOR_ERRORS` row. Rows carry status, Anthropic error type, text, event name and `x-should-retry: false`. `replyCursorFailure` logs the event name only and renders through `toAnthropicErrorBody` or `toAnthropicErrorSse`, so credential redaction stays at that one render site. After headers are sent, a failure ends the SSE stream with an error frame. A new row needs a `CURSOR_EVENTS` name in `src/provider-events.ts` and a pinned row in `test/unit/cursor-errors.test.ts`.

Two stderr checks exist. A run with no stdout, exit code 1 and stderr that starts with the "Cannot use this model" text maps to `unknown_model`. The sign-in check (`SIGN_IN_TEXT` in `src/cursor-errors.ts`) matches only whole lines of known sign-in texts (for example "Authentication required" or "You are not logged in"). A usage refusal, or any other stderr, gives the general run error. Known limit: no live capture of a Cursor sign-in refusal or usage refusal exists, so the known texts are not proven against a real CLI run. Add a new text only with a real sample.

A start failure has its own reply. `startup_timeout` (event `cursor_startup_timeout`, status 504) means Subswitch did not finish its own setup before `requestTimeoutMs`. It is not the CLI run timeout (`timeout`, "Cursor CLI timed out."). The start replies for `startup_timeout`, `binary_missing` and `state_folder` come from `cursorStartupReply` and add the retry hint.

### Request rules (`src/cursor-handler.ts`)

Pool check first. Then: `stop_sequences` refused, `tool_choice` `tool` or `any` refused, `none` drops the tools, image and document blocks refused (also inside tool results). Sampling and thinking fields do not reach the CLI. `max_tokens` is capped by `maxRunOutputTokens`. Each encoded tool result has a 1 MiB cap. The prompt JSON string plus a 1 KiB event allowance must fit the 4 MiB stdout line cap. If either limit fails, the route returns `input_over_cap` before any CLI start. `count_tokens` is a local estimate and never starts the CLI.

### Live check

`npm run probe:cursor` runs native Claude Code (`claudePrintArgs`) against a private loopback relay. See `e2e/gates/cursor-live-check.ts` and the shared code in `e2e/gates/live-check-shared.ts`.

- The base check has three steps: `plain_stream`, `tool_round_trip`, and `paid_refusal`. `START_CAPS` permits three runs, three status checks, three `mcp list` starts, and two `mcp enable` starts. In `paid_refusal`, `canStart` is false. No Cursor CLI process can start in that step. If any CLI start count changes in `paid_refusal`, `exercise` reports `paid_counts_changed`.
- The `--paid-grok` mode runs `paid_refusal` first, with `allowPaidModels: true`. If it passes, `paid_reply` admits one request on the included model `cursor:grok-4.7-high`. `PAID_START_CAPS` permits one run, one status check, one `mcp list` start, and one `mcp enable` start.
- Consent: `--live` needs a TTY, no CI, and the full cooldown. The base check requires `LIVE_PHRASE`; `--paid-grok` requires its own `PAID_LIVE_PHRASE`. See the [paid consent phrase](../../../e2e/gates/README.md#paid-mode---paid-grok). `--dry-run` skips the live requirements and uses the fake agent and fake client (`cursor-live-fake-client.ts`).
- Preflight refuses a user config with a `cursor` block. It also refuses a missing built bridge entry.
- `cappedStarts` checks the selected cap table before each Cursor CLI start. The wrapper refuses further starts after the first cap hit. `exercise` stops at the first failed step.
- The relay side checks the client: a per-step bearer key, a loopback request cap, a Claude request cap, only POST to the two Messages paths. Claude side requests never go upstream: Messages are refused, `count_tokens` gets a fixed local answer.
- The first request must be a stream of user and system text messages, at least one user message (`isOpening`). The continuation (`isReadContinuation`) is those messages, one assistant `Read` call, a user message with the one result first and only text after it, then optional user or system text messages. The `Read` input (`readInputCheck`) needs the exact package path. An extra key passes only if the Read tool of Claude Code's first request defines it (`readSchemaOf`: declared type integer, number, string or boolean) and the value matches that type. `diagnosis.readInput` records the type class of each input field, the defined extra keys with their declared types, and `exactPath`, never a value. The fake client sends the tool call back with every input key, as Claude Code does. `continuationCheck` returns the first failed check (`roles`, `opening`, `later_turn`, `tool_count`, `assistant_blocks`, `read_call`, `result_shape`, `result_order`, `read_input`, `result_id` or `result_text`). The Read result must be the whole file (raw or numbered), in a string or one text block, and can end with one reminder block of at most 8 KiB, as Claude Code adds to a Read result. Claude Code numbers each line of `text.split("\n")` (`N<tab>` or padded `N→`), so a file that ends with a newline shows one more numbered line with no text; the check accepts that one line and no other extra line. The fake client sends this numbered form (`claudeReadText`). Each tool result fact has `detail` (`resultTextFact`): result and file line counts, `numbered`, `numberFormat` (tab, arrow, other or none), `padded`, `leadingExtra` and `trailingExtra` lines around the file, `reminder`, and `fileInText` after the numbers are stripped. `diagnosis.continuation` records, for the first continuation request, that check and per message the block kinds in order, whether a text block is a reminder, and for a tool result its content form, block count, size class, `is_error` form and text class (`file`, `file_reminder` or `other`), never a value. A refused body records its closed shape (`bodyShape`): stream class, message count, roles and block counts. Each step also records `diagnosis`: admitted Cursor requests, the first leg warn event (only names in `CURSOR_EVENTS`; the probe logger drops all fields), the refusing reply check, and `toolRefusal` from the stream hook `onToolRefusal` (probe mode only): the site of each `tool_not_allowed` path in `watchTool` plus the zod issue code, path and keys, filtered to name-like values. The leg sends a failure after the SSE head as an SSE error; Claude Code then retries the same body without `stream`, which the probe refuses as `body` (no retries).
- In `paid_refusal`, Claude Code can retry the refused request. The step admits the first request and at most three retries, for at most four Cursor requests. Each must get the `not_in_pool` refusal. `diagnosis.paidRequests` holds the closed shape of each request. Claude Code sent three requests in run 12. The fake client sends three requests.
- The probe reply check (`checkReply`) allows one `Read` of `./package.json` or its absolute path and no other tool call or late sibling call. `stopOnBuiltinTool` makes any CLI built-in event stop the run.
- The client starts in a new temp folder that holds only a copy of `package.json`. Its env has a fixed list; the guard `G5` pins the text of that one env literal, and no other live-check file may set the Anthropic client variables.
- Before the cooldown, `claudeReady` starts `claude --version` with the PATH of the steps. A failed start stops the check with `claude_unavailable`.
- The report (`report.json`, private evidence folder) holds fixed fields only: step, outcome, start counts, request counts, usage source, `client` (closed exit facts: failure kind, exit code, signal, answer class) and `refusals` (auth and relay refusal counts, first reason). No client text enters the report.

### Seed mode hook (for a later PR)

The only new chat with a full history is the restart after a tool search (`renderCursorHistory`). No seed mode exists for a lost chat. A later change can act where `runTurn` gets `history_mismatch` from `conversations.acquire` (or from `splitCursorResume`). Keep every other resume fault unchanged. A new chat renders its prompt before the preflight and passes it to `observeRun`, so a seeded prompt can use the same path.

## Constraints

- No Cursor credential is read, stored or sent by the relay. Sign-in belongs to the CLI.
- The CLI can only reach the client tools through the bridge. The `--sandbox enabled` flag, the `cli.json` deny rules and the built-in watch are separate controls. Keep all of them.
- The leg uses the user's subscription sign-in. Paid Cursor models are off by default. To use them, set `allowPaidModels` to `true`. The base pool is the exact compiled set.
- A project config file can not set `providers.cursor`, so a cloned repository can not pick the binary or turn the route on.
- Resolve the model once, before routing. The canonical id keys the chat, and the typed name feeds logs only.
- All client-visible errors go through the one render site. Build no error JSON by hand in the leg.
- A prompt or one Read allow rule does not bound what a paid agent can read. The live check starts the client in a folder with only the allowed file and keeps the limits at the relay.

## Anti-Patterns

### KB-AP-1, KB-AP-2: runner and flag guards

`test/unit/source-text-guards.test.ts` holds the Cursor guards: `cursorSourceViolations` (no `child_process` in `cursor-*` files, an import allow list for `cursor-mcp.ts`, `createCursorRunner` only in `src/server.ts`) and `forbiddenCursorFlag`. Each guard has a positive control that feeds it a bad sample. When you change a guard, keep its control. Also, `test/helpers/deny-exec-file.ts` is a preload that refuses `child_process` calls in test children, except the fake Cursor agent when `SUBSWITCH_TEST_CURSOR_FAKE=1` is set.

### KB-AP-3, KB-AP-4: CLI data stays local

The CLI can print paths, model text, tool arguments and the user's chat id. Log lines carry event names only. The stream gives the owner a code and an event name, never CLI text.

### KB-AP-5: the bridge import graph

The bridge runs under the CLI, not under the relay. If it imports a relay module, the child loads the config, the logger and more, and the import guard fails. Copy the few helpers it needs.

### KB-AP-6: `models` on the request path

`readCursorModels` is uncached and starts a process. A leg test proves the request path never runs `models`. Doctor and the `models` command call it once each.

### KB-AP-7: fixtures

A shared behavior (lifecycle, writer, reply ids) has its tests in provider-neutral files (`test/unit/leg-lifecycle.test.ts`, `test/unit/private-jsonl-writer.test.ts`, `test/unit/message-reply-ids.test.ts`). If the Cursor tests held them, removing Cursor would remove the guards silently. Guard `G4` checks that the `FAKE-CURSOR` marker is only in `cursor-*` files.

### KB-AP-8: abort without a prior check

`observeRun`, `readCursorCommandOutput` and the preflight check `signal.aborted` before they add a listener, and they keep every wait bounded by an exit, a close or an abort. A new wait in the leg needs the same form, and a test with an already aborted signal.

## Gotchas

### KB-INV-3: env and the source guards

The env guard (`test/unit/source-text-guards.test.ts`) refuses `Object.entries` on an env object and any `shell:` key in `src/server.ts`. The runner uses the copy plus `Object.keys` plus `Reflect.deleteProperty` form, the same form as the Together key scrub. A spread of `process.env` into a child is also wrong: it passes every variable. The runner env must not hold the user's `ANTHROPIC_*` or Cursor key variables.

### KB-INV-5: eighth, not ninth

An early version stopped at the ninth denial. The code stops when the count reaches the limit, so the eighth denial stops the run. Test with exactly seven denials (run goes on) and eight (run stops). The CLI reply for each denied call is its own event pair (`started`, then `completed`), so a test feeds both.

### KB-INV-6: the fail-closed paths

Four exits exist: a `result` event, the max-token account, the end of the tool window, and the stream flush. A new exit must call `requireBuiltinDenials`. A test per exit with a pending built-in tool is the proof. Also remember that a built-in tool may start during the tool window, so `endWindow` checks it too.

### KB-INV-7: `tools/call` has no answer

The bridge returns nothing for `tools/call` and for any message without an `id`. `tools/list` gives each tool's client `input_schema` unchanged as `inputSchema`, `required` included. The relay does not check a CLI tool call against that schema and does not rename keys: it passes the call to the client unchanged. Claude Code checks the input and sends an `is_error` tool result, and the resume prompt gives that result to the CLI model, so it can call again. A relay-side refusal could only end the turn, because the bridge never answers `tools/call`. This is on purpose. The CLI waits, the relay stops the group at the end of the window and returns the call to the client as a `tool_use` block. A bridge that answered would run the tool with an empty result inside the CLI.

### KB-INV-8: collisions and partial runs

Two live chats with equal history hashes (for example two identical first turns) both become unusable, and the next request on either gets `history_unusable`. A partial run (stopped by a client abort, a timeout or a token stop) also makes the chat unusable, because the CLI chat and the stored history differ. A refusal before the child starts finishes the lease as `not_started` and keeps the chat usable. After the child starts, a missed `finish` call would leave the chat locked (`busy_chat`) until idle removal.

### KB-INV-9: leg ticket and usage

`registerLeg` happens before `runner.start` and its returned function runs in `finally`. The registry waits on open tickets at shutdown so the usage line is queued before the flush. If a refusal comes before the ticket, no usage line exists, because no process started.

### KB-INV-10: sweep after bind, and the retry of a failed start

If a relay cannot bind, it must not sweep the port's folders. The `listening` event supplies the port for the later `startCursor` call. A valid Messages request waits for the shared preparation or leaves on client close.

A failed start is not kept until a restart. `createCursorProvider` in `src/server.ts` stores `retryAt` (the monotonic `now()` plus `CURSOR_START_RETRY_DELAY_MS`) only for a retryable code and only while the provider is not closing. `startCursor` returns the kept result while `now() < retryAt`, while `stopPreparing` is set (an earlier prepare is not finished), and after close. A start timeout ends the reply wait but the old workspace sweep can still run, so the next attempt waits for that sweep to end, and a late result from the old attempt is dropped (it loses the race with `stopped`, and `prepare` checks `signal.aborted`). Health, bind, reload and `count_tokens` never trigger a retry. Tests use `deps.now`, so no test waits for real time (`advanceCursorClock` in `test/integration/config-reload.test.ts`). While a fault stays, each request in the interval gets the kept failure reply, and only one new attempt runs for each interval.

The tests in that file pin these cases: no retry one millisecond before the deadline, a retry at the deadline on a valid Messages request, a retry after a `state_folder` fault, a start timeout that does not overlap the old sweep or use its result, and no retry after provider close.

The close test starts the relay as a child process and proves a clean exit (code 0, no signal) with a retry pending. Do not run it in-process. A hung test run that holds the shared test lock blocks every later run, so the child proves the exit under its own deadline. A child that the test can kill cannot hold the lock.

### KB-INV-11: shutdown order

The registry waits for group cleanup before it removes unadopted workspaces and closes the chat map. One deadline limits all shutdown steps. If group members remain when the leader closes, `exited` waits for the SIGKILL step. The relay can signal only members of the original process group.

### KB-INV-12: usage writer

The writer drops a record over its byte cap or when its queue is full, and gives one warning for the writer, not one per code. The directory must have a private parent chain up to `privateRoot`. A state folder with loose modes makes the write fail and gives the unavailable warning. The reply is not affected.

### KB-INV-14: request and diagnostic tests

A test that expects no relay start at bind or reload needs a valid Cursor request as a positive control. For text diagnostics, run the same command with a configured block and check for the expected call. The `SUBSWITCH_TEST_FS_WATCH` preload records file system calls. See `test/integration/cursor-cli.test.ts`, `test/integration/cursor-wiring.test.ts` and `test/integration/server-wiring.test.ts`.

### KB-INV-15: the refusing dep

`refusingProviderDeps` lists `cursor.prepare` in `refused` and throws. A test that expects a clean no-call result checks that `refused` is empty. A test of the real leg uses `missingCursorBinaryDeps` for the missing-binary path, or a `prepare` that returns a fake-agent runner (see `test/helpers/cursor-fake-agent.ts`: its scenario file picks the reply by the last line of the prompt on stdin).

### KB-INV-16: native client in the live check

The check runs native Claude Code. A Claude Code version change can break the request shapes. The base check uses `START_CAPS`. The `--paid-grok` mode uses `PAID_START_CAPS`. In both modes, no Cursor CLI process can start in `paid_refusal`. Both modes cap Claude side requests, loopback requests, output tokens, and run time. The check fails on a cap breach and does not retry. The wrapper refuses CLI forms outside the keys of `START_CAPS`.

### Sign-in check cancel (`test/unit/cursor-sign-in.test.ts`)

Tests pin the cancel rules of the shared status check. One waiter that cancels gets `unknown`, and the shared check goes on for the other waiters. When the last waiter cancels, the check stops the child once and the run slot waits for the child exit before it frees. A cancelled caller never starts a check.

### Other checks to remember

- Each Cursor change needs a RED run against a named mutation before you trust the test. Run the mutation in a copy of the tree.
- A change to a constant value in code (a cap, a window, a default) needs a sweep of the docs by value: `docs/providers/grok.md`, `docs/configuration.md`, `docs/limits.md`, `SECURITY.md`, `subswitch.config.example.json` and `e2e/gates/README.md` state some of them.
- The live CLI output shapes in this KB come from spike samples of one CLI release. The fake agent proves the relay logic. It does not prove the CLI shape. Re-check a shape against a real sample before you change a denial schema.

## Key Files

- `src/cursor-leg.ts` - request lifecycle, `observeRun`, `runTurn`, `createCursorLeg`, `replyCursorFailure`
- `src/cursor-runner.ts` - binary resolve, argv union, env, process group, `readCursorCommandOutput`, `readCursorModels`
- `src/cursor-stream.ts` - line parser, strict event schemas, denial shapes, tool window, SSE frames, `msg_cursor_` ids
- `src/cursor-history.ts`, `src/cursor-conversations.ts` - chat identity, lock, collision, idle and capacity
- `src/cursor-registry.ts` - live groups, unadopted workspaces, leg tickets, `closeAll`
- `src/cursor-workspace.ts`, `src/cursor-mcp.ts`, `src/cursor-mcp-list.ts` - private folders, run files, bridge, preflight
- `src/cursor-usage.ts`, `src/private-jsonl-writer.ts` - usage record and the shared private writer
- `src/cursor-errors.ts`, `src/cursor-contract.ts`, `src/cursor-models.ts`, `src/cursor-handler.ts` - fixed replies, shared limits, model grammar and pool, request rules
- `src/server.ts` - `resolveLiveCursor`, `liveCursorDeps`, `liveCursorCommandDeps`, `createCursorProvider`, `closeProviders`
- `src/doctor.ts`, `src/cli.ts`, `src/agent-scan.ts` - doctor rows, models line, paid pin info finding
- `e2e/gates/cursor-live-check.ts`, `e2e/gates/cursor-live-fake-client.ts`, `e2e/gates/live-check-shared.ts` - live check and shared gate parts
- `test/helpers/cursor-fake-agent.ts`, `test/fixtures/cursor-events.ts`, `test/helpers/server-deps.ts`, `test/helpers/deny-exec-file.ts` - fake CLI, synthetic records, refusing deps, exec preload
- `test/unit/source-text-guards.test.ts` - env, runner, flag, import and live-check guards

## Related

- `.devflow/features/codex-leg/KNOWLEDGE.md` - the shared translated-leg lifecycle (`withLegLifecycle`, `collectFrames`), provider events and the Kimi opt-in pattern that the Cursor gate copies
- `.devflow/features/cli-ux/KNOWLEDGE.md` - doctor, `models`, the `detectConfiguredProviders` owner and the live check client folder rule
- `src/translated-leg.ts`, `src/provider-events.ts`, `src/provider-opt-in.ts`, `src/private-file.ts`
