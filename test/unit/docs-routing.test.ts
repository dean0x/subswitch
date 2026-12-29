import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MAX_NOT_SENT_TEXTS } from "../../src/anthropic-parse.js";
import { claudeModel, claudeResolver } from "../../src/claude-models.js";
import { HIGH_DETAIL_IMAGE_TOKENS, MAX_IMAGE_URL_CHARS } from "../../src/codex-request.js";
import { FileConfigSchema, providerState } from "../../src/config.js";
import { DEVIN_DEFAULT_HOLD_MS, DEVIN_DEFAULT_MESSAGE_MS, DEVIN_MAX_MESSAGE_CALLS, DEVIN_MIN_VERSION } from "../../src/devin-contract.js";
import { DEVIN_ERRORS } from "../../src/devin-errors.js";
import { DEVIN_FAMILIES, DEVIN_MODEL_QUALIFIER } from "../../src/devin-models.js";
import { GROK_HOMEBREW_CASK, GROK_MIN_VERSION } from "../../src/grok-contract.js";
import { GROK_MODEL_QUALIFIER, GROK_MODELS } from "../../src/grok-models.js";
import { PROVIDER_IDS } from "../../src/models.js";
import { GROK_EVENTS } from "../../src/provider-events.js";
import { REMOVED_ROUTE_TEXTS } from "../../src/provider-opt-in.js";

