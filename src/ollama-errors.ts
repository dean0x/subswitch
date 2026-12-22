import { Buffer } from "node:buffer";
import type { AnthropicError } from "./errors.js";
import { OLLAMA_VERSION_FLOOR, selectOllamaRuleSet } from "./ollama-models.js";
import type { OllamaRunnerKind } from "./ollama-models.js";
import { OLLAMA_EVENTS } from "./provider-events.js";

type OllamaErrorEvent = Exclude<(typeof OLLAMA_EVENTS)[keyof typeof OLLAMA_EVENTS], "ollama_sign_in_failed">
  | "invalid_qualified";

type OllamaErrorEntry = AnthropicError & {
  readonly text: string;
  readonly hint?: string | ((kind: OllamaInstallKind) => string);
  readonly event?: OllamaErrorEvent;
  readonly retryAfter?: "2" | "5" | "30" | "upstream";
};

const UPDATE_LINES = {
  app_bundle: "Open the Ollama app and install its update, or download it from https://ollama.com/download.",
  homebrew: "Run: brew upgrade ollama",
  other: "Download it from https://ollama.com/download.",
} as const;
export type OllamaInstallKind = keyof typeof UPDATE_LINES;

export const OLLAMA_ERRORS = {
  // The opt-in handler owns hints.notEnabled and the route log.
  off: { status: 400, type: "invalid_request_error", text: "Ollama is not turned on." },
  invalid_id: {
    status: 400, type: "invalid_request_error", event: "invalid_qualified",
    text: "Invalid model id after the ollama: qualifier.",
  },
  invalid_qualifier: {
    status: 400, type: "invalid_request_error", event: "invalid_qualified",
    text: "Use ollama:<name> with a lower-case prefix and no leading space.",
  },
  unsupported_path: {
    status: 400, type: "invalid_request_error",
    text: "This path does not support ollama: models.",
  },
  unread_model: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.unreadModel,
    text: "Subswitch could not read the model of this request, and the request names an ollama: model.",
    hint: "Put the model field first in the request body.",
  },
  request_invalid: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.requestRejected,
    text: "The request has a malformed body or history for the Ollama route.",
  },
  content_unsupported: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.requestRejected,
    text: "This Ollama model cannot take some content of this request without loss.",
    hint: "Pick a model that supports this content, or remove it.",
  },
  not_installed: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.notInstalled,
    text: "Subswitch found no Ollama that it can start.",
    hint: "Subswitch does not start an Ollama from Homebrew on Apple silicon; start it yourself, then the route works. To install Ollama, go to https://ollama.com/download.",
  },
  too_old: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.versionUnsupported,
    text: "This Ollama version is too old for Subswitch.",
    hint: (kind: OllamaInstallKind) => `Update Ollama to ${OLLAMA_VERSION_FLOOR} or newer. ${UPDATE_LINES[kind]}`,
  },
  not_ollama: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.serverUnrecognized,
    text: "The server at the Ollama address did not answer as Ollama.",
    hint: "Check providers.ollama.address or stop the other program on that port.",
  },
  owner_refused: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.ownerRefused,
    text: "The Ollama server is not run by your user.", hint: "Run Ollama as your own user.",
  },
  listener_exposed: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.listenerExposed,
    text: "The Ollama server listens on every network interface, so Subswitch does not send prompts to it.",
    hint: "Set Ollama to listen on this computer only.",
  },
  owner_unverified: {
    status: 503, type: "api_error", event: OLLAMA_EVENTS.ownerUnverified,
    text: "Subswitch could not check who runs the Ollama server.", hint: "Retry; if it repeats, run subswitch doctor.",
  },
  relay_record_unavailable: {
    status: 503, type: "api_error",
    text: "Subswitch could not save its relay record.", hint: "Correct the state folder and restart Subswitch.",
  },
  start_failed: {
    status: 503, type: "api_error", event: OLLAMA_EVENTS.startFailed, retryAfter: "30",
    text: "Ollama did not start.", hint: "Open Ollama once, then retry.",
  },
  start_timeout: {
    status: 503, type: "api_error", event: OLLAMA_EVENTS.startTimeout, retryAfter: "5",
    text: "Ollama is still starting.", hint: "Retry in a few seconds.",
  },
  unreachable: {
    status: 503, type: "api_error", event: OLLAMA_EVENTS.unreachable,
    text: "Subswitch could not reach the Ollama server.", hint: "Run subswitch doctor.",
  },
  model_not_found: {
    status: 404, type: "not_found_error", event: OLLAMA_EVENTS.modelNotFound,
    text: "This model is not installed in Ollama.", hint: "Pull it with ollama pull, or pick another model in the agent picker.",
  },
  model_pending: {
    status: 503, type: "api_error", event: OLLAMA_EVENTS.modelPending, retryAfter: "2",
    text: "Subswitch has not finished its check of this Ollama model.", hint: "Retry in a few seconds.",
  },
  model_changed: {
    status: 503, type: "api_error", event: OLLAMA_EVENTS.modelChanged, retryAfter: "2",
    text: "This Ollama model changed after Subswitch checked it.", hint: "Retry; Subswitch checks it again.",
  },
  model_unsupported: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.modelUnsupported,
    text: "This Ollama model cannot serve Claude Code: it lacks tool support or enough context.",
    hint: "Pick a model that doctor lists as routable.",
  },
  model_unverified: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.modelUnverified,
    text: "Subswitch cannot verify that this Ollama model runs on this machine.",
    hint: "Update Subswitch, or pick a model that doctor lists as routable.",
  },
  cloud_refused: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.cloudRefused,
    text: "This Ollama model runs off this machine, so Subswitch does not route to it.", hint: "Pick a local model.",
  },
  prompt_too_long: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.promptTooLong,
    text: "prompt is too long: the request does not fit the context of this local model.",
  },
  forced_tool_choice: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.requestRejected,
    text: "The Ollama route does not accept a forced tool choice.",
  },
  image_url: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.requestRejected,
    text: "The Ollama route accepts only base64 images.",
  },
  tool_unsupported: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.requestRejected,
    text: "The Ollama route does not run server tools or deferred tools.",
    hint: "Turn off the server tool, or route this agent to another provider.",
  },
  field_unsupported: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.requestRejected,
    text: "The Ollama route cannot keep the meaning of a field in this request.",
    hint: "Update Subswitch, or route this agent to another provider.",
  },
  model_too_large: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.modelTooLarge,
    text: "This Ollama model does not fit in memory at the context that Subswitch needs.",
    hint: "Close other models in Ollama, or pick a smaller model.",
  },
  request_refused: {
    status: 400, type: "invalid_request_error", event: OLLAMA_EVENTS.requestRefused,
    text: "Ollama refused the request.",
  },
  busy: {
    status: 503, type: "api_error", event: OLLAMA_EVENTS.busy, retryAfter: "upstream",
    text: "Ollama is busy. Retry later.",
  },
  server_error: {
    status: 502, type: "api_error", event: OLLAMA_EVENTS.upstreamError,
    text: "Ollama returned an error.", hint: "Run subswitch doctor.",
  },
  stream_error: {
    status: 502, type: "api_error", event: OLLAMA_EVENTS.streamInterrupted,
    text: "Ollama stopped with an error during the reply.",
  },
  bad_reply: {
    status: 502, type: "api_error", event: OLLAMA_EVENTS.replyInvalid,
    text: "Ollama sent a reply that Subswitch cannot read.",
  },
  timeout: {
    status: 504, type: "api_error", event: OLLAMA_EVENTS.timeout,
    text: "Ollama request timed out.", hint: "Raise providers.ollama.requestTimeoutMs or streamIdleTimeoutMs.",
  },
} as const satisfies Readonly<Record<string, OllamaErrorEntry>>;

