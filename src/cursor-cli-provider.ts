import type { ServerResponse } from "node:http";
import type { CursorProviderConfig } from "./config.js";
import { createCursorLegCore, replyCursorFailure } from "./cursor-cli-leg.js";
import { CursorConversations } from "./cursor-conversations.js";
import { CURSOR_ERRORS, CURSOR_START_RETRY_DELAY_MS, cursorStartupReply, isRetryableCursorStart, type CursorErrorCode } from "./cursor-errors.js";
import { countCursorTokens, prepareCursorRequest, type CursorLegLimits } from "./cursor-handler.js";
import { createCursorMcpPreflight } from "./cursor-mcp-list.js";
import type { CursorModelLookups } from "./cursor-models.js";
import { cursorRestartSettings, type CursorRestartSettings } from "./cursor-profile.js";
import { CursorRegistry, registeredRunner } from "./cursor-registry.js";
import type { CursorFolders, CursorRunner } from "./cursor-runner.js";
import { CursorUsageRecorder } from "./cursor-usage.js";
import { prepareCursorWorkspaces } from "./cursor-workspace.js";
import type { Logger } from "./logger.js";
import type { ProviderHandler } from "./provider-handler.js";
import { PROVIDER_SHUTDOWN_MS } from "./provider-lifecycle.js";
import { respondJson } from "./provider-transport.js";
import { err, ok, type Result } from "./result.js";
import { systemClock } from "./routing/clock.js";

export interface CursorStartup {
  readonly stateDir: string;
  readonly runnerFor: (folders: CursorFolders) => CursorRunner;
  readonly entryPath?: string;
  readonly probe?: Parameters<typeof createCursorLegCore>[0]["probe"];
}

export interface CursorCliDeps {
  readonly prepare: (port: number, binaryPath: string | undefined) => Promise<Result<CursorStartup, CursorErrorCode>>;
  readonly prepareWorkspaces?: typeof prepareCursorWorkspaces;
  readonly now?: () => number;
  readonly onStart?: (port: number) => void;
  readonly onClose?: () => void;
}

type CursorCore = ReturnType<typeof createCursorLegCore>;
type CursorReady = Result<CursorCore, CursorErrorCode>;

interface CursorViewState {
  readonly startup: () => Promise<CursorReady> | undefined;
  readonly isClosing: () => boolean;
  readonly close: () => Promise<void>;
}

export const createCursorHandlerView = (state: CursorViewState, limits: CursorLegLimits,
  logger: Pick<Logger, "log">, modelLookups?: CursorModelLookups): ProviderHandler => {
  const canReply = (res: ServerResponse): boolean => {
    if (res.destroyed || res.writableEnded) return false;
    if (!state.isClosing()) return true;
    replyCursorFailure(res, logger, CURSOR_ERRORS.relay_shutting_down);
    return false;
  };
  return {
    async handleMessages(_req, res, _raw, parsed, model, options) {
      if (!canReply(res)) return;
      const request = prepareCursorRequest(parsed, model, limits, modelLookups);
      if (!request.ok) { replyCursorFailure(res, logger, request.error); return; }

      let onClose = (): void => {};
      const disconnected = new Promise<null>((resolve) => {
        onClose = () => resolve(null);
        res.once("close", onClose);
      });
      const ready = await Promise.race([state.startup(), disconnected]).finally(() => res.off("close", onClose));
      if (ready === null || !canReply(res)) return;
      if (!ready?.ok) { replyCursorFailure(res, logger, cursorStartupReply(ready?.error ?? "state_folder")); return; }
      return ready.value.handlePrepared(res, request.value, options);
    },
    handleCountTokens(_req, res, raw) {
      if (canReply(res)) respondJson(res, 200, JSON.stringify(countCursorTokens(raw)));
    },
    close: state.close,
  };
};

