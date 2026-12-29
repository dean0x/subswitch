import { z } from "zod";
import { NO_RETRY_HEADERS, upstreamStatusToAnthropicError, type AnthropicError, type AnthropicErrorType } from "./errors.js";
import type { Logger } from "./logger.js";
import { err, ok, type Result } from "./result.js";

export const ZAI_REPLY_ERRORS = {
  invalid_request_error: "Z.ai refused the request as not valid.",
  authentication_error: "Replace the key, then run `subswitch restart`. If the relay gets the key from its environment, stop the relay and start it from a shell that has the new key.",
  permission_error: "Z.ai refused access.",
  not_found_error: "Z.ai did not find the model or the endpoint.",
  request_too_large: "The request is too large for Z.ai.",
  rate_limit_error: "Z.ai returned a rate limit response.",
  api_error: "Z.ai returned an error.",
} as const satisfies Readonly<Record<AnthropicErrorType, string>>;

type ZaiErrorRow = AnthropicError & {
  readonly text: string;
  readonly retry: "never" | "after-digits";
  readonly errorCode: `${number}`;
  readonly event: `zai_${string}`;
};

const AUTH_REFUSED = {
  status: 401, type: "authentication_error", retry: "never", event: "zai_auth_refused", text: ZAI_REPLY_ERRORS.authentication_error,
} as const;
const PLAN_LIMIT = { status: 429, type: "rate_limit_error", retry: "never", event: "zai_plan_limit" } as const;
const TRANSIENT = { status: 429, type: "rate_limit_error", retry: "after-digits" } as const;
const SPEND_LIMIT = "You reached a Z.ai plan limit. The monthly spend limit blocks extra use.";

/** A wire code selects a complete fixed reply. Other wire fields do not enter the reply. */
const ZAI_ERRORS = {
  "1000": { ...AUTH_REFUSED, errorCode: "1000" },
  "1001": { ...AUTH_REFUSED, errorCode: "1001" },
  "1002": { ...AUTH_REFUSED, errorCode: "1002" },
  "1003": { ...AUTH_REFUSED, errorCode: "1003" },
  "1004": { ...AUTH_REFUSED, errorCode: "1004" },
  "1005": { ...AUTH_REFUSED, errorCode: "1005" },
  "1113": { ...PLAN_LIMIT, errorCode: "1113", text: "Z.ai could not apply plan quota or account balance. Check your plan and balance." },
  "1302": { ...TRANSIENT, errorCode: "1302", event: "zai_rate_limited", text: "Z.ai limited the request rate. Retry later." },
  "1305": { ...TRANSIENT, errorCode: "1305", event: "zai_overloaded", text: "Z.ai is temporarily overloaded. Retry later." },
  "1308": { ...PLAN_LIMIT, errorCode: "1308", text: "You reached a Z.ai plan usage limit. Check your plan for the reset time." },
  "1309": { ...PLAN_LIMIT, errorCode: "1309", text: "Your Z.ai Coding Plan expired. Check your subscription." },
  "1310": { ...PLAN_LIMIT, errorCode: "1310", text: "You reached a Z.ai weekly or monthly limit. Check your plan for the reset time." },
  "1311": { ...PLAN_LIMIT, errorCode: "1311", text: "Your Z.ai plan does not include this model." },
  "1313": { ...PLAN_LIMIT, errorCode: "1313", text: "Z.ai limited requests under its Fair Usage Policy." },
  "1314": { ...PLAN_LIMIT, errorCode: "1314", text: "Your Z.ai enterprise package expired." },
  "1315": { ...PLAN_LIMIT, errorCode: "1315", text: "Z.ai accepts this key only for an enterprise coding package." },
  "1316": { ...PLAN_LIMIT, errorCode: "1316", text: "You reached a Z.ai 5-hour limit. Your balance does not cover extra use." },
  "1317": { ...PLAN_LIMIT, errorCode: "1317", text: "You reached a Z.ai 7-day limit. Your balance does not cover extra use." },
  "1318": { ...PLAN_LIMIT, errorCode: "1318", text: SPEND_LIMIT },
  "1319": { ...PLAN_LIMIT, errorCode: "1319", text: SPEND_LIMIT },
  "1320": { ...PLAN_LIMIT, errorCode: "1320", text: SPEND_LIMIT },
  "1321": { ...PLAN_LIMIT, errorCode: "1321", text: SPEND_LIMIT },
} as const satisfies Readonly<Record<string, ZaiErrorRow>>;

