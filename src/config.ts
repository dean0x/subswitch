import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { type Result, ok, err } from "./result.js";
import { DEVIN_DEFAULT_HOLD_MS, DEVIN_DEFAULT_MESSAGE_MS } from "./devin-contract.js";
import { checkDevinConfigSource, DEVIN_CONFIG_KEY, devinConfigSourceRefusal } from "./devin-config-source.js";
import { isEnoent, readBoundedRegularFile, type BoundedFileReadError } from "./bounded-file.js";
import type { ProxyError } from "./errors.js";
import type { LogLevel } from "./logger.js";
import {
  buildRoutingTable, isReservedAnthropicName, MODEL_REGISTRY, PROVIDER_IDS, resolveModel,
  type ProviderId, type AliasesByProvider,
} from "./models.js";
import { claudeModel, displayModelName, validClaudeAlias } from "./claude-models.js";
import { isCursorModelId } from "./cursor-models.js";
import { parseOllamaAddress } from "./ollama-address.js";
import { OLLAMA_ERRORS } from "./ollama-errors.js";
import { ollamaModelNameKind } from "./ollama-models.js";
import { AccessProfilesSchema, RoutesSchema, validateExplicitConfig } from "./routing/routing-config.js";
import type { AccessProfile, RoutePolicy } from "./routing/routing-types.js";
import { objectMembers } from "./json-members.js";
import { ownValue } from "./plain-object.js";
import type { ApiKeySpec } from "./api-key-reader.js";
import { keyProviderFor, NO_KEY, PROVIDER_KEY_SPECS } from "./api-key-specs.js";
import { TOGETHER_DEFAULT_OUTPUT_CAP } from "./together-models.js";
import { KIMI_CREDENTIALS_FOLDER, KIMI_DEFAULT_HOME, KIMI_REGION_TABLE, KIMI_REGIONS } from "./kimi-constants.js";
import { ZAI_DISPLAY_NAME, ZAI_REGION_TABLE } from "./zai-constants.js";

export const DEFAULT_PORT = 4141 as const;

/**
 * Default Codex auth file path (tilde-unexpanded).
 * Exported so callers derive the path via expandHome() rather than
 * hardcoding join(homedir(), ".codex", "auth.json") independently.
 */
export const DEFAULT_CODEX_AUTH_FILE = "~/.codex/auth.json";
export const DEFAULT_CODEX_USER_AGENT = "codex_cli_rs/0.177.3";
/** Recovery text for a refused project alias. */
export const PROJECT_ALIAS_REJECTED = "project alias rejected: it would change the provider of an existing route. Rename the alias, or move it to the user config";

// ---------------------------------------------------------------------------
// Loopback helper — shared between schema refinements and buildDeps runtime checks
// ---------------------------------------------------------------------------

/**
 * IPv4 dotted-quad regex — exactly four decimal groups, each 1-3 digits, anchored
 * at both ends so there is no trailing label.
 *
 * The `^…$` anchors are load-bearing: `127.0.0.1.evil.test` has more than four
 * groups; the `$` anchor stops it from matching the first four and ignoring the
 * rest.  `127.1` has only two groups and likewise fails.
 *
 * Named CONFIG_IPV4_DOTTED to distinguish it from inbound-policy.ts's own copy.
 * Both predicates apply the same strict dotted-quad rule; they are kept separate
 * so neither can be relaxed in one place and silently inherited by the other.
 * (ADR-009, PF-011)
 */
const CONFIG_IPV4_DOTTED = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * True when a URL's hostname is a loopback address.
 *
 * Loopback addresses are exempt from the HTTPS requirement because the e2e dev
 * workflow intentionally points `baseUrl` at `http://127.0.0.1:4142`
 * (see `e2e/capture/codex-recorder.ts` and `e2e/README.md`).
 *
 * Accepted forms (exhaustive):
 *   - `localhost` (case-insensitive; `new URL()` normalises to lowercase)
 *   - `::1` or `[::1]` — IPv6 loopback literal.  WHATWG URL `.hostname` preserves
 *     brackets on IPv6 literals (e.g. `new URL("http://[::1]:3000").hostname`
 *     returns `"[::1]"`, not `"::1"`), so both spellings must be accepted.
 *   - `127.x.y.z` — all four decimal octets present, each 0-255, no trailing
 *     labels.  The entire 127.0.0.0/8 block is loopback; exact dotted-quad
 *     form is required (ADR-009 fail-closed contract).
 *
 * Refused (examples):
 *   - `127.0.0.1.evil.test` — attacker-registrable domain prefixed with the
 *     loopback literal.  A prefix test on `127.` admits it, letting a config that
 *     points at that domain start cleanly and send OAuth credentials in
 *     cleartext.  (I-047)
 *   - `127.1` — compressed two-group form; not a valid dotted-quad.
 *   - `2130706433` — decimal representation of 127.0.0.1; not a dotted-quad.
 *   - `foo.localhost`, `localhost.evil.test` — attacker-registrable sub-labels.
 *   - `::ffff:127.x.y.z` (`[::ffff:7f00:1]` after WHATWG normalisation) — IPv4-
 *     mapped loopback.  The hex form produced by `new URL().hostname` is complex
 *     to validate rigorously, and no dev tooling writes this form in config files.
 *     Not accepted; use `http://127.0.0.1` instead.
 *
 * Deliberate divergence from `inbound-policy.ts`'s `isLoopbackHostname`:
 * that predicate operates on attacker-controlled Host/Origin headers from the
 * wire and its caller (`hostnameFromAuthority`) strips IPv6 brackets before the
 * comparison.  `isLoopbackHost` receives hostnames from `new URL().hostname`,
 * which preserves brackets, so the two helpers cannot be unified without silently
 * breaking one of the two trust boundaries.  Both are strict and documented here
 * and in inbound-policy.ts; neither inherits relaxations from the other.
 * (ADR-009, PF-011)
 *
 * Exported so `buildDeps` can apply the same logic without duplication.
 */
export const isLoopbackHost = (hostname: string): boolean => {
  // WHATWG URL .hostname preserves brackets on IPv6 literals ("[::1]" not "::1").
  // Strip them before comparison so both direct calls and URL-sourced calls work.
  const bare =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;

  if (bare === "localhost" || bare === "::1") return true;
  const octets = CONFIG_IPV4_DOTTED.exec(bare);
  if (octets === null) return false;
  if (octets[1] !== "127") return false;
  return octets.slice(1).every((octet) => Number(octet) <= 255);
};

/**
 * Zod refinement: a URL must use https, or http to a loopback address.
 *
 * Relies on `z.url()` having already validated the URL, so `new URL(url)` is safe.
 */
const requireHttpsOrLoopback = (url: string): boolean => {
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" || isLoopbackHost(hostname);
};

const HTTPS_REQUIRED_MESSAGE =
  "must use https:// (or http:// to 127.x.y.z/localhost/[::1] for local dev); " +
  "an http:// URL to a non-loopback host sends credentials in cleartext";

// ---------------------------------------------------------------------------
// Sub-schemas (FileConfig layer)
// ---------------------------------------------------------------------------

const AnthropicSchema = z
  .strictObject({
    baseUrl: z
      .url()
      .refine(requireHttpsOrLoopback, { message: `anthropic.baseUrl ${HTTPS_REQUIRED_MESSAGE}` })
      .default("https://api.anthropic.com"),
    /**
     * DNS resolution and TCP connection-establishment budget for the Anthropic
     * leg (milliseconds).  The timer is armed directly on the socket inside the
     * `'socket'` event handler, before DNS resolves (not via
     * `ClientRequest.setTimeout`, which defers internally and cannot bound this
     * phase — PF-019).  The budget therefore covers the full connect window:
     * DNS lookup plus TCP SYN/ACK.
     *
     * On `'connect'` the timer is disarmed outright: neither the headers phase
     * nor the stream phase is bounded, because the relay must never terminate a
     * request the origin was about to answer (ADR-010). A connect that has not
     * completed is a connection the origin has not yet seen, which is what makes
     * this bound legitimate.
     *
     * On HTTPS connections, `'connect'` fires after TCP establishment but before
     * the TLS handshake, so TLS negotiation is NOT covered by this budget.
     *
     * Has no effect on reused pooled sockets (no connect phase).
     */
    connectTimeoutMs: z.number().int().positive().default(10_000),
    /**
     * Maximum sockets in the keep-alive pool for the Anthropic passthrough.
     *
     * 256 gives comfortable headroom over the realistic peak of ~100 concurrent
     * sub-agents. Past this ceiling `http.Agent` queues internally, which costs
     * latency rather than producing a synthesized status — the native-looking
     * failure mode ADR-010 prefers.
     */
    maxUpstreamSockets: z.number().int().positive().default(256),
    /**
     * Opt-in to a non-default `anthropic.baseUrl` host.
     *
     * When false (the default), `subswitch serve` refuses to start if
     * `anthropic.baseUrl` points at a host other than `api.anthropic.com`, because
     * doing so would forward the user's Anthropic credentials to an untrusted host.
     * Loopback addresses (127.0.0.0/8, localhost, ::1) are always exempt — the wire-recorder
     * workflow uses `http://127.0.0.1`.
     *
     * Set to `true` only when you intentionally route through a trusted proxy that
     * sits in front of Anthropic's API.
     */
    allowInsecureBaseUrl: z.boolean().default(false),
  })
  .prefault({});

const ollamaAliasIssue = (alias: string, target: unknown): string | undefined => {
  const targetKind = typeof target === "string" ? ollamaModelNameKind(target) : undefined;
  if (ollamaModelNameKind(alias) === "near_miss" || targetKind === "near_miss") return OLLAMA_ERRORS.invalid_qualifier.text;
  if (targetKind === "exact") return "An alias cannot target an ollama: model. Use a modelRedirects rule or put the ollama: name on the model: line.";
  return undefined;
};

const AliasRecordSchema = z.record(z.string().min(1).max(200), z.string().min(1).max(200))
  .superRefine((aliases, ctx) => {
    for (const [alias, target] of Object.entries(aliases)) {
      const message = ollamaAliasIssue(alias, target);
      if (message !== undefined) ctx.addIssue({ code: "custom", path: [alias], message });
    }
  });

// Both sides are bounded to 200 chars: an alias target flows into the outbound request
// body and the `route` log field, so an unbounded one would be a config-side hole in the
// request-side limits. Those limits are: ModelPeekSchema caps a plain `model` at 200
// chars. Qualifiers that need local refusal reach the resolver at any length.
// The server clears `model` for an invalid qualified name before it logs.
// The logger strips control characters from each value.
const AliasesSchema = AliasRecordSchema
  .refine((aliases) => !Object.keys(aliases).some(isReservedAnthropicName), {
    message:
      "alias keys matching 'claude-*' or Claude Code model names (sonnet, opus, haiku, fable, best, inherit) are rejected — they would silently misroute Anthropic traffic to Codex",
  })
  .refine((aliases) => !Object.values(aliases).some(isReservedAnthropicName), {
    message:
      "alias targets matching 'claude-*' or Claude Code model names (sonnet, opus, haiku, fable, best, inherit) are rejected — the target becomes routable and would silently misroute Anthropic traffic to Codex",
  })
  .default({});

export const MAX_MODEL_REDIRECTS = 16;
export const ModelRedirectKeySchema = z.string().regex(/^[a-z0-9][a-z0-9._[\]-]{0,127}$/);
export const ModelRedirectSourceSchema = ModelRedirectKeySchema.refine(isReservedAnthropicName);
export const ModelRedirectTargetSchema = z.string().min(1).max(200)
  .refine(name => ollamaModelNameKind(name) !== "near_miss", { message: OLLAMA_ERRORS.invalid_qualifier.text })
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/:-]*$/);
export const ClaudeCatalogIdSchema = z.string().refine(id => claudeModel(id) !== undefined, { message: "must be a Claude catalog id" });

export const MAX_MODEL_FALLBACKS = 3;
const ModelFallbackEntrySchema = z.strictObject({
  target: ModelRedirectTargetSchema,
  metered: z.literal(true).optional(),
}).readonly();

