import type { IncomingMessage, ServerResponse } from "node:http";
import type { AnthropicForwarder, AnthropicForwardHooks } from "./anthropic-passthrough.js";
import {
  conversationKey, decideOutcome, fallbackView, isBoundaryTurn, pickCandidate, PinMap, planAttempts,
  type FallbackEntry, type PlanEntry,
} from "./fallback-plan.js";
import type { LogFields, Logger } from "./logger.js";
import { fallbackVerdict, type FallbackTarget, type PrimaryRedirect } from "./model-redirect.js";
import type { ProviderId } from "./models.js";
import type { ProviderHandler, UpstreamFailureObserver } from "./provider-handler.js";
import { decideRoute } from "./router.js";
import type { RoutingClock } from "./routing/clock.js";
import { anthropicLimitFailure, MAX_FALLBACK_COOLDOWN_MS } from "./routing/provider-failure.js";
import { beginQuotaAttempt, fallbackScope, passthroughScope, recordScopeLimit, type QuotaAttempt } from "./routing/quota-attempt.js";
import type { QuotaStore } from "./routing/quota-store.js";
import type { AllowanceScope } from "./routing/routing-types.js";

export type FallbackReport = {
  readonly route: string;
  readonly redirect: string;
  readonly attemptOrder: number;
  readonly fallbackTo?: string;
};

export interface FallbackCoordinatorDeps {
  readonly quota: Pick<QuotaStore, "readiness" | "reserve" | "ownsProbe" | "fail" | "success" |
    "recoveryFailure" | "release" | "observationRevision" | "cooldownUntil">;
  readonly clock: RoutingClock;
  readonly logger: Logger;
  readonly forwardAnthropic: AnthropicForwarder;
  readonly providers: Readonly<Record<ProviderId, Pick<ProviderHandler, "handleMessages">>>;
  readonly signedIn: (provider: ProviderId) => boolean;
}

export interface FallbackCoordinator {
  run(req: IncomingMessage, res: ServerResponse, rule: PrimaryRedirect, body: Buffer, parsed: unknown,
    report: (state: FallbackReport) => void): Promise<void>;
}

type Admission = {
  readonly scope: AllowanceScope;
  readonly attempt: QuotaAttempt;
  readonly revision: number;
};
type Selection = { readonly kind: "fallback"; readonly target: FallbackTarget; readonly admission: Admission }
  | { readonly kind: "primary"; readonly admission?: Admission };

const canDispatch = (res: ServerResponse): boolean => !res.destroyed && !res.headersSent && !res.writableEnded;

