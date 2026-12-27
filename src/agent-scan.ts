// Agent frontmatter scanner for the doctor preflight check.
// No external dependencies — a parser for one `model:` line does not warrant one.

import { MODEL_REGISTRY, isReservedAnthropicName, type RoutingTable, type ModelEntry, type ProviderId, resolveModel } from "./models.js";
import { cursorBilling, cursorBillingState, cursorDefaultId } from "./cursor-models.js";
import { isRemovedProvider } from "./config.js";
import { ollamaModelNameKind } from "./ollama-models.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Fields every finding carries, whatever its kind. */
interface AgentFindingBase {
  /** Path to the agent file that produced the finding. */
  readonly file: string;
  /** Model value exactly as written in the frontmatter. */
  readonly model: string;
  /**
   * Whether this finding fails the doctor exit code.
   *
   * Carried as data rather than re-derived by each consumer: the severity list
   * previously lived in three places (this doc comment, doctor's failures++ calls,
   * and a Set in the tests) with nothing keeping them in agreement. (applies PF-006)
   */
  readonly severity: "fail" | "info";
}

/**
 * A model-routing problem found in an agent file's frontmatter.
 *
 * Discriminated union, not a bag of optional fields — `providers` exists only on
 * the arm that has providers, `canonical` only on arms that resolved. Consumers
 * read them without `?? []` / `?? ""` fallbacks for states that cannot occur.
 */
export type AgentFinding =
  /** Not a known id, alias, or family in the routing table. */
  | (AgentFindingBase & { readonly kind: "unresolvable"; readonly severity: "fail" })
  | (AgentFindingBase & { readonly kind: "invalid_ollama_qualifier"; readonly severity: "fail" })
  /** Names a removed route. The relay refuses the request locally. */
  | (AgentFindingBase & { readonly kind: "provider_removed"; readonly severity: "fail"; readonly provider: ProviderId })
  /** Family name claimed by multiple providers — must qualify with provider:name. */
  | (AgentFindingBase & {
      readonly kind: "ambiguous";
      readonly severity: "fail";
      readonly providers: readonly string[];
    })
  /**
   * Looks like "provider:id" but the prefix is not in PROVIDER_IDS.
   *
   * Severity is "info", not "fail" (avoids PF-006): an unknown qualifier is a possibly
   * legitimate future model name (e.g. a namespaced or variant id the origin supports
   * that subswitch has not yet registered). The relay forwards to Anthropic unchanged;
   * the request succeeds or fails on Anthropic's own terms. Doctor warnings are the
   * right signal — fail would exit 1 in CI for something that works fine at runtime.
   *
   * By contrast `ambiguous` stays "fail": two providers claiming the same family name
   * is a subswitch-derived config defect (an operator-fixable collision in aliases or
   * provider registration), not a legitimate future name, and the resulting forward
   * would be ambiguously routed regardless of what the origin does.
   */
  | (AgentFindingBase & {
      readonly kind: "unknown_provider";
      readonly severity: "info";
      readonly qualifier: string;
    })
  /** Resolves to a known canonical that is marked retired in the registry. */
  | (AgentFindingBase & {
      readonly kind: "retired";
      readonly severity: "info";
      readonly canonical: string;
    })
  /**
   * Resolves to a known canonical but the provider lacks credentials.
   *
   * "fail" only for a provider whose key the user must supply: the pin is the user's
   * explicit opt-in to that provider, and every request of the agent gets a local 401.
   */
  | (AgentFindingBase & {
      readonly kind: "provider_unconfigured";
      readonly canonical: string;
    })
  | (AgentFindingBase & {
      readonly kind: "provider_auto";
      readonly severity: "info";
      readonly provider: ProviderId;
    })
  | (AgentFindingBase & { readonly kind: "plan_pin_project"; readonly severity: "info"; readonly provider: ProviderId })
  | (AgentFindingBase & { readonly kind: "cursor_paid_model"; readonly severity: "info";
      readonly billing: "paid-only" | "unverified" })
  /** Resolves to a preview model — excluded from family alias derivation. */
  | (AgentFindingBase & {
      readonly kind: "preview_only";
      readonly severity: "info";
      readonly canonical: string;
    });

// ---------------------------------------------------------------------------
// Frontmatter parser (no YAML dependency)
// ---------------------------------------------------------------------------

