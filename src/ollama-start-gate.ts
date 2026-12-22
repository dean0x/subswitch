import { addAbortListener } from "node:events";
import type { OllamaAddress } from "./ollama-address.js";
import { err, ok, type Result } from "./result.js";

const DEFAULT_START_MS = 30_000;
const MAX_START_MS = 120_000;
const BACKOFF_MS = 30_000;
const REFRESH_MS = 60_000;
const MAX_WAITERS = 1_024;
const revoked = AbortSignal.abort();

type Inactive = "inactive" | "relay_record_unavailable";
type WorkFault = "off" | Inactive | "aborted";
type StartFault = WorkFault | "deadline" | "busy" | "start_failed" | "start_timeout";
type Cancel = () => void;

export interface OllamaWorkScope {
  readonly epoch: number;
  readonly signal: AbortSignal;
  /** Call again in the same turn as the read, snapshot write or rename. */
  readonly allowed: () => boolean;
}

export interface OllamaStartContext extends OllamaWorkScope {
  readonly address: OllamaAddress;
  readonly deadline: number;
}

export interface OllamaStartDeps<E extends string> {
  /** Use one monotonic clock. Use epoch milliseconds for deadlines shared with the HTTP client. */
  readonly now: () => number;
  /** Invoke the callback on a later turn. Return a function that cancels it. */
  readonly after: (ms: number, run: () => void) => Cancel;
  /** Honor the signal for polls and check allowed() in the same turn as the actual spawn. */
  readonly start: (context: OllamaStartContext, reportTimeout?: (cause: E | "start_timeout") => void) => Promise<Result<void, E>>;
}

type StartResult<E> = Result<void, E | StartFault>;
type Wait = { readonly deadline: number; readonly signal?: AbortSignal };
type Work<E> = OllamaWorkScope & {
  readonly unavailable: () => WorkFault | undefined;
  start(wait: Wait): Promise<StartResult<E>>;
};
type Generation<E> = {
  readonly request: Work<E>;
  readonly background: Work<E> & { scheduleRefresh(run: () => void): Result<void, WorkFault | "timer_pending"> };
  /** Revoke this owner's background work. Requests keep their accepted epoch. */
  retire(): void;
};

type Waiter<E> = (result: StartResult<E>) => void;
type Flight<E> = {
  readonly kind: "starting";
  readonly deadline: number;
  readonly waiters: Set<Waiter<E>>;
  cancel(): void;
};
type Slot<E> = { readonly kind: "idle" } | Flight<E> | { readonly kind: "backoff"; readonly until: number };
type Owner = {
  readonly controller: AbortController;
  cancelRefresh?: Cancel;
};
type On<E> = {
  readonly kind: "on";
  readonly epoch: number;
  readonly controller: AbortController;
  readonly owner: Owner;
  readonly startMs: number;
  readonly slot: Slot<E>;
};
type Off = { readonly kind: "off"; readonly epoch: number };
type State<E> = On<E> | Off | { readonly kind: "closed"; readonly epoch: number };

interface Gate<E extends string> {
  readonly address: OllamaAddress;
  readonly deps: OllamaStartDeps<E>;
  readonly state: State<E>;
  readonly inactive: Inactive | undefined;
  setSlot(slot: Slot<E>): void;
}

function retire(owner: Owner): void {
  const cancel = owner.cancelRefresh;
  delete owner.cancelRefresh;
  cancel?.();
  owner.controller.abort();
}

function revoke<E>(previous: State<E>): void {
  if (previous.kind !== "on") return;
  if (previous.slot.kind === "starting") previous.slot.cancel();
  retire(previous.owner);
  previous.controller.abort();
}

function begin<E extends string>(gate: Gate<E>, on: On<E>, now: number): Flight<E> {
  const { deps, address } = gate;
  const controller = new AbortController();
  const deadline = now + on.startMs;
  const waiters = new Set<Waiter<E>>();
  const flight: Flight<E> = { kind: "starting", deadline, waiters, cancel: () => finish(err("aborted")) };
  const current = () => gate.state.kind === "on" && gate.state.slot === flight;
  const allowed = () => current() && deps.now() < deadline;
  let timeoutCause: E | "start_timeout" = "start_timeout";
  const cancelTimer = deps.after(on.startMs, () => finish(err(timeoutCause)));
  function finish(result: StartResult<E>): void {
    if (controller.signal.aborted) return;
    if (current()) {
      const at = deps.now();
      if (at >= deadline) result = err(timeoutCause);
      gate.setSlot(result.ok ? { kind: "idle" } : { kind: "backoff", until: at + BACKOFF_MS });
    }
    cancelTimer();
    for (const waiter of waiters) waiter(result);
    controller.abort();
  }
  // Publish the slot before the injected start can call back into the gate.
  gate.setSlot(flight);
  void Promise.resolve().then(async () => {
    if (!allowed()) return finish(err("start_timeout"));
    try {
      finish(await deps.start({ address, epoch: on.epoch, signal: controller.signal, deadline, allowed },
        (cause) => { if (allowed()) timeoutCause = cause; }));
    } catch {
      finish(err("start_failed"));
    }
  });
  return flight;
}

