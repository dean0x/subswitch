import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { Logger } from "./logger.js";
import { PrivateJsonlWriter } from "./private-jsonl-writer.js";
import { AGY_EVENTS } from "./provider-events.js";

const STEM = "agy-usage";
const count = z.int().nonnegative();
// ACP usage updates that only report context size or capacity are not token counters.
const counters = z.object({ inputTokens: count, outputTokens: count });
export type AgyCounts = Readonly<z.infer<typeof counters>>;
export type AgyUsage = Readonly<AgyCounts & { source: "acp" | "estimate" }>;
export type AgyUsageSample = Readonly<AgyUsage & {
  model: string;
  outcome: "end_turn" | "max_tokens" | "refusal" | "cancelled" | "error";
}>;

export const AGY_TOKEN_BYTES = 4;
export const estimateAgyUsage = (inputBytes: number, outputBytes = 0): AgyUsage => ({
  inputTokens: Math.ceil(inputBytes / AGY_TOKEN_BYTES), outputTokens: Math.ceil(outputBytes / AGY_TOKEN_BYTES), source: "estimate",
});
export const readAgyCounts = (value: unknown): AgyCounts | undefined => {
  const parsed = counters.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};
export const agyUsageDelta = (base: AgyCounts, latest: AgyCounts): AgyUsage | undefined => {
  const inputTokens = latest.inputTokens - base.inputTokens;
  const outputTokens = latest.outputTokens - base.outputTokens;
  if (inputTokens < 0 || outputTokens < 0) return undefined;
  return { inputTokens, outputTokens, source: "acp" };
};

export class AgyUsageRecorder {
  private readonly writer: PrivateJsonlWriter;

  constructor(stateDir: string, port: number, logger: Pick<Logger, "log">) {
    this.writer = new PrivateJsonlWriter({
      directory: join(stateDir, STEM, String(port)), privateRoot: stateDir, stem: STEM,
      maxBytes: 2 * 1024 * 1024, fileCount: 8, recordBytes: 1024,
      droppedCode: AGY_EVENTS.usageRecordingDropped, unavailableCode: AGY_EVENTS.usageRecordingUnavailable,
    }, logger);
  }

  record({ model, inputTokens, outputTokens, source, outcome }: AgyUsageSample): void {
    const ts = new Date().toISOString();
    this.writer.record({ v: 1, ts, day: ts.slice(0, 10), runId: randomUUID(), model, inputTokens, outputTokens, source, outcome });
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }
}
