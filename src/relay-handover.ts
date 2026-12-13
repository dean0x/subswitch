import { Server, Socket } from "node:net";
import { z } from "zod";
import { RelayNonceSchema, RelayPidSchema, RelayTimeSchema, RelayVersionSchema, readRelayRecordForOwner,
  sameRelayOwner, stageRelayRecord, type HandoverRequest, type RelayRecord } from "./relay-record.js";
import { ActionCapabilitySchema, actionDirectory, readActionControlOwner, stageActionControl, type ActionControlOwner } from "./routing/action-control.js";
import { err, ok, type Result } from "./result.js";

export const HANDOVER_ACK_MS = 8_000;
const HELLO_MS = 8_000;
const LISTENING_MS = 8_000;
export const RELAY_DRAIN_MS = 900_000;
const RELAY_DRAIN_GRACE_MS = 30_000;

// Both processes use the same host monotonic clock. Do not use process uptime or wall time.
export const handoverNow = (): number => Number(process.hrtime.bigint() / 1_000_000n);
export const HandoverParentMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("handle"), commitBy: z.int().positive() }),
  z.strictObject({ type: z.literal("ack") }),
  z.strictObject({ type: z.literal("abort") }),
]);
const identity = { pid: RelayPidSchema, nonce: RelayNonceSchema, version: RelayVersionSchema };
export const HandoverChildMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("hello"), ...identity }),
  z.strictObject({ type: z.literal("listening"), ...identity, startedAt: z.string().max(64).pipe(RelayTimeSchema),
    capability: ActionCapabilitySchema.nullable() }),
]);
export type HandoverParentMessage = Readonly<z.infer<typeof HandoverParentMessageSchema>>;
export type HandoverChildMessage = Readonly<z.infer<typeof HandoverChildMessageSchema>>;
export interface HandoverChild {
  readonly pid: number;
  isConnected(): boolean;
  observe(observer: { message(value: unknown): void; lost(): void; exit(): void }): () => void;
  send(message: HandoverParentMessage, handle?: Server): void;
  disconnect(): void;
  unref(): void;
  kill(): void;
}
export interface HandoverPublication {
  publishControl(allowed: () => boolean): Result<void, "unsafe_path">;
  publishRecord(allowed: () => boolean): Result<void, "unsafe_path">;
  restoreControl(): Result<void, "unsafe_path">;
  discard(): Promise<void>;
}
export async function stageHandoverPublication(
  home: string, parent: RelayRecord, next: RelayRecord, oldControl: ActionControlOwner | undefined,
  capability: string | null, actionsDirectory = actionDirectory(home),
): Promise<Result<HandoverPublication, "unsafe_path">> {
  const current = readRelayRecordForOwner(next.port, home);
  if (!current.ok || !sameRelayOwner(current.value, parent)) return err("unsafe_path");
  const [record, control] = await Promise.all([
    stageRelayRecord(next.port, home, next, parent),
    stageActionControl(next.port, oldControl, capability === null ? undefined : { pid: next.pid, capability }, actionsDirectory),
  ]);
  const discard = async (): Promise<void> => {
    await Promise.all([record.ok && record.value.discard(), control.ok && control.value.discard()]);
  };
  if (!record.ok || !control.ok) { await discard(); return err("unsafe_path"); }
  return ok({ publishRecord: record.value.publish, publishControl: control.value.publish,
    restoreControl: control.value.restore, discard });
}

export async function recoverHandover(
  home: string, parent: RelayRecord, next: RelayRecord, capability: string | null, allowed: () => boolean,
  actionsDirectory = actionDirectory(home),
): Promise<Result<void, "unsafe_path">> {
  const control = readActionControlOwner(next.port, actionsDirectory);
  if (!control.ok) return control;
  if (control.value !== undefined && control.value.pid !== parent.pid &&
      (control.value.pid !== next.pid || control.value.capability !== capability)) return err("unsafe_path");
  const staged = await stageHandoverPublication(home, parent, next, control.value, capability, actionsDirectory);
  if (!staged.ok) return staged;
  const publication = staged.value;
  const canPublish = (): boolean => {
    const current = readRelayRecordForOwner(next.port, home);
    return current.ok && sameRelayOwner(current.value, parent) && allowed();
  };
  try {
    const updated = publication.publishControl(canPublish);
    if (!updated.ok) return updated;
    const committed = publication.publishRecord(canPublish);
    if (!committed.ok) publication.restoreControl();
    return committed;
  } finally { void publication.discard(); }
}

