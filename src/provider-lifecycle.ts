import { isDeepStrictEqual } from "node:util";
import type { OllamaRuntime, OllamaRuntimeGeneration } from "./ollama-runtime.js";
import type { ProviderHandler } from "./provider-handler.js";
import { err, ok, type Result } from "./result.js";

type HotProvider = "kimi" | "together" | "zai";
const MAX_RETIRED = 32;
export const PROVIDER_SHUTDOWN_MS = 3000;

interface ProviderSlot {
  close(): Promise<void>;
}
type SlotFactory<T extends ProviderSlot> = (ownedPort: () => number | undefined, sweep: () => boolean) => T;
type StartSlotClose = (close: () => Promise<void>) => Promise<void>;

function startNeededSlots<K extends string>(
  slots: Record<K, { start(needed: boolean): void }>, needs: Readonly<Record<K, boolean>>,
): void {
  for (const key in slots) slots[key].start(needs[key]);
}

interface ProviderInput {
  readonly config: object;
  readonly deps: object;
  readonly create: () => ProviderHandler;
}

type ProviderInputs = Readonly<{
  together: ProviderInput;
  kimi?: ProviderInput;
  zai?: ProviderInput;
}>;

interface Instance {
  readonly config: object;
  readonly deps: object;
  readonly handler: ProviderHandler;
  users: number;
  closing?: Promise<void>;
}

export interface ProviderGeneration {
  readonly providers: Readonly<{ together: ProviderHandler; kimi?: ProviderHandler; zai?: ProviderHandler }>;
  readonly ollama?: OllamaRuntimeGeneration;
  acquire(): () => void;
}

export async function waitForProviderCloses(closes: readonly Promise<void>[]): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, PROVIDER_SHUTDOWN_MS); });
  try { await Promise.race([Promise.allSettled(closes), bound]); }
  finally { clearTimeout(timer); }
}

