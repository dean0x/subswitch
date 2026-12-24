import type { CursorProviderConfig } from "./config.js";

/** The settings that stay the same from the first start of the route to a restart of the relay. */
export function cursorRestartSettings(cursor: CursorProviderConfig) {
  const { binaryPath, requestTimeoutMs, streamIdleTimeoutMs, maxConversationTokens, toolCallWindowMs,
    maxConversations, conversationIdleMs, maxConcurrentRuns } = cursor;
  return { ...(binaryPath === undefined ? {} : { binaryPath }), requestTimeoutMs, streamIdleTimeoutMs,
    maxConversationTokens, toolCallWindowMs, maxConversations, conversationIdleMs, maxConcurrentRuns };
}

export type CursorRestartSettings = ReturnType<typeof cursorRestartSettings>;
