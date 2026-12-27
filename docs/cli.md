# Commands

## Requirements

- Node 22.15 or newer within Node 22, or Node 24+ (native zstd support); Node 23 is unsupported
- A claude.ai subscription login in Claude Code (no `ANTHROPIC_API_KEY` set)
- Codex CLI logged in (`codex login` → `~/.codex/auth.json`)
- Optional, for the paid Together AI route only: your own Together API key
- Optional, for `ollama:` models: a supported [local Ollama install](providers/ollama.md#ollama-local-models)

## Quick start

**1. Install** the CLI globally:

```sh
npm install -g subswitch
```

Then run `subswitch <command>`. To use it with no install, put `npx` before a command, for example `npx subswitch serve`.

**2. Run interactive setup:**

```sh
subswitch init
```

`init` walks you through port selection and model configuration, then writes
`ANTHROPIC_BASE_URL` into `.claude/settings.local.json` (per-developer, typically
gitignored, so it is a safe default) and saves `subswitch.config.json` in your project directory.

> **Non-interactive / CI:**
> ```sh
> subswitch init --yes --port 4141 --settings-target local
> ```
> `--settings-target local` (default) writes `.claude/settings.local.json`. It is per-developer
> and typically gitignored. Use `--settings-target shared` to write `.claude/settings.json`
> instead (committed, visible to all team members).
>
> `init` without `--yes` refuses to write anything when stdin is not a TTY (e.g., in CI)
> and exits with code 1. Use `--dry-run` to preview what would be written without actually
> writing. `--dry-run` works in non-TTY and CI contexts.

**3. Start the proxy and verify your setup:**

```sh
subswitch serve
```

`serve` starts on `127.0.0.1:4141`. In a second terminal, run:

```sh
subswitch doctor
```

`doctor` checks the config, the Codex sign-in and the network. It exits non-zero on problems.

**4. Route a subagent to Codex.** Add a `model:` line to the subagent's frontmatter:

```yaml
---
name: gpt-worker
model: sol   # newest Sol generation registered in your installed SubSwitch
effort: low  # optional reasoning effort (see "Effort control" in docs/models.md)
---
```

That subagent alone runs on Codex; your main agent and every other request stay
on Claude.

### CLI reference

```
subswitch — local subscription-routing proxy for Claude Code

Usage: subswitch [command] [flags]

Commands:
  serve     Start the proxy (default command)
  stop      Stop a verified local relay
  restart   Hand over the port to this version of subswitch
  service install     Install the macOS login service
  service uninstall   Remove the macOS login service
  doctor    Check config, sign-in, network reachability, and local Ollama status
            --json   Report provider sign-in and local Ollama status as JSON. Do not use with --client.
  init      Interactive setup for Claude Code
  login zai [--accept-terms]
  login agy
  login devin
            Turn on a provider and set up its sign-in
  models    Show model aliases and checked local Ollama models
            --json   Output model registry as JSON (no color, no TTY check)
            --schema-version 3 --client claude-code --json   Common route discovery
            --schema-version 4 --json   Claude Code picker catalog
  limits    Show recorded upstream limit/error formats (--json, --port <n>)
  run-action [--client claude-code] [--conversation <id>] -- <native command>
            Scope one native invocation, including its tools and children

Flags (global):
  -h, --help       Show this help message
  -v, --version    Print version

Flags (serve):
      --verbose    Set log level to debug for this run
      --quiet      Set log level to warn for this run
      --port <n>   Override listen port (default: 4141)
      --detach     Start the proxy in its own session and print its PID

Flags (stop):
      --port <n>   Select the relay port (default: user config port or 4141)
      --by <label> Add a label to the stop request (1 to 32 lowercase letters,
                   digits, dots, underscores or dashes)

Flags (restart):
      --port <n>   Select the relay port (default: user config port or 4141)
      --by <label> Add a label to the restart request (1 to 32 lowercase letters,
                   digits, dots, underscores or dashes)

Flags (service install):
      --port <n>       Override the config port
      --config <path>  Use an absolute config path instead of the user config

Flags (init):
  -y, --yes                  Non-interactive mode — use flags + defaults
      --dry-run              Show what would be written; writes nothing
      --port <n>             Proxy port (default: 4141)
      --settings-target <t>  "local" (.claude/settings.local.json, default)
                             or "shared" (.claude/settings.json)

Flags (init, doctor, models):
      --client claude-code  Select Claude Code (default)

Examples:
  subswitch serve                      # start proxy on port 4141
  subswitch serve --port 8080          # start proxy on a custom port
  subswitch init                       # interactive setup
  subswitch init --yes                 # non-interactive with defaults
  subswitch init --dry-run             # preview what would be written
  subswitch doctor                     # check config, sign-in, and provider status
  subswitch models                     # show aliases and checked local Ollama models

Environment:
  NO_COLOR      Disable color output (also respected as standard)
  FORCE_COLOR   Force color output even when not a TTY
  CI            Non-interactive detection — init refuses without --yes
  SUBSWITCH_LIMIT_RECORDING=0   Disable private limit observations (enabled by default)
  SUBSWITCH_LIMIT_DIR           Override private observation root directory

```

**Exit codes:**

Detach, stop and restart check the PID and nonce in the relay's health response against its record.
To verify a relay, they also require a live record PID.
Health reports `inFlight`, the number of active requests outside `/__subswitch/`.
The `ollama` object reports `enabled`, `endpointId`, and `snapshotRevision` for the relay's local catalog.
A 0.14.0 CLI cannot verify a 0.15.0 relay and refuses to stop it. Use the 0.15.0 CLI to stop that relay.

| Command | Condition | Code |
|---------|-----------|------|
| `serve` | The relay stops normally after a stop signal. | 0 |
| `serve` | Startup fails, shutdown times out or the relay exits after a fatal error. | 1 |
| `serve --detach` | The command finds a verified relay. Stdout contains its PID. | 0 |
| `serve --detach` | A legacy relay responds without a record and there is no service plist. Stdout is empty. | 0 |
| `serve --detach` | `port_in_use`: A different listener answers on the port. | 1 |
| `serve --detach` | `child_exited`: The child cannot start or exits before it is ready. | 1 |
| `serve --detach` | `not_ready`: The new relay is not ready within 8 seconds. | 1 |
| `serve --detach` | `identity_mismatch`: The new relay's record or health response does not match, or its record PID is not live. | 1 |
| `serve --detach` | `unsafe_path`: The command cannot use a relay file or folder. | 1 |
| `serve --detach` | `service_not_ready`: The macOS service plist exists, but the command finds no verified launchd relay on the selected port within 8 seconds. | 1 |
| `serve --detach` | The CLI reports an argument, port, config, platform or entry point error. | 1 |
| `stop` | The relay exits, or the PID check during the wait returns `EPERM`. | 0 |
| `stop` | The connection is refused and no record exists, or the recorded PID is absent and the probe gets no answer. | 0 |
| `stop` | The relay is legacy or uses launchd, a different listener uses the port, or the relay changes before the signal. | 1 |
| `stop` | The record is unreadable, or an unanswered probe does not let the command confirm that the relay is absent. | 1 |
| `stop` | Invalid arguments, unavailable requester data, a request, signal or PID check error, or a stop wait timeout. | 1 |
| `restart` | The new relay is ready (`done`), or the selected relay already runs this version (`already_current`). | 0 |
| `restart` | The command fails. Stderr includes the boot log tail if available for a handover failure. | 1 |
| `restart` | The verified relay has no handover capability. | 3 |
| `restart` | No relay, a legacy, foreign, unverified or launchd relay, or an identity change before the signal. | 4 |
| `service install` | The command writes and loads the plist and finds a verified launchd relay. | 0 |
| `service install` | The command cannot complete the install. | 1 |
| `service uninstall` | No service exists, or the command unloads the service and removes its plist. | 0 |
| `service uninstall` | The command fails, for example if launchctl cannot confirm unload or the plist cannot be removed. | 1 |
| `doctor` | all checks pass | 0 |
| `doctor` | any check fails | 1 |
| `init` | success (interactive, non-interactive, or dry-run) | 0 |
| `init` | cancel at any prompt / empty selection / write failure / invalid flag | 1 |
| `init` | non-TTY or CI without `--yes` (fail-closed, zero writes) | 1 |
| unknown command or flag | always | 1 |

Use `doctor` without `--json` as a preflight check. It exits 1 if any check fails.
For Ollama, it reports the server status and model checks from live tags and the saved snapshot.
It looks for an install that Subswitch can start only if the server refuses the connection.
It uses the same short loopback probe as `doctor --json`. It never starts Ollama.
`init` without `--yes` refuses to write anything when stdin is not a TTY (e.g. in CI) and exits 1 immediately with no filesystem side effects.

### `subswitch doctor --json`

Use `subswitch doctor --json` for a local report. It uses the config file for this shell, not the config of the active relay.
It starts no provider CLI, renews no token, writes no file, and does not check the relay port.
For the `program` field, it looks for `agy`, `devin` and `grok` at their `binaryPath`.
With no `binaryPath`, it looks on the `PATH` of this shell. Then it looks for `agy` and `devin` in
`~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, and for `grok` in `~/.local/bin` and `~/.grok/bin`, in this order.
It makes no network call except to check the local Ollama server when the route is on.
The Ollama check reads version and tags over one loopback connection, with a one-second deadline that includes the owner check.
On macOS, the owner check uses bounded `lsof` calls. On Linux, it reads local process and socket data.
The probe never starts Ollama or sends a model details or chat request.

The JSON line has `schema` (always `1`), `version` (Subswitch version), `checkedAt` (UTC time) and a `providers` array.
The rows are in this order: Codex (`codex`), Together (`together`), Kimi (`kimi`), Gemini (`gemini`), Cursor (`cursor`), Z.ai (`zai`), `agy`, Ollama (`ollama`), Devin (`devin`), and Grok (`grok`).
The Z.ai row checks the key also with no `providers.zai` block, and the route stays off.
With `enabled: false`, the row reports `not_checked`. It checks only the environment key or Keychain item presence.

| Row field | Meaning |
|-----------|---------|
| `id` | Provider ID. |
| `enabled` | Always `true` for Codex and `false` for Gemini. For other providers, `true` only if their block is in the config file and not explicitly off. Kimi, Cursor, `agy`, Devin and Grok can serve direct requests in auto mode even when this field is `false`. |
| `state` | Result of the local check. See the states below. |
| `expiresAt` | Access-token expiry in UTC, or `null`. It can be in the past even when the state is `signed_in`. |
| `renewable` | Whether the local sign-in record has data for a renewal. |
| `program` | Only on the `agy`, `devin` and `grok` rows. See the values below. |

| `program` | Meaning |
|-----------|---------|
| `found` | The program passes the local installation check. |
| `not_found` | Subswitch found no program. |
| `unknown` | The check did not finish, or it found a different fault. |
| `null` | The route is off. |

The `program` check starts no program. The output has no path.

| State | Meaning |
|-------|---------|
| `signed_in` | The local check found a sign-in or API key. This does not confirm that the provider accepts it. |
| `signed_out` | The local check did not find a sign-in or API key. |
| `expired` | The Kimi sign-in file marks the sign-in as ended. |
| `unknown` | The command could not determine the sign-in state. |
| `not_checked` | The command did not check the provider's sign-in store. |
| `removed` | The Gemini route is not available. The command makes no Gemini check. |

For Ollama, `signed_in` means ready: the report has at least one checked local model.
If the server is stopped and Subswitch can start Ollama, the saved snapshot can still give this result. It does not confirm the server is up.
`signed_out` means that the server is stopped and Subswitch found no Ollama that it can start. `not_checked` means off. `unknown` covers every other state.
The Ollama row has `expiresAt: null` and `renewable: false`.

`doctor --json` reads and parses the Kimi sign-in file through the Kimi store, even without a Kimi block.
It takes no Kimi lock, writes no file, does not renew the sign-in and prints no tokens.

The command checks for a Cursor sign-in even without a Cursor block.
On macOS, the command queries only Keychain item attributes for Cursor. It does not read the item value.
For Cursor, it can also use one `lstat` to check for a regular sign-in file. It does not open the file.
The text doctor uses `cursor-agent status` for a configured Cursor provider. The JSON doctor never runs the Cursor CLI.
The two views use different evidence and can report different states.
The Gemini, Cursor and `agy` JSON rows always have `expiresAt: null` and `renewable: false`.
The `agy` row has `state: "not_checked"`. It does not check the sign-in.
The Grok row also has `state: "not_checked"`, `expiresAt: null` and `renewable: false`.
No `doctor` form reads your Grok sign-in.
The Devin row reports `not_checked` when off. When on, it checks for a regular sign-in file without opening it.
Its `expiresAt` is `null` and its `renewable` is `false`.
For Devin with a `providers.devin` block, the text doctor checks the CLI version and calls `devin auth status`.
With no block, it looks only at the installation.
For `agy` with a `providers.agy` block, the text doctor checks the version and the local start requirements.
With no block, it looks only at the installation.
For Grok with a `providers.grok` block, the text doctor checks the installation, the version and the programs of the tool guard.
A missing or old program, or a missing guard program, makes it fail.
With no block, it looks only at the installation and starts no Grok program. It does not change the exit code.
It warns about a missing guard program only when it finds Grok.
When the route is on, it names each project agent file that uses a `grok:` model.
Cursor `signed_out` can also mean that Cursor moved its sign-in store. Subswitch never turns a provider off because of a row state.

In a test on macOS 27.2.1 with a locked keychain, the Cursor check showed no dialog and still gave a result.
A locked keychain can still give `signed_in` because the lookup checks only if the item exists.
This result is not a macOS guarantee.

**Exit codes:**

- **0:** Stdout has one JSON line, for any provider state.
- **2:** Stdout is empty. Stderr has `subswitch: config <reason>`. The reason is `parse`, `schema`, `read`, `size` or `host`.
  Exit 2 covers every config that `serve` refuses at start.
- **1:** Stdout is empty. If you use `--client`, stderr has `subswitch: doctor --json does not accept --client`.
  If the command cannot make a report, stderr has `subswitch: doctor <reason>`.
  The reason is `provider_limit`, `output_limit` or `invalid_clock`.

### Start a relay in its own session

On macOS and Linux, use `subswitch serve --detach` to start a relay in its own session.
It can stay active after its launcher exits.
Use `--port` to select the port. Detach ignores the project config port.
The child uses the caller's current folder and can load other project settings.

If the macOS service plist exists, detach waits up to 8 seconds for the launchd relay on the selected port.
It does not start a child. Select the service port with `--port` if it differs from your config port.

On success with a verified relay, stdout contains only the PID and a newline.
If another verified relay starts first, detach can print that relay's PID.
If the version differs, stderr also shows a notice.
For a legacy relay without the service plist, stderr asks you to restart it to get the PID.
Stop that relay by its original method, then start it again. `subswitch restart` does not support a legacy relay.

On failure, stderr shows one of the reason codes above or a CLI error message.
After a child exit, stderr can also show a line from `boot.log`.
After `not_ready`, the child can stay active.

Leave `SUBSWITCH_MANAGED_BY` unset for foreground use.
The detach launcher sets `detach`. The login service sets `launchd`.
`serve` accepts only those two values or an unset variable.

### Stop a relay

Use `subswitch stop` for a foreground or detached relay with a current record.
Use `--port <n>` if the relay uses a different port.
Without `--port`, stop uses the config port, but ignores the project port.
If config load fails, stop uses port `4141`.

`stop` writes `stop-request.json` before it sends `SIGTERM` to a verified relay.
Use `--by <label>` to add a label to the request.
The command waits up to 35 seconds for the relay to exit. It does not send a second signal.
`stop` reports an idle port only if the connection is refused.
If the recorded PID is absent and the health probe times out, exit code 0 does not mean the port is idle.
To stop a login service relay, use `subswitch service uninstall` instead.

### Restart a relay

Use `subswitch restart [--port N] [--by label]` to hand the port to the version of Subswitch you invoke.
Without `--port`, restart follows the same port selection rules as stop.
New connections can continue during the handover.
The old relay lets open requests finish for up to 900 seconds. It cuts any stream still open at that limit.
The old relay has up to 30 more seconds to close its resources before it exits.
An idle keep-alive connection can stay with the old relay for up to 300 seconds.

The command waits up to 35 seconds for the new record and health to agree.
On success, stdout has one JSON line with `result`, `pid`, `version`, `previousPid` and `previousVersion`.
If the relay already runs this version, the command reports `already_current` and does not replace it.

The old relay keeps the port if the handover fails before the new relay takes ownership.
A stop signal before the new relay takes ownership cancels the handover. The old relay stops after the new relay exits.
After the new relay takes ownership, the old relay ignores stop signals. It exits when its drain ends.
If the new relay exits after it takes ownership, start a relay again.
For a 0.14.0 relay, the command gives a hint only. Restart when no session is busy.
For a relay that launchd manages, use the [service restart command](#macos-login-service).

A restart does not move open Cursor chats. A Cursor tool result for the old chat gets HTTP 400 from the new relay.
Start a new chat, or use `/compact`.

### macOS login service

Use `subswitch service install` to install and start one service per user.
The service starts at login and restarts after an unsuccessful exit.

Use a regular config file that you own. The file must have one link and no group or other write bits.
Use parent folders that you or root own. These folders must have no symbolic links or group or other write bits.
The service checks the file and its parent folders on each start.
The default file is `~/.config/subswitch/config.json`. If it is absent, install makes it with an empty JSON object, which uses the defaults.
Use `--config <path>` to select a different absolute path. That file must exist.
Install ignores the project config and does not use `SUBSWITCH_CONFIG` to select the file.
Use `--port <n>` to override the config port.
Install can stop a verified foreground or detached relay on that port.

The service plist is `~/Library/LaunchAgents/com.subswitch.relay.plist`.
Install sets the Node and CLI paths, config path and port in the plist.
If `NODE_EXTRA_CA_CERTS` is set, install checks its file and parent folders by the same rules as the config.
A successful install saves that absolute path in the plist and prints it.
Node reads the certificate file at each service start.
Run install again if those paths or the port change.
To remove the extra certificate path, run install again with `NODE_EXTRA_CA_CERTS` unset.
For Together requests, use the [Keychain item](providers/together.md#together-key), not `TOGETHER_API_KEY`.
The service does not use your shell's `PATH`.
For `agy` and Devin, it also looks in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`.
If it cannot find one of them, set `providers.agy.binaryPath` or `providers.devin.binaryPath`
to the absolute path of the program. Then restart the service.
For Grok, it looks only in `~/.local/bin` and `~/.grok/bin`.
If it cannot find Grok, set `providers.grok.binaryPath` to the absolute path of the program. Then restart the service.
For Cursor, set `providers.cursor.binaryPath`
to the absolute path of the CLI if the service cannot find it.

`subswitch restart` does not restart the installed service. To restart it, run:

```sh
launchctl kickstart -k "gui/$(id -u)/com.subswitch.relay"
```

Use `subswitch service uninstall` to unload the service and remove its plist.
The command keeps the logs. See [Relay files and exit events](logging.md#relay-files-and-exit-events).

Live macOS checks for install, restart, uninstall and Keychain access are manual and have no results yet.

### Recording real request limits

`serve` automatically saves private, sanitized observations of upstream HTTP and SSE errors.
View the latest records with:

```sh
subswitch limits --json
subswitch limits --json --port 8080
```

Records live under `~/.cache/subswitch/limits/<port>/` (four files, at most 8 MiB per
port). They include provider/access product, available target/attempt metadata,
status, validated retry/reset headers and the sanitized JSON structure. Known public
error codes and known limit-message prefixes are retained. Arbitrary strings,
unknown field names, prompts, tool contents and credentials are omitted; unknown
string codes receive a fingerprint. No raw body archive is created.

Set `SUBSWITCH_LIMIT_DIR` to choose the storage root or
`SUBSWITCH_LIMIT_RECORDING=0` to disable recording. Files use owner-only permissions.
Observation does not change provider responses, trigger retries or authorize paid
fallback. Unknown formats remain unknown until their contract is verified.

Body capture is capped at 64 KiB. Oversized, truncated or undecodable errors are
marked explicitly. Compressed HTTP error bodies are decoded within that cap;
the relay does not inspect compressed SSE. Recording covers only traffic through the relay.
Programmatic servers can opt in by supplying a logger from `withLimitRecorder`.

Automatic subscription re-entry applies to explicit routes on a subsequent eligible
action, using one ordinary request to check recovery. Active fallback actions remain
pinned. It does not restart an interrupted response, rerun completed tools, retry a
finished invocation indefinitely, or restore relay state after a restart.

### Advanced: manual setup

If you prefer to configure manually instead of using `init`:

**Point Claude Code at subswitch** in your project's `.claude/settings.local.json`
(recommended, gitignored) or `.claude/settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:4141"
  }
}
```

Optionally create `subswitch.config.json` in your project root for custom port or
model selection (all fields optional, see
[`subswitch.config.example.json`](../subswitch.config.example.json)).
A project file can not set sign-in addresses, credential files or `allowInsecureBaseUrl`
opt-ins. The example file also lists these keys. Set them in the user config (see
[Configuration](configuration.md#configuration)).

### Run from source

```sh
git clone https://github.com/dean0x/subswitch.git
cd subswitch
npm install
npm run serve
```

`npm run serve` is the same as `subswitch serve`, and `npm run doctor` is the same as `subswitch doctor`.
