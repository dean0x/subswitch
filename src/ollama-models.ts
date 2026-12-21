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

// The host is optional before the namespace. Neither can have a port.
const MODEL_ID = /^(?:(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)?[A-Za-z0-9_][A-Za-z0-9_-]*\/)?[A-Za-z0-9_][A-Za-z0-9_.-]*(?::[A-Za-z0-9_][A-Za-z0-9_.-]*)?$/;

export type OllamaRunnerKind = "llama-shift" | "llama-no-shift" | "mlx" | "go";

export interface OllamaRunnerRules {
  readonly numCtxBoundsPrompt: boolean;
  readonly overflow: { readonly status: number; readonly text: string | RegExp };
  readonly loadOutOfMemory: { readonly status: number; readonly patterns: readonly RegExp[] };
}

export interface OllamaRuleSet {
  readonly version: string;
  readonly runners: ReadonlyMap<OllamaRunnerKind, OllamaRunnerRules>;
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

// S0 proves these reply forms for all three tags. Each tag still has its own entry.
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

const RULE_SETS: ReadonlyMap<string, OllamaRuleSet> = new Map(
  [OLLAMA_VERSION_FLOOR, "0.40.24", "0.40.25"].map((version) => [version, { version, runners: VERIFIED_RUNNERS }]),
);

export function parseOllamaModelId(input: unknown): Result<string, "invalid_id"> {
  if (typeof input !== "string" || input.length > MAX_ID_LENGTH || input.includes("..") || !MODEL_ID.test(input)) {
    return err("invalid_id");
  }
  const canonical = input.includes(":") ? input : `${input}:latest`;
  return canonical.length <= MAX_ID_LENGTH ? ok(canonical) : err("invalid_id");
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
  return RULE_SETS.get(version);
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
  if (evidence.runnerKind === undefined) return err("runner_unproven");
  const runnerRules = rules.runners.get(evidence.runnerKind);
  if (runnerRules === undefined) return err("runner_unproven");

  if (!evidence.hasTools) return err("no_tools");
  const context = fixedOllamaContext(evidence.trainedContext);
  if (!context.ok) return context;
  return ok({ numCtx: context.value, runnerRules });
}
