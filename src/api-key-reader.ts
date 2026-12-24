import { abortable } from "./abortable.js";
import type { ProxyError } from "./errors.js";
import { classifyExecError, type KeychainReadError } from "./keychain-read.js";
import type { ProviderId } from "./models.js";
import type { ProviderAuth } from "./provider-auth.js";
import { err, ok, type Result } from "./result.js";

export const API_KEYCHAIN_PATH = "/usr/bin/security";
export const API_KEYCHAIN_TIMEOUT_MS = 10_000;
const KEYCHAIN_MAX_BYTES = 8 * 1024;

export interface ApiKeySpec {
  readonly envName: string;
  readonly keychainService: string;
  readonly keychainAccount: string;
  readonly label: string;
}

export interface KeychainExecOptions {
  readonly env: { readonly HOME?: string };
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly encoding: "utf8";
  readonly killSignal: "SIGKILL";
  readonly signal: AbortSignal;
}

export interface ApiKeyReaderDeps {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly platform: NodeJS.Platform;
  /** Return false to refuse the key without a cache entry. */
  readonly onKeyLoaded?: (key: string) => boolean;
  /** Use execFile semantics: reject on any failed exit. */
  readonly exec: (file: string, args: string[], options: KeychainExecOptions) => Promise<{ stdout: string }>;
  /** Start a one-shot timer and return its cancel function. */
  readonly setTimer: (expire: () => void, delayMs: number) => () => void;
}

type KeySource = "env" | "keychain";
type ApiKey = { readonly key: string; readonly source: KeySource };
// Text doctor uses "missing" for an absent key or a Keychain fault. Only absence is confirmed.
type ApiKeyResult =
  | Result<ApiKey, "malformed" | "aborted">
  | { readonly ok: false; readonly error: "missing"; readonly confirmed?: true };

type KeyPresence = "present" | "absent" | "unknown";

const confirmedMissing = (): ApiKeyResult => ({ ok: false, error: "missing", confirmed: true });

export const parseApiKeyFormat = (raw: string): Result<string, "malformed"> => {
  const key = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (key.length < 16 || key.length > 512 || /[^\x21-\x7E]/.test(key)) return err("malformed");
  return ok(key);
};

const parseKey = (raw: string, source: KeySource): ApiKeyResult => {
  const result = parseApiKeyFormat(raw);
  return result.ok ? ok({ key: result.value, source }) : result;
};

/** Report the env key state without its value or a Keychain call. */
export const apiKeyEnvPresence = (env: Readonly<NodeJS.ProcessEnv>, spec: ApiKeySpec): KeyPresence => {
  const raw = env[spec.envName];
  if (raw === undefined) return "absent";
  return parseKey(raw, "env").ok ? "present" : "unknown";
};

export const isApiKeyFormat = (key: string): boolean => parseKey(key, "keychain").ok;

export const apiKeychainExecOptions = (home: string | undefined, signal: AbortSignal): KeychainExecOptions => ({
  env: home === undefined ? {} : { HOME: home },
  timeout: API_KEYCHAIN_TIMEOUT_MS, maxBuffer: KEYCHAIN_MAX_BYTES,
  encoding: "utf8", killSignal: "SIGKILL", signal,
});

const runKeychain = async (
  spec: ApiKeySpec, deps: ApiKeyReaderDeps, readValue: boolean, caller?: AbortSignal,
): Promise<Result<string, KeychainReadError>> => {
  if (caller?.aborted) return err("exec_failed");
  const args = ["find-generic-password", "-s", spec.keychainService, "-a", spec.keychainAccount];
  if (readValue) args.push("-w");
  const deadline = new AbortController();
  const signal = caller === undefined ? deadline.signal : AbortSignal.any([deadline.signal, caller]);
  const cancelTimer = deps.setTimer(() => deadline.abort(), API_KEYCHAIN_TIMEOUT_MS);
  try {
    const { stdout } = await abortable(deps.exec(API_KEYCHAIN_PATH, args, apiKeychainExecOptions(deps.env.HOME, signal)), signal);
    if (signal.aborted) return err(deadline.signal.aborted ? "timeout" : "exec_failed");
    if (!readValue && Buffer.byteLength(stdout, "utf8") > KEYCHAIN_MAX_BYTES) return err("output_too_large");
    return ok(stdout);
  } catch (cause) {
    // An exec error can contain the key in stdout or in the error text.
    if (deadline.signal.aborted) return err("timeout");
    return err(signal.aborted ? "exec_failed" : classifyExecError(cause));
  } finally {
    cancelTimer();
  }
};

