import { z } from "zod";
import { GEMINI_BOOTSTRAP_PATH, GEMINI_DEFAULT_HOST } from "../../src/gemini-constants.js";
import { GEMINI_MODELS } from "../../src/gemini-models.js";
import { readBoundedBody } from "../../src/provider-transport.js";
import { err, ok, type Result } from "../../src/result.js";

const ORIGIN = `https://${GEMINI_DEFAULT_HOST}`;
export const BOOTSTRAP_URL = `${ORIGIN}${GEMINI_BOOTSTRAP_PATH}`;
export const GENERATE_URL = `${ORIGIN}/v1internal:streamGenerateContent?alt=sse`;
export const PROBE_MS = 30_000;
export const PROBE_BYTES = 1024 * 1024;
export const REQUEST_MS = 60_000;
export const SESSION_MS = 15 * 60_000;
export const MAX_MODELS = 9;
export const CAPS = Object.freeze({
  probe: Object.freeze({ load: 1, generate: 3, output: 64, thinking: 0 }),
  session: Object.freeze({ generate: 3, output: 2048, thinking: 1024 }),
  total: 40,
  cancel: 1,
});

const count = (limit: number) => z.number().int().min(0).max(limit);
export const ModelSchema = z.enum(GEMINI_MODELS);
const generationCounts = (limits: typeof CAPS.probe | typeof CAPS.session) => ({
  generate: count(limits.generate), output: count(limits.output), thinking: count(limits.thinking),
});
const SessionCounts = z.strictObject(generationCounts(CAPS.session));
export const CountsSchema = z.strictObject({
  probe: z.strictObject({ load: count(CAPS.probe.load), ...generationCounts(CAPS.probe) }),
  session: z.partialRecord(ModelSchema, SessionCounts), total: count(CAPS.total), cancel: count(CAPS.cancel),
});
type Counts = z.infer<typeof CountsSchema>;
const emptyGeneration = () => ({ generate: 0, output: 0, thinking: 0 });
export const emptyCounts = (): Counts => ({ probe: { load: 0, ...emptyGeneration() }, session: {}, total: 0, cancel: 0 });

export interface RequestBudget {
  readonly phase: "probe" | "session";
  readonly model?: string;
  readonly output: number;
  readonly thinking: number;
  readonly tools: boolean;
  /** Deadline on the monotonic clock. */
  readonly deadline: number;
  readonly unauthorized?: boolean;
  readonly onGenerate?: (signal: AbortSignal | null | undefined) => void;
  readonly onUnauthorized?: () => void;
}

export const STOP_CODES = ["broken_cap", "cost_cap", "thinking_cap_unavailable", "quota", "sign_in_expired", "interrupted"] as const;
type StopCode = typeof STOP_CODES[number];
export const createLedger = (initial: Counts = emptyCounts()) => {
  let used = structuredClone(initial);
  let bytes = 0;
  let failure: StopCode | undefined;
  const stop = new AbortController();
  const refuse = (code: StopCode): Result<never, StopCode> => {
    if (failure === undefined) {
      failure = code;
      stop.abort();
    }
    return err(failure);
  };
  const terminal = (): Result<never, StopCode> | undefined => failure === undefined ? undefined : err(failure);

  return {
    get used(): Counts { return structuredClone(used); },
    get failure(): StopCode | undefined { return failure; },
    signal: stop.signal,
    reserve(kind: "load" | "generate", budget: RequestBudget): Result<void, StopCode> {
      const stopped = terminal();
      if (stopped !== undefined) return stopped;
      if (!CountsSchema.safeParse(used).success || !Number.isSafeInteger(budget.output) || budget.output < 1 ||
        !Number.isSafeInteger(budget.thinking) || budget.thinking < 0 || !Number.isFinite(budget.deadline)) return refuse("broken_cap");
      if (performance.now() >= budget.deadline || (budget.phase === "probe" && budget.tools) || used.total >= CAPS.total) return refuse("cost_cap");
      const nextGeneration = (old: z.infer<typeof SessionCounts>) => ({
        generate: old.generate + 1, output: old.output + budget.output, thinking: old.thinking + budget.thinking,
      });
      const next = { ...used, total: used.total + 1 };
      if (kind === "load") {
        next.probe = { ...used.probe, load: used.probe.load + 1 };
      } else if (budget.phase === "probe") {
        next.probe = { load: used.probe.load, ...nextGeneration(used.probe) };
      } else {
        if (budget.model === undefined || !ModelSchema.safeParse(budget.model).success) return refuse("broken_cap");
        next.session = { ...used.session, [budget.model]: nextGeneration(used.session[budget.model] ?? emptyGeneration()) };
      }
      if (!CountsSchema.safeParse(next).success) return refuse("cost_cap");
      used = next;
      return ok(undefined);
    },
    reserveCancel(): Result<void, StopCode> {
      const stopped = terminal();
      if (stopped !== undefined) return stopped;
      if (!CountsSchema.safeParse(used).success) return refuse("broken_cap");
      if (used.cancel >= CAPS.cancel) return refuse("cost_cap");
      used = { ...used, cancel: used.cancel + 1 };
      return ok(undefined);
    },
    reserveBytes(size: number): Result<void, StopCode> {
      const stopped = terminal();
      if (stopped !== undefined) return stopped;
      if (!Number.isSafeInteger(size) || size < 0) return refuse("broken_cap");
      if (size > PROBE_BYTES - bytes) return refuse("cost_cap");
      bytes += size;
      return ok(undefined);
    },
    refuse,
  };
};
export type Ledger = ReturnType<typeof createLedger>;