export const MODEL_FALLBACK_TRIGGERS = ["limit", "overload", "server_error"] as const;
export const ModelFallbackTriggersSchema = z.array(z.enum(MODEL_FALLBACK_TRIGGERS))
  .max(MODEL_FALLBACK_TRIGGERS.length)
  .refine(triggers => triggers.includes("limit"), { message: "triggers must include limit" })
  .refine(triggers => new Set(triggers).size === triggers.length, { message: "triggers must be unique" })
  .readonly();

const ModelRedirectSchema = z.union([
  z.strictObject({
    target: ModelRedirectTargetSchema,
    enabled: z.boolean().default(true),
    metered: z.literal(true).optional(),
  }),
  z.strictObject({
    primary: z.literal("anthropic"),
    enabled: z.boolean().default(true),
    fallbacks: z.array(ModelFallbackEntrySchema).min(1).max(MAX_MODEL_FALLBACKS).readonly(),
    triggers: ModelFallbackTriggersSchema.prefault(["limit"]),
    claudeModel: ClaudeCatalogIdSchema.optional(),
  }),
]);

export type ModelFallbackConfig = z.output<typeof ModelFallbackEntrySchema>;
export type ModelRedirectConfig = Readonly<z.output<typeof ModelRedirectSchema>>;

// Check raw keys before Zod parses the record and drops an own __proto__ key.
const ModelRedirectsSchema = z.unknown().superRefine((raw, ctx) => {
  if (!isPlainObject(raw)) return;
  const keys = Object.keys(raw);
  if (keys.length > MAX_MODEL_REDIRECTS) {
    ctx.addIssue({ code: "custom", message: `at most ${MAX_MODEL_REDIRECTS} rules are allowed` });
  } else if (keys.some(key => !ModelRedirectKeySchema.safeParse(key).success)) {
    ctx.addIssue({ code: "custom", message: "each source must start with a lower-case letter or digit and use at most 128 characters from a-z, 0-9, '.', '_', '[', ']', '-'" });
  }
}).pipe(z.record(z.string(), ModelRedirectSchema)).superRefine((rules, ctx) => {
  for (const [source, rule] of Object.entries(rules)) {
    const reserved = isReservedAnthropicName(source);
    if ("target" in rule) {
      if (!reserved) ctx.addIssue({ code: "custom", path: [source], message: "a target rule requires a reserved Claude source" });
    } else if (reserved && rule.claudeModel !== undefined) {
      ctx.addIssue({ code: "custom", path: [source, "claudeModel"], message: "not allowed on a reserved source" });
    } else if (!reserved && rule.claudeModel === undefined) {
      ctx.addIssue({ code: "custom", path: [source, "claudeModel"], message: "required on a named source" });
    }
  }
}).default({});

const MAX_AUTH_FALLBACKS = 64;
const AUTH_FALLBACK_KEY = /^[A-Za-z0-9][A-Za-z0-9._\[\]/:-]{0,127}$/;
const AuthFallbackEntrySchema = z.strictObject({
  claudeModel: z.string().min(1).max(200),
}).readonly();
export const AuthFallbackRecordSchema = z.record(z.string(), AuthFallbackEntrySchema).readonly();

const AuthFallbacksSchema = z.unknown().transform((raw, ctx) => {
  if (!isPlainObject(raw)) {
    ctx.addIssue({ code: "custom", message: "must be an object" });
    return z.NEVER;
  }
  // Check raw keys before Zod drops an own __proto__ key.
  const keys = Object.keys(raw);
  if (keys.length > MAX_AUTH_FALLBACKS) {
    ctx.addIssue({ code: "custom", message: `at most ${MAX_AUTH_FALLBACKS} entries are allowed` });
    return z.NEVER;
  }
  if (keys.some(key => !AUTH_FALLBACK_KEY.test(key))) {
    ctx.addIssue({ code: "custom", message: "each source must start with an ASCII letter or digit and use at most 128 characters from A-Z, a-z, 0-9, '.', '_', '[', ']', '/', ':', '-'" });
    return z.NEVER;
  }
  const parsed = AuthFallbackRecordSchema.safeParse(raw);
  if (!parsed.success) {
    // Report the entry contract without copying its keys or values.
    ctx.addIssue({ code: "custom", message: "each entry must contain only claudeModel, a string of 1 to 200 characters" });
    return z.NEVER;
  }
  return parsed.data;
}).prefault({});

export type AuthFallbackConfig = z.output<typeof AuthFallbackEntrySchema>;

const CodexProviderSchema = z
  .strictObject({
    /**
     * Discriminant for provider-type dispatch in resolveConfig.
     *
     * Zod reads discriminator fields before defaults fire, so `kind` cannot carry
     * `.default('codex')` — it must be injected by the caller before parsing.
     * `ProvidersSchema` injects it from the record key via `z.preprocess`.
     *
     * It does not survive into the resolved `Config`: there it is redundant with
     * the `providers` record key that already selects the slice.
     */
    kind: z.literal("codex"),
    baseUrl: z
      .url()
      .refine(requireHttpsOrLoopback, { message: `providers.codex.baseUrl ${HTTPS_REQUIRED_MESSAGE}` })
      .default("https://chatgpt.com/backend-api/codex"),
    oauthTokenUrl: z
      .url()
      .refine(requireHttpsOrLoopback, { message: `providers.codex.oauthTokenUrl ${HTTPS_REQUIRED_MESSAGE}` })
      .default("https://auth.openai.com/oauth/token"),
    authFile: z.string().min(1).default(DEFAULT_CODEX_AUTH_FILE),
    // default UA format verified from codex-cli 0.144.6 live capture 2026-07-22;
    // machine-telemetry (OS/arch/terminal) intentionally omitted — set providers.codex.userAgent
    // to override (vendor-drift pressure valve).
    userAgent: z.string().min(1).default(DEFAULT_CODEX_USER_AGENT),
    // codex.aliases maps user-defined alias names to canonical model ids.
    // Both sides are checked against isReservedAnthropicName (PF-007).
    aliases: AliasesSchema,
    reasoningCache: z
      .strictObject({
        maxEntries: z.number().int().positive().default(4096),
        maxBytes: z.number().int().positive().default(64 * 1024 * 1024),
      })
      .prefault({}),
    /** Per-Codex-request total time limit. */
    requestTimeoutMs: z.number().int().positive().default(600_000),
    /** Codex stream idle timeout — resets on each SSE data chunk. */
    streamIdleTimeoutMs: z.number().int().positive().default(300_000),
    /** Maximum bytes per individual SSE event from the Codex upstream. */
    maxSseEventBytes: z.number().int().positive().default(4 * 1024 * 1024),
    /**
     * Maximum total accumulated frame bytes for non-streaming response aggregation.
     *
     * Every other buffer on the non-streaming path is bounded: the SSE parser caps
     * individual events at `maxSseEventBytes`, the request body is capped at
     * `maxBufferedBodyBytes`, and the translator now has `MAX_CONTENT_BLOCKS`. The
     * non-streaming accumulation loop is the only remaining unbounded buffer, and its
     * size is upstream-controlled.
     *
     * When exceeded, the handler returns 502 "stream interrupted" — the same shape as
     * any other pipeline failure on this leg. Default: 64 MiB.
     */
    maxAggregateBytes: z.number().int().positive().default(64 * 1024 * 1024),
    /**
     * Opt-in to a non-default `providers.codex.baseUrl` or `providers.codex.oauthTokenUrl` host.
     *
     * When false (the default), `subswitch serve` refuses to start if either
     * `providers.codex.baseUrl` or `providers.codex.oauthTokenUrl` points at a host
     * other than the provider's expected defaults (`chatgpt.com` and `auth.openai.com`
     * respectively), because doing so would forward the user's subscription credentials
     * to an untrusted host. `oauthTokenUrl` carries the long-lived refresh token, making
     * it more damaging to expose than the short-lived access token in `baseUrl`.
     *
     * Loopback addresses (127.0.0.0/8, localhost, ::1) are always exempt — the wire-recorder
     * workflow uses `http://127.0.0.1:4142`.
     *
     * Set to `true` only when you intentionally route through a trusted proxy that
     * sits in front of the Codex backend.
     */
    allowInsecureBaseUrl: z.boolean().default(false),
  });

/**
 * The one plain-object predicate in this file.
 *
 * Load-bearing for the own-property walks below (`hasOwnPath`,
 * `detectUnknownProviderKeys`, `detectConfiguredProviders`), which are what keep a
 * polluted prototype from forging or masking a config key (avoids PF-010). Declared
 * here, above its first use, so there is exactly one implementation to harden: a
 * second inline copy would silently not inherit any future tightening.
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Inject `kind` from the record key before Zod parses each provider block.
 * Zod reads the discriminant before defaults fire, so `kind` cannot carry `.default()`.
 */
const injectKind = (raw: unknown, key: string): unknown => {
  if (isPlainObject(raw) && !Object.hasOwn(raw, "kind")) {
    return { kind: key, ...raw };
  }
  return raw;
};

export const TOGETHER_DEFAULT_HOST = "api.together.ai";
const MIB = 1024 * 1024;

/**
 * Parse a URL that carries a credential: the Together paid key or the Kimi sign-in.
 * Return the URL only for HTTPS, or for HTTP to a loopback host, with no userinfo,
 * query, fragment, backslash or whitespace; else return undefined. The startup host
 * check of Together also uses this parser.
 */
export const parseCredentialUrl = (raw: string): URL | undefined => {
  if (!/^https?:\/\/[^/?#\\\s]+/i.test(raw) || /[?#\\\s]/.test(raw) || /^https?:\/\/[^/]*@/i.test(raw)) return;
  if (!URL.canParse(raw)) return;
  const url = new URL(raw);
  if (url.username || url.password) return;
  if (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname))) return url;
};

const CredentialUrlSchema = z.string().refine((raw) => parseCredentialUrl(raw) !== undefined, {
  message: "Use HTTPS (or HTTP on loopback) without userinfo, query or fragment in the user configuration or SUBSWITCH_CONFIG.",
});

const TogetherProviderSchema = z.strictObject({
  kind: z.literal("together"),
  baseUrl: CredentialUrlSchema.default(`https://${TOGETHER_DEFAULT_HOST}/v1`),
  allowInsecureBaseUrl: z.boolean().default(false),
  aliases: AliasesSchema,
  outputCap: z.number().int().positive().default(TOGETHER_DEFAULT_OUTPUT_CAP),
  requestTimeoutMs: z.number().int().positive().max(2_147_483_647).default(600_000),
  streamIdleTimeoutMs: z.number().int().positive().max(2_147_483_647).default(300_000),
  maxSseEventBytes: z.number().int().positive().default(4 * MIB),
  maxAggregateBytes: z.number().int().positive().default(64 * MIB),
  reasoningCache: z.strictObject({
    maxEntries: z.number().int().positive().default(1024),
    maxBytes: z.number().int().positive().default(16 * MIB),
    maxTurnBytes: z.number().int().positive().max(MIB).default(MIB),
  }).prefault({}),
});

/**
 * Accept HTTPS on the region host and default port, or a loopback address.
 * The startup check refuses loopback for live provider dependencies.
 */
const isRegionUrl = (raw: string, host: string): boolean => {
  const url = parseCredentialUrl(raw);
  return url !== undefined &&
    (isLoopbackHost(url.hostname) || (url.protocol === "https:" && url.hostname === host && url.port === ""));
};

/**
 * True when `path` names the region's Kimi CLI credential slot: an absolute, normal
 * path to `<home>/credentials/<slot>`. Checked here, at config load, so the Kimi sign-in
 * code gets a checked path and does no file access before it reads the file.
 */
const isKimiCredentialPath = (path: string, credentialFile: string): boolean =>
  isAbsolute(path) && resolve(path) === path && !path.includes("\0") &&
  basename(dirname(path)) === KIMI_CREDENTIALS_FOLDER && basename(path) === credentialFile;

