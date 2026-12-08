import type { ProviderAuth } from "./provider-auth.js";
import type { ProxyError } from "./errors.js";
import { abortable } from "./abortable.js";
import { classifyExecError, type KeychainReadError } from "./keychain-read.js";
import { err, ok, type Result } from "./result.js";

export const TOGETHER_API_KEY_ENV = "TOGETHER_API_KEY";
export const TOGETHER_KEYCHAIN_SERVICE = "Subswitch Together API key";
export const TOGETHER_KEYCHAIN_ACCOUNT = "subswitch";
const SECURITY_PATH = "/usr/bin/security";
const KEYCHAIN_TIMEOUT_MS = 10_000;
const KEYCHAIN_MAX_BYTES = 8 * 1024;

interface KeychainExecOptions {
  readonly env: { readonly HOME?: string };
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly encoding: "utf8";
  readonly killSignal: "SIGKILL";
  readonly signal: AbortSignal;
}

export interface TogetherKeyReaderDeps {
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly platform: NodeJS.Platform;
  /** Return false to refuse the loaded key: the reader then neither holds nor returns it. */
  readonly onKeyLoaded?: (key: string) => boolean;
  /** Use execFile semantics: reject on any failed exit. */
  readonly exec: (file: string, args: string[], options: KeychainExecOptions) => Promise<{ stdout: string }>;
  /** Start a one-shot timer and return its cancel function. */
  readonly setTimer: (expire: () => void, delayMs: number) => () => void;
}

type KeySource = "env" | "keychain";
type TogetherKey = { readonly key: string; readonly source: KeySource };
// Text doctor uses "missing" for an absent key or a Keychain fault. Only absence is confirmed.
type TogetherKeyResult =
  | Result<TogetherKey, "malformed" | "aborted">
  | { readonly ok: false; readonly error: "missing"; readonly confirmed?: true };

const confirmedMissing = (): TogetherKeyResult => ({ ok: false, error: "missing", confirmed: true });

const parseKey = (raw: string, source: KeySource): TogetherKeyResult => {
  const key = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
  if (key.length < 16 || key.length > 512 || /[^\x21-\x7E]/.test(key)) return err("malformed");
  return ok({ key, source });
};

/** Report the env key state without returning its value or checking the Keychain. */
export const envKeyPresence = (env: Readonly<NodeJS.ProcessEnv>): "present" | "absent" | "unknown" => {
  const raw = env[TOGETHER_API_KEY_ENV];
  if (raw === undefined) return "absent";
  return parseKey(raw, "env").ok ? "present" : "unknown";
};

export const envKeyPresent = (env: Readonly<NodeJS.ProcessEnv>): boolean => envKeyPresence(env) === "present";

const runKeychain = async (
  deps: TogetherKeyReaderDeps, readValue: boolean, caller?: AbortSignal,
): Promise<Result<string, KeychainReadError>> => {
  if (caller?.aborted) return err("exec_failed");
  const args = ["find-generic-password", "-s", TOGETHER_KEYCHAIN_SERVICE, "-a", TOGETHER_KEYCHAIN_ACCOUNT];
  if (readValue) args.push("-w");
  const deadline = new AbortController();
  const signal = caller === undefined ? deadline.signal : AbortSignal.any([deadline.signal, caller]);
  const cancelTimer = deps.setTimer(() => deadline.abort(), KEYCHAIN_TIMEOUT_MS);
  try {
    const { stdout } = await abortable(deps.exec(SECURITY_PATH, args, {
      env: deps.env.HOME === undefined ? {} : { HOME: deps.env.HOME },
      timeout: KEYCHAIN_TIMEOUT_MS,
      maxBuffer: KEYCHAIN_MAX_BYTES,
      encoding: "utf8",
      killSignal: "SIGKILL",
      signal,
    }), signal);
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
  readonly result: Promise<TogetherKeyResult>;
  waiters: number;
}

export const createTogetherKeyReader = (deps: TogetherKeyReaderDeps) => {
  let cached: TogetherKey | undefined;
  let pending: SharedRead | undefined;

  const remember = (result: TogetherKeyResult): TogetherKeyResult => {
    if (!result.ok) return result;
    if (deps.onKeyLoaded?.(result.value.key) === false) return err("malformed");
    cached = result.value;
    return result;
  };

  const beginRead = (): SharedRead => {
    const controller = new AbortController();
    const result = runKeychain(deps, true, controller.signal).then<TogetherKeyResult>((output) => {
      if (pending?.controller !== controller) return err("aborted");
      pending = undefined;
      if (controller.signal.aborted) return err("aborted");
      if (!output.ok) return output.error === "missing" ? confirmedMissing() : err("missing");
      return remember(parseKey(output.value, "keychain"));
    });
    return { controller, result, waiters: 0 };
  };

  const readKey = async (signal: AbortSignal): Promise<TogetherKeyResult> => {
    if (signal.aborted) return err("aborted");
    if (cached !== undefined) return ok(cached);
    if (pending === undefined) {
      const raw = deps.env[TOGETHER_API_KEY_ENV];
      if (raw !== undefined) {
        return remember(parseKey(raw, "env"));
      }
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

  const keychainItemPresence = async (signal?: AbortSignal): Promise<"present" | "absent" | "unknown"> => {
    if (deps.platform !== "darwin") return "unknown";
    const result = await runKeychain(deps, false, signal);
    if (signal?.aborted) return "unknown";
    if (result.ok) return "present";
    return result.error === "missing" ? "absent" : "unknown";
  };

  return { readKey, keychainItemPresence };
};

const togetherKeyHint = `Set ${TOGETHER_API_KEY_ENV} or add the macOS Keychain item "${TOGETHER_KEYCHAIN_SERVICE}".`;

/** The reader looks in the Keychain on macOS only, so other platforms get the env var hint alone. */
export const togetherKeyHintFor = (platform: NodeJS.Platform): string =>
  platform === "darwin" ? togetherKeyHint : `Set ${TOGETHER_API_KEY_ENV} (environment variable only on this platform).`;

export const createTogetherAuth = (reader: ReturnType<typeof createTogetherKeyReader>): ProviderAuth<"together"> => ({
  refreshable: false,
  getCredentials: async (signal = new AbortController().signal) => {
    const result = await reader.readKey(signal);
    if (result.ok) return ok({ provider: "together", authHeaders: { authorization: `Bearer ${result.value.key}` } });
    if (result.error === "aborted") return err({ kind: "timeout", message: "Together request timed out" });
    const reason = result.error === "malformed" ? "Together key is malformed." : "Together key is missing.";
    const message = `${reason} ${togetherKeyHint}`;
    if (result.error === "missing" && result.confirmed) {
      return err({ kind: "auth", message, cause: "credential_missing" });
    }
    return err({ kind: "auth", message });
  },
  forceRefresh: async () => err<ProxyError>({ kind: "auth", message: `Together uses a static key. ${togetherKeyHint}` }),
});
