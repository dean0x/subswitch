import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { estimateTokens } from "./codex-request.js";
import { formatOllamaAddress } from "./ollama-address.js";
import { aggregateFrames } from "./codex-response.js";
import type { OllamaProviderConfig } from "./config.js";
import { toAnthropicErrorBody } from "./errors.js";
import { noopLogger, type Logger } from "./logger.js";
import { parseOllamaTagsReply, parseOllamaVersionReply, projectOllamaShowEvidence, type OllamaCheckedModel } from "./ollama-discovery.js";
import { classifyOllamaUpstreamError, OLLAMA_ERRORS, renderOllamaError, type OllamaErrorCode } from "./ollama-errors.js";
import type { OllamaConnection, OllamaHttpBudget, OllamaHttpFailure } from "./ollama-http.js";
import { connectRefused } from "./ollama-install.js";
import { buildOllamaChat, prepareOllamaRequest } from "./ollama-request.js";
import { OLLAMA_CHECKS_MS, type OllamaRuntime, type OllamaRuntimeGeneration } from "./ollama-runtime.js";
import type { OllamaStartDeps } from "./ollama-start-gate.js";
import { createOllamaNdjsonTranslator, createOllamaThinkingCache, OLLAMA_REPLY_BYTES, type OllamaStreamFailure } from "./ollama-stream.js";
import { OLLAMA_EVENTS } from "./provider-events.js";
import type { ProviderHandler } from "./provider-handler.js";
import { respondJson } from "./provider-transport.js";
import { err, ok, type Result } from "./result.js";
import { LEG_TIMEOUT, runTranslatedLeg, withLegLifecycle } from "./translated-leg.js";

type Prepared = Extract<ReturnType<typeof prepareOllamaRequest>, { ok: true }>["value"];
type Chat = Extract<ReturnType<typeof buildOllamaChat>, { ok: true }>["value"];
type Fault = OllamaHttpFailure | { readonly code: OllamaErrorCode | OllamaHttpFailure["code"] };
type Stopped = "timeout" | "cancelled" | "owner_unverified";
type CheckResult<T> = Result<T, Fault>;

/** Bind this handler to one accepted request generation, not to a mutable current generation. */
export interface OllamaHandlerRuntime {
  readonly runtime: Pick<OllamaRuntime, "withConnection" | "readEvidence" | "readInstall">;
  readonly generation: Pick<OllamaRuntimeGeneration, "request" | "finishDiscovery" | "dropEvidence" | "markUnverified">;
  readonly clock: Pick<OllamaStartDeps<never>, "now" | "after">;
}

interface OllamaHandlerDeps {
  readonly provider: OllamaProviderConfig;
  readonly bodyWindow: number;
  readonly logger: Logger;
  readonly binding: OllamaHandlerRuntime;
}

const fault = <C extends Fault["code"]>(code: C) => err({ code });
const noCredential = async () => ok(undefined);
const NO_CREDENTIAL = { refreshable: false, getCredentials: noCredential, forceRefresh: noCredential };

function logError(logger: Logger, code: OllamaErrorCode): void {
  const row = OLLAMA_ERRORS[code];
  if ("event" in row) logger.log("warn", row.event, { errorCode: code });
}

function render(logger: Logger, code: OllamaErrorCode, options?: Parameters<typeof renderOllamaError>[2]) {
  const reply = renderOllamaError(code, "before_headers", options);
  logError(logger, code);
  // The literal phase always selects the HTTP row.
  return reply.form === "http" ? reply : { status: 502, type: reply.type, message: reply.message } as const;
}

function replyError(res: ServerResponse, logger: Logger, code: Fault["code"], binding: OllamaHandlerRuntime): void {
  if (code === "cancelled" || res.destroyed || res.writableEnded) return;
  const install = code === "too_old" ? binding.runtime.readInstall() : undefined;
  const reply = render(logger, code === "invalid_address" ? "owner_unverified" : code,
    install?.ok === true ? { installKind: install.value.kind } : undefined);
  respondJson(res, reply.status, toAnthropicErrorBody(reply.type, reply.message), "headers" in reply ? reply.headers : undefined);
}