/**
 * The Kimi block. The region selects the default hosts and the Kimi CLI credential slot
 * from a fixed table. A URL or a credential file that does not match the region fails
 * the load. The block has no host opt-in key, and `optedIn` is not a key: resolveConfig
 * sets it from the blocks that are in the file.
 */
const KimiProviderSchema = z.strictObject({
  kind: z.literal("kimi"),
  enabled: z.boolean().optional(),
  region: z.enum(KIMI_REGIONS).default("global"),
  authFile: z.string().min(1).optional(),
  baseUrl: CredentialUrlSchema.optional(),
  oauthTokenUrl: CredentialUrlSchema.optional(),
  aliases: AliasesSchema,
  requestTimeoutMs: z.number().int().positive().max(2_147_483_647).default(600_000),
  streamIdleTimeoutMs: z.number().int().positive().max(2_147_483_647).default(300_000),
  maxSseEventBytes: z.number().int().positive().default(4 * MIB),
  maxAggregateBytes: z.number().int().positive().default(64 * MIB),
  reasoningCache: z.strictObject({
    maxEntries: z.number().int().positive().default(1024),
    maxBytes: z.number().int().positive().default(16 * MIB),
    maxTurnBytes: z.number().int().positive().max(MIB).default(MIB),
  }).prefault({}),
}).transform(({ region, authFile, baseUrl, oauthTokenUrl, ...rest }, ctx) => {
  const profile = KIMI_REGION_TABLE[region];
  const resolved = {
    ...rest,
    region,
    authFile: expandHome(authFile ?? `${KIMI_DEFAULT_HOME}/${KIMI_CREDENTIALS_FOLDER}/${profile.credentialFile}`),
    baseUrl: baseUrl ?? profile.baseUrl,
    oauthTokenUrl: oauthTokenUrl ?? profile.oauthTokenUrl,
  };
  for (const [key, host] of [["baseUrl", profile.apiHost], ["oauthTokenUrl", profile.oauthHost]] as const) {
    if (!isRegionUrl(resolved[key], host))
      ctx.addIssue({ code: "custom", path: [key], message: `use https://${host} (the ${region} region host) on the default port` });
  }
  if (!isKimiCredentialPath(resolved.authFile, profile.credentialFile))
    ctx.addIssue({ code: "custom", path: ["authFile"],
      message: `use an absolute path that ends in ${KIMI_CREDENTIALS_FOLDER}/${profile.credentialFile} (the ${region} region slot)` });
  return resolved;
});

const ZaiProviderSchema = z.strictObject({
  enabled: z.boolean().optional(),
  region: z.enum(["international"]).default("international"),
  baseUrl: CredentialUrlSchema.optional(),
  requestTimeoutMs: z.number().int().positive().max(2_147_483_647).default(600_000),
  streamIdleTimeoutMs: z.number().int().positive().max(2_147_483_647).default(300_000),
  maxSseEventBytes: z.number().int().positive().default(4 * MIB),
  maxAggregateBytes: z.number().int().positive().default(64 * MIB),
  reasoningCache: z.strictObject({
    maxEntries: z.number().int().positive().default(1024),
    maxBytes: z.number().int().positive().default(16 * MIB),
    maxTurnBytes: z.number().int().positive().max(MIB).default(MIB),
  }).prefault({}),
}).transform(({ region, baseUrl, ...rest }, ctx) => {
  const profile = ZAI_REGION_TABLE[region];
  const resolved = baseUrl ?? profile.baseUrl;
  const host = /^https?:\/\/(\[[^\]]+\]|[^/:]+)(?::\d+)?(?:\/|$)/i.exec(resolved)?.[1];
  const url = parseCredentialUrl(resolved);
  if (!isRegionUrl(resolved, profile.apiHost) || (url !== undefined && isLoopbackHost(url.hostname) &&
      (host === undefined || !isLoopbackHost(host.toLowerCase())))) {
    ctx.addIssue({ code: "custom", path: ["baseUrl"], message: `use https://${profile.apiHost} (the ${region} region host) on the default port` });
  }
  return { ...rest, region, baseUrl: resolved };
});

const CursorAliasesSchema = AliasesSchema.refine(
  aliases => Object.entries(aliases).every(([alias, target]) => isCursorModelId(alias) && isCursorModelId(target)),
  { message: "use valid Cursor model IDs for alias keys and targets" },
);

const AbsoluteBinaryPathSchema = z.string().refine((path) => isAbsolute(path) && !path.includes("\0"), {
  message: "use an absolute binary path without a null byte",
}).optional();

const CursorProviderSchema = z.strictObject({
  enabled: z.boolean().optional(),
  aliases: CursorAliasesSchema,
  /** The route does not use this key. A config that has it still loads. */
  binaryPath: AbsoluteBinaryPathSchema,
  allowPaidModels: z.boolean().default(false),
  requestTimeoutMs: z.number().int().positive().max(2_147_483_647).default(600_000),
  streamIdleTimeoutMs: z.number().int().positive().max(2_147_483_647).default(300_000),
  maxRunOutputTokens: z.number().int().positive().default(32_000),
  maxConversationTokens: z.number().int().positive().default(2_000_000),
  toolCallWindowMs: z.number().int().positive().max(2_000).default(150),
  maxConversations: z.number().int().positive().default(32),
  conversationIdleMs: z.number().int().positive().max(2_147_483_647).default(14_400_000),
  maxConcurrentRuns: z.number().int().positive().default(4),
}).prefault({});

export const DEFAULT_ACP_HOLD_MS = 150_000;

const AgyProviderSchema = z.strictObject({
  enabled: z.boolean().optional(),
  binaryPath: AbsoluteBinaryPathSchema,
  startTimeoutMs: z.number().int().positive().max(120_000).default(30_000),
  requestTimeoutMs: z.number().int().positive().max(3_600_000).default(600_000),
  streamIdleTimeoutMs: z.number().int().positive().max(900_000).default(300_000),
  holdTimeoutMs: z.number().int().positive().max(170_000).default(DEFAULT_ACP_HOLD_MS),
  conversationIdleMs: z.number().int().positive().max(3_600_000).default(900_000),
  maxLiveProcesses: z.number().int().positive().max(16).default(4),
  maxActivePrompts: z.number().int().positive().max(16).default(4),
  maxConversations: z.number().int().positive().max(256).default(32),
  maxHeldCalls: z.number().int().positive().max(64).default(16),
  toolCallWindowMs: z.number().int().positive().max(2_000).default(150),
  maxPromptBytes: z.number().int().positive().max(16 * MIB).default(4 * MIB),
  maxRunOutputTokens: z.number().int().positive().max(128_000).default(32_000),
});

const DevinProviderSchema = AgyProviderSchema.extend({
  requestTimeoutMs: AgyProviderSchema.shape.requestTimeoutMs.default(DEVIN_DEFAULT_MESSAGE_MS),
  holdTimeoutMs: AgyProviderSchema.shape.holdTimeoutMs.default(DEVIN_DEFAULT_HOLD_MS),
  streamIdleTimeoutMs: z.number().int().positive().max(1_800_000).default(900_000),
  maxRunOutputTokens: AgyProviderSchema.shape.maxRunOutputTokens.default(128_000),
  aliases: AliasRecordSchema.default({}),
  termsNotice: z.string().min(1).max(200).optional(),
}).prefault({});

const GeminiProviderSchema = z.strictObject({
  enabled: z.boolean().optional(),
  baseUrl: CredentialUrlSchema.optional(),
  aliases: AliasesSchema,
  requestTimeoutMs: z.number().int().positive().max(2_147_483_647).default(600_000),
  streamIdleTimeoutMs: z.number().int().positive().max(2_147_483_647).default(300_000),
  signatureCache: z.strictObject({
    maxEntries: z.number().int().positive().default(1024),
    maxBytes: z.number().int().positive().default(16 * MIB),
  }).prefault({}),
});

const OllamaProviderSchema = z.strictObject({
  enabled: z.boolean().optional(),
  address: z.string().transform((raw, ctx) => {
    const parsed = parseOllamaAddress(raw);
    if (parsed.ok) return parsed.value;
    ctx.addIssue({ code: "custom", message: "expected a loopback IP literal and port" });
    return z.NEVER;
  }).prefault("127.0.0.1:11434"),
  requestTimeoutMs: z.number().int().positive().max(2_147_483_647).default(1_800_000),
  streamIdleTimeoutMs: z.number().int().positive().max(2_147_483_647).default(600_000),
  connectTimeoutMs: z.number().int().positive().max(2_147_483_647).default(1_000),
  startTimeoutMs: z.number().int().positive().max(120_000).default(30_000),
}).prefault({});

/**
 * Per-provider file schemas, keyed by ProviderId.
 *
 * `satisfies` against a mapped type over the closed union checks an object literal
 * in BOTH directions: a missing ProviderId key fails the constraint, and a key that
 * is not a ProviderId is an excess property. Adding a provider id without adding a
 * schema — or adding a schema under a misspelled id — is a compile error here.
 */
const PROVIDER_SCHEMAS = {
  codex: z.preprocess((raw) => injectKind(raw, "codex"), CodexProviderSchema).prefault({ kind: "codex" }),
  together: z.preprocess((raw) => injectKind(raw, "together"), TogetherProviderSchema).prefault({ kind: "together" }),
  kimi: z.preprocess((raw) => injectKind(raw, "kimi"), KimiProviderSchema).prefault({ kind: "kimi" }),
  gemini: GeminiProviderSchema.prefault({}),
  cursor: CursorProviderSchema,
  zai: ZaiProviderSchema.prefault({}),
  agy: AgyProviderSchema.prefault({}),
  ollama: OllamaProviderSchema,
  devin: DevinProviderSchema,
} satisfies { readonly [K in ProviderId]: z.ZodType };

const ProvidersSchema = z.object(PROVIDER_SCHEMAS).prefault({});

const LimitsSchema = z
  .strictObject({
    /**
     * Maximum request body bytes the relay buffers before the routing decision.
     *
     * Three consequences:
     *   1. Bodies at or below this size: fully buffered, JSON-parsed, routed by `model` field.
     *   2. Bodies above this size bound for Anthropic: streamed verbatim — the prefix is
     *      scanned for the `model` field, and the rest is piped to `api.anthropic.com`.
     *   3. Bodies above this size bound for a translated route (Codex): answered
     *      `413 request_too_large` — on that leg subswitch is the origin and cannot translate
     *      a body it cannot hold.
     */
    maxBufferedBodyBytes: z.number().int().positive().default(32 * 1024 * 1024),
    /** Interval between SSE ping frames sent to clients during long Codex streams. */
    pingIntervalMs: z.number().int().positive().default(15_000),
  })
  .prefault({});

const ClaudeAliasesSchema = AliasRecordSchema.refine(value =>
  Object.entries(value).every(([key, target]) => validClaudeAlias(key, target)),
{ message: "Claude aliases must target claude-* IDs and must not claim OpenAI model names" }).default({});

const CodexIngressSchema = z.preprocess(raw => ({ claude: isPlainObject(raw) ? ownValue(raw, "claude") : undefined }), z.object({
  claude: z.preprocess(raw => ({ aliases: isPlainObject(raw) ? ownValue(raw, "aliases") : undefined }), z.object({
    aliases: ClaudeAliasesSchema,
  })),
}));

const HintsSchema = z.strictObject({
  notEnabled: z.string()
    .refine(text => /^.{1,200}$/su.test(text), { message: "use 1 to 200 characters", abort: true })
    .refine(text => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(text), "contains a disallowed character")
    .regex(/^(?:[^{}]|\{id\})*$/u, "use only {id} as a brace form")
    .optional(),
}, { error: issue => issue.code === "unrecognized_keys" ? "unrecognized hint key" : undefined }).optional();

