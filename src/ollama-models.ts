import { z } from "zod";
import { ollamaList } from "./ollama-list.js";
import { isPlainObject } from "./plain-object.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";

const [FLOOR_MAJOR, FLOOR_MINOR, FLOOR_PATCH] = [0, 40, 23];
export const OLLAMA_VERSION_FLOOR = `${FLOOR_MAJOR}.${FLOOR_MINOR}.${FLOOR_PATCH}`;

const VERSION = /^([0-9]{1,4})\.([0-9]{1,4})\.([0-9]{1,4})(-rc[0-9]{1,3})?$/;
const MAX_VERSION_LENGTH = "9999.9999.9999-rc999".length;
const MAX_ID_LENGTH = 128;
const MIN_CONTEXT = 32_768;
const MAX_CONTEXT = 65_536;
const CONTEXT_STEP = 256;

// types/model/name.go:104-132. Namespace, model and tag each have an 80-byte limit.
// The total bound also caps the optional host. No part may contain a port.
const MODEL_ID = /^(?:(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)?[A-Za-z0-9_][A-Za-z0-9_-]{0,79}\/)?[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,79})?$/;

// Ollama v0.40.25 manifest/paths.go:19,323-342; server/model_resolver.go:102-153.
const DIGEST_REFERENCE = /^(?:(?:mlx|ggml|llamacpp):)?(?:sha256[:-])?[0-9a-f]{12,64}$/i;

const text = z.string();
const optionalText = text.optional();
const texts = ollamaList(text);
const strictList = { checkUnknownKeys: true } as const;
const integer = z.number().refine(Number.isInteger);
const optionalInt = integer.optional();
const timestamp = z.iso.datetime({ offset: true });
const jsonObject = z.custom<Record<string, unknown>>(isPlainObject);

// Ollama v0.40.25 server/routes.go:2453; read this shape before selecting a tag.
export const ollamaVersionReplySchema = z.strictObject({ version: text });
// api/types.go:1037-1039; read only the envelope before checking the row count.
export const ollamaTagsReplySchema = z.strictObject({ models: z.custom<unknown[]>(Array.isArray) });
// manifest/manifest.go:1479-1491; server/model_list.go:82-112,190.
export const ollamaTagsDigestSchema = text.regex(/^[0-9a-f]{64}$/);

// api/types.go:1190-1203. Go does not omit a value struct; a nil families slice is null.
const details = z.strictObject({
  parent_model: text, format: text, family: text, families: texts.nullable(), parameter_size: text,
  quantization_level: text, context_length: optionalInt, embedding_length: optionalInt, runner: optionalText,
});
// server/routes.go:227-240. This set applies to tags, not to the show details.
const tagsRunner = z.enum(["mlx", "ggml", "llamacpp"]);
export type OllamaExplicitRunner = z.infer<typeof tagsRunner>;
const remoteKeys = { remote_model: optionalText, remote_host: optionalText } as const;

// api/types.go:1078-1088.
const tagsRow = z.strictObject({
  name: text, model: text, ...remoteKeys, modified_at: timestamp, size: integer,
  digest: ollamaTagsDigestSchema, details, capabilities: texts.optional(),
});

// api/types.go:946-982; routes.go:1978 sets only role and content in saved messages.
const showReply = z.strictObject({
  license: optionalText, licenses: texts.optional(), modelfile: optionalText, parameters: optionalText,
  template: optionalText, system: optionalText, renderer: optionalText, parser: optionalText,
  template_source: optionalText, details,
  messages: ollamaList(z.strictObject({ role: text, content: text }), strictList).optional(), ...remoteKeys,
  model_info: jsonObject, projector_info: jsonObject.optional(),
  tensors: ollamaList(z.strictObject({ name: text, type: text, shape: ollamaList(integer.refine((n) => n >= 0)) }),
    { ...strictList, limit: 8192 }).optional(),
  capabilities: texts.optional(),
  // types/model/thinking.go:11-38. Default can be null, but its key is required.
  thinking: z.strictObject({
    values: ollamaList(z.union([z.boolean(), text.min(1)])), default: z.unknown().refine((value) => value !== undefined),
  }).optional(),
  voices: texts.optional(),
  manifests: ollamaList(z.strictObject({ digest: optionalText, runner: optionalText, format: optionalText,
    selected: z.boolean().optional() }), strictList).optional(),
  modified_at: timestamp, requires: optionalText, serving_context_length: optionalInt,
});
export type OllamaShowReply = z.infer<typeof showReply>;

