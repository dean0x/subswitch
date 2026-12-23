import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Logger } from "./logger.js";
import { PrivateJsonlWriter } from "./private-jsonl-writer.js";

const count = z.int().nonnegative();
// ACP usage updates that only report context size or capacity are not token counters.
const counters = z.object({ inputTokens: count, outputTokens: count });
const recordCounters = counters.extend({ cacheReadTokens: count.optional(), cacheWriteTokens: count.optional(),
  thoughtTokens: count.optional() });
export type AcpCounts = Readonly<z.infer<typeof recordCounters>>;
export type AcpUsage = Readonly<AcpCounts & { source: "acp" | "estimate" }>;
export type AcpUsageSample = Readonly<AcpUsage & {
  model: string;
  outcome: "end_turn" | "max_tokens" | "refusal" | "cancelled" | "error" | "quota";
  retryAfterSeconds?: number;
}>;

export const ACP_TOKEN_BYTES = 4;
export const estimateUsage = (inputBytes: number, outputBytes = 0): AcpUsage => ({
  inputTokens: Math.ceil(inputBytes / ACP_TOKEN_BYTES), outputTokens: Math.ceil(outputBytes / ACP_TOKEN_BYTES), source: "estimate",
});
export const readCounts = (value: unknown, extended = false): AcpCounts | undefined => {
  const parsed = (extended ? recordCounters : counters).safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
export const usageDelta = (base: AcpCounts, latest: AcpCounts): AcpUsage | undefined => {
  const inputTokens = latest.inputTokens - base.inputTokens;
  const outputTokens = latest.outputTokens - base.outputTokens;
  if (inputTokens < 0 || outputTokens < 0) return undefined;
  const { cacheReadTokens, cacheWriteTokens, thoughtTokens } = latest;
  return { inputTokens, outputTokens, source: "acp",
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(thoughtTokens === undefined ? {} : { thoughtTokens }) };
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
