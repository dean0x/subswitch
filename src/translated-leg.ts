import type { ServerResponse } from "node:http";
import { Readable, type Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { z } from "zod";
import { abortable } from "./abortable.js";
import {
  SYNTHESIZED_HEADER, SYNTHESIZED_MARKER, proxyErrorToAnthropic, toAnthropicErrorBody, toAnthropicErrorSse,
  type AnthropicError, type AnthropicErrorType, type ProxyError,
} from "./errors.js";
import { observeReadableSse } from "./limit-http-observer.js";
import { recordLimitFailure, type LimitContext } from "./limit-observation.js";
import type { LoggedUpstreamErrorType, Logger } from "./logger.js";
import type { HandOff, LegOutcome, UpstreamFailureObserver } from "./provider-handler.js";
import { createFrameWriter, readBoundedBody, respondJson, type BoundedText } from "./provider-transport.js";
import type { Result } from "./result.js";
import { classifyFailure } from "./routing/provider-failure.js";

const ERROR_BODY_PEEK_BYTES = 2048;
const UpstreamErrorBodySchema = z.object({ error: z.object({ type: z.string() }) });
const UpstreamErrorTypeSchema = z.enum([
  "invalid_request_error", "authentication_error", "permission_error", "not_found_error",
  "request_too_large", "rate_limit_error", "api_error", "overloaded_error",
]);

type AggregateOutcome =
  | { readonly kind: "message"; readonly message: Record<string, unknown> }
  | { readonly kind: "error"; readonly errorType: AnthropicErrorType; readonly message: string };

interface RenderedError extends AnthropicError {
  readonly message: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

interface ErrorBodyState {
  readonly complete: boolean;
}

export type PrepareBodyError =
  | { readonly kind: "unauthorized" }
  | { readonly kind: "failed"; readonly errorCode: string };

export interface TranslatedLegOptions<C> {
  readonly url: string;
  readonly name: string;
  readonly model: string;
  readonly body: object;
  readonly wantStream: boolean;
  readonly requestTimeoutMs: number;
  readonly streamIdleTimeoutMs: number;
  readonly maxAggregateBytes: number;
  /** Count UTF-8 bytes instead of string length for aggregate frames. */
  readonly countAggregateUtf8Bytes?: true;
  readonly logger: Logger;
  readonly events: {
    readonly upstream401Refreshing: string;
    readonly retryBoundViolated: string;
    readonly upstreamError: string;
    readonly streamInterrupted: string;
    readonly credentialLoadFailed: string;
  };
  readonly auth: {
    readonly refreshable: boolean;
    readonly getCredentials: (signal: AbortSignal) => Promise<Result<C, ProxyError>>;
    readonly forceRefresh: (signal: AbortSignal, failed: C) => Promise<Result<C, ProxyError>>;
  };
  readonly fetchImpl: typeof fetch;
  /** An unauthorized result shares the upstream 401 retry budget. */
  readonly prepareBody?: (credential: C, signal: AbortSignal) => Promise<Result<object, PrepareBodyError>>;
  /** Fixed diagnostic codes from the provider. Other preparation failures log "unknown". */
  readonly prepareErrorCodes?: ReadonlySet<string>;
  /** A provider can replace the runner's local failures with its own closed error table. */
  readonly renderRunnerError?: (error: ProxyError, diagnostic?: string) => ProxyError;
  readonly buildHeaders: (credential: C) => Record<string, string>;
  readonly createTranslator: () => { readonly parser: Transform; readonly translator: Transform };
  readonly aggregateFrames: (frames: readonly string[]) => Result<AggregateOutcome, ProxyError>;
  readonly renderUpstreamError: (status: number, detail: string, headers: Headers, body: ErrorBodyState) => RenderedError;
  readonly limitKey?: LimitContext;
  readonly onUpstreamFailure?: UpstreamFailureObserver | undefined;
  readonly handOff?: HandOff | undefined;
  readonly proxyErrorHeaders?: (kind: ProxyError["kind"]) => Record<string, string> | undefined;
  readonly redirect: "follow" | "error";
  readonly abortOnResponseTimeout?: true;
  readonly upstreamErrorLog?: "type" | "none";
  readonly renderJsonResponse?: (detail: string, body: ErrorBodyState) => RenderedError;
  /** A complete error event keeps its fixed reply if the upstream stream later fails. */
  readonly getStreamErrorReply?: () => RenderedError | undefined;
  /** HTTP reply for an error event in a completed aggregate. Defaults to 502. */
  readonly aggregateErrorReply?: (errorType: AnthropicErrorType) => {
    readonly status: number;
    readonly headers?: Readonly<Record<string, string>>;
  };
}

type Refusal = { readonly source: "inference" | "prepare" };
type ReplyError = (error: ProxyError, reason?: LegOutcome["reason"]) => void;
type ReplyRenderedError = (error: RenderedError, mapped?: LegOutcome) => void;
export type FramePipeline = readonly [Readable, Transform, Transform];
type RunnerErrorOptions = Pick<TranslatedLegOptions<unknown>, "name" | "renderRunnerError">;
export type FrameSinkOptions = Pick<TranslatedLegOptions<unknown>, "name" | "logger" | "model" | "maxAggregateBytes" | "renderRunnerError"> & {
  readonly events: Pick<TranslatedLegOptions<unknown>["events"], "streamInterrupted">;
};
type CollectFramesOptions = Pick<FrameSinkOptions, "name" | "maxAggregateBytes" | "renderRunnerError"> &
  Pick<TranslatedLegOptions<unknown>, "aggregateFrames" | "abortOnResponseTimeout" | "countAggregateUtf8Bytes" |
    "aggregateErrorReply" | "getStreamErrorReply">;
type LegTimeouts = Pick<TranslatedLegOptions<unknown>, "requestTimeoutMs" | "streamIdleTimeoutMs">;
interface LegLifecycle {
  readonly signal: AbortSignal;
  readonly resetIdle: () => void;
}
interface LegDeadline {
  readonly deadline: number;
  readonly now: () => number;
  readonly after?: (ms: number, run: () => void) => () => void;
  readonly parentSignal: AbortSignal;
}

export const LEG_TIMEOUT = Symbol("leg timeout");

function afterTimer(ms: number, run: () => void): () => void {
  const timer = setTimeout(run, ms).unref();
  return () => clearTimeout(timer);
}

const signInFailure = (reason: LegOutcome["reason"], error: ProxyError): LegOutcome =>
  ({ kind: "sign_in_failed", reason, error });

const credentialFailureReason = (error: ProxyError, lastRefusal: Refusal | undefined): LegOutcome["reason"] | undefined =>
  error.kind === "auth" && error.cause === "credential_refused" && lastRefusal?.source === "inference" ? "upstream_auth" : undefined;

const respondLegError = (res: ServerResponse, error: RenderedError, handOff?: HandOff, mapped?: LegOutcome): LegOutcome | undefined => {
  if (res.headersSent || res.destroyed || res.writableEnded) return;
  if (mapped !== undefined && handOff?.mode === "take") return mapped;
  const message = mapped !== undefined && handOff?.mode === "report" ? `${error.message} ${handOff.note}` : error.message;
  respondJson(res, error.status, toAnthropicErrorBody(error.type, message), error.headers);
  return handOff === undefined ? undefined : mapped;
};

const runnerError = (options: RunnerErrorOptions, error: ProxyError, diagnostic?: string): ProxyError =>
  options.renderRunnerError?.(error, diagnostic) ?? error;

const timeoutError = (options: RunnerErrorOptions): ProxyError =>
  runnerError(options, { kind: "timeout", message: `${options.name} request timed out` });

const errorName = (cause: unknown): string => cause instanceof Error ? cause.name : "unknown";

const PREPARE_ERROR_NAMES = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError",
  "AggregateError", "AbortError", "TimeoutError"]);