const REPO = new URL("../../", import.meta.url);
const readPage = (page: string): string => readFileSync(new URL(page, REPO), "utf8");
/** The README and each docs page, for the checks that apply to all user docs. */
const userDocs = ["README.md", ...globSync("docs/**/*.md", { cwd: fileURLToPath(REPO) })].map(readPage).join("\n");
/** The page that must hold each section. */
const SECTION_PAGES: Readonly<Record<string, string>> = {
  "## Model redirect": "docs/redirects.md",
  "### Use Anthropic first, with model fallback": "docs/redirects.md",
  "### Switch to Claude when a provider sign-in fails": "docs/redirects.md",
  "## Removed Gemini route": "docs/providers.md",
  "## Removed Cursor route": "docs/providers.md",
  "### Pictures on the Codex route": "docs/providers/codex.md",
  "### Token counting on the Codex leg": "docs/providers/codex.md",
  "## Kimi Code (Kimi CLI sign-in)": "docs/providers/kimi.md",
  "## Set up Grok Build": "docs/providers/grok.md",
  "### Grok Build models": "docs/providers/grok.md",
  "### Grok Build tool calls and chats": "docs/providers/grok.md",
  "### Grok Build data and local files": "docs/providers/grok.md",
  "### Grok Build config keys and limits": "docs/providers/grok.md",
  "## If you used Composer or the Cursor CLI": "docs/providers/grok.md",
  "## Z.ai (GLM Coding Plan)": "docs/providers/zai.md",
  "### Together key": "docs/providers/together.md",
  "## Ollama (local models)": "docs/providers/ollama.md",
  "## agy (per-turn route)": "docs/providers/agy.md",
  "### agy terms and data": "docs/providers/agy.md",
  "### agy models and turn limits": "docs/providers/agy.md",
  "### agy tool controls and live status": "docs/providers/agy.md",
  "### agy config keys and limits": "docs/providers/agy.md",
  "## Devin (per-conversation route)": "docs/providers/devin.md",
  "### Devin terms and data": "docs/providers/devin.md",
  "### Devin models and message limits": "docs/providers/devin.md",
  "### Devin tool controls and live status": "docs/providers/devin.md",
  "### Devin config keys and limits": "docs/providers/devin.md",
  "## Configuration": "docs/configuration.md",
  "### Config reference": "docs/configuration.md",
  "### Routable set and aliases": "docs/models.md",
  "### `subswitch models --json`": "docs/models.md",
  "### CLI reference": "docs/cli.md",
  "### `subswitch doctor --json`": "docs/cli.md",
  "### Restart a relay": "docs/cli.md",
};
const section = (heading: string): string => {
  const page = SECTION_PAGES[heading];
  assert.ok(page, `No page is set for section ${heading}`);
  const body = readPage(page).split(`\n${heading}\n`)[1]?.split(/\n#{2,3} /, 1)[0];
  assert.ok(body, `${page}: missing section ${heading}`);
  return body.replace(/\s+/g, " ");
};
const assertClaims = (heading: string, claims: readonly string[]): void => {
  const text = section(heading);
  for (const claim of claims) assert.ok(text.includes(claim), `${SECTION_PAGES[heading]} ${heading}: missing ${claim}`);
};

it("documents the unmatched Grok failure event and its lack of fields", () => {
  const text = readPage("docs/logging.md");
  assert.ok(new RegExp(`\`${GROK_EVENTS.ownCallUnmatched}\`[^\\n]+has no fields\\.`).test(text), "Document the event with no fields");
});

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
  assert.doesNotMatch(userDocs, /Schema 1 `providers\[\]\.id`[^\n]*`(?:zai|ollama)`/);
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
  assert.doesNotMatch(userDocs, /"(?:providers\.)?zai"\s*:\s*\{/);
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
    assertClaims(heading, ["pictures from earlier Claude turns", "(providers/codex.md#pictures-on-the-codex-route)"]);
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

it("documents the agy default, its off switch, who can start it, data flow, local effects and current limits", () => {
  assert.equal(providerState("agy", { optedIn: false }).kind, "auto");
  const security = readFileSync(new URL("../../SECURITY.md", import.meta.url), "utf8")
    .split("\n## Antigravity CLI sign-in\n")[1]?.split("\n## ", 1)[0]?.replace(/\s+/g, " ") ?? "";
  const start = "A local program, or an agent file or settings file in a cloned repository, can start `agy` with your sign-in.";
  const scan = "With no `providers.agy` block, text `subswitch doctor` lists the pins that it finds in `.claude/agents`.";
  const unchecked = "It does not check settings files. Check them yourself.";
  const shared = ["**This route is experimental.**", "The route is on by default.", start, scan, unchecked, "`providers.agy.binaryPath`",
    "A project config file cannot set `providers.agy`"];
  for (const claim of [...shared, "Only `providers.agy.enabled: false` turns it off.",
    "If you only remove the `providers.agy` block, the route stays on."]) assert.ok(security.includes(claim), `SECURITY: missing ${claim}`);
  assertClaims("## agy (per-turn route)", [...shared, "`subswitch login agy` has no step to do",
    "does not check your `agy` sign-in", "`hook_path_unsafe`", "Homebrew cask `antigravity-cli`"]);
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
    "You need no `providers.agy` block and no Subswitch command.",
    "set `providers.agy.enabled` to `false`. If you only remove `providers.agy`, the route stays on.",
  ]);
  assert.equal(hasHandwrittenAgyBlock(userDocs), false);
  for (const sample of [
    '```json\n{ "providers": { "agy": { "enabled": true } } }\n```',
    "providers:\n  agy:\n    enabled: true",
    "`providers.agy.enabled = true`",
  ]) assert.equal(hasHandwrittenAgyBlock(sample), true, sample);
});

it("keeps the agy control matrix explicit about the live check", () => {
  const matrix = section("### agy tool controls and live status");
  assert.match(matrix, /\*\*The live check passed as a whole on 2026-12-26\*\* with `agy` 1\.6\.4 on macOS\./);
  for (const limit of ["It does not prove these cases:", "a user who is not signed in to `agy`", "the other built-in tools of `agy`",
    "the tools of your own MCP servers", "two tool calls at the same time", "a start with no `providers.agy` block"]) {
    assert.ok(matrix.includes(limit), limit);
  }
  assert.deepEqual([...matrix.matchAll(/\| ([A-G]): [^|]+\|[^|]+\|[^|]+\|[^|]+\| `unknown` \|/g)].map(row => row[1]),
    ["A", "B", "C", "D", "E", "F", "G"]);
});