async function readVersion(connection: OllamaConnection): Promise<CheckResult<string>> {
  const version = await connection.readVersion();
  if (!version.ok) return version.error.code === "bad_reply" ? fault("not_ollama") : version;
  if (version.value.status !== 200) return fault("not_ollama");
  const parsed = parseOllamaVersionReply(version.value.text);
  return parsed.ok ? parsed : fault(parsed.error === "too_old" ? "too_old" : "not_ollama");
}

async function proveModel(
  connection: OllamaConnection, binding: OllamaHandlerRuntime, address: string, canonicalName: string, budget: OllamaHttpBudget,
): Promise<CheckResult<OllamaCheckedModel>> {
  const { runtime, generation } = binding;
  const version = await readVersion(connection);
  if (!version.ok) return version;
  const identity = { address, canonicalName, serverVersion: version.value };
  const tags = await connection.readTags();
  if (!tags.ok) return tags;
  if (tags.value.status !== 200) return fault("bad_reply");
  const parsed = parseOllamaTagsReply(tags.value.text, address, version.value, canonicalName);
  if (!parsed.ok) return fault("bad_reply");
  const previous = runtime.readEvidence(identity);
  const [work] = parsed.value.rows;
  if (work === undefined) {
    if (previous !== undefined) generation.dropEvidence(previous.key);
    return fault("model_not_found");
  }
  if (parsed.value.rows.length !== 1 || work.kind === "skipped") return fault("model_unverified");
  if (work.kind === "checked") {
    if (work.evidence.locality !== "remote") return fault("model_unverified");
    generation.dropEvidence(previous?.key ?? work.evidence.key);
    return fault("cloud_refused");
  }
  if (work.key.canonicalName !== canonicalName) return fault("model_unverified");
  const discovered = previous === undefined ? await generation.finishDiscovery(connection, work, budget) : ok(previous);
  if (!discovered.ok) return fault(discovered.error);
  if (discovered.value.key.digest !== work.key.digest) {
    generation.dropEvidence(discovered.value.key);
    return fault("model_changed");
  }
  if (discovered.value.locality === "remote") {
    generation.dropEvidence(work.key);
    return fault("cloud_refused");
  }
  if (discovered.value.locality !== "local" || discovered.value.hasUnverifiedKeys) return fault("model_unverified");

  const show = await connection.readShow(work.key.canonicalName, work.request.runner);
  if (!show.ok) return show;
  if (show.value.status === 404) {
    generation.dropEvidence(work.key);
    return fault("model_not_found");
  }
  const checked = projectOllamaShowEvidence(work, show.value.status, show.value.text);
  if (checked.evidence.locality === "remote") {
    generation.dropEvidence(work.key);
    return fault("cloud_refused");
  }
  if (checked.showDigestMismatch) {
    generation.dropEvidence(work.key);
    return fault("model_changed");
  }
  return ok(checked);
}

function inactiveError(request: OllamaRuntimeGeneration["request"]) {
  const unavailable = request.unavailable();
  if (unavailable === undefined) return undefined;
  return unavailable === "relay_record_unavailable" ? unavailable : "owner_unverified";
}

function startError(code: Extract<Awaited<ReturnType<OllamaRuntimeGeneration["request"]["start"]>>, { ok: false }>["error"])
: OllamaErrorCode {
  switch (code) {
    case "deadline": return "timeout";
    case "busy": return "start_timeout";
    case "aborted": case "off": case "inactive": return "owner_unverified";
    default: return code;
  }
}

