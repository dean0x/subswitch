import { AcpUsageRecorder } from "./acp-usage.js";
import type { Logger } from "./logger.js";
import { AGY_EVENTS } from "./provider-events.js";

export { ACP_TOKEN_BYTES as AGY_TOKEN_BYTES, estimateUsage as estimateAgyUsage, readCounts as readAgyCounts,
  usageDelta as agyUsageDelta } from "./acp-usage.js";
export type { AcpCounts as AgyCounts, AcpUsage as AgyUsage, AcpUsageSample as AgyUsageSample } from "./acp-usage.js";

export class AgyUsageRecorder extends AcpUsageRecorder {
  constructor(stateDir: string, port: number, logger: Pick<Logger, "log">) {
    super(stateDir, port, logger, { stem: "agy-usage", droppedCode: AGY_EVENTS.usageRecordingDropped,
      unavailableCode: AGY_EVENTS.usageRecordingUnavailable });
  }
}