it("states which forms to check and when to review Devin step 2 evidence", () => {
  const guide = readFileSync(new URL("../../e2e/gates/README.md", import.meta.url), "utf8");
  const step2 = guide.split("\n## Devin live check\n")[1]?.split("\n## ", 1)[0] ?? "";
  assert.match(step2, /Prompts 5 to 9 run first\./u);
  assert.match(step2, /the forms `mcp_list_servers`, `mcp_list_tools` and `direct_name` are unconfirmed/u);
  assert.match(step2, /`permissionAfterName` counts requests that give only a call ID that the gate already knows\./u);
  assert.match(step2, /`order\.O4` records `unnamed_call` if the first report has no tool name or input\./u);
  assert.match(step2, /If `toolEvidence\.started` or `toolEvidence\.failed` is not empty, a person must read the report and decide before the merge\./u);
});

const devinHeading = "## Devin (per-conversation route)";
const devinTerms = "### Devin terms and data";
const devinLimits = "### Devin models and message limits";
const devinControls = "### Devin tool controls and live status";
const devinConfig = "### Devin config keys and limits";
const policy = readFileSync(new URL("../../SECURITY.md", import.meta.url), "utf8")
  .split("\n## Devin CLI sign-in\n")[1]?.split("\n## ", 1)[0]?.replace(/\s+/g, " ") ?? "";
const homebrewEffect = "Another admin user of the same Mac can replace the Devin CLI from Homebrew.";

