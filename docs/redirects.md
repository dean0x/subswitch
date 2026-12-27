# Redirects and fallback

## Model redirect

Use `modelRedirects` to select the provider for an exact Claude Code model name.
A rule can affect both the main session and subagents.
A live check covered one Codex target (`codex:gpt-6.2-sol`) with one main turn and one subagent turn.
The Kimi and Together targets and longer sessions had no live check.

**Pictures.** The provider of the target route also gets the pictures in the conversation.
This includes pictures from earlier Claude turns. It also applies to a rule that you made in an earlier Subswitch version.
Together and Ollama get a short text in place of each picture in a tool result.
To keep pictures from these providers, turn the rule off. See [Pictures on the Codex route](providers/codex.md#pictures-on-the-codex-route) and [Together data](providers/together.md#together-data).

> **The Claude Code harness works best with Claude models.** The target can have a
> smaller context window. The target does not receive Claude's signed `thinking`
> and `redacted_thinking` blocks. Start a new Claude Code session after each rule change.

### Turn a redirect on or off

1. Add a rule to your [user config](configuration.md#configuration) or to a file selected with `SUBSWITCH_CONFIG`.
   A project config cannot set `modelRedirects`, even to an empty object.
   This example sends requests for `claude-opus-5-6` to the Codex backend:

   ```json
   {
     "modelRedirects": {
       "claude-opus-5-6": { "target": "codex:gpt-6.2-sol" }
     }
   }
   ```

2. Run `subswitch doctor` with the same config file as the relay.
   Check the `redirect:` rows for the file rules.
   If the active rules differ from the file rules, `doctor` shows `live redirect:` rows.
3. Wait at least 1 s after the file write.
   Start a new Claude Code session on the source model.
   The relay can apply valid rule changes with no restart. See [Reload the config](configuration.md#reload-the-config).

To turn a rule off, set `"enabled": false`. A disabled named rule still selects its Claude model.
To stop that model selection too, remove the rule.
Check the file rules with `subswitch doctor`. Wait at least 1 s after the write. Start a new Claude Code session.

### Rule and request behavior

- Use the exact source name that Claude Code sends. A rule for `opus` does not match `claude-opus-5-6`.
  A rule does not follow a model family or a pattern. When Claude Code changes to a new model, add a rule with the exact new name.
  A `target` rule requires a reserved Claude name. A `primary` rule can also use a [named source](#use-a-named-source-for-a-subagent).
  A source cannot also be a `routes` key.
- Use `provider:model` for the target. Use a registered ID or a built-in family such as `codex:sol`.
  Redirects ignore config aliases. An explicit route name or another Claude model cannot be a target.
  An `ollama:` target needs a `providers.ollama` block. Its model must pass the local checks at request time.
  If Ollama is off, the relay keeps the rule and `doctor` shows a `redirect warning:` row.
  A request that the rule sends to Ollama then gets a local 400 that names the rule.
  A `grok:` model cannot be a target.
  Kimi needs a `providers.kimi` block. The relay refuses an invalid active rule at startup.
- An enabled redirect to a removed route, Gemini or Cursor, loads as a dead rule. It does not match requests.
  The banner and `doctor` mark the rule as dead. A disabled rule stays off.
- The health reply includes `modelRedirects` only if the relay has rules.
  This list includes disabled and dead rules.
- **Paid use requires opt-in.** Direct requests require a `providers.together` block. Use `together:<model-id>` for an unregistered model.
  If a rule to a paid target has `"metered": true`, requests for the rule's Claude source model can incur charges.
  See [Together spend](providers/together.md#together-spend).
- If a request matches a `target` rule, it never reaches Anthropic. This rule has no fallback list.
  `POST /v1/messages` uses the target model. `POST /v1/messages/count_tokens` gives a local estimate.
  Other `/v1/messages` paths that match this rule get a local 400.
- For a `target` rule, the response `model` is the target ID, not the source name.
  For a `target` rule to Codex, the relay uses the model ID from the upstream reply if it is present.
- If a body exceeds `limits.maxBufferedBodyBytes`, a `target` match on either supported path gives a local 413.
  If the relay cannot read the model from the body prefix, it skips the rule and sends the body to Anthropic.
  If any `target` rule is on or a named rule exists, the relay logs `model_redirect_unsniffed` for that request.

### Use Anthropic first, with model fallback

Use a `primary` rule to keep Anthropic as the first choice. A match can reach Anthropic.
Use the same config and reload steps as for a `target` rule.

```json
{
  "modelRedirects": {
    "claude-opus-5-6": {
      "primary": "anthropic",
      "fallbacks": [
        { "target": "codex:gpt-6.2-sol" },
        { "target": "together:ORG/MODEL", "metered": true }
      ]
    }
  }
}
```

List one to three distinct `provider:model` entries in order. Use exact model IDs or built-in families, not config aliases.
For an enabled rule, the relay resolves each entry at startup and on reload. Two entries cannot resolve to the same target.
Replace `ORG/MODEL` with the exact model ID from Together.
For each paid entry, set its own `"metered": true`. Do not set `metered` on the rule.
Kimi requires `providers.kimi`. An `ollama:` fallback requires `providers.ollama` and must pass the same local checks as a direct Ollama request.
If Ollama is off, a hop to that fallback gets a local 400 and the relay tries no later target.
The relay refuses Anthropic and `grok:` models as fallback targets.
An enabled rule with a fallback to a removed route stops load with `target route was removed`.
Set `"enabled": false` to stop fallbacks for this rule.

**Triggers.** The default is `["limit"]`. Set `triggers` on a `primary` rule to opt in to other Anthropic replies.
Each list must include `limit`. Use only these values, with no duplicates:

- `limit`: HTTP 429 with at least one accepted unified status header. All accepted values in the reply must be `rejected`.
  The accepted headers are `anthropic-ratelimit-unified-status` and the `-5h-status`, `-7d-status`,
  `-7d-sonnet-status` and `-7d-opus-status` forms of that prefix.
- `overload`: HTTP 529 only.
- `server_error`: HTTP 500 or 503 only.

For example, use `"triggers": ["limit", "overload"]` to add HTTP 529.
A generic 429, blocked-model refusal, HTTP 502 or 504, transport error or error in a 200 stream does not start a fallback.
A hop requires a complete `POST /v1/messages` body and must start before the reply reaches the client.
Larger request bodies, `count_tokens` and other `/v1/messages` paths go to Anthropic without fallback.
If the Anthropic reply exceeds 64 KiB, the relay sends the original reply to the client.

**Order and return.** A new conversation tries Anthropic first. If a trigger matches, the relay checks the fallback list in order.
It skips targets in cooldown, targets with a probe in progress, and targets that do not pass the dispatch checks.
If no fallback can serve, the client gets the original Anthropic reply.
If a fallback returns an error, the client gets that error without another hop.
After a non-limit hop returns an error, the client does not get the original Anthropic error.
The client does not run its overload retry for the original error.

After a successful limit hop, the next tool turn tries that target first.
A hop for `overload` or `server_error` does not pin the conversation to the fallback target.
If the hop serves the request, the relay clears the older pin for that conversation unless a newer pin exists.
The next tool turn can return to Anthropic.
If Anthropic refuses that turn as invalid, the relay returns the refusal and the subagent run ends.
In the live check of 2026-12-02, Anthropic accepted a tool result for a Codex `tool_use` after an `overload` hop (HTTP 200).
That was one run with one `Read` call. It does not prove that Anthropic always accepts such a turn.
A new user text turn with no tool result tries Anthropic again if it is ready or can accept a recovery probe.
If Anthropic is still unavailable, that turn uses list order and can move from a later fallback to an earlier one.

Only a recognized Codex limit starts a cooldown for a ready fallback. The relay skips that target until the cooldown ends.
Together and Kimi do not record limits for this rule. An ordinary 403 or 500 can leave the same fallback eligible for the next request.
The relay caps limit cooldowns at one hour. An ordinary `overload` or `server_error` reply starts no cooldown.
If an Anthropic recovery probe gets an `overload` or `server_error` reply, the relay caps the wait before the next probe at 60 seconds.
A `limit` reply keeps the one-hour cap.
A restart clears cooldowns and conversation pins.
A reload keeps a fallback pin if its source still has a `primary` rule with the same target.
If the rule loses the target, the relay drops that pin. A request that finishes later cannot restore it.

Use **one account per relay**. Two Anthropic sign-ins share the same cooldown for a source model.
A capped live check on 2026-12-02 covered the fallback route and the opt-in triggers, with `codex:gpt-6.2-sol` as the target.
In that check, a local injector sent a synthetic 429, 529 and 500 in place of Anthropic. Real Anthropic and real Codex served the other requests.
The `limit` hop, the tool-turn pin, the recovery probe and the return to Anthropic passed.
The `overload` and `server_error` hops passed with no pin.
The Anthropic limit signature still has no live confirmation. A real 529, 500 or 503 from Anthropic had no live check.
Tests also cover the opt-in triggers and the limit path. See the [model fallback probe](../e2e/README.md#model-fallback-probe).

**Cost and context.** An HTTP 500 or 503 can follow a full inference. The same request can run twice.
A metered fallback bills each hop it serves.
Each affected session can start a cold cache on the other provider.
The target gets the full context apart from signed `thinking` and `redacted_thinking` blocks.
A paid target can charge for that full input and its output. See [Together spend](providers/together.md#together-spend).

**Pictures.** The provider of each fallback target that the relay tries also gets the pictures in the conversation.
This includes pictures from earlier Claude turns. It also applies to a rule that you made in an earlier Subswitch version.
Together and Ollama get a short text in place of each picture in a tool result.
To keep pictures from these providers, turn the rule off. See [Pictures on the Codex route](providers/codex.md#pictures-on-the-codex-route) and [Together data](providers/together.md#together-data).

**Reports.** The fallback reply names the target model.
The serve banner and `subswitch doctor` list the targets in order for enabled file rules.
Both show triggers only if the list differs from the default.
Health shows the number of targets, the Anthropic state and non-default triggers, but not the target IDs.
For a named rule, health also reports `claudeModel`.
An older CLI can detect a newer relay but cannot verify live redirect rules if health reports named sources or non-default triggers.

### Use a named source for a subagent

Use a named `primary` rule to give a subagent its own fallback list.
Put `model: review-with-fallback` in the agent file. The relay matches the rule only if Claude Code sends that exact name.
A capped live check on 2026-12-02 passed for a named rule with `claudeModel` `claude-haiku-5-5`.
In that check, the client sent the named source with `--agent`. Real Anthropic accepted the rewritten body.
The relay logs kept the named source. The limit hop, pin and return to Anthropic passed as for a reserved source.

```json
{
  "modelRedirects": {
    "review-with-fallback": {
      "primary": "anthropic",
      "claudeModel": "claude-opus-5-6",
      "fallbacks": [{ "target": "codex:gpt-6.2-sol" }]
    }
  }
}
```

- Use a Claude catalog ID for `claudeModel`. Tier names, bracket forms and IDs outside the catalog do not qualify.
  A new Claude model needs a subswitch release that lists it. Do not set `claudeModel` on a reserved source.
- Choose a source of at most 128 characters. Start with a lowercase letter or digit.
  Use only lowercase letters, digits, `.`, `_`, `[`, `]` and `-`.
  Do not reuse a model ID, model family, provider alias, Claude ingress alias or explicit `routes` key.
  The config load fails on a collision, even if the rule is off. A registry upgrade can cause this failure by design.
- A named match uses the rule, not an explicit route or alias. Explicit routes stay in the separate schema 3 contract.
  The relay does not match the replacement model against another rule. Rules do not chain.
- The relay replaces only the `model` value for Anthropic and adjusts `content-length` as needed. Logs keep the original name.
  Set `"enabled": false` to keep the model rewrite but stop all fallbacks for this name.
  `subswitch doctor` accepts this name in an agent file whether the rule is on or off.
  On a machine without the rule, the name resolves like any other model name.
- Fallback pins and the Anthropic cooldown are per source name, not per `claudeModel`.
  Two named rules for the same Claude model do not share pins.
- The relay also rewrites `count_tokens` and bodies above `limits.maxBufferedBodyBytes`. Neither can use fallback.
  For a buffered named match, two top-level `model` keys give a local 400 with no upstream request.
  Above the buffer limit, the relay can rewrite only a first top-level `model` field that fits in the first 8 KiB.
  If the prefix does not identify a model, the relay sends the body unchanged to Anthropic. If a match cannot be rewritten, it returns 400.
  The relay cannot detect a duplicate in the rest of the streamed body. Only Anthropic can receive that body.

### Switch to Claude when a provider sign-in fails

Set `authFallbacks` in the user config or the file that `SUBSWITCH_CONFIG` names. A project config cannot set it.
An older relay refuses a config file with this key.

```json
{
  "authFallbacks": {
    "terra": { "claudeModel": "haiku" },
    "gpt-6.1-terra": { "claudeModel": "claude-haiku-5-5" }
  }
}
```

- Use the model name exactly as the client sends it. A short name and its full ID are two separate keys.
  In this example, `terra` resolves to `gpt-6.1-terra`. Each key selects only its own entry.
- The key must resolve to a non-Claude provider target. The request must use that same target.
  Without a matching entry, the relay does not switch.
  A catalog ID is not required. A redirect does not let a request use the entry for its destination name.
- Use a Claude catalog ID or one of the Claude families `opus`, `sonnet` and `haiku` for `claudeModel`.
  The relay resolves the family when it switches. It does not apply user aliases or model redirects to that choice.
- The relay checks up to 64 entries in file order. The one-based position counts all entries, even ignored entries.
  A repeated source key rejects the config, even if one spelling uses JSON escapes.
- The relay ignores an entry if the source does not resolve, its provider is off, or the Claude model is not valid.
  A Kimi source does not need a provider block. An explicit off setting excludes the source.
  Together needs its block for direct requests and for this table.
  Z.ai, `agy`, and Devin cannot be sources. A `zai:`, `agy:`, or `devin:` entry fails config load.
  The relay ignores an `ollama:` source, because a local model has no sign-in.
  Grok Build cannot be a source. The relay ignores a `grok` or `grok:` entry, and a saved Grok name, with the reason `source_not_allowed`.
  It ignores an entry for a removed route, such as `composer`, with the reason `provider_off`.
  A request for a removed Gemini model gets the removal reply, not a switch to Claude.

| Provider | When the relay can switch to Claude |
| --- | --- |
| Codex, Kimi, Together | A final model call returns HTTP 401. |

A missing or expired sign-in returns the provider's sign-in instructions. It does not cause a switch.
Run the command for your provider in your own terminal:

| Provider | Sign-in command |
| --- | --- |
| Codex | `codex login` |
| Kimi (global) | `kimi login` |
| Kimi (mainland China) | `kimi login --region mainland-cn` |

After you sign in again, retry the request. The next request can use the new sign-in without a relay restart.
An HTTP 401 from a setup call or a token service does not qualify.
An HTTP 403 from the model call does not cause a switch. The relay never switches after it starts the client reply.
Only complete Claude Code `/v1/messages` requests within `limits.maxBufferedBodyBytes` can switch.
The switch does not apply to `count_tokens` or a primary-rule hop.
A duplicate key on the message path stops the switch. The client gets the normal provider reply.

Any `thinking` or `redacted_thinking` block in the history stops the switch, even if a Claude model wrote it.
For example, a `/model` change in the same session does not remove blocks from a turn with extended thinking.
If the switch would run without that block, the client gets the normal provider error with this sentence added:

> The switch to Claude did not run because the conversation holds thinking blocks.

If the switch runs, the relay sends one request to Anthropic with the client's sign-in.
It changes only the model value in the request body. It keeps the history and does not retry if Anthropic refuses the request.
The relay leaves Claude's reply body unchanged. The switch appears in the `auth_fallback` warning and the `auth_fallback:{provider}` route label.
With thinking on, Anthropic may refuse a tool turn that has no thinking block. This case has no live confirmation.
See [Log events](logging.md#log-events) for the switch, ignored entries and the history stop.