export const FileConfigSchema = z.strictObject({
  configVersion: z.literal(2).optional(),
  accessProfiles: AccessProfilesSchema,
  routes: RoutesSchema,
  modelRedirects: ModelRedirectsSchema,
  authFallbacks: AuthFallbacksSchema,
  hints: HintsSchema,
  port: z.number().int().min(1).max(65535).default(DEFAULT_PORT),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  anthropic: AnthropicSchema,
  providers: ProvidersSchema,
  limits: LimitsSchema,
  codexIngress: CodexIngressSchema,
});

/** Raw on-disk config shape — what FileConfigSchema.safeParse() produces. */
export type FileConfig = z.infer<typeof FileConfigSchema>;

function resolveFileRoutes(file: FileConfig, claudeAliases: Config["claudeAliases"]) {
  const errors: string[] = [];
  const usedClaudeAliases = new Set<string>();
  const codexOnlyRoutes: string[] = [];
  let hasMixedClients = false;
  if ((Object.keys(file.accessProfiles).length || Object.keys(file.routes).length) && file.configVersion !== 2)
    errors.push("explicit profiles/routes require configVersion: 2");
  const aliases = { codex: file.providers.codex.aliases, claude: claudeAliases };
  const resolveTarget = (target: RoutePolicy["primary"]) => {
    const provider = ownValue(file.accessProfiles, target.profile)?.provider;
    const names = provider === undefined ? undefined : aliases[provider];
    const model = ownValue(names, target.model);
    if (!model) return target;
    if (ownValue(names, model)) {
      errors.push("alias chains and cycles are forbidden in explicit routes");
      return target;
    }
    if (provider === "claude") usedClaudeAliases.add(target.model);
    return { ...target, model };
  };
  const routes: Record<string, RoutePolicy> = Object.fromEntries(Object.entries(file.routes).map(([name, route]) => {
    const clients = route.clients.filter(client => client === "claude-code");
    if (clients.length === 0) codexOnlyRoutes.push(name);
    else if (clients.length !== route.clients.length) hasMixedClients = true;
    return [name, { ...route, clients, primary: resolveTarget(route.primary), fallbacks: route.fallbacks.map(resolveTarget) }];
  }));
  errors.push(...validateExplicitConfig(file.accessProfiles, routes, isLoopbackHost));
  return { routes, errors, usedClaudeAliases, codexOnlyRoutes, hasMixedClients };
}

// ---------------------------------------------------------------------------
// Resolved Config interface (runtime shape)
// ---------------------------------------------------------------------------

/**
 * The Codex provider's resolved settings — the whole slice a Codex handler needs
 * and nothing more.
 *
 * Provider slices are heterogeneous by design: `oauthTokenUrl` is a detail of the
 * ChatGPT OAuth flow and must not be forced onto a provider that authenticates
 * with a static key or not at all.
 */
export interface CodexProviderConfig {
  readonly baseUrl: string;
  readonly oauthTokenUrl: string;
  /** Tilde-expanded at resolveConfig time. */
  readonly authFile: string;
  readonly userAgent: string;
  readonly aliases: Readonly<Record<string, string>>;
  readonly reasoningCache: {
    readonly maxEntries: number;
    readonly maxBytes: number;
  };
  readonly requestTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly maxSseEventBytes: number;
  readonly maxAggregateBytes: number;
  /**
   * Opt-in to a non-default host on `baseUrl` or `oauthTokenUrl`.
   * When false, `serve` refuses to start if either URL points at a foreign host.
   */
  readonly allowInsecureBaseUrl: boolean;
}

/** Provider id → that provider's resolved slice type. One entry per ProviderId. */
interface ProviderConfigShape {
  readonly codex: CodexProviderConfig;
  readonly together: TogetherProviderConfig;
  readonly kimi: KimiProviderConfig;
  readonly gemini: GeminiProviderConfig;
  readonly cursor: CursorProviderConfig;
  readonly zai: ZaiProviderConfig;
  readonly agy: Readonly<FileConfig["providers"]["agy"]> & { readonly optedIn: boolean };
  readonly ollama: OllamaProviderConfig;
  readonly devin: Readonly<FileConfig["providers"]["devin"]> & { readonly optedIn: boolean };
}

export type TogetherProviderConfig = Readonly<Omit<z.infer<typeof TogetherProviderSchema>, "kind">> & {
  readonly optedIn: boolean;
};

/**
 * The Kimi settings. `authFile` is tilde-expanded and checked at load. `optedIn` is true
 * only when a `providers.kimi` block is in the user configuration or in SUBSWITCH_CONFIG.
 */
export type KimiProviderConfig = Readonly<Omit<z.infer<typeof KimiProviderSchema>, "kind">> & {
  readonly optedIn: boolean;
};

export type GeminiProviderConfig = Readonly<Omit<z.infer<typeof GeminiProviderSchema>, "signatureCache">> & {
  readonly signatureCache: Readonly<z.infer<typeof GeminiProviderSchema>["signatureCache"]>;
  readonly optedIn: boolean;
};

export type OllamaProviderConfig = Readonly<z.infer<typeof OllamaProviderSchema>> & {
  readonly optedIn: boolean;
};

export type CursorProviderConfig = Readonly<z.infer<typeof CursorProviderSchema>> & {
  readonly optedIn: boolean;
};

export type ZaiProviderConfig = Readonly<z.infer<typeof ZaiProviderSchema>> & {
  readonly optedIn: boolean;
  readonly aliases: Readonly<Record<string, never>>;
};

/**
 * Resolved per-provider config, keyed by the closed ProviderId union.
 *
 * Mapped over ProviderId rather than written out, so adding an id to PROVIDER_IDS
 * without giving it a ProviderConfigShape entry is a compile error here, at
 * PROVIDER_SCHEMAS, at PROVIDER_RESOLVERS, and at resolveConfig.
 */
export type ProviderConfigs = { readonly [K in ProviderId]: ProviderConfigShape[K] };

/**
 * Resolved runtime config. Hand-written (NOT z.infer) so:
 *  - authFile is always tilde-expanded (resolveConfig applies expandHome).
 *  - the parse-time `kind` discriminant does not leak into the runtime shape.
 */
export interface Config {
  readonly configVersion?: 2;
  readonly accessProfiles?: Readonly<Record<string, AccessProfile>>;
  readonly routes?: Readonly<Record<string, RoutePolicy>>;
  readonly modelRedirects: Readonly<Record<string, ModelRedirectConfig>>;
  readonly authFallbacks: Readonly<Record<string, AuthFallbackConfig>>;
  /** Decoded authFallbacks keys in source byte order. */
  readonly authFallbackOrder: readonly string[];
  /** Project alias names that would change the provider of an existing route. Not a file key. */
  readonly rejectedProjectAliases?: readonly string[];
  /** Own keys of the raw Gemini block. Defaults do not count. Not a file key. */
  readonly ignoredGeminiKeys?: readonly string[];
  readonly hints?: Readonly<NonNullable<FileConfig["hints"]>>;
  readonly port: number;
  readonly logLevel: LogLevel;
  readonly claudeAliases: Readonly<Record<string, string>>;
  /**
   * The privileged default leg, not a peer provider: it has no model list, no auth
   * config of its own (the client's credential is forwarded verbatim, applies ADR-002),
   * there is exactly one, and it is always present. Folding it into `providers` for
   * symmetry would give it fields it does not have.
   */
  readonly anthropic: {
    readonly baseUrl: string;
    readonly connectTimeoutMs: number;
    readonly maxUpstreamSockets: number;
    /**
     * Opt-in to a non-default host on `anthropic.baseUrl`.
     * When false, `serve` refuses to start if the URL points at a foreign host.
     */
    readonly allowInsecureBaseUrl: boolean;
  };
  readonly providers: ProviderConfigs;
  readonly limits: {
    readonly maxBufferedBodyBytes: number;
    readonly pingIntervalMs: number;
  };
}

export type Limits = Config["limits"];

// ---------------------------------------------------------------------------
// Per-provider config accessor
// ---------------------------------------------------------------------------

/** Credential source and host policy. This data does not contain tokens. */
export type Credential =
  | {
      readonly kind: "oauth-file";
      /** Tilde-expanded credential file path. */
      readonly authFile: string;
      /** Shell command that obtains this provider's credential. */
      readonly loginCommand: string;
      readonly baseUrl: string;
      readonly defaultHost: string;
      readonly oauthTokenUrl: string;
      readonly defaultOauthHost: string;
      /** Opt-in to a non-default host on either credential-bearing URL. */
      readonly allowInsecureBaseUrl: boolean;
      /** True when the block has an allowInsecureBaseUrl key. A startup host error names the key only then. */
      readonly hostOptIn: boolean;
      /** Refuse a plain http credential URL that is not loopback. Startup fails on it. */
      readonly requireHttps: boolean;
    }
  | {
      readonly kind: "api-key";
      readonly baseUrl: string;
      readonly defaultHost: string;
      readonly allowInsecureBaseUrl: boolean;
      readonly keySpec: ApiKeySpec;
    }
  | {
      readonly kind: "plan-key";
      readonly baseUrl: string;
      readonly defaultHost: string;
      readonly keySpec: ApiKeySpec;
    }
  | {
      readonly kind: "cli-signin";
      readonly binaryPath?: string;
      readonly loginCommand: string;
    }
  | { readonly kind: "acp-cli"; readonly binaryPath?: string }
  | { readonly kind: "removed" }
  | { readonly kind: "local" };

/** Check the provider and credential together before a status check selects a reader. */
export const credentialKeyProvider = (id: ProviderId, credential: Credential) => {
  if (credential.kind === "api-key" || credential.kind === "plan-key") return keyProviderFor(id, credential.keySpec);
  if (PROVIDER_KEY_SPECS[id] !== NO_KEY) return err("spec_mismatch" as const);
  return ok(undefined);
};

type CredentialKind = Credential["kind"];

export type CredentialKindTable<R> = {
  [K in CredentialKind]: (credential: Extract<Credential, { kind: K }>) => R;
};

export const withCredential = <R>(credential: Credential, table: CredentialKindTable<R>): R => {
  switch (credential.kind) {
    case "oauth-file": return table["oauth-file"](credential);
    case "api-key": return table["api-key"](credential);
    case "plan-key": return table["plan-key"](credential);
    case "cli-signin": return table["cli-signin"](credential);
    case "acp-cli": return table["acp-cli"](credential);
    case "removed": return table.removed(credential);
    case "local": return table.local(credential);
    default: {
      const exhaustive: never = credential;
      return exhaustive;
    }
  }
};

export const PROVIDER_ADMISSION = {
  codex: "auto",
  together: "opt-in",
  kimi: "auto",
  gemini: "removed",
  cursor: "auto",
  zai: "opt-in",
  agy: "opt-in",
  ollama: "opt-in",
  devin: "explicit",
} as const satisfies Record<ProviderId, "auto" | "opt-in" | "explicit" | "removed">;

const PROVIDER_STATES = {
  configured: { kind: "configured", requestable: true },
  auto: { kind: "auto", requestable: true },
  off: { kind: "off", requestable: false },
  removed: { kind: "removed", requestable: false },
} as const;

export const isRemovedProvider = (id: ProviderId): boolean => PROVIDER_ADMISSION[id] === "removed";

/** Request eligibility does not imply a sign-in or enable startup probes. */
export const providerState = (id: ProviderId,
  { optedIn, enabled }: { readonly optedIn: boolean; readonly enabled?: boolean | undefined },
) => {
  if (isRemovedProvider(id)) return PROVIDER_STATES.removed;
  if (PROVIDER_ADMISSION[id] === "explicit") return enabled === true ? PROVIDER_STATES.configured : PROVIDER_STATES.off;
  if (enabled === false) return PROVIDER_STATES.off;
  if (optedIn) return PROVIDER_STATES.configured;
  return PROVIDER_ADMISSION[id] === "auto" ? PROVIDER_STATES.auto : PROVIDER_STATES.off;
};

/** Direct requests and credential probes have separate eligibility rules. */
export const directProviderState = (config: Config, id: ProviderId) =>
  id === "codex" ? PROVIDER_STATES.configured : providerState(id, config.providers[id]);

