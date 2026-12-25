---
feature: cursor-leg
name: Cursor SDK leg
description: "Use when changing the Cursor route: the Grok Build SDK host process, its private channel, sign-in, model table, held tool calls, chat policy, usage lines, error rows, doctor row or live check. Keywords: cursor, grok-build, sdk, host, held, login."
category: architecture
directories: [src/cursor-, src/server.ts, src/acp-conversation.ts, src/acp-leg.ts, src/doctor.ts, src/doctor-json.ts, e2e/gates/cursor-live-check.ts, test/helpers/cursor-fake-sdk.ts, test/helpers/cursor-fake-host.ts, test/helpers/cursor-leg-fixture.ts]
created: 2026-11-29
updated: 2026-12-25
---

# Cursor SDK leg

## Rules
- **KB-INV-1** The SDK runs only in the host child process (`src/cursor-sdk-host.ts`). The relay never evaluates SDK code. Only `src/cursor-sdk-loader.ts` names the package, and only `src/server.ts` starts the host (`liveCursorHostDeps`). Source guards check both.
- **KB-INV-2** The host gets a closed env: `USER`, `LOGNAME`, `LANG`, `LC_*`, `TMPDIR`, a private `HOME`, a `PATH` with no program, `CURSOR_DATA_DIR` (the private store of the host), `NO_OPEN_BROWSER` and the compiled model catalog. A key from `CURSOR_API_KEY` goes only in the `hello` message of the private channel (descriptor 3).
- **KB-INV-3** `blockPrograms` runs in the host before any foreign code loads. Each program start fails as "not found". No caller value goes into a start.
- **KB-INV-4** No SDK text, key or SDK ID leaves the host. The channel carries closed codes, model text, tool calls, counts and the sign-in URL. Replies and logs use fixed rows.
- **KB-INV-5** `src/cursor-sdk-errors.ts` has the only read of SDK error text, one phrase check that gives a yes or a no. A known error code comes before the error class.
- **KB-INV-6** The agent has no tool of its own: `tools: ["mcp"]`, no MCP server, no setting source, an empty file system and no agent retry. Claude Code's tools are custom tools. An event for any other tool stops the run (`foreign_tool`).
- **KB-INV-7** A tool call is HELD. The SDK call waits in the host while Claude Code runs the tool. The same run then gets the native result with its error mark. Each held call settles one time.
- **KB-INV-8** Only the calls of one model step are with the engine at a time. Calls of a later step wait. A call of a finished step stops the run (`late_tool_call`).
- **KB-INV-9** A chat is identified by content only: final model ID, normalized history, system digest, tool digest. No header or client ID picks a chat.
- **KB-INV-10** Each case that the relay can not continue gives a new chat with the full history, not an error. Exceptions: a changed system text or tool list in a matched chat, and the token limit. These give 409.
- **KB-INV-11** The relay never sends a failed request to Cursor again, never changes it, and never uses another model or provider.
- **KB-INV-12** One host serves all chats of a relay. The first request that needs it starts it. Bind, reload, health and `count_tokens` start nothing. A start fault is kept for `CURSOR_START_RETRY_DELAY_MS`. No timer tries again.
- **KB-INV-13** Subswitch accepts exactly one SDK version (`REVIEWED_VERSIONS`), equal to the pin in `optionalDependencies`. It accepts only the npm global and the npx install layouts.
- **KB-INV-14** The route sends the complete set of params for each model from the compiled table. A model that is not in the table is refused.
- **KB-INV-15** All state is below `<state>/cursor-sdk` with mode 0700. The state folder must be private and outside a git repository. A command never sweeps.
- **KB-INV-16** Each run queues one usage line with a new `runId`. No disk wait is on the reply path. A reply ID starts with `msg_cursor_`.
- **KB-INV-17** The live check uses native Claude Code and the installed package. It stops at the first failed scenario. The dry run uses the fake SDK and is no live evidence.
- **KB-AP-1** Do not load `node:child_process` in a `src/cursor-*.ts` file. The one exception is `cursor-program-block.ts`.
- **KB-AP-2** Do not use the SDK options `force` or `systemPrompt`, or the name `CURSOR_HOST_APP_NAME`. A guard refuses them.
- **KB-AP-3** Do not use HTTP 400 or 422 for a chat fault that a client can correct with a new message. Use 409.
- **KB-AP-4** Do not write a rule that only the Cursor route needs into the shared engine by name. Add a policy field. A guard refuses provider names in the shared ACP files.
- **KB-AP-5** Do not put Cursor test data (the `FAKE-CURSOR` marker) in a shared test file. Do not put a shared rule only in a Cursor test file.
- **KB-AP-6** Do not add an abort listener without a prior `signal.aborted` check.
- **KB-AP-7** Do not start the SDK, a host or a network call in `doctor --json`.

