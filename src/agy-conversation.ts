import { createAcpConversations, type AcpConversationDeps, type AcpConversationLimits,
  type AcpConversationReply, type AcpSession } from "./acp-conversation.js";
import { agyAdmitsTool, agyBridgeTool, agyToolName, trackAgyViolation, type AgyHookEvidence, type AgyPrevention } from "./agy-controls.js";
import type { AgyErrorCode } from "./agy-errors.js";
import { AGY_TOOL_ID_PREFIX } from "./agy-history.js";
import { agyMaxTurnCalls } from "./agy-limits.js";
import { ok } from "./result.js";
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
    admitPermission: ({ tool, tools }) => agyAdmitsTool(tool, tools),
    maxTurnCalls: agyMaxTurnCalls(limits.maxHeldCalls),
    // A reported failure can describe a tool result with an error or arguments that the agent refuses.
    finalStatus: ({ status }, open, held) => open < held && (status === "failed" || status === "cancelled"),
    usageScope: "prompt",
    finishedCalls: "prompt",
    lostResults: () => "refuse",
    restartKeepsLimits: false,
    reuseAfterCancel: true,
    classifyEnd: (end) => ok(end),
    keepStartFault: (error) => error !== "relay_shutting_down" && error !== "model_unavailable",
    trackViolation: (id, bridge, update) => {
      const violation = trackAgyViolation(id, bridge, id !== undefined && agyToolName(update) === "search_web");
      return { observe: violation.observe, report: (readHook) => {
        deps.reportPrevention?.(violation.result(), readHook() ?? "evidence_unavailable", violation.searchWeb);
      } };
    },
  });