export const directRequestable = (config: Config, id: ProviderId): boolean => directProviderState(config, id).requestable;

/** The provider-neutral slice of config that doctor, health, and the CLI banner need. */
export type ProviderRuntimeConfig = Credential & {
  /** Human-facing name for CLI and JSON output (e.g. "Codex"). */
  readonly displayName: string;
  /**
   * False when a provider opts out or defers credential checks. Then doctor and health do not read
   * or stat the credential and do not probe the host.
   */
  readonly active: boolean;
};

export const codexCredentialFor = (
  provider: CodexProviderConfig, loginCommand = "codex login",
): Extract<Credential, { kind: "oauth-file" }> => ({
  kind: "oauth-file",
  authFile: provider.authFile,
  baseUrl: provider.baseUrl,
  loginCommand,
  defaultHost: "chatgpt.com",
  oauthTokenUrl: provider.oauthTokenUrl,
  defaultOauthHost: "auth.openai.com",
  allowInsecureBaseUrl: provider.allowInsecureBaseUrl,
  hostOptIn: true,
  requireHttps: false,
});

/**
 * Kimi has no host opt-in: each URL must be on its region's own host, over https. The
 * sign-in hint is plain `kimi login`, with the region flag only for mainland-cn.
 */
export const kimiCredentialFor = (provider: KimiProviderConfig): Extract<Credential, { kind: "oauth-file" }> => ({
  kind: "oauth-file",
  authFile: provider.authFile,
  loginCommand: provider.region === "mainland-cn" ? "kimi login --region mainland-cn" : "kimi login",
  baseUrl: provider.baseUrl,
  defaultHost: KIMI_REGION_TABLE[provider.region].apiHost,
  oauthTokenUrl: provider.oauthTokenUrl,
  defaultOauthHost: KIMI_REGION_TABLE[provider.region].oauthHost,
  allowInsecureBaseUrl: false,
  hostOptIn: false,
  requireHttps: true,
});

/**
 * Total map from ProviderId to its config slice.
 *
 * A Record over the closed ProviderId union — NOT a switch with a default arm.
 * Adding a ProviderId without adding an accessor here is a compile error, and
 * there is no unreachable fallback returning empty-string sentinels that callers
 * then have to guard against.
 */
const PROVIDER_CONFIG_ACCESSORS: Readonly<Record<ProviderId, (config: Config) => ProviderRuntimeConfig>> = {
  codex: (config) => ({
    displayName: "Codex",
    active: true,
    ...codexCredentialFor(config.providers.codex),
  }),
  together: ({ providers: { together } }) => ({
    displayName: "Together",
    active: true,
    kind: "api-key",
    baseUrl: together.baseUrl,
    defaultHost: TOGETHER_DEFAULT_HOST,
    allowInsecureBaseUrl: together.allowInsecureBaseUrl,
    keySpec: PROVIDER_KEY_SPECS.together,
  }),
  kimi: (config) => ({
    displayName: "Kimi",
    active: config.providers.kimi.optedIn,
    ...kimiCredentialFor(config.providers.kimi),
  }),
  gemini: () => ({ displayName: "Gemini", active: false, kind: "removed" }),
  cursor: ({ providers: { cursor } }) => ({
    displayName: "Grok Build SDK",
    active: cursor.optedIn,
    kind: "cli-signin",
    loginCommand: "subswitch login cursor",
    ...(cursor.binaryPath === undefined ? {} : { binaryPath: cursor.binaryPath }),
  }),
  zai: (config) => ({
    displayName: ZAI_DISPLAY_NAME,
    active: directRequestable(config, "zai"),
    kind: "plan-key",
    baseUrl: config.providers.zai.baseUrl,
    defaultHost: ZAI_REGION_TABLE[config.providers.zai.region].apiHost,
    keySpec: PROVIDER_KEY_SPECS.zai,
  }),
  agy: ({ providers: { agy } }) => ({
    displayName: "agy",
    active: providerState("agy", agy).kind === "configured",
    kind: "acp-cli",
    ...(agy.binaryPath === undefined ? {} : { binaryPath: agy.binaryPath }),
  }),
  ollama: (config) => ({ displayName: "Ollama", active: directRequestable(config, "ollama"), kind: "local" }),
  devin: ({ providers: { devin } }) => ({
    displayName: "Devin CLI",
    active: providerState("devin", devin).requestable,
    kind: "acp-cli",
    ...(devin.binaryPath === undefined ? {} : { binaryPath: devin.binaryPath }),
  }),
};

/**
 * Resolve the config slice for one provider.
 *
 * Single source of truth for "where does provider X keep its credentials and
 * base URL" — doctor, the health endpoint, the serve banner, and `models --json`
 * all read through here so they cannot drift apart.
 */
export const providerConfigFor = (config: Config, id: ProviderId): ProviderRuntimeConfig =>
  PROVIDER_CONFIG_ACCESSORS[id](config);

/**
 * Per-provider alias records, keyed by ProviderId — the shape buildRoutingTable and
 * the models/doctor row builders consume.
 *
 * The single place that answers "which providers contribute aliases, and from where".
 * The routing table and the displayed alias table must agree on that answer, so they
 * read the same function rather than each assembling the record at their call site.
 */
const collectProviderAliases = (
  read: (provider: Exclude<ProviderId, "agy" | "ollama">) => Readonly<Record<string, string>>,
): AliasesByProvider => ({
  codex: read("codex"),
  together: read("together"),
  kimi: read("kimi"),
  gemini: read("gemini"),
  cursor: read("cursor"),
  zai: read("zai"),
  agy: {},
  ollama: {},
  devin: read("devin"),
});

export const aliasesByProvider = (config: Config): AliasesByProvider =>
  collectProviderAliases(provider => config.providers[provider].aliases);

// ---------------------------------------------------------------------------
// Routing topology enumeration
// ---------------------------------------------------------------------------

/**
 * One routing destination that subswitch can forward requests to.
 *
 * Discriminated by `routing`:
 *   - "passthrough" — requests are forwarded verbatim (Anthropic leg; no auth file).
 *   - "registry"    — MODEL_REGISTRY controls routing; has a credential source.
 */
export type RoutingDestination =
  | {
      readonly routing: "passthrough";
      readonly id: "anthropic";
      readonly displayName: "Anthropic";
    }
  | {
      readonly routing: "registry";
      readonly id: ProviderId;
      readonly displayName: string;
      /** See ProviderRuntimeConfig.active. */
      readonly active: boolean;
      readonly credential: Credential;
    };

/**
 * All routing destinations in topology order: Anthropic (passthrough) first,
 * then each registered provider in PROVIDER_IDS order.
 *
 * Used by both `buildHealthBody` (server.ts) and `modelsJson` (cli.ts) so the
 * two surfaces cannot disagree on what "all routing destinations" means.
 * Before this helper, each site assembled its own providers list and they drifted:
 * health omitted Anthropic while models --json included it.  (ARCH-04)
 */
export const enumerateDestinations = (
  config: Config, resolveProvider: typeof providerConfigFor = providerConfigFor,
): readonly RoutingDestination[] => [
  { routing: "passthrough", id: "anthropic", displayName: "Anthropic" },
  ...PROVIDER_IDS.map((id): RoutingDestination => {
    const { displayName, active, ...credential } = resolveProvider(config, id);
    return { routing: "registry", id, displayName, active, credential };
  }),
];

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/**
 * Expand a leading `~` or `~/` to the user's home directory.
 * Exported for use in init.ts (collectPreconditionWarnings auth path).
 */
export const expandHome = (path: string): string =>
  path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

// ---------------------------------------------------------------------------
// Legacy shape detection
// ---------------------------------------------------------------------------

/**
 * A key that MOVED to a new dotted path — tell the operator where it went.
 * Rendered as: move `<path>` to `<to>`
 */
type LegacyKeyMove = { readonly kind: "moved"; readonly path: string; readonly to: string };

/**
 * A key that was REMOVED entirely — tell the operator why and which version.
 * Rendered as: delete `<path>` — <reason>
 */
type LegacyKeyRemoval = { readonly kind: "removed"; readonly path: string; readonly reason: string };

/** Discriminated union for an entry in the legacy-key detection table. */
export type LegacyKeyEntry = LegacyKeyMove | LegacyKeyRemoval;

/**
 * Render one legacy-key entry as a single operator instruction.
 *
 * Both gates that reject a legacy config — `loadConfig` and init's pre-write check
 * in init.ts — render through here, so the instruction a user gets from `subswitch
 * init` is byte-identical to the one `subswitch serve` gave them. The exhaustive
 * `never` arm makes a new `kind` a compile error instead of a silent fallthrough to
 * a "delete" instruction.
 */
export const renderLegacyKeyEntry = (entry: LegacyKeyEntry): string => {
  switch (entry.kind) {
    case "moved":
      return `move \`${entry.path}\` to \`${entry.to}\``;
    case "removed":
      return `delete \`${entry.path}\` — ${entry.reason}`;
    default: {
      // Exhaustive check — compiler enforces that all LegacyKeyEntry arms are handled.
      const _exhaustive: never = entry;
      void _exhaustive;
      return "";
    }
  }
};

/**
 * Keys that moved when the config was restructured to `providers.<id>.*`,
 * plus keys that were removed outright. Zod's default object behaviour STRIPS
 * unknown keys, so without this check a pre-restructure config parses
 * successfully and every setting in it is silently discarded — custom aliases
 * vanish, custom baseUrl/authFile/userAgent revert to defaults, and nothing is
 * reported.
 *
 * Silent reversion is the worst failure mode available here, so a legacy key is
 * a hard error naming its replacement (or removal reason) rather than a warning.
 */
const LEGACY_KEY_ENTRIES: readonly LegacyKeyEntry[] = [
  { kind: "moved", path: "codex", to: "providers.codex" },
  { kind: "moved", path: "reasoningCache", to: "providers.codex.reasoningCache" },
  { kind: "moved", path: "limits.connectTimeoutMs", to: "anthropic.connectTimeoutMs" },
  { kind: "moved", path: "limits.maxUpstreamSockets", to: "anthropic.maxUpstreamSockets" },
  { kind: "moved", path: "limits.streamIdleTimeoutMs", to: "providers.codex.streamIdleTimeoutMs" },
  { kind: "moved", path: "limits.requestTimeoutMs", to: "providers.codex.requestTimeoutMs" },
  { kind: "moved", path: "limits.maxSseEventBytes", to: "providers.codex.maxSseEventBytes" },
  // Removed in 0.3.0 — hard-error so an operator upgrading from 0.2.0 knows to delete them.
  // A row earns its place here only if a RELEASED config could carry the key; anything
  // else is caught by strict parsing with Zod's unrecognized-key message.
  { kind: "removed", path: "anthropic.streamIdleTimeoutMs", reason: "the relay does not bound the stream-idle phase on a connected client, removed in 0.3.0 (ADR-010)" },
  { kind: "removed", path: "limits.maxConcurrentRequests", reason: "the admission gate was removed in 0.3.0 (ADR-010)" },
  // Renamed in 0.4.0: the cap no longer applies to Anthropic-bound bodies (ADR-010) — it
  // now controls only how much the relay buffers for routing, and over-window Anthropic
  // traffic streams through rather than being rejected.
  { kind: "moved", path: "limits.maxBodyBytes", to: "limits.maxBufferedBodyBytes" },
  // Kept last: the message this table renders is quoted verbatim in the 0.2.0 changelog,
  // and codex.models is its closing clause.
  { kind: "removed", path: "codex.models", reason: "the routable set now comes from the built-in model registry (use providers.codex.aliases for custom names), removed in 0.2.0 (ADR-006)" },
];

/** Read a dotted path using own-property checks only (prototype-pollution safe). */
const hasOwnPath = (root: Record<string, unknown>, path: string): boolean => {
  let node: unknown = root;
  for (const segment of path.split(".")) {
    if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return false;
    node = node[segment];
  }
  return true;
};