## Overview

The Cursor leg gives Claude Code access to Cursor models through the user's Cursor plan. It uses the official SDK `@cursor/sdk`, also named the Grok Build SDK. Names are `cursor:<id>`, `grok-build:<id>` or a bare Cursor family.

The SDK is an agent, not a model API. It wants to own the loop: it calls a tool, waits for the result, and calls the model again. Claude Code also wants to own the loop. The leg joins them. It gives Claude Code's tools to the SDK as custom tools. When the SDK calls one, the leg ends the Anthropic reply with `tool_use` and keeps the SDK run open. The next request brings the result, and the same run goes on.

The conversation engine is shared with the Antigravity and Devin routes (`src/acp-conversation.ts`, `src/acp-leg.ts`). The Cursor code gives it a session, a policy and error rows. The word ACP in those files is history: the Cursor route does not speak ACP.

## System Context

Requests flow: resolver (`src/models.ts`) -> request gate (`src/server.ts`) -> `createCursorView` -> `createCursorLeg` -> shared reply leg and engine -> `startCursorSession` -> `CursorHost` client -> private channel -> host child -> SDK.

**Routing.** `cursor:` and `grok-build:` are one namespace. The prefixes have one owner, `src/cursor-models.ts`. Printed names use `cursor:`; JSON reports give `aliasQualifier`. One Cursor alias hop is permitted. An alias key of another provider can not take a Cursor prefix. A bad ID gets the `CURSOR_BAD_MODEL_ID` row.

**Billing.** `checkCursorModel` maps a version to a compiled ID by effort and then checks its billing. Only Composer and Grok have included rows. Verified paid IDs need `allowPaidModels: true`. An unknown ID always gets a local 400. The check runs for each request, so a reload applies to the next tool result too. Before a refusal, `endHeldBy` ends the held run that the refused body answers. Without it, the run holds its slot until the hold limit.

**Sign-in.** `selectCursorAuth` takes `CURSOR_API_KEY` first, then the stored sign-in in the private SDK home. A malformed key is refused and never falls back to the stored sign-in, because a silent change of account is worse than an error. The host reads the stored file. The relay checks only its presence. `subswitch login cursor` runs the browser sign-in of the SDK in a host that starts with no key, so a bad old sign-in can not stop the new one. The SDK gives the key a life of 90 days.

**Config.** `CursorProviderSchema` is strict. The whole block is refused in a project config, so a cloned repository can not turn on paid models. `binaryPath` still parses and has no effect. `warnIgnoredBinaryPath` logs one warning at start and at each accepted reload. It reads the config of the file, because the effective config loses the key after the first start.

## Component Architecture

