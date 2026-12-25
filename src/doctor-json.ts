import { isUtf8 } from "node:buffer";
import { isAbsolute, join } from "node:path";
import { abortable } from "./abortable.js";
import { devinDataHome } from "./devin-runner.js";
import type { BoundedFileReadError } from "./bounded-file.js";
import { codexRecordState } from "./codex-auth.js";
import type { AppBundleTrustFs } from "./binary-trust.js";
import type { cursorKeyEnvPresence, probeCursorStoredSignIn } from "./cursor-auth.js";
import { credentialKeyProvider, directProviderState, providerConfigFor, kimiCredentialFor, MAX_CONFIG_BYTES,
  type LoadConfigResult, type OllamaProviderConfig } from "./config.js";
import { formatOllamaAddress, parseOllamaAddress } from "./ollama-address.js";
import { probeOllama, type OllamaHttpBudget, type OllamaHttpDeps } from "./ollama-http.js";
import type { CursorSdkFault } from "./cursor-sdk-loader.js";
import { connectRefused, detectOllamaInstall } from "./ollama-install.js";
import { ollamaSnapshotLocation, readOllamaSnapshot, type OllamaSnapshot } from "./ollama-snapshot.js";
import type { ProveOllamaOwner } from "./ollama-owner.js";
import type { KimiErrorCode } from "./kimi-errors.js";
import type { KeyProviderId } from "./api-key-specs.js";
import { PROVIDER_IDS, type ProviderId } from "./models.js";
import { err, ok, type Result } from "./result.js";
import { SUBSWITCH_VERSION } from "./version.js";

const PROBE_MS = 1_000;
const TOTAL_MS = 3_000;
const MAX_PROVIDERS = 16;
const MAX_OUTPUT_BYTES = 16 * 1024;

type Presence = "present" | "absent" | "unknown";
type State = "signed_in" | "signed_out" | "expired" | "unknown" | "not_checked" | "removed";
interface SignIn {
  readonly state: State;
  readonly expiresAt: string | null;
  readonly renewable: boolean;
}

/** Only the Cursor row has this field. The other providers need no optional package. */
interface CursorCheck extends SignIn {
  readonly sdk: "present" | "absent" | "incompatible" | "unknown";
}

type ReportError = "provider_limit" | "output_limit" | "invalid_clock";

export interface OllamaDoctorDeps extends Pick<OllamaHttpDeps, "connect"> {
  readonly binaryFs: AppBundleTrustFs;
  readonly proveOwner: ProveOllamaOwner;
  readonly snapshotDirectory: string;
  readonly readSnapshot?: typeof readOllamaSnapshot;
}

export interface DoctorJsonDeps {
  readonly ollama?: OllamaDoctorDeps;
  readonly now: () => number;
  readonly platform: NodeJS.Platform;
  readonly home?: string | undefined;
  readonly lstat?: (path: string, signal: AbortSignal) => Promise<{ readonly isFile: () => boolean }>;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly apiKeys: { readonly [K in KeyProviderId]: {
    readonly env: () => Presence;
    readonly probe: (signal: AbortSignal) => Promise<Presence>;
  } };
  /** Perform the bounded read off the caller's event loop. Stop the reader on abort. */
  readonly readBoundedFile: (path: string, cap: number, signal: AbortSignal) => Promise<Result<Buffer | undefined, BoundedFileReadError>>;
  /** Read the validated store record only. Stop the read on abort. */
  readonly readKimi: (path: string, signal: AbortSignal) => Promise<Result<{ readonly expires_at: number }, KimiErrorCode>>;
  /** Local checks only. They load no SDK, start no host and read no sign-in. */
  readonly cursor: {
    readonly locateSdk: () => Result<unknown, CursorSdkFault>;
    readonly key: () => ReturnType<typeof cursorKeyEnvPresence>;
    /** Check the directory entry of the stored sign-in once. Do not open or follow the file. */
    readonly stored: () => ReturnType<typeof probeCursorStoredSignIn>;
  };
}

type OllamaRow = { readonly name: string; readonly verdict: OllamaSnapshot["rows"][number]["verdict"]
  | { readonly routable: false; readonly reason: "model_pending" } };
