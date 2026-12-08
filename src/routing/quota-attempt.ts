import type { ProviderId } from "../models.js";
import type { QuotaStore } from "./quota-store.js";
import { allowanceScope, type AllowanceScope, type ClassifiedFailure, type FailureKind, type RoutePolicy } from "./routing-types.js";

type LimitStore = Pick<QuotaStore, "fail" | "readiness" | "ownsProbe">;
type AttemptStore = LimitStore & Pick<QuotaStore, "reserve" | "success" | "recoveryFailure" | "release">;

export const isLimitFailure = (kind: FailureKind): boolean => kind === "quota" || kind === "rate_limit";

export const mayFailOver = (kind: FailureKind, committed: boolean, transientTriggers: readonly RoutePolicy["transientTriggers"][number][]): boolean =>
  !committed && (isLimitFailure(kind) || transientTriggers.some(trigger => trigger === kind));

export const passthroughScope = (source: string): AllowanceScope => ({
  ...allowanceScope({ provider: "claude", product: "claude-code", account: "passthrough" }), modelScope: source,
});

export const fallbackScope = (provider: ProviderId, id: string): AllowanceScope => ({
  ...allowanceScope({ provider, product: "model-fallback", account: "fallback" }), modelScope: id,
});

/** Record a fallback-path limit once. A held probe accepts limits only from its owner. */
export const recordScopeLimit = (
  quota: LimitStore,
  failure: ClassifiedFailure,
  reservation?: symbol,
  maxRetryAt?: number,
): boolean => {
  const { scope, retryAt } = failure;
  if (scope === undefined || !isLimitFailure(failure.kind)) return false;
  const state = quota.readiness(scope);
  if (state === "exhausted" || state === "probing") {
    if (reservation === undefined || !quota.ownsProbe(scope, reservation)) return false;
  }
  if (maxRetryAt === undefined) quota.fail(failure, reservation);
  else quota.fail({
    ...failure,
    ...(retryAt === undefined ? {} : { retryAt: Math.min(retryAt, maxRetryAt) }),
    windows: failure.windows.map(window => window.resetAt === undefined ? window
      : { ...window, resetAt: Math.min(window.resetAt, maxRetryAt) }),
  }, reservation, { preferRetryAt: true });
  return true;
};

export interface QuotaAttempt {
  readonly reservation: symbol;
  readonly probing: boolean;
  readonly succeed: () => void;
  readonly limit: (failure: ClassifiedFailure, options?: { readonly maxRetryAt?: number }) => void;
  readonly fail: (retryAt?: number, maxRetryAt?: number) => void;
  readonly abort: () => void;
  readonly finish: () => void;
}

/** Close every admitted attempt in a finally block, including aborted attempts. */
export const beginQuotaAttempt = (
  quota: AttemptStore,
  scope: AllowanceScope,
  { bypassReserve }: { readonly bypassReserve: boolean },
): QuotaAttempt | undefined => {
  const reservation = Symbol("quota-attempt");
  if (!bypassReserve && !quota.reserve(scope, reservation)) return undefined;
  const probing = quota.ownsProbe(scope, reservation);
  let ended = false;
  let released = false;
  const end = (effect: () => void): void => {
    if (ended) return;
    ended = true;
    effect();
  };
  const finish = (): void => {
    if (released) return;
    ended = true;
    released = true;
    quota.release(scope, reservation);
  };
  return {
    reservation,
    probing,
    succeed: () => end(() => quota.success(scope, reservation)),
    limit: (failure, options) => end(() => {
      const scoped = { ...failure, scope };
      if (options === undefined) quota.fail(scoped, reservation);
      else recordScopeLimit(quota, scoped, reservation, options.maxRetryAt);
    }),
    fail: (retryAt, maxRetryAt) => end(() => quota.recoveryFailure(scope, retryAt, reservation, maxRetryAt)),
    abort: finish,
    finish,
  };
};
