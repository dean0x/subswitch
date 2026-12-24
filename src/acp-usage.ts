import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Logger } from "./logger.js";
import { PrivateJsonlWriter } from "./private-jsonl-writer.js";

const count = z.int().nonnegative();
// ACP usage updates that only report context size or capacity are not token counters.
const counters = z.object({ inputTokens: count, outputTokens: count });
// A null or invalid optional count drops only that count.
const optionalCount = count.optional().catch(undefined);
const peerCounters = counters.extend({ cachedReadTokens: optionalCount, cachedWriteTokens: optionalCount,
  cacheReadTokens: optionalCount, cacheWriteTokens: optionalCount, thoughtTokens: optionalCount, totalTokens: optionalCount });
const optionalCounts = ["cacheReadTokens", "cacheWriteTokens", "thoughtTokens", "totalTokens"] as const;
export type AcpCounts = Readonly<z.infer<typeof counters> & Partial<Record<typeof optionalCounts[number], number>>>;
export type AcpUsage = Readonly<AcpCounts & { source: "acp" | "estimate" }>;
export type AcpUsageSample = Readonly<AcpUsage & {
  model: string;
  /** Only with the source "acp", and only if the counts are proved to cover all model requests of this prompt. No provider writes it yet. Without it, a reader must not add the counts. */
  countScope?: "prompt";
  /** The model that the session named. */
  resolvedModel?: string;
  outcome: "end_turn" | "max_tokens" | "refusal" | "cancelled" | "error" | "quota";
  /** Only with the outcome "quota": the peer reported a limit, or it ended with no text and no call. */
  limitBasis?: AcpLimitBasis;
  retryAfterSeconds?: number;
}>;
export type AcpLimitBasis = "reported" | "empty_reply";

export const ACP_TOKEN_BYTES = 4;
export const estimateUsage = (inputBytes: number, outputBytes = 0): AcpUsage => ({
  inputTokens: Math.ceil(inputBytes / ACP_TOKEN_BYTES), outputTokens: Math.ceil(outputBytes / ACP_TOKEN_BYTES), source: "estimate",
});
type OptionalCounts = { readonly [name in typeof optionalCounts[number]]?: number | undefined };
const presentCounts = (counts: OptionalCounts): Partial<Record<keyof OptionalCounts, number>> => Object.fromEntries(optionalCounts.flatMap(name =>
  counts[name] === undefined ? [] : [[name, counts[name]]]));
export const readCounts = (value: unknown, extended = false): AcpCounts | undefined => {
  if (!extended) return counters.safeParse(value).data;
  const { data } = peerCounters.safeParse(value);
  if (data === undefined) return undefined;
  // ACP and the records use different names for the cache counts.
  const { inputTokens, outputTokens, cachedReadTokens = data.cacheReadTokens, cachedWriteTokens = data.cacheWriteTokens } = data;
  return { inputTokens, outputTokens,
    ...presentCounts({ ...data, cacheReadTokens: cachedReadTokens, cacheWriteTokens: cachedWriteTokens }) };
};
export const usageDelta = (base: AcpCounts, latest: AcpCounts): AcpUsage | undefined => {
  const inputTokens = latest.inputTokens - base.inputTokens;
  const outputTokens = latest.outputTokens - base.outputTokens;
  if (inputTokens < 0 || outputTokens < 0) return undefined;
  return { inputTokens, outputTokens, source: "acp", ...presentCounts(latest) };
};

interface AcpUsageProfile {
  readonly stem: string;
  readonly droppedCode: string;
  readonly unavailableCode: string;
}

export class AcpUsageRecorder {
  private readonly writer: PrivateJsonlWriter;

  constructor(stateDir: string, port: number, logger: Pick<Logger, "log">,
    { stem, droppedCode, unavailableCode }: AcpUsageProfile) {
    this.writer = new PrivateJsonlWriter({
      directory: join(stateDir, stem, String(port)), privateRoot: stateDir, stem,
      maxBytes: 2 * 1024 * 1024, fileCount: 8, recordBytes: 1024,
      droppedCode, unavailableCode,
    }, logger);
  }

  record(sample: AcpUsageSample): void {
    const ts = new Date().toISOString();
    this.writer.record({ v: 1, ts, day: ts.slice(0, 10), runId: randomUUID(), ...sample });
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }
}