| Module | Job |
|---|---|
| `cursor-models.ts` | Prefixes, ID grammar, compiled SDK table, billing, catalog JSON for the SDK |
| `cursor-handler.ts` | Model and billing check, output cap, local `count_tokens` |
| `cursor-errors.ts` | All fixed rows: bad ID, model errors, session errors, command texts, start retry delay |
| `cursor-leg.ts` | The leg over the shared engine, and the view of one config |
| `cursor-profile.ts` | Restart settings, engine limits, `CURSOR_POLICY` |
| `cursor-session.ts` | One chat as an engine session: prompt, events, cancel, rotation, stop |
| `cursor-session-calls.ts` | Held and waiting calls of one run in the relay, hold timer |
| `cursor-session-usage.ts` | Counts of the SDK joined with estimates |
| `cursor-usage.ts` | Usage record schema and recorder |
| `cursor-auth.ts` | Choice of key or stored sign-in, local presence check |
| `cursor-host.ts` | The host client: shared start, kept start fault, one connection |
| `cursor-host-connection.ts` | The channel in the relay: operations, deadlines, heartbeat, kill |
| `cursor-host-run.ts` | The event queue of one run |
| `cursor-host-protocol.ts` | Closed message schemas, size and depth limits, line codec |
| `cursor-host-folders.ts` | Private folders, repository check, sweep, host env |
| `cursor-sdk-loader.ts` | Finds and checks the SDK install, gives checked exports |
| `cursor-sdk-host.ts` | Entry of the child: blocks programs, silences output, checks folders, shutdown |
| `cursor-program-block.ts` | Replaces each program start function |
| `cursor-sdk-chats.ts`, `cursor-sdk-run.ts` | One agent, store and run for each chat |
| `cursor-sdk-calls.ts` | Binds each SDK call to its event and holds it in the host |
| `cursor-sdk-events.ts`, `cursor-sdk-output.ts` | Reads SDK events, joins small text parts |
| `cursor-sdk-commands.ts`, `cursor-sdk-sign-in.ts` | Sign-in state, model list, login, checks of the stored file |
| `cursor-sdk-errors.ts` | SDK fault to closed code |
| `cursor-sdk-bounded.ts`, `cursor-sdk-stores.ts` | Bounded waits, removal of old stores |
| `cursor-login.ts`, `cursor-command.ts` | The login command, a host for one command |

`src/server.ts` has the wiring: `liveCursorHostDeps`, `liveCursorCommandHost`, `createCursorProvider`, `warnIgnoredBinaryPath`.

### The SDK install

The loader checks the install in the relay without evaluating it, and checks the root again in the host. It checks the version, the export form, and the owner and mode of the files and folders. On macOS it accepts the shared `lib` folder of Homebrew (`src/binary-trust.ts`).

Layouts are closed: `<prefix>/lib/node_modules/subswitch` with the SDK in its own `node_modules`, and `_npx/<16 hex>/node_modules/subswitch`. A project install or a source checkout is refused, because files in a project can come from a cloned repository. The live check therefore installs into an npx tree. A missing SDK and an incompatible SDK are different rows, because the user does different things.

A new SDK version needs a review of each fact that this file gives about the SDK. Change the pin and `REVIEWED_VERSIONS` together.

### The private channel

One JSON message for each line, on descriptor 3, in both directions. Each schema is strict. Limits are in `CURSOR_CHANNEL_LIMITS`. Each command has a higher operation ID than the last one. Each host has a generation number, and the reader discards messages of an old generation. A wrong form, order or generation stops the host, because after it no message can be trusted.

The connection gives each operation its own deadline (`CURSOR_HOST_DEADLINE_MS`). The host has shorter limits, so a passed deadline means a broken host. A heartbeat finds a host that hangs. Its limit counts from the moment when the heartbeat goes out, so a clock jump between two heartbeats does not stop a healthy host. The channel reader never waits for a client: a slow client that fills its queue loses its run (`client_too_slow`), and the other chats go on.

### The host

The parent gives three folders below `<state>/cursor-sdk`: a shared `home`, and for each scope a `cwd`, a `path` with no program and a `store/<uuid>`. The scope is the relay port, or `commands`. The home is shared so that one login serves each relay. The store is for one host, and the client removes it when the process is gone.

