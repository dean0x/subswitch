import { splitAcpRequest } from "./acp-history.js";
import type { AnthropicMessage } from "./anthropic-wire-types.js";

export { acpListGrew as agyListGrew, extendAcpHistory as extendAgyHistory, hashAcpHistory as hashAgyHistory,
  onlyAcpText as onlyAgyText, parseAcpRequest as parseAgyRequest, prepareAcpRequest as prepareAgyRequest,
  readAcpEnvelope as readAgyEnvelope, readAcpHistory as readAgyHistory, renderAcpHistory as renderAgyHistory } from "./acp-history.js";
export type { AcpEnvelope as AgyEnvelope, AcpHistoryKey as AgyHistoryKey, AcpHistoryMessage as AgyHistoryMessage,
  AcpRequest as AgyRequest, AcpToolResult as AgyToolResult, AcpToolUse as AgyToolUse } from "./acp-history.js";

export { ACP_TRAILING_TEXT_PREFACE as AGY_TRAILING_TEXT_PREFACE } from "./acp-history.js";
export const AGY_TOOL_ID_PREFIX = "toolu_agy_";

export const splitAgyRequest = (messages: readonly AnthropicMessage[]) => splitAcpRequest(messages, AGY_TOOL_ID_PREFIX);
