import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { z } from "zod";
import { MAX_NOT_SENT_TEXTS } from "../../src/anthropic-parse.js";
import { claudeModel, claudeResolver } from "../../src/claude-models.js";
import { HIGH_DETAIL_IMAGE_TOKENS, MAX_IMAGE_URL_CHARS } from "../../src/codex-request.js";
import { FileConfigSchema } from "../../src/config.js";

const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
const section = (heading: string): string => {
  const body = readme.split(`\n${heading}\n`)[1]?.split(/\n#{2,3} /, 1)[0];
  assert.ok(body, `README: missing section ${heading}`);
  return body.replace(/\s+/g, " ");
};
const assertClaims = (heading: string, claims: readonly string[]): void => {
  const text = section(heading);
  for (const claim of claims) assert.ok(text.includes(claim), `README ${heading}: missing ${claim}`);
};

const fallbackHeading = "### Switch to Claude when a provider sign-in fails";
const zaiHeading = "## Z.ai (GLM Coding Plan)";

it("states Z.ai plan terms before setup and names the key, workspace, and data rules", () => {
  const text = section(zaiHeading);
  const terms = text.indexOf("You understand and agree that the usage quota under GLM Coding Plan is only used within officially supported tools.");
  const setup = text.indexOf("subswitch login zai");
  assert.ok(terms >= 0 && setup > terms, "state the terms before the first setup command");
  assertClaims(zaiHeading, [
    "https://docs.z.ai/legal-agreement/subscription-terms",
    "Use a GLM Coding Plan key. A Standard key can charge your Z.ai balance.",
    "Remove the Z.ai `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` values from your Claude Code settings.",
    "A workspace agent or settings file can select a `zai:` model after you turn on the route.",
    "Each Z.ai request sends the system prompt, messages, tool definitions, tool results, and any images to Z.ai.",
    "The live protocol check is still pending.",
  ]);
  const example = readFileSync(new URL("../../subswitch.config.example.json", import.meta.url), "utf8");
  assert.doesNotMatch(example, /"zai"\s*:/);
});

it("directs Z.ai and Ollama catalog users to schema 4, not the legacy model reports", () => {
  assertClaims("### `subswitch models --json`", [
    "For Z.ai and Ollama, use `subswitch models --json --schema-version 4`. Schema 1 omits these providers.",
  ]);
  assert.doesNotMatch(readme, /Schema 1 `providers\[\]\.id`[^\n]*`(?:zai|ollama)`/);
});

it("documents login and both undo steps without a manual Z.ai setup", () => {
  assertClaims(zaiHeading, [
    "`subswitch login zai`",
    "Export `SUBSWITCH_ZAI_API_KEY` from a secret store.",
    "`subswitch login zai --accept-terms`",
    "Remove the `providers.zai` block from the config file.",
    "Delete the `Subswitch Z.ai Coding Plan key` item from macOS Keychain Access if you stored a key there.",
  ]);
  assert.doesNotMatch(section(zaiHeading), /security add-generic-password|SUBSWITCH_ZAI_API_KEY\s*=/);
  assert.doesNotMatch(readme, /"(?:providers\.)?zai"\s*:\s*\{/);
});

it("states when Ollama runs and what the local route can check", () => {
  const keys = Object.keys(FileConfigSchema.shape.providers.unwrap().shape.ollama.unwrap().shape);
  assertClaims("## Ollama (local models)", [
    "The route is off by default. A `providers.ollama` block in the user config turns it on.",
    "If the route is on and no saved model list exists, the relay can start your installed Ollama to read its models.",
    "Remove the `providers.ollama` block, or set `providers.ollama.enabled: false` in it:",
    "Subswitch never stops an Ollama server.",
    "Stop the old relay and start it again before you first use an `ollama:` name.",
    "The relay does not check a name on any other path, for example `/v1/complete`, or a name inside a batch body.",
    "No live check with a real Ollama server has run yet.",
    "Local-only routing applies to requests whose model the relay reads. The unread-model guard checks only the first 8 KiB",
    "The relay checks the server owner on each connection.",
    "On Linux, the relay refuses a system service that runs as another user.",
    "A model can change between the last check and the chat.",
    "A difference in effective options between Subswitch and another client can cause a model reload.",
    "Ollama can also reuse a loaded model.",
    "Subswitch does not retry with a smaller context.",
    "The route refuses server tools such as web search",
    ...keys.map(key => `| \`providers.ollama.${key}\` |`),
  ]);
});

it("describes the removed Gemini route and the names it still recognizes", () => {
  assertClaims("## Removed Gemini route", [
    "The Gemini sign-in route is removed.",
    "`gemini:` names, registered bare Gemini IDs, and the short names `hydrogen`, `neon` and `carbon`",
    "`providers.gemini`",
    "lists the keys you set as ignored",
  ]);
});

it("states where pictures go and the limits that the Codex route applies", () => {
  const count = (value: number): string => value.toLocaleString("en-US");
  const bodyMiB = FileConfigSchema.parse({}).limits.maxBufferedBodyBytes / 1024 ** 2;
  assertClaims("### Pictures on the Codex route", [
    "The relay sends pictures to OpenAI on a direct request, a redirect to Codex, or a fallback to Codex.",
    `${bodyMiB} MiB`, `${count(MAX_IMAGE_URL_CHARS)} characters`, `${count(MAX_NOT_SENT_TEXTS)} replaced blocks`,
  ]);
  assertClaims("### Token counting on the Codex leg", [`${count(HIGH_DETAIL_IMAGE_TOKENS)} tokens for each picture`]);
  for (const heading of ["## Model redirect", "### Use Anthropic first, with model fallback"]) {
    assertClaims(heading, ["pictures from earlier Claude turns", "(#pictures-on-the-codex-route)"]);
  }
});

const changelogCategory = (release: string, category: "Added" | "Removed" | "Changed" | "Fixed"): string =>
  release.split(`\n### ${category}\n`)[1]?.split(/^### /m, 1)[0] ?? "";

const releaseHeading = /^## (?:\[Unreleased\]|\[\d+\.\d+\.\d+\] - \d{4}-\d{2}-\d{2})\n/;
const geminiRemovalRelease = (changelog: string): string | undefined =>
  changelog.split(/^(?=## )/m).find((release) =>
    releaseHeading.test(release) && changelogCategory(release, "Removed").includes("Gemini sign-in route"));

it("finds the dated Gemini removal after unrelated Unreleased notes", () => {
  const changelog = `# Changelog

## [Unreleased]

### Removed

- An unrelated entry.

## [0.16.0] - 2026-12-21

### Removed

- The Gemini sign-in route.
`;
  assert.match(geminiRemovalRelease(changelog) ?? "", /Gemini sign-in route/);
});

it("does not find a removal if only Changed names the Gemini sign-in route", () => {
  const changelog = "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- The Gemini sign-in route.\n";
  assert.equal(geminiRemovalRelease(changelog), undefined);
});

it("TP-31 lists the Gemini removal and config effects in the same changelog release", () => {
  const changelog = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8");
  const release = geminiRemovalRelease(changelog);
  assert.ok(release, "CHANGELOG: missing Gemini sign-in route in Removed");
  assert.match(changelogCategory(release, "Removed"), /Gemini live check/);
  const changed = changelogCategory(release, "Changed");
  assert.match(changed, /auto mode/);
  assert.match(changed, /subagent.*`doctor`.*exits with code 1/);
  assert.match(changed, /dead rule/);
  assert.match(changed, /target route was removed/);
  assert.match(changed, /ignored/);
});

it("documents agy opt-in, data flow, local effects and current limits", () => {
  assertClaims("## agy (per-turn route)", ["Sign in to `agy`", "`subswitch login agy`", "`subswitch login agy --accept-terms`",
    "does not check your `agy` sign-in", "remove `providers.agy`", "`enabled` field to `false`", "`hook_path_unsafe`"]);
  assertClaims("### agy terms and data", ["https://antigravity.google/terms", "running the unmodified Antigravity harness",
    "repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend", "risk stays with your `agy` account",
    "full Claude Code request text, `CLAUDE.md` files, tool descriptions and tool results go to Google through `agy`",
    "user-level `agy` hooks, MCP servers", "retain sessions on disk", "rewrites its own settings file"]);
  assertClaims("### agy models and turn limits", ["`agy:hydrogen`", "`agy:neon`", "`agy:carbon`", "more than 150 s ends"]);
  assertClaims("### agy config keys and limits", ["`providers.agy.holdTimeoutMs` | `150000` | `170000`", "`providers.agy.maxHeldCalls`"]);
});

const hasHandwrittenAgyBlock = (text: string): boolean =>
  /["']agy["']\s*:\s*\{|^[ \t]*agy\s*:\s*(?:\{|$)|\bproviders\.agy(?:\.enabled)?\s*[:=]\s*(?:\{|true\b)/m.test(text);

it("keeps agy setup and undo instructions without a hand-written block", () => {
  assertClaims("## agy (per-turn route)", [
    "Sign in to `agy` with the Antigravity CLI.",
    "Run `subswitch login agy` and accept the terms notice.",
    "`subswitch login agy --accept-terms`",
    "remove `providers.agy` from your Subswitch config or set its `enabled` field to `false`.",
  ]);
  assert.equal(hasHandwrittenAgyBlock(readme), false);
  for (const sample of [
    '```json\n{ "providers": { "agy": { "enabled": true } } }\n```',
    "providers:\n  agy:\n    enabled: true",
    "`providers.agy.enabled = true`",
  ]) assert.equal(hasHandwrittenAgyBlock(sample), true, sample);
});

it("keeps the agy control matrix explicit about the live check", () => {
  const matrix = section("### agy tool controls and live status");
  assert.match(matrix, /Live check: it ran three times .* It has not passed as a whole yet\./);
  assert.deepEqual([...matrix.matchAll(/\| ([A-G]): [^|]+\|[^|]+\|[^|]+\|[^|]+\| `unknown` \|/g)].map(row => row[1]),
    ["A", "B", "C", "D", "E", "F", "G"]);
});

it("states the next-request sign-in rule", () => {
  assertClaims(fallbackHeading, ["The next request can use the new sign-in without a relay restart."]);
  assert.doesNotMatch(section(fallbackHeading), /\b(?:5|60)[ -]?(?:s|seconds?)\b/i, "README: old sign-in delay");
});

it("lists each provider sign-in command", () => {
  assertClaims(fallbackHeading, [
    "| Codex | `codex login` |",
    "| Kimi (global) | `kimi login` |",
    "| Kimi (mainland China) | `kimi login --region mainland-cn` |",
    "| Cursor | `agent login` |",
  ]);
});

it("lists the Cursor billing groups and the rules for paid models", () => {
  assertClaims("### Cursor models", [
    "| Cursor models in the compiled table | Billing |",
    "| Composer 2.5 and Grok 4.5, 4.6, and 4.7 (including listed Fast variants) | Included |",
    "| Claude Opus 5 and 5.5, Sonnet 5.5, Fable 5.2, and Haiku 5.5 | Paid only |",
    "| GPT-6.3 Astra | Paid only |",
    "| Gemini 4 Carbon and Neon | Paid only |",
    "To use a verified paid model, set `providers.cursor.allowPaidModels` to `true`",
    "Subswitch refuses unknown and unverified IDs, even when the paid setting is `true`.",
    "The relay checks the final CLI ID after effort selection.",
  ]);
  assertClaims("### Config reference", ["| `providers.cursor.allowPaidModels` | `false` |"]);
});

it("describes auto mode and the explicit off key for each auto provider", () => {
  assertClaims("## Configuration", [
    "Without a provider block, Kimi (global) and Cursor use auto mode for direct requests.",
    "An empty block or `enabled: true` configures the provider explicitly.",
    "Remove the block to return to auto mode.",
  ]);
  assertClaims("## Kimi Code (Kimi CLI sign-in)", ["`providers.kimi.enabled: false` to turn Kimi off"]);
  assertClaims("## Cursor (CLI)", ["`providers.cursor.enabled: false` to turn Cursor off"]);
});

it("describes project alias overrides and alias shadow warnings", () => {
  assertClaims("## Configuration", [
    "A project alias with a new name applies to a model of any provider.",
    "If the provider stays the same, a project alias can also override a user alias or a built-in name.",
    "If a project alias would change the provider of an existing name, the relay drops it at load and reload and reports `alias_rejected`.",
    "To keep the alias, rename it, or move it to the user config.",
  ]);
  assertClaims("### Routable set and aliases", [
    "Exact model IDs stay pinned.",
    "logs `alias_shadowed` when an exact ID takes precedence over an alias",
    "an existing alias takes precedence over a bare Cursor family",
    "A bare Cursor family does not change an existing alias route.",
  ]);
});

it("states when the relay can switch to Claude and which sources qualify", () => {
  assertClaims(fallbackHeading, [
    "Without a matching entry, the relay does not switch.",
    "A Kimi or Cursor source does not need a provider block.",
    "An explicit off setting excludes the source.",
    "Together needs its block for direct requests and for this table.",
    "| Codex, Kimi, Together | A final model call returns HTTP 401. |",
    "| Cursor | The relay does not switch on a Cursor failure. |",
    "A missing or expired sign-in returns the provider's sign-in instructions. It does not cause a switch.",
    "An HTTP 401 from a setup call or a token service does not qualify.",
    "An HTTP 403 from the model call does not cause a switch.",
    "The relay never switches after it starts the client reply.",
    "The switch does not apply to `count_tokens` or a primary-rule hop.",
  ]);
});

it("states that a missing or malformed Together key does not cause a switch", () => {
  assertClaims("### Together key", [
    "A missing or malformed key gives a local 401 (`Together key is missing.` or " +
      "`Together key is malformed.`, then the env var and Keychain item names). " +
      "No request goes to Together. Neither case causes the relay to switch to Claude.",
  ]);
});

it("documents the restart command, drain bound, Cursor limit, and fixed exit codes", () => {
  const knowledge = readFileSync(new URL("../../.devflow/features/cli-ux/KNOWLEDGE.md", import.meta.url), "utf8");
  const exitCodes = knowledge.split("\n## Exit-code Contract\n")[1]?.split("\n## ")[0] ?? "";
  assertClaims("### Restart a relay", [
    "subswitch restart [--port N] [--by label]", "900 seconds", "launchd", "0.14.0",
    "Restart when no session is busy.", "A restart does not move open Cursor chats.",
    "A Cursor tool result for the old chat gets HTTP 400 from the new relay. Start a new chat, or use `/compact`.",
  ]);
  for (const text of [section("### CLI reference"), exitCodes]) {
    for (const code of [0, 1, 3, 4]) assert.match(text, new RegExp(`\\| \`restart\` \\| [^|]+ \\| ${code} \\|`));
  }
  assert.match(exitCodes, /900 seconds/);
  assert.match(exitCodes, /launchd/);
});

it("states when Cursor needs a fresh chat and which CLI can stop the relay", () => {
  assertClaims("### Cursor requests and recovery", ["If an effort change selects another CLI ID, start a fresh chat."]);
  assertClaims("### CLI reference", [
    "A 0.14.0 CLI cannot verify a 0.15.0 relay and refuses to stop it.",
    "Use the 0.15.0 CLI to stop that relay.",
  ]);
});

const redirectBlock = z.looseObject({
  modelRedirects: z.union([
    z.array(z.looseObject({ source: z.string(), claudeModel: z.string().nullable() })),
    z.record(z.string(), z.looseObject({ claudeModel: z.string().optional() })),
  ]).default({}),
  authFallbacks: z.record(z.string(), z.looseObject({ claudeModel: z.string() })).default({}),
});
/** Each Claude name in the rules of one JSON example: reserved sources and `claudeModel` values. */
const ruleClaudeNames = (json: string): readonly string[] => {
  const { modelRedirects, authFallbacks } = redirectBlock.parse(JSON.parse(json));
  const redirects = Array.isArray(modelRedirects)
    ? modelRedirects.map(({ source, claudeModel }) => [source, claudeModel] as const)
    : Object.entries(modelRedirects).map(([source, { claudeModel }]) => [source, claudeModel] as const);
  return [
    ...redirects.flatMap(([source, model]) => [...(source.startsWith("claude-") ? [source] : []), ...(model ? [model] : [])]),
    ...Object.values(authFallbacks).map(({ claudeModel }) => claudeModel),
  ];
};

it("uses the newest catalog model of a family in each example rule", () => {
  const blocks = [...readme.matchAll(/^( *)```json\n([\s\S]*?)^\1```/gm)].map(match => match[2] ?? "")
    .filter(block => /"(?:modelRedirects|authFallbacks)"/.test(block));
  const example = readFileSync(new URL("../../subswitch.config.example.json", import.meta.url), "utf8");
  const names = [...blocks, example].map(ruleClaudeNames);
  assert.ok(blocks.length >= 5, `README: found ${blocks.length} rule examples`);
  const resolve = claudeResolver({});
  for (const name of names.flat()) {
    const id = resolve(name);
    const model = id === undefined ? undefined : claudeModel(id);
    assert.ok(model, `${name} is not in the Claude catalog`);
    assert.equal(id, resolve(model.family), `${name} is not the newest ${model.family} model`);
  }
});
