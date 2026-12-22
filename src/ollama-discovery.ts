import { Buffer } from "node:buffer";
import { z } from "zod";
import { parseOllamaAddress } from "./ollama-address.js";
import {
  isOllamaCloudName, ollamaLookupName, ollamaModelRoutability, ollamaTagsDigestSchema, ollamaTagsReplySchema,
  ollamaVersionReplySchema, parseOllamaModelId, parseOllamaVersion, selectOllamaRuleSet,
} from "./ollama-models.js";
import type {
  OllamaEvidenceKey, OllamaExplicitRunner, OllamaModelEvidence, OllamaNotRoutable,
  OllamaRuleSet, OllamaRunnerKind, OllamaShowReply,
} from "./ollama-models.js";
import { object, ownValue } from "./plain-object.js";
import { err, ok, type Result } from "./result.js";

// S10 also uses these byte caps before it reads the complete body.
export const OLLAMA_VERSION_REPLY_BYTES = 1024;
export const OLLAMA_TAGS_REPLY_BYTES = 1_048_576;
export const OLLAMA_SHOW_REPLY_BYTES = 1_048_576;
const MAX_TAGS_ROWS = 256;

type ReplyFailure = "bad_reply" | "reply_too_large";
type VersionFailure = ReplyFailure | "invalid_version" | "too_old";
type DiscoveryFailure = VersionFailure | "too_many_models" | "invalid_address";

type Blocked<Reason> = { readonly routable: false; readonly reason: Reason };
type Routable = { readonly routable: true; readonly numCtx: number };

export interface OllamaShowWork {
  readonly kind: "show";
  readonly key: OllamaEvidenceKey;
  readonly request: { readonly model: string; readonly runner: OllamaExplicitRunner };
  readonly verdict: Blocked<"model_pending">;
}

/** Chat needs these flags from the fresh show reply, not from tags or a snapshot. */
export interface OllamaShowCapabilities {
  readonly vision: boolean;
  readonly thinking: boolean;
}

export interface OllamaCheckedModel {
  readonly kind: "checked";
  readonly evidence: OllamaModelEvidence;
  readonly capabilities: OllamaShowCapabilities;
  readonly verdict: Routable | Blocked<OllamaNotRoutable>;
  readonly showDigestMismatch?: true;
}

interface SkippedRow {
  readonly kind: "skipped";
  readonly verdict: Blocked<"invalid_id" | "ambiguous_name" | "model_unverified">;
}

type TagsRow = OllamaShowWork | OllamaCheckedModel | SkippedRow;
interface TagsDiscovery {
  readonly rows: readonly TagsRow[];
  readonly skippedNames: number;
}

function parseJsonReply(body: string, byteCap: number): Result<unknown, ReplyFailure> {
  // The length check bounds byteLength work even when a caller supplies a large string.
  if (body.length > byteCap || Buffer.byteLength(body, "utf8") > byteCap) return err("reply_too_large");
  try {
    return ok<unknown>(JSON.parse(body));
  } catch {
    return err("bad_reply");
  }
}

export function parseOllamaVersionReply(body: string): Result<string, VersionFailure> {
  const reply = parseJsonReply(body, OLLAMA_VERSION_REPLY_BYTES);
  if (!reply.ok) return reply;
  const version = ollamaVersionReplySchema.safeParse(reply.value);
  return version.success ? parseOllamaVersion(version.data.version) : err("bad_reply");
}

function blocked<Reason>(reason: Reason): Blocked<Reason> {
  return { routable: false, reason };
}

function checked(evidence: OllamaModelEvidence, capabilities: readonly string[] = []): OllamaCheckedModel {
  const verdict = ollamaModelRoutability(evidence);
  return {
    kind: "checked", evidence,
    capabilities: { vision: capabilities.includes("vision"), thinking: capabilities.includes("thinking") },
    verdict: verdict.ok ? { routable: true, numCtx: verdict.value.numCtx } : blocked(verdict.error),
  };
}