/**
 * Cap the scanned prefix, matching doctor.ts's 8 KiB bounded-read discipline. [F49]
 * Counted in UTF-16 code units (String.slice), which is <= the byte length for any
 * input, so the effective read stays inside the 8 KiB budget.
 */
const MAX_SCAN_CHARS = 8 * 1024;
/** Line cap prevents pathological files with no closing delimiter. [reliability] */
const MAX_SCAN_LINES = 200;

/**
 * Extract the `model:` value from a YAML frontmatter block.
 *
 * Rules:
 * - Text must begin with `---` on the first line.
 * - Scan lines until the closing `---` delimiter (cap: MAX_SCAN_LINES / MAX_SCAN_CHARS).
 * - Match `^model:\s*(.+)$` within the frontmatter only.
 * - `modelPreference:` and other `model`-prefixed keys are NOT matched.
 * - Strip surrounding single/double quotes.
 * - Strip trailing `# comment`.
 * - Handle CRLF line endings.
 * - Returns undefined if the delimiter is absent, the key is absent, or the value is empty.
 */
export const parseFrontmatterModel = (text: string): string | undefined => {
  // Cap at MAX_SCAN_CHARS before splitting so pathological inputs don't blow memory.
  const capped = text.slice(0, MAX_SCAN_CHARS);
  // Normalise line endings.
  const lines = capped.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");

  // The cap can land mid-line. Drop that trailing partial line, otherwise a `model:`
  // straddling the boundary yields a truncated value ("gpt-5.6-s") that doctor then
  // reports as an unresolvable model — a diagnostic failing on a file that is fine.
  if (capped.length < text.length) lines.pop();

  // First line must be the opening delimiter.
  if (lines[0]?.trimEnd() !== "---") return undefined;

  for (let i = 1; i < Math.min(lines.length, MAX_SCAN_LINES); i++) {
    const line = lines[i] ?? "";

    // Closing delimiter ends the frontmatter — stop scanning.
    if (line.trimEnd() === "---") return undefined; // no model found before close

    // Match `model:` key (exact — `modelPreference:` does NOT match).
    const match = /^model:\s*(.+)$/.exec(line);
    if (match !== null) {
      const rawCapture = match[1];
      if (rawCapture === undefined) continue;
      const raw = rawCapture.trim();
      // Quoting is resolved BEFORE comment stripping: a `#` inside quotes is part of
      // the value, not a comment. Stripping first would truncate `"sol # note"` to
      // `"sol` — a stray quote that doctor then reports as an unresolvable model,
      // failing the exit code on a perfectly valid agent file.
      const quote = raw.startsWith('"') ? '"' : raw.startsWith("'") ? "'" : undefined;
      let value: string;
      if (quote !== undefined) {
        const closing = raw.indexOf(quote, 1);
        // Unterminated quote — take the remainder verbatim rather than guessing.
        value = closing === -1 ? raw.slice(1) : raw.slice(1, closing);
      } else {
        const commentIdx = raw.indexOf(" #");
        value = commentIdx >= 0 ? raw.slice(0, commentIdx).trimEnd() : raw;
      }
      return value.length > 0 ? value : undefined;
    }
  }

  return undefined;
};

// ---------------------------------------------------------------------------
// Model checker
// ---------------------------------------------------------------------------

/**
 * Check agent files for model routing problems and return findings.
 *
 * Each element of `files` is a `{ path, text }` pair — path is logged in
 * findings; text is the raw file content (already read by the caller).
 *
 * @param files              Agent file path + text pairs to inspect.
 * @param table              Pre-built routing table (built once at startup by doctor).
 * @param configuredProviders Set of provider ids that have credentials available.
 * @param cursorPaidModels Whether Cursor is opted in and permits models outside its base pool.
 * @param registry           Model registry — injectable for testing retired/preview kinds.
 * @param keyRequiredProviders Providers whose pin fails without a credential.
 * @param namedSources      Configured named redirect sources, enabled or disabled.
 * @param autoProviders     Providers whose routes use the user's sign-in in auto mode.
 *
 * Finding kinds (in resolution order):
 * - provider_removed (fail): the pin names a removed provider, even if its qualified id is invalid.
 * - unresolvable  (fail): resolveModel returns "unresolved" or another "invalid_qualified".
 * - ambiguous     (fail): resolveModel returns "ambiguous".
 * - unknown_provider (info): resolveModel returns "unknown_qualifier". Informational because
 *   subswitch forwards the request to Anthropic unchanged — the qualifier does not block
 *   the request; only `ambiguous` stays "fail" because that conflict is subswitch-derived.
 * - cursor_paid_model (info): a Cursor pin is outside the base pool and paid models are allowed.
 * - provider_auto (info): resolves to a provider that uses the user's sign-in in auto mode.
 * - retired       (info): resolves to a registry entry marked retired. For a provider in
 *   keyRequiredProviders, a missing credential also gives provider_unconfigured.
 * - provider_unconfigured (info, or fail for a provider in keyRequiredProviders): resolves ok
 *   but the provider has no credential evidence and is not in auto mode.
 * - preview_only  (info): resolves to a registry entry marked preview.
 */