/**
 * Detect keys from the pre-`providers.*` config layout, plus keys that were
 * removed entirely.
 *
 * Pure: no I/O. Returns the legacy paths present, in declaration order, each
 * tagged with its kind (moved or removed). Empty array means the config is
 * clean.
 */
export const detectLegacyConfigKeys = (raw: unknown): readonly LegacyKeyEntry[] => {
  if (!isPlainObject(raw)) return [];
  const found: LegacyKeyEntry[] = [];
  for (const entry of LEGACY_KEY_ENTRIES) {
    if (hasOwnPath(raw, entry.path)) found.push(entry);
  }
  return found;
};

/**
 * `providers.<id>` blocks whose id is not a ProviderId, in config-file key order.
 *
 * `ProvidersSchema` is a `z.object`, so it STRIPS a block written under an unknown
 * id: a typo (`providers.codexx`) or a block for a provider this build does not ship
 * parses clean and does absolutely nothing. That is the same silent-reversion failure
 * mode as the pre-`providers.*` layout — the operator's file looks configured and the
 * proxy ignores it — and a stripping schema can never report what it discarded, so the
 * check has to run on the RAW object before parsing. (avoids PF-010)
 *
 * Pure: no I/O. Own-property reads only, so a polluted prototype can neither forge a
 * match nor mask one.
 */
export const detectUnknownProviderKeys = (raw: unknown): readonly string[] => {
  if (!isPlainObject(raw)) return [];
  const providers = Object.hasOwn(raw, "providers") ? raw["providers"] : undefined;
  if (!isPlainObject(providers)) return [];
  const known = new Set<string>(PROVIDER_IDS);
  return Object.keys(providers).filter((key) => !known.has(key));
};

// ---------------------------------------------------------------------------
// resolveConfig — FileConfig → Config transformation
// ---------------------------------------------------------------------------

/**
 * File slice → resolved slice, one resolver per ProviderId.
 *
 * A Record over the closed union: a new ProviderId with no resolver is a compile
 * error, and the per-key signature correlates each file slice with its own resolved
 * slice, so a resolver cannot be wired to the wrong provider's shape.
 *
 * Each resolver builds its slice field-by-field rather than by spread, so
 * exactOptionalPropertyTypes stays honest and `Config` stays hand-written: a field
 * added to the schema but not to the resolver fails to compile instead of silently
 * riding along untransformed.
 *
 * `optedIn` is true for a provider in the configured state.
 */
const PROVIDER_RESOLVERS: {
  readonly [K in ProviderId]: (file: FileConfig["providers"][K], optedIn: boolean) => ProviderConfigShape[K];
} = {
  codex: (file) => ({
    baseUrl: file.baseUrl,
    oauthTokenUrl: file.oauthTokenUrl,
    authFile: expandHome(file.authFile),
    userAgent: file.userAgent,
    aliases: file.aliases,
    reasoningCache: file.reasoningCache,
    requestTimeoutMs: file.requestTimeoutMs,
    streamIdleTimeoutMs: file.streamIdleTimeoutMs,
    maxSseEventBytes: file.maxSseEventBytes,
    maxAggregateBytes: file.maxAggregateBytes,
    allowInsecureBaseUrl: file.allowInsecureBaseUrl,
  }),
  together: ({ kind: _kind, ...file }, optedIn) => ({ ...file, optedIn }),
  kimi: (file, optedIn) => ({
    ...(file.enabled === undefined ? {} : { enabled: file.enabled }),
    region: file.region,
    authFile: file.authFile,
    baseUrl: file.baseUrl,
    oauthTokenUrl: file.oauthTokenUrl,
    aliases: file.aliases,
    requestTimeoutMs: file.requestTimeoutMs,
    streamIdleTimeoutMs: file.streamIdleTimeoutMs,
    maxSseEventBytes: file.maxSseEventBytes,
    maxAggregateBytes: file.maxAggregateBytes,
    reasoningCache: file.reasoningCache,
    optedIn,
  }),
  gemini: (file, optedIn) => ({ ...file, optedIn }),
  cursor: (file, optedIn) => ({ ...file, optedIn }),
  zai: (file, optedIn) => ({ ...file, optedIn, aliases: {} }),
  agy: (file, optedIn) => ({ ...file, optedIn }),
  ollama: (file, optedIn) => ({ ...file, optedIn }),
  devin: (file, optedIn) => ({ ...file, optedIn }),
};

/**
 * Transform a parsed FileConfig into the runtime Config.
 *
 * Pure: no I/O. All effectful operations (file reads, env access) happen in loadConfig.
 *
 * Providers are constructed per key rather than by iterating PROVIDER_IDS: a loop
 * cannot preserve the key→slice-type correlation without a cast, and the cast is
 * exactly the completeness check PROVIDER_RESOLVERS exists to provide.
 * Expands tilde in authFile.
 *
 * `configuredProviders` comes from detectConfiguredProviders. A provider's `optedIn`
 * comes only from this set.
 */
const resolveConfig = (file: FileConfig, configuredProviders: ReadonlySet<ProviderId>,
  authFallbackOrder: readonly string[], claudeAliases: Config["claudeAliases"], routes: Record<string, RoutePolicy>): Config => ({
  ...(file.configVersion === 2 ? { configVersion: 2 as const, accessProfiles: file.accessProfiles, routes } : {}),
  modelRedirects: file.modelRedirects,
  authFallbacks: file.authFallbacks,
  authFallbackOrder,
  ...(file.hints === undefined ? {} : { hints: { ...file.hints } }),
  port: file.port,
  logLevel: file.logLevel,
  claudeAliases,
  anthropic: {
    baseUrl: file.anthropic.baseUrl,
    connectTimeoutMs: file.anthropic.connectTimeoutMs,
    maxUpstreamSockets: file.anthropic.maxUpstreamSockets,
    allowInsecureBaseUrl: file.anthropic.allowInsecureBaseUrl,
  },
  providers: {
    codex: PROVIDER_RESOLVERS.codex(file.providers.codex, configuredProviders.has("codex")),
    together: PROVIDER_RESOLVERS.together(file.providers.together, configuredProviders.has("together")),
    kimi: PROVIDER_RESOLVERS.kimi(file.providers.kimi, configuredProviders.has("kimi")),
    gemini: PROVIDER_RESOLVERS.gemini(file.providers.gemini, configuredProviders.has("gemini")),
    cursor: PROVIDER_RESOLVERS.cursor(file.providers.cursor, configuredProviders.has("cursor")),
    zai: PROVIDER_RESOLVERS.zai(file.providers.zai, configuredProviders.has("zai")),
    agy: PROVIDER_RESOLVERS.agy(file.providers.agy, configuredProviders.has("agy")),
    ollama: PROVIDER_RESOLVERS.ollama(file.providers.ollama, configuredProviders.has("ollama")),
    devin: PROVIDER_RESOLVERS.devin(file.providers.devin, configuredProviders.has("devin")),
  },
  limits: {
    maxBufferedBodyBytes: file.limits.maxBufferedBodyBytes,
    pingIntervalMs: file.limits.pingIntervalMs,
  },
});

// ---------------------------------------------------------------------------
// loadConfig — discovers, reads, parses, and resolves the config file
// ---------------------------------------------------------------------------

export const MAX_CONFIG_BYTES = MIB;

export type LoadConfigReason = "parse" | "schema" | "ollama_alias" | BoundedFileReadError["reason"];
export type LoadConfigError = Extract<ProxyError, { kind: "translate" }> & { readonly reason: LoadConfigReason };

export interface LoadConfigOptions {
  /** Explicit config file path. Takes precedence over SUBSWITCH_CONFIG and the implicit cwd default. */
  readonly configPath?: string;
  /** Optional text reader. Its UTF-8 byte length must not exceed MAX_CONFIG_BYTES. */
  readonly readFile?: (path: string) => string;
  /** Pair a custom reader with the same source check, or refuse Devin settings. */
  readonly checkDevinSource?: typeof checkDevinConfigSource;
  /** Injectable environment variable map. Defaults to `process.env`. Used by tests. */
  readonly env?: Record<string, string | undefined>;
  readonly globalConfigPath?: string | false;
  readonly homeDir?: string;
  readonly cwd?: string;
  /** When false, use only the user or explicit config port, then the built-in default. */
  readonly allowProjectPort?: boolean;
  /** Select only the user or explicit path, for commands that never write a project config. */
  readonly userOnly?: boolean;
}

/**
 * An XDG base folder: the value of an XDG variable when it is an absolute path, else
 * `fallback`. The XDG Base Directory spec says that a relative value is invalid and must
 * be ignored, and that an empty value means unset. A relative value would otherwise
 * resolve against the current folder. The caller reads the variable by its quoted name.
 */
export const xdgBaseDir = (value: string | undefined, fallback: string): string =>
  value !== undefined && isAbsolute(value) ? value : fallback;

/**
 * The user configuration path, under XDG_CONFIG_HOME when that is an absolute path (see
 * xdgBaseDir). Every reader of the user configuration path calls this function.
 */
export const userConfigPath = (env: Record<string, string | undefined> = process.env, homeDir = env["HOME"] ?? homedir()): string => {
  return join(xdgBaseDir(env["XDG_CONFIG_HOME"], join(homeDir, ".config")), "subswitch", "config.json");
};

export type ConfigCandidatePaths = readonly [primary: string] | readonly [primary: string, user: string];

type ConfigCandidates =
  | { readonly kind: "explicit" | "user"; readonly paths: readonly [string] }
  | { readonly kind: "project"; readonly paths: ConfigCandidatePaths };

/** Select the paths for both the start loader and the reload checks. */
export function resolveConfigCandidates(options: LoadConfigOptions = {}): ConfigCandidates {
  if (options.configPath !== undefined) return { kind: "explicit", paths: [options.configPath] };
  const env = options.env ?? process.env;
  const explicit = env["SUBSWITCH_CONFIG"];
  if (explicit !== undefined && explicit !== "") {
    return { kind: "explicit", paths: [expandHome(explicit)] };
  }
  const project = join(options.cwd ?? process.cwd(), "subswitch.config.json");
  if (options.userOnly) return { kind: "user", paths: [userConfigPath(env, options.homeDir)] };
  if (options.globalConfigPath === false) return { kind: "project", paths: [project] };
  const user = options.globalConfigPath ?? userConfigPath(env, options.homeDir);
  if (user === project) return { kind: "user", paths: [user] };
  return { kind: "project", paths: [project, user] };
}

/** Own properties only; arrays and scalars replace, nested configuration objects merge. */
export function mergeConfigObjects(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries([...new Set([...Object.keys(base), ...Object.keys(overlay)])].map(key => {
    const value = Object.hasOwn(overlay, key) ? overlay[key] : base[key];
    return [key, Object.hasOwn(overlay, key) && isPlainObject(base[key]) && isPlainObject(value) ? mergeConfigObjects(base[key], value) : value];
  }));
}

export interface LoadConfigResult {
  readonly ignoredCodexIngress?: readonly IgnoredCodexIngress[];
  readonly codexOnlyRoutes?: readonly string[];
  readonly hasMixedRouteClients?: true;
  /** Loaded source paths in precedence order (user defaults, then project). */
  readonly configPaths: readonly string[];
  readonly config: Config;
  readonly configPath: string;
  readonly fileFound: boolean;
  /**
   * Providers with an enabled `providers.<id>` block in the user config.
   *
   * Zod fills every provider's defaults, so the resolved `Config` cannot answer
   * "did the user ask for this provider?" — but doctor's severity rules depend on
   * it. A provider the user never configured must stay informational rather than
   * failing the exit code. (avoids PF-006)
   */
  readonly configuredProviders: ReadonlySet<ProviderId>;
}