interface Clock {
  now(): number;
  after(ms: number, run: () => void): () => void;
}
interface DrainDeps {
  readonly clock: Clock;
  readonly server: {
    stopAccepting(drained: () => void): void;
    connectionCount(): number;
    destroyConnections(): void;
  };
  readonly finish: () => Promise<void>;
  readonly logDeadline: (count: number) => void;
  readonly exit: (code: 0) => void;
}
interface HandoverDeps {
  readonly owner: RelayRecord;
  readonly clock: Clock;
  readonly listener: Server;
  readonly readRequest: () => Result<HandoverRequest | undefined, "unsafe_path">;
  readonly spawn: (request: HandoverRequest) => Result<HandoverChild, "unsafe_path" | "child_exited">;
  readonly disableCursorSweep: () => void;
  readonly stage: (next: RelayRecord, capability: string | null) => Promise<Result<HandoverPublication, "unsafe_path">>;
  readonly drain: () => void;
  readonly log: (event: string) => void;
}
export function startRelayDrain(d: DrainDeps): void {
  let finished = false;
  let cleanupStarted = false;
  const exit = (): void => {
    if (finished) return;
    finished = true;
    cancel();
    d.exit(0);
  };
  const startCleanup = (): void => {
    if (finished || cleanupStarted) return;
    cleanupStarted = true;
    void d.finish().then(exit, exit);
  };
  let cancel = d.clock.after(RELAY_DRAIN_MS, () => {
    cancel = d.clock.after(RELAY_DRAIN_GRACE_MS, exit);
    const count = d.server.connectionCount();
    d.logDeadline(count);
    if (count > 0) d.server.destroyConnections();
    startCleanup();
  });
  d.server.stopAccepting(startCleanup);
}

type ChildIdentity = Extract<HandoverChildMessage, { type: "hello" }>;
type AttemptPhase = { readonly kind: "hello"; readonly by: number }
  | { readonly kind: "listening" | "commit"; readonly by: number; readonly identity: ChildIdentity }
  | { readonly kind: "aborting" };
interface Attempt {
  readonly child: HandoverChild;
  readonly request: HandoverRequest;
  phase: AttemptPhase;
  cancel: () => void;
  unobserve: () => void;
  shutdown?: () => void;
}
type State = { readonly kind: "serving" | "committed" | "stopping" }
  | { readonly kind: "handing_over"; readonly attempt: Attempt };