export type OllamaErrorCode = keyof typeof OLLAMA_ERRORS;

const ERROR_PEEK_BYTES = 2048;

/** Classify a pre-header error without returning any text from the peek. */
export function classifyOllamaUpstreamError(
  status: number, peek: string, serverVersion: string, runnerKind: OllamaRunnerKind | undefined,
): OllamaErrorCode {
  const rules = selectOllamaRuleSet(serverVersion);
  const runner = runnerKind === undefined ? undefined : rules?.runners.get(runnerKind);
  if (rules !== undefined && runner !== undefined &&
    (status === runner.overflow.status || status === runner.loadOutOfMemory.status)) {
    const text = localErrorText(peek, rules.replies.localError);
    if (text !== undefined) {
      if (status === runner.overflow.status && matchesText(text, runner.overflow.text)) return "prompt_too_long";
      if (status === runner.loadOutOfMemory.status && runner.loadOutOfMemory.patterns.some((pattern) => pattern.test(text))) {
        return "model_too_large";
      }
    }
  }
  if (status === 404) return "model_not_found";
  if (status === 429 || status === 503) return "busy";
  if (status === 401 || status === 403) return "request_refused";
  if (status >= 400 && status < 500) return "request_refused";
  if (status >= 500 && status < 600) return "server_error";
  return "bad_reply";
}

function localErrorText(peek: string, envelope: RegExp): string | undefined {
  if (peek.length > ERROR_PEEK_BYTES || Buffer.byteLength(peek) > ERROR_PEEK_BYTES) return undefined;
  const quotedText = envelope.exec(peek)?.[1];
  if (quotedText === undefined) return undefined;
  try {
    const text: unknown = JSON.parse(quotedText);
    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}

function matchesText(text: string, pattern: string | RegExp): boolean {
  return typeof pattern === "string" ? text === pattern : pattern.test(text);
}

type OllamaErrorPhase = "before_headers" | "after_headers" | "aggregate";
type OllamaErrorOptions = {
  readonly installKind?: OllamaInstallKind;
  readonly retryAfter?: string | null | undefined;
};
type RenderedOllamaError = {
  readonly code: OllamaErrorCode;
  readonly type: AnthropicError["type"];
  readonly message: string;
  readonly event: OllamaErrorEvent | undefined;
} & (
  | { readonly form: "http"; readonly status: number; readonly headers: Readonly<Partial<Record<"retry-after", string>>> }
  | { readonly form: "sse" }
);

/** Use the row's HTTP status before headers or for an aggregate. After headers, use one SSE error frame. */
export function renderOllamaError(
  code: OllamaErrorCode, phase: OllamaErrorPhase, options: OllamaErrorOptions = {},
): RenderedOllamaError {
  const { status, type, text, hint, event, retryAfter } : OllamaErrorEntry = OLLAMA_ERRORS[code];
  const detail = typeof hint === "function" ? hint(options.installKind ?? "other") : hint;
  const common = { code, type, message: detail === undefined ? text : `${text} ${detail}`, event };
  if (phase === "after_headers") return { ...common, form: "sse" };
  const delay = retryAfter === "upstream" ? options.retryAfter : retryAfter;
  const headers = typeof delay === "string" && /^[0-9]{1,6}$/.test(delay) ? { "retry-after": delay } : {};
  return { ...common, form: "http", status, headers };
}
