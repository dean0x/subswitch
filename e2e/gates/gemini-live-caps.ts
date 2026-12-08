import { z } from "zod";
import { createSseParser, type SseEvent } from "../../src/codex-response.js";
import { GEMINI_BOOTSTRAP_PATH, GEMINI_DEFAULT_HOST } from "../../src/gemini-constants.js";
import { GEMINI_MODELS } from "../../src/gemini-models.js";
import { readBoundedBody } from "../../src/provider-transport.js";
import { err, ok, type Result } from "../../src/result.js";

const ORIGIN = `https://${GEMINI_DEFAULT_HOST}`;
export const BOOTSTRAP_URL = `${ORIGIN}${GEMINI_BOOTSTRAP_PATH}`;
export const GENERATE_URL = `${ORIGIN}/v1internal:streamGenerateContent?alt=sse`;
export const PROBE_MS = 30_000;
export const PROBE_BYTES = 1024 * 1024;
export const SESSION_REPLY_BYTES = 1024 * 1024;
export const REQUEST_MS = 60_000;
export const SESSION_MS = 15 * 60_000;
export const MAX_MODELS = 4;
export const CAPS = Object.freeze({
  load: 1,
  probe: Object.freeze({ generate: 1, output: 64 }),
  session: Object.freeze({ generate: 2, output: 2048 }),
  total: 10,
});
export const sessionOnlyTotal = (modelCount: number): number => CAPS.load + CAPS.session.generate * modelCount;

const count = (limit: number) => z.number().int().min(0).max(limit);
export const OutputCount = z.number().int().nonnegative();
export const ModelSchema = z.enum(GEMINI_MODELS);
const generationCounts = (limit: number) => ({ generate: count(limit), output: OutputCount });
const SessionCounts = z.strictObject(generationCounts(CAPS.session.generate));
export const CountsSchema = z.strictObject({
  probe: z.strictObject({ load: count(CAPS.load), ...generationCounts(CAPS.probe.generate) }),
  sessionLoad: count(CAPS.load).optional(),
  session: z.partialRecord(ModelSchema, SessionCounts), total: count(CAPS.total),
});
type Counts = z.infer<typeof CountsSchema>;
const emptyGeneration = () => ({ generate: 0, output: 0 });
export const emptyCounts = (): Counts => ({ probe: { load: 0, ...emptyGeneration() }, session: {}, total: 0 });

export interface RequestBudget {
  readonly phase: "probe" | "session";
  readonly model?: string;
  readonly tools: boolean;
  /** Deadline on the monotonic clock. */
  readonly deadline: number;
  readonly unauthorized?: boolean;
  readonly onGenerate?: (signal: AbortSignal | null | undefined) => void;
  readonly onUnauthorized?: () => void;
}

export const STOP_CODES = ["broken_cap", "cost_cap", "quota", "sign_in_expired", "interrupted", "reply_timeout"] as const;
export const OUTPUT_CODES = ["output_cap", "usage_missing"] as const;
type StopCode = typeof STOP_CODES[number];
type OutputCode = typeof OUTPUT_CODES[number];
interface Reservation {
  readonly limit: number;
  finish(usage: number, complete: boolean): void;
}

