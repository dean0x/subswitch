import type { CursorHostToParent } from "./cursor-host-protocol.js";
import type { CursorSdk } from "./cursor-sdk-loader.js";

export type CursorRunFault = Extract<CursorHostToParent, { kind: "run_fault" }>["code"];
export type CursorOperationFault = Extract<CursorHostToParent, { kind: "operation_fault" }>["code"];
type SdkErrorClasses = Pick<CursorSdk, "AuthenticationError" | "RateLimitError" | "NetworkError" | "RunLimitReachedError">;

/** The only check of SDK error text. Return a yes or a no, never the text. */
const REFUSAL_PHRASE = "blocked under the model provider's usage guidelines";
const isProviderRefusal = (fault: object): boolean =>
  "message" in fault && typeof fault.message === "string" && fault.message.includes(REFUSAL_PHRASE);

/** The error codes of SDK 1.6.1: names in capitals from the service, other names from the SDK and its transport. */
const FAULT_OF_CODE: ReadonlyMap<string, CursorRunFault> = new Map([
  ...["BAD_API_KEY", "BAD_USER_API_KEY", "NOT_LOGGED_IN", "INVALID_AUTH_ID", "AGENT_REQUIRES_LOGIN", "AUTH_TOKEN_NOT_FOUND",
    "AUTH_TOKEN_EXPIRED", "UNAUTHORIZED", "unauthenticated", "unauthorized"].map((code) => [code, "key_refused"] as const),
  ...["FREE_USER_USAGE_LIMIT", "PRO_USER_USAGE_LIMIT", "USAGE_PRICING_REQUIRED", "USAGE_PRICING_REQUIRED_CHANGEABLE",
    "quota_exceeded"].map((code) => [code, "usage_limit"] as const),
  ...["FREE_USER_RATE_LIMIT_EXCEEDED", "PRO_USER_RATE_LIMIT_EXCEEDED", "OPENAI_RATE_LIMIT_EXCEEDED", "GENERIC_RATE_LIMIT_EXCEEDED",
    "API_KEY_RATE_LIMIT", "RATE_LIMITED", "RATE_LIMITED_CHANGEABLE", "RESOURCE_EXHAUSTED", "resource_exhausted",
    "rate_limited"].map((code) => [code, "rate_limited"] as const),
  ...["PRO_USER_ONLY", "FREE_TIER_UPGRADE_REQUIRED", "NOT_HIGH_ENOUGH_PERMISSIONS", "permission_denied",
    "feature_unavailable"].map((code) => [code, "plan_no_sdk"] as const),
  ...["NETWORK_ERROR", "TIMEOUT", "unavailable", "deadline_exceeded", "timeout",
    "connection_stalled"].map((code) => [code, "network_error"] as const),
  ...["RUN_LIMIT_REACHED", "run_limit_reached"].map((code) => [code, "run_limit_reached"] as const),
]);

/** Map an SDK error or a run error to one closed code. A known code comes before the class. */
export const classifySdkFault = (sdk: SdkErrorClasses, fault: unknown): CursorRunFault => {
  if (typeof fault !== "object" || fault === null) return "run_failed";
  const code = "code" in fault && typeof fault.code === "string" ? fault.code : "";
  if (code === "OPENAI") return isProviderRefusal(fault) ? "provider_refusal" : "provider_error";
  const known = FAULT_OF_CODE.get(code);
  if (known !== undefined) return known;
  if (fault instanceof sdk.AuthenticationError) return "key_refused";
  if (fault instanceof sdk.RateLimitError) return "rate_limited";
  if (fault instanceof sdk.NetworkError) return "network_error";
  return fault instanceof sdk.RunLimitReachedError ? "run_limit_reached" : "run_failed";
};

const OPERATION_FAULTS: ReadonlySet<CursorRunFault> = new Set<CursorOperationFault>([
  "signed_out", "key_refused", "auth_file_unavailable", "auth_file_unsafe", "rate_limited", "usage_limit", "plan_no_sdk", "network_error",
]);
const isOperationFault = (fault: CursorRunFault): fault is CursorOperationFault => OPERATION_FAULTS.has(fault);

/** The same map for an operation with no run. */
export const classifyOperationFault = (sdk: SdkErrorClasses, fault: unknown): CursorOperationFault => {
  const code = classifySdkFault(sdk, fault);
  return isOperationFault(code) ? code : "run_failed";
};
