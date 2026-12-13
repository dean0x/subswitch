import { DEFAULT_PORT } from "./config.js";
import { PortSchema } from "./init.js";
import {
  classifyRelay, readBootTail, removeOwnHandoverRequest, StopRequestLabelSchema, writeHandoverRequest,
  type ClassifyRelayDeps, type HandoverRequest, type RelayRecord,
} from "./relay-record.js";
import type { StopRelayDeps } from "./relay-stop.js";

const POLL_MS = 200;
const WAIT_MS = 35_000;
const MAX_OS_PID = 0x7fff_ffff;

export interface RestartRelayDeps extends Pick<StopRelayDeps, "home" | "port" | "label" | "pid" | "clock" | "sleep" | "loadConfig" | "out" | "errOut"> {
  readonly version: string;
  readonly execPath: string;
  readonly entry: string | undefined;
  readonly kill: (pid: number, signal: 0 | "SIGUSR2") => boolean;
  readonly requestHealth: NonNullable<ClassifyRelayDeps["requestHealth"]>;
}

type ExitCode = 0 | 1 | 3 | 4;
const hasCode = (error: unknown, code: string): boolean => error instanceof Error && "code" in error && error.code === code;

export async function restartRelay(d: RestartRelayDeps): Promise<ExitCode> {
  function refuse<C extends Exclude<ExitCode, 0>>(code: C, message: string): C {
    d.errOut(`subswitch: ${message}`);
    return code;
  }
  const label = StopRequestLabelSchema.optional().safeParse(d.label);
  if (!label.success) return refuse(1, "invalid --by: use 1 to 32 lowercase letters, digits, dots, underscores or dashes");
  const loaded = d.port === undefined ? d.loadConfig({ allowProjectPort: false }) : undefined;
  const parsed = PortSchema.safeParse(d.port ?? (loaded?.ok ? loaded.value.config.port : DEFAULT_PORT));
  if (!parsed.success) return refuse(1, "invalid --port: expected an integer between 1 and 65535");
  const port = parsed.data;
  const failure = (message: string): 1 => {
    refuse(1, message);
    const tail = readBootTail(port, d.home);
    if (tail.ok && tail.value !== undefined) d.errOut(tail.value);
    return 1;
  };
  const identify = (signal?: AbortSignal) => classifyRelay(port, {
    home: d.home, requestHealth: d.requestHealth, confirmIdle: true,
    ...(signal === undefined ? {} : { signal }),
    isAlive(pid) {
      if (!Number.isSafeInteger(pid) || pid < 2 || pid > MAX_OS_PID || pid === d.pid) return false;
      try { return d.kill(pid, 0); } catch { return false; }
    },
  });
  const check = await identify();
  if (check.kind !== "verified") return refuse(4, `cannot restart the relay on port ${port}: ${check.kind}`);
  const previous = check.record;
  if (previous.managedBy === "launchd") return refuse(4, `launchd manages the relay on port ${port}; use the service restart command`);
  if (check.version !== previous.version) return refuse(4, `the relay version on port ${port} does not match its record`);
  if (!check.capabilities.handover) return refuse(3, `the relay on port ${port} does not support handover. Restart when no session is busy.`);
  const report = (result: "done" | "already_current", record: RelayRecord): 0 => {
    d.out(JSON.stringify({ result, pid: record.pid, version: record.version, previousPid: previous.pid, previousVersion: previous.version }));
    return 0;
  };
  if (previous.version === d.version) return report("already_current", previous);

  const requestedAt = new Date(d.clock.now()).toJSON();
  if (requestedAt === null || d.entry === undefined) return failure("could not prepare the restart request");
  const request: HandoverRequest = {
    targetPid: previous.pid, nonce: previous.nonce, expectedVersion: d.version,
    requesterPid: d.pid, requestedAt, execPath: d.execPath, entry: d.entry,
    ...(label.data === undefined ? {} : { label: label.data }),
  };
  const written = await writeHandoverRequest(port, d.home, request);
  if (!written.ok) return failure(`could not write the restart request on port ${port}`);
  const removeRequest = () => removeOwnHandoverRequest(port, d.home, written.value);
  const changed = () => refuse(4, `the relay on port ${port} changed before restart`);
  const latest = await identify();
  if (latest.kind !== "verified" || latest.record.pid !== previous.pid || latest.record.nonce !== previous.nonce ||
    latest.record.managedBy !== previous.managedBy || latest.record.version !== previous.version ||
    latest.version !== previous.version || !latest.capabilities.handover) {
    removeRequest();
    return changed();
  }
  try {
    if (!d.kill(previous.pid, "SIGUSR2")) {
      removeRequest();
      return changed();
    }
  } catch (error) {
    removeRequest();
    return hasCode(error, "ESRCH") ? changed() : failure(`could not signal the relay on port ${port}`);
  }

  const deadline = d.clock.monotonic() + WAIT_MS;
  for (let poll = 0; poll < WAIT_MS / POLL_MS; poll++) {
    const remaining = deadline - d.clock.monotonic();
    if (remaining <= 0) break;
    await d.sleep(Math.min(POLL_MS, remaining));
    const probeMs = Math.floor(deadline - d.clock.monotonic());
    if (probeMs <= 0) break;
    const next = await identify(AbortSignal.timeout(probeMs));
    if (d.clock.monotonic() >= deadline) break;
    if (next.kind === "verified" && next.record.pid !== previous.pid && next.record.nonce !== previous.nonce &&
      next.record.managedBy === "none" && next.record.version === d.version && next.version === d.version) {
      removeRequest();
      return report("done", next.record);
    }
  }
  removeRequest();
  return failure(`restart on port ${port} did not complete within ${WAIT_MS / 1000} seconds`);
}