/** Inspect raw own properties once. Defaults count neither as user intent nor as ignored keys. */
const detectConfiguredProviders = (raw: unknown, file: FileConfig) => {
  const providers = isPlainObject(raw) ? ownObject(raw, "providers") : undefined;
  const configuredProviders = new Set<ProviderId>();
  let ignoredGeminiKeys: readonly string[] = [];
  for (const id of PROVIDER_IDS) {
    const block = ownObject(providers, id);
    if (block === undefined) continue;
    if (id === "gemini") ignoredGeminiKeys = Object.keys(block);
    const settings = file.providers[id];
    const enabled = "enabled" in settings ? settings.enabled : undefined;
    if (providerState(id, { optedIn: true, enabled }).kind === "configured") configuredProviders.add(id);
  }
  return { configuredProviders, ignoredGeminiKeys };
};

/**
 * Dotted keys that a project `subswitch.config.json` can not set: explicit profiles
 * and routes, model redirects, auth fallbacks, hints, the whole Together block (it selects a paid key and its host),
 * the whole Kimi block (its presence turns on a sign-in route, and it selects the region, the
 * credential file and the hosts), the whole Cursor and Ollama blocks, the legacy Gemini block,
 * every sign-in address, every key that selects a credential file or folder, and every
 * `allowInsecureBaseUrl` opt-in. Only the user configuration or a
 * file selected with SUBSWITCH_CONFIG sets them, so a file in the current folder can
 * not redirect Claude Code traffic, change a provider address, or select a credential.
 *
 * Matched with `hasOwnPath`, so an inherited key can not forge or hide a match.
 * Each provider must declare whether a project can set any part of its block.
 */
const PROJECT_WHOLE_BLOCK = {
  codex: false,
  together: true,
  kimi: true,
  gemini: true,
  cursor: true,
  zai: true,
  agy: true,
  ollama: true,
  devin: true,
} as const satisfies { readonly [K in ProviderId]: boolean };

const PROJECT_REFUSED_KEYS: readonly string[] = [
  "accessProfiles",
  "routes",
  "modelRedirects",
  "authFallbacks",
  "hints",
  ...PROVIDER_IDS.filter(id => PROJECT_WHOLE_BLOCK[id]).map(id => `providers.${id}`),
  "anthropic.baseUrl",
  "anthropic.allowInsecureBaseUrl",
  ...PROVIDER_IDS.flatMap(id => [
    `providers.${id}.baseUrl`,
    `providers.${id}.oauthTokenUrl`,
    `providers.${id}.authFile`,
    `providers.${id}.allowInsecureBaseUrl`,
  ]),
  "codexIngress.subscriptionBaseUrl",
  "codexIngress.apiBaseUrl",
  "codexIngress.allowInsecureBaseUrl",
  "codexIngress.claude.baseUrl",
  "codexIngress.claude.oauthTokenUrl",
  "codexIngress.claude.authFile",
  "codexIngress.claude.configDir",
  "codexIngress.claude.allowInsecureBaseUrl",
];

