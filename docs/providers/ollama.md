# Ollama

## Ollama (local models)

> The route is off by default. A `providers.ollama` block in the user config turns it on.
> Direct requests select it only with an `ollama:` model name.
> If the route is on and no saved model list exists, the relay can start your installed Ollama to read its models.

**Turn it on.** Put this block in the user config or in the file that `SUBSWITCH_CONFIG` names:

```json
{ "providers": { "ollama": {} } }
```

**After an update.** Stop the old relay and start it again before you first use an `ollama:` name.
A relay of version 0.15.1 or earlier does not know these names and sends the request to Anthropic.
`subswitch doctor` and the `version` field of `/__subswitch/health` show the version of the relay that runs.
Do not use `subswitch restart` for this step, because the old relay can still serve an open connection.
For the login service, use the [service restart command](../cli.md#macos-login-service).

**Requirements.** Install [Ollama](https://ollama.com/download) yourself on macOS or Linux.
Subswitch supports Ollama `0.40.23` or a newer 0.40 release. It does not support release candidates.
A new line such as 0.41 needs an update of Subswitch.
To let Subswitch start Ollama, use a trusted `/Applications/Ollama.app` on macOS,
a trusted `ollama` executable at `/usr/local/bin/ollama`, or the Homebrew formula `ollama` on macOS.
Homebrew must use its standard location, `/opt/homebrew` or `/usr/local`, with its standard folder permissions.
Another admin user of the same Mac can replace a Homebrew program. See [Homebrew programs](../../SECURITY.md#homebrew-programs).
Subswitch does not search `PATH`.
Use a local model with tool support, a verified runner, and at least 32,768 tokens of context.
Subswitch never installs or updates Ollama and never pulls a model.

**Use a model.**

1. Pull the model in Ollama yourself.
2. Put `ollama:<name>` on a Claude Code agent's `model:` line. For example:

   ```yaml
   model: ollama:gemma4:latest
   ```

3. Use `subswitch models` to list checked local models from the relay's saved snapshot.
   Use `subswitch doctor` to check the server and model status.
   If a model is pending after a pull, wait a few seconds and retry.

If the server refuses the connection, a chat can start a trusted install.
The chat waits until Ollama is ready, up to `startTimeoutMs`.
After a failed start, the relay waits 30 s before it can start Ollama again.

The first background refresh can also start Ollama if the server refuses the connection and no saved list exists.
The relay does this one time after it starts, and again after you turn the route off and on.
Later refreshes run every 60 s and do not start Ollama.
The relay updates the list when the server answers. Neither `models` nor `doctor` starts Ollama.

**Turn it off.** Remove the `providers.ollama` block, or set `providers.ollama.enabled: false` in it:

```json
{ "providers": { "ollama": { "enabled": false } } }
```

When the route is off, an `ollama:` name gets a local error.
A model redirect or fallback that selects an `ollama:` model also gets a local error. This error names the rule.
If an alias targets an `ollama:` model, the config is invalid. A reload keeps the old config, so the route can stay on.
Remove that alias to turn the route off.
The off route does not contact Ollama or read its install or snapshot files.
A server that already runs stays up. Subswitch never stops an Ollama server.

**Before a chat.** The relay checks the server owner on each connection.
The server must run as your user and listen only on this computer.
The relay reads the version, model list, and model details again before it sends a chat.
These checks add time to each chat. Together they have a limit of 10 s, with a new limit after a start.
If they do not finish in that time, the chat gets a local error and the relay does not retry.
The relay refuses a model that Ollama marks as remote and a tag that contains `cloud` or equals `local`.
The tag check ignores case.

**Names and paths.** Write the name as `ollama:<name>`, with a lower-case prefix and no leading space.
The relay refuses another spelling of the prefix, for example `Ollama:`.
An alias cannot target an `ollama:` model. Use a `modelRedirects` rule or the `model:` line.

The route serves `POST /v1/messages` and `POST /v1/messages/count_tokens`.
On other `POST` paths that start with `/v1/messages`, the relay refuses a top-level `ollama:` model name.
The relay does not check a name on any other path, for example `/v1/complete`, or a name inside a batch body.
Those requests go to Anthropic.

Local-only routing applies to requests whose model the relay reads. The unread-model guard checks only the first 8 KiB
of a Messages or token count body. It refuses an unread model if it finds a quoted `ollama:` name there.
Other bodies with an unread model keep normal passthrough.

**Failures.**

| What you see | What to do |
| --- | --- |
| Subswitch found no Ollama that it can start | Start Ollama yourself, or install it in a trusted location. |
| Ollama is still starting | Retry in a few seconds. |
| Ollama did not start | Open Ollama once, then retry. |
| Subswitch could not reach the server | Run `subswitch doctor`. |
| The server did not answer as Ollama | Check `providers.ollama.address`, or stop the other program on that port. If Ollama runs there, check for a Subswitch update. |
| Subswitch cannot verify this model with this version of Ollama | Check for a Subswitch update, or pick a model that `subswitch doctor` lists as routable. |
| Ollama sent a reply that Subswitch cannot read | Check for a Subswitch update. |
| No usable saved Ollama models | Run `subswitch doctor`. |
| Subswitch could not save its relay record | The route stays off. Correct the state folder, then restart Subswitch. |
| Ollama is not turned on | Turn the route on. If the error names a rule, you can change that rule instead. |
| Ollama is too old | Update Ollama to `0.40.23` or a newer 0.40 release. |
| Ollama runs as another user | Run Ollama as your own user. |
| Ollama listens beyond this computer | Set Ollama to listen on this computer only. |
| The relay cannot check the owner | Retry. If the error repeats, run `subswitch doctor`. |
| The model does not fit in memory | Close other models in Ollama, or select a smaller model. |
| The prompt is too long | Shorten the prompt or start a new chat. |

**Configuration.** Only an address change needs a relay restart. The other keys apply on reload.
All timeout values are whole milliseconds.

| Key | Default | Limits and effect |
| --- | --- | --- |
| `providers.ollama.enabled` | on with the block | Boolean. Set to `false` for a local off reply. |
| `providers.ollama.address` | `127.0.0.1:11434` | A literal `127.x.x.x` or `[::1]` with a port from `1` to `65535`. |
| `providers.ollama.requestTimeoutMs` | `1800000` (30 min) | `1` to `2147483647`. Total request time. |
| `providers.ollama.streamIdleTimeoutMs` | `600000` (10 min) | `1` to `2147483647`. The idle limit applies after the first complete reply line. |
| `providers.ollama.connectTimeoutMs` | `1000` (1 s) | `1` to `2147483647`. Time to connect for a chat. |
| `providers.ollama.startTimeoutMs` | `30000` (30 s) | `1` to `120000`. Time for Ollama to start and become ready. |

**Limits.**

- A model can change between the last check and the chat. The two operations are separate.
  The relay ends the reply if it detects remote use, but it cannot take back a prompt.
  It then refuses later chats with that model. The next refresh saves this block, usually within about 60 s.
  A restart before the save removes the block. If the save fails, a restart also removes it.
  The block also ends when the model leaves the Ollama list, or when the model, the Ollama version, or the Subswitch version changes.
- We compared the source text of Ollama 0.40.23 to 0.40.26. A newer 0.40 release can act differently.
  For example, it can cut a long prompt with no error. Subswitch does not find such a cut.
- An unverified request field or reply field can stop the request or reply.
  Models on a new Ollama line, or on a release with a new reply form, can stay unavailable until you update Subswitch.
  After an update of Subswitch, the relay checks a blocked model again.
- A difference in effective options between Subswitch and another client can cause a model reload.
  Subswitch sets a fixed context. Ollama can also reuse a loaded model.
  A projector change or a failed check can cause a reload even if the options match.
- If a model does not fit in memory, Subswitch does not retry with a smaller context.
- The route refuses server tools such as web search, forced tool choice, and documents.
  The client does not see the model's thinking.
- Claude Code loads some tools only when it needs them. The model gets such a tool after a tool search finds it.
  After Claude Code compacts the conversation, the model must search for the tool again.
- Claude Code can put a system message in the conversation. The model gets its text as a reminder in a user message, at the same place.
- On Linux, the relay refuses a system service that runs as another user.
  If many first chats start at once, a server process with a name other than `ollama` can fail the owner check. Retry.
- A server that Subswitch starts has no output log. This route is for Claude Code only.

**Verification.** No live check with a real Ollama server has run yet. The tests use simulated servers.
The macOS app start has only a simulated process test.
The request timeout, stream idle timeout, and 15 min `keep_alive` are initial estimates.
Use `npm run probe:ollama` in a source checkout for the [dry run](../../e2e/gates/README.md#ollama-live-check).
Pass an absolute private evidence folder with `-- --evidence-root`.
