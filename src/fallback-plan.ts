import { AnthropicRequestSchema } from "./anthropic-wire-types.js";
import { MAX_MODEL_FALLBACKS } from "./config.js";
import { deriveConversationKey } from "./conversation-key.js";
import type { FallbackTarget, PrimaryRedirect } from "./model-redirect.js";
import type { RoutingClock } from "./routing/clock.js";

export const FALLBACK_TRIGGERS = ["limit"] as const;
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

export class PinMap {
  private readonly pins = new Map<string, { readonly target: FallbackTarget; readonly touched: number }>();

  constructor(private readonly clock: RoutingClock, private readonly capacity = MAX_PINS, private readonly idleMs = PIN_IDLE_MS) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_PINS ||
        !Number.isInteger(idleMs) || idleMs < 1 || idleMs > PIN_IDLE_MS) {
      throw new RangeError("Invalid fallback pin map bounds");
    }
  }

  get(key: string): FallbackTarget | undefined {
    const pin = this.pins.get(key);
    if (pin === undefined) return undefined;
    if (this.clock.monotonic() - pin.touched >= this.idleMs) {
      this.delete(key);
      return undefined;
    }
    this.set(key, pin.target);
    return pin.target;
  }

  set(key: string, target: FallbackTarget): void {
    this.delete(key);
    if (this.pins.size === this.capacity) {
      const oldest = this.pins.keys().next();
      if (!oldest.done) this.delete(oldest.value);
    }
    this.pins.set(key, { target, touched: this.clock.monotonic() });
  }

  delete(key: string): boolean { return this.pins.delete(key); }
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