const ownObject = (record: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined => {
  const value = ownValue(record, key);
  return isPlainObject(value) ? value : undefined;
};

function validProjectCodexIngress(project: Record<string, unknown>): boolean {
  if (!Object.hasOwn(project, "codexIngress")) return true;
  const ingress = ownObject(project, "codexIngress");
  if (ingress === undefined || Object.keys(ingress).some(key =>
    !["enabled", "connectTimeoutMs", "maxUpstreamSockets", "claude"].includes(key))) return false;
  if (!Object.hasOwn(ingress, "claude")) return true;
  const claude = ownObject(ingress, "claude");
  if (claude === undefined || Object.keys(claude).some(key =>
    !["enabled", "aliases", "requestTimeoutMs", "streamIdleTimeoutMs", "maxSseEventBytes", "maxAggregateBytes", "reasoningCache"].includes(key))) return false;
  const cache = ownObject(claude, "reasoningCache");
  return cache === undefined || Object.keys(cache).every(key => key === "maxEntries" || key === "maxBytes");
}

const earlierCodexEndpoints = [
  ["subscriptionBaseUrl", "https://chatgpt.com/backend-api/codex"],
  ["apiBaseUrl", "https://api.openai.com/v1"],
] as const;

type ConfigSource = { readonly path: string; readonly raw: unknown };
interface IgnoredCodexIngress {
  readonly path: string;
  readonly earlierAddressKeys: readonly (typeof earlierCodexEndpoints)[number][0][];
  readonly usesClaudeAlias: boolean;
  readonly hasOtherSettings: boolean;
}

function ignoredCodexIngress(sources: readonly ConfigSource[], usedAliases: ReadonlySet<string>): IgnoredCodexIngress[] {
  const remaining = new Set(usedAliases);
  return sources.slice().reverse().flatMap(({ path, raw }) => {
    if (!isPlainObject(raw) || !Object.hasOwn(raw, "codexIngress")) return [];
    const ingress = ownObject(raw, "codexIngress");
    const claude = ownObject(ingress, "claude");
    const aliases = ownObject(claude, "aliases");
    let usesClaudeAlias = false;
    if (aliases !== undefined) {
      for (const alias of Object.keys(aliases)) {
        if (remaining.delete(alias)) usesClaudeAlias = true;
      }
    }
    const earlierAddressKeys = earlierCodexEndpoints.flatMap(([key, standard]) => {
      const address = ownValue(ingress, key);
      return typeof address === "string" && address !== "" && address !== standard ? [key] : [];
    });
    const hasOtherSettings = Object.keys(ingress ?? {}).some(key => key !== "claude")
      || Object.keys(claude ?? {}).some(key => key !== "aliases");
    return [{ path, usesClaudeAlias, earlierAddressKeys, hasOtherSettings }];
  }).reverse();
}

/** Check each source before project filtering or an overlay can hide an invalid alias. */
function ollamaConfigAliasError(raw: unknown, path: string): LoadConfigError | undefined {
  if (!isPlainObject(raw)) return undefined;
  const providers = ownObject(raw, "providers");
  const blocks = [
    ...PROVIDER_IDS.map(id => ({ label: `providers.${id}`, value: ownObject(providers, id) })),
    { label: "codexIngress.claude", value: ownObject(ownObject(raw, "codexIngress"), "claude") },
  ];
  for (const { label, value } of blocks) {
    const aliases = ownObject(value, "aliases");
    if (aliases === undefined) continue;
    for (const [alias, target] of Object.entries(aliases)) {
      const message = ollamaAliasIssue(alias, target);
      if (message !== undefined) return { kind: "translate", reason: "ollama_alias",
        message: `invalid config at ${path}: ${label}.aliases ${JSON.stringify(alias.slice(0, 200))}. ${message} If a relay is already running, its config did not change.` };
    }
  }
  return undefined;
}

function devinSourceError(path: string, project: boolean, options: LoadConfigOptions): LoadConfigError | undefined {
  const check = options.checkDevinSource ?? (options.readFile === undefined || project ? checkDevinConfigSource : undefined);
  const failed = () => devinConfigSourceRefusal(path, "Subswitch could not check the config source");
  try {
    const result = check?.(path, project);
    if (result?.ok && !project) return undefined;
    return { kind: "translate", reason: "schema", message: result === undefined || result.ok ? failed() : result.error };
  } catch {
    return { kind: "translate", reason: "schema", message: failed() };
  }
}

function validUserAliases(raw: unknown): Readonly<Record<string, string>> {
  const parsed = AliasesSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  if (!isPlainObject(raw)) return {};
  // Keep each valid user declaration even if another entry fails the full schema.
  return Object.fromEntries(Object.entries(raw).flatMap(([key, value]) => {
    const entry = AliasesSchema.safeParse({ [key]: value });
    return entry.success ? Object.entries(entry.data) : [];
  }));
}

/**
 * Accept a project alias with a new name for any provider target, and a same-provider
 * override of an existing route (user alias, built-in name or exact ID).
 * Refuse a declaration that would change the provider of its name or its target name.
 */
function filterProjectAliases(user: Record<string, unknown>, project: Record<string, unknown>) {
  const providers = ownObject(project, "providers");
  const codex = ownObject(providers, "codex");
  // The project key policy already refuses every other Claude Code destination block.
  const candidate = AliasesSchema.safeParse(ownValue(codex, "aliases"));
  if (!candidate.success) return { project, rejected: [] };
  const entries = Object.entries(candidate.data);
  if (entries.length === 0) return { project, rejected: [] };

  const userProviders = ownObject(user, "providers");
  const trusted = collectProviderAliases(provider => validUserAliases(ownValue(ownObject(userProviders, provider), "aliases")));
  const tableWith = (aliases: Readonly<Record<string, string>>) =>
    buildRoutingTable(MODEL_REGISTRY, { ...trusted, codex: { ...trusted.codex, ...aliases } }, { cursorFamilies: true }).table;
  const before = tableWith({});
  const after = tableWith(candidate.data);
  const forms = (name: string) => [name, ...PROVIDER_IDS.map(id => `${id}:${name}`)];
  // Compare the declared provider: an exact ID keeps priority over an alias of the same name.
  const changesProvider = (alias: string) => {
    const previous = resolveModel(before, alias);
    if (previous.kind === "ambiguous") return true;
    return previous.kind === "resolved" && after.byAlias.get(alias)?.provider !== previous.target.provider;
  };
  // A declaration can also add or remove a route for its target ID or for the target it replaces.
  const preservesRoutes = (table: typeof before, [alias, target]: [string, string]) => {
    const previousTarget = ownValue(trusted.codex, alias);
    const names = typeof previousTarget === "string" ? [alias, target, previousTarget] : [alias, target];
    return names.flatMap(forms).every(name => {
      const previous = resolveModel(before, name);
      if (previous.kind !== "resolved") return true;
      const next = resolveModel(table, name);
      return next.kind === "resolved" && next.target.provider === previous.target.provider;
    });
  };
  const rejected = entries.filter(entry => changesProvider(entry[0]) || !preservesRoutes(after, entry)).map(([alias]) => alias);
  if (rejected.length === 0) return { project, rejected };

  const blocked = new Set(rejected);
  const kept = entries.filter(([alias]) => !blocked.has(alias));
  const aliases = Object.fromEntries(kept);
  const withAliases = (accepted: Readonly<Record<string, string>>) =>
    ({ ...project, providers: { ...providers, codex: { ...codex, aliases: accepted } } });
  // A refused declaration might have kept another alias's prior target routable.
  // Check the final table before accepting the remaining declarations.
  if (kept.length > 0) {
    const final = tableWith(aliases);
    if (!kept.every(entry => preservesRoutes(final, entry))) {
      return { project: withAliases({}), rejected: Object.keys(candidate.data) };
    }
  }
  return { project: withAliases(aliases), rejected };
}

function readConfigText(path: string, readFile: LoadConfigOptions["readFile"]): Result<string | undefined, BoundedFileReadError> {
  if (readFile === undefined) {
    const file = readBoundedRegularFile(path, MAX_CONFIG_BYTES);
    return file.ok ? ok(file.value?.toString("utf8")) : file;
  }
  try {
    const text = readFile(path);
    return Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES
      ? err({ reason: "size", message: `file exceeds ${MAX_CONFIG_BYTES} bytes` })
      : ok(text);
  } catch (cause) {
    return isEnoent(cause) ? ok(undefined) : err({ reason: "read", message: String(cause) });
  }
}

const readAuthFallbackOrder = (text: string | undefined, fallbacks: Config["authFallbacks"]): Result<readonly string[], string> => {
  const mismatch = "authFallbacks source keys do not match the parsed table";
  const remaining = new Set(Object.keys(fallbacks));
  if (text === undefined) return remaining.size === 0 ? ok([]) : err(mismatch);
  const bytes = Buffer.from(text);
  const root = objectMembers(bytes, 0);
  if (!root.ok) return err(mismatch);
  // Match JSON.parse's last value for a repeated top-level field.
  const table = root.value.findLast(({ key }) => key === "authFallbacks");
  if (table === undefined) return err(mismatch);
  const members = objectMembers(bytes, table.value.start);
  if (!members.ok) return err(mismatch);

  const order: string[] = [];
  for (const { key } of members.value) {
    if (!remaining.delete(key)) {
      return err(Object.hasOwn(fallbacks, key) ? "authFallbacks has a repeated source key" : mismatch);
    }
    order.push(key);
  }
  return remaining.size === 0 ? ok(order) : err(mismatch);
};

export const explicitAliasConflicts = (config: Config): string[] => Object.keys(config.routes ?? {})
  .filter(name => Object.hasOwn(config.providers.codex.aliases, name) || Object.hasOwn(config.claudeAliases, name))
  .map(name => `${name}: conflicting legacy/explicit declaration; remove the legacy alias to migrate`);

export const routingNameCollisions = (config: Config): readonly string[] => {
  const errors = explicitAliasConflicts(config);
  const sources = Object.keys(config.modelRedirects);
  if (sources.length === 0) return errors;
  const { table } = buildRoutingTable(MODEL_REGISTRY, aliasesByProvider(config), { cursorFamilies: true });
  for (const source of sources) {
    const path = `modelRedirects.${source}`;
    const resolution = resolveModel(table, source);
    if (resolution.kind !== "unresolved") {
      const name = resolution.kind === "resolved"
        ? `${resolution.target.provider}:${displayModelName(resolution.target.id)}`
        : source;
      errors.push(`${path}: source collides with routing name ${name}`);
    }
    if (Object.hasOwn(config.claudeAliases, source))
      errors.push(`${path}: source is also a Claude ingress alias (codexIngress.claude.aliases.${source})`);
    if (config.routes !== undefined && Object.hasOwn(config.routes, source))
      errors.push(`${path}: source is also a routes key (routes.${source})`);
  }
  return errors;
};

/** A refused source is a configuration error. The relay ignores a row with an ignored source. */
const AUTH_FALLBACK_SOURCE: CredentialKindTable<"allowed" | "refused" | "ignored"> = {
  "oauth-file": () => "allowed",
  "api-key": () => "allowed",
  "plan-key": () => "refused",
  removed: () => "refused",
  "cli-signin": () => "allowed",
  "acp-cli": () => "refused",
  local: () => "ignored",
};

export const authFallbackSource = (config: Config, id: ProviderId) =>
  withCredential(providerConfigFor(config, id), AUTH_FALLBACK_SOURCE);

export const authFallbackSourceAllowed = (config: Config, id: ProviderId): boolean =>
  authFallbackSource(config, id) === "allowed";

export const authFallbackSourceErrors = (config: Config): readonly string[] => {
  if (config.authFallbackOrder.length === 0) return [];
  const { table } = buildRoutingTable(MODEL_REGISTRY, aliasesByProvider(config), { cursorFamilies: true });
  return config.authFallbackOrder.flatMap((name, index) => {
    const resolution = resolveModel(table, name);
    const provider = resolution.kind === "resolved" ? resolution.target.provider
      : resolution.kind === "invalid_qualified" ? resolution.provider : undefined;
    return provider !== undefined && !isRemovedProvider(provider) && authFallbackSource(config, provider) === "refused"
      ? [`authFallbacks entry ${index + 1}: this source can not be an auth fallback source`] : [];
  });
};

/**
 * Load subswitch.config.json (all fields optional) merged over defaults.
 *
 * Path precedence (highest to lowest):
 *   1. explicit `configPath` option
 *   2. `SUBSWITCH_CONFIG` env var (tilde-expanded)
 *   3. implicit user config merged under `<cwd>/subswitch.config.json` (permitted project fields win)
 *
 * Keys in PROJECT_REFUSED_KEYS require a user or explicit config.
 * Project files that declare any of these keys fail before the
 * merge, even for empty values.
 * With allowProjectPort false, the project port does not participate in the merge.
 * Only implicit user/project files silently fall back to defaults on ENOENT.
 * Explicit config selection bypasses the user/project merge.
 * An explicitly-requested path (option or SUBSWITCH_CONFIG) that is missing is an error.
 */
export const loadConfig = (options: LoadConfigOptions = {}): Result<LoadConfigResult, LoadConfigError> => {
  const loaded = loadConfigCandidate(options);
  if (!loaded.ok) return loaded;
  const { config, configPaths, configPath } = loaded.value;
  const collisions = [...routingNameCollisions(config), ...authFallbackSourceErrors(config)];
  return collisions.length === 0 ? loaded : err({
    kind: "translate",
    reason: "schema",
    message: `invalid config: ${collisions.join("; ")} (sources: ${configPaths.join(" + ") || configPath})`,
  });
};

/** Parse a reload candidate. Check route names after the host checks and the restart-only overlay. */
export const loadConfigCandidate = (options: LoadConfigOptions = {}): Result<LoadConfigResult, LoadConfigError> => {
  const env = options.env ?? process.env;

  const { kind, paths: [resolvedPath, globalPath] } = resolveConfigCandidates(options);
  const isProject = kind === "project";

  const file = readConfigText(resolvedPath, options.readFile);
  if (!file.ok) {
    return err({ kind: "translate", reason: file.error.reason, message: `failed to read config at ${resolvedPath}: ${file.error.message}` });
  }
  const fileFound = file.value !== undefined;
  if (!fileFound && kind === "explicit") {
    return err({ kind: "translate", reason: "read", message: `config file not found at ${resolvedPath}` });
  }

  let raw: unknown = {};
  if (file.value !== undefined) {
    try {
      raw = JSON.parse(file.value);
    } catch {
      return err({
        kind: "translate",
        reason: "parse",
        message: `malformed JSON in ${resolvedPath} — fix or delete the file`,
      });
    }
  }

  if (!isProject && isPlainObject(raw) && hasOwnPath(raw, DEVIN_CONFIG_KEY)) {
    const sourceError = devinSourceError(resolvedPath, false, options);
    if (sourceError !== undefined) return err(sourceError);
  }

  const project = isProject && isPlainObject(raw) ? raw : undefined;
  const matched = project === undefined ? [] : PROJECT_REFUSED_KEYS.filter(path => hasOwnPath(project, path));
  // Name only the outermost refused key: a whole-block key covers its own sub-keys.
  const forbidden = matched.filter(path => !matched.some(outer => path.startsWith(`${outer}.`)));
  const projectError = `${forbidden.join(", ")} not allowed in project configuration at ${resolvedPath}.`;
  if (forbidden.includes(DEVIN_CONFIG_KEY)) {
    const sourceError = devinSourceError(resolvedPath, true, options);
    if (sourceError !== undefined) return err(forbidden.length === 1 ? sourceError : {
      ...sourceError, message: `${projectError} ${sourceError.message}`,
    });
  }

  const aliasError = ollamaConfigAliasError(raw, resolvedPath);
  if (aliasError !== undefined) return err(aliasError);
  if (forbidden.length > 0) {
    return err({
      kind: "translate",
      reason: "schema",
      message: `${projectError} Put these keys in the user configuration at ${globalPath ?? userConfigPath(env, options.homeDir)} ` +
        `or select a file with SUBSWITCH_CONFIG.`,
    });
  }
  if (project !== undefined && !validProjectCodexIngress(project)) return err({
    kind: "translate", reason: "schema", message: `invalid codexIngress block in project configuration at ${resolvedPath}`,
  });

  const sources: ConfigSource[] = fileFound ? [{ path: resolvedPath, raw }] : [];
  if (isProject && options.allowProjectPort === false && isPlainObject(raw)) {
    raw = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "port"));
  }
  let loadedGlobal: string | undefined;
  let user: Record<string, unknown> = {};
  let rejectedProjectAliases: readonly string[] = [];
  let authFallbackText = isProject ? undefined : file.value;
  if (globalPath !== undefined) {
    const globalFile = readConfigText(globalPath, options.readFile);
    if (!globalFile.ok) {
      return err({ kind: "translate", reason: globalFile.error.reason, message: `cannot read user configuration at ${globalPath}` });
    }
    if (globalFile.value !== undefined) {
      let global: unknown;
      try { global = JSON.parse(globalFile.value); }
      catch { return err({ kind: "translate", reason: "parse", message: `malformed JSON in ${globalPath} — fix or delete the file` }); }
      if (!isPlainObject(global)) return err({ kind: "translate", reason: "parse", message: `configuration at ${globalPath} must be a JSON object` });
      if (hasOwnPath(global, DEVIN_CONFIG_KEY)) {
        const sourceError = devinSourceError(globalPath, false, options);
        if (sourceError !== undefined) return err(sourceError);
      }
      const userAliasError = ollamaConfigAliasError(global, globalPath);
      if (userAliasError !== undefined) return err(userAliasError);
      sources.unshift({ path: globalPath, raw: global });
      user = global;
      loadedGlobal = globalPath;
      authFallbackText = globalFile.value;
    }
  }
  if (isProject && isPlainObject(raw)) {
    const filtered = filterProjectAliases(user, raw);
    rejectedProjectAliases = filtered.rejected;
    raw = loadedGlobal === undefined ? filtered.project : mergeConfigObjects(user, filtered.project);
  }

  for (const source of sources) {
    // Reject legacy layouts before Zod can strip their keys and use defaults.
    const legacy = detectLegacyConfigKeys(source.raw);
    if (legacy.length > 0) {
      return err({
        kind: "translate",
        reason: "schema",
        message:
          `unsupported config keys in ${source.path} — ` +
          legacy.map(renderLegacyKeyEntry).join("; ") +
          `. Edit the file to match subswitch.config.example.json, or delete it to run on defaults.`,
      });
    }

    // Zod also strips unknown provider names.
    const unknownProviders = detectUnknownProviderKeys(source.raw);
    if (unknownProviders.length > 0) {
      return err({
        kind: "translate",
        reason: "schema",
        message:
          `unknown provider block(s) in ${source.path}: ` +
          unknownProviders.map((key) => `\`providers.${key}\``).join(", ") +
          `. Known providers: ${PROVIDER_IDS.join(", ")}. ` +
          `An unrecognised provider block is ignored entirely, so leaving it in place would silently change nothing.`,
      });
    }
  }

  // Validate against FileConfigSchema and resolve to runtime Config.
  const parsed = FileConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return err({
      kind: "translate",
      reason: "schema",
      message: `invalid config: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")} (sources: ${sources.map(source => source.path).join(" + ") || resolvedPath})`,
    });
  }

  const claudeAliases = parsed.data.codexIngress.claude.aliases;
  const { routes, errors, usedClaudeAliases, codexOnlyRoutes, hasMixedClients } = resolveFileRoutes(parsed.data, claudeAliases);
  if (errors.length > 0) return err({
    kind: "translate",
    reason: "schema",
    message: `invalid config: ${errors.join("; ")} (sources: ${sources.map(source => source.path).join(" + ") || resolvedPath})`,
  });
  const ignoredIngress = ignoredCodexIngress(sources, usedClaudeAliases);

  const hasAuthFallbacks = isPlainObject(raw) && Object.hasOwn(raw, "authFallbacks");
  const order = readAuthFallbackOrder(hasAuthFallbacks ? authFallbackText : undefined, parsed.data.authFallbacks);
  if (!order.ok) return err({ kind: "translate", reason: "schema", message: order.error });

  const { configuredProviders, ignoredGeminiKeys } = detectConfiguredProviders(raw, parsed.data);
  const config = resolveConfig(parsed.data, configuredProviders, order.value, claudeAliases, routes);
  return ok({
    config: {
      ...config,
      ...(rejectedProjectAliases.length === 0 ? {} : { rejectedProjectAliases }),
      ...(ignoredGeminiKeys.length === 0 ? {} : { ignoredGeminiKeys }),
    },
    ...(ignoredIngress.length === 0 ? {} : { ignoredCodexIngress: ignoredIngress }),
    ...(codexOnlyRoutes.length === 0 ? {} : { codexOnlyRoutes }),
    ...(hasMixedClients ? { hasMixedRouteClients: true } : {}),
    configPaths: sources.map(source => source.path),
    configPath: !fileFound && loadedGlobal ? loadedGlobal : resolvedPath,
    fileFound: fileFound || loadedGlobal !== undefined,
    configuredProviders,
  });
};

export const logLevelOf = (config: Config): LogLevel => config.logLevel;