A relay sweeps the stores of its own port before the first start, because a crash can leave chat text on disk. It does not sweep when it took the port in a handover, because the old relay can still use its store. The same sweep removes `cursor/<port>` and `cursor-config/<port>` of its own port, which earlier versions left. It keeps the shared parents, `cursor-cwd` and the folders of other ports, because a relay of version 0.17.0 can still use them. A command never sweeps, because another command can run at the same time.

The SDK writes a transcript of each chat below `CURSOR_DATA_DIR`, so it goes away with the store. One path of SDK 1.6.1 always uses `HOME`. So the sweep and the stop also remove `home/.cursor/projects/<name of this cwd>`. After a handover the project folder stays. The stored sign-in never moves.

The host is not a sandbox of the operating system. It limits what the SDK does by default. It does not stop hostile code with the rights of the user. State this limit in each public text about the route.

### Models

The table gives one SDK variant for each compiled ID, with all params. The SDK fills an absent param with its own default, and that default can be a more expensive variant. `CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON` gives the SDK the same table, so it does not ask for a list at each start. Only text `subswitch models` asks for the account list. It has no billing field, so it does not show what a plan includes.

### Chat policy (`CURSOR_POLICY`)

| Field | Reason |
|---|---|
| `limitScope: "reply"` | One run spans many replies. A limit for the run would count the time in which the user reads a permission prompt. |
| `fullSlots: "release_oldest_held"` | A held run uses a slot. An abandoned one must not block a new request. |
| `rotation: true` | A long run moves to a new one before the hard limits of a run, at the next tool results. The token total goes with it. |
| `lostResults: "restart"` | A result that comes too late must not end the user's session. |
| `repeat: "any"`, `provider_refused` | An equal request must not send a refused text again for a short time. |
| `keepStartFault: false` | The host client owns the start wait. A fault of one chat must not stop the other chats. |
| `reuseAfterCancel: true` | The SDK keeps a consistent chat after a confirmed cancel. |

The view lowers `max_tokens` to the cap of the config. The engine cap stays 128,000, because the config can change while a chat is open.

### Tool calls

1. The SDK calls a custom tool in the host. `createToolCalls` waits up to 5 s for the matching event, because the call and its event can come in either order.
2. The host sends the call with its model step. The relay holds it and closes the call window `toolCallWindowMs` after the first call of the step.
3. The engine ends the reply with `tool_use` blocks and fresh `toolu_` IDs.
4. The next request brings the results. Each one goes to its own call. User text after the results goes into the last result, because the SDK has no other input during a run.
5. After the last answer, the calls of the next step go to the engine.

The relay ends a hold at 30 minutes, or at `conversationIdleMs` if it is shorter. The host has a second limit at 31 minutes. At a cancel, the host gives its fixed error to each open call. It never gives an invented result.

The SDK lets the model read the form of a tool before its first use. The host does not show this read to the client. It costs one more model call.

## Component Interactions

**Start.** `CursorHost.create` checks the sign-in, finds the SDK, makes the folders, starts the child and sends `hello`. Requests at the same time share one start.

**Later prompt.** The session calls `host.check` before each prompt after the first. After a sign-out, the next prompt gets `signed_out`, but a held call still takes its result. After a new sign-in, an old chat is not used, because its agent keeps the old key. If the host or the sign-in of an idle chat is gone, the engine starts a new chat with the full history in the same request (`AcpSession.resume`). It does this only before the prompt goes out. A fault after the send is final. An idle chat with no host takes no slot.

**Cancel.** A client close cancels the run one time. The chat is busy until the SDK confirms the end. If the SDK does not confirm in 5 s, the host stops, because the run can still use the account. All its chats end.

**Reload.** A view holds `allowPaidModels` and `maxRunOutputTokens`. All views use one leg. The other keys need a restart (`cursorRestartSettings`).

**Shutdown.** The provider closes the leg and the host at the same time. Each has a limit below that of the relay. The host cancels, waits for the last counts, closes the agents and removes its store. The usage flush comes after the leg.

**Relay handover.** Open chats do not move. The new relay gets a tool result, finds no chat, and starts a new one with the full history.