export const createCursorCliProvider = (ownedPort: () => number | undefined, sweep: () => boolean,
  logger: Logger, deps: CursorCliDeps) => {
  let restartOnly: CursorRestartSettings | undefined;
  let stopPreparing: ((code: "startup_timeout" | "relay_shutting_down") => void) | undefined;
  let startup: Promise<CursorReady> | undefined;
  let retryAt: number | undefined;
  let closing: Promise<void> | undefined;
  let registry: CursorRegistry | undefined;
  const now = deps.now ?? systemClock.monotonic;
  const prepare = async (port: number, settings: CursorRestartSettings, signal: AbortSignal): Promise<CursorReady> => {
    const inputs = await deps.prepare(port, settings.binaryPath);
    if (!inputs.ok) return inputs;
    if (signal.aborted) return err("startup_timeout");
    const { stateDir, runnerFor, entryPath, probe } = inputs.value;
    const workspaces = await (deps.prepareWorkspaces ?? prepareCursorWorkspaces)(stateDir, port, {
      ...(entryPath === undefined ? {} : { entryPath }),
      onCleanupFault: () => logger.log("warn", CURSOR_ERRORS.state_folder.event),
      sweep,
    });
    if (!workspaces.ok) return workspaces;
    if (signal.aborted) return err("startup_timeout");
    const usage = new CursorUsageRecorder(stateDir, port, logger);
    const conversations = new CursorConversations({ maxConversations: settings.maxConversations,
      conversationIdleMs: settings.conversationIdleMs, now, onEvict: workspaces.value.remove });
    const nextRegistry = new CursorRegistry({ maxConcurrentRuns: settings.maxConcurrentRuns,
      removeWorkspace: workspaces.value.remove, conversations, usage });
    const runner = registeredRunner(runnerFor(workspaces.value.folders), nextRegistry);
    const core = createCursorLegCore({ provider: settings, runner, registry: nextRegistry, workspaces: workspaces.value, conversations,
      preflight: createCursorMcpPreflight(runner, now), usage, logger, probe });
    registry = nextRegistry;
    return ok(core);
  };
  const startCursor = (settings: CursorProviderConfig): Promise<CursorReady> | undefined => {
    if (closing !== undefined || stopPreparing !== undefined ||
        (startup !== undefined && (retryAt === undefined || now() < retryAt))) return startup;
    const port = ownedPort();
    if (port === undefined) return;
    deps.onStart?.(port);
    restartOnly ??= cursorRestartSettings(settings);
    retryAt = undefined;
    const abort = new AbortController();
    let stop = (_code: "startup_timeout" | "relay_shutting_down"): void => {};
    const stopped = new Promise<CursorReady>((resolve) => {
      stop = (code) => { abort.abort(); resolve(err(code)); };
    });
    stopPreparing = stop;
    const timer = setTimeout(() => stop("startup_timeout"), restartOnly.requestTimeoutMs).unref();
    // A deadline ends the reply wait. The workspace sweep can still have work to do.
    const prepared = prepare(port, restartOnly, abort.signal)
      .catch((): CursorReady => err("state_folder"))
      .finally(() => { stopPreparing = undefined; });
    startup = Promise.race([prepared, stopped]).then((ready) => {
      if (!ready.ok && isRetryableCursorStart(ready.error) && closing === undefined) retryAt = now() + CURSOR_START_RETRY_DELAY_MS;
      return ready;
    }).finally(() => clearTimeout(timer));
    return startup;
  };
  const close = (): Promise<void> => {
    deps.onClose?.();
    closing ??= registry?.closeAll(PROVIDER_SHUTDOWN_MS) ?? Promise.resolve();
    stopPreparing?.("relay_shutting_down");
    return closing;
  };
  const viewFor = (settings: CursorProviderConfig, limits: CursorLegLimits): ProviderHandler => createCursorHandlerView({
    startup: () => startCursor(settings),
    isClosing: () => closing !== undefined, close,
  }, limits, logger);
  return { get restartOnly() { return restartOnly; }, close, viewFor };
};
