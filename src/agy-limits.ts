import { ACP_FIXED_LIMITS } from "./acp-limits.js";

const KIB = 1024;

export const agyMaxTurnCalls = (maxHeldCalls: number): number => 4 * maxHeldCalls;
const { maxToolResultBytes, maxToolInputBytes, ...otherLimits } = ACP_FIXED_LIMITS;

export const AGY_FIXED_LIMITS = {
  maxToolResultBytes,
  maxToolInputBytes,
  maxHookEvidenceBytes: 64 * KIB,
  // The hook reads no larger file.
  maxHookToolsBytes: 256 * KIB,
  ...otherLimits,
} as const;
