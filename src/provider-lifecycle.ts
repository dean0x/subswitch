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

export function createProviderLifecycle<Cursor extends ProviderSlot, Agy extends ProviderSlot = ProviderSlot>(
  createCursor: SlotFactory<Cursor>, createAgy?: SlotFactory<Agy>,
  ollama?: Pick<OllamaRuntime, "apply" | "activate" | "close">,
) {
  const retired = new Set<Instance>();
  let current = new Map<HotProvider, Instance>();
  let cursor: Cursor | undefined;
  let agy: Agy | undefined;
  let ownedPort: number | undefined;
  let closing: Promise<void> | undefined;
  let sweepEnabled = true;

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
    ollamaConfig?: { readonly enabled: boolean; readonly startTimeoutMs: number },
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
    if (accepted?.ok === false) return err("deferred");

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
    if (cursor === undefined && needsCursor) cursor = createCursor(() => ownedPort, () => sweepEnabled);
    if (agy === undefined && needsAgy) agy = createAgy?.(() => ownedPort, () => sweepEnabled);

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
    get cursor(): Cursor | undefined { return cursor; },
    get agy(): Agy | undefined { return agy; },
    replace,
    activateOllama(recordAvailable = true): void { void ollama?.activate(recordAvailable); },
    disableSweep(): void { sweepEnabled = false; },
    recordBoundPort(port: number): void {
      if (ownedPort !== undefined || closing !== undefined) return;
      ownedPort = port;
    },
    shutdown(): Promise<void> {
      if (closing !== undefined) return closing;
      ollama?.close();
      const closes = [...current.values(), ...retired].map(close);
      current.clear();
      const slot = cursor;
      if (slot !== undefined) closes.push(Promise.resolve().then(() => slot.close()));
      const agySlot = agy;
      if (agySlot !== undefined) closes.push((async () => agySlot.close())());
      closing = waitForProviderCloses(closes);
      return closing;
    },
  };
}