export function createProviderLifecycle<Cursor extends ProviderSlot, Agy extends ProviderSlot = ProviderSlot,
  Devin extends ProviderSlot = ProviderSlot, Grok extends ProviderSlot = ProviderSlot>(
  createCursor: SlotFactory<Cursor>, createAgy?: SlotFactory<Agy>,
  ollama?: Pick<OllamaRuntime, "apply" | "activate" | "close">, createDevin?: SlotFactory<Devin>,
  createGrok?: SlotFactory<Grok>,
) {
  const retired = new Set<Instance>();
  let current = new Map<HotProvider, Instance>();
  let ownedPort: number | undefined;
  let closing: Promise<void> | undefined;
  let sweepEnabled = true;

  const makeSlot = <T extends ProviderSlot>(create: SlotFactory<T> | undefined, startClose: StartSlotClose) => {
    let slot: T | undefined;
    return {
      get slot() { return slot; },
      start(needed: boolean): void {
        if (needed && closing === undefined) slot ??= create?.(() => ownedPort, () => sweepEnabled);
      },
      close(): Promise<void> | undefined {
        const instance = slot;
        return instance === undefined ? undefined : startClose(() => instance.close());
      },
      /** Close the instance of a route that is now off. A later start makes a new one. */
      stop(): Promise<void> | undefined {
        const pending = this.close();
        slot = undefined;
        return pending;
      },
    };
  };
  const slots = {
    cursor: makeSlot(createCursor, (close) => Promise.resolve().then(close)),
    agy: makeSlot(createAgy, async (close) => close()),
    devin: makeSlot(createDevin, async (close) => close()),
    grok: makeSlot(createGrok, async (close) => close()),
  };

  /** Closes of stopped routes that shutdown still has to wait for. */
  const stopping = new Set<Promise<void>>();
  const stopRoute = (pending: Promise<void> | undefined): void => {
    if (pending === undefined) return;
    stopping.add(pending);
    const forget = (): void => { stopping.delete(pending); };
    void pending.then(forget, forget);
  };

  const close = (instance: Instance): Promise<void> => {
    if (instance.handler.close === undefined) {
      retired.delete(instance);
      return Promise.resolve();
    }
    if (instance.closing !== undefined) return instance.closing;
    const forget = (): void => { retired.delete(instance); };
    instance.closing = Promise.resolve().then(() => instance.handler.close?.()).then(forget, forget);
    return instance.closing;
  };

  const replace = (inputs: ProviderInputs, needsCursor = false, needsAgy = false,
    ollamaConfig?: { readonly enabled: boolean; readonly startTimeoutMs: number }, needsDevin = false, needsGrok = false,
  ): Result<ProviderGeneration, "deferred"> => {
    if (closing !== undefined) return err("deferred");
    const next = new Map<HotProvider, Instance>();
    const outgoing: Instance[] = [];
    for (const [id, instance] of current) {
      const input = inputs[id];
      if (input !== undefined && input.deps === instance.deps && isDeepStrictEqual(input.config, instance.config)) {
        next.set(id, instance);
      } else if (instance.users > 0 || instance.handler.close !== undefined) {
        outgoing.push(instance);
      }
    }
    // Count each outgoing instance until its last user and its close operation finish.
    if (retired.size + outgoing.length > MAX_RETIRED) return err("deferred");

    // Only an accepted replacement can change the process gate.
    const accepted = ollamaConfig === undefined ? undefined : ollama?.apply(ollamaConfig.enabled, ollamaConfig.startTimeoutMs);
    if (accepted?.ok === false || closing !== undefined) return err("deferred");

    const handlerFor = (id: HotProvider, input: ProviderInput): ProviderHandler => {
      const instance = next.get(id) ?? { config: input.config, deps: input.deps, handler: input.create(), users: 0 };
      next.set(id, instance);
      return instance.handler;
    };
    const providers = {
      ...(inputs.kimi === undefined ? {} : { kimi: handlerFor("kimi", inputs.kimi) }),
      together: handlerFor("together", inputs.together),
      ...(inputs.zai === undefined ? {} : { zai: handlerFor("zai", inputs.zai) }),
    };
    current = next;
    for (const instance of outgoing) {
      retired.add(instance);
      if (instance.users === 0) void close(instance);
    }
    // Grok holds a live process for each chat, so a reload that turns the route off ends them.
    if (!needsGrok) stopRoute(slots.grok.stop());
    startNeededSlots(slots, { cursor: needsCursor, agy: needsAgy, devin: needsDevin, grok: needsGrok });

    const instances = [...next.values()];
    return ok({ providers, ...(accepted === undefined ? {} : { ollama: accepted.value }), acquire: () => {
      for (const instance of instances) instance.users++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        for (const instance of instances) {
          instance.users--;
          if (instance.users === 0 && retired.has(instance)) void close(instance);
        }
      };
    } });
  };

  return {
    get cursor(): Cursor | undefined { return slots.cursor.slot; },
    get agy(): Agy | undefined { return slots.agy.slot; },
    get devin(): Devin | undefined { return slots.devin.slot; },
    get grok(): Grok | undefined { return slots.grok.slot; },
    replace,
    activateOllama(recordAvailable = true): void { void ollama?.activate(recordAvailable); },
    disableSweep(): void { sweepEnabled = false; },
    recordBoundPort(port: number): void {
      if (ownedPort !== undefined || closing !== undefined) return;
      ownedPort = port;
    },
    shutdown(): Promise<void> {
      if (closing !== undefined) return closing;
      // Set the gate before any close can call back into the lifecycle.
      let finish: (pending: Promise<void>) => void = () => {};
      closing = new Promise<void>((resolve) => { finish = resolve; });
      const closes = ollama === undefined ? [] : [(async () => ollama.close())()];
      closes.push(...[...current.values(), ...retired].map(close), ...stopping);
      current.clear();
      for (const slot of Object.values(slots)) {
        const pending = slot.close();
        if (pending !== undefined) closes.push(pending);
      }
      finish(waitForProviderCloses(closes));
      return closing;
    },
  };
}
