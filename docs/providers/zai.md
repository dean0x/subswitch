# GLM

## Z.ai (GLM Coding Plan)

**This route is experimental.** The live protocol check is still pending. The route is off by default.

**Terms.** [Z.ai subscription terms, section 4.2](https://docs.z.ai/legal-agreement/subscription-terms):

> You understand and agree that the usage quota under GLM Coding Plan is only used within officially supported tools. If the system detects usage through unauthorized or unsupported tools (such as SDK-based access or other third-party integrations), some subscription benefits may be restricted to ensure fairness and service stability.
>
> You shall not use the GLM Coding Plan quota for general-purpose API access or any scenarios outside such tools, including but not limited to directly invoking model APIs from your own applications, bots, websites, SaaS products or other systems, unless you have entered into a separate written agreement with Z.ai.

The [Z.ai usage policy](https://docs.z.ai/devpack/usage-policy) says: “Accounts with more than three violations may be banned.”
Claude Code is a supported tool, but the terms do not name Subswitch.
Z.ai can restrict plan benefits or ban your account if it treats this relay as an unsupported tool.
Subswitch identifies itself to Z.ai. Turn on this route only if you accept this risk.

**Before setup.** Use a GLM Coding Plan key. A Standard key can charge your Z.ai balance.
Subswitch checks the key format locally. It cannot tell the two key types apart.
Remove the Z.ai `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` values from your Claude Code settings.
Use the usual [Subswitch setup](../cli.md#quick-start) for Claude Code.

A workspace agent or settings file can select a `zai:` model after you turn on the route.
Review the `.claude/agents/` files and Claude Code settings before you use a workspace you do not control.
Each Z.ai request sends the system prompt, messages, tool definitions, tool results, and any images to Z.ai.
Tool results can contain file contents. Z.ai terms and data policies apply to this data.

**Setup.** On macOS, run `subswitch login zai` in a terminal.
Read the terms and the charge notice. Type `yes` only if you agree. Enter your key at the masked prompt.
The command saves the key to the `Subswitch Z.ai Coding Plan key` item in macOS Keychain (account `subswitch`).

For scripts or other systems:

1. Export `SUBSWITCH_ZAI_API_KEY` from a secret store. Do not type the key on the command line.
2. If you accept the terms, run `subswitch login zai --accept-terms`.
3. Start the relay from an environment that supplies the same key.

The environment key takes precedence over the Keychain item. The macOS login service uses the Keychain item, not the shell key.
Both setup methods write the opt-in to your user config or the explicit `SUBSWITCH_CONFIG` file.
An environment key alone does not turn on the route. Login makes no network call.
Use `subswitch doctor` to see the route status.
After you replace the key in Keychain, [restart the relay](../configuration.md#apply-a-setting-that-needs-a-restart).
After you change the environment key, stop the relay and start it again from a shell that has the new key.

**Model names.** Use `zai:glm-5.4`, `zai:glm-5.3`, `zai:glm-5.3-flash`, `zai:glm`, or `zai:glm-flash` on a Claude Code subagent's `model:` line.
Bare `glm-5.3` and `glm-5.3-flash` still select Together and use your Together balance if that route is on.
This route uses the international endpoint only. It does not accept `[1m]` names or custom aliases.
Do not use Z.ai as a redirect target, fallback target, or `authFallbacks` source.

**Tools and system messages.** Claude Code loads some tools only when it needs them. Z.ai gets such a tool after a tool search finds it.
A system message inside the conversation goes to Z.ai as a reminder in the user message before it.
The `context_management` field of Claude Code does not go to Z.ai, because it needs a beta header that the relay does not send.

**Failures.**

| What you see | What to do |
| --- | --- |
| Route not on | Run `subswitch login zai`. |
| HTTP 401 | Replace the key, then load it. See **Setup**. |
| Plan quota, balance, spend limit, expired plan, or model not in plan | Check your plan and balance. The relay tells Claude Code not to retry when it can still set reply headers. |
| Rate limit or temporary overload | Retry later. The relay passes a numeric retry delay only if Z.ai supplies a valid `Retry-After` header on an HTTP error. |

The relay does not send a failed request to another provider. After a stream starts, it can send only an error frame, not a new status or retry header.

**Undo.**

1. Remove the `providers.zai` block from the config file.
2. Delete the `Subswitch Z.ai Coding Plan key` item from macOS Keychain Access if you stored a key there.

**Verification.** The live protocol check is still pending. The automated tests use simulated replies.
From a source checkout, run `npm run probe:zai -- --dry-run --evidence-root "$evidence_root"` with a private, absolute evidence folder.
The dry run makes no provider calls. To check the protocol with your own plan key, use `--live` instead of `--dry-run`.
Live mode refuses CI and requires a terminal and consent to the limits.
It sends at most seven requests with up to 256 output tokens each, with no retries.
The last request to the relay has the fields that Claude Code sends, and it continues a conversation after a tool search. The other requests are simple.
If Z.ai refuses the last request, the report shows the HTTP status and an error class. The result `accepted_but_cut` means that Z.ai accepted the request, but the reply used all output tokens. This result is a pass.
The check uses its own config and client folder. It tests the Messages protocol, not a native Claude Code session.
