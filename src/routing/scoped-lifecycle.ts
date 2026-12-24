import type { IncomingMessage, ServerResponse } from "node:http";
import { ActionStore } from "./action-store.js";
import { RoutingError, type ActionContext } from "./routing-types.js";

/** HTTP admission ends with delivery; cancellation tears down native IO and auth waiting. */
export class ScopedLifecycle {
  private readonly http = new WeakMap<
    IncomingMessage,
    { signal: AbortSignal; context: ActionContext }
  >();
  constructor(private readonly store: ActionStore) {}
  signal(req: IncomingMessage): AbortSignal | undefined {
    return this.http.get(req)?.signal;
  }
  admittedContext(req: IncomingMessage): ActionContext | undefined {
    const admission = this.http.get(req);
    if (!admission) return undefined;
    admission.signal.throwIfAborted();
    return { ...admission.context };
  }
  admitHttp(
    req: IncomingMessage,
    res: ServerResponse,
    context: ActionContext,
  ): AbortSignal {
    const existing = this.http.get(req);
    if (existing) return existing.signal;
    const controller = new AbortController(),
      release = this.store.admit(context, controller);
    this.http.set(req, { signal: controller.signal, context: { ...context } });
    const cancel = () => {
      res.destroy();
    };
    controller.signal.addEventListener("abort", cancel, { once: true });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      res.off("finish", finish);
      res.off("close", finish);
      controller.signal.removeEventListener("abort", cancel);
      controller.abort(new RoutingError("request_finished", 499));
      release();
    };
    res.once("finish", finish);
    res.once("close", finish);
    return controller.signal;
  }
}