const prepareRejectionCode = (cause: unknown): string => {
  const name = errorName(cause);
  return PREPARE_ERROR_NAMES.has(name) ? name : "unknown";
};

const credentialLoadFailure = <C>(options: TranslatedLegOptions<C>, errorCode: string): ProxyError => {
  options.logger.log("error", options.events.credentialLoadFailed, { model: options.model, errorCode });
  return runnerError(options, { kind: "upstream", status: 500, message: `${options.name} credential load failed` }, errorCode);
};

/** End the wait on abort, even if the operation does not stop. */
const waitForAuthStep = async <C, T, E>(res: ServerResponse, options: TranslatedLegOptions<C>,
  start: () => Promise<Result<T, E>>, signal: AbortSignal, replyError: ReplyError,
  rejectionCode: (cause: unknown) => string): Promise<Result<T, E> | undefined> => {
  let result: Result<T, E> | undefined;
  let failure: ProxyError | undefined;
  try {
    if (!res.destroyed && !res.writableEnded && !signal.aborted) result = await abortable(start(), signal);
  } catch (cause) {
    // A cancelled wait is not a fault. The cause message can hold a credential.
    if (!signal.aborted) failure = credentialLoadFailure(options, rejectionCode(cause));
  }
  if (res.destroyed || res.writableEnded) return;
  if (signal.aborted) {
    replyError(timeoutError(options));
    return;
  }
  if (failure !== undefined) replyError(failure);
  return result;
};

