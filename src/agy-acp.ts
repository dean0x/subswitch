import { createAcpClient, type AcpClientDeps } from "./acp-client.js";
import type { AcpProfile } from "./acp-profile.js";
import { agyBridgeTool } from "./agy-controls.js";
import { agyModelUnavailable, type AgyErrorCode } from "./agy-errors.js";
import { AGY_FIXED_LIMITS } from "./agy-limits.js";
import type { AgyProcess } from "./agy-runner.js";

export type { AcpFact as AgyAcpFact } from "./acp-client.js";
export type { McpHttpServer as AgyMcpServer } from "./acp-rpc.js";

// AuthRequired in the ACP protocol schema. Do not infer sign-in state from error text.
const ACP_AUTH_REQUIRED = -32000;
const RPC_INVALID_PARAMS = -32602;

const profile: AcpProfile<AgyErrorCode> = {
  newSessionMeta: (server) => ({ antigravity: { eagerMcpServers: [server.name] } }),
  selectModel: true,
  bridgeTool: agyBridgeTool,
  admitPermission: (tool, _callId, tools) => tools()?.has(tool) === true,
  maxTurnBytes: AGY_FIXED_LIMITS.maxAcpTurnBytes,
  pickAllow: ([first]) => first,
  clientMethod: () => "continue",
  peerError: (error, command) => {
    if (command === "session/set_model") return error.code === RPC_INVALID_PARAMS ? "model_unavailable" : "agy_error";
    return error.code === ACP_AUTH_REQUIRED ? "agy_not_signed_in" : "agy_error";
  },
  failureDetail: (error, model, listed) => error === "model_unavailable" ? agyModelUnavailable(model, listed) : undefined,
  transportEnd: "partial_line",
};

export const createAgyAcp = (child: AgyProcess, deps: Omit<AcpClientDeps<AgyErrorCode>, "clock" | "tools"> & Pick<Partial<AcpClientDeps>, "tools">) => {
  const { open, prompt, cancel } = createAcpClient<AgyErrorCode>(child, profile, { ...deps, tools: deps.tools ?? (() => undefined) });
  return { open, prompt, cancel };
};

export type AgyAcp = ReturnType<typeof createAgyAcp>;
