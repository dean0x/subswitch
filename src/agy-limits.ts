const KIB = 1024;
const MIB = 1024 * KIB;

/** Shutdown uses PROVIDER_SHUTDOWN_MS. Pings use config.limits.pingIntervalMs. */
export const AGY_FIXED_LIMITS = {
  maxToolResultBytes: MIB,
  maxToolInputBytes: 256 * KIB,
  // Allow for six bytes per input byte after JSON escapes, plus the event fields.
  maxHookInputBytes: 2 * MIB,
  maxHookEvidenceBytes: 64 * KIB,
  maxAcpLineBytes: MIB,
  maxAcpTurnBytes: 64 * MIB,
  maxStderrBytes: 64 * KIB,
  maxMcpBodyBytes: MIB,
  // Add this reserve to maxHeldCalls for the open MCP request cap.
  mcpOpenRequestReserve: 2,
  maxMcpSessionsPerCapability: 1,
  processStartCheckMs: 2_000,
  startRetryDelayMs: 30_000,
} as const;