// api/types.go:206-216,230-239,655-694,702-710; llm/server.go:284-293.
const tokenCount = z.int().nonnegative().optional();
const tokenLogprob = z.strictObject({ token: text, logprob: z.number(), bytes: ollamaList(integer).optional() });
const chatChunk = z.strictObject({
  model: text, ...remoteKeys, created_at: timestamp,
  message: z.strictObject({
    role: z.literal("assistant"), content: text, thinking: optionalText, images: texts.optional(),
    tool_calls: ollamaList(z.strictObject({ id: z.unknown().optional(),
      function: z.strictObject({ index: integer, name: text, arguments: jsonObject }) }), strictList).optional(),
    tool_name: optionalText, tool_call_id: optionalText,
  }),
  done: z.boolean(), done_reason: optionalText,
  _debug_info: z.strictObject({ rendered_template: text, image_count: optionalInt }).optional(),
  logprobs: ollamaList(tokenLogprob.extend({ top_logprobs: ollamaList(tokenLogprob, strictList).optional() }), strictList).optional(),
  total_duration: optionalInt, load_duration: optionalInt, prompt_eval_count: tokenCount,
  prompt_eval_cached_count: tokenCount, prompt_eval_duration: optionalInt, eval_count: tokenCount,
  eval_duration: optionalInt,
});

// A source record exists for v0.40.23 to v0.40.26, with identical shapes. A newer 0.40 release has no source record.
const VERIFIED_REPLIES = {
  version: ollamaVersionReplySchema, tags: ollamaTagsReplySchema, tagsRow, tagsRunner, show: showReply, chat: chatChunk,
  // S0-D D6.3: compact JSON with one key. The forwarded error envelope is not a local error.
  localError: /^\{"error":("(?:[^"\\]|\\.)*")\}$/,
} as const;

export type OllamaRunnerKind = "llama-shift" | "llama-no-shift" | "mlx" | "go";

export interface OllamaRunnerRules {
  readonly numCtxBoundsPrompt: boolean;
  readonly overflow: { readonly status: number; readonly text: string | RegExp };
  readonly loadOutOfMemory: { readonly status: number; readonly patterns: readonly RegExp[] };
}

export interface OllamaRuleSet {
  readonly runners: ReadonlyMap<OllamaRunnerKind, OllamaRunnerRules>;
  readonly replies: typeof VERIFIED_REPLIES;
}

export interface OllamaEvidenceKey {
  readonly canonicalName: string;
  readonly address: string;
  readonly serverVersion: string;
  readonly digest: string;
}

export interface OllamaModelEvidence {
  readonly key: OllamaEvidenceKey;
  readonly locality: "local" | "remote" | "unverified";
  readonly hasTools: boolean;
  readonly trainedContext: number | undefined;
  readonly runner: OllamaExplicitRunner | undefined;
  readonly runnerKind: OllamaRunnerKind | undefined;
  readonly hasUnverifiedKeys: boolean;
}

type ContextFailure = "context_too_short" | "context_unverified";
export type OllamaNotRoutable = ContextFailure | "invalid_id" | "cloud_refused" | "model_unverified" | "no_tools" | "runner_unproven";

export interface OllamaRoutableModel {
  readonly numCtx: number;
  readonly runnerRules: OllamaRunnerRules;
}

const LLAMA_LOAD_PREFIXES = [
  /^llama-server reported out-of-memory during startup: /,
  /^llama-server process has terminated: exit status -?[0-9]+: /,
  /^timed out waiting for llama-server to start - /,
] as const;
const SIZE = String.raw`[0-9]+(?:\.[0-9]+)? (?:B|[KMGTPE]iB)`;

// S0 records these reply forms for v0.40.23 to v0.40.26. A newer 0.40 release uses them with no source record.
const VERIFIED_RUNNERS: OllamaRuleSet["runners"] = new Map<OllamaRunnerKind, OllamaRunnerRules>([
  ["llama-shift", {
    numCtxBoundsPrompt: true,
    overflow: {
      status: 400,
      text: "the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length",
    },
    loadOutOfMemory: { status: 500, patterns: LLAMA_LOAD_PREFIXES },
  }],
  ["llama-no-shift", {
    numCtxBoundsPrompt: true,
    overflow: {
      status: 400,
      text: /^request \([0-9]+ tokens\) exceeds the available context size \([0-9]+ tokens\), try increasing it$/,
    },
    loadOutOfMemory: {
      status: 500,
      patterns: [...LLAMA_LOAD_PREFIXES, /^llama-server startup failed after projector CPU offload retry: /],
    },
  }],
  ["mlx", {
    numCtxBoundsPrompt: false,
    overflow: {
      status: 400,
      text: /^input length \([0-9]+ tokens\) exceeds the model's maximum context length \([0-9]+ tokens\)$/,
    },
    loadOutOfMemory: {
      status: 500,
      patterns: [new RegExp(String.raw`^model requires ${SIZE} but only ${SIZE} are available \(after ${SIZE} overhead\)$`)],
    },
  }],
]);

