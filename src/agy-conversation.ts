import { createAcpConversations, type AcpConversationDeps, type AcpConversationLimits,
  type AcpConversationReply, type AcpSession } from "./acp-conversation.js";
import { agyBridgeTool, agyToolName, trackAgyViolation, type AgyHookEvidence, type AgyPrevention } from "./agy-controls.js";
import type { AgyErrorCode } from "./agy-errors.js";
import { AGY_TOOL_ID_PREFIX } from "./agy-history.js";
import { resolveGeminiEffort } from "./gemini-models.js";

export type AgyConversationReply = AcpConversationReply<AgyErrorCode>;
export type AgySession = AcpSession<AgyErrorCode, AgyHookEvidence>;
export interface AgyConversationDeps extends AcpConversationDeps<AgyErrorCode, AgyHookEvidence> {
  readonly reportPrevention?: (result: AgyPrevention, hook: AgyHookEvidence, searchWeb: boolean) => void;
}

export const createAgyConversations = (limits: AcpConversationLimits, deps: AgyConversationDeps) =>
  createAcpConversations<AgyErrorCode, AgyHookEvidence>(limits, deps, {
    toolIdPrefix: AGY_TOOL_ID_PREFIX,
    conversationIdPrefix: "agy-",
    resolveModel: (model, effort) => resolveGeminiEffort(model, effort).id,
    bridgeTool: agyBridgeTool,
    trackViolation: (id, bridge, update) => {
      const violation = trackAgyViolation(id, bridge, id !== undefined && agyToolName(update) === "search_web");
      return { observe: violation.observe, report: (readHook) => {
        deps.reportPrevention?.(violation.result(), readHook() ?? "evidence_unavailable", violation.searchWeb);
      } };
    },
  });
