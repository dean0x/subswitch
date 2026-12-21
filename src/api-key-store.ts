import { abortable } from "./abortable.js";
import { API_KEYCHAIN_PATH, API_KEYCHAIN_TIMEOUT_MS, apiKeychainExecOptions, isApiKeyFormat,
  type ApiKeySpec, type KeychainExecOptions } from "./api-key-reader.js";
import { err, ok, type Result } from "./result.js";

export type KeychainWriteExec = (file: string, args: string[], options: KeychainExecOptions, input: string) => Promise<void>;
export type KeychainWriteError = "unsafe_input" | "timeout" | "write_failed";

// The interactive tool parses one command line. Permit no control or quoting characters.
const safeSpecField = (value: string): boolean => value.length > 0 && !/[^A-Za-z0-9 ._-]/.test(value);
export const isKeychainWriteKey = (key: string): boolean => key.length > 0 && !/[^A-Za-z0-9._-]/.test(key);

const keychainWriteLine = (spec: ApiKeySpec, key: string): Result<string, "unsafe_input"> => {
  if (!safeSpecField(spec.keychainAccount) || !safeSpecField(spec.keychainService)
    || !isApiKeyFormat(key) || !isKeychainWriteKey(key)) return err("unsafe_input");
  return ok(`add-generic-password -U -a "${spec.keychainAccount}" -s "${spec.keychainService}" -w ${key}\n`);
};

export const storeKeychainKey = async (spec: ApiKeySpec, key: string, exec: KeychainWriteExec, home?: string):
  Promise<Result<void, KeychainWriteError>> => {
  const line = keychainWriteLine(spec, key);
  if (!line.ok) return line;
  const signal = AbortSignal.timeout(API_KEYCHAIN_TIMEOUT_MS);
  if (signal.aborted) return err("timeout");
  try {
    await abortable(exec(API_KEYCHAIN_PATH, ["-i"], apiKeychainExecOptions(home, signal), line.value), signal);
    return signal.aborted ? err("timeout") : ok(undefined);
  } catch {
    return err(signal.aborted ? "timeout" : "write_failed");
  }
};
