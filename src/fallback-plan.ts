import { AnthropicRequestSchema } from "./anthropic-wire-types.js";
import { MAX_MODEL_FALLBACKS, MAX_MODEL_REDIRECTS } from "./config.js";
import { deriveConversationKey } from "./conversation-key.js";
import type { FallbackTarget, PrimaryRedirect, RedirectTable } from "./model-redirect.js";
import type { RoutingClock } from "./routing/clock.js";

const MAX_PINS = 256;
const PIN_IDLE_MS = 4 * 60 * 60 * 1000;
const TurnView = AnthropicRequestSchema.pick({ system: true, messages: true }).strip();
type TurnView = NonNullable<ReturnType<typeof fallbackView>>;

export const fallbackView = (parsed: unknown) => TurnView.safeParse(parsed).data;

export const isBoundaryTurn = (view: TurnView | undefined): boolean => {
  const last = view?.messages.at(-1);
  if (last?.role !== "user") return false;
  if (typeof last.content === "string") return true;
  return !last.content.some(block => block["type"] === "tool_result") &&
    last.content.some(block => block["type"] === "text" && typeof block["text"] === "string");
};

export const conversationKey = (view: TurnView | undefined, source: string): string | undefined =>
  view === undefined ? undefined : deriveConversationKey({ ...view, model: source });

const STANDALONE_BINDING = Symbol("standalone-pin-binding");
const bindingKey = (source: string, { provider, id }: FallbackTarget): string => `${source}:${provider}:${id}`;

export class PinMap {
  private readonly pins = new Map<string, { readonly source: string; readonly target: FallbackTarget; touched: number }>();
  private bindings?: ReadonlyMap<string, symbol>;

  constructor(private readonly clock: RoutingClock, private readonly capacity = MAX_PINS, private readonly idleMs = PIN_IDLE_MS) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_PINS ||
        !Number.isInteger(idleMs) || idleMs < 1 || idleMs > PIN_IDLE_MS) {
      throw new RangeError("Invalid fallback pin map bounds");
    }
  }

  get(key: string): { readonly target: FallbackTarget } | undefined {
    const pin = this.pins.get(key);
    if (pin === undefined) return undefined;
    this.delete(key);
    const now = this.clock.monotonic();
    if (now - pin.touched >= this.idleMs) return undefined;
    // A read refreshes LRU order but keeps the same pin. A new assignment replaces it.
    pin.touched = now;
    this.pins.set(key, pin);
    return pin;
  }

  set(key: string, source: string, target: FallbackTarget): void {
    this.delete(key);
    if (this.pins.size === this.capacity) {
      const oldest = this.pins.keys().next();
      if (!oldest.done) this.delete(oldest.value);
    }
    this.pins.set(key, { source, target, touched: this.clock.monotonic() });
  }

  retain(isBound: (source: string, target: FallbackTarget) => boolean): void {
    for (const [key, { source, target }] of this.pins) {
      if (!isBound(source, target)) this.delete(key);
    }
  }

  bindingRevision(source: string, target: FallbackTarget): symbol | undefined {
    return this.bindings === undefined ? STANDALONE_BINDING : this.bindings.get(bindingKey(source, target));
  }

  publishBindings({ rules }: RedirectTable): void {
    const next = new Map<string, symbol>();
    for (const rule of rules.slice(0, MAX_MODEL_REDIRECTS)) {
      if (rule.kind !== "primary") continue;
      for (const target of rule.fallbacks.slice(0, MAX_MODEL_FALLBACKS)) {
        const key = bindingKey(rule.source, target);
        // A restore gets a new revision. Keep no record of a removed binding.
        next.set(key, this.bindings?.get(key) ?? Symbol());
      }
    }
    this.bindings = next;
    this.retain((source, target) => this.bindingRevision(source, target) !== undefined);
  }

  delete(key: string, expected?: { readonly target: FallbackTarget }): boolean {
    return (expected === undefined || expected === this.pins.get(key)) && this.pins.delete(key);
  }
}

export type FallbackEntry = { readonly kind: "fallback"; readonly target: FallbackTarget };
export type PlanEntry = FallbackEntry
  | { readonly kind: "primary"; readonly mode: "guarded"; readonly allowProbe: boolean }
  | { readonly kind: "primary"; readonly mode: "normal" };

export const planAttempts = ({ rule, pin, boundary }: {
  readonly rule: PrimaryRedirect;
  readonly pin: FallbackTarget | undefined;
  readonly boundary: boolean;
}): readonly PlanEntry[] => {
  const entries = rule.fallbacks.slice(0, MAX_MODEL_FALLBACKS).map((target): FallbackEntry => ({ kind: "fallback", target }));
  const pinned = boundary || pin === undefined ? undefined
    : entries.find(({ target }) => target.provider === pin.provider && target.id === pin.id);
  return pinned === undefined
    ? [{ kind: "primary", mode: "guarded", allowProbe: boundary }, ...entries]
    : [pinned, ...entries.filter(entry => entry !== pinned), { kind: "primary", mode: "normal" }];
};

export const pickCandidate = <Entry, Admitted>(entries: readonly Entry[], admit: (entry: Entry) => Admitted | undefined): Admitted | undefined => {
  for (const entry of entries.slice(0, MAX_MODEL_FALLBACKS + 1)) {
    const admitted = admit(entry);
    if (admitted !== undefined) return admitted;
  }
  return undefined;
};

export const decideOutcome = (committed: boolean, status: number): "succeed" | "fail" | "abort" => {
  if (!committed) return "abort";
  return status >= 200 && status < 300 ? "succeed" : "fail";
};
