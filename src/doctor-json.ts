import { isUtf8 } from "node:buffer";
import { isAbsolute, join } from "node:path";
import { abortable } from "./abortable.js";
import { codexRecordState } from "./codex-auth.js";
import { credentialKeyProvider, providerConfigFor, kimiCredentialFor, MAX_CONFIG_BYTES, type BoundedFileReadError, type LoadConfigResult } from "./config.js";
import { GEMINI_KEYCHAIN_ACCOUNT, GEMINI_KEYCHAIN_SERVICE } from "./gemini-constants.js";
import type { KeychainItem, KeychainReadError } from "./keychain-read.js";
import type { KimiErrorCode } from "./kimi-errors.js";
import type { KeyProviderId } from "./api-key-specs.js";
import { PROVIDER_IDS, type ProviderId } from "./models.js";
import { err, ok, type Result } from "./result.js";
import { SUBSWITCH_VERSION } from "./version.js";

const PROBE_MS = 1_000;
const TOTAL_MS = 3_000;
const MAX_PROVIDERS = 16;
const MAX_OUTPUT_BYTES = 16 * 1024;
const GEMINI_ITEM = { service: GEMINI_KEYCHAIN_SERVICE, account: GEMINI_KEYCHAIN_ACCOUNT } as const;
const CURSOR_ITEM = { service: "cursor-access-token", account: "cursor-user" } as const;

type Presence = "present" | "absent" | "unknown";
type State = "signed_in" | "signed_out" | "expired" | "unknown" | "not_checked";
interface SignIn {
  readonly state: State;
  readonly expiresAt: string | null;
  readonly renewable: boolean;
}

type ReportError = "provider_limit" | "output_limit" | "invalid_clock";

export interface DoctorJsonDeps {
  readonly now: () => number;
  readonly platform: NodeJS.Platform;
  readonly home: string | undefined;
  readonly apiKeys: { readonly [K in KeyProviderId]: {
    readonly env: () => Presence;
    readonly probe: (signal: AbortSignal) => Promise<Presence>;
  } };
  /** Perform the bounded read off the caller's event loop. Stop the reader on abort. */
  readonly readBoundedFile: (path: string, cap: number, signal: AbortSignal) => Promise<Result<Buffer | undefined, BoundedFileReadError>>;
  /** Read the validated store record only. Stop the read on abort. */
  readonly readKimi: (path: string, signal: AbortSignal) => Promise<Result<{ readonly expires_at: number }, KimiErrorCode>>;
  /**
   * Query only attributes at the fixed login Keychain path. Omit `-w` and `-g`.
   * Apply a deadline and use `SIGKILL` on timeout or abort.
   * One test with a locked Keychain showed no dialog. This result is not a platform guarantee.
   */
  readonly probeKeychain: (item: KeychainItem, signal: AbortSignal) => Promise<Result<{ readonly modifiedAtMs: number }, KeychainReadError>>;
  /** Check the directory entry once. Do not open or follow the file. */
  readonly lstat: (path: string, signal: AbortSignal) => Promise<{ readonly isFile: () => boolean }>;
}

const signIn = (state: State, expiresAt: string | null = null, renewable = false): SignIn => ({ state, expiresAt, renewable });
const presenceState = { present: "signed_in", absent: "signed_out", unknown: "unknown" } as const;

const isoDate = (ms: number): string | undefined => {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};

const observe = async <T>(run: () => Promise<T>, signal: AbortSignal): Promise<T | undefined> => {
  if (signal.aborted) return undefined;
  try {
    const value = await abortable(run(), signal);
    return signal.aborted ? undefined : value;
  } catch {
    // A failed dependency can include paths, credentials or process output.
    return undefined;
  }
};

const keychainPresence = async (deps: DoctorJsonDeps, item: KeychainItem, signal: AbortSignal): Promise<Presence> => {
  if (deps.platform !== "darwin") return "unknown";
  const result = await observe(() => deps.probeKeychain(item, signal), signal);
  if (result?.ok) return "present";
  return result?.error === "missing" ? "absent" : "unknown";
};

