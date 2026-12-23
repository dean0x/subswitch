import type { ServerResponse } from "node:http";
import { createAcpLeg, replyAcpFailure, type AcpLegRuntime } from "./acp-leg.js";
import { createAgyAcp, type AgyAcpFact } from "./agy-acp.js";
import { agyBridgeKey, type AgyHookEvidence, type AgyPrevention } from "./agy-controls.js";
import { createAgyConversations, type AgyConversationDeps } from "./agy-conversation.js";
import { AGY_ERRORS, type AgyErrorCode } from "./agy-errors.js";
import type { AgyMcp } from "./agy-mcp.js";
import type { AgyRunner } from "./agy-runner.js";
import { AgyUsageRecorder } from "./agy-usage.js";
import type { AgyWorkspace, AgyWorkspaces } from "./agy-workspace.js";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { AGY_EVENTS } from "./provider-events.js";
import { err, ok, type Result } from "./result.js";

export interface AgyLegRuntime {
  readonly runner: Pick<AgyRunner, "start">;
  readonly workspaces: AgyWorkspaces;
  readonly port: number;
  readonly stateDir: string;
}

export interface AgyLegProbe {
  readonly admitPrompt: () => boolean;
  readonly admitResults: NonNullable<AgyConversationDeps["admitResults"]>;
  readonly admitTools?: AgyConversationDeps["admitTools"];
  readonly onCleanCancel?: AgyConversationDeps["onCleanCancel"];
  readonly onPrevention?: AgyConversationDeps["reportPrevention"];
  readonly onUsage?: AgyConversationDeps["recordUsage"];
  readonly onFact?: (fact: AgyAcpFact) => void;
  readonly onError?: (error: AgyErrorCode) => void;
  readonly awaitRefusal?: AgyConversationDeps["awaitRefusal"];
}

interface AgyLegOptions {
  readonly probe?: AgyLegProbe;
  readonly prepare: () => Promise<Result<AgyLegRuntime, AgyErrorCode>>;
  readonly mcp: Pick<AgyMcp, "bind">;
  readonly provider: Config["providers"]["agy"];
  readonly pingIntervalMs: number;
  readonly logger: Pick<Logger, "log">;
  readonly now?: () => number;
  readonly scheduleGroupCheck?: (ms: number, check: () => void) => () => void;
  readonly onStart?: () => void;
  readonly onPrevention?: (result: AgyPrevention, hook: AgyHookEvidence) => void;
}

export const replyAgyFailure = (res: ServerResponse, error: AgyErrorCode, detail?: string): void =>
  replyAcpFailure(res, AGY_ERRORS[error], detail);

type Runtime = AcpLegRuntime<AgyWorkspace, AgyErrorCode, AgyHookEvidence>;
const controls = (workspaces: AgyWorkspaces): Runtime["controls"] => ({
  initialStopEvidence: "evidence_unavailable",
  readStopEvidence: async (workspace) => (await workspaces.readEvidence(workspace)).status,
  checkControls: async (workspace, phase) => {
    if (!(await workspaces.check(workspace)).ok) return err("controls_unavailable");
    const evidence = await workspaces.readEvidence(workspace, phase !== "answer");
    if (evidence.status === "deny_present") return err("builtin_tool_blocked");
    if (evidence.status !== "no_deny_record") return err("controls_unavailable");
    if (typeof phase !== "string") {
      const needed = new Map<string, number>();
      for (const name of phase) {
        const key = agyBridgeKey(workspace.bridgeName, name);
        const count = (needed.get(key) ?? 0) + 1;
        if ((evidence.allows.get(key) ?? 0) < count) return err("controls_unavailable");
        needed.set(key, count);
      }
    }
    return ok(undefined);
  },
  afterPrompt: async (workspace) => {
    // A denial does not prove that agy stopped the tool.
    const evidence = await workspaces.readEvidence(workspace);
    if (evidence.status === "deny_present") return err("builtin_tool_blocked");
    return evidence.status === "evidence_unavailable" ? err("controls_unavailable") : ok(undefined);
  },
});

export const createAgyLeg = ({ provider, mcp, probe, onPrevention, prepare, ...options }: AgyLegOptions) =>
  createAcpLeg<AgyWorkspace, AgyErrorCode, AgyHookEvidence>({
    errors: AGY_ERRORS, events: AGY_EVENTS, messageIdPrefix: "msg_agy_", limits: provider,
    bind: (owner) => mcp.bind(owner), createClient: createAgyAcp,
    createConversations: (deps) => createAgyConversations(provider, {
      ...deps,
      reportPrevention: (result, hook, searchWeb) => {
        options.logger.log("warn", result === "refused_by_agy" ? AGY_EVENTS.refusedByAgy : AGY_EVENTS.preventionUnknown);
        onPrevention?.(result, hook);
        probe?.onPrevention?.(result, hook, searchWeb);
      },
    }),
    createRecorder: (stateDir, port, logger) => new AgyUsageRecorder(stateDir, port, logger),
  }, {
    ...options, ...(probe === undefined ? {} : { probe }),
    prepare: async () => {
      const ready = await prepare();
      return ready.ok ? ok({ ...ready.value, controls: controls(ready.value.workspaces) }) : ready;
    },
  });
