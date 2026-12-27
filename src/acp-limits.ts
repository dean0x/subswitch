const KIB = 1024;
const MIB = 1024 * KIB;

/** Shutdown uses PROVIDER_SHUTDOWN_MS. Pings use config.limits.pingIntervalMs. */
export const ACP_FIXED_LIMITS = {
  maxToolResultBytes: MIB,
  maxToolInputBytes: 256 * KIB,
  // One tool_call_update line repeats the input twice and the result twice.
  maxAcpLineBytes: 4 * MIB,
  maxAcpTurnBytes: 64 * MIB,
  maxStderrBytes: 64 * KIB,
  maxMcpBodyBytes: MIB,
  // Add this reserve to maxHeldCalls for the open MCP request cap.
  mcpOpenRequestReserve: 2,
  maxMcpSessionsPerCapability: 1,
  processStartCheckMs: 2_000,
  processGroupCheckIntervalMs: 1_000,
  // At close, a group can need some milliseconds after its last signal. The kill grace, the pipe limit and these checks
  // together stay below PROVIDER_SHUTDOWN_MS.
  processGroupCloseIntervalMs: 20,
  processGroupCloseChecks: 20,
  startRetryDelayMs: 30_000,
} as const;