## Integration Patterns

### Errors

Add a row to `CURSOR_SESSION_ERRORS`, an event name to `CURSOR_EVENTS`, and a pinned row to `test/unit/cursor-errors.test.ts`. Chat faults use 409, because Claude Code sends other forms of a request after a 400 or 422, and each form can cost a model call. Rows have `x-should-retry: false`. Only a start fault and `eviction_pending` have a `retry-after` value.

A provider refusal is a normal result for the user. The text says what Subswitch did not do. If the SDK phrase changes, the user gets `provider_error`. Do not make the phrase check wider without a real sample.

### Doctor, models and login

- Text `doctor` starts a command host only with an enabled block. It shows the SDK version and the sign-in, and it sends nothing to Cursor.
- `doctor --json` uses local checks only. The Cursor row has `sdk`: `present`, `absent`, `incompatible` or `unknown`. An expired stored sign-in still shows `signed_in`, because the command does not open the file.
- `subswitch models` checks the sign-in before the SDK, then asks for the account list. `models --json` starts nothing.
- `withCursorHost` stops the host of a command, also after a signal.

### Usage

One record for each run, not for each reply. The SDK gives the count of a model call only after its tools end. A tool reply therefore shows the last count plus an estimate of all later bytes. A record is `result` only if each model call has a count. The conversation total sums input, output and cache writes, without cache reads. It goes on over a rotation.

### Live check

