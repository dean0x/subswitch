import assert from "node:assert/strict";
import type { CursorErrorCode } from "./cursor-errors.js";
import type { CursorArgv, CursorProcess, CursorRunner, WorkspaceDir } from "./cursor-runner.js";
import { err, ok, type Result } from "./result.js";

const MAX_SHUTDOWN_MS = 3_000;
const MAX_USAGE_WAIT_MS = 500;

type Cleanup = () => void | Promise<void>;

interface Options {
  readonly maxConcurrentRuns: number;
  /** The workspace owner removes both the workspace and its per-chat config folder. */
  readonly removeWorkspace: (workspace: WorkspaceDir) => void | Promise<void>;
  readonly conversations: { readonly closeAll: Cleanup };
  readonly usage: { readonly flush: Cleanup };
}

const settle = async (cleanup: Cleanup): Promise<void> => {
  try { await cleanup(); }
  catch { /* Faults at a cleanup boundary must not prevent the remaining cleanup. */ }
};

const withDeadline = async (ms: number, run: (deadline: Promise<void>) => Promise<void>): Promise<void> => {
  if (ms === 0) return run(Promise.resolve());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  try { await run(deadline); }
  finally { clearTimeout(timer); }
};

/** Own the live process handles and unadopted workspaces for one relay. */
export class CursorRegistry {
  private readonly live = new Set<CursorProcess>();
  private readonly workspaces = new Map<WorkspaceDir, Promise<void> | null>();
  private readonly legs = new Set<Promise<void>>();
  private closing: Promise<void> | undefined;

  constructor(private readonly options: Options) {
    assert(Number.isSafeInteger(options.maxConcurrentRuns) && options.maxConcurrentRuns > 0,
      "maxConcurrentRuns must be a positive integer");
  }

  get closed(): boolean { return this.closing !== undefined; }

  start(runner: CursorRunner, form: CursorArgv): Result<CursorProcess, CursorErrorCode> {
    if (this.closed) return err("relay_shutting_down");
    // The one shared preflight may outlive all requests that awaited it.
    if (this.live.size > this.options.maxConcurrentRuns) return err("concurrent_runs_exceeded");
    const started = runner.start(form);
    if (!started.ok) return started;
    const group = started.value;
    this.live.add(group);
    const forget = (): void => { this.live.delete(group); };
    void group.exited.then(forget, forget);
    return started;
  }

  registerWorkspace(workspace: WorkspaceDir): Result<void, CursorErrorCode> {
    if (this.closed) return err("relay_shutting_down");
    if (this.workspaces.size >= this.options.maxConcurrentRuns) return err("concurrent_runs_exceeded");
    if (!this.workspaces.has(workspace)) this.workspaces.set(workspace, null);
    return ok(undefined);
  }

  /** Call after the chat map accepts this workspace. Pass the same pair that was registered. */
  adoptWorkspace(workspace: WorkspaceDir): void {
    if (this.workspaces.get(workspace) === null) this.workspaces.delete(workspace);
  }

  /** Share a removal between the request's finally path and shutdown. */
  removeWorkspace(workspace: WorkspaceDir): Promise<void> {
    const pending = this.workspaces.get(workspace);
    if (pending !== null) return pending ?? Promise.resolve();
    const removal = Promise.resolve().then(() => settle(() => this.options.removeWorkspace(workspace)))
      .finally(() => { this.workspaces.delete(workspace); });
    this.workspaces.set(workspace, removal);
    return removal;
  }

  /** Call the returned function after the record is queued, or if the run never starts. */
  registerLeg(): Result<() => void, CursorErrorCode> {
    if (this.closed) return err("relay_shutting_down");
    if (this.legs.size >= this.options.maxConcurrentRuns) return err("concurrent_runs_exceeded");
    let queued = (): void => {};
    const pending = new Promise<void>((resolve) => { queued = resolve; });
    this.legs.add(pending);
    return ok(() => { this.legs.delete(pending); queued(); });
  }

  closeAll(boundMs: number): Promise<void> {
    const ms = Number.isFinite(boundMs) ? Math.min(MAX_SHUTDOWN_MS, Math.max(0, Math.floor(boundMs))) : 0;
    this.closing ??= Promise.resolve().then(() => withDeadline(ms, (deadline) => this.drain(deadline)));
    return this.closing;
  }

  private async drain(deadline: Promise<void>): Promise<void> {
    const groups = [...this.live];
    // Each handle owns the SIGTERM and SIGKILL sequence, including its grace timer.
    for (const group of groups) void settle(() => group.killGroup());
    await Promise.race([Promise.allSettled(groups.map((group) => group.exited)), deadline]);

    if (this.legs.size > 0) {
      await withDeadline(MAX_USAGE_WAIT_MS, async (limit) => {
        await Promise.race([Promise.all(this.legs), deadline, limit]);
      });
    }

    const removals = [...this.workspaces.keys()].map((workspace) => this.removeWorkspace(workspace));
    removals.push(Promise.resolve().then(() => settle(() => this.options.conversations.closeAll())));
    await Promise.race([Promise.all(removals), deadline]);
    await Promise.race([settle(() => this.options.usage.flush()), deadline]);
  }
}

export const registeredRunner = (runner: CursorRunner, registry: CursorRegistry): CursorRunner => ({
  start: (form) => registry.start(runner, form),
});