function join<E extends string>(
  deps: OllamaStartDeps<E>, flight: Flight<E>, scope: OllamaWorkScope, wait: Wait, now: number,
): Promise<StartResult<E>> {
  const deadline = wait.deadline;
  const signal = AbortSignal.any(wait.signal === undefined ? [scope.signal] : [scope.signal, wait.signal]);
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(err("aborted")); return; }
    const earlier = deadline < flight.deadline;
    const finish: Waiter<E> = (result) => {
      flight.waiters.delete(settle);
      abort[Symbol.dispose]();
      cancel?.();
      resolve(result);
    };
    const settle: Waiter<E> = (result) => finish(earlier && deps.now() >= deadline ? err("deadline") : result);
    const abort = addAbortListener(signal, () => finish(err("aborted")));
    const cancel = earlier ? deps.after(deadline - now, () => finish(err("deadline"))) : undefined;
    flight.waiters.add(settle);
  });
}

function makeWork<E extends string>(
  gate: Gate<E>, epoch: number, signal: AbortSignal, fault: (signal: AbortSignal) => WorkFault | undefined,
): Work<E> {
  const { deps } = gate;
  const unavailable = () => fault(signal);
  const scope: OllamaWorkScope = { epoch, signal, allowed: () => unavailable() === undefined };
  return { ...scope, unavailable, async start(wait) {
    const issue = unavailable();
    if (issue !== undefined) return err(issue);
    if (wait.signal?.aborted) return err("aborted");
    const now = deps.now();
    if (!Number.isFinite(wait.deadline) || wait.deadline <= now) return err("deadline");
    const on = gate.state;
    if (on.kind !== "on") return err("aborted");
    if (on.slot.kind === "backoff" && now < on.slot.until) return err("start_failed");
    const flight = on.slot.kind === "starting" ? on.slot : begin(gate, on, now);
    if (flight.waiters.size >= MAX_WAITERS) return err("busy");
    return join(deps, flight, scope, wait, now);
  } };
}

function generation<E extends string>(gate: Gate<E>, accepted: On<E> | Off): Generation<E> {
  const { kind, epoch } = accepted;
  const fault = (signal: AbortSignal): WorkFault | undefined => {
    if (kind === "off") return "off";
    if (gate.state.kind !== "on" || gate.state.epoch !== epoch || signal.aborted) return "aborted";
    return gate.inactive;
  };
  const owner = accepted.kind === "on" ? accepted.owner : undefined;
  const request = makeWork(gate, epoch, accepted.kind === "on" ? accepted.controller.signal : revoked, fault);
  const background = makeWork(gate, epoch, owner?.controller.signal ?? revoked, fault);
  return {
    request,
    background: { ...background, scheduleRefresh(run) {
      if (owner === undefined) return err("off");
      const unavailable = fault(background.signal);
      if (unavailable !== undefined) return err(unavailable);
      if (owner.cancelRefresh !== undefined) return err("timer_pending");
      const cancel = gate.deps.after(REFRESH_MS, () => {
        if (owner.cancelRefresh !== cancel) return;
        delete owner.cancelRefresh;
        if (background.allowed()) run();
      });
      owner.cancelRefresh = cancel;
      return ok(undefined);
    } },
    retire() { if (owner !== undefined) retire(owner); },
  };
}

/** Keep one gate per relay process, outside the provider generations. */
export function createOllamaStartGate<E extends string>(address: OllamaAddress, deps: OllamaStartDeps<E>) {
  let state: State<E> = { kind: "off", epoch: 0 };
  let inactive: Inactive | undefined = "inactive";
  const gate: Gate<E> = {
    address: Object.freeze({ ...address }), deps,
    get state() { return state; },
    get inactive() { return inactive; },
    setSlot(slot) { if (state.kind === "on") state = { ...state, slot }; },
  };
  return {
    get enabled(): boolean { return state.kind === "on"; },
    activate(recordAvailable = true): Result<void, "closed"> {
      if (state.kind === "closed") return err("closed");
      inactive = recordAvailable ? undefined : "relay_record_unavailable";
      return ok(undefined);
    },
    /** Call only after a generation is accepted, and bind its handler before any wait. */
    apply(enabled: boolean, startTimeoutMs = DEFAULT_START_MS): Result<Generation<E>, "closed"> {
      const previous = state;
      if (previous.kind === "closed") return err("closed");
      if (!enabled) {
        state = { kind: "off", epoch: previous.epoch + 1 };
        const accepted = generation(gate, state);
        revoke(previous);
        return ok(accepted);
      }
      const owner: Owner = { controller: new AbortController() };
      const startMs = Number.isFinite(startTimeoutMs) && startTimeoutMs > 0
        ? Math.min(MAX_START_MS, startTimeoutMs) : DEFAULT_START_MS;
      state = previous.kind === "on" ? { ...previous, owner, startMs } : {
        kind: "on", epoch: previous.epoch, controller: new AbortController(), owner, startMs, slot: { kind: "idle" },
      };
      const accepted = generation(gate, state);
      if (previous.kind === "on") retire(previous.owner);
      return ok(accepted);
    },
    close(): void {
      const previous = state;
      if (previous.kind === "closed") return;
      state = { kind: "closed", epoch: previous.epoch + 1 };
      revoke(previous);
    },
  };
}
