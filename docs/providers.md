# Providers

Subswitch is a local proxy. It selects the provider by model name.
Claude Code keeps its agents, tools, permissions and execution loop. The relay does not patch client binaries.

| Provider | Model names | Sign-in | On by default | Page |
| --- | --- | --- | --- | --- |
| Anthropic | Claude models, and each name with no other route | Your Claude Code sign-in | Yes | [Redirects and fallback](redirects.md) |
| OpenAI, through Codex | Registered OpenAI models and aliases, such as `sol` | `codex login` | Yes | [GPT](providers/codex.md) |
| Kimi Code | `kimi`, `kimi:<id>` | `kimi login` | Yes, for the global region | [Kimi](providers/kimi.md) |
| Grok Build | `grok:<id>`, `grok` | Sign in to `grok` | Yes, if the `grok` program is installed. All rows of its live check have passed on macOS, in two checks on different commits | [Grok Build](providers/grok.md) |
| Devin CLI | `devin:<id>` | `devin auth login` | Yes. Experimental | [Devin](providers/devin.md) |
| Antigravity CLI | Listed `agy:` names | Sign in to `agy` | Yes. Experimental | [Antigravity](providers/agy.md) |
| Z.ai | Qualified `zai:` names | Your GLM Coding Plan key | No. Experimental: the live protocol check is still pending | [GLM](providers/zai.md) |
| Ollama | `ollama:<name>` | None. The models are local | No. A live check is still pending | [Ollama](providers/ollama.md) |
| Together AI | `together:<model-id>`, registered Together IDs and family names | Your own paid API key | No. Together charges your balance for each request | [Together AI](providers/together.md) |

Before you use a provider, read its terms and data notes on its page. [Your data, your accounts and costs](data-and-costs.md) has a summary.

## How Subswitch selects a route

- **OpenAI:** Subswitch translates registered OpenAI models and aliases to Responses.
- **Anthropic:** By default, Subswitch sends the request body to Anthropic unchanged.
  For a named match on this path, Subswitch replaces the model value with `claudeModel` and adjusts `content-length` as needed.
  It preserves all other body bytes. An off named rule still selects `claudeModel`, but it cannot use a fallback.
  A [model redirect](redirects.md#model-redirect) can send a request to a different provider.
- **Together AI:** Direct requests require a `providers.together` block. They go to Together Chat Completions.
- **Kimi Code:** The global region does not need a config block.
- **Devin CLI:** No config block is required.
- **Grok Build:** No config block is required.
- **Antigravity CLI:** No config block is required.
- **Ollama:** Add a `providers.ollama` block to turn the route on.

Default routing does not switch models or billing modes after a failure.
Opt-in explicit routes can select another subscription profile before response commitment.
An unknown model with no other route goes to Anthropic.

```
Claude Code ──► Subswitch ──► OpenAI for selected OpenAI models
                         ├─► Together for together: models (your paid key)
                         ├─► Kimi for Kimi models
                         ├─► Grok Build for grok: models
                         ├─► Z.ai for zai: models (opt-in)
                         ├─► agy for agy: models (experimental)
                         ├─► Ollama for ollama: models (local, opt-in)
                         ├─► Devin CLI for devin: models (experimental)
                         └─► Anthropic for other requests
```

## Removed Gemini route

The Gemini sign-in route is removed. It is not available in auto mode or with a provider block.
The relay returns HTTP 400 with a removal message for these model names:
`gemini:` names, registered bare Gemini IDs, and the short names `hydrogen`, `neon` and `carbon`.
Legacy aliases that resolve to Gemini also get this reply. For Antigravity, use the separate [agy route](providers/agy.md#agy-per-turn-route).

An existing `providers.gemini` block still loads. The serve banner and text `doctor` show the route as removed.
Each also lists the keys you set as ignored. Health and the model reports mark Gemini as removed.
If an agent names a removed Gemini model, text `doctor` reports that pin as a failure.
See [Model redirect](redirects.md#model-redirect) for the effects on existing rules.

## Removed Cursor route

The route through the Cursor CLI is removed, and Composer goes away with it.
The relay returns HTTP 400 for bare `composer` and for `cursor:` names that are not saved Grok names.
The message is: "This name belongs to a route that was removed. Subswitch has only Grok models here. Select `grok:grok`."
A saved Grok name selects the Grok Build route.

An old `providers.cursor` block does nothing. It still loads. Health and the model reports mark the route as removed.
See [If you used Composer or the Cursor CLI](providers/grok.md#if-you-used-composer-or-the-cursor-cli).

## Removed Codex client

Subswitch no longer gives Claude models to the Codex CLI. You can still use OpenAI models in Claude Code.
At its next start, Subswitch removes its own line from your Codex config, and keeps a copy next to it: `config.toml.subswitch-backup-1` (up to `-5`). Then restart Codex.
If Subswitch stops in the middle, a file `config.toml.subswitch-<random>.tmp` can stay in the same folder. You can delete it.
Subswitch changes the file only if the line is exactly its own and has the port of this relay. To remove it yourself, delete `openai_base_url = "http://127.0.0.1:4141/codex/backend-api/codex"`, or the form that ends in `/codex/v1`.
If a Codex agent file names a Claude model, such as `sonnet`, change it to an OpenAI model.
An old `codexIngress` block still loads. Only `codexIngress.claude.aliases` still has an effect, on routes with a Claude target.

Keep the old block if it has an earlier Codex address that you still need. The repair can restore that address.
If a route uses an alias from this block, write the full Claude model ID in the route before you remove the block.
A route that lists only `codex` is not used. A route that lists both clients applies only to Claude Code.

If your relay uses a port other than `4141`, use that port to identify the line.
Until you restart Codex, requests to the old address get a local reply with restart instructions.
Run `subswitch doctor` without `--json` to see a saved copy or a remaining line. The check does not change the file.
