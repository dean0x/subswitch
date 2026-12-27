# Subswitch: the most powerful model router for Claude Code

[![npm version](https://img.shields.io/npm/v/subswitch)](https://www.npmjs.com/package/subswitch)
[![CI](https://github.com/dean0x/subswitch/actions/workflows/ci.yml/badge.svg)](https://github.com/dean0x/subswitch/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/dean0x/subswitch/blob/main/LICENSE)

**Put Codex, Kimi, Grok, Devin, Antigravity and GLM on your Claude Code team.**

You already pay for more than one AI subscription. Now they work together, in the one place you work. Give each job to the model that does it best. Get a second opinion from another lab before you merge. Set a backup, and when Claude hits its limit, you keep going on Codex or Kimi.

Codex, Kimi and Grok (on your Cursor plan) are ready when you are. Devin and Antigravity work when you are signed in to their own CLIs. GLM needs your own key. All three are experimental. Grok Build, with its `grok:` names, is on when the `grok` program is installed and needs your Grok sign-in. No live check of that route through Subswitch has run yet.

You need Claude Code with a Claude subscription, and the Codex CLI. Run this in your project:

```bash
npm install -g subswitch && codex login
subswitch init --yes && subswitch serve --detach
```

`init` connects Claude Code in this project, and `serve --detach` starts Subswitch in the background on macOS and Linux. Subswitch needs Node.js 22 (22.15 or later) or 24+.

Open a new Claude Code session, and GPT is on the team. `subswitch doctor` checks your sign-in and your setup.

## Claude writes the code. GPT reviews it.

A model from another lab reads your code with fresh eyes. Give it a seat on the team in `.claude/agents/gpt-reviewer.md`:

```markdown
---
name: gpt-reviewer
description: Reviews the current branch and reports real bugs.
model: sol
effort: high
---

Review the changes on this branch. Report only bugs you can prove.
```

`sol` is GPT-6.2 Sol, on your ChatGPT plan. Ask for the agent the way you ask for any other subagent:

```text
you: use the gpt-reviewer agent on this branch
```

GPT reads your files and runs your commands through Claude Code itself. Your agents, your hooks and your permission rules stay in charge, and the answer comes back to Claude.

## The subscriptions you have. The models you want.

Sign in once with the provider's own command. No API key for either of these:

| Your subscription | Sign in | Write this in the agent file | The model you get |
|---|---|---|---|
| ChatGPT, through Codex | `codex login` | `model: sol` | GPT-6.2 Sol |
| | | `model: astra` | GPT-6.3 Astra |
| | | `model: terra` | GPT-6.1 Terra |
| | | `model: luna` | GPT-6 Luna |
| Kimi Code | `kimi login` | `model: kimi` | Kimi K3.1 Pro |

Start with `sol`. The short names follow the newest generation: upgrade Subswitch, and `sol` moves to the next Sol while your agent files stay the same.

`subswitch models` shows the full GPT and Kimi lineup. There is more to add to the team:

- [Grok and Composer](https://github.com/dean0x/subswitch/blob/main/docs/providers/grok.md), on your Cursor plan. That page also has Grok Build, with your Grok sign-in.
- [Devin](https://github.com/dean0x/subswitch/blob/main/docs/providers/devin.md), [Antigravity](https://github.com/dean0x/subswitch/blob/main/docs/providers/agy.md) and [GLM](https://github.com/dean0x/subswitch/blob/main/docs/providers/zai.md). Each page has the setup and the terms of the provider.
- [Local Ollama models](https://github.com/dean0x/subswitch/blob/main/docs/providers/ollama.md), and any [Together AI](https://github.com/dean0x/subswitch/blob/main/docs/providers/together.md) model with your own paid key.

## Claude hits its limit. You keep working.

Pick a backup for the Claude model you use, and Subswitch moves your session to it when Claude says you have reached your limit. When Claude is ready again, your next message goes back to Claude.

Put this in `~/.config/subswitch/config.json`. The name on the left is the Claude model you use:

```json
{
  "modelRedirects": {
    "claude-opus-5-6": {
      "primary": "anthropic",
      "fallbacks": [{ "target": "codex:sol" }]
    }
  }
}
```

Name up to three backups, in the order you want them, and add an entry for each Claude model you want covered. For a Kimi backup, use `"kimi:kimi"` and add `"providers": { "kimi": {} }` to the same file. [How fallback works](https://github.com/dean0x/subswitch/blob/main/docs/redirects.md#use-anthropic-first-with-model-fallback)

## Or let GPT lead

Swap that rule for this one and the team turns around. Run your main session on Opus 5.6, and GPT-6.2 Sol takes it over, while your subagents with `model: sonnet` stay on Claude:

```json
{
  "modelRedirects": {
    "claude-opus-5-6": { "target": "codex:sol" }
  }
}
```

Claude Code keeps its agents, its tools and its permission rules. The model behind it is your choice. [What each provider gets](https://github.com/dean0x/subswitch/blob/main/docs/data-and-costs.md)

## Built to disappear

- **Your Claude traffic stays yours.** Requests for Claude pass through byte for byte, with your own Claude sign-in.
- **One relay for every session.** It runs on your machine and listens only on `127.0.0.1`. No account, no telemetry.
- **Project by project.** `subswitch init` connects the project you are in. Your other projects stay exactly as they are.
- **Change the rules while you work.** Save a new rule, and Subswitch picks it up without a restart. Your next Claude Code session uses it.
- **Know what runs where.** The log names the model, the route, the status and the time of each request. Your prompts and your code never go into it.

## Go deeper

[Providers](https://github.com/dean0x/subswitch/blob/main/docs/providers.md) · [Redirects and fallback](https://github.com/dean0x/subswitch/blob/main/docs/redirects.md) · [Models and effort](https://github.com/dean0x/subswitch/blob/main/docs/models.md) · [Commands](https://github.com/dean0x/subswitch/blob/main/docs/cli.md) · [Configuration](https://github.com/dean0x/subswitch/blob/main/docs/configuration.md) · [Logs](https://github.com/dean0x/subswitch/blob/main/docs/logging.md) · [Your data, your accounts and costs](https://github.com/dean0x/subswitch/blob/main/docs/data-and-costs.md) · [Limits](https://github.com/dean0x/subswitch/blob/main/docs/limits.md) · [Security](https://github.com/dean0x/subswitch/blob/main/SECURITY.md) · [Contributing](https://github.com/dean0x/subswitch/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/dean0x/subswitch/blob/main/CHANGELOG.md)

Built by [Dean Sharon](https://github.com/dean0x). Works great with [Devflow](https://github.com/dean0x/devflow), which gives Claude Code a whole engineering organization, and [Skim](https://github.com/dean0x/skim), the context optimizer for coding agents.

MIT license.