function withoutShowFacts(
  key: OllamaEvidenceKey, locality: OllamaModelEvidence["locality"],
  runner?: OllamaExplicitRunner, hasUnverifiedKeys = false,
): OllamaCheckedModel {
  return checked({ key, locality, runner, hasUnverifiedKeys, hasTools: false,
    trainedContext: undefined, runnerKind: undefined });
}

// S0-B section 3 and Ollama v0.40.25 types/model/config.go:19-20.
export function hasOllamaRemoteMarker(value: unknown): boolean {
  const row = object(value);
  return row !== undefined && (Object.hasOwn(row, "remote_host") || Object.hasOwn(row, "remote_model"));
}

function hasRemoteDetails(row: Record<string, unknown> | undefined): boolean {
  return hasOllamaRemoteMarker(row) || hasOllamaRemoteMarker(ownValue(row, "details"));
}

function readTagNames(value: unknown) {
  const row = object(value);
  const name = parseOllamaModelId(ownValue(row, "name"));
  const model = parseOllamaModelId(ownValue(row, "model"));
  return { row, name, model };
}

function projectTag(
  { row, name, model }: ReturnType<typeof readTagNames>, counts: ReadonlyMap<string, number>,
  address: string, serverVersion: string, rules: OllamaRuleSet | undefined,
): TagsRow {
  if (!name.ok || !model.ok) return { kind: "skipped", verdict: blocked("invalid_id") };
  if (ownValue(row, "name") !== ownValue(row, "model") || counts.get(ollamaLookupName(name.value)) !== 1) {
    return { kind: "skipped", verdict: blocked("ambiguous_name") };
  }
  const digest = ollamaTagsDigestSchema.safeParse(ownValue(row, "digest"));
  if (!digest.success) return { kind: "skipped", verdict: blocked("model_unverified") };
  const key = { canonicalName: name.value, address, serverVersion, digest: digest.data };
  if (isOllamaCloudName(key.canonicalName) || hasRemoteDetails(row)) return withoutShowFacts(key, "remote");
  if (rules === undefined) return withoutShowFacts(key, "unverified");

  const tag = rules.replies.tagsRow.safeParse(row);
  if (!tag.success) {
    return withoutShowFacts(key, "unverified", undefined, tag.error.issues.some((issue) => issue.code === "unrecognized_keys"));
  }
  const runner = rules.replies.tagsRunner.safeParse(tag.data.details.runner);
  if (!runner.success) return withoutShowFacts(key, "local");
  return { kind: "show", key, request: { model: key.canonicalName, runner: runner.data }, verdict: blocked("model_pending") };
}

