# Security Policy

## Reporting a vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Report privately via GitHub's
[private vulnerability reporting](https://github.com/dean0x/subswitch/security/advisories/new).
This routes the report to the maintainer confidentially and lets us collaborate
on a fix before disclosure.

Please include, where possible:

- A description of the issue and its impact
- The affected component (router, Codex leg, auth manager, response translator)
- Steps to reproduce
- The version (`git rev-parse HEAD`) and your platform

We aim to acknowledge reports within a few days.

## Supported versions

subswitch is pre-1.0. Security fixes are applied to the latest release only; please
update to the newest commit before reporting.

## Security model

subswitch is a **loopback-only development proxy**. Its intended clients are the developer's own tools on the same machine.
It connects Claude Code to `api.anthropic.com` and the Codex backend.
Direct Together AI requests require a `providers.together` block. An active metered redirect permits Together only for that rule.
Global Kimi, Cursor and Grok Build can serve direct requests without provider blocks.
See [Grok Build sign-in](#grok-build-sign-in).
Direct Z.ai requests require [explicit opt-in](#zai-coding-plan-key).
The relay's HTTP upstreams use TLS. Cursor uses the signed-in Cursor CLI.

Defense-in-depth controls built into the proxy:

- **Loopback binding.** The server binds `127.0.0.1` and does not listen on other interfaces.
  The relay requires a loopback `Host` and, if present, a loopback `Origin`.
  It checks both headers on HTTP and upgrade requests.
  Claude Code uses a plain HTTP local URL. Client traffic to subswitch stays on the machine.
  The Cursor CLI connects to Cursor directly.
  Loopback is not authentication. The relay has no local token.
  Any local process that can reach the port can use the relay, including paid Together requests.
  See [Together AI API key](#together-ai-api-key).
- **Routes that start your program.** An agent file in a cloned repository can select a route that starts a program of yours, such as Grok Build, `agy` or Devin.
  The program then runs with your sign-in. Check the agent files of a repository that you do not control.
- **macOS login service.** The service runs the relay from login. The relay has no local token in this mode.
  Install checks the config file and any file that `NODE_EXTRA_CA_CERTS` names.
  Both files must be regular files that you own, with one link and no group or other write bits.
  Parent folders must belong to you or root, with no symbolic links or group or other write bits.
  Install saves and prints the extra certificate path. Node reads that file at each start.
  The relay checks the config file and its parent folders at each start.
  Use `subswitch service uninstall` to unload the service and remove its plist.
- **Private relay files.** The relay writes `relay.json` and `relay.log` under
  `~/.cache/subswitch/relay/<port>/`. The port folder has mode `0700`.
  The relay creates files with mode `0600`. Detached and service starts use `boot.log` for stderr.
  `GET /__subswitch/health` returns the relay PID and nonce. These fields identify the relay.
  The relay does not use them for access control.
- **Credentials never transit subswitch's config.** The Anthropic leg is a verbatim
  byte relay — `authorization` and every `anthropic-*` header pass through
  untouched. The Codex leg reads `~/.codex/auth.json` (written by the Codex CLI),
  refreshes the OAuth token in place, and writes it back atomically while
  preserving unknown keys. The Together key comes from `TOGETHER_API_KEY` or from
  one macOS Keychain item, never from a config file. The Kimi leg reads the sign-in
  file of the Kimi CLI and writes it back under the Kimi CLI lock (see
  [Kimi sign-in](#kimi-sign-in)).
- **Type-level redaction in logs.** Token material and request/response bodies
  are *unrepresentable* in the logger by type — the log field set is closed
  (model, path, route, status, latency, event/error codes). Nothing sensitive
  can be logged, by construction rather than by convention.
- **Bounded resources.** Request body size, SSE event size, the reasoning cache,
  and every timeout are explicitly bounded (see `subswitch.config.example.json`).
- **No telemetry.** subswitch makes no analytics or telemetry calls of its own.

## Loopback `Host`/`Origin` gate

subswitch listens on `127.0.0.1` and requires no authentication, so reachability is
its only access control, and DNS rebinding defeats reachability. A web page served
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
another loopback port keeps working: the gate stops the cross-site case, not
local development. For the same reason, the gate does not stop a local process: any
process on the machine can send a Together request that spends your Together key.

## Program write access

Before Subswitch starts Grok Build, `agy`, the Devin CLI or the Cursor CLI, it checks the program and the folders above it.
For `agy`, it also checks Node and the Subswitch hook file.
You or root must own them, and other users must not have write access.
A folder above them with the sticky bit is an exception.
The [Homebrew programs](#homebrew-programs) section gives the macOS exception.

On Linux, many systems give each user a private group. With umask 0002, this group can write to your new files.
Subswitch accepts this group write access only if all these conditions are true:

- You are not root, and you own the file or folder.
- Users outside its group cannot write to it.
- Its group is your primary group in `/etc/passwd`.
- `/etc/group` has one entry for this group. The entry has your user name, and it lists no other member.
- No other user in `/etc/passwd` has this primary group.

If Subswitch cannot read one of these two files, or a line in it is not clear, it refuses the group write access.
Subswitch reads these files again at each check.

**Limit.** Subswitch reads only `/etc/passwd` and `/etc/group`.
It cannot see users from a network directory who have the same primary group.

This rule does not apply to sign-in files, config files or state folders.

## Homebrew programs

On macOS, Homebrew lets each admin user write to its shared folders.
Subswitch accepts these folders in `/opt/homebrew` and `/usr/local`, only for these programs:

| Program | Accepted Homebrew folder |
| --- | --- |
| Node, for the `agy` route | `Cellar` |
| Subswitch itself, for the `agy` route | `lib` |
| Ollama, when Subswitch starts it | `bin` for the link, and `Cellar` for the program |
| Devin CLI | `bin` for the link, and `Caskroom/devin-cli` for the programs |
| Grok Build | `bin` for the link, and `Caskroom/grok-build` for the programs |

Another admin user of the same Mac can replace these programs. They run with your account.
If you do not trust each admin user of the Mac, do not use these programs from Homebrew.

These shared folders must belong to you or root, with the group `admin` and the mode `0775`.
Subswitch refuses another shared folder, another group, and a folder that all users can write to.
For Node and Subswitch, it also accepts a shared folder with the sticky bit. Other users cannot replace your files there.
Subswitch refuses an Ollama link that leaves the Homebrew folder of the `ollama` formula.

## Accepted findings

Static-analysis findings that are intentional given the loopback threat model
(e.g. plain-HTTP local binding, relaying bounded upstream error detail to the
local client) are documented with rationale in [`.snyk`](.snyk).

## Development probes

The opt-in source-checkout command `npm run probe:compat` reads only the selected
provider's credential store or named API-key environment variable. It does not
rewrite credentials, refresh tokens, change native client configuration, execute
tools, or switch billing modes. Requests use fixed fabricated messages and official
provider endpoints; redirects are rejected. Reports omit raw errors, content,
credentials, thinking, and signatures. See the [gate results and limits](e2e/gates/README.md).

The `probe:native-claude` runner creates temporary configuration folders and uses OS-assigned loopback ports.
It uses the published Claude CLI and passes an existing subscription token in its token environment variable.
It enables only Agent and Read for a temporary file check.
It does not change shared client configuration or write to a shared credential store.
It owns its process group and removes its temporary files.
These controls do not certify direct third-party subscription inference.

The native Claude runner's explicit `--openai` variant checks the existing forward
translator using a temporary Codex access-token file outside its working directory.
It omits the real refresh token and sends refresh attempts only to a local rejection
endpoint, so shared Codex login state cannot be rotated. The temporary file is mode
0600 inside the run's private directory and is removed at cleanup.

## Sign-in settings

Only the user config or a file that `SUBSWITCH_CONFIG` selects can set sign-in addresses,
credential file or folder keys such as `providers.codex.authFile`, and `allowInsecureBaseUrl` opt-ins.
If a project `subswitch.config.json` sets one of these keys, the load fails and the error names the key.
This rule also applies to retired sign-in keys.

## Codex config repair

At relay startup, Subswitch checks the top-level `openai_base_url` in the user's Codex `config.toml`.
It removes only its own address for the relay's port, or replaces it with an accepted earlier address.
Before the change, it keeps a private copy of the original file next to it.
If the address does not match or the file checks fail, it leaves the config unchanged.
It does not change Codex agent files.

## Together AI API key

The Together AI route is the only paid API-key destination. Together bills each request per
token to the user's own API key. Direct requests need a `providers.together` block, even when the key is available.
A Together model name can use the `together:<model-id>` form. It can also be one of the
four registered ids that SubSwitch offers:
`deepseek-ai/DeepSeek-V4.1-Flash-1017`, `zai-org/GLM-5.3`, `zai-org/GLM-5.3-Flash` and
`moonshotai/Kimi-K3.1-Pro`. The [Together models](docs/providers/together.md#together-models) section lists the family names and two older ids that Together stops. A registered id
or family name uses the user's Together balance, the same as `together:<id>`.
A [model redirect](docs/redirects.md#model-redirect) to Together can also use the key and requires `metered: true`.
No other destination or fallback uses the key.
Claude Code is the only supported client for this route. This section describes the
configured behavior; a live check against the Together API is not done yet
(`npm run probe:together`, see
[Together live check (paid)](e2e/gates/README.md#together-live-check-paid)). Until it
runs, the prices, the image support and the max output of the six registered models are
UNCONFIRMED.

**Local spend exposure.** SubSwitch listens on loopback and has no local token.
With a usable key, any local process can use the Together routes that you enable. The `Host`/`Origin` gate stops web
pages, not local processes. Use a small prepaid Together balance with auto-recharge off.
When you do not use Together, stop the relay. For the login service, use `subswitch service uninstall`.

**Spend limits.** Together has no budgets and no per-key spend caps, and Together
meters usage with a delay, so spend can overshoot a prepaid balance. SubSwitch has no
spend counter. `providers.together.outputCap` (default 16384 tokens) bounds output
tokens per request, not input tokens. The worst case is
`requests × (input tokens × input price + outputCap × output price)`. A Together 402
(balance too low) returns a 402 with `x-should-retry: false`; after a top-up, Together
can continue to return 402 for up to 5 minutes. SubSwitch makes one attempt per
request and does not retry.

**Key source and handling.**

- A foreground or detached relay reads `TOGETHER_API_KEY` first. On macOS only, when that variable is not
  set, it reads the Keychain item with service `Subswitch Together API key` and
  account `subswitch`. It runs `/usr/bin/security` with fixed arguments, no shell, a
  10 s limit, an 8 KiB output limit and an environment that holds only `HOME`. Any
  failure means no key.
- Add the Keychain item with
  `security add-generic-password -s "Subswitch Together API key" -a subswitch -w`.
  `-w` is last with no value, so `security` prompts for the key. Never put the key
  on a command line.
- For a manual relay start, set `TOGETHER_API_KEY` only in the environment of `subswitch serve`.
  Do not set it in Claude Code settings. `subswitch run-action` removes it from the native client's environment.
- The login service uses only the Keychain item for the Together key. It ignores `TOGETHER_API_KEY`.
- SubSwitch reads the key once, on the first Together request, and keeps it in
  process memory until the process stops. A failed Keychain read is not kept, so
  the next request tries again and macOS can ask again.
- The key goes only to the Together host, as `authorization: Bearer <key>`. Requests
  to Together carry only fixed headers; client headers and client credentials never
  reach Together. Redirects from Together are refused.
- Error bodies replace the exact loaded key value. The key is not in logs, `doctor`
  output, `models --json` or the health endpoint. `doctor` shows only the key source.
  `models` and the health endpoint never read the Keychain.
- A missing or malformed key gives a local 401 with no upstream request and no
  fallback to Anthropic. A malformed `together:` model name gives a local 400.

**Configuration trust.** The `providers.together` block and `modelRedirects` load only
from the user configuration or an explicit `SUBSWITCH_CONFIG` file.
A project `subswitch.config.json` that sets either key fails at load, even with `{}` or `null`.
A workspace file can name a Together model in a project `.claude/agents/*.md` file
or a project Claude Code settings file. The name can be a `together:` name, or the id or
family name of a registered Together model. With the provider block and a usable key, those requests spend the user's Together balance.
They also send the conversation to Together. Check the agent files and settings in a
cloned repository for Together, Kimi, Cursor, Z.ai, `agy`, `ollama:` and `devin:` model names.
An `ollama:` name sends the conversation only to the Ollama server on this computer.
Subswitch refuses a model that Ollama marks as remote, but it cannot prove where Ollama processes a prompt. If the user config has the `providers.ollama` block,
the request can start Ollama and load a model.
Text `subswitch doctor` lists agent pins that use your Kimi, Cursor, `agy` or Devin sign-in in
auto mode. It lists a Together agent pin only when it finds no usable key or when Together removes the model.
The startup host check accepts `https://api.together.ai/v1` by default. With
`providers.together.allowInsecureBaseUrl: true` it also accepts `api-inference.together.ai`
and `us-api.together.ai`, and no other host; `api.together.xyz` is refused. Loopback
is accepted for tests. A refused host prevents relay startup.

**Data disclosure.** Each Together request sends the conversation to Together: the
system prompt, the messages, the tool definitions, the tool results (which can hold
file contents) and images. Together's terms and data policies apply. Together
reasoning stays in bounded process memory and is never sent to the client.

## Z.ai Coding Plan key

The [Z.ai setup](docs/providers/zai.md#zai-glm-coding-plan) turns on this route in the user or explicit config. A project config cannot turn it on.
The key comes from `SUBSWITCH_ZAI_API_KEY` or the Subswitch macOS Keychain item. The key stays out of the config, native client environments, logs, and replies.
The relay sends the key only to `api.z.ai` over HTTPS on port 443. Requests identify Subswitch, not Claude Code.
Any local process that can use the relay can use this route after opt-in. The conversation goes to Z.ai, including tool results and images.
The relay does not switch to another provider when Z.ai fails.

## Kimi sign-in

Without a `providers.kimi` block, a Kimi request uses the global sign-in.
Set `providers.kimi.enabled: false` to turn the route off. Mainland China requires the user config block.
Claude Code is the only supported client for this route. The tests use simulated Kimi servers.
The [Kimi model notes](docs/providers/kimi.md#kimi-models) describe the live checks.
The [Known limitations](docs/limits.md#known-limitations) section gives its result.

**Sign-in file.** The user signs in with `kimi login` in their own Terminal. SubSwitch
never runs the Kimi CLI and never starts a sign-in. It reads the Kimi CLI sign-in file of
the configured region. It renews the sign-in when it is due, and once after Kimi refuses
an access token. Each renewal runs under the Kimi CLI lock, has a fixed time limit, and
writes the new record back atomically with every key of the file. A renewal that may
have reached Kimi is never sent again; SubSwitch records each renewal in a small file
beside the lock before it sends it.

**File checks.** SubSwitch refuses a sign-in file or folder that is not private to the
user: the folders must have mode 0700, the file mode 0600, the user must own them, and
no link is accepted. A folder above them must not be open to writes by other users.
The file must hold a valid record of a supported Kimi CLI version (0.38.0 to 2.7.2).
Any other state gives a local 401 with a fixed text and no upstream request.

**Token handling.** The Kimi token goes only to the Kimi hosts of the region, as
`authorization: Bearer <token>`. Requests to Kimi carry only fixed headers; client
headers and client credentials never reach Kimi. Redirects from Kimi are refused. Error
bodies replace the exact loaded token value, and the token is not in logs, `doctor`
output, `models --json` or the health endpoint. From the file, `doctor` shows only the
expiry and whether a renewal is due. It also shows the configured file path, and it
never renews.

**Configuration trust.** The whole `providers.kimi` block loads only from the user
configuration or an explicit `SUBSWITCH_CONFIG` file. A project `subswitch.config.json`
that sets it fails at load, so a workspace file cannot turn the route on, change the
hosts or select another sign-in file. The region selects the hosts from a fixed table.
A host, port or file name that does not match the region fails at load, and the block
has no opt-in for other hosts. A loopback URL passes the config load but prevents relay startup.

**Fallback.** A missing or expired Kimi sign-in gives a local error. Only a model call that returns HTTP 401 can qualify for a configured [`authFallbacks` switch](docs/redirects.md#switch-to-claude-when-a-provider-sign-in-fails).

**Local access and data.** Any local process can send Kimi requests through the proxy,
and they use the user's Kimi plan. Each Kimi request sends the conversation to Kimi,
with tool results (which can hold file contents) and images. Kimi's terms and data
policies apply. Kimi thinking stays in bounded process memory and is never sent to the
client.

## Cursor CLI sign-in

Cursor uses auto mode without a block. The whole `providers.cursor` block loads only from
user config or a file that `SUBSWITCH_CONFIG` names. Set `providers.cursor.enabled: false` to turn the route off.
The relay starts Cursor only for a valid Cursor Messages request that passes the model and billing checks.
Each turn checks sign-in status before the prompt. The CLI uses your sign-in. SubSwitch does not read or renew it.

**Local access and data.** Any local process that can reach the relay can use the route.
Paid models need `providers.cursor.allowPaidModels: true`. Subswitch always refuses unknown or unverified models.
The CLI sends prompts, system text, tool definitions, and tool results to Cursor.
The CLI controls which local files it sends to Cursor. SubSwitch cannot prevent the CLI
from sending files that your account can read.

**Local files.** SubSwitch removes the private config folder with its chat workspace.
The CLI can keep chat data under the Cursor home. The `agent mcp enable` approval stays
under your home, outside the workspace config. SubSwitch cannot remove either.
See [Cursor data and local access](docs/providers/grok.md#cursor-data-and-local-access).

## Grok Build sign-in

The route is on by default.
Only `providers.grok.enabled: false` turns it off. If you only remove the `providers.grok` block, the route stays on.
A project config file cannot set `providers.grok`, as for the other providers.
Subswitch starts your own `grok` program, with the sign-in that the program already has.
Subswitch does not read or renew your Grok sign-in.

**Local access and data.** Any local process that can reach the relay can use the route.
A local program, or an agent file or settings file in a cloned repository, can start `grok` with your sign-in.
The request text, `CLAUDE.md` files, tool descriptions and tool results go to xAI through your program.
With no `providers.grok` block, text `subswitch doctor` lists the pins that it finds in `.claude/agents`.
It does not check settings files. Check them yourself.

**Tool controls.** Subswitch gives Grok a private hook for each chat. The hook refuses each tool call, apart from a call to the tools of Claude Code and the tool lookup of Grok.
Subswitch tests the hook before each start. If the test fails, Grok does not start.
The relay sends no prompt until Grok shows that it loaded the hook.
Each call of a Claude Code tool still needs the permissions of Claude Code.
The hook runs in the Grok program, so this control depends on that program.
Your own Grok settings and hooks load. Subswitch did not test the connectors of a Grok account.

**Local files.** Grok keeps its chats in `~/.grok/sessions`. Subswitch does not remove them.
The private files of Subswitch and their place are in [Grok Build data and local files](docs/providers/grok.md#grok-build-data-and-local-files).

## Antigravity CLI sign-in

The route is on by default. **This route is experimental.**
Only `providers.agy.enabled: false` turns it off. If you only remove the `providers.agy` block, the route stays on.
A project config file cannot set `providers.agy`, as for the other providers.
Subswitch does not read the `agy` sign-in. See [agy terms and data](docs/providers/agy.md#agy-terms-and-data).

**Who can start `agy`.** Any local process that can reach the relay can use the route.
A local program, or an agent file or settings file in a cloned repository, can start `agy` with your sign-in.
The request text then goes to Google.
With no `providers.agy` block, text `subswitch doctor` lists the pins that it finds in `.claude/agents`.
It does not check settings files. Check them yourself.
`providers.agy.binaryPath` pins the program that runs.
See the [`agy` tool controls and their limits](docs/providers/agy.md#agy-tool-controls-and-live-status).

## Devin CLI sign-in

The route is on by default. **This route is experimental.** A change in the Devin CLI can stop a chat at any time.
Only `providers.devin.enabled: false` turns it off. If you only remove the `providers.devin` block, the route stays on.
Your user config can hold the Devin settings in any folder.
`XDG_CONFIG_HOME` selects the user config folder. `SUBSWITCH_CONFIG` selects a file.
A project config file cannot set `providers.devin`, as for the other providers.
No environment variable sets a Devin provider key directly. See [Devin setup and terms](docs/providers/devin.md#devin-per-conversation-route).

**Who can start Devin.** Any local process that can reach the relay can use the route.
A local program, or an agent file or settings file in a cloned repository, can start Devin with your sign-in.
The request text then goes to Cognition.
With no `providers.devin` block, text `subswitch doctor` lists the pins that it finds in `.claude/agents`.
It does not check settings files. Check them yourself.
`providers.devin.binaryPath` pins the program that runs.

**Local controls.** The CLI uses a private home and config, a read-only workspace, and its usual data folder for sign-in.
The relay disables imports from other tools, including Claude Code. The start checks saw no imported hook or MCP server.
On the ACP command, `--config` selects the private config file and `--sandbox` applies to shell commands.
The start checks accepted each flag alone and both flags together.
The CLI adds a numeric `version` key when it rewrites the private config. The relay refuses any other change to the config values.
The relay checks these values before prompts and tool answers. It also refuses an MCP config with a server.

The private config tells Devin to block its built-in tools before they start.
In two live runs, the block hook ran in the test of `skill`, and no tool reported a start. The record does not name the tool.
No live run has confirmed the block of `read`, `edit`, `exec` or any other specific built-in tool.
The relay sends no prompt until Devin shows that it ran the start hook of this config.
This proof does not show that Devin blocks each built-in tool.
The config sets `fail_closed` for the block hook. CLI 3000.18.2 kept this key in one live run. No live run tested a block hook that can not run.
The config permits only `mcp_list_servers` and `mcp_list_tools` without a permission request.
The relay accepts only empty input for the server list. If it has input, the relay ignores the call and the chat continues.
The relay grants one-time permission only for a verified tool from the current request. It refuses client file and terminal requests.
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
The relay sees only what Devin reports. The blocks in the private config are the control that keeps a tool of Devin from a start.

The private config sets `permission_mode` to `normal`. CLI 3000.18.2 reported `accept-edits` in the start checks.
The relay requires `accept-edits` before the first prompt. A chat stops if its session mode changes.

The watch can see a call after it runs. A stop does not prove that the tool did not run.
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
Live results apply only to what the live run saw. Tests with a simulated CLI are the only evidence for the other controls.
A new Devin CLI version can change a control before Subswitch tests it.
Another admin user of the same Mac can replace the Devin CLI from Homebrew.

**Local files.** Devin puts its session store at `sessions/cli/` in the private folder.
The private chat folder is `<stateDir>/devin/<port>/<uuid>`.
The relay writes token records to `<stateDir>/devin-usage/<port>/devin-usage.jsonl`. See the [record fields](docs/providers/devin.md#devin-usage-records).
See the [state folder location](docs/providers/grok.md#cursor-data-and-local-access).
The CLI downloads a search tool and model, feature, team, and user data into the private home for each new conversation folder.
See [start time and download size](docs/providers/devin.md#devin-models-and-message-limits).

On a normal end, the relay removes the private folder after the process group stops.
Files outside the private folder can stay on disk. The real Devin data folder was not checked for new files.
After a crash, the folder with the conversation text can stay until the first Devin message on the same port.
The relay removes a stale folder only after it confirms the process group is gone.
A folder with no started process can stay until you remove it.