type ZaiErrorCode = keyof typeof ZAI_ERRORS;
type KnownZaiError = (typeof ZAI_ERRORS)[ZaiErrorCode];
interface ZaiDiagnostic {
  readonly event: KnownZaiError["event"] | "zai_upstream_error";
  readonly errorCode?: ZaiErrorCode;
}
interface ZaiReply extends AnthropicError, ZaiDiagnostic {
  readonly text: string;
  readonly headers: Readonly<Record<string, string>>;
}
interface ErrorBodyState {
  readonly complete: boolean;
}

const ZaiErrorEnvelope = z.object({ error: z.object({ code: z.union([
  z.string().regex(/^\d{4}$/),
  z.int().min(1000).max(9999).transform(String),
]) }) });

const isZaiErrorCode = (code: string): code is ZaiErrorCode => Object.hasOwn(ZAI_ERRORS, code);

const codeFromEnvelope = (data: unknown): Result<ZaiErrorCode, "invalid_envelope" | "unknown_code"> => {
  const parsed = ZaiErrorEnvelope.safeParse(data);
  if (!parsed.success) return err("invalid_envelope");
  const { code } = parsed.data.error;
  return isZaiErrorCode(code) ? ok(code) : err("unknown_code");
};

/** The runner bounds the peek. A valid JSON prefix is not a complete error body. */
export const parseZaiErrorCode = (detail: string, { complete }: ErrorBodyState):
  Result<ZaiErrorCode, "incomplete_body" | "invalid_json" | "invalid_envelope" | "unknown_code"> => {
  if (!complete) return err("incomplete_body");
  let data: unknown;
  try { data = JSON.parse(detail); } catch { return err("invalid_json"); }
  return codeFromEnvelope(data);
};

const retryHeaders = (retryAfter: string | undefined): Readonly<Record<string, string>> =>
  retryAfter !== undefined && /^\d{1,6}$/.test(retryAfter) ? { "retry-after": retryAfter } : {};

const zaiReply = (row: KnownZaiError, retryAfter: string | undefined): ZaiReply => {
  const { status, type, text, event, errorCode } = row;
  return { status, type, text, event, errorCode, headers: row.retry === "never" ? NO_RETRY_HEADERS : retryHeaders(retryAfter) };
};

const statusReply = (status: number, retryAfter: string | undefined): ZaiReply => {
  const mapped = upstreamStatusToAnthropicError(status);
  return {
    ...mapped, text: ZAI_REPLY_ERRORS[mapped.type], event: "zai_upstream_error",
    headers: status === 401 || status === 429 ? {} : retryHeaders(retryAfter),
  };
};

const forRunner = ({ text, ...reply }: ZaiReply) => ({ ...reply, message: text });

export const renderZaiUpstreamError = (status: number, detail: string, headers: Headers, body: ErrorBodyState) => {
  const code = parseZaiErrorCode(detail, body);
  const retryAfter = headers.get("retry-after") ?? undefined;
  return forRunner(code.ok ? zaiReply(ZAI_ERRORS[code.value], retryAfter) : statusReply(status, retryAfter));
};

export const renderZaiJsonResponse = (detail: string, body: ErrorBodyState) => {
  const code = parseZaiErrorCode(detail, body);
  return forRunner(code.ok ? zaiReply(ZAI_ERRORS[code.value], undefined) : statusReply(502, undefined));
};

export const zaiErrorFrame = (data: unknown) => {
  const code = codeFromEnvelope(data);
  const { status, headers, ...frame } = code.ok ? zaiReply(ZAI_ERRORS[code.value], undefined) : statusReply(502, undefined);
  return { ...frame, decision: { status, headers } };
};

/** Pass only the fixed diagnostic from a reply, not its text or the upstream payload. */
export const logZaiError = (logger: Logger, { event, errorCode }: ZaiDiagnostic): void => {
  logger.log("warn", event, errorCode === undefined ? undefined : { errorCode });
};
