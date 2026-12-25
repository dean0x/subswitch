import type { AcpConversationLimits, AcpConversationPolicy } from "./acp-conversation.js";
import type { CursorProviderConfig } from "./config.js";
import { CURSOR_HOST_DEADLINE_MS } from "./cursor-host-connection.js";
import type { CursorSessionError } from "./cursor-session.js";
import { ok } from "./result.js";

/** The settings that stay the same from the first start of the route to a restart of the relay. */
export function cursorRestartSettings(cursor: CursorProviderConfig) {
  const { requestTimeoutMs, streamIdleTimeoutMs, maxConversationTokens, toolCallWindowMs,
    maxConversations, conversationIdleMs, maxConcurrentRuns } = cursor;
  return { requestTimeoutMs, streamIdleTimeoutMs, maxConversationTokens, toolCallWindowMs,
    maxConversations, conversationIdleMs, maxConcurrentRuns };
}

export type CursorRestartSettings = ReturnType<typeof cursorRestartSettings>;

/** The time for the folders and the sign-in check of a start. */
const START_MARGIN_MS = 5_000;

export const CURSOR_ENGINE_LIMITS = {
  maxHeldCalls: 32,
  maxTurnCalls: 256,
  maxPromptBytes: 4 * 1024 * 1024,
  /** The cap of the config can change during a chat, so each request brings it in max_tokens. */
  maxRunOutputTokens: 128_000,
  /** Longer than each limit of the host together, so that the user gets the true cause and not start_timeout. */
  startTimeoutMs: CURSOR_HOST_DEADLINE_MS.start + CURSOR_HOST_DEADLINE_MS.create + START_MARGIN_MS,
} as const;

/** A held run counts against maxConcurrentRuns. Each chat has one session, so both have the same limit. */
export const cursorEngineLimits = (settings: CursorRestartSettings): AcpConversationLimits => {
  const { requestTimeoutMs, streamIdleTimeoutMs, toolCallWindowMs, maxConversations, conversationIdleMs, maxConcurrentRuns } = settings;
  const { maxHeldCalls, maxPromptBytes, maxRunOutputTokens, startTimeoutMs } = CURSOR_ENGINE_LIMITS;
  return { requestTimeoutMs, streamIdleTimeoutMs, toolCallWindowMs, maxConversations, conversationIdleMs,
    maxLiveProcesses: maxConversations, maxActivePrompts: maxConcurrentRuns,
    maxHeldCalls, maxPromptBytes, maxRunOutputTokens, startTimeoutMs };
};

export const CURSOR_POLICY: AcpConversationPolicy<never, CursorSessionError> = {
  toolIdPrefix: "toolu_", conversationIdPrefix: "cursor-",
  // The model check of the route gives the final ID.
  resolveModel: (model) => model,
  bridgeTool: (call) => typeof call?.name === "string" ? call.name : undefined,
  admitPermission: ({ tool, tools }) => tools?.has(tool) === true,
  // The strictest form: each final status of a held call ends the chat.
  finalStatus: ({ status }, open, held) => open < held && status !== "pending",
  countsAsReportedCall: (_name, free) => !free, finishedCalls: "prompt", restartKeepsLimits: false,
  usageScope: "prompt", limitScope: "reply", fullSlots: "release_oldest_held", rotation: true, usageSource: "session",
  maxTurnCalls: CURSOR_ENGINE_LIMITS.maxTurnCalls, lostResults: () => "restart", unmatchedResults: "end", callKey: "id",
  // An equal request must not send a refused text again.
  repeat: "any", rememberFailure: (error) => error === "provider_refused",
  // The host client keeps a start fault for 30 s. A fault of one chat must not stop the other chats.
  keepStartFault: () => false,
  reuseAfterCancel: true, classifyEnd: (end) => ok(end),
};