function runChat(res: ServerResponse, context: {
  readonly connection: OllamaConnection;
  readonly checked: OllamaCheckedModel;
  readonly chat: Chat;
  readonly prepared: Prepared;
  readonly binding: OllamaHandlerRuntime;
  readonly deps: OllamaHandlerDeps;
  readonly cache: ReturnType<typeof createOllamaThinkingCache>;
  readonly signal: AbortSignal;
  readonly resetIdle: () => void;
  readonly stopped: () => Stopped | undefined;
}) {
  const { connection, checked, chat, prepared, binding, deps: { provider, logger }, cache, signal, resetIdle, stopped } = context;
  const { evidence } = checked;
  const { serverVersion, canonicalName } = evidence.key;
  const adapter = connection.chat(serverVersion);
  let beforeChat: Stopped | undefined;
  let pipelineStarted = false;
  let observed: OllamaStreamFailure | undefined;
  function recordStreamFault(failure: OllamaStreamFailure): void {
    observed = failure;
    if (failure.code === "cloud_refused" || (failure.code === "bad_reply" && failure.unknownKey)) {
      binding.generation.markUnverified(evidence);
    }
  }
  const translated = createOllamaNdjsonTranslator({
    model: canonicalName, seed: randomUUID(), serverVersion, priorToolIds: prepared.priorToolIds, mode: prepared.mode,
    ...(chat.replayScope === undefined ? {} : { replay: { scope: chat.replayScope, cache } }),
    onFailure(failure: OllamaStreamFailure) {
      recordStreamFault(failure);
      logError(logger, failure.code);
      adapter.onFailure(failure);
    },
  });
  return runTranslatedLeg(res, {
    url: connection.chatUrl, name: "Ollama", model: canonicalName, body: chat.body,
    wantStream: prepared.mode === "stream", requestTimeoutMs: provider.requestTimeoutMs,
    streamIdleTimeoutMs: provider.streamIdleTimeoutMs, maxAggregateBytes: OLLAMA_REPLY_BYTES,
    events: OLLAMA_EVENTS, logger: noopLogger, auth: NO_CREDENTIAL, buildHeaders: () => ({}),
    countAggregateUtf8Bytes: true, redirect: "error", abortOnResponseTimeout: true, upstreamErrorLog: "none",
    fetchImpl: (input, init) => {
      beforeChat = stopped();
      return beforeChat === undefined ? adapter.fetchImpl(input, init) : Promise.reject(new Error(beforeChat));
    },
    createTranslator: () => { pipelineStarted = true; return translated; },
    aggregateFrames: translated.wrapAggregate(frames => {
      const result = aggregateFrames(frames, "ollama");
      if (result.ok) return result;
      const reply = render(logger, "bad_reply");
      return err({ kind: "upstream", status: reply.status, message: reply.message });
    }),
    renderUpstreamError(status, detail, headers, { complete }) {
      const code = classifyOllamaUpstreamError(status, complete ? detail : "", serverVersion, evidence.runnerKind);
      if (code === "model_not_found") binding.generation.dropEvidence(evidence.key);
      return render(logger, code, { retryAfter: headers.get("retry-after") });
    },
    renderJsonResponse: () => render(logger, "bad_reply"),
    renderRunnerError(error, diagnostic) {
      const failure = adapter.failure();
      if (observed === undefined && (failure?.code === "cloud_refused" || failure?.code === "bad_reply" || failure?.code === "stream_error")) {
        recordStreamFault(failure);
        logError(logger, failure.code);
      }
      const fallback = diagnostic === "aggregate_limit" ? "bad_reply" : pipelineStarted ? "stream_error" : "bad_reply";
      const code = observed?.code ?? beforeChat ?? stopped() ?? failure?.code ?? (error.kind === "timeout" ? "timeout" : fallback);
      const key = code === "cancelled" || code === "invalid_address" ? "owner_unverified" : code;
      // A client cancel is not a provider fault.
      const reply = render(observed === undefined && code !== "cancelled" ? logger : noopLogger, key);
      return { kind: "upstream", status: reply.status, message: reply.message };
    },
  }, { signal, resetIdle });
}