interface SharedRead {
  readonly controller: AbortController;
  readonly result: Promise<ApiKeyResult>;
  waiters: number;
}

export const createApiKeyReader = (spec: ApiKeySpec, deps: ApiKeyReaderDeps) => {
  let cached: ApiKey | undefined;
  let pending: SharedRead | undefined;

  const remember = (result: ApiKeyResult): ApiKeyResult => {
    if (!result.ok) return result;
    if (deps.onKeyLoaded?.(result.value.key) === false) return err("malformed");
    cached = result.value;
    return result;
  };

  const beginRead = (): SharedRead => {
    const controller = new AbortController();
    const result = runKeychain(spec, deps, true, controller.signal).then<ApiKeyResult>((output) => {
      if (pending?.controller !== controller) return err("aborted");
      pending = undefined;
      if (controller.signal.aborted) return err("aborted");
      if (!output.ok) return output.error === "missing" ? confirmedMissing() : err("missing");
      return remember(parseKey(output.value, "keychain"));
    });
    return { controller, result, waiters: 0 };
  };

  const readKey = async (signal: AbortSignal): Promise<ApiKeyResult> => {
    if (signal.aborted) return err("aborted");
    if (cached !== undefined) return ok(cached);
    if (pending === undefined) {
      const raw = deps.env[spec.envName];
      if (raw !== undefined) return remember(parseKey(raw, "env"));
      if (deps.platform !== "darwin") return confirmedMissing();
      pending = beginRead();
    }
    const read = pending;
    read.waiters++;
    try {
      return await abortable(read.result, signal);
    } catch {
      return err("aborted");
    } finally {
      read.waiters--;
      if (read.waiters === 0 && pending === read) {
        pending = undefined;
        read.controller.abort();
      }
    }
  };

  const keychainItemPresence = async (signal?: AbortSignal): Promise<KeyPresence> => {
    if (deps.platform !== "darwin") return "unknown";
    const result = await runKeychain(spec, deps, false, signal);
    if (signal?.aborted) return "unknown";
    if (result.ok) return "present";
    return result.error === "missing" ? "absent" : "unknown";
  };

  return { readKey, keychainItemPresence };
};

const keychainHint = (spec: ApiKeySpec): string =>
  `Set ${spec.envName} or add the macOS Keychain item "${spec.keychainService}".`;

/** Other platforms get the env var hint alone. */
export const apiKeyHintFor = (spec: ApiKeySpec, platform: NodeJS.Platform): string =>
  platform === "darwin" ? keychainHint(spec) : `Set ${spec.envName} (environment variable only on this platform).`;

export const createApiKeyAuth = <P extends ProviderId>(
  provider: P, spec: ApiKeySpec, reader: ReturnType<typeof createApiKeyReader>, hint = keychainHint(spec),
): ProviderAuth<P> => {
  const { label } = spec;
  return {
    refreshable: false,
    getCredentials: async (signal = new AbortController().signal) => {
      const result = await reader.readKey(signal);
      if (result.ok) return ok({ provider, authHeaders: { authorization: `Bearer ${result.value.key}` } });
      if (result.error === "aborted") return err({ kind: "timeout", message: `${label} request timed out` });
      const reason = result.error === "malformed" ? "malformed" : "missing";
      const message = `${label} key is ${reason}. ${hint}`;
      if (result.error === "missing" && result.confirmed) {
        return err({ kind: "auth", message, cause: "credential_missing" });
      }
      return err({ kind: "auth", message });
    },
    forceRefresh: async () => err<ProxyError>({ kind: "auth", message: `${label} uses a static key. ${hint}` }),
  };
};