const WireCaps = z.object({ model: ModelSchema, request: z.object({ tools: z.unknown().optional(), generationConfig: z.object({
  maxOutputTokens: z.number().int().positive(), thinkingConfig: z.object({ thinkingBudget: z.number().int().nonnegative().optional() }),
}) }) });
const QuotaEnvelope = z.object({ error: z.object({ status: z.literal("RESOURCE_EXHAUSTED").optional(),
  details: z.array(z.unknown()).optional() }) });
const QuotaDetail = z.object({ "@type": z.literal("type.googleapis.com/google.rpc.ErrorInfo"), reason: z.literal("RESOURCE_EXHAUSTED") });
const parseJson = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return undefined; } };
const hasQuotaError = (text: string): boolean => {
  const parsed = QuotaEnvelope.safeParse(parseJson(text));
  return parsed.success && (parsed.data.error.status === "RESOURCE_EXHAUSTED" ||
    parsed.data.error.details?.some((item) => QuotaDetail.safeParse(item).success) === true);
};

/** The fetch adapter rejects a refused send because fetch callers expect a rejection. */
export const cappedFetch = (ledger: Ledger, current: () => RequestBudget | undefined, transport: typeof fetch,
  options: { readonly verifyWireCaps?: boolean } = {}): typeof fetch => async (input, init) => {
  const refuse = (code: StopCode): never => { ledger.refuse(code); throw new Error(ledger.failure); };
  if (ledger.failure !== undefined) return refuse(ledger.failure);
  const budget = current();
  if (budget === undefined) return refuse("broken_cap");
  if ((input !== BOOTSTRAP_URL && input !== GENERATE_URL) || init?.method !== "POST" || typeof init.body !== "string" ||
    Buffer.byteLength(init.body) > PROBE_BYTES) return refuse("cost_cap");
  const generate = input === GENERATE_URL;
  if (generate && options.verifyWireCaps === true) {
    const wire = WireCaps.safeParse(parseJson(init.body));
    if (!wire.success || wire.data.model !== budget.model || (budget.phase === "probe" && wire.data.request.tools !== undefined))
      return refuse("broken_cap");
    const config = wire.data.request.generationConfig;
    const thinking = config.thinkingConfig.thinkingBudget;
    // Do not infer a token limit from the model name or from Claude's request.
    if (thinking === undefined) return refuse("thinking_cap_unavailable");
    if (config.maxOutputTokens > budget.output || thinking > budget.thinking) return refuse("cost_cap");
  }
  const time = Math.min(budget.phase === "probe" ? PROBE_MS : REQUEST_MS, Math.ceil(budget.deadline - performance.now()));
  if (time < 1 || init.signal?.aborted) return refuse("cost_cap");
  if (!generate && budget.unauthorized === true && ledger.used.probe.load >= CAPS.probe.load) return refuse("sign_in_expired");
  const reserved = ledger.reserve(generate ? "generate" : "load", budget);
  if (!reserved.ok) throw new Error(reserved.error);
  const signal = AbortSignal.any([AbortSignal.timeout(time), ledger.signal, ...(init.signal == null ? [] : [init.signal])]);
  if (generate) budget.onGenerate?.(init.signal);
  const response = await transport(input, { ...init, redirect: "error", signal });
  if (response.redirected) {
    void response.body?.cancel().catch(() => undefined);
    return refuse("broken_cap");
  }
  if (response.status === 429) {
    ledger.refuse("quota");
    void response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 429 });
  }
  if (response.status === 401) budget.onUnauthorized?.();
  const readable = budget.phase !== "probe" ? response.body : response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const size = ledger.reserveBytes(chunk.byteLength);
      if (!size.ok) { controller.error(new Error(size.error)); return; }
      controller.enqueue(chunk);
    },
  }), { signal });
  if (readable == null) return response;
  if (!response.ok && response.status !== 401) {
    const detail = await readBoundedBody(readable, 64 * 1024, signal);
    if (detail.complete && hasQuotaError(detail.text)) {
      ledger.refuse("quota");
      return new Response(null, { status: 429 });
    }
    return new Response(detail.complete ? detail.text : null, { status: response.status, headers: response.headers });
  }
  return new Response(readable, { status: response.status, headers: response.headers });
};
