import type { Server } from "node:net";
import { z } from "zod";
import { RelayNonceSchema, RelayPidSchema, RelayTimeSchema, RelayVersionSchema, type HandoverRequest, type RelayRecord } from "./relay-record.js";
import { ActionCapabilitySchema } from "./routing/action-control.js";
import type { Result } from "./result.js";

export const HANDOVER_ACK_MS = 8_000;
const HELLO_MS = 8_000;
const LISTENING_MS = 8_000;
export const RELAY_DRAIN_MS = 900_000;

// Both processes use the same host monotonic clock. Do not use process uptime or wall time.
export const handoverNow = (): number => Number(process.hrtime.bigint() / 1_000_000n);
export const HandoverParentMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("handle"), commitBy: z.int().positive() }),
  z.strictObject({ type: z.literal("ack") }),
  z.strictObject({ type: z.literal("abort") }),
]);
const identity = { pid: RelayPidSchema, nonce: RelayNonceSchema, version: RelayVersionSchema.min(1) };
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
  let cleanup: Promise<void> | undefined;
  const finish = (): Promise<void> => cleanup ??= d.finish();
  const exit = (): void => {
    if (finished) return;
    finished = true;
    cancel();
    d.exit(0);
  };
  const cancel = d.clock.after(RELAY_DRAIN_MS, () => {
    const count = d.server.connectionCount();
    if (count > 0) {
      d.logDeadline(count);
      d.server.destroyConnections();
    }
    void finish().then(exit, exit);
    exit();
  });
  d.server.stopAccepting(() => { if (!finished) void finish().then(exit, exit); });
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
    a.cancel = d.clock.after(hasHandle ? HANDOVER_ACK_MS + RELAY_DRAIN_MS : HELLO_MS, () => {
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
