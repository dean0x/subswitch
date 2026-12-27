# Your data, your accounts and costs

This page is a summary. The full notices are on the page of each provider.

Subswitch runs on your computer and listens only on `127.0.0.1`. It makes no analytics or telemetry calls of its own.
A provider gets data only when a request goes to it. Its own terms and data policies apply to that data.

## What each provider gets

| Provider | What goes to it | Full notice |
| --- | --- | --- |
| Anthropic | The requests for Claude models, unchanged by default, with your own Claude sign-in. Also each request whose model has no other route. | [Providers](providers.md#how-subswitch-selects-a-route) |
| OpenAI, through Codex | The conversation, with tool results and inline pictures. | [Pictures on the Codex route](providers/codex.md#pictures-on-the-codex-route) |
| Kimi | The system prompt, messages, tool definitions, tool results and images. | [Kimi data](providers/kimi.md#kimi-data) |
| xAI, through Grok Build | The full Claude Code request text, `CLAUDE.md` files, tool descriptions and tool results. | [Grok Build data and local files](providers/grok.md#grok-build-data-and-local-files) |
| Cursor | Your prompt, system text, tool definitions and tool results. The Cursor CLI controls which local files it sends. | [Cursor data and local access](providers/grok.md#cursor-data-and-local-access), [Cursor limits](providers/grok.md#cursor-limits) |
| Cognition, through Devin | The full Claude Code request text, `CLAUDE.md` files, tool descriptions and tool results. | [Devin terms and data](providers/devin.md#devin-terms-and-data) |
| Google, through `agy` | The full Claude Code request text, `CLAUDE.md` files, tool descriptions and tool results. | [agy terms and data](providers/agy.md#agy-terms-and-data) |
| Z.ai | The system prompt, messages, tool definitions, tool results and any images. | [Z.ai](providers/zai.md#zai-glm-coding-plan) |
| Together AI | The system prompt, messages, tool definitions, tool results and supported user pictures. | [Together data](providers/together.md#together-data) |
| Ollama | The conversation goes only to the Ollama server on this computer. Subswitch refuses a model that Ollama marks as remote, but it cannot take back a prompt. | [Ollama](providers/ollama.md#ollama-local-models) |

Tool results can contain the contents of your files.

**Redirects and fallback.** The target of a rule gets the full context, apart from signed `thinking` and `redacted_thinking` blocks.
It also gets the pictures in the conversation, with pictures from earlier Claude turns.
Together and Ollama get a short text in place of each picture in a tool result. See [Redirects and fallback](redirects.md).

**Agent files of other people.** A project agent file or settings file can name a model of any provider that is on.
Before you use Claude Code in a repository that you do not control, check its `.claude/agents/` files and its settings.

## Risks for your accounts

- **Devin:** Cognition does not say if this use is permitted. It can suspend or end your access without notice.
  The risk stays with your Devin account. Read [Devin terms and data](providers/devin.md#devin-terms-and-data).
- **Antigravity:** Google can decide that this route is a proxy, which its terms forbid.
  The risk stays with your `agy` account. Read [agy terms and data](providers/agy.md#agy-terms-and-data).
- **Z.ai:** The terms do not name Subswitch. Z.ai can restrict plan benefits or ban your account if it treats this relay as an unsupported tool.
  Read [the terms](providers/zai.md#zai-glm-coding-plan) before you turn on the route.

## What can cost money

| Provider | Cost |
| --- | --- |
| OpenAI, Kimi | Requests use the limits of your plan. Each turn on the Codex route sends the pictures again. |
| Cursor | Included models draw from your plan pool. On-demand charges can follow when the pool runs out, and Subswitch cannot see the balance. Paid models need `providers.cursor.allowPaidModels: true`. See [Cursor models](providers/grok.md#cursor-models) and [usage and cost](providers/grok.md#cursor-usage-and-cost). |
| Grok Build | Requests use your Grok account. Subswitch cannot see your balance, or if Grok changes to paid use. |
| Devin | Requests use your Devin quota. Extra usage and auto-reload on your account can cost money, and Subswitch cannot see them. |
| Antigravity | Requests use your quota. Neon and Carbon need a paid plan. |
| Z.ai | Use a GLM Coding Plan key. A Standard key can charge your Z.ai balance. |
| Together AI | Together bills each request per token. It has no budgets and no per-key spend caps, and Subswitch has no spend counter. Use a small prepaid balance with auto-recharge off. See [Together spend](providers/together.md#together-spend). |

- A redirect or fallback to Together needs `"metered": true`. Requests for the Claude source model can then incur charges.
- A fallback can start a cold cache on the other provider. After an HTTP 500 or 503, the same request can run twice.
  See [Cost and context](redirects.md#use-anthropic-first-with-model-fallback).
- The relay has no local token. Any local process that can reach it can use the routes that are on, with your plans and your balance.

## What stays on your disk

| Files | Where | Page |
| --- | --- | --- |
| Relay log and record, with no prompt, code or token | `~/.cache/subswitch/relay/<port>/` | [Logs](logging.md#relay-files-and-exit-events) |
| Observed limits and errors, with no prompt, tool content or credential | `~/.cache/subswitch/limits/<port>/` | [Request limits](cli.md#recording-real-request-limits) |
| Chat workspaces of the Cursor CLI, with system text and tool definitions, and usage records | `<stateDir>/cursor/`, `<stateDir>/cursor-usage/` | [Cursor data and local access](providers/grok.md#cursor-data-and-local-access) |
| Grok chats of the Grok program | `~/.grok/sessions` | [Grok Build data and local files](providers/grok.md#grok-build-data-and-local-files) |
| Grok usage records, with no conversation text | `<stateDir>/grok-usage/` | [Grok Build data and local files](providers/grok.md#grok-build-data-and-local-files) |
| Devin usage records. After a crash, a private folder with conversation text can stay | `<stateDir>/devin-usage/` | [Devin usage records](providers/devin.md#devin-usage-records), [local effects](../SECURITY.md#devin-cli-sign-in) |

`<stateDir>` is `~/.cache/subswitch` by default. The Cursor CLI and `agy` can also keep chat data of their own.