export function createOllamaHandler(deps: OllamaHandlerDeps): ProviderHandler {
  const { provider, bodyWindow, binding, logger } = deps;
  const address = formatOllamaAddress(provider.address);
  const cache = createOllamaThinkingCache();
  return {
    handleCountTokens(_req, res, raw) {
      const unavailable = inactiveError(binding.generation.request);
      if (unavailable !== undefined) return replyError(res, logger, unavailable, binding);
      respondJson(res, 200, JSON.stringify({ input_tokens: estimateTokens(raw) }), { "x-subswitch-token-count": "estimated" });
    },
    async handleMessages(_req, res, raw, parsed, canonicalModel) {
      const { now, after } = binding.clock;
      const deadline = now() + provider.requestTimeoutMs;
      const { generation: { request }, runtime } = binding;
      const unavailable = inactiveError(request);
      if (unavailable === "relay_record_unavailable") {
        replyError(res, logger, unavailable, binding);
        return;
      }
      const prepared = prepareOllamaRequest(parsed, raw, bodyWindow, canonicalModel);
      if (!prepared.ok) {
        replyError(res, logger, prepared.error, binding);
        return;
      }
      if (unavailable !== undefined) {
        replyError(res, logger, unavailable, binding);
        return;
      }
      for (const code of prepared.value.events) {
        logger.log("info", code === "unsupported_effort_dropped" ? code : OLLAMA_EVENTS.fieldDropped, { errorCode: code });
      }
      await withLegLifecycle(res, provider, async (signal, resetIdle) => {
        const budget = { signal, deadline, connectTimeoutMs: provider.connectTimeoutMs };
        const stopped = (): Stopped | undefined => {
          if (signal.reason === LEG_TIMEOUT || now() >= deadline) return "timeout";
          if (!request.allowed()) return "owner_unverified";
          if (signal.aborted) return "cancelled";
          return undefined;
        };
        const attempt = async (): Promise<CheckResult<void>> => {
          const before = stopped();
          if (before !== undefined) return fault(before);
          const at = now();
          const checkDeadline = Math.min(deadline, at + OLLAMA_CHECKS_MS);
          const controller = new AbortController();
          const stopChecks = checkDeadline < deadline ? after(checkDeadline - at, () => controller.abort()) : undefined;
          const connectionBudget = stopChecks === undefined ? budget : { ...budget, signal: AbortSignal.any([signal, controller.signal]) };
          const checksExpired = () => stopChecks !== undefined && (controller.signal.aborted || now() >= checkDeadline);
          let checking = true;
          try {
            const result = await runtime.withConnection(connectionBudget, async (connection): Promise<CheckResult<void>> => {
              const checked = await proveModel(connection, binding, address, prepared.value.canonicalName,
                { ...connectionBudget, deadline: checkDeadline });
              if (!checked.ok) return checked;
              if (checksExpired()) return fault("unreachable");
              // Another chat can block this model while these checks run.
              if (runtime.readEvidence(checked.value.evidence.key)?.hasUnverifiedKeys) return fault("model_unverified");
              checking = false;
              stopChecks?.();
              const chat = buildOllamaChat(prepared.value, checked.value.evidence, checked.value.capabilities, cache);
              if (!chat.ok) return fault(chat.error);
              await runChat(res, { connection, checked: checked.value, chat: chat.value, prepared: prepared.value,
                binding, deps, cache, signal, resetIdle, stopped });
              return ok(undefined);
            });
            return checking && checksExpired() ? fault("unreachable") : result;
          } finally {
            stopChecks?.();
          }
        };
        let result = await attempt();
        if (!result.ok && "connectCause" in result.error && connectRefused(result.error) && stopped() === undefined) {
          const started = await request.start(budget);
          result = started.ok ? await attempt() : fault(startError(started.error));
        }
        if (!result.ok) replyError(res, logger, stopped() ?? result.error.code, binding);
      }, { deadline, now, parentSignal: request.signal, ...(binding.clock === undefined ? {} : { after: binding.clock.after }) });
    },
  };
}
