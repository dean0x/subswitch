import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { AcpConversationDeps } from "./acp-conversation.js";
import { isCursorModelId } from "./cursor-models.js";
import type { Logger } from "./logger.js";
import { PrivateJsonlWriter } from "./private-jsonl-writer.js";
import { CURSOR_EVENTS } from "./provider-events.js";

const STEM = "cursor-usage";
const BYTES_PER_TOKEN = 4;
const NEW_CHAT_HARNESS_TOKENS = 8_000;
const count = z.int().nonnegative();

export const cursorUsageRecordSchema = z.strictObject({
  v: z.literal(1),
  ts: z.iso.datetime(),
  day: z.iso.date(),
  runId: z.uuidv4(),
  model: z.string().refine(isCursorModelId),
  inputTokens: count,
  outputTokens: count,
  cacheReadTokens: count,
  cacheWriteTokens: count,
  source: z.enum(["result", "estimate"]),
  outcome: z.enum(["end_turn", "tool_use", "max_tokens", "stopped", "error"]),
}).refine(({ day, ts }) => day === ts.slice(0, 10));

export type CursorUsageSample = Readonly<Omit<z.infer<typeof cursorUsageRecordSchema>, "v" | "ts" | "day" | "runId">>;
export type CursorTokenCounts = Pick<CursorUsageSample, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">;

export const sumCursorUsage = (usage: CursorTokenCounts): number =>
  usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens;

type EngineSample = Parameters<NonNullable<AcpConversationDeps["recordUsage"]>>[0];
const OUTCOMES = {
  end_turn: "end_turn", max_tokens: "max_tokens", cancelled: "stopped", quota: "error", refusal: "error", error: "error",
} as const satisfies Readonly<Record<EngineSample["outcome"], CursorUsageSample["outcome"]>>;

/** Give a sample of the shared engine the form of the usage file. */
export const toCursorUsage = (
  { model, inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, source, outcome }: EngineSample,
): CursorUsageSample => ({
  model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
  source: source === "acp" ? "result" : source, outcome: OUTCOMES[outcome],
});

interface EstimateInput {
  readonly promptBytes: number;
  readonly outputTokens: number;
  readonly newChat?: { readonly agentsBytes: number; readonly toolFileBytes: number };
}

/** Pass the output estimate from the stream, or zero if the run produced no output. */
export const estimateCursorUsage = ({ promptBytes, outputTokens, newChat }: EstimateInput): CursorTokenCounts => {
  const bytes = promptBytes + (newChat ? newChat.agentsBytes + newChat.toolFileBytes : 0);
  return {
    inputTokens: Math.ceil(bytes / BYTES_PER_TOKEN) + (newChat ? NEW_CHAT_HARNESS_TOKENS : 0),
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
};

interface UsageDeps {
  readonly now?: () => number;
  readonly randomUUID?: () => string;
}

/** One recorder per relay. Receive the validated state directory and port from startup. */
export class CursorUsageRecorder {
  private readonly writer: PrivateJsonlWriter;
  private readonly now: () => number;
  private readonly makeRunId: () => string;

  constructor(stateDir: string, port: number, logger: Pick<Logger, "log">, deps: UsageDeps = {}) {
    this.now = deps.now ?? Date.now;
    this.makeRunId = deps.randomUUID ?? randomUUID;
    this.writer = new PrivateJsonlWriter({
      directory: join(stateDir, STEM, String(port)),
      privateRoot: stateDir,
      stem: STEM,
      maxBytes: 2 * 1024 * 1024,
      fileCount: 8,
      recordBytes: 1024,
      droppedCode: CURSOR_EVENTS.usageRecordingDropped,
      unavailableCode: CURSOR_EVENTS.usageRecordingUnavailable,
    }, logger);
  }

  /** Call once after each run. Do not wait for disk I/O on the reply path. */
  record({ model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, source, outcome }: CursorUsageSample): void {
    const ts = new Date(this.now()).toJSON();
    const record = cursorUsageRecordSchema.safeParse({
      v: 1, ts, day: ts?.slice(0, 10), runId: this.makeRunId(),
      model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, source, outcome,
    });
    if (record.success) this.writer.record(record.data);
  }

  flush(): Promise<void> {
    return this.writer.flush();
  }
}
