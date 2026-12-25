import type { ServerResponse } from "node:http";
import { createAcpConversations } from "./acp-conversation.js";
import { createAcpReplyLeg, replyAcpFailure } from "./acp-leg.js";
import { CURSOR_SESSION_ERRORS, type CursorModelReply } from "./cursor-errors.js";
import { checkCursorModel, countCursorTokens, type CursorLegLimits } from "./cursor-handler.js";
import type { CursorHost } from "./cursor-host.js";
import type { CursorHostClock } from "./cursor-host-connection.js";
import { cursorModelLookups, type CursorSdkLookups } from "./cursor-models.js";
import { CURSOR_POLICY, cursorEngineLimits, type CursorRestartSettings } from "./cursor-profile.js";
import { startCursorSession, type CursorCarry, type CursorSessionError, type CursorSessionOptions } from "./cursor-session.js";
import { toCursorUsage, type CursorUsageSample } from "./cursor-usage.js";
import type { Logger } from "./logger.js";
import { object } from "./plain-object.js";
import type { ProviderHandler } from "./provider-handler.js";
import { respondJson } from "./provider-transport.js";
import { err, type Result } from "./result.js";

interface CursorLegOptions extends Pick<CursorSessionOptions, "rotateModelSteps"> {
  readonly settings: CursorRestartSettings;
  readonly pingIntervalMs: number;
  readonly clock: CursorHostClock;
  readonly logger: Pick<Logger, "log">;
  /** Give the host client of the relay. Only the start of a chat asks for it. */
  readonly host: () => Result<CursorHost, "host_start_failed">;
  /** The first request that passes all checks starts the leg. */
  readonly onStart: () => void;
  readonly recordUsage: (sample: CursorUsageSample) => void;
  readonly catalog?: CursorSdkLookups;
}

/** The chats of the route. They stay alive over a config change. */
export const createCursorLeg = ({
  settings, pingIntervalMs, clock, logger, host, onStart, recordUsage, catalog = cursorModelLookups, ...sessionLimits
}: CursorLegOptions) => createAcpReplyLeg<CursorSessionError, never, CursorCarry>({
  errors: CURSOR_SESSION_ERRORS, messageIdPrefix: "msg_cursor_",
  createConversations: (deps) =>
    createAcpConversations<CursorSessionError, never, CursorCarry>(cursorEngineLimits(settings), deps, CURSOR_POLICY),
}, {
  pingIntervalMs, logger, onStart, now: clock.now, schedule: clock.after,
  start: async (context) => {
    const model = catalog.selection(context.model);
    if (model === undefined) return err("model_unavailable");
    const client = host();
    if (!client.ok) return client;
    return startCursorSession(context, { host: client.value, clock, logger, model, ...sessionLimits,
      conversationIdleMs: settings.conversationIdleMs, maxConversationTokens: settings.maxConversationTokens });
  },
  recordUsage: (sample) => { recordUsage(toCursorUsage(sample)); },
});
export type CursorLeg = ReturnType<typeof createCursorLeg>;

/** Lower max_tokens to the cap. The engine refuses a wrong type, so such a body goes on with no change. */
const capOutput = (body: unknown, cap: number): unknown => {
  const request = object(body);
  const asked = request?.max_tokens;
  return typeof asked === "number" && Number.isSafeInteger(asked) && asked > cap ? { ...request, max_tokens: cap } : body;
};

interface CursorViewOptions {
  /** The leg that serves all views after the first start. */
  readonly leg: () => CursorLeg;
  readonly isClosing: () => boolean;
  readonly close: () => Promise<void>;
  readonly logger: Pick<Logger, "log">;
  readonly catalog?: CursorSdkLookups;
}

/** The route with the paid access and the output cap of one config. Each request brings both to the shared leg. */
export const createCursorView = (
  { leg, isClosing, close, logger, catalog }: CursorViewOptions, limits: CursorLegLimits,
): ProviderHandler => {
  const refuse = (res: ServerResponse, row: CursorModelReply | typeof CURSOR_SESSION_ERRORS.relay_shutting_down): void => {
    logger.log("warn", row.event);
    replyAcpFailure(res, row);
  };
  const canReply = (res: ServerResponse): boolean => {
    if (res.destroyed || res.writableEnded) return false;
    if (!isClosing()) return true;
    refuse(res, CURSOR_SESSION_ERRORS.relay_shutting_down);
    return false;
  };
  return {
    async handleMessages(req, res, raw, parsed, model) {
      if (!canReply(res)) return undefined;
      const checked = checkCursorModel(parsed, model, limits, catalog);
      if (!checked.ok) {
        // No run can use the refused result.
        leg().endHeldBy(parsed);
        refuse(res, checked.error);
        return undefined;
      }
      const { model: id, droppedEffort, maxRunOutputTokens } = checked.value;
      if (droppedEffort !== undefined) logger.log("warn", "unsupported_effort_dropped", { provider: "cursor", effort: droppedEffort });
      // The leg gives no outcome, so a missing sign-in never sends the request to another provider.
      return leg().handleMessages(req, res, raw, capOutput(parsed, maxRunOutputTokens), id);
    },
    handleCountTokens(_req, res, raw) {
      if (canReply(res)) respondJson(res, 200, JSON.stringify(countCursorTokens(raw)));
    },
    close,
  };
};