type OllamaInspection =
  | { readonly kind: "off"; readonly state: "not_checked" }
  | { readonly kind: "not_installed"; readonly state: "signed_out"; readonly address: string }
  | { readonly kind: "unavailable" | "not_ollama"; readonly state: "unknown"; readonly address: string }
  | { readonly kind: "too_old"; readonly state: "unknown"; readonly address: string }
  | { readonly kind: "live" | "stopped"; readonly state: "signed_in" | "unknown"; readonly address: string;
      readonly version: string | undefined; readonly rows: readonly OllamaRow[]; readonly skippedNames: number;
      readonly snapshot: "present" | "absent" | "unsafe"; readonly snapshotPath: string };

export async function inspectOllama(
  config: OllamaProviderConfig, deps: OllamaDoctorDeps | undefined, enabled: boolean, budget?: OllamaHttpBudget,
): Promise<OllamaInspection> {
  if (!enabled) return { kind: "off", state: "not_checked" };
  const run = (limits: OllamaHttpBudget) => inspectEnabledOllama(formatOllamaAddress(config.address), deps, limits);
  return budget === undefined ? withDeadline(PROBE_MS, run) : run(budget);
}

async function inspectEnabledOllama(input: string, deps: OllamaDoctorDeps | undefined, budget: OllamaHttpBudget): Promise<OllamaInspection> {
  const parsed = parseOllamaAddress(input);
  const address = parsed.ok ? formatOllamaAddress(parsed.value) : "unknown";
  const unavailable = { kind: "unavailable", state: "unknown", address } as const;
  const expired = () => budget.signal.aborted || Date.now() >= budget.deadline;
  if (!parsed.ok || deps === undefined || expired()) return unavailable;
  const live = await probeOllama(address, budget, deps);
  if (expired()) return unavailable;
  // Only a refused connection permits the saved rows to replace live tags.
  if (!live.ok) {
    if (!connectRefused(live.error)) {
      if (live.error.code === "too_old") return { kind: "too_old", state: "unknown", address };
      if (live.error.code === "bad_reply") return { kind: "not_ollama", state: "unknown", address };
      return unavailable;
    }
    const install = detectOllamaInstall(address, deps.binaryFs);
    if (expired()) return unavailable;
    if (!install.ok) return { kind: "not_installed", state: "signed_out", address };
  }

  const stored = (deps.readSnapshot ?? readOllamaSnapshot)(deps.snapshotDirectory, address);
  if (expired()) return unavailable;
  const snapshotFault = { absent: "absent", invalid: "unsafe", unsafe: "unsafe" } as const;
  const snapshot = stored.ok ? "present" : snapshotFault[stored.error];
  const location = ollamaSnapshotLocation(deps.snapshotDirectory, address);
  const saved = stored.ok ? stored.value : undefined;
  const version = live.ok ? live.value.version : saved?.serverVersion;
  const byName = new Map(saved?.rows.map(row => [row.evidence.key.canonicalName, row]));
  const rows: readonly OllamaRow[] = live.ok ? live.value.rows.flatMap(row => {
    if (row.kind === "skipped") return [];
    if (row.kind === "checked") return [{ name: row.evidence.key.canonicalName, verdict: row.verdict }];
    const { canonicalName: name, digest, serverVersion } = row.key;
    const match = byName.get(name);
    const key = match?.evidence.key;
    const sameKey = key?.digest === digest && key.serverVersion === serverVersion && key.address === address;
    return [{ name, verdict: sameKey && match !== undefined ? match.verdict : row.verdict }];
  }) : (saved?.rows ?? []).map(({ evidence, verdict }) => ({ name: evidence.key.canonicalName, verdict }));
  return { kind: live.ok ? "live" : "stopped", state: rows.some(row => row.verdict.routable) ? "signed_in" : "unknown",
    address, version, rows, skippedNames: live.ok ? live.value.skippedNames : 0, snapshot,
    snapshotPath: (location.ok ? location.value.path : deps.snapshotDirectory).replace(/\p{C}/gu, "?") };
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

const SDK_FAULTS = { sdk_missing: "absent", sdk_incompatible: "incompatible" } as const satisfies Readonly<Record<CursorSdkFault, CursorCheck["sdk"]>>;

const cursorSdk = ({ locateSdk }: DoctorJsonDeps["cursor"]): CursorCheck["sdk"] => {
  const found = locateSdk();
  return found.ok ? "present" : SDK_FAULTS[found.error];
};

/** The key goes first, as in the relay. The relay refuses a malformed key and does not use the stored sign-in. */
const cursorPresence = ({ key, stored }: DoctorJsonDeps["cursor"]): Presence => {
  const env = key();
  if (env === "malformed") return "unknown";
  if (env === "present") return env;
  const file = stored();
  return file.ok ? file.value : "unknown";
};

const filePresence = async (path: string, deps: DoctorJsonDeps, signal: AbortSignal): Promise<Presence> => {
  const { lstat } = deps;
  if (lstat === undefined) return "unknown";
  const presence = await observe(async () => {
    try {
      const entry = await lstat(path, signal);
      return entry.isFile() ? "present" : "unknown";
    } catch (cause) {
      return cause instanceof Error && "code" in cause && cause.code === "ENOENT" ? "absent" : "unknown";
    }
  }, signal);
  return presence ?? "unknown";
};

type Probe = (config: LoadConfigResult["config"], deps: DoctorJsonDeps, enabled: boolean, budget: OllamaHttpBudget) => Promise<SignIn | CursorCheck>;

const apiKeyProbe = (id: KeyProviderId, envWhenOff: boolean): Probe => async (config, deps, enabled, { signal }) => {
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
  codex: async (config, deps, _enabled, { signal }) => {
    const result = await observe(() => deps.readBoundedFile(config.providers.codex.authFile, MAX_CONFIG_BYTES, signal), signal);
    if (!result?.ok) return signIn("unknown");
    if (result.value === undefined) return signIn("signed_out");
    if (!isUtf8(result.value)) return signIn("unknown");
    const { usable, expiresAtMs, renewable } = codexRecordState(result.value.toString("utf8"));
    if (!usable) return signIn("unknown");
    return signIn("signed_in", expiresAtMs === null ? null : new Date(expiresAtMs).toISOString(), renewable);
  },
  kimi: async (config, deps, _enabled, { signal }) => {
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
  gemini: async () => signIn("removed"),
  agy: async () => signIn("not_checked"),
  devin: async (config, deps, _enabled, { signal }) => {
    if (!directProviderState(config, "devin").requestable) return signIn("not_checked");
    if (deps.home === undefined || !isAbsolute(deps.home)) return signIn("unknown");
    const presence = await filePresence(join(devinDataHome(deps.env ?? {}, deps.home), "devin", "credentials.toml"), deps, signal);
    return signIn(presenceState[presence]);
  },
  cursor: async (_config, { cursor }, _enabled, { signal }) => {
    const state = await observe(async () => cursorPresence(cursor), signal);
    const sdk = await observe(async () => cursorSdk(cursor), signal);
    return { ...signIn(presenceState[state ?? "unknown"]), sdk: sdk ?? "unknown" };
  },
  ollama: async (config, deps, enabled, budget) => signIn((await inspectOllama(config.providers.ollama, deps.ollama, enabled, budget)).state),
};

const withDeadline = async <T>(ms: number, run: (budget: OllamaHttpBudget) => Promise<T>): Promise<T> => {
  const controller = new AbortController();
  const deadline = Date.now() + ms;
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await run({ deadline, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

/** Return one complete line or a fixed failure. The caller owns stdout and the exit code. */
export const runDoctorJson = async (
  { config, configuredProviders }: Pick<LoadConfigResult, "config" | "configuredProviders">,
  deps: DoctorJsonDeps,
  cancel?: AbortSignal,
): Promise<Result<string, ReportError>> => {
  if (PROVIDER_IDS.length > MAX_PROVIDERS) return err("provider_limit");
  const checkedAt = isoDate(deps.now());
  if (checkedAt === undefined) return err("invalid_clock");
  const providers = await withDeadline(TOTAL_MS, (total) => Promise.all(PROVIDER_IDS.map((id) =>
    withDeadline(PROBE_MS, async (probe) => {
      const enabled = id === "codex" || configuredProviders.has(id);
      const signals = [total.signal, probe.signal];
      if (cancel !== undefined) signals.push(cancel);
      const budget = { deadline: Math.min(total.deadline, probe.deadline), signal: AbortSignal.any(signals) };
      const state = await probes[id](config, deps, enabled, budget);
      return { id, enabled, ...state };
    }))));
  const line = `${JSON.stringify({ schema: 1, version: SUBSWITCH_VERSION, checkedAt, providers })}\n`;
  return Buffer.byteLength(line, "utf8") <= MAX_OUTPUT_BYTES ? ok(line) : err("output_limit");
};
