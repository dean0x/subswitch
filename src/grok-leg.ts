import type { ServerResponse } from "node:http";
import { createAcpBridge, type AcpBridgeTurn } from "./acp-bridge.js";
import { createAcpClient, type AcpClock } from "./acp-client.js";
import { createAcpConversations, type AcpConversationLimits } from "./acp-conversation.js";
import { createAcpLeg, replyAcpFailure, type AcpLegRuntime } from "./acp-leg.js";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { AcpUsageRecorder } from "./acp-usage.js";
import { workspaceClock, type AcpStartTime, type AcpWorkspaceOptions } from "./acp-workspace.js";
import { GROK_KEEPALIVE_MS } from "./grok-contract.js";
import { GROK_ERRORS } from "./grok-errors.js";
import type { GrokGuard, GrokGuardRecord } from "./grok-guard.js";
import { createGrokChecks, grokProfile } from "./grok-profile.js";
import type { GrokRunner } from "./grok-runner.js";
import { HOOK_POLL_MS, HOOK_PROOF_MS, prepareGrokWorkspaces, type GrokWorkspace, type GrokWorkspaces } from "./grok-workspace.js";
import type { Logger } from "./logger.js";
import { err, ok, type Result } from "./result.js";

export type GrokLegError = keyof typeof GROK_ERRORS;

export const GROK_MCP_PATH = "/__subswitch/grok/mcp";
export const createGrokBridge = (keepAliveMs: number = GROK_KEEPALIVE_MS) => createAcpBridge<GrokLegError>({
  path: GROK_MCP_PATH, keepAliveMs, capabilityHeader: "x-subswitch-capability", requestRefused: "Invalid request",
  callRefused: "Subswitch did not accept this tool call. It did not run.", methodNotFound: "Method not found" });

type Runtime = AcpLegRuntime<GrokWorkspace, GrokLegError, undefined>;
export interface GrokLegRuntime {
  readonly runner: Pick<GrokRunner, "start">;
  readonly port: number;
  readonly stateDir: string;
  readonly workspaceOptions?: AcpWorkspaceOptions;
  readonly processIdentity: { readonly startTime: AcpStartTime; readonly gone: (pid: number) => boolean };
}
interface GrokLegSettings {
  readonly bridge: Pick<ReturnType<typeof createGrokBridge>, "bind">;
  readonly guard: GrokGuard;
  readonly limits: AcpConversationLimits & { readonly holdTimeoutMs: number };
  readonly pingIntervalMs: number;
  readonly logger: Pick<Logger, "log">;
  readonly clock?: AcpClock;
  readonly now?: () => number;
  readonly onStart?: () => void;
}
type GrokLegOptions = GrokLegSettings & (GrokLegRuntime | {
  readonly prepare: () => Promise<Result<GrokLegRuntime, GrokLegError>>;
});

export const replyGrokFailure = (res: ServerResponse, error: GrokLegError): void =>
  replyAcpFailure(res, GROK_ERRORS[error]);

type Bind = ReturnType<typeof createGrokBridge>["bind"];
type GuardedRecord = Pick<GrokGuardRecord, "take" | "end">;

/**
 * Bind a chat to the bridge with its guard record. A call reaches the client only if the guard permitted a call with this
 * name and input. The record ends with the binding, and when the program ends.
 */
export const guardedBind = (bind: Bind, recordOf: (bridgeName: string) => GuardedRecord | undefined): Bind => owner => {
  // A chat with no record has no permission.
  const record = recordOf(owner.bridgeName);
  if (record === undefined) return err("controls_unavailable");
  // The bridge compares the object, so one turn always has the same wrapper.
  const guarded = new WeakMap<object, AcpBridgeTurn<GrokLegError>>();
  const currentTurn = (): AcpBridgeTurn<GrokLegError> | undefined => {
    const turn = owner.currentTurn();
    if (turn === undefined) return undefined;
    const wrapped = guarded.get(turn) ?? { ...turn,
      hold: call => record.take(call.name, call.input) ? turn.hold(call) : err("controls_unavailable") };
    guarded.set(turn, wrapped);
    return wrapped;
  };
  const bound = bind({ ...owner, currentTurn });
  if (!bound.ok) return bound;
  void owner.process.exited.then(record.end);
  return ok({ server: bound.value.server, revoke: () => { record.end(); bound.value.revoke(); } });
};

interface Chat {
  readonly guard: GrokGuardRecord;
  readonly checks: ReturnType<typeof createGrokChecks>;
}

const startRunner = ({ runner, processIdentity }: GrokLegRuntime): Runtime["runner"] => ({
  start: async (_cwd, signal, { workspace }) => {
    const started = await runner.start(workspace, signal);
    if (!started.ok) return err(started.error);
    const child = started.value;
    const { pid } = child;
    if (pid === undefined) {
      child.killGroup();
      await child.exited;
      return err("start_failed");
    }
    return ok({ ...child, identity: { pid,
      startTime: processIdentity.startTime(pid, ACP_FIXED_LIMITS.processStartCheckMs).catch(() => err("query_failed" as const)),
      gone: () => processIdentity.gone(pid) } });
  },
});

