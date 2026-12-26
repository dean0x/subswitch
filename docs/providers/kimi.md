# Kimi

## Kimi Code (Kimi CLI sign-in)

> **Kimi uses auto mode without a config block.** Only a Kimi request reads the global sign-in.
> Add a user config block for mainland China or for a [model redirect](../redirects.md#model-redirect) to Kimi.
> Set `providers.kimi.enabled: false` to turn Kimi off.

The Kimi route works on macOS and Linux. The automated tests use
simulated Kimi servers. See [Kimi models](#kimi-models) for the live check results.

1. Sign in with `kimi login` in your own Terminal. For the mainland China region, use
   `kimi login --region mainland-cn`. SubSwitch supports the files of Kimi CLI versions
   0.38.0 to 2.7.2.
2. For a custom setup, add a block to your user configuration (`~/.config/subswitch/config.json`):

   ```json
   {
     "providers": {
       "kimi": {}
     }
   }
   ```

   If the relay is already on, it can apply this change at the next [config check](../configuration.md#reload-the-config).

3. Set a Claude Code subagent to a Kimi model. For example, use `model: kimi`.

Text `subswitch doctor` checks the Kimi sign-in only with an enabled block.
Health reports `configured: false` for Kimi and Cursor in auto mode or when the route is off.
For an enabled Kimi block, health checks if the sign-in file exists.
The serve banner shows `(auto)` for Kimi and Cursor without a provider block.
It shows `(not turned on)` for `enabled: false`. With an enabled block, it shows the host or `Cursor CLI`.
The Cursor count shows the compiled model versions that the current policy permits.
If a Claude Code agent selects Kimi or Cursor with no provider block, text `doctor` shows an `agent model:` info row.
This row identifies the provider in auto mode. It does not check the sign-in or cause `doctor` to fail.

### Kimi sign-in

- SubSwitch never runs the Kimi CLI and never starts a sign-in. It reads the sign-in file
  that the Kimi CLI writes for the region, under `~/.kimi-code/credentials/`.
- SubSwitch renews the sign-in when the Kimi CLI does: when less than 300 s, or less than
  half of the token life, is left. It also renews once after Kimi refuses an access token
  (401), then sends the request once more. Each renewal runs under the Kimi CLI lock in
  `~/.kimi-code/oauth/`, and SubSwitch writes the new sign-in back to the same file, with
  every key of the file. So the Kimi CLI and SubSwitch can share one sign-in.
- SubSwitch keeps a small renewal record beside the lock (a file that ends in
  `.subswitch-renewal.json`). A renewal that may have reached Kimi is not sent again.
  If the sign-in expires, the reply tells you to run `kimi login` for `global`.
  For `mainland-cn`, it tells you to run `kimi login --region mainland-cn`.
- The sign-in file and its folders must be private to your user: mode 0700 on the folders,
  mode 0600 on the file, owned by you, with no links. A folder above them must not be open
  to writes by other users. Otherwise SubSwitch refuses the file with a local 401.
- SubSwitch does not read `KIMI_CODE_HOME`. If you set it for the Kimi CLI, set
  `providers.kimi.authFile` to the sign-in file in that folder.
- The Kimi token goes only to the Kimi hosts of the region. Client headers and client
  credentials never go to Kimi. Kimi gets the name and version of SubSwitch and a random
  device id that is new for each process. The relay refuses HTTP redirects from Kimi. The token is
  not in logs, error bodies, `doctor` output, `models --json` or the health endpoint.
- `subswitch doctor` reads the file with the same checks and shows the expiry and whether a
  renewal is due. It never renews and takes no lock.

### Kimi models

- The active Kimi models are `k3.1-pro`, `k3.1-pro-highspeed`, `kimi-for-coding` and
  `kimi-for-coding-highspeed`. Use the exact ID or `kimi:<id>` to pin a model.
  You can also set a `providers.kimi.aliases` entry.
- The short name `kimi` selects `k3.1-pro`. The registry marks `k3` and `k3-256k` retired. Exact pins still go to Kimi.
- The short name `kimi-highspeed` selects `k3.1-pro-highspeed`.
- `kimi-highspeed` works only on a Kimi plan that includes `k3.1-pro-highspeed`. Other plans get the Kimi refusal.
- The Kimi route accepts `low`, `high`, and `max` in `output_config.effort`. The Kimi default is `high`.
  If the effort is unsupported, the relay omits it and logs one `unsupported_effort_dropped` warning.
  The relay keeps the other `output_config` fields.
- On 2026-12-06, `k3.1-pro` passed the live check. The test account plan refused `k3.1-pro-highspeed` with a 403 `permission_error`.
  See [Known limitations](../limits.md#known-limitations) for the earlier `kimi-for-coding` check.
- SubSwitch sends the request to `<baseUrl>/messages?beta=true`. `count_tokens` gets a
  local estimate and makes no Kimi call.
- Thinking blocks in the client history are not sent to Kimi, because their signatures
  belong to another service. Kimi thinking is not shown to the client. SubSwitch keeps the
  Kimi thinking of a tool turn in process memory and sends it back only to Kimi.
- Claude Code loads some tools only when it needs them. Kimi gets such a tool after a tool search finds it.
  A system message inside the conversation goes to Kimi as a reminder in the user message before it.
  The `context_management` field of Claude Code does not go to Kimi, because it needs a beta header that the relay does not send.

### Kimi failures

A Kimi failure gives a fixed local error unless it qualifies for [a switch to Claude](../redirects.md#switch-to-claude-when-a-provider-sign-in-fails).
The relay can renew the sign-in once after a 401 and try Kimi again.
A 429 or 408 from the token service does not mean the sign-in has ended and does not cause a switch.
If the Kimi CLI marked the sign-in file as ended, the relay does not switch.
`subswitch doctor --json` shows `expired`, and the client gets the normal Kimi reply.

The Kimi route refuses `tool_choice` type `"tool"` with a local HTTP 400. Types `"auto"`,
`"any"` and `"none"` pass through unchanged. The live check sends only `"auto"`.
No live run tested `"any"` or `"none"`.

The `kimi_request_rejected` warning has `errorCode=forced_tool_choice` for this refusal.
The `kimi_upstream_error` warning includes `upstreamErrorType`: a known Anthropic error
type, `other` for an unknown type string, or `none` when the first 2 KiB of the body is
not a JSON object with a string `error.type`.

### Kimi data

Each Kimi request sends the conversation to Kimi: the system prompt, the messages, the tool
definitions, the tool results (which can hold the contents of files that tools read) and
images. Kimi's terms and data policies apply to this data.

### Kimi configuration

The whole `providers.kimi` block loads only from the user configuration or from the file
that `SUBSWITCH_CONFIG` names. A project `subswitch.config.json` that sets
`providers.kimi`, even to `{}` or `null`, fails at load.

- `providers.kimi.region` is `global` (the default: `api.kimi.ai` and `auth.kimi.ai`) or
  `mainland-cn` (`api.kimi.com` and `auth.kimi.com`). The region selects the Kimi hosts
  and the Kimi CLI sign-in file.
- `baseUrl` and `oauthTokenUrl` must use the HTTPS host of the region on the default port.
  `authFile` must end in `credentials/<file of the region>`. Any other value fails at load.
  The Kimi block has no `allowInsecureBaseUrl` key.
  A loopback URL passes the config load but prevents relay startup.
- The [config reference](../configuration.md#config-reference) lists every `providers.kimi` key.