export const checkAgentModels = (
  files: ReadonlyArray<{ readonly path: string; readonly text: string }>,
  table: RoutingTable,
  configuredProviders: ReadonlySet<string>,
  cursorPaidModels: boolean,
  registry: readonly ModelEntry[] = MODEL_REGISTRY,
  keyRequiredProviders: ReadonlySet<string> = new Set(),
  namedSources: ReadonlySet<string> = new Set(),
  autoProviders: ReadonlySet<string> = new Set(),
  projectPaths: ReadonlySet<string> = new Set(),
  planNoticeProviders: ReadonlySet<ProviderId> = new Set(),
): readonly AgentFinding[] => {
  const findings: AgentFinding[] = [];

  for (const { path, text } of files) {
    const model = parseFrontmatterModel(text);
    if (model === undefined) continue;
    if (ollamaModelNameKind(model) === "near_miss") {
      findings.push({ file: path, model, kind: "invalid_ollama_qualifier", severity: "fail" });
      continue;
    }

    // Skip Anthropic-leg names — they are valid and route to Anthropic, not Codex.
    // Without this skip doctor would fail on every repo that has Claude subagents.
    if (isReservedAnthropicName(model)) continue;
    if (namedSources.has(model)) continue;

    const resolution = resolveModel(table, model);
    const named = resolution.kind === "resolved" ? resolution.target.provider
      : resolution.kind === "invalid_qualified" ? resolution.provider : undefined;
    if (named !== undefined && isRemovedProvider(named)) {
      findings.push({ file: path, model, kind: "provider_removed", severity: "fail", provider: named });
      continue;
    }

    switch (resolution.kind) {
      case "invalid_qualified":
      case "unresolved":
        findings.push({ file: path, model, kind: "unresolvable", severity: "fail" });
        break;

      case "ambiguous":
        findings.push({ file: path, model, kind: "ambiguous", severity: "fail", providers: resolution.providers });
        break;

      case "unknown_qualifier":
        findings.push({ file: path, model, kind: "unknown_provider", severity: "info", qualifier: resolution.qualifier });
        break;

      case "resolved": {
        const { target } = resolution;
        if (projectPaths.has(path) && planNoticeProviders.has(target.provider)) {
          findings.push({ file: path, model, kind: "plan_pin_project", severity: "info", provider: target.provider });
        }
        if (target.provider === "cursor" && cursorPaidModels) {
          const billing = cursorBillingState(cursorBilling(cursorDefaultId(target.id)));
          if (billing !== "pool") {
            findings.push({ file: path, model, kind: "cursor_paid_model", severity: "info", billing });
            break;
          }
        }
        const auto = autoProviders.has(target.provider);
        if (auto) {
          findings.push({ file: path, model, kind: "provider_auto", severity: "info", provider: target.provider });
        }

        const entry = registry.find((e) => e.id === target.id && e.provider === target.provider);
        if (entry?.retired === true) {
          findings.push({ file: path, model, kind: "retired", severity: "info", canonical: target.id });
          // A retired pin does not hide a missing key.
          if (!keyRequiredProviders.has(target.provider)) break;
        }

        if (!auto && !configuredProviders.has(target.provider)) {
          const severity = keyRequiredProviders.has(target.provider) ? "fail" : "info";
          findings.push({ file: path, model, kind: "provider_unconfigured", severity, canonical: target.id });
          break;
        }

        if (entry?.preview === true) {
          findings.push({ file: path, model, kind: "preview_only", severity: "info", canonical: target.id });
          break;
        }

        break;
      }

      default: {
        // Exhaustive guard — compiler enforces that all ModelResolution arms are handled.
        const _exhaustive: never = resolution;
        void _exhaustive;
      }
    }
  }

  return findings;
};
