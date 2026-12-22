import { createAcpBridge, type AcpBridgeOwner, type AcpBridgeTurn } from "./acp-bridge.js";
import { agyMaxTurnCalls } from "./agy-limits.js";
import type { AgyErrorCode } from "./agy-errors.js";
import type { AgyProcess } from "./agy-runner.js";

export type { AcpBridgeCall as AgyMcpCall } from "./acp-bridge.js";
export type { McpTool as AgyMcpTool, McpToolResult as AgyMcpToolResult } from "./acp-rpc.js";

export const AGY_MCP_PATH = "/__subswitch/agy/mcp";
export type AgyMcpTurn = AcpBridgeTurn<AgyErrorCode>;

interface Owner extends Omit<AcpBridgeOwner<AgyErrorCode>, "maxTurnCalls" | "process"> {
  readonly process: Pick<AgyProcess, "exited">;
  readonly maxTurnCalls?: number;
}

export const createAgyMcp = () => {
  const bridge = createAcpBridge<AgyErrorCode>({ path: AGY_MCP_PATH, capabilityHeader: "x-subswitch-capability",
    requestRefused: "Subswitch refused this agy MCP request.", callRefused: "Subswitch refused this agy tool call.",
    methodNotFound: "Method not found" });
  return { ...bridge, bind: (owner: Owner) => bridge.bind({ ...owner, maxTurnCalls: owner.maxTurnCalls ?? agyMaxTurnCalls(owner.maxHeldCalls) }) };
};

export type AgyMcp = ReturnType<typeof createAgyMcp>;