const RULE_SET: OllamaRuleSet = { runners: VERIFIED_RUNNERS, replies: VERIFIED_REPLIES };
// The first patch of each known line. Compare the Ollama source text before you add a line.
const KNOWN_LINES: ReadonlyMap<string, number> = new Map([[`${FLOOR_MAJOR}.${FLOOR_MINOR}`, FLOOR_PATCH]]);
// The map checks the line. The patch has no leading zero and no release candidate.
const RELEASE = /^([0-9]+\.[0-9]+)\.(0|[1-9][0-9]{0,3})$/;

export const OLLAMA_MODEL_QUALIFIER = "ollama:";

/** Only the exact spelling can select the local route. */
export function ollamaModelNameKind(name: string | undefined): "exact" | "near_miss" | undefined {
  if (name === undefined) return undefined;
  if (name.startsWith(OLLAMA_MODEL_QUALIFIER)) return "exact";
  return /^\s*ollama:/i.test(name) ? "near_miss" : undefined;
}

export function parseOllamaModelId(input: unknown): Result<string, "invalid_id"> {
  if (typeof input !== "string" || input.length > MAX_ID_LENGTH || input.includes("..") ||
    !MODEL_ID.test(input) || DIGEST_REFERENCE.test(input)) {
    return err("invalid_id");
  }
  const canonical = input.includes(":") ? input : `${input}:latest`;
  return canonical.length <= MAX_ID_LENGTH ? ok(canonical) : err("invalid_id");
}

/** For duplicate detection only. Ollama matches names without regard to case or omitted defaults. */
export function ollamaLookupName(canonicalName: string): string {
  const parts = canonicalName.toLowerCase().split("/");
  if (parts.length === 3 && parts[0] === "registry.ollama.ai") parts.shift();
  if (parts.length === 2 && parts[0] === "library") parts.shift();
  return parts.join("/");
}

export function isOllamaCloudName(canonicalName: string): boolean {
  const colon = canonicalName.lastIndexOf(":");
  if (colon === -1) return false;
  const tag = canonicalName.slice(colon + 1).trim().toLowerCase();
  return tag.includes("cloud") || tag === "local";
}

export function parseOllamaVersion(input: unknown): Result<string, "invalid_version" | "too_old"> {
  if (typeof input !== "string" || input.length > MAX_VERSION_LENGTH) return err("invalid_version");
  const [, major, minor, patch, rc] = VERSION.exec(input) ?? [];
  if (major === undefined || minor === undefined || patch === undefined) return err("invalid_version");
  const diff = Number(major) - FLOOR_MAJOR || Number(minor) - FLOOR_MINOR || Number(patch) - FLOOR_PATCH;
  if (diff < 0 || (diff === 0 && rc !== undefined)) return err("too_old");
  return ok(input);
}

export function selectOllamaRuleSet(version: string): OllamaRuleSet | undefined {
  const [, line = "", patch] = RELEASE.exec(version) ?? [];
  const first = KNOWN_LINES.get(line);
  return first !== undefined && Number(patch) >= first ? RULE_SET : undefined;
}

export function fixedOllamaContext(trained: number | undefined): Result<number, ContextFailure> {
  if (trained === undefined || !Number.isSafeInteger(trained)) return err("context_unverified");
  if (trained < MIN_CONTEXT) return err("context_too_short");
  const capped = Math.min(trained, MAX_CONTEXT);
  return ok(capped - (capped % CONTEXT_STEP));
}

export function ollamaModelRoutability(evidence: OllamaModelEvidence): Result<OllamaRoutableModel, OllamaNotRoutable> {
  const { canonicalName, serverVersion } = evidence.key;
  const name = parseOllamaModelId(canonicalName);
  if (!name.ok || name.value !== canonicalName) return err("invalid_id");
  if (isOllamaCloudName(canonicalName) || evidence.locality === "remote") return err("cloud_refused");

  const rules = selectOllamaRuleSet(serverVersion);
  if (rules === undefined) return err("runner_unproven");
  if (evidence.locality !== "local" || evidence.hasUnverifiedKeys) return err("model_unverified");
  if (evidence.runnerKind === undefined || evidence.runner === undefined ||
    (evidence.runner === "mlx") !== (evidence.runnerKind === "mlx")) return err("runner_unproven");
  const runnerRules = rules.runners.get(evidence.runnerKind);
  if (runnerRules === undefined) return err("runner_unproven");

  if (!evidence.hasTools) return err("no_tools");
  const context = fixedOllamaContext(evidence.trainedContext);
  if (!context.ok) return context;
  return ok({ numCtx: context.value, runnerRules });
}