it("TP-82 states how to turn Devin on and off and which CLI to install", () => {
  assert.equal(providerState("devin", { optedIn: false }).kind, "auto");
  assertClaims(devinHeading, ["The route is on by default.", "`subswitch login devin` has no step to do",
    "`devin auth login`", "does not check the Devin sign-in", `Devin CLI ${DEVIN_MIN_VERSION.join(".")} or later`,
    "`providers.devin.enabled` to `true`", homebrewEffect]);
  assertClaims(devinControls, ["set `providers.devin.enabled` to `false`. If you only remove `providers.devin`, the route stays on."]);
  const order = section("### `subswitch doctor --json`").match(/The rows are in this order: (.+?`\))\./)?.[1] ?? "";
  assert.deepEqual([...order.matchAll(/`([^`]+)`/g)].map(([, id]) => id), [...PROVIDER_IDS]);
});

it("TP-23 states the Devin default, its off switch, its config rule and who can start it", () => {
  const start = "A local program, or an agent file or settings file in a cloned repository, can start Devin with your sign-in.";
  const scan = "With no `providers.devin` block, text `subswitch doctor` lists the pins that it finds in `.claude/agents`.";
  const unchecked = "It does not check settings files. Check them yourself.";
  const pin = "`providers.devin.binaryPath`";
  for (const claim of ["The route is on by default.", "Only `providers.devin.enabled: false` turns it off.",
    "If you only remove the `providers.devin` block, the route stays on.",
    "A project config file cannot set `providers.devin`, as for the other providers.", start, scan, unchecked, pin]) {
    assert.ok(policy.includes(claim), `SECURITY: missing ${claim}`);
  }
  assertClaims(devinHeading, [start, scan, unchecked, pin, "A project config file cannot set `providers.devin`."]);
  const json = section("### `subswitch doctor --json`");
  for (const value of ["`program`", "`found`", "`not_found`", "`unknown`", "`null`"]) assert.ok(json.includes(value), value);
});

it("TP-148 and TP-180 keep the Devin terms, data and limit statements in the docs", () => {
  const experimental = "**This route is experimental.** A change in the Devin CLI can stop a chat at any time.";
  for (const text of [section(devinHeading), policy]) assert.ok(text.includes(experimental), experimental);
  assert.ok(policy.includes("A new Devin CLI version can change a control before Subswitch tests it."));
  assertClaims(devinTerms, [
    "Subswitch runs your own unmodified Devin CLI.",
    "Cognition does not say if this use is permitted. Two clauses can apply:",
    'Platform Terms 2.3(iii) forbids to "use the Services to create or develop any competing products or services".',
    'The Acceptable Use Policy forbids use "as a part of any effort to compete with us or build a competitive product".',
    "Cognition can suspend or end your access without notice. The risk stays with your Devin account.",
    "The full Claude Code request text, CLAUDE.md files, tool descriptions and tool results go to Cognition through Devin.",
    "Extra usage and auto-reload on your account can cost money. Subswitch can not see them.",
    "https://cognition.com/legal/platform-terms-of-service", "https://cognition.com/aup",
    "2026-11-16", "2026-06-30", '7.2', '"at any time without notice"',
  ]);
  assertClaims(devinLimits, [
    `All tool results of one reply must come back in about ${DEVIN_DEFAULT_HOLD_MS / 1_000} s by default. This time includes each permission prompt. Subagents and long builds often take longer.`,
    `One message can run for at most ${DEVIN_DEFAULT_MESSAGE_MS / 60_000} minutes and at most ${DEVIN_MAX_MESSAGE_CALLS} tool calls. Then the Devin conversation ends.`,
    "These two times are defaults.",
  ]);
});

it("TP-82 and TP-180 state Devin model checks, late results, and configurable limits", () => {
  const defaults = FileConfigSchema.shape.providers.unwrap().shape.devin.parse({});
  assert.equal(defaults.holdTimeoutMs, 90_000);
  assert.equal(FileConfigSchema.shape.providers.unwrap().shape.agy.parse({}).holdTimeoutMs, 150_000);
  assertClaims(devinLimits, [
    ...DEVIN_FAMILIES.map(({ id }) => `\`${DEVIN_MODEL_QUALIFIER}${id}\``),
    "`subswitch models` does not know which models the account offers.",
    "The refusal fallback model is not known.",
    "The server list (`mcp_list_servers`) and the tool list (`mcp_list_tools`) do not count toward the message's tool call limit.",
    `${defaults.streamIdleTimeoutMs / 60_000} minutes without a Devin update`, DEVIN_ERRORS.result_not_used.text,
    DEVIN_ERRORS.hold_timeout.text,
  ]);
  for (const [key, value] of Object.entries(defaults)) {
    if (typeof value === "number") assertClaims(devinConfig, [`| \`providers.devin.${key}\` | \`${value}\` |`]);
  }
  for (const claim of ["No live run tested a block hook that can not run.",
    "The config permits only `mcp_list_servers` and `mcp_list_tools` without a permission request."]) {
    assert.ok(policy.includes(claim), `SECURITY: missing ${claim}`);
  }
});

it("states the results and limits of the Devin live runs", () => {
  const claims = [
    "Seven runs of the live check sent 40 real prompts in total, the last on 2026-12-24.",
    "Runs 6 and 7 used the full check (step 2). They did not pass.",
    "In both runs, the tool round trip and the cancel check passed. The `edit` check passed only in run 6.",
    "The check of one slow tool call passed in run 7.",
    "No live run has passed the check of parallel tool calls or the check of two slow tool calls in sequence.",
    "Six more live runs used the real Claude Code with the real Devin. The first one stopped after 3 seconds, and the relay was then corrected.",
    "The other five, on 2026-12-25, completed the same task with 32 to 39 tool calls, in about 6 minutes each.",
    "In these five runs, Devin ran its calls one after the other, so a task takes longer. No two calls reached Claude Code together.",
    "In three of them, Devin refused 15 to 33 calls, most of them from replies with two calls. The first text to Devin now asks for one call in each reply.",
    "Only the last two runs used this text, and Devin refused no call in them.",
    "No built-in tool reported a start. The check found no change to a test file.",
    "No live run has confirmed the block of `read`, `edit`, `exec` or any other specific built-in tool.",
  ];
  assertClaims(devinControls, ["The live check is not complete", `The start checks passed on CLI ${DEVIN_FAMILIES[0].cliVersion}`, ...claims]);
  for (const claim of claims) assert.ok(policy.includes(claim), `SECURITY: missing ${claim}`);
});

for (const [doc, text] of [["the Devin page", section(devinControls)], ["SECURITY", policy]] as const) {
  it(`states when a Devin chat stops or continues in ${doc}`, () => {
    for (const claim of ["If a tool of Devin itself starts, runs or gives output, the relay stops the turn. It does the same for a call to a different MCP server.",
      "If a call is refused, or failed before it started, only that call is lost and the chat continues. This applies to each tool name.",
      "For a tool of Devin itself, this needs a failed report with no input, no output and no file place. The relay can not prove that such a tool did not run.",
      "If Devin asks for a permission for a tool of its own, or asks the relay for a file or a terminal, the relay refuses and stops the turn.",
      "A call through the bridge always needs the permissions of Claude Code, also after such a report.",
      "So Devin can report a call as failed and Claude Code can still run it.", "If Devin then calls the tool again, the action can occur twice.",
      "This applies to each tool name. Examples are a client tool that the request does not offer,",
      "A finished call report with no server name does not stop the turn. The session has no other MCP server.",
      "The limit of 256 tool calls for one message includes the refused calls. A call ID that Devin repeats counts one time."]) {
      assert.ok(text.includes(claim), `${doc}: missing ${claim}`);
    }
  });
}

it("states what occurs if the Devin server list has input", () => {
  const claim = "If it has input, the relay ignores the call and the chat continues.";
  assertClaims("### Devin models and message limits", [claim]);
  assert.ok(policy.includes(claim));
});

it("TP-99, TP-100 and TP-152 state the accepted flags and residual local effects", () => {
  for (const claim of [
    "`--config` selects the private config file", "`--sandbox` applies to shell commands", homebrewEffect,
    "The watch can see a call after it runs.", "Files outside the private folder can stay on disk.",
    "After a crash, the folder with the conversation text can stay until the first Devin message on the same port.",
    "A folder with no started process can stay until you remove it.",
    "`sessions/cli/` in the private folder", "The real Devin data folder was not checked for new files.",
  ]) assert.ok(policy.includes(claim), `SECURITY: missing ${claim}`);
});

it("states the next-request sign-in rule", () => {
  assertClaims(fallbackHeading, ["The next request can use the new sign-in without a relay restart."]);
  assert.doesNotMatch(section(fallbackHeading), /\b(?:5|60)[ -]?(?:s|seconds?)\b/i, "docs/redirects.md: old sign-in delay");
});

it("lists each provider sign-in command", () => {
  assertClaims(fallbackHeading, [
    "| Codex | `codex login` |",
    "| Kimi (global) | `kimi login` |",
    "| Kimi (mainland China) | `kimi login --region mainland-cn` |",
  ]);
});

it("describes auto mode and the explicit off key for each auto provider", () => {
  assertClaims("## Configuration", [
    "Without a provider block, Kimi (global), Antigravity, Devin and Grok Build use auto mode for direct requests.",
    "An empty block or `enabled: true` configures the provider explicitly.",
    "Remove the block to return to auto mode.",
  ]);
  assertClaims("## Kimi Code (Kimi CLI sign-in)", ["`providers.kimi.enabled: false` to turn Kimi off"]);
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
    "an existing alias takes precedence over a bare name such as `grok`",
    "A bare name does not change an existing alias route.",
  ]);
});