const waitForCredential = async <C>(res: ServerResponse, options: TranslatedLegOptions<C>,
  start: () => Promise<Result<C, ProxyError>>, signal: AbortSignal, replyError: ReplyError,
  lastRefusal?: Refusal): Promise<{ readonly value: C } | undefined> => {
  const result = await waitForAuthStep(res, options, start, signal, replyError, errorName);
  if (result === undefined) return;
  if (result.ok) return result;
  replyError(result.error, options.handOff === undefined ? undefined : credentialFailureReason(result.error, lastRefusal));
};

/** Return unauthorized only for a local preparation step. An HTTP 401 keeps its response. */
const requestAttempt = async <C>(res: ServerResponse, options: TranslatedLegOptions<C>, credential: C, signal: AbortSignal,
  replyError: ReplyError): Promise<Response | "unauthorized" | undefined> => {
  const { prepareBody, name } = options;
  let body = options.body;
  if (prepareBody !== undefined) {
    const prepared = await waitForAuthStep(res, options, () => prepareBody(credential, signal), signal, replyError,
      prepareRejectionCode);
    if (prepared === undefined || res.destroyed || res.writableEnded) return;
    if (signal.aborted) {
      replyError(timeoutError(options));
      return;
    }
    if (!prepared.ok) {
      if (prepared.error.kind === "unauthorized") return "unauthorized";
      const { errorCode } = prepared.error;
      replyError(credentialLoadFailure(options, options.prepareErrorCodes?.has(errorCode) ? errorCode : "unknown"));
      return;
    }
    body = prepared.value;
  }
  try {
    return await options.fetchImpl(options.url, {
      method: "POST",
      headers: options.buildHeaders(credential),
      body: JSON.stringify(body),
      // Keep the fetch init unchanged for the follow policy.
      ...(options.redirect === "follow" ? {} : { redirect: options.redirect }),
      signal,
    });
  } catch {
    if (!res.writableEnded && !res.destroyed) {
      replyError(signal.aborted ? timeoutError(options) : runnerError(options, { kind: "upstream", message: `${name} upstream unreachable` }));
    }
  }
};

/** Return the upstream response, or end the request here if no response is available. */
const requestUpstream = async <C>(res: ServerResponse, options: TranslatedLegOptions<C>, signal: AbortSignal,
  replyError: ReplyError): Promise<Response | undefined> => {
  const { auth, events, logger, model, name } = options;
  const initial = await waitForCredential(res, options, () => auth.getCredentials(signal), signal, replyError);
  if (initial === undefined) return;
  let credential = initial.value;
  const maxAttempts = auth.refreshable ? 2 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const response = await requestAttempt(res, options, credential, signal, replyError);
    if (response === undefined) return;
    if (response !== "unauthorized" && (response.status !== 401 || attempt + 1 === maxAttempts)) return response;
    if (attempt + 1 === maxAttempts) {
      replyError(runnerError(options, { kind: "auth", message: `${name} request unauthorized` }));
      return;
    }
    logger.log("warn", events.upstream401Refreshing, { model });
    if (response !== "unauthorized" && response.body !== null) {
      await abortable(response.body.cancel(), signal).catch(() => undefined);
    }
    const lastRefusal: Refusal = { source: response === "unauthorized" ? "prepare" : "inference" };
    // The refresh gets the request signal for its waits only, so a sent refresh still completes and is saved.
    const refreshed = await waitForCredential(res, options, () => auth.forceRefresh(signal, credential), signal, replyError, lastRefusal);
    if (refreshed === undefined) return;
    credential = refreshed.value;
  }
  // The last attempt must return a response or report an error.
  logger.log("error", events.retryBoundViolated, { model });
  replyError({ kind: "upstream", status: 500, message: `${name} internal error` });
};

const peekErrorBody = (response: Response, signal: AbortSignal): Promise<BoundedText> =>
  readBoundedBody(response.body, ERROR_BODY_PEEK_BYTES, signal).catch(() => ({ text: "", complete: false, truncated: false }));

const errorBodyState = (body: BoundedText): ErrorBodyState => ({ complete: body.complete && !body.truncated });