export const createLedger = (initial: Counts = emptyCounts(), sessionOnlyModelCount?: number) => {
  const sessionOnly = sessionOnlyModelCount !== undefined;
  const totalCap = sessionOnly ? sessionOnlyTotal(sessionOnlyModelCount) : CAPS.total;
  const validModelCount = !sessionOnly || count(MAX_MODELS).min(1).safeParse(sessionOnlyModelCount).success;
  let used = structuredClone(initial);
  let bytes = 0;
  let failure: StopCode | undefined;
  let outputFailure: OutputCode | undefined;
  const stop = new AbortController();
  const refuse = (code: StopCode): Result<never, StopCode> => {
    if (failure === undefined) {
      failure = code;
      stop.abort();
    }
    return err(failure);
  };
  // Do not send a second request for a model until the first request has final usage.
  const active = new Set<string>();
  const incomplete = new Set<string>();
  const refuseOutput = (code: OutputCode): Result<never, OutputCode> => {
    outputFailure ??= code;
    return err(code);
  };
  const terminal = (): Result<never, StopCode> | undefined => failure === undefined ? undefined : err(failure);
  const preSend = (budget: RequestBudget): Result<void, StopCode> => {
    const stopped = terminal();
    if (stopped !== undefined) return stopped;
    if (!validModelCount || !CountsSchema.safeParse(used).success || !Number.isFinite(budget.deadline)) return refuse("broken_cap");
    if (performance.now() >= budget.deadline || (budget.phase === "probe" && (sessionOnly || budget.tools)) ||
      used.total >= totalCap) return refuse("cost_cap");
    return ok(undefined);
  };

  return {
    sessionOnly,
    get used(): Counts { return structuredClone(used); },
    get failure(): StopCode | undefined { return failure; },
    get outputFailure(): OutputCode | undefined { return outputFailure; },
    signal: stop.signal,
    reserveLoad(budget: RequestBudget): Result<void, StopCode> {
      const allowed = preSend(budget);
      if (!allowed.ok) return allowed;
      const load = used.probe.load + (used.sessionLoad ?? 0);
      if (load >= CAPS.load) return refuse(budget.unauthorized === true ? "sign_in_expired" : "cost_cap");
      used = { ...used, total: used.total + 1, ...(sessionOnly ? { sessionLoad: load + 1 } : { probe: { ...used.probe, load: load + 1 } }) };
      return ok(undefined);
    },
    reserveGenerate(budget: RequestBudget, model: string, requested: number): Result<Reservation, StopCode | OutputCode> {
      const allowed = preSend(budget);
      if (!allowed.ok) return allowed;
      const probe = budget.phase === "probe";
      const key = probe ? "probe" : model;
      const old = probe ? used.probe : used.session[model] ?? emptyGeneration();
      const caps = probe ? CAPS.probe : CAPS.session;
      if (old.output >= caps.output) return refuseOutput("output_cap");
      if (incomplete.has(key)) return refuseOutput("usage_missing");
      if (old.generate >= caps.generate || active.has(key)) return refuse("cost_cap");
      const setCounts = (next: z.infer<typeof SessionCounts>): void => {
        used = probe ? { ...used, probe: { ...used.probe, ...next } } : { ...used, session: { ...used.session, [model]: next } };
      };
      active.add(key);
      const generate = old.generate + 1;
      used = { ...used, total: used.total + 1 };
      setCounts({ generate, output: old.output });
      let settled = false;
      return ok({ limit: Math.min(requested, caps.output - old.output), finish(usage, complete) {
        if (settled) return;
        settled = true;
        active.delete(key);
        const output = old.output + usage;
        if (!Number.isSafeInteger(output) || usage < 0) { refuse("broken_cap"); return; }
        setCounts({ generate, output });
        if (!complete) incomplete.add(key);
      } });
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

const WireBody = z.looseObject({ model: ModelSchema, request: z.looseObject({ tools: z.unknown().optional(),
  generationConfig: z.looseObject({ maxOutputTokens: z.number().int().positive() }),
}) });
const UsageFrame = z.object({ response: z.object({ usageMetadata: z.object({ candidatesTokenCount: OutputCount, thoughtsTokenCount: OutputCount }) }) });
const QuotaEnvelope = z.object({ error: z.object({ code: z.number().optional(), status: z.string().optional(), details: z.array(z.unknown()).optional() }) });
const QuotaDetail = z.object({ "@type": z.literal("type.googleapis.com/google.rpc.ErrorInfo"), reason: z.literal("RESOURCE_EXHAUSTED") });
const parseJson = (text: string): unknown => { try { return JSON.parse(text) as unknown; } catch { return undefined; } };
const hasQuotaError = (value: unknown): boolean => {
  const error = QuotaEnvelope.safeParse(value).data?.error;
  return error !== undefined && (error.code === 429 || error.status === "RESOURCE_EXHAUSTED" ||
    error.details?.some((item) => QuotaDetail.safeParse(item).success) === true);
};

/** Count session reply bytes before parsing usage. Forward the original bytes. */
function meterReply(source: ReadableStream<Uint8Array>, reservation: Reservation | undefined, ledger: Ledger, signal: AbortSignal,
  replyTimedOut?: () => boolean): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const parser = reservation === undefined ? undefined : createSseParser(PROBE_BYTES);
  let bytes = 0;
  let output: number | undefined;
  let ended = false;
  parser?.on("error", () => { ledger.refuse("broken_cap"); });
  parser?.on("data", (event: SseEvent) => {
    const value = parseJson(event.data);
    if (hasQuotaError(value)) { ledger.refuse("quota"); return; }
    const usage = UsageFrame.safeParse(value).data?.response.usageMetadata;
    if (usage === undefined) return;
    const next = usage.candidatesTokenCount + usage.thoughtsTokenCount;
    if (!Number.isSafeInteger(next)) { ledger.refuse("broken_cap"); return; }
    output = Math.max(output ?? 0, next);
  });
  const finish = (complete: boolean): void => {
    if (ended) return;
    ended = true;
    signal.removeEventListener("abort", stop);
    reservation?.finish(output ?? 0, complete && output !== undefined);
  };
  const cancel = (): void => {
    if (ended) return;
    finish(false);
    parser?.destroy();
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  };
  let stop = (): void => undefined;
  return new ReadableStream({
    start(controller) {
      stop = () => {
        cancel();
        if (replyTimedOut?.()) ledger.refuse("reply_timeout");
        controller.error(new Error(ledger.failure ?? "interrupted"));
      };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (ended) return;
        if (done) {
          if (parser !== undefined) await new Promise<void>((resolve) => { parser.end(() => resolve()); });
          if (ended) return;
          finish(true);
          reader.releaseLock();
          controller.close();
          return;
        }
        if (replyTimedOut !== undefined) {
          bytes += value.byteLength;
          if (bytes > SESSION_REPLY_BYTES) { ledger.refuse("cost_cap"); return; }
        }
        if (parser !== undefined) await new Promise<void>((resolve) => { parser.write(value, () => resolve()); });
        if (!ended) controller.enqueue(value);
      } catch {
        if (ended) return;
        cancel();
        controller.error(new Error("broken_cap"));
      }
    },
    cancel,
  });
}

/** The fetch adapter rejects a refused send because fetch callers expect a rejection. */
export const cappedFetch = (ledger: Ledger, current: () => RequestBudget | undefined, transport: typeof fetch): typeof fetch =>
  async (input, init) => {
    const refuse = (code: StopCode): never => { ledger.refuse(code); throw new Error(ledger.failure); };
    if (ledger.failure !== undefined) return refuse(ledger.failure);
    const budget = current();
    if (budget === undefined) return refuse("broken_cap");
    if ((input !== BOOTSTRAP_URL && input !== GENERATE_URL) || init?.method !== "POST" || typeof init.body !== "string" ||
      Buffer.byteLength(init.body) > PROBE_BYTES) return refuse("cost_cap");
    const time = Math.min(budget.phase === "probe" ? PROBE_MS : REQUEST_MS, Math.ceil(budget.deadline - performance.now()));
    if (time < 1 || init.signal?.aborted) return refuse("cost_cap");
    let body = init.body;
    let headers = init.headers;
    let reservation: Reservation | undefined;
    if (input === GENERATE_URL) {
      const wire = WireBody.safeParse(parseJson(body));
      if (!wire.success || wire.data.model !== budget.model) return refuse("broken_cap");
      const request = wire.data.request;
      if (budget.phase === "probe" && request.tools !== undefined) return refuse("cost_cap");
      const requested = request.generationConfig.maxOutputTokens;
      const reserved = ledger.reserveGenerate(budget, wire.data.model, requested);
      if (!reserved.ok) throw new Error(reserved.error);
      reservation = reserved.value;
      if (reservation.limit !== requested) {
        body = JSON.stringify({ ...wire.data, request: { ...request, generationConfig: { ...request.generationConfig, maxOutputTokens: reservation.limit } } });
        const adjusted = new Headers(headers);
        adjusted.delete("content-length");
        headers = adjusted;
      }
      budget.onGenerate?.(init.signal);
    } else {
      const reserved = ledger.reserveLoad(budget);
      if (!reserved.ok) throw new Error(reserved.error);
    }
    const deadline = AbortSignal.timeout(time);
    const signal = AbortSignal.any([deadline, ledger.signal, ...(init.signal == null ? [] : [init.signal])]);
    const replyTimedOut = budget.phase === "session" ? () => deadline.aborted || performance.now() >= budget.deadline : undefined;
    let response: Response;
    try { response = await transport(input, { ...init, body, ...(headers === undefined ? {} : { headers }), redirect: "error", signal }); }
    catch (error) {
      reservation?.finish(0, false);
      if (signal.aborted && replyTimedOut?.()) return refuse("reply_timeout");
      throw error;
    }
    if (signal.aborted && replyTimedOut?.()) {
      reservation?.finish(0, false);
      void response.body?.cancel().catch(() => undefined);
      return refuse("reply_timeout");
    }
    if (response.redirected) {
      reservation?.finish(0, false);
      void response.body?.cancel().catch(() => undefined);
      return refuse("broken_cap");
    }
    if (!response.ok) reservation?.finish(0, true);
    if (response.status === 429) {
      ledger.refuse("quota");
      void response.body?.cancel().catch(() => undefined);
      return new Response(null, { status: 429 });
    }
    if (response.status === 401) budget.onUnauthorized?.();
    if (response.body === null) {
      if (response.ok) reservation?.finish(0, false);
      return response;
    }
    let readable = response.body;
    if (budget.phase === "probe") readable = readable.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const size = ledger.reserveBytes(chunk.byteLength);
        if (!size.ok) { controller.error(new Error(size.error)); return; }
        controller.enqueue(chunk);
      },
    }), { signal });
    if (budget.phase === "session" || (response.ok && reservation !== undefined)) {
      readable = meterReply(readable, response.ok ? reservation : undefined, ledger, signal, replyTimedOut);
    }
    if (!response.ok && response.status !== 401) {
      const detail = await readBoundedBody(readable, 64 * 1024, signal);
      if (detail.complete && hasQuotaError(parseJson(detail.text))) {
        ledger.refuse("quota");
        return new Response(null, { status: 429 });
      }
      return new Response(detail.complete ? detail.text : null, { status: response.status, headers: response.headers });
    }
    return new Response(readable, { status: response.status, headers: response.headers });
  };