export const createGrokLeg = (options: GrokLegOptions) => {
  const { limits, bridge, guard, logger, clock } = options;
  const { conversation, messageIdPrefix, events, usageStem } = grokProfile;
  /** The live chats by bridge name. A chat reads only its own entry. */
  const chats = new Map<string, Chat>();

  /** Wait for the proof that the start hook ran and for a tool list that passes. A ready start does not wait. */
  const confirmStart = async (workspace: GrokWorkspace, confirmHooks: GrokWorkspaces["confirmHooks"],
    time: NonNullable<AcpWorkspaceOptions["clock"]>): Promise<Result<void, GrokLegError>> => {
    const chat = chats.get(workspace.bridgeName);
    if (chat === undefined) return err("controls_unavailable");
    const deadline = time.now() + HOOK_PROOF_MS;
    const confirmed = await confirmHooks(workspace);
    if (!confirmed.ok) return err(confirmed.error.code);
    let listed = chat.checks.admitPrompt();
    for (let i = 0; i < HOOK_PROOF_MS / HOOK_POLL_MS && !listed && chats.has(workspace.bridgeName) && time.now() < deadline; i++) {
      await time.wait(HOOK_POLL_MS);
      listed = chat.checks.admitPrompt();
    }
    return listed ? ok(undefined) : err("tool_list_unknown");
  };

  return createAcpLeg<GrokWorkspace, GrokLegError, undefined>({
    errors: GROK_ERRORS, events, messageIdPrefix, limits,
    bind: guardedBind(bridge.bind, name => chats.get(name)?.guard),
    createClient: (child, deps) => createAcpClient<GrokLegError>(child,
      { ...grokProfile.client, ...(chats.get(deps.bridgeName)?.checks ?? createGrokChecks(deps.bridgeName, logger, () => false)).client },
      { ...deps, tools: deps.permissionTools, ...(clock === undefined ? {} : { clock }) }),
    createConversations: deps => createAcpConversations(limits, {
      ...deps, ...(clock === undefined ? {} : { now: clock.now, schedule: (ms, run) => clock.schedule(run, ms) }),
    }, conversation),
    createRecorder: (dir, ownerPort, recorderLogger) => new AcpUsageRecorder(dir, ownerPort, recorderLogger,
      { stem: usageStem, droppedCode: events.usageRecordingDropped, unavailableCode: events.usageRecordingUnavailable }),
    repeatFailure: (code, detail) => ({ error: "request_already_failed", detail: detail ?? GROK_ERRORS[code].text }),
  }, {
    ...options,
    prepare: async () => {
      const ready = "prepare" in options ? await options.prepare() : ok(options);
      if (!ready.ok) return ready;
      const { stateDir, port, workspaceOptions } = ready.value;
      const prepared = await prepareGrokWorkspaces(stateDir, port, { guard, maxHeldCalls: limits.maxHeldCalls }, workspaceOptions);
      if (!prepared.ok) return err(prepared.error.code);
      const { create, remove, markPending, markStarted, checkControls, confirmHooks } = prepared.value;
      const workspaces: Runtime["workspaces"] = {
        create: async tools => {
          const created = await create(tools);
          if (!created.ok) return created;
          const { bridgeName, guard } = created.value;
          chats.set(bridgeName, { guard, checks: createGrokChecks(bridgeName, logger, guard.takeRefusal) });
          return created;
        },
        check: checkControls, markPending, markStarted,
        remove: workspace => { chats.delete(workspace.bridgeName); return remove(workspace); },
      };
      const controls: Runtime["controls"] = {
        checkControls: async (workspace, phase) => {
          // Check the files after the wait, so a rewrite before the first prompt can not remove a hook.
          const confirmed = phase === "prompt"
            ? await confirmStart(workspace, confirmHooks, workspaceOptions?.clock ?? workspaceClock) : ok(undefined);
          if (!confirmed.ok) return confirmed;
          return (await checkControls(workspace)).ok ? ok(undefined) : err("controls_unavailable");
        },
        afterPrompt: async workspace => {
          const chat = chats.get(workspace.bridgeName);
          if (chat === undefined) return err("controls_unavailable");
          chat.guard.endPrompt();
          return chat.checks.endPrompt() ? ok(undefined) : err("builtin_tool_blocked");
        },
        checkOwnCalls: workspace => chats.get(workspace.bridgeName)?.checks.endPrompt() === true,
        readStopEvidence: async () => undefined, initialStopEvidence: undefined,
      };
      return ok({ workspaces, controls, runner: startRunner(ready.value), stateDir, port });
    },
  });
};
