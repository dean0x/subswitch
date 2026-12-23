import type { IncomingMessage, ServerResponse } from "node:http";
import { deliverResponse } from "./response-delivery.js";
import { writeRoutedHttp } from "./http-ingress.js";
import { ActionIngress } from "./action-ingress.js";
import { ActionStore } from "./action-store.js";
import { RequestHistory } from "./request-history.js";
import { SelectionQueue } from "./selection-queue.js";
import { QuotaStore, scopeKey } from "./quota-store.js";
import { beginQuotaAttempt, isLimitFailure, mayFailOver } from "./quota-attempt.js";
import {
  systemClock,
  scheduleRoutingTimer,
  ROUTING_TOTAL_TIMEOUT_MS,
  type RoutingClock,
} from "./clock.js";
import { ProfileAuth } from "./profile-auth.js";
import { abortable } from "../abortable.js";
import {
  RoutedAttempts,
  AttemptFailure,
  type RoutedPrepared,
} from "./routed-attempt.js";
import { routeChain } from "./routing-config.js";
import { destinationProtocol } from "./destination-catalog.js";
import { validateTargetCapabilities } from "./target-capabilities.js";
import { object, ownValue } from "../plain-object.js";
import {
  allowanceScope,
  RoutingError,
  type ActionContext,
  type AllowanceScope,
  type ClassifiedFailure,
  type Item,
  type OriginatingClient,
  type WireProtocol,
} from "./routing-types.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { decodePortableHistory } from "./portable-history.js";
import { UsageCoordinator, type UsageDriver } from "./usage-coordinator.js";