const classifyUpstreamErrorType = (detail: string): LoggedUpstreamErrorType => {
  let value: unknown;
  try { value = JSON.parse(detail); } catch { return "none"; }
  const body = UpstreamErrorBodySchema.safeParse(value);
  if (!body.success) return "none";
  const type = UpstreamErrorTypeSchema.safeParse(body.data.error.type);
  return type.success ? type.data : "other";
};

const handOffHeaders = (headers: Headers): Headers => {
  const retryAfter = headers.get("retry-after");
  return new Headers(retryAfter !== null && /^\d{1,6}$/.test(retryAfter) ? { "retry-after": retryAfter } : undefined);
};

const relayUpstreamError = async <C>(options: TranslatedLegOptions<C>, upstream: Response,
  signal: AbortSignal, replyError: ReplyError, replyRenderedError: ReplyRenderedError): Promise<void> => {
  const { logger, limitKey, events, model, onUpstreamFailure } = options;
  const mapped = options.handOff !== undefined && upstream.status === 401;
  // The mapped reply needs no body detail. Do not wait for upstream cancellation.
  if (mapped) void upstream.body?.cancel().catch(() => undefined);
  const body = mapped ? { text: "", complete: false, truncated: false }
    : await (options.abortOnResponseTimeout ? peekErrorBody(upstream, signal) : readBoundedBody(upstream.body, ERROR_BODY_PEEK_BYTES));
  const detail = body.text;
  if ((mapped || options.abortOnResponseTimeout) && signal.aborted) {
    replyError(timeoutError(options));
    return;
  }
  if (limitKey !== undefined) {
    recordLimitFailure(logger, limitKey,
      { transport: "http", status: upstream.status, committed: false, headers: upstream.headers,
        text: detail, truncated: Buffer.byteLength(detail) >= ERROR_BODY_PEEK_BYTES });
    if (onUpstreamFailure !== undefined) {
      try {
        onUpstreamFailure(classifyFailure({ provider: limitKey.provider, product: limitKey.product, account: "translated" },
          upstream.status, body, Date.now(), upstream.headers.get("retry-after")));
      } catch {
        // The observer cannot replace the leg's reply or add a log line.
      }
    }
  }
  if (options.upstreamErrorLog !== "none") logger.log("warn", events.upstreamError, {
    model, status: upstream.status,
    ...(options.upstreamErrorLog === "type" ? { upstreamErrorType: classifyUpstreamErrorType(detail) } : {}),
  });
  const error = options.renderUpstreamError(upstream.status, detail,
    mapped ? handOffHeaders(upstream.headers) : upstream.headers, errorBodyState(body));
  replyRenderedError(error, mapped ? signInFailure("upstream_auth", { kind: "auth", message: error.message }) : undefined);
};

const streamFailure = (options: RunnerErrorOptions, signal: AbortSignal, diagnostic?: string): ProxyError =>
  signal.aborted && options.renderRunnerError !== undefined ? timeoutError(options)
    : runnerError(options, { kind: "upstream", message: `${options.name} stream interrupted` }, diagnostic);

export const streamFrames = async (res: ServerResponse, options: Omit<FrameSinkOptions, "maxAggregateBytes">, streams: FramePipeline,
  signal: AbortSignal): Promise<void> => {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", [SYNTHESIZED_HEADER]: SYNTHESIZED_MARKER });
  res.socket?.setNoDelay(true);
  // Keep the client response outside the pipeline so an upstream error can still send an SSE frame.
  const writeFrame = createFrameWriter(res, signal);
  try {
    await pipeline(...streams, async (source) => {
      for await (const chunk of source) await writeFrame(String(chunk));
    });
    res.end();
  } catch {
    options.logger.log("warn", options.events.streamInterrupted, { model: options.model });
    if (!res.writableEnded && !res.destroyed) {
      const error = streamFailure(options, signal);
      res.write(toAnthropicErrorSse("api_error", error.message));
      res.end();
    }
  }
};

