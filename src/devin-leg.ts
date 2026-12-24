import type { ServerResponse } from "node:http";
import { createAcpBridge } from "./acp-bridge.js";
import { createAcpClient, type AcpClock, type AcpFact } from "./acp-client.js";
import { createAcpConversations, type AcpConversationDeps, type AcpConversationLimits } from "./acp-conversation.js";
import { createAcpLeg, replyAcpFailure, type AcpLegRuntime } from "./acp-leg.js";
import { ACP_FIXED_LIMITS } from "./acp-limits.js";
import { AcpUsageRecorder } from "./acp-usage.js";
import type { AcpStartTime, AcpWorkspaceOptions } from "./acp-workspace.js";
import { DEVIN_ERRORS, devinErrorReply } from "./devin-errors.js";
import { devinProfile } from "./devin-profile.js";
import type { DevinProcess, DevinRunner } from "./devin-runner.js";
import { prepareDevinWorkspaces, withDevinCommandFolders, type DevinWorkspace } from "./devin-workspace.js";
import type { Logger } from "./logger.js";
import { err, ok, type Result } from "./result.js";

export type DevinLegError = keyof typeof DEVIN_ERRORS;
export interface DevinLegProbe extends Pick<AcpConversationDeps<DevinLegError>, "admitResults" | "admitTools"> {
  readonly admitPrompt?: () => boolean;
  readonly onUsage?: AcpConversationDeps<DevinLegError>["recordUsage"];
  readonly onFact?: (fact: AcpFact) => void;
  readonly onError?: (error: DevinLegError) => void;
}

export const DEVIN_MCP_PATH = "/__subswitch/devin/mcp";
export const createDevinBridge = () => createAcpBridge<DevinLegError>({ path: DEVIN_MCP_PATH,
  capabilityHeader: "x-subswitch-capability", requestRefused: "Invalid request",
  callRefused: "Subswitch did not accept this tool call. It did not run.", methodNotFound: "Method not found" });

type Runtime = AcpLegRuntime<DevinWorkspace, DevinLegError, undefined>;
export interface DevinLegRuntime {
  readonly runner: Pick<DevinRunner, "start">;
  readonly port: number;
  readonly stateDir: string;
  readonly workspaceOptions?: AcpWorkspaceOptions;
  readonly processIdentity: { readonly startTime: AcpStartTime; readonly gone: (pid: number) => boolean };
}
interface DevinLegSettings {
  readonly bridge: Pick<ReturnType<typeof createDevinBridge>, "bind">;
  readonly limits: AcpConversationLimits & { readonly holdTimeoutMs: number };
  readonly pingIntervalMs: number;
  readonly logger: Pick<Logger, "log">;
  readonly clock?: AcpClock;
  readonly now?: () => number;
  readonly probe?: DevinLegProbe;
  readonly onStart?: () => void;
}
type DevinLegOptions = DevinLegSettings & (DevinLegRuntime | {
  readonly prepare: () => Promise<Result<DevinLegRuntime, DevinLegError>>;
});

export const replyDevinFailure = (res: ServerResponse, error: DevinLegError): void =>
  replyAcpFailure(res, DEVIN_ERRORS[error]);

const startRunner = ({ runner, stateDir, processIdentity }: DevinLegRuntime): Runtime["runner"] => ({
  start: async (_cwd, signal, { model, workspace }) => {
    let child: DevinProcess | undefined;
    const started = await withDevinCommandFolders(stateDir, async versionFolders => {
      const result = await runner.start({ kind: "acp", modelId: model, folders: workspace, versionFolders }, signal);
      if (result.ok) child = result.value;
      return result;
    });
    if (!started.ok || started.value.pid === undefined) {
      child?.killGroup();
      await child?.exited;
      if (started.ok) return err("start_failed");
      const fault = started.error;
      return fault.code === "version_unsupported"
        ? { ok: false, error: fault.code, detail: devinErrorReply(fault).text } : err(fault.code);
    }
    const pid = started.value.pid;
    return ok({ ...started.value, identity: { pid,
      startTime: processIdentity.startTime(pid, ACP_FIXED_LIMITS.processStartCheckMs).catch(() => err("query_failed" as const)),
      gone: () => processIdentity.gone(pid) } });
  },
});

export const createDevinLeg = (options: DevinLegOptions) => {
  const { limits, bridge, clock } = options;
  const { client, conversation, messageIdPrefix, events, usageStem } = devinProfile;
  return createAcpLeg<DevinWorkspace, DevinLegError, undefined>({
    errors: DEVIN_ERRORS, events, messageIdPrefix, limits, bind: bridge.bind,
    createClient: (child, deps) => createAcpClient<DevinLegError>(child, client, { ...deps,
      tools: deps.permissionTools, ...(clock === undefined ? {} : { clock }) }),
    createConversations: deps => createAcpConversations(limits, {
      ...deps, ...(clock === undefined ? {} : { now: clock.now, schedule: (ms, run) => clock.schedule(run, ms) }),
    }, conversation),
    createRecorder: (dir, ownerPort, logger) => new AcpUsageRecorder(dir, ownerPort, logger,
      { stem: usageStem, droppedCode: events.usageRecordingDropped, unavailableCode: events.usageRecordingUnavailable }),
    repeatFailure: (code, detail) => ({ error: "request_already_failed", detail: detail ?? DEVIN_ERRORS[code].text }),
  }, {
    ...options,
    prepare: async () => {
      const ready = "prepare" in options ? await options.prepare() : ok(options);
      if (!ready.ok) return ready;
      const { stateDir, port, workspaceOptions } = ready.value;
      const prepared = await prepareDevinWorkspaces(stateDir, port, workspaceOptions);
      if (!prepared.ok) return err(prepared.error.code);
      const { checkControls, confirmHooks, ...workspaces } = prepared.value;
      const controls: Runtime["controls"] = {
        checkControls: async (workspace, phase) => {
          // Check the config after the wait, so a rewrite before the first prompt can not remove a hook.
          const confirmed = phase === "prompt" ? await confirmHooks(workspace) : ok(undefined);
          if (!confirmed.ok) return err(confirmed.error.code);
          return (await checkControls(workspace)).ok ? ok(undefined) : err("controls_unavailable");
        },
        afterPrompt: async () => ok(undefined), readStopEvidence: async () => undefined, initialStopEvidence: undefined,
      };
      return ok({ workspaces: { ...workspaces, check: checkControls }, controls, runner: startRunner(ready.value), stateDir, port });
    },
  });
};