/** Owns route selection, quota and replay. */
export class SharedRouting {
  readonly actions = new ActionStore();
  readonly quota: QuotaStore;
  private readonly history = new RequestHistory();
  readonly attempts: RoutedAttempts;
  readonly usage: UsageCoordinator;
  private readonly controllers = new Set<AbortController>();
  private readonly selections = new SelectionQueue();
  constructor(
    readonly config: Config,
    readonly logger: Logger,
    readonly clock: RoutingClock = systemClock,
    fetchImpl: typeof fetch = fetch,
    usageDriver?: UsageDriver,
    quota = new QuotaStore(clock),
  ) {
    this.quota = quota;
    this.usage = new UsageCoordinator(this.quota, usageDriver);
    this.attempts = new RoutedAttempts(
      new ProfileAuth(config.accessProfiles ?? {}, logger),
      logger,
      fetchImpl,
      clock,
      config.providers.codex.userAgent,
      this.actions,
    );
  }
  close(): void {
    this.actions.close();
    this.usage.close();
    for (const c of this.controllers) c.abort();
  }
  match(body: Item, client: OriginatingClient): string | undefined {
    const name = body["model"];
    return typeof name === "string" &&
      ownValue(this.config.routes, name)?.clients.includes(client)
      ? name
      : undefined;
  }
  private readonly actionIngress = new ActionIngress(this.actions);
  stripPrefix(req: IncomingMessage): void {
    this.actionIngress.stripPrefix(req);
  }
  admitHttp(
    req: IncomingMessage,
    res: ServerResponse,
    client: OriginatingClient,
  ): AbortSignal | undefined {
    return this.actionIngress.admitHttp(req, res, client);
  }
  admissionSignal(req: IncomingMessage): AbortSignal | undefined {
    return this.actionIngress.signal(req);
  }
  context(
    req: IncomingMessage,
    client: OriginatingClient,
    body: Item,
  ): ActionContext | undefined {
    return this.actionIngress.context(req, client, body);
  }
  control(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    return this.actionIngress.control(req, res);
  }
  async *events(
    body: Item,
    client: OriginatingClient,
    routeName: string,
    signal: AbortSignal,
    context?: ActionContext,
    admissionSignal?: AbortSignal,
  ): AsyncGenerator<Item> {
    const policy = ownValue(this.config.routes, routeName);
    if (!policy) throw new RoutingError("unknown_route");
    const protocol: WireProtocol = "messages";
    if (body["generate"] === false) return;
    context = context ? Object.freeze({ ...context }) : undefined;
    const chain = routeChain(policy);
    if (chain.length > 1 && !context)
      throw new RoutingError("action_identity_required", 409);
    const controller = new AbortController(),
      deadline = this.clock.monotonic() + ROUTING_TOTAL_TIMEOUT_MS;
    const timeout = () =>
      controller.abort(new RoutingError("request_timeout", 504));
    const cancelTotal = scheduleRoutingTimer(this.clock, timeout, ROUTING_TOTAL_TIMEOUT_MS);
    const combined = AbortSignal.any([
      signal,
      controller.signal,
      ...(admissionSignal ? [admissionSignal] : []),
    ]);
    const requestSignal = admissionSignal ?? controller.signal;
    this.controllers.add(controller);
    let releaseAction: () => void = () => undefined;
    let releaseSelection: (() => void) | undefined;
    try {
      if (context && !admissionSignal)
        releaseAction = this.actions.admit(context, controller);
      if (context) {
        const key = JSON.stringify([
          context.actionId,
          context.agentId,
          routeName,
        ]);
        releaseSelection = await this.selections.acquire(key, combined);
      }
      if (context) this.attempts.validateAction(context, client, requestSignal);
      const { conversation, full } = this.history.resolve(
        body,
        client,
        routeName,
        protocol,
        context,
      );
      const affinity = context
        ? this.actions.affinity(context, routeName)
        : undefined;
      if (Buffer.byteLength(JSON.stringify(full)) > 32 * 1024 * 1024)
        throw new RoutingError("reconstructed_request_too_large", 413);
      const transcript = decodePortableHistory(full, protocol);
      const refreshes = new Set<string>();
      let failure: ClassifiedFailure | undefined,
        committed = false;
      for (
        let index = affinity?.chainIndex ?? 0;
        index < chain.length;
        index++
      ) {
        if (this.clock.monotonic() >= deadline) timeout();
        combined.throwIfAborted();
        const target = chain[index]!,
          profile = ownValue(this.config.accessProfiles, target.profile);
        if (!profile) throw new RoutingError("unknown_profile");
        const destination = destinationProtocol(profile, protocol);
        const validateAction = () => this.attempts.validateAction(context, client, requestSignal);
        if (context) validateAction();
        const pinned =
          !!affinity?.selectedTarget &&
          index === affinity.chainIndex &&
          affinity.selectedTarget.profile === target.profile &&
          affinity.selectedTarget.model === target.model &&
          affinity.selectedTarget.effort === target.effort;
        if (!this.attempts.auth.has(target.profile)) {
          if (pinned || (index === 0 && !failure))
            throw new RoutingError("profile_credentials_missing", 503);
          this.diagnostic(
            routeName,
            target.profile,
            index,
            "credentials_missing",
            allowanceScope(profile),
          );
          continue;
        }
        try {
          validateTargetCapabilities(
            profile,
            target,
            full,
            protocol,
            destination,
            transcript.tools.length > 0,
          );
        } catch (error) {
          if (
            index > 0 &&
            error instanceof RoutingError &&
            error.code === "target_capability_unavailable"
          ) {
            this.diagnostic(
              routeName,
              target.profile,
              index,
              "incompatible_candidate",
              allowanceScope(profile),
            );
            continue;
          }
          throw error;
        }
        const credential = await this.attempts.auth.get(
          target.profile,
          combined,
        );
        if (context) validateAction();
        if (this.clock.monotonic() >= deadline) timeout();
        combined.throwIfAborted();
        const scope = this.attempts.auth.scope(credential);
        if (
          !affinity?.selectedTarget &&
          this.quota.readiness(scope) !== "available"
        )
          await abortable(this.usage.refresh(scope), combined);
        if (context) validateAction();
        if (this.clock.monotonic() >= deadline) timeout();
        combined.throwIfAborted();
        const requestedEffort =
          object(full["reasoning"])?.["effort"] ??
          object(full["output_config"])?.["effort"];
        if (requestedEffort !== undefined && requestedEffort !== target.effort)
          this.logger.log("info", "route_effort_applied", {
            route: routeName,
            effort: target.effort,
            errorCode: "client_effort_overridden",
          });
        const quotaAttempt = beginQuotaAttempt(this.quota, scope, { bypassReserve: pinned });
        if (quotaAttempt === undefined) {
          this.diagnostic(
            routeName,
            target.profile,
            index,
            "quota_blocked",
            scope,
          );
          continue;
        }
        let prepared: RoutedPrepared | undefined;
        try {
          this.diagnostic(routeName, target.profile, index, "attempt_started", scope);
          prepared = await this.attempts.prepare({
            profile,
            target,
            body: full,
            transcript,
            credential,
            protocol,
            conversation,
            signal: combined,
            refreshes,
            route: routeName,
            attempt: index,
            scopeHash: scopeKey(scope),
            ...(context ? { action: Object.freeze({ ...context }), admissionSignal: requestSignal } : {}),
            // Import only native same-provider full history, never a fallback candidate.
            allowNativeThinkingReplay: chain.length === 1 && index === 0,
            ...(pinned && affinity?.selectedOwner
              ? { expectedOwner: affinity.selectedOwner }
              : {}),
          });
          const ready = prepared;
          yield* deliverResponse(ready, {
            streaming: body["stream"] !== false,
            signal: combined,
            checkDeadline: () => {
              if (this.clock.monotonic() >= deadline) timeout();
            },
            onCommit: () => {
              if (affinity)
                Object.assign(affinity, {
                  selectedTarget: target,
                  selectedOwner: ready.owner,
                  chainIndex: index,
                });
              committed = true;
              this.diagnostic(
                routeName,
                target.profile,
                index,
                "committed",
                scope,
              );
            },
            onTerminal: () => {
              ready.commit();
              quotaAttempt.succeed();
            },
          });
          return;
        } catch (error) {
          if (
            !combined.aborted &&
            !(error instanceof AttemptFailure && isLimitFailure(error.failure.kind))
          )
            quotaAttempt.fail(error instanceof AttemptFailure ? error.failure.retryAt : undefined);
          if (combined.aborted) {
            if (affinity) affinity.phase = "interrupted";
            throw combined.reason instanceof RoutingError
              ? combined.reason
              : new RoutingError("request_cancelled", 499);
          }
          if (error instanceof AttemptFailure) {
            failure = { ...error.failure, scope, responseCommitted: committed };
            if (isLimitFailure(failure.kind)) quotaAttempt.limit(failure);
            this.diagnostic(
              routeName,
              target.profile,
              index,
              committed ? "committed_failure" : failure.kind,
              scope,
            );
            if (!mayFailOver(failure.kind, committed, policy.transientTriggers)) {
              if (affinity) affinity.phase = "interrupted";
              throw error;
            }
            if (affinity) affinity.chainIndex = index + 1;
            continue;
          }
          if (
            error instanceof RoutingError &&
            [
              "continuity_unavailable",
              "unsupported_routed_content",
              "target_capability_unavailable",
            ].includes(error.code) &&
            index > 0 &&
            !committed
          ) {
            this.diagnostic(
              routeName,
              target.profile,
              index,
              "incompatible_candidate",
              scope,
            );
            continue;
          }
          throw error;
        } finally {
          try {
            quotaAttempt.finish();
          } finally {
            await prepared?.cancel();
          }
        }
      }
      if (failure) throw new AttemptFailure(failure);
      throw new RoutingError("route_targets_exhausted", 503);
    } finally {
      cancelTotal();
      releaseSelection?.();
      releaseAction();
      this.controllers.delete(controller);
    }
  }
  private diagnostic(
    route: string,
    profile: string,
    order: number,
    code: string,
    scope: AllowanceScope,
  ): void {
    const p = ownValue(this.config.accessProfiles, profile);
    const policy = ownValue(this.config.routes, route);
    const windows = this.quota.observations(scope);
    const window = windows.at(-1);
    const readiness = this.quota.readiness(scope);
    this.logger.log("info", "route_attempt", {
      route,
      targetProfile: profile,
      attemptOrder: order,
      ...(p ? { product: p.product } : {}),
      model: policy ? (routeChain(policy)[order]?.model ?? "") : "",
      errorCode: code,
      sessionKey: scopeKey(scope).slice(0, 8),
      commitState: code.startsWith("committed") ? "committed" : "uncommitted",
      retryEligible: readiness === "eligible-for-retry",
      evidence: window?.source === "inference" ? "documented" : "unknown",
      ...(window
        ? {
            quotaWindow: window.id,
            observationAgeMs: Math.max(0, this.clock.now() - window.observedAt),
          }
        : {}),
    });
  }
  http(
    req: IncomingMessage,
    res: ServerResponse,
    body: Item,
    client: OriginatingClient,
    route: string,
  ): Promise<void> {
    return writeRoutedHttp(
      this,
      this.logger,
      this.clock,
      req,
      res,
      body,
      client,
      route,
    );
  }
}