export const createFallbackCoordinator = ({ quota, clock, logger, forwardAnthropic, providers, signedIn }: FallbackCoordinatorDeps): FallbackCoordinator => {
  const pins = new PinMap(clock);
  const reserve = (scope: AllowanceScope): Admission | undefined => {
    const revision = quota.observationRevision(scope);
    const attempt = beginQuotaAttempt(quota, scope, { bypassReserve: false });
    return attempt === undefined ? undefined : { scope, attempt, revision };
  };
  const warn = (state: FallbackReport, reason: NonNullable<LogFields["fallbackReason"]>, cooldownUntil?: number): void => {
    logger.log("warn", "model_fallback", {
      ...state, fallbackReason: reason,
      ...(cooldownUntil === undefined ? {} : { cooldownUntil: Math.trunc(cooldownUntil) }),
    });
  };
  const isCurrent = (admission: Admission): boolean => quota.observationRevision(admission.scope) === admission.revision;
  const watch = (res: ServerResponse, admission: Admission | undefined, onSuccess: (state: "served" | "recovered" | "stale") => void) => {
    let active = true;
    const end = (settle?: () => void): void => {
      if (!active) return;
      active = false;
      res.off("close", onClose);
      try {
        settle?.();
      } finally {
        admission?.attempt.finish();
      }
    };
    const onClose = (): void => {
      try {
        end(() => {
          const outcome = decideOutcome(res.headersSent, res.statusCode);
          if (outcome === "abort") admission?.attempt.abort();
          if (outcome === "fail") admission?.attempt.fail();
          if (outcome !== "succeed") return;
          // A late ordinary success must not undo a new limit from another request.
          if (admission !== undefined && !isCurrent(admission)) { onSuccess("stale"); return; }
          admission?.attempt.succeed();
          onSuccess(admission?.attempt.probing ? "recovered" : "served");
        });
      } catch {
        // Quota and log updates cannot replace a response that already closed.
      }
    };
    res.once("close", onClose);
    return { end, settleFromResponse: onClose, active: () => active };
  };

  return {
    async run(req, res, rule, body, parsed, report) {
      if (!canDispatch(res)) return;
      const method = req.method ?? "GET";
      const path = req.url ?? "/";
      const complete = { kind: "complete", bytes: body } as const;
      const primary: FallbackReport = { route: "anthropic", redirect: rule.marker, attemptOrder: 1 };
      const forward = (hooks?: AnthropicForwardHooks): void => {
        if (canDispatch(res)) forwardAnthropic(req, res, complete, hooks);
      };
      const reportPrimary = (): void => { report(primary); };
      if (method !== "POST" || path.split("?", 1)[0] !== "/v1/messages") {
        reportPrimary();
        forward();
        return;
      }

      let key: string | undefined;
      let boundary: boolean;
      let plan: readonly PlanEntry[];
      try {
        const view = fallbackView(parsed);
        key = conversationKey(view, rule.source);
        boundary = isBoundaryTurn(view);
        plan = planAttempts({ rule, pin: key === undefined ? undefined : pins.get(key), boundary });
      } catch {
        // A request too deep to hash must still reach the origin without a hook.
        reportPrimary();
        forward();
        return;
      }
      const primaryScope = passthroughScope(rule.source);
      const hops = plan.filter((entry): entry is FallbackEntry => entry.kind === "fallback");

      const runnable = ({ target }: FallbackEntry): AllowanceScope | undefined => {
        const scope = fallbackScope(target.provider, target.id);
        const state = quota.readiness(scope);
        if (state === "exhausted" || state === "probing") return undefined;
        const decision = decideRoute(method, path, { kind: "resolved", target });
        return fallbackVerdict(target, decision) === "dispatch" && signedIn(target.provider) ? scope : undefined;
      };
      const admitFallback = (entry: FallbackEntry) => {
        const scope = runnable(entry);
        const admission = scope === undefined || !canDispatch(res) ? undefined : reserve(scope);
        return admission === undefined ? undefined : { target: entry.target, admission };
      };
      const admit = (entry: PlanEntry): Selection | undefined => {
        if (entry.kind === "fallback") {
          const hop = admitFallback(entry);
          return hop === undefined ? undefined : { kind: "fallback", ...hop };
        }
        if (entry.mode === "normal") return { kind: "primary" };
        if (!entry.allowProbe && quota.readiness(primaryScope) === "eligible-for-retry") return undefined;
        const admission = reserve(primaryScope);
        return admission === undefined ? undefined : { kind: "primary", admission };
      };

      const dispatchFallback = async (target: FallbackTarget, admission: Admission, attemptOrder: number): Promise<"served" | "skipped" | "fault"> => {
        const state: FallbackReport = {
          route: `${target.provider}:messages:${target.id}`, redirect: target.marker,
          fallbackTo: `${target.provider}:${target.id}`, attemptOrder,
        };
        const watchLeg = watch(res, admission, () => { if (key !== undefined) pins.set(key, target); });
        const observe: UpstreamFailureObserver = failure => {
          if (!watchLeg.active() || res.destroyed) return;
          try {
            if (isCurrent(admission) && recordScopeLimit(quota, { ...failure, scope: admission.scope }, admission.attempt.reservation,
              clock.now() + MAX_FALLBACK_COOLDOWN_MS)) {
              warn(state, "fallback_limit", quota.cooldownUntil(admission.scope));
            }
          } catch {
            // This observer does not own the leg reply.
          }
        };
        let dispatched = false;
        try {
          if (canDispatch(res)) {
            if (admission.attempt.probing) warn(state, "probe");
            report(state);
            if (canDispatch(res)) {
              dispatched = true;
              await providers[target.provider].handleMessages(req, res, body, parsed, target.id, observe, "fallback");
              return "served";
            }
          }
        } catch {
          if (dispatched) {
            watchLeg.settleFromResponse();
            return "fault";
          }
        } finally {
          if (!dispatched) watchLeg.end();
        }
        return "skipped";
      };

      let selection: Selection | undefined;
      try {
        selection = pickCandidate(plan, admit);
      } catch {
        // A quota or credential check fault before dispatch uses the origin without a hook.
      }
      if (selection?.kind === "fallback") {
        const result = await dispatchFallback(selection.target, selection.admission, 1);
        if (result === "served") return;
        if (result === "fault") { res.destroy(); return; }
      }
      if (!canDispatch(res)) { selection?.admission?.attempt.finish(); return; }

      const admission = selection?.kind === "primary" ? selection.admission : undefined;
      const watchLeg = watch(res, admission, state => {
        if (!boundary || state === "stale") return;
        const unpinned = key !== undefined && pins.delete(key);
        if (state === "recovered" || unpinned) warn(primary, "returned");
      });
      const onLimitReply: NonNullable<AnthropicForwardHooks["onLimitReply"]> = ({ rawHeaders }) => {
        if (admission === undefined || !watchLeg.active() || !canDispatch(res)) return undefined;
        const now = clock.now();
        const failure = anthropicLimitFailure(rawHeaders, primaryScope, now);
        if (failure === undefined) return undefined;
        watchLeg.end(() => {
          if (!isCurrent(admission)) return;
          admission.attempt.limit(failure, { maxRetryAt: now + MAX_FALLBACK_COOLDOWN_MS });
          if (!isCurrent(admission)) warn(primary, "limit", quota.cooldownUntil(primaryScope));
        });
        // Do not reserve a hop until the forwarder has the full origin reply.
        if (pickCandidate(hops, runnable) === undefined) return undefined;
        let used = false;
        return async ({ replay }) => {
          if (used || !canDispatch(res)) return;
          used = true;
          let hop: ReturnType<typeof admitFallback>;
          try {
            hop = pickCandidate(hops, admitFallback);
          } catch {
            // A full store cannot admit the hop. Keep the captured origin reply.
          }
          if (hop === undefined) { replay(); return; }
          const result = await dispatchFallback(hop.target, hop.admission, 2);
          if (result === "served" || res.destroyed) return;
          if (res.headersSent) { res.destroy(); return; }
          reportPrimary();
          replay();
        };
      };
      let hooks: AnthropicForwardHooks | undefined;
      try {
        reportPrimary();
        if (admission?.attempt.probing) warn(primary, "probe");
        if (admission !== undefined && hops.length > 0) hooks = { onLimitReply };
      } catch {
        watchLeg.end();
      }
      if (!canDispatch(res)) { watchLeg.end(); return; }
      try {
        forward(hooks);
      } catch {
        watchLeg.end();
        res.destroy();
      }
    },
  };
};