/** An empty list is a success. Only rows with kind "show" enter the show work list. */
export function parseOllamaTagsReply(
  body: string, address: string, serverVersion: string, canonicalName?: string,
): Result<TagsDiscovery, DiscoveryFailure> {
  const reply = parseJsonReply(body, OLLAMA_TAGS_REPLY_BYTES);
  if (!reply.ok) return reply;
  const endpoint = parseOllamaAddress(address);
  if (!endpoint.ok) return endpoint;
  const version = parseOllamaVersion(serverVersion);
  if (!version.ok) return version;
  const rules = selectOllamaRuleSet(version.value);
  // An unsupported version can supply names for a negative verdict, never show work.
  const tags = (rules?.replies.tags ?? ollamaTagsReplySchema).safeParse(reply.value);
  if (!tags.success) return err("bad_reply");
  if (tags.data.models.length > MAX_TAGS_ROWS) return err("too_many_models");

  const tagsWithNames = tags.data.models.map(readTagNames);
  const counts = new Map<string, number>();
  for (const { name, model } of tagsWithNames) {
    const keys = new Set<string>();
    if (name.ok) keys.add(ollamaLookupName(name.value));
    if (model.ok) keys.add(ollamaLookupName(model.value));
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const lookup = canonicalName === undefined ? undefined : ollamaLookupName(canonicalName);
  const wanted = lookup === undefined ? tagsWithNames : tagsWithNames.filter(({ name, model }) =>
    (name.ok && ollamaLookupName(name.value) === lookup) || (model.ok && ollamaLookupName(model.value) === lookup));
  const rows = wanted.map((tag) => projectTag(tag, counts, address, version.value, rules));
  const skippedNames = rows.filter((row) => row.kind === "skipped" && row.verdict.reason === "invalid_id").length;
  return ok({ rows, skippedNames });
}

// S0-A F4.2; Ollama v0.40.25 llm/llama_server.go:1054-1072.
const EMBEDDED_PROJECTOR_ARCHES = new Set([
  "gemma3", "gemma4", "qwen35", "qwen35moe", "qwen25vl", "qwen3vl", "qwen3vlmoe", "mistral3",
  "deepseekocr", "glmocr", "llama4", "nemotron_h_omni",
]);
const architecture = z.string().optional();
const metadataCount = z.int().nonnegative().optional();

function showRunnerKind(
  show: OllamaShowReply, runner: OllamaExplicitRunner, arch: string | undefined, hasVisionBlocks: boolean,
): OllamaRunnerKind | undefined {
  const { details, projector_info, capabilities } = show;
  if (details.format === "safetensors") return runner === "mlx" ? "mlx" : undefined;
  if (runner === "mlx" || (details.format !== "gguf" && details.format !== "")) return undefined;
  if (projector_info !== undefined || details.family === "deepseek2" || details.families?.includes("deepseek2")) {
    return "llama-no-shift";
  }
  if (!arch) return undefined;
  if (!EMBEDDED_PROJECTOR_ARCHES.has(arch)) return "llama-shift";
  const hasProjectorProxy = hasVisionBlocks || capabilities?.includes("vision") || capabilities?.includes("audio");
  return hasProjectorProxy ? "llama-no-shift" : undefined;
}

/** A show failure, including a 403, supplies negative evidence for only this row. */
export function projectOllamaShowEvidence(work: OllamaShowWork, status: number, body: string): OllamaCheckedModel {
  const { key, request: { runner } } = work;
  const rules = selectOllamaRuleSet(key.serverVersion);
  if (status !== 200 || rules === undefined) return withoutShowFacts(key, "unverified", runner);
  const reply = parseJsonReply(body, OLLAMA_SHOW_REPLY_BYTES);
  if (!reply.ok) return withoutShowFacts(key, "unverified", runner);
  if (hasRemoteDetails(object(reply.value))) return withoutShowFacts(key, "remote", runner);
  const show = rules.replies.show.safeParse(reply.value);
  if (!show.success) {
    return withoutShowFacts(key, "unverified", runner, show.error.issues.some((issue) => issue.code === "unrecognized_keys"));
  }
  const arch = architecture.safeParse(ownValue(show.data.model_info, "general.architecture"));
  if (!arch.success) return withoutShowFacts(key, "unverified", runner);
  const trained = metadataCount.safeParse(arch.data ? ownValue(show.data.model_info, `${arch.data}.context_length`) : undefined);
  const vision = metadataCount.safeParse(arch.data ? ownValue(show.data.model_info, `${arch.data}.vision.block_count`) : undefined);
  if (!trained.success || !vision.success) return withoutShowFacts(key, "unverified", runner);
  const model = checked({
    key, runner, locality: "local", hasUnverifiedKeys: false,
    hasTools: show.data.capabilities?.includes("tools") ?? false, trainedContext: trained.data,
    runnerKind: showRunnerKind(show.data, runner, arch.data, vision.data !== undefined),
  }, show.data.capabilities);
  // Compare the selected manifest, or a digest for this runner when no selection is stated.
  const manifests = show.data.manifests ?? [];
  const selected = manifests.filter((manifest) => manifest.selected === true);
  const applicable = selected.length > 0 ? selected : manifests.filter((manifest) =>
    manifest.selected !== false && (!manifest.runner || manifest.runner === runner));
  return applicable.some(({ digest }) => digest !== undefined && digest !== "" && digest.replace(/^sha256:/, "") !== key.digest)
    ? { ...model, showDigestMismatch: true } : model;
}
