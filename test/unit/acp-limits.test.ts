import assert from "node:assert/strict";
import { it } from "node:test";
import { ACP_FIXED_LIMITS } from "../../src/acp-limits.js";

it("keeps the byte, request, session and time limits", () => {
  assert.deepEqual(ACP_FIXED_LIMITS, {
    maxToolResultBytes: 1_048_576,
    maxToolInputBytes: 262_144,
    maxAcpLineBytes: 4_194_304,
    maxAcpTurnBytes: 67_108_864,
    maxStderrBytes: 65_536,
    maxMcpBodyBytes: 1_048_576,
    mcpOpenRequestReserve: 2,
    maxMcpSessionsPerCapability: 1,
    processStartCheckMs: 2_000,
    processGroupCheckIntervalMs: 1_000,
    startRetryDelayMs: 30_000,
  });
});