it("states when the relay can switch to Claude and which sources qualify", () => {
  assertClaims(fallbackHeading, [
    "Without a matching entry, the relay does not switch.",
    "A Kimi source does not need a provider block.",
    "Grok Build cannot be a source.", "with the reason `source_not_allowed`",
    "An explicit off setting excludes the source.",
    "Together needs its block for direct requests and for this table.",
    "| Codex, Kimi, Together | A final model call returns HTTP 401. |",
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

it("documents the restart command, drain bound and fixed exit codes", () => {
  const knowledge = readFileSync(new URL("../../.devflow/features/cli-ux/KNOWLEDGE.md", import.meta.url), "utf8");
  const exitCodes = knowledge.split("\n## Exit-code Contract\n")[1]?.split("\n## ")[0] ?? "";
  assertClaims("### Restart a relay", [
    "subswitch restart [--port N] [--by label]", "900 seconds", "launchd", "0.14.0",
    "Restart when no session is busy.",
    "The command always starts a new relay, also when the old relay runs the same version.",
  ]);
  for (const text of [section("### CLI reference"), exitCodes]) {
    for (const code of [0, 1, 3, 4]) assert.match(text, new RegExp(`\\| \`restart\` \\| [^|]+ \\| ${code} \\|`));
  }
  assert.match(exitCodes, /900 seconds/);
  assert.match(exitCodes, /launchd/);
});

it("states which CLI can stop the relay", () => {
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
  const blocks = [...userDocs.matchAll(/^( *)```json\n([\s\S]*?)^\1```/gm)].map(match => match[2] ?? "")
    .filter(block => /"(?:modelRedirects|authFallbacks)"/.test(block));
  const example = readFileSync(new URL("../../subswitch.config.example.json", import.meta.url), "utf8");
  const names = [...blocks, example].map(ruleClaudeNames);
  assert.ok(blocks.length >= 5, `User docs: found ${blocks.length} rule examples`);
  const resolve = claudeResolver({});
  for (const name of names.flat()) {
    const id = resolve(name);
    const model = id === undefined ? undefined : claudeModel(id);
    assert.ok(model, `${name} is not in the Claude catalog`);
    assert.equal(id, resolve(model.family), `${name} is not the newest ${model.family} model`);
  }
});

const grokHeading = "## Set up Grok Build";
const grokSecurity = (heading: string): string =>
  readPage("SECURITY.md").split(`\n${heading}\n`)[1]?.split("\n## ", 1)[0]?.replace(/\s+/g, " ") ?? "";

it("leads the Grok page with Grok Build and states its setup, off switch and config rule", () => {
  assert.equal(providerState("grok", { optedIn: false }).kind, "auto");
  const page = readPage("docs/providers/grok.md");
  assert.equal(page.match(/^## .+$/m)?.[0], grokHeading);
  const lead = page.split(`\n${grokHeading}\n`)[1]?.split("\n## ", 1)[0];
  assert.ok(lead);
  assert.doesNotMatch(lead, /cursor/i);
  assertClaims(grokHeading, [
    "The route is on when the `grok` program is installed. You do not need a config block.",
    `version ${GROK_MIN_VERSION.join(".")} or later in major version ${GROK_MIN_VERSION[0]}`,
    `Homebrew cask \`${GROK_HOMEBREW_CASK}\``, "The formula `grok` is a different tool.",
    "Start `grok` in your terminal and sign in there.", "`subswitch login grok`",
    "`~/.local/bin`, `~/.grok/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, in this order.", "`providers.grok.binaryPath`",
    "Another admin user of the same Mac can replace Grok Build from Homebrew.",
    "A project config file cannot set `providers.grok`.",
    "To turn the route off, set `providers.grok.enabled` to `false`.",
    "If you only remove the `providers.grok` block, the route stays on.",
    "At a reload, this setting stops the Grok processes at once.",
    "a change of another `providers.grok` setting needs a [restart of the relay](../configuration.md#apply-a-setting-that-needs-a-restart)",
    "All rows of the live check of this route have passed, in two checks on different commits.",
  ]);
  assertClaims("### Grok Build models", [
    ...GROK_MODELS.map(({ id }) => `\`${GROK_MODEL_QUALIFIER}${id}\``),
    "`grok:grok` selects `grok:grok-4.7`.", "Do not use a `grok:` name as a redirect target or a fallback.",
  ]);
});

it("states what the end of the removed route means for a user of it", () => {
  const removedText = REMOVED_ROUTE_TEXTS.cursor;
  assertClaims("## If you used Composer or the Cursor CLI", [
    "Composer goes away.", "install Grok Build and sign in", "A saved Grok name still works.",
    "Its effort level and `-fast` have no effect.", removedText,
    "`providers.cursor.enabled: false` has no effect. To turn the Grok route off, set `providers.grok.enabled` to `false`.",
    "An alias whose name starts with `grok:` does not work any more. Rename it.",
    "A saved redirect to a removed route loads and does nothing.", "`source_not_allowed`",
    "`subswitch models --json` has no `cursor` field.",
    "`<stateDir>/cursor`, `<stateDir>/cursor-config`, `<stateDir>/cursor-cwd` and `<stateDir>/cursor-usage`",
    "You can delete them.",
  ]);
  assertClaims("## Removed Cursor route", [removedText, "An old `providers.cursor` block does nothing."]);
  const example = readFileSync(new URL("../../subswitch.config.example.json", import.meta.url), "utf8");
  assert.doesNotMatch(example, /"cursor"\s*:/);
});

it("TP-73 states the Grok Build data flow, stored chats, limits and config keys", () => {
  assertClaims("### Grok Build tool calls and chats", [
    "Subswitch refuses the tools of Grok itself.", "Only its tool lookup runs.", "The web, image and subagent tools of Grok do not run.",
    "Each chat has its own Grok process.", "Plan for one tool call at a time",
    "The tool lookup and Grok's own instructions use input tokens.", "starts a new Grok chat",
    "`file` or `tool_input_file`", "images, documents, stop sequences and forced tool choices", "1 MiB",
    "Subswitch did not test the connectors of a Grok account.",
  ]);
  assertClaims("### Grok Build data and local files", [
    "full Claude Code request text, `CLAUDE.md` files, tool descriptions and tool results go to xAI",
    "Your own Grok settings and hooks load.", "`~/.grok/sessions`", "Subswitch does not use `GROK_HOME`",
    "looks signed out", "cannot see your Grok balance, or if Grok changes to paid use",
    "`<stateDir>/grok-usage/<port>/grok-usage.jsonl`",
  ]);
  const schema = FileConfigSchema.shape.providers.unwrap().shape.grok;
  const defaults = schema.parse(undefined);
  const table = section("### Grok Build config keys and limits");
  for (const key of Object.keys(schema.unwrap().shape)) {
    const value = Reflect.get(defaults, key) as unknown;
    const row = typeof value === "number" ? `| \`providers.grok.${key}\` | \`${value}\` |` : `| \`providers.grok.${key}\` |`;
    assert.ok(table.includes(row), `missing ${row}`);
  }
});

it("states one fact about agent files for all routes that start a program", () => {
  const fact = "An agent file in a cloned repository can select a route that starts a program of yours";
  const security = readPage("SECURITY.md").replace(/\s+/g, " ");
  assert.equal(security.split(fact).length - 1, 1);
  assert.ok(security.includes(`${fact}, such as Grok Build, \`agy\` or Devin. The program then runs with your sign-in.`));
  const grok = grokSecurity("## Grok Build sign-in");
  for (const claim of ["The route is on by default.", "Only `providers.grok.enabled: false` turns it off.",
    "If you only remove the `providers.grok` block, the route stays on.",
    "an agent file or settings file in a cloned repository, can start `grok` with your sign-in.",
    "Subswitch does not read or renew your Grok sign-in.", "A project config file cannot set `providers.grok`",
    "Any local process that can reach the relay can use the route."]) assert.ok(grok.includes(claim), `SECURITY: missing ${claim}`);
});