export const collectFrames = async (res: ServerResponse, options: CollectFramesOptions, streams: FramePipeline,
  signal: AbortSignal, replyError: ReplyError): Promise<void> => {
  const frames: string[] = [];
  let aggregateSize = 0;
  let interrupted = false;
  try {
    await pipeline(...streams, async (source) => {
      for await (const chunk of source) {
        const frame = String(chunk);
        aggregateSize += options.countAggregateUtf8Bytes ? Buffer.byteLength(frame) : frame.length;
        // Reject the pipeline immediately at the bound. Do not aggregate partial frames.
        if (aggregateSize > options.maxAggregateBytes) throw new Error("sse_aggregate_too_large");
        frames.push(frame);
      }
    });
  } catch {
    interrupted = true;
  }
  const errorReply = aggregateSize <= options.maxAggregateBytes ? options.getStreamErrorReply?.() : undefined;
  if (errorReply !== undefined) {
    respondLegError(res, errorReply);
    return;
  }
  if (interrupted) {
    replyError(signal.aborted && options.abortOnResponseTimeout
      ? timeoutError(options)
      : streamFailure(options, signal, aggregateSize > options.maxAggregateBytes ? "aggregate_limit" : undefined));
    return;
  }
  const aggregated = options.aggregateFrames(frames);
  if (!aggregated.ok) {
    replyError(aggregated.error);
  } else if (aggregated.value.kind === "error") {
    const { errorType, message } = aggregated.value;
    const reply = options.aggregateErrorReply?.(errorType) ?? { status: 502 };
    respondLegError(res, { ...reply, type: errorType, message });
  } else {
    respondJson(res, 200, JSON.stringify(aggregated.value.message));
  }
};

/** Share the request abort signal with the leg. Start the idle timer on the first reset. */
export const withLegLifecycle = async <T>(res: ServerResponse, options: LegTimeouts,
  body: (signal: AbortSignal, resetIdle: () => void) => Promise<T>, limit?: LegDeadline): Promise<T> => {
  const controller = new AbortController();
  const signal = limit === undefined ? controller.signal : AbortSignal.any([controller.signal, limit.parentSignal]);
  const onClientClose = (): void => {
    if (!res.writableFinished) controller.abort();
  };
  if (res.destroyed) onClientClose();
  res.on("close", onClientClose);
  const after = limit?.after ?? afterTimer;
  const remaining = () => limit === undefined ? Infinity : limit.deadline - limit.now();
  const timeout = () => controller.abort(LEG_TIMEOUT);
  const schedule = (ms: number) => {
    const delay = Math.min(ms, remaining());
    if (delay > 0) return after(delay, timeout);
    timeout();
    return undefined;
  };
  const stopTotal = schedule(options.requestTimeoutMs);
  let stopIdle: (() => void) | undefined;
  const resetIdle = (): void => {
    stopIdle?.();
    if (!signal.aborted) stopIdle = schedule(options.streamIdleTimeoutMs);
  };

  try {
    return await body(signal, resetIdle);
  } finally {
    stopTotal?.();
    stopIdle?.();
    res.off("close", onClientClose);
  }
};

export const runTranslatedLeg = async <C>(res: ServerResponse, options: TranslatedLegOptions<C>, lifecycle?: LegLifecycle)
: Promise<LegOutcome | undefined> => {
  const run = async (signal: AbortSignal, resetIdle: () => void): Promise<LegOutcome | undefined> => {
    let outcome: LegOutcome | undefined;
    const replyRenderedError: ReplyRenderedError = (error, mapped) => {
      outcome = respondLegError(res, error, options.handOff, mapped);
    };
    const replyError: ReplyError = (error, reason) => replyRenderedError({
      ...proxyErrorToAnthropic(error), message: error.message, headers: options.proxyErrorHeaders?.(error.kind),
    }, reason === undefined ? undefined : signInFailure(reason, error));
    const upstream = await requestUpstream(res, options, signal, replyError);
    if (upstream === undefined) return outcome;
    if (!upstream.ok) {
      await relayUpstreamError(options, upstream, signal, replyError, replyRenderedError);
      return outcome;
    }
    if (upstream.body === null) {
      replyError(runnerError(options, { kind: "upstream", message: `${options.name} upstream returned an empty body` }));
      return;
    }
    if (options.renderJsonResponse && upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json") {
      const body = await peekErrorBody(upstream, signal);
      if (signal.aborted) {
        replyError(timeoutError(options));
        return;
      }
      const error = options.renderJsonResponse(body.text, errorBodyState(body));
      replyRenderedError(error);
      return;
    }
    const { parser, translator } = options.createTranslator();
    const bodyStream = Readable.fromWeb(upstream.body as WebReadableStream<Uint8Array>,
      options.abortOnResponseTimeout ? { signal } : undefined);
    if (options.limitKey !== undefined) observeReadableSse(options.logger, options.limitKey, bodyStream, upstream.headers);
    bodyStream.on("data", resetIdle);
    resetIdle();
    const streams = [bodyStream, parser, translator] as const;
    if (options.wantStream) await streamFrames(res, options, streams, signal);
    else await collectFrames(res, options, streams, signal, replyError);
    return undefined;
  };
  return lifecycle === undefined ? withLegLifecycle(res, options, run) : run(lifecycle.signal, lifecycle.resetIdle);
};
