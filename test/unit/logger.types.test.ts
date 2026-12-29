/**
 * Compile-time proofs for the logger field-key completeness invariant.
 *
 * There are no runtime assertions here -- `npm run typecheck` is the gate, and it covers
 * this file because tsconfig.json includes `test/**\/*.ts`. Everything lives inside a
 * function that is never called, so the file contributes no test cases and executes
 * nothing under `node --test`.
 *
 * The proof uses the same `Exclude<keyof LogFields, (typeof FIELD_KEYS)[number]>` idiom
 * that lived in src/logger.ts as a module-level check. Moving it here follows the
 * project convention: module-level compile-time proofs belong in the *.types.test.ts
 * family (config.types.test.ts, provider-auth.types.test.ts, provider-events.types.test.ts);
 * in-src `const _exhaustive: never` guards are reserved for function-local switch guards.
 *
 * To re-verify: temporarily remove one key from FIELD_KEYS in src/logger.ts and run
 * `npm run typecheck`. You should see:
 *   Type 'true' is not assignable to type 'never'.
 * Restore the key and typecheck should pass clean.
 */
import type { LogFields } from "../../src/logger.js";
import { FIELD_KEYS } from "../../src/logger.js";
import type { SUBSWITCH_VERSION } from "../../src/version.js";

const fieldKeysCoversAllLogFields = (): void => {
  // Every key declared in LogFields must appear in FIELD_KEYS.
  // If FIELD_KEYS is missing a key, Exclude<...> is non-never, _FieldKeysComplete
  // resolves to `never`, and the assignment below is a compile error:
  //   Type 'true' is not assignable to type 'never'.
  type _FieldKeysComplete = Exclude<keyof LogFields, (typeof FIELD_KEYS)[number]> extends never ? true : never;
  const _check: _FieldKeysComplete = true;
  void _check;

  // The satisfies annotation on FIELD_KEYS itself (in src/logger.ts) covers the other
  // direction: every value in FIELD_KEYS must be a valid keyof LogFields.
  // Together the two constraints make the mapping a bijection at compile time.
};
void fieldKeysCoversAllLogFields;

const redirectFieldType = (): void => {
  type RedirectField = Pick<LogFields, "redirect">;
  type Expected = { readonly redirect?: string };
  type Matches = [RedirectField, Expected] extends [Expected, RedirectField] ? true : false;
  const matches: Matches = true;
  void matches;
};
void redirectFieldType;

const fallbackFieldTypes = (): void => {
  type Fields = Pick<LogFields, "fallbackTo" | "fallbackReason" | "triggers" | "cooldownUntil">;
  type Expected = {
    readonly fallbackTo?: string;
    readonly fallbackReason?: "limit" | "overload" | "server_error" | "probe" | "returned" | "fallback_limit";
    readonly triggers?: readonly ("limit" | "overload" | "server_error")[];
    readonly cooldownUntil?: number;
  };
  type Matches = [Fields, Expected] extends [Expected, Fields] ? true : false;
  const matches: Matches = true;
  void matches;
};
void fallbackFieldTypes;

const authFallbackFieldTypes = (): void => {
  type Fields = Pick<LogFields, "provider" | "entry" | "reason">;
  type Expected = {
    readonly provider?: "codex" | "together" | "kimi" | "gemini" | "cursor" | "zai" | "agy" | "ollama" | "devin" | "grok";
    readonly entry?: number;
    readonly reason?: "parse" | "schema" | "size" | "host" | "read" | "ollama_alias" |
      "upstream_auth" |
      "unknown_model" | "not_claude" | "provider_off" | "source_not_allowed" | "local_provider" | "history_thinking";
  };
  type Matches = [Fields, Expected] extends [Expected, Fields] ? true : false;
  const matches: Matches = true;
  const closedTarget: string extends NonNullable<LogFields["target"]> ? false : true = true;
  const noHistory: "history" extends keyof LogFields ? false : true = true;
  void [matches, closedTarget, noHistory];
};
void authFallbackFieldTypes;

const lifecycleFieldTypes = (): void => {
  type LifecycleFields = Pick<LogFields, "pid" | "signal" | "exitCode" | "version" | "requesterPid" | "requesterPpid">;
  type Expected = {
    readonly pid?: number;
    readonly signal?: "SIGINT" | "SIGTERM" | "SIGHUP";
    readonly exitCode?: number;
    readonly version?: typeof SUBSWITCH_VERSION;
    readonly requesterPid?: number;
    readonly requesterPpid?: number;
  };
  type Matches = [LifecycleFields, Expected] extends [Expected, LifecycleFields] ? true : false;
  const matches: Matches = true;
  void matches;
};
void lifecycleFieldTypes;