export function createRelayHandover(d: HandoverDeps) {
  let state: State = { kind: "serving" };
  const active = (a: Attempt): boolean => state.kind === "handing_over" && state.attempt === a;
  const release = (a: Attempt): void => {
    if (!active(a)) return;
    a.cancel();
    a.unobserve();
    a.child.disconnect();
    a.child.unref();
    state = { kind: a.shutdown === undefined ? "serving" : "stopping" };
    a.shutdown?.();
  };
  const abort = (a: Attempt): void => {
    if (!active(a) || a.phase.kind === "aborting") return;
    const hasHandle = a.phase.kind !== "hello";
    a.phase = { kind: "aborting" };
    a.cancel();
    d.log("handover_aborted");
    // Give a child that has the handle time to detect the abort, then drain and close its providers.
    const abortMs = hasHandle ? HANDOVER_ACK_MS + RELAY_DRAIN_MS + RELAY_DRAIN_GRACE_MS : HELLO_MS;
    a.cancel = d.clock.after(abortMs, () => {
      a.child.kill();
      release(a);
    });
    if (a.child.isConnected()) a.child.send({ type: "abort" });
    if (!hasHandle) a.child.kill();
  };
  const commit = async (a: Attempt, message: Extract<HandoverChildMessage, { type: "listening" }>, by: number) => {
    const next: RelayRecord = { schemaVersion: 1, port: d.owner.port, managedBy: "none",
      pid: message.pid, nonce: message.nonce, version: message.version, startedAt: message.startedAt };
    const staged = await d.stage(next, message.capability);
    if (!staged.ok) { abort(a); return; }
    const allowed = (): boolean => active(a) && a.phase.kind === "commit" && a.child.isConnected() && d.clock.now() < by;
    const publication = staged.value;
    try {
      if (!allowed() || !publication.publishControl(allowed).ok) { abort(a); return; }
      // The guarded rename must be synchronous. The child treats this file as the commit marker.
      if (!allowed() || !publication.publishRecord(allowed).ok) {
        if (!publication.restoreControl().ok) d.log("handover_restore_failed");
        abort(a);
        return;
      }
      state = { kind: "committed" };
      a.cancel();
      a.unobserve();
      d.drain();
      a.child.send({ type: "ack" });
      a.child.disconnect();
      a.child.unref();
    } finally {
      await publication.discard();
    }
  };
  const receive = (a: Attempt, value: unknown): void => {
    const phase = a.phase;
    if (!active(a) || phase.kind === "aborting" || phase.kind === "commit") return;
    if (d.clock.now() >= phase.by) { abort(a); return; }
    const parsed = HandoverChildMessageSchema.safeParse(value);
    if (!parsed.success) { abort(a); return; }
    const message = parsed.data;
    if (message.pid !== a.child.pid || message.version !== a.request.expectedVersion || message.nonce === d.owner.nonce) {
      abort(a);
      return;
    }
    if (phase.kind === "hello" && message.type === "hello") {
      const by = d.clock.now() + LISTENING_MS;
      a.phase = { kind: "listening", by, identity: message };
      a.cancel();
      a.cancel = d.clock.after(LISTENING_MS, () => abort(a));
      a.child.send({ type: "handle", commitBy: by }, d.listener);
      return;
    }
    if (phase.kind === "listening" && message.type === "listening" && phase.identity.nonce === message.nonce) {
      a.phase = { ...phase, kind: "commit" };
      void commit(a, message, phase.by);
      return;
    }
    abort(a);
  };
  return {
    start(): void {
      if (state.kind !== "serving") { d.log("handover_ignored"); return; }
      if (d.owner.managedBy === "launchd") { d.log("handover_refused"); return; }
      const request = d.readRequest();
      if (!request.ok || request.value === undefined) { d.log("handover_refused"); return; }
      d.disableCursorSweep();
      const spawned = d.spawn(request.value);
      if (!spawned.ok) { d.log("handover_spawn_failed"); return; }
      const a: Attempt = { child: spawned.value, request: request.value,
        phase: { kind: "hello", by: d.clock.now() + HELLO_MS }, cancel: () => {}, unobserve: () => {} };
      state = { kind: "handing_over", attempt: a };
      a.cancel = d.clock.after(HELLO_MS, () => abort(a));
      a.unobserve = a.child.observe({
        message: (value) => receive(a, value), lost: () => abort(a),
        exit: () => {
          if (a.phase.kind !== "aborting") d.log("handover_child_exited");
          release(a);
        },
      });
    },
    stop(shutdown: () => void): void {
      if (state.kind === "serving") { state = { kind: "stopping" }; shutdown(); }
      else if (state.kind === "handing_over" && state.attempt.shutdown === undefined) {
        state.attempt.shutdown = shutdown;
        abort(state.attempt);
      }
    },
  };
}

interface TakeoverDeps {
  readonly owner: RelayRecord;
  readonly parentPid: number;
  readonly capability: string | null;
  readonly clock: Clock;
  readonly observe: (receive: (raw: unknown, handle?: unknown) => void, lost: () => void) => () => void;
  readonly send: (message: HandoverChildMessage) => void;
  readonly disconnect: () => void;
  readonly listen: (handle: Server) => Promise<Result<void, unknown>>;
  readonly drain: () => void;
  readonly readOwner: () => Result<RelayRecord | undefined, "unsafe_path">;
  readonly parentDead: () => boolean;
  readonly recover: (parent: RelayRecord, allowed: () => boolean) => Promise<Result<void, "unsafe_path">>;
}

