# Models and effort

## Model names

Put a model name in the `model:` line of an agent file. See [Providers](providers.md) for the names of each provider.
For Grok Build, use a `grok:` name, such as `grok:grok`. See [Grok Build models](providers/grok.md#grok-build-models).

### Routable set and aliases

The **built-in model registry** includes nine active Codex IDs:
`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`,
`gpt-6-luna` and `gpt-5.6-luna`. It also includes the [Kimi models](providers/kimi.md#kimi-models),
the [Together models](providers/together.md#together-models),
and the qualified [Z.ai models](providers/zai.md#zai-glm-coding-plan).
Routing follows the registry so a new model becomes available on upgrade with no config edit.
An undeclared, non-reserved model ID that has no other route goes to Anthropic unchanged.
The relay logs one `model_unresolved` warning for it.
Bare `grok` and saved Grok names such as `cursor:grok-4.7-high` select Grok Build.
Bare `composer` and other `cursor:` names belong to a [removed route](providers.md#removed-cursor-route).
The registry itself is not configurable. To reach a Codex model before SubSwitch registers it, point a
`providers.codex.aliases` entry at its id (`"sol-next": "gpt-future-sol"`, replacing
the illustrative target with a real model ID available to your account). The alias
routes to Codex, as do its declared full target ID and qualified spellings such as
`codex:sol-next` and `codex:gpt-future-sol`. A family override such as
`"sol": "gpt-future-sol"` also applies to `codex:sol`. Exact registered IDs remain
pinned. `doctor` warns that the target is unregistered without failing that check;
the provider still determines model availability and account access. Run
`subswitch models --json` for the machine-readable registry.

**Family aliases** let you select the newest stable, non-retired generation in your SubSwitch registry. Upgrading SubSwitch advances these defaults without editing agents.
The proxy does not poll provider catalogs or guess future model IDs at startup.
With default routing, each bare name selects its target in the table.
A configured alias of the same name wins over a bare family. Exact model IDs stay pinned.
The relay logs `alias_shadowed` when an exact ID takes precedence over an alias or an existing alias takes precedence over a bare name such as `grok`.
These collisions do not invalidate alias declarations. A bare name does not change an existing alias route.
Text `subswitch doctor` warns if a user alias or its target starts with `devin:`.

The Codex rows other than `astra` and `terra` match the
[Codex catalog](https://learn.chatgpt.com/docs/models) as of 2026-11-18.

| Agent model | Default upstream model |
| --- | --- |
| `sol` | `gpt-6.2-sol` |
| `astra` | `gpt-6.3-astra` |
| `luna` | `gpt-6-luna` |
| `terra` | `gpt-6.1-terra` |
| `kimi` | `k3.1-pro` |
| `kimi-highspeed` | `k3.1-pro-highspeed` |

Both `astra` and `codex:astra` select `gpt-6.3-astra` by default.
OpenAI documents Codex CLI 0.177.1 or later for Astra 6.3.
Use the full ID to pin Astra 6.2 or GPT-6 Astra.

Both `terra` and `codex:terra` select `gpt-6.1-terra` by default.
On 2026-12-06, the relay sent its then-default user agent, `codex_cli_rs/0.144.6`.
Terra 6.1 returned a streamed tool call with the expected argument.
The relay sent the linked tool result, and the model returned the exact final answer with a completed terminal event.
This check applies to the relay. The Codex catalog lists Codex CLI 0.159.0 or later for Terra 6.1.
Set `providers.codex.userAgent` to change the relay value.

Run `subswitch models` to see the catalog and aliases. Add `--json` for machine-readable output.

If no [model redirect](redirects.md#model-redirect) matches, an exact model ID takes precedence over an alias.
A `providers.codex.aliases` entry cannot use a reserved Claude Code name as its key or target.
Reserved names include `claude-*`, `sonnet`, `opus`, `haiku`, `fable`, `best` and `inherit`.
`fable` and `best` are reserved as exact words or with a `[...]` suffix, so `bestie` stays available.
Use a `target` rule in `modelRedirects` to route a reserved Claude Code name to another provider.
Use a `primary` rule to keep Anthropic first and add fallback targets.

**Retired models.** Exact IDs and `codex:<id>` pins still route to Codex.
Retired models do not win family aliases, count as active, or appear in the default `subswitch models` table.
`models --json` lists these IDs with `retired: true` and `routable: false`.
`doctor` reports an info finding for each agent with a retired pin.

The Codex picker removed `gpt-5.6-sol` and `gpt-5.6-terra` on 2026-12-02.
Both IDs completed a live request on 2026-12-06, but the registry marks both as retired.
`gpt-5.5` is also retired. Codex stopped its service for that ID on 2026-10-14.

### `subswitch models --json`

`subswitch models --json` returns one JSON object. It reports the model registry,
aliases and redirect rules for the current config.
It makes no network calls, reads no credentials, and starts no provider program.

```
subswitch models --json | jq .models[].id
```

**Claude Code schema** (`schemaVersion: 1`). This example shortens the `models` array.

```json
{
  "kind": "models",
  "schemaVersion": 1,
  "subswitchVersion": "<installed version>",
  "name": "subswitch",
  "fallbackProvider": "anthropic",
  "configPath": "/path/to/subswitch.config.json",
  "configFileFound": true,
  "providers": [
    { "id": "anthropic", "displayName": "Anthropic", "routing": "passthrough" },
    { "id": "codex", "displayName": "Codex", "routing": "registry" },
    { "id": "together", "displayName": "Together", "routing": "registry" },
    { "id": "kimi", "displayName": "Kimi", "routing": "registry" },
    { "id": "gemini", "displayName": "Gemini", "routing": "registry", "state": "removed" },
    { "id": "cursor", "displayName": "Cursor CLI", "routing": "registry", "state": "removed" },
    { "id": "agy", "displayName": "agy", "routing": "registry", "state": "on", "modelCount": 12 },
    { "id": "devin", "displayName": "Devin CLI", "routing": "registry", "state": "on", "modelCount": 7 },
    { "id": "grok", "displayName": "Grok", "routing": "registry", "state": "on", "modelCount": 3 }
  ],
  "models": [
    {
      "id": "gpt-6.2-sol",
      "provider": "codex",
      "aliases": [{ "name": "sol", "source": "derived" }],
      "family": "sol",
      "gen": [6, 2],
      "reasoningEfforts": ["low", "medium", "high", "xhigh", "max"],
      "routable": true,
      "preview": false,
      "retired": false,
      "source": "registry"
    },
    {
      "id": "gpt-5.5",
      "provider": "codex",
      "aliases": [],
      "gen": [5, 5],
      "routable": false,
      "preview": false,
      "retired": true,
      "source": "registry"
    }
  ],
  "modelRedirects": [
    {
      "source": "claude-opus-5-6",
      "kind": "primary",
      "claudeModel": null,
      "enabled": true,
      "triggers": ["limit"],
      "targets": [{ "provider": "codex", "id": "gpt-6.2-sol", "metered": false }],
      "status": "on",
      "reason": "ok"
    }
  ],
  "devin": { "qualifier": "devin:", "state": "on", "modelCount": 7, "families": ["swe", "fable", "opus", "sonnet", "gemini", "gpt", "claude"] },
  "grok": { "qualifier": "grok:", "state": "on", "modelCount": 3, "families": ["grok-4.7", "grok-4.6", "grok-4.5"] }
}
```

**Field notes**:

- `schemaVersion` is an integer. A change that breaks compatibility can increase it.
  The Cursor route removal dropped the top-level `cursor` field but kept `schemaVersion: 1`.
  A missing `cursor` field does not mean the CLI is older.
  For the default or `--client claude-code` output, check `schemaVersion === 1` first.
  Check that a provider field is present before you use it.
- `modelRedirects` is a newer key in schema 1. If it is absent, the CLI is an older version.
  Check for the key before use. Do not treat a missing `modelRedirects` key as an empty list.
- `configPath` is a local path. Do not publish it.
- `gen` is an integer tuple (`[5, 6]`), not a string (`"5.6"`). Use it to compare generations as numbers.
  The report omits `gen` when the registry does not give a generation.
- `preview` and `retired` are booleans in every model row.
  A retired entry stays in the report with `routable: false` and no derived alias.
- The report omits `family` when the registry entry has no family (for example, `gpt-5.5`).
- `reasoningEfforts` is an array of strings, present only when the registry entry
  narrows the accepted Responses effort vocabulary below the backend default
  (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). Absence means the
  full backend set applies. Every GPT-6 entry declares `low`, `medium`, `high`, `xhigh`, `max`.
- Schema 1 `providers[].id` uses `anthropic`, `codex`, `together`, `kimi`, `gemini`, `cursor`, `agy`, `devin`, and `grok`.
  The Gemini and Cursor providers have `state: "removed"`. The Gemini models have `routable: false`. The report has no Cursor models.
  The `agy` provider reports route state, not sign-in or readiness.
  The Devin provider reports route state and family count. When on, the top-level `devin` object lists the compiled families.
  The `grok` provider reports route state and model count.
  When the route is on, the top-level `grok` object has `qualifier`, `state`, `modelCount` and `families`.
  The `families` array holds the three model IDs. When the route is off, the top-level `grok` object is absent.
  `fallbackProvider: "anthropic"` names the default passthrough destination. It has no entries in `models`.
  For Z.ai and Ollama, use `subswitch models --json --schema-version 4`. Schema 1 omits these providers.
- `aliases[].source` is `"derived"` for family aliases from the registry, or
  `"config"` for aliases from the provider config.

**Redirect rules (`modelRedirects`)**

The array has one row per rule, in config key order. If there are no rules, it is `[]`.

| Field | Value |
| --- | --- |
| `source` | The source name from the config. |
| `kind` | `"primary"` for an Anthropic-first rule, or `"target"` for a direct redirect. |
| `claudeModel` | The Claude catalog ID for a named rule, even if the rule is off. Other rules report `null`. |
| `enabled` | The rule's boolean flag. The default is `true`. |
| `triggers` | The trigger list for a `primary` rule, in config order. The default is `["limit"]`. A `target` rule reports `[]`. |
| `targets` | One resolved target for `target`, or resolved fallbacks in config order for `primary`. Each entry has only `provider`, `id` (the resolved model ID), and `metered` (a boolean). Dead and invalid rules have `[]`. A disabled rule with a removed target also has `[]`. |
| `status` and `reason` | A valid rule has `"on"` / `"ok"` if enabled, or `"off"` / `"disabled"` if disabled. An enabled `target` rule to a removed route has `"dead"` / `"route_removed"`. An invalid rule has `"invalid"` and one of the codes below. |

| Invalid `reason` | Meaning |
| --- | --- |
| `target_unqualified` | The target does not use a known `provider:model` qualifier. |
| `target_unresolved` | The target does not resolve to a model. |
| `target_provider_mismatch` | The target resolves to a different provider. |
| `target_removed` | An enabled `primary` rule names a removed route as a fallback. |
| `provider_inactive` | The target provider is inactive. |
| `fallback_unsupported` | The target does not support fallback. |
| `redirect_unsupported` | The target provider does not accept redirects. |
| `metered_opt_in_required` | The target requires `metered: true`. |
| `duplicate_target` | Two fallback entries resolve to the same provider and model ID. |

An invalid rule does not stop the report. If the rule is enabled, `serve` refuses to start.
If the rule is disabled, `serve` skips target resolution for that rule, but the report still checks it.
Config load fails on [source collisions or invalid `claudeModel` values](redirects.md#use-a-named-source-for-a-subagent).
It also fails if a `target` rule sets `triggers` or a `primary` rule has an invalid [trigger list](redirects.md#use-anthropic-first-with-model-fallback).
On a config load failure, `models --json` exits with code 1 and leaves stdout empty.

Do not copy report fields into a user config. In particular, do not add `metered: true` on the user's behalf.
Only the user can opt in to a metered target. Older releases can reject that config field.
Do not write non-default `triggers` into a user config on the user's behalf. Older releases reject the `triggers` key.
Omit `triggers` to keep the default and support those releases.

**Explicit route report (schema 3)**

Use `subswitch models --json --schema-version 3 --client claude-code` to discover explicit routes.
The report has `schemaVersion: 3` and `client: "claude-code"`.
Its provider IDs are `codex` and `claude`. The `models` object lists the IDs for each provider.
Each `profiles` entry reports `availability: "unknown"`. The `routes` array lists only Claude Code routes.
The report does not check sign-in, quota or model access.

**Claude Code picker catalog (schema 4)**

```sh
subswitch models --json --schema-version 4
```

Schema 4 accepts only the Claude Code client, which is the default. It returns one compact JSON line.
It uses the compiled catalog, local config, and the saved Ollama snapshot for the configured address.
It does not read sign-in data, start a provider, or make network calls.

- `providers` lists the qualifiers and config enablement. Kimi shows `enabled: true` in auto mode.
  Gemini and Cursor show `enabled: false` and `state: "removed"`. Gemini rows have `picker: false`. Cursor has no rows in `families`.
  Grok reports `state: "on"` and `modelCount: 3` in auto mode.
  When the route is on, `families` has four Grok rows: `grok` for the default model and one row for each of the three versions.
  The `grok` and `grok:grok-4.7` rows both resolve to `grok-4.7`.
  Each Grok row has `contextWindow: 256000` and `billing: "unknown"`.
  Ollama reports an opaque `endpointId` and a `snapshotRevision`. The revision is `null` if Ollama is off or no valid snapshot exists.
- `families` includes family winners and models without a family, including all six Together models.
  `modelLine` is the name to put on a Claude Code `model:` line for a picker entry.
  It uses the bare name when that name selects the provider, or a qualified name otherwise.
  Use `picker` to select candidate rows. Not every row is a usable family alias.
  Kimi rows list the effort values the route accepts and report `defaultEffort: "high"`.
  Ollama lists only checked local models with their context limits and qualified names.
  `billing` is `included` or `unknown`.
  Local Ollama models say `included`. All other rows say `unknown`. Do not read `unknown` as included.
  Together requests use your Together balance.
- `danglingAliases` lists configured aliases whose targets are not in the catalog. They do not add picker rows.

The catalog does not check live access or your account.

## Effort control

The optional `effort` frontmatter field works on the Codex leg too. Claude Code
sends it as `output_config.effort`, and subswitch forwards it as Responses
`reasoning.effort`. The GPT-5.6 models and `gpt-5.5` retain the backend set:
`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` (Claude Code itself
emits only the last five). The GPT-6 entries register `low`, `medium`, `high`, `xhigh`, and `max`:
`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, and `gpt-6-luna`.
Unregistered Codex IDs also use these five efforts.
The Codex leg drops an unsupported value with an `unsupported_effort_dropped` warning.
The backend default then applies.
Explicit `routes` targets instead reject an unsupported value with `unsupported_effort` at config load.
For a forwarded effort, subswitch logs `codex_effort_applied`.

Sol 6.2 and Astra 6.2 use the Codex effort set.
Their model pages do not confirm `xhigh` or `max` per model.
These two effort sets are not live-verified.