const cursorFilePresence = async (deps: DoctorJsonDeps, signal: AbortSignal): Promise<Presence> => {
  const { home } = deps;
  if (home === undefined || !isAbsolute(home)) return "unknown";
  const presence = await observe(async () => {
    try {
      const entry = await deps.lstat(join(home, ".cursor", "auth.json"), signal);
      return entry.isFile() ? "present" : "unknown";
    } catch (cause) {
      return cause instanceof Error && "code" in cause && cause.code === "ENOENT" ? "absent" : "unknown";
    }
  }, signal);
  return presence ?? "unknown";
};

type Probe = (config: LoadConfigResult["config"], deps: DoctorJsonDeps, enabled: boolean, signal: AbortSignal) => Promise<SignIn>;

const apiKeyProbe = (id: KeyProviderId, envWhenOff: boolean): Probe => async (config, deps, enabled, signal) => {
  const row = credentialKeyProvider(id, providerConfigFor(config, id));
  if (!row.ok || row.value === undefined) return signIn("unknown");
  if (!enabled && !envWhenOff) return signIn("not_checked");
  const { env: checkEnv, probe } = deps.apiKeys[row.value.id];
  const presence = checkEnv();
  if (presence !== "absent") return signIn(presenceState[presence]);
  if (!enabled) return signIn("not_checked");
  if (deps.platform !== "darwin") return signIn("unknown");
  const probed = await observe(() => probe(signal), signal);
  return signIn(presenceState[probed ?? "unknown"]);
};

const probes: Readonly<Record<ProviderId, Probe>> = {
  codex: async (config, deps, _enabled, signal) => {
    const result = await observe(() => deps.readBoundedFile(config.providers.codex.authFile, MAX_CONFIG_BYTES, signal), signal);
    if (!result?.ok) return signIn("unknown");
    if (result.value === undefined) return signIn("signed_out");
    if (!isUtf8(result.value)) return signIn("unknown");
    const { usable, expiresAtMs, renewable } = codexRecordState(result.value.toString("utf8"));
    if (!usable) return signIn("unknown");
    return signIn("signed_in", expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(), renewable);
  },
  kimi: async (config, deps, _enabled, signal) => {
    const { authFile } = kimiCredentialFor(config.providers.kimi);
    const result = await observe(() => deps.readKimi(authFile, signal), signal);
    if (result?.ok) {
      const expiry = isoDate(result.value.expires_at * 1_000);
      return expiry === undefined ? signIn("unknown") : signIn("signed_in", expiry, true);
    }
    if (result?.error === "credential_missing") return signIn("signed_out");
    if (result?.error === "reauthorization_required") return signIn("expired");
    return signIn("unknown");
  },
  together: apiKeyProbe("together", true),
  zai: apiKeyProbe("zai", false),
  gemini: async (_config, deps, _enabled, signal) => signIn(presenceState[await keychainPresence(deps, GEMINI_ITEM, signal)]),
  cursor: async (_config, deps, _enabled, signal) => {
    const [keychain, file] = await Promise.all([keychainPresence(deps, CURSOR_ITEM, signal), cursorFilePresence(deps, signal)]);
    if (keychain === "present" || file === "present") return signIn("signed_in");
    if (keychain === "absent" && file === "absent") return signIn("signed_out");
    return signIn("unknown");
  },
};

const withDeadline = async <T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
};

/** Return one complete line or a fixed failure. The caller owns stdout and the exit code. */
export const runDoctorJson = async (
  { config, configuredProviders }: Pick<LoadConfigResult, "config" | "configuredProviders">,
  deps: DoctorJsonDeps,
): Promise<Result<string, ReportError>> => {
  if (PROVIDER_IDS.length > MAX_PROVIDERS) return err("provider_limit");
  const checkedAt = isoDate(deps.now());
  if (checkedAt === undefined) return err("invalid_clock");
  const providers = await withDeadline(TOTAL_MS, (total) => Promise.all(PROVIDER_IDS.map((id) =>
    withDeadline(PROBE_MS, async (probe) => {
      const enabled = id === "codex" || configuredProviders.has(id);
      const state = await probes[id](config, deps, enabled, AbortSignal.any([total, probe]));
      return { id, enabled, ...state };
    }))));
  const line = `${JSON.stringify({ schema: 1, version: SUBSWITCH_VERSION, checkedAt, providers })}\n`;
  return Buffer.byteLength(line, "utf8") <= MAX_OUTPUT_BYTES ? ok(line) : err("output_limit");
};