type TakeoverPhase = "waiting" | "adopting" | "listening" | "recovering" | "done";

export function takeOverRelay(d: TakeoverDeps): Promise<Result<RelayRecord, "refused" | "aborted">> {
  return new Promise((resolve) => {
    let phase: TakeoverPhase = "waiting";
    let commitBy = 0;
    let parent: RelayRecord | undefined;
    let ipcLost = false;
    let cancel = () => {};
    let unobserve = () => {};
    const finish = (outcome: "owned" | "refused" | "aborted"): void => {
      if (phase === "done") return;
      const drain = outcome === "aborted" && phase !== "waiting";
      phase = "done";
      cancel();
      unobserve();
      d.disconnect();
      if (drain) d.drain();
      resolve(outcome === "owned" ? ok(d.owner) : err(outcome));
    };
    const arm = (ms: number, run: () => void): void => {
      cancel();
      cancel = d.clock.after(ms, run);
    };
    const reconcile = (): void => {
      if (phase !== "listening") return;
      // A read that starts before the fence can still see the old file after a rename.
      const beforeFence = d.clock.now() < commitBy;
      const read = d.readOwner();
      const owner = read.ok ? read.value : undefined;
      if (sameRelayOwner(owner, d.owner)) { finish("owned"); return; }
      if (owner !== undefined && parent !== undefined && sameRelayOwner(owner, parent) && d.parentDead()) {
        phase = "recovering";
        const by = d.clock.now() + HANDOVER_ACK_MS;
        arm(HANDOVER_ACK_MS, () => finish("aborted"));
        const allowed = (): boolean => phase === "recovering" && d.clock.now() < by && d.parentDead();
        void d.recover(owner, allowed).then((recovered) => finish(recovered.ok ? "owned" : "aborted"));
        return;
      }
      // Loss can reach the child first. Give the parent until its guarded rename deadline.
      if (beforeFence) arm(Math.max(0, commitBy - d.clock.now()), reconcile);
      else finish("aborted");
    };
    const lost = (): void => {
      if (ipcLost || phase === "done") return;
      ipcLost = true;
      if (phase === "waiting") finish("refused");
      else {
        d.disconnect();
        reconcile();
      }
    };
    const { pid, nonce, version, startedAt, port } = d.owner;
    const adopt = async (handle: Server): Promise<void> => {
      const listened = await d.listen(handle);
      if (phase !== "adopting") return;
      if (!listened.ok) { handle.close(); finish("refused"); return; }
      phase = "listening";
      if (ipcLost) { reconcile(); return; }
      arm(HANDOVER_ACK_MS, lost);
      d.send({ type: "listening", pid, nonce, version, startedAt, capability: d.capability });
    };
    unobserve = d.observe((raw, handle) => {
      const parsed = HandoverParentMessageSchema.safeParse(raw);
      if (phase === "waiting" && parsed.success && parsed.data.type === "handle" && handle instanceof Server) {
        const address = handle.address();
        const now = d.clock.now();
        const owner = d.readOwner();
        if (address !== null && typeof address === "object" && address.address === "127.0.0.1" && address.port === port &&
            parsed.data.commitBy > now && parsed.data.commitBy <= now + HANDOVER_ACK_MS && owner.ok &&
            owner.value?.pid === d.parentPid && owner.value.managedBy === "none" && owner.value.nonce !== nonce) {
          parent = owner.value;
          commitBy = parsed.data.commitBy;
          phase = "adopting";
          arm(HANDOVER_ACK_MS, () => finish("aborted"));
          void adopt(handle);
          return;
        }
      }
      if (handle instanceof Server) handle.close();
      if (handle instanceof Socket) handle.destroy();
      if (ipcLost || phase === "done") return;
      if (handle === undefined && parsed.success) {
        if (parsed.data.type === "abort") { finish("aborted"); return; }
        if (phase === "listening" && parsed.data.type === "ack") {
          const owner = d.readOwner();
          if (owner.ok && sameRelayOwner(owner.value, d.owner)) { finish("owned"); return; }
        }
      }
      lost();
    }, lost);
    arm(HANDOVER_ACK_MS, lost);
    d.send({ type: "hello", pid, nonce, version });
  });
}