See the [Cursor live check](../../../e2e/gates/README.md#cursor-live-check). `cursor-live-check.ts` runs it, `cursor-live-scenarios.ts` has the samples, `cursor-live-guard.ts` reserves model calls before each send, and `cursor-live-observe.mjs` records the hosts and program starts of the child. If a Claude Code version changes the request shape and the check refuses it, keep the report. Do not widen the check to get a pass.

One live check passed on 2026-12-25 with Claude Code 2.1.358 and `cursor:grok-4.7` at low effort: file reads, a plugin tool through tool search, text during the work, and a list of denied commands. File edits, Bash, subagents, auto mode, cancel, a usage limit, an expired key, long sessions, other models and other efforts have no live evidence.

## Constraints

- The route uses the user's own Cursor plan. Paid models are off by default. Subswitch can not see on-demand charges after the included usage ends.
- The SDK is an optional dependency. Each other route must work without it, and no relay module may import it. npm ignores `--omit=optional` for the dependencies of a global package (npm/cli issue 8284), so a user can not leave the SDK out with it. The smoke test removes the SDK folder for its test with no SDK.
- The SDK license does not permit a copy in this package. Do not bundle, patch or vendor SDK files.
- Request limits: no image, no document, no `stop_sequences`, no forced `tool_choice`. A tool name has 1 to 128 letters, digits, underscores or hyphens, and is not `task`.
- The host env has no proxy names, so the route has no proxy support.
- The SDK sends its own telemetry. No option to turn it off was found in version 1.6.1.

## Anti-Patterns

### KB-AP-3: 400 for a chat fault

The first form of the route used 400. Claude Code answered with changed copies of the same request. 409 stops this. Keep 400 for a request that is wrong in each form, such as an image.

### KB-AP-4: provider rules in the engine

The engine serves three routes with different rules. A provider name or a special case in it changes the other routes. Add a policy field with a default that keeps the present behavior, and test each value in the shared engine tests.

### KB-AP-5: where a test goes

If a Cursor test holds a shared rule, a removal of Cursor removes the rule without a sign. Shared tests are in neutral files, for example `test/unit/leg-lifecycle.test.ts` and `test/unit/private-jsonl-writer.test.ts`. Guard G4 finds the marker in a wrong file.

### KB-AP-6: abort without a prior check

A listener on an aborted signal never fires, and the wait hangs. The slot of a chat can go while the host makes the chat, so `startCursorSession` checks the signal again after the create.

## Gotchas

- **KB-INV-3:** `node:child_process` has more than one door. An ESM import reads its own copy of the exports, and the `ChildProcess` class can start a program alone. The block covers both. `test/integration/cursor-process.test.ts` checks each form before and after the SDK import.
- **KB-INV-7:** The final status of a held call goes to the engine only after the engine released the call. An earlier status looks like the loss of the call.
- **KB-INV-7:** An SDK event can have no tool name. Then only a call of a custom tool shows that the tool is ours. The host waits 5 s for it and then stops the run.
- **KB-INV-9:** Two sessions with equal content match one chat. The second request at the same time gets 429. This is a limit, not a fault.
- **KB-INV-10:** A tool search in Claude Code adds tools to the list. This gives a new chat with the full history, because an SDK agent can not take a new tool list. `src/tool-search.ts` owns the forms of the tool search.
- **KB-INV-12:** A kept start fault answers each request for 30 s, also after the user corrects the cause. The texts for sign-in and start faults name this wait.
- **Late counts:** The counts of a cancelled run can come after its end message. The host waits up to 2 s for them. A record without this wait shows an estimate.
- **Timeout and slots:** After a reply timeout, one more run than `maxConcurrentRuns` can start until the cancel ends, for about 5 s.
- **Usage queue:** The writer queue has 32 records. A relay that stops with more records loses the rest.
- **Host memory:** The host has no heap limit. A host that stops ends all chats, and the next request starts a new one.
- **Refusal in text:** A model can write a refusal as normal text. The relay passes it through and does not classify it.
- **Values in documents:** `README.md`, `SECURITY.md`, `subswitch.config.example.json` and `e2e/gates/README.md` state limits and defaults. After a change of a constant, search the documents for the old value.

### Tests

- `test/helpers/cursor-fake-host.ts` replaces the host client. Use it for relay behavior.
- `test/helpers/cursor-fake-sdk.ts` makes a scratch install with a fake SDK for a real child process. Use it for the loader, the host and the channel.
- `refusingProviderDeps` in `test/helpers/server-deps.ts` records `cursor.createHost` and throws. A test that expects no start checks that the list is empty. It also needs a valid Cursor request as a positive control.
- Tests give the clock (`CursorHostClock`), so no test waits for 30 s or 30 minutes.
- Compare large buffers and texts by length and hash. A failed `assert.deepEqual` on a large value can use all memory.
- A test process may connect only to this machine. Do not mutate that network guard in a mutation run.
- Run a new test against a named mutation before you trust it. Use a copy of the tree.

## Key Files

- `src/cursor-session.ts`, `src/cursor-session-calls.ts` - the join between the SDK loop and the client loop
- `src/cursor-profile.ts` - policy and engine limits
- `src/cursor-host.ts`, `src/cursor-host-connection.ts`, `src/cursor-host-protocol.ts` - host client and channel
- `src/cursor-sdk-host.ts`, `src/cursor-sdk-chats.ts`, `src/cursor-sdk-run.ts`, `src/cursor-sdk-calls.ts` - the child
- `src/cursor-sdk-loader.ts`, `src/cursor-program-block.ts`, `src/cursor-host-folders.ts` - install check, program block, folders
- `src/cursor-errors.ts`, `src/cursor-sdk-errors.ts` - fixed rows and fault codes
- `src/acp-conversation.ts`, `src/acp-leg.ts` - the shared engine and reply leg
- `test/unit/source-text-guards.test.ts` - package name, host start, error text, options and `child_process` guards
- `test/integration/cursor-leg*.test.ts`, `test/integration/cursor-sdk-host-life.test.ts`, `test/unit/cursor-session*.test.ts` - behavior tests

## Related

- `.devflow/features/codex-leg/KNOWLEDGE.md` - the shared translated-leg lifecycle and provider events
- `.devflow/features/cli-ux/KNOWLEDGE.md` - doctor, `models`, login and the live check client folder rule
- `src/tool-search.ts`, `src/private-jsonl-writer.ts`, `src/binary-trust.ts`, `src/routing/state-dir.ts`
