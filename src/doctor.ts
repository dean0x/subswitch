import tls from "node:tls";
import { readdir, readFile as fsReadFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve as pathResolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createColors } from "picocolors";
import { devinErrorReply } from "./devin-errors.js";
import type { DevinCommandDeps } from "./devin-runner.js";
import { DEVIN_SYSTEM_FILE, inspectDevin, inspectDevinLayout } from "./devin-sign-in.js";
import { AGY_CONTROL_MATRIX } from "./agy-controls.js";
import { AGY_ERRORS } from "./agy-errors.js";
import { inspectGrok, type GrokCommandDeps, type GrokInspection } from "./grok-doctor.js";
import { GROK_ERRORS } from "./grok-errors.js";
import type { AgyRunner, AgyStartError } from "./agy-runner.js";
import type { AgyWorkspaceFault, AgyWorkspaces } from "./agy-workspace.js";
import { formatRedirectRule } from "./cli-report.js";
import {
  aliasesByProvider, codexCredentialFor, credentialKeyProvider, directProviderState, isRemovedProvider, kimiCredentialFor,
  providerConfigFor, providerState, withCredential, PROJECT_ALIAS_REJECTED,
  type CodexProviderConfig, type Config, type CredentialKindTable, type CursorProviderConfig, type KimiProviderConfig, type ProviderConfigs,
  type TogetherProviderConfig, type ZaiProviderConfig,
} from "./config.js";
import { inspectAuthFile, type AuthInspection } from "./codex-auth.js";
import { buildRedirectTable, redirectSummary, RedirectSummarySchema, redirectTargets, type RedirectTable } from "./model-redirect.js";
import { isPlainObject } from "./plain-object.js";
import { readBoundedBody } from "./provider-transport.js";
import { requestLoopbackHealth } from "./relay-record.js";
import { aliasShadowDetail, MODEL_REGISTRY, buildRoutingTable, formatModelsReport, isReservedAnthropicName, PROVIDER_IDS, type ProviderId } from "./models.js";
import { CONTROL_CHARS } from "./logger.js";
import { err, ok, type Result } from "./result.js";
import { apiKeyEnvPresence, apiKeyHintFor, createApiKeyReader, type ApiKeyReaderDeps } from "./api-key-reader.js";
import type { KeyProvider, KeyProviderId } from "./api-key-specs.js";
import { createTogetherKeyReader } from "./together-auth.js";
import { retiredPinAdvice } from "./together-models.js";
import { ZAI_KEY_HINT, ZAI_KEY_SPEC } from "./zai-auth.js";
import { ZAI_LOGIN_COMMAND } from "./zai-constants.js";
import { checkAgentModels } from "./agent-scan.js";
import { redactCredentials } from "./errors.js";
import { kimiErrorCodeOf, toKimiProxyError, type KimiErrorCode } from "./kimi-errors.js";
import { kimiRenewalDue, type KimiStoreDeps } from "./kimi-native-auth.js";
import type { KimiTokenRecord } from "./kimi-native-store.js";
import { CURSOR_ERRORS, type CursorErrorCode } from "./cursor-errors.js";
import { cursorBilling, cursorBillingState } from "./cursor-models.js";
import { readCursorCommandOutput, readCursorModels, type CursorRunner } from "./cursor-runner.js";
import { readCursorSignIn, type CursorSignIn } from "./cursor-sign-in.js";
import { GEMINI_ROUTE_REMOVED_TEXT } from "./provider-opt-in.js";
import { inspectOllama, type OllamaDoctorDeps } from "./doctor-json.js";
import { OLLAMA_ERRORS } from "./ollama-errors.js";
import type { OllamaNotRoutable } from "./ollama-models.js";

// ---------------------------------------------------------------------------
// Per-provider auth inspection: neutral row types
// ---------------------------------------------------------------------------

/** One label and value line of a doctor auth row. */
export interface DoctorAuthField {
  readonly label: string;
  readonly value: string;
  /** Show the value in the pass colour. */
  readonly pass?: true;
}

/**
 * A readable sign-in in no provider's file format: the access-token expiry, plus
 * label and value lines. Doctor writes `identity`, then the expiry line, then `renewal`.
 */
export interface DoctorAuthRow {
  /** Lines before the expiry line, for example the sign-in mode and the account. */
  readonly identity: readonly DoctorAuthField[];
  /** ISO time; undefined when the access token has no expiry claim. */
  readonly expiresAt: string | undefined;
  /** Lines after the expiry line, for example the last refresh. */
  readonly renewal: readonly DoctorAuthField[];
}

/** Why an oauth-file inspector has no row. */
export type OauthFileFault =
  /** The credential was read but can not be used: a failure even without a provider block. */
  | { readonly kind: "invalid"; readonly message: string }
  /** The credential can not be read; `missing` is true when it does not exist. */
  | { readonly kind: "unreadable"; readonly missing: boolean };

/** What one provider's inspector found. Doctor writes the rows and decides the severity. */
export type DoctorAuthInspection =
  /** The provider needs its block and the block is absent: the inspector read and stat nothing. */
  | { readonly kind: "not-opted-in" }
  | { readonly kind: "acp-cli"; readonly check: AgyInspection }
  | { readonly kind: "agy-off" }
  | { readonly kind: "agy-auto"; readonly layout: AgyLayout }
  | { readonly kind: "devin-off" }
  | { readonly kind: "devin-auto"; readonly layout: ReturnType<typeof inspectDevinLayout> }
  | { readonly kind: "devin"; readonly check: Awaited<ReturnType<typeof inspectDevin>> }
  | GrokInspection
  | { readonly kind: "removed" }
  | { readonly kind: "local"; readonly check: Awaited<ReturnType<typeof inspectOllama>> }
  | {
      readonly kind: "oauth-file";
      readonly authFile: string;
      readonly loginCommand: string;
      readonly result: Result<DoctorAuthRow, OauthFileFault>;
    }
  | {
      readonly kind: "api-key";
      readonly key: { readonly kind: "present"; readonly source: string } | { readonly kind: "missing" | "malformed" | "aborted" };
    }
  | { readonly kind: "cli-signin"; readonly check: Result<CursorInspection, CursorStartupFault> };

type CursorStartupFault = Extract<CursorErrorCode, "binary_missing" | "state_folder">;
const CURSOR_DOCTOR_FAILURE_TEXT = {
  binary_missing: "Subswitch could not find a usable Cursor CLI binary. Set providers.cursor.binaryPath to its absolute path.",
  state_folder: CURSOR_ERRORS.state_folder.text,
} satisfies Readonly<Record<CursorStartupFault, string>>;

interface CursorInspection {
  readonly binaryPath: string;
  readonly version: string;
  readonly signIn: CursorSignIn;
  readonly catalog: Result<readonly string[], CursorErrorCode>;
}

/** The Codex summary as a neutral row. inspectAuthFile and AuthInspection stay Codex's own. */
const codexAuthRow = (info: AuthInspection): DoctorAuthRow => ({
  identity: [
    { label: "codex auth mode:", value: info.authMode, pass: true },
    { label: "codex account:", value: info.accountIdSuffix },
  ],
  expiresAt: info.accessTokenExpiresAt,
  renewal: [{ label: "last refresh:", value: info.lastRefresh ?? "(unknown)" }],
});

const isEnoent = (e: unknown): boolean =>
  e instanceof Error && ((e as NodeJS.ErrnoException).code === "ENOENT" || e.message.includes("ENOENT"));

const inspectCodexAuth = async (slice: CodexProviderConfig, io: DoctorIO): Promise<DoctorAuthInspection> => {
  const { authFile, loginCommand } = codexCredentialFor(slice);
  let raw: string;
  try {
    raw = await io.readAuthFile(authFile);
  } catch (e) {
    return { kind: "oauth-file", authFile, loginCommand, result: err({ kind: "unreadable", missing: isEnoent(e) }) };
  }
  const inspection = inspectAuthFile(raw);
  return {
    kind: "oauth-file", authFile, loginCommand,
    result: inspection.ok ? ok(codexAuthRow(inspection.value)) : err({ kind: "invalid", message: inspection.error.message }),
  };
};

const keyReaderIo = (io: DoctorIO): { readonly [K in KeyProviderId]: ApiKeyReaderDeps | undefined } => ({
  together: io.togetherKeyReader,
  zai: io.zaiKeyReader,
});

const inspectTogetherKey = async (_slice: TogetherProviderConfig, io: DoctorIO): Promise<DoctorAuthInspection> => {
  const deps = keyReaderIo(io).together;
  if (deps === undefined) return { kind: "api-key", key: { kind: "missing" } };
  const result = await createTogetherKeyReader(deps).readKey(new AbortController().signal);
  return { kind: "api-key", key: result.ok ? { kind: "present", source: result.value.source } : { kind: result.error } };
};

const inspectZaiKey = async (slice: ZaiProviderConfig, io: DoctorIO): Promise<DoctorAuthInspection> => {
  if (!slice.optedIn || slice.enabled === false) return { kind: "not-opted-in" };
  const deps = keyReaderIo(io).zai;
  if (deps === undefined) return { kind: "api-key", key: { kind: "missing" } };
  const presence = apiKeyEnvPresence(deps.env, ZAI_KEY_SPEC);
  if (presence === "present") return { kind: "api-key", key: { kind: "present", source: "env" } };
  if (presence === "unknown") return { kind: "api-key", key: { kind: "malformed" } };
  const reader = createApiKeyReader(ZAI_KEY_SPEC, deps);
  const item = await reader.keychainItemPresence();
  return { kind: "api-key", key: item === "present" ? { kind: "present", source: "keychain" } : { kind: "missing" } };
};

/** The longest wait of the doctor Kimi read. */
const KIMI_READ_MS = 5_000;
/** Kimi store failures of a file that is there but can not be used. Other failures mean that doctor could not read it. */
const KIMI_FILE_FAULTS: ReadonlySet<KimiErrorCode> = new Set<KimiErrorCode>([
  "invalid_record", "unsafe_path", "layout_unsupported", "platform_unsupported", "reauthorization_required",
]);

/** The Kimi record as a neutral row: only the expiry and whether a renewal is due. */
const kimiAuthRow = (record: KimiTokenRecord, nowMs: number): DoctorAuthRow => ({
  identity: [],
  expiresAt: new Date(record.expires_at * 1000).toISOString(),
  renewal: [{ label: "renewal due:", value: kimiRenewalDue(record, nowMs) ? "yes" : "no" }],
});

/**
 * Without the block, the Kimi row reads and stats nothing. With it, the row reads the file
 * through the Kimi store and its file checks. It never renews and makes no lock or marker.
 */
const inspectKimiAuth = async (slice: KimiProviderConfig, io: DoctorIO): Promise<DoctorAuthInspection> => {
  if (!slice.optedIn) return { kind: "not-opted-in" };
  const { authFile, loginCommand } = kimiCredentialFor(slice);
  if (io.kimiStore === undefined) return { kind: "oauth-file", authFile, loginCommand, result: err({ kind: "unreadable", missing: false }) };
  try {
    const { record } = await io.kimiStore.openStore(authFile).read(AbortSignal.timeout(KIMI_READ_MS));
    return { kind: "oauth-file", authFile, loginCommand, result: ok(kimiAuthRow(record, io.kimiStore.now())) };
  } catch (error) {
    // The store fails only with a fixed code, so the row holds no path or record text.
    const code = kimiErrorCodeOf(error);
    const fault: OauthFileFault = KIMI_FILE_FAULTS.has(code)
      ? { kind: "invalid", message: toKimiProxyError(code, loginCommand).message }
      : { kind: "unreadable", missing: code === "credential_missing" };
    return { kind: "oauth-file", authFile, loginCommand, result: err(fault) };
  }
};

const CURSOR_DOCTOR_LIMIT = { timeoutMs: 5_000, maxBytes: 4 * 1024 } as const;

const inspectCursor = async (slice: CursorProviderConfig, io: DoctorIO): Promise<DoctorAuthInspection> => {
  if (!slice.optedIn) return { kind: "not-opted-in" };
  const ready = io.cursorRunner ?? err("binary_missing" as const);
  if (!ready.ok) return { kind: "cli-signin", check: ready };
  const { binaryPath, runner } = ready.value;
  const version = await readCursorCommandOutput(runner, { kind: "version" }, CURSOR_DOCTOR_LIMIT);
  const signIn = await readCursorSignIn(runner);
  const catalog = await readCursorModels(runner);
  const versionText = version.ok ? version.value.toString("utf8") : "";
  return { kind: "cli-signin", check: ok({ binaryPath, version: /^\d{4}\.\d{1,2}\.\d{1,2}/.exec(versionText)?.[0] ?? "unknown",
    signIn, catalog }) };
};

type AgyLayout = ReturnType<AgyRunner["checkLayout"]>;
type AgyVersion = Awaited<ReturnType<AgyRunner["checkVersion"]>>;
type AgyCheckError = AgyStartError | AgyWorkspaceFault;

interface AgyInspection {
  readonly layout: AgyLayout;
  readonly version?: string;
  readonly selfCheck: Result<void, AgyCheckError>;
}

type AgyDoctorDeps = {
  readonly runner: Pick<AgyRunner, "checkLayout" | "checkVersion">;
  readonly prepareWorkspaces: () => Promise<Result<Pick<AgyWorkspaces, "create" | "check" | "remove">, AgyWorkspaceFault>>;
};

/** Verify local start requirements. Do not start an ACP session or inspect sign-in. */
const checkAgyStart = async (deps: AgyDoctorDeps): Promise<AgyInspection> => {
  const layout = deps.runner.checkLayout();
  if (!layout.ok) return { layout, selfCheck: layout };
  const workspaces = await deps.prepareWorkspaces();
  if (!workspaces.ok) return { layout, selfCheck: workspaces };
  const { create, check, remove } = workspaces.value;
  const workspace = await create();
  if (!workspace.ok) return { layout, selfCheck: workspace };
  let removed: Awaited<ReturnType<typeof remove>>;
  let result: Result<Extract<AgyVersion, { ok: true }>["value"], AgyCheckError>;
  try {
    const checked = await check(workspace.value);
    result = checked.ok ? await deps.runner.checkVersion(workspace.value.cwd) : checked;
  } finally {
    removed = await remove(workspace.value);
  }
  if (!result.ok) return { layout, selfCheck: result };
  return { layout: result, version: result.value.version, selfCheck: removed };
};

const inspectAgy = async (slice: ProviderConfigs["agy"], io: DoctorIO): Promise<DoctorAuthInspection> => {
  const { kind, requestable } = providerState("agy", slice);
  if (!requestable) return { kind: "agy-off" };
  const missing = err("binary_missing" as const);
  // Auto mode is not a choice of the user. Look at the install only.
  if (kind === "auto") return { kind: "agy-auto", layout: io.agy?.runner.checkLayout() ?? missing };
  if (io.agy === undefined) return { kind: "acp-cli", check: { layout: missing, selfCheck: missing } };
  return { kind: "acp-cli", check: await checkAgyStart(io.agy) };
};

// ---------------------------------------------------------------------------
// Per-provider auth inspector registry (totality anchor)
//
// One inspector per ProviderId, keyed by id: a ProviderId without an entry is a
// tsc error. Each inspector takes its own provider's config slice and the doctor
// io, and does its own credential read, so each provider applies its own store
// checks.
// ---------------------------------------------------------------------------

export const PROVIDER_AUTH_INSPECTORS: {
  readonly [K in ProviderId]: (slice: ProviderConfigs[K], io: DoctorIO) => Promise<DoctorAuthInspection>;
} = {
  codex: inspectCodexAuth,
  together: inspectTogetherKey,
  kimi: inspectKimiAuth,
  gemini: async () => ({ kind: "removed" }),
  cursor: inspectCursor,
  zai: inspectZaiKey,
  agy: inspectAgy,
  devin: async (slice, io) => {
    const { kind, requestable } = providerState("devin", slice);
    if (!requestable) return { kind: "devin-off" };
    // Auto mode is not a choice of the user. Look at the install only.
    if (kind === "auto") return { kind: "devin-auto", layout: inspectDevinLayout(slice, io.devin) };
    return { kind: "devin", check: await inspectDevin(slice, io.devin) };
  },
  grok: (slice, io) => inspectGrok(providerState("grok", slice).kind, slice, io.grok),
  ollama: async (slice, io) => ({ kind: "local", check: await inspectOllama(slice, io.ollama, providerState("ollama", slice).requestable) }),
};

// ---------------------------------------------------------------------------
// Discriminated-union result types
// ---------------------------------------------------------------------------

type RedirectSummary = ReturnType<typeof redirectSummary>;

export type SubswitchStatus =
  | { readonly kind: "running"; readonly name: string; readonly version: string; readonly redirects?: RedirectSummary }
  | { readonly kind: "connection_refused" }
  | { readonly kind: "not_subswitch" };

export type TlsStatus =
  | { readonly kind: "reachable" }
  | { readonly kind: "unreachable"; readonly message: string };

// ---------------------------------------------------------------------------
// Injected-dependency interfaces (unit tests supply fakes; production wires real I/O)
// ---------------------------------------------------------------------------

export type HttpGetResult =
  | { readonly ok: true; readonly status: number; readonly body: string }
  | { readonly ok: false; readonly connectionRefused: true }
  | { readonly ok: false; readonly connectionRefused: false; readonly message: string };

export interface ProbeSubswitchDeps {
  readonly httpGet: (url: string) => Promise<HttpGetResult>;
}

export interface ProbeTlsDeps {
  readonly tlsConnect: (host: string, port: number) => Promise<TlsStatus>;
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

/**
 * Probe whether subswitch is listening on `port`.
 *
 * Returns:
 * - "running"            — GET /__subswitch/health responded with the subswitch health shape
 * - "connection_refused" — nothing is listening on the port
 * - "not_subswitch"          — something else is on the port, or an unexpected response
 */
export const probeSubswitch = async (port: number, deps: ProbeSubswitchDeps): Promise<SubswitchStatus> => {
  const result = await deps.httpGet(`http://127.0.0.1:${port}/__subswitch/health`);
  if (!result.ok) {
    if (result.connectionRefused) return { kind: "connection_refused" };
    return { kind: "not_subswitch" };
  }
  if (result.status !== 200) return { kind: "not_subswitch" };
  try {
    const parsed: unknown = JSON.parse(result.body);
    if (isPlainObject(parsed) && parsed["name"] === "subswitch" && typeof parsed["version"] === "string") {
      const redirects = RedirectSummarySchema.safeParse(parsed["modelRedirects"]);
      return {
        kind: "running", name: parsed["name"], version: parsed["version"],
        ...(redirects.success ? { redirects: redirects.data } : {}),
      };
    }
    return { kind: "not_subswitch" };
  } catch {
    return { kind: "not_subswitch" };
  }
};

/**
 * Check TLS reachability of a host (port 443).
 * Issues no HTTP request, no auth, no API traffic — only a TLS handshake then immediate close.
 */
export const probeTlsReachable = async (host: string, deps: ProbeTlsDeps): Promise<TlsStatus> =>
  deps.tlsConnect(host, 443);

// ---------------------------------------------------------------------------
// Production implementations (wired by cli.ts; not imported by tests)
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = 8 * 1024;

export const makeLiveHttpGet = (): ProbeSubswitchDeps["httpGet"] => async (url) => {
  const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/__subswitch\/health$/.exec(url);
  if (!match) return { ok: false, connectionRefused: false, message: "invalid relay health URL" };
  try {
    const signal = AbortSignal.timeout(3_000);
    const res = await requestLoopbackHealth(Number(match[1]), signal);
    const body = await readBoundedBody(res.body, MAX_BODY_BYTES, signal);
    if (!body.complete || body.truncated) return { ok: false, connectionRefused: false, message: "invalid relay health response" };
    return { ok: true, status: res.status, body: body.text };
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ECONNREFUSED") return { ok: false, connectionRefused: true };
    return { ok: false, connectionRefused: false, message: "relay health request failed" };
  }
};

export const makeLiveTlsConnect = (): ProbeTlsDeps["tlsConnect"] => (host, port) =>
  new Promise<TlsStatus>((resolve) => {
    const socket = tls.connect({ host, port, servername: host });
    socket.setTimeout(5_000);
    socket.once("secureConnect", () => {
      socket.destroy();
      resolve({ kind: "reachable" });
    });
    socket.once("error", (e) => {
      socket.destroy();
      resolve({ kind: "unreachable", message: e.message });
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve({ kind: "unreachable", message: "TLS connect timeout" });
    });
  });

/**
 * List all agent .md files under a directory recursively.
 * Returns an empty array when the directory is absent — missing dir is not an error. [F53]
 * Uses readdir with { recursive: true } — stable in Node 22 (ADR-004). [ADR-004]
 */
export const makeLiveListAgentFiles = (): DoctorIO["listAgentFiles"] => async (dir) => {
  // Resolve to absolute here in the factory (not in runDoctor) so that a relative
  // project dir (".claude/agents") and the absolute user dir ("~/. claude/agents")
  // produce identical path strings when they point to the same physical location —
  // enabling Set-based deduplication in runDoctor to fire correctly. [ADR-004]
  const absDir = pathResolve(dir);
  try {
    const entries = await readdir(absDir, { recursive: true });
    return (entries as string[])
      .filter((e) => e.endsWith(".md"))
      .map((e) => join(absDir, e));
  } catch {
    // Missing or unreadable directory → empty list, not an error.
    return [];
  }
};

/**
 * Read a text file for frontmatter scanning.
 */
export const makeLiveReadTextFile = (): DoctorIO["readTextFile"] => async (path) =>
  fsReadFile(path, "utf8");

// ---------------------------------------------------------------------------
// High-level doctor runner (injectable for tests)
// ---------------------------------------------------------------------------

export interface DoctorIO {
  readonly write: (line: string) => void;
  readonly readAuthFile: (path: string) => Promise<string>;
  readonly togetherKeyReader?: ApiKeyReaderDeps;
  readonly zaiKeyReader?: ApiKeyReaderDeps;
  /** The Kimi store maker and the clock. Doctor gets no fetch, so it can not renew a sign-in. */
  readonly kimiStore?: Pick<KimiStoreDeps, "openStore" | "now">;
  /** One registered runner for the three neutral-folder commands. */
  readonly cursorRunner?: Result<{ readonly binaryPath: string; readonly runner: CursorRunner }, CursorStartupFault> | undefined;
  readonly agy?: AgyDoctorDeps;
  readonly devin?: DevinCommandDeps;
  readonly grok?: GrokCommandDeps;
  readonly ollama?: OllamaDoctorDeps;
  readonly providerConfigFor?: typeof providerConfigFor;
  readonly httpGet: (url: string) => Promise<HttpGetResult>;
  readonly tlsConnect: (host: string, port: number) => Promise<TlsStatus>;
  readonly color: boolean;
  /** List all .md files under an agent directory. Returns [] when directory absent. */
  readonly listAgentFiles: (dir: string) => Promise<readonly string[]>;
  /** Read a file's text content for frontmatter scanning. */
  readonly readTextFile: (path: string) => Promise<string>;
}

// Column width for the label portion of each output row. [F24]
const LABEL_WIDTH = 22;

/** Format one doctor output row with a consistent label column width. */
const row = (label: string, value: string): string => `  ${label} `.padEnd(LABEL_WIDTH) + value;

const ollamaReasons = {
  model_pending: "pending", no_tools: "no tool support", context_too_short: "context too short",
  context_unverified: "context not verified", cloud_refused: "runs off this machine", model_unverified: "cannot verify",
  runner_unproven: "cannot verify", invalid_id: "cannot verify",
} satisfies Record<OllamaNotRoutable | "model_pending", string>;

function localRows(id: ProviderId, check: Awaited<ReturnType<typeof inspectOllama>>): readonly string[] {
  const status = (value: string) => row(`${id} status:`, value);
  if (check.kind === "off") return [status("not turned on")];
  const server = row(`${id} server:`, check.address);
  switch (check.kind) {
    case "not_installed": return [server, status(`${OLLAMA_ERRORS.not_installed.text} ${OLLAMA_ERRORS.not_installed.hint}`)];
    case "too_old": return [server, status(`${OLLAMA_ERRORS.too_old.text} ${OLLAMA_ERRORS.too_old.hint("other")}`)];
    case "not_ollama": return [server, status(`${OLLAMA_ERRORS.not_ollama.text} ${OLLAMA_ERRORS.not_ollama.hint}`)];
    case "unavailable": return [server, status("unknown")];
    case "live": case "stopped": {
      const ready = check.state === "signed_in";
      const summary = ready ? "ready" : "unknown";
      const stopped = ready ? ", server stopped, starts at first use" : ", server stopped";
      const lines = [server, status(check.kind === "stopped" ? summary + stopped : summary)];
      if (check.version !== undefined) lines.push(row(`${id} version:`, check.version));
      for (const { name, verdict } of check.rows) {
        lines.push(row(`${id} model:`, `${name} (${verdict.routable ? `context ${verdict.numCtx}` : ollamaReasons[verdict.reason]})`));
      }
      if (check.skippedNames > 0) lines.push(row(`${id} skipped:`, String(check.skippedNames)));
      if (check.snapshot === "absent") lines.push(row(`${id} snapshot:`, "absent"));
      if (check.snapshot === "unsafe") lines.push(row(`${id} snapshot:`, `unsafe (${check.snapshotPath})`));
      return lines;
    }
  }
}

const redirectDoctorRows = (table: RedirectTable, live: SubswitchStatus): readonly string[] => {
  const file = redirectSummary(table);
  const lines = table.rules.map(entry => row("redirect:", formatRedirectRule(entry)));
  for (const rule of table.rules) {
    for (const target of redirectTargets(rule)) {
      if (target.ollamaOff) lines.push(row("redirect warning:", `${target.marker}: ${OLLAMA_ERRORS.off.text}`));
    }
  }
  for (const source of table.uncatalogued) {
    lines.push(row("redirect info:", `${source} is not in the Claude catalog`));
  }

  if (live.kind !== "running") return lines;
  const current = live.redirects ?? [];
  const bySource = (a: RedirectSummary[number], b: RedirectSummary[number]): number => a.source.localeCompare(b.source);
  const comparable = current.map(entry => {
    if (entry.kind !== "primary") return entry;
    const { state: _state, ...rule } = entry;
    return rule;
  });
  if (isDeepStrictEqual(file.toSorted(bySource), comparable.toSorted(bySource))) return lines;

  if (current.length === 0) {
    lines.push(row("live redirect:", live.redirects === undefined ? "not reported" : "(no rules)"));
  } else {
    for (const entry of current) lines.push(row("live redirect:", formatRedirectRule(entry)));
  }
  lines.push(row("redirect warning:", "restart the relay to apply the file rules"));
  return lines;
};

/** The result of one provider check. */
interface ProviderCheck {
  readonly lines: readonly string[];
  readonly failed: boolean;
  readonly credentialUsable: boolean;
}

/** A path or a name of the user, on one line. */
const quotedLabel = (name: string): string => JSON.stringify(name).replace(CONTROL_CHARS, "?");

/** The Grok rows. Only a configured route can fail the check. */
export const grokCheck = (inspection: GrokInspection, color: boolean): ProviderCheck => {
  const pc = createColors(color);
  const fail = (text: string): string => pc.red(`FAIL (${text})`);
  const check = (lines: readonly string[], failed = false): ProviderCheck => ({ lines, failed, credentialUsable: false });
  if (inspection.kind === "grok-off") {
    return check([row("grok auth:", pc.dim("not turned on") + " (set `providers.grok.enabled` to `true`)")]);
  }
  const needs = `the tool guard of Subswitch needs ${inspection.missing.join(", ")}`;
  const guard = (value: string): readonly string[] => inspection.missing.length === 0 ? [] : [row("grok guard:", value)];
  if (inspection.kind === "grok-auto") {
    const { layout } = inspection;
    const found = layout.ok ? "program found; sign-in not checked" : GROK_ERRORS[layout.error].text;
    // With no usable program, a missing guard program has no effect on the user.
    return check([row("grok auth:", `${pc.dim("auto (no block)")}; ${found}`), ...(layout.ok ? guard(pc.yellow(`WARN (${needs})`)) : [])]);
  }
  const { binaryPath, version, missing } = inspection;
  const program = !version.ok && version.error === "state_in_repository"
    ? [row("grok state:", fail(GROK_ERRORS[version.error].text))]
    : [row("grok.binary:", binaryPath === undefined ? "unavailable" : quotedLabel(binaryPath)),
      row("grok version:", version.ok ? pc.green(version.value.version) : fail(GROK_ERRORS[version.error].text)),
      row("grok sign-in:", "not checked")];
  return check([...program, ...guard(fail(needs))], !version.ok || missing.length > 0);
};

/**
 * Run all doctor checks and write output to io.write.
 * Returns 0 if all checks passed, 1 if any check failed. (applies PF-006)
 *
 * @param configuredProviderIds Providers with a block in the loaded config.
 *   An active redirect also requires a usable credential for its target.
 */
export const runDoctor = async (
  config: Config,
  configPath: string,
  fileFound: boolean,
  io: DoctorIO,
  configuredProviderIds: ReadonlySet<ProviderId> = new Set<ProviderId>(),
): Promise<number> => {
  const pc = createColors(io.color);
  const passStr = (text: string): string => pc.green(text);
  const failStr = (text: string): string => pc.red(text);
  let failures = 0;

  io.write("subswitch doctor");
  // Config-file detection is informational — a missing config file uses defaults and does
  // not increment the failure count, because defaults produce a working proxy. [F53]
  io.write(row("config:", `${configPath}${fileFound ? "" : " (defaults — file not found)"}`));
  io.write(row("port:", String(config.port)));
  io.write(row("logLevel:", config.logLevel));
  io.write(row("anthropic.baseUrl:", config.anthropic.baseUrl));
  for (const id of PROVIDER_IDS) {
    const credential = providerConfigFor(config, id);
    if ("baseUrl" in credential) io.write(row(`${id}.baseUrl:`, credential.baseUrl));
  }

  const resolveProvider = io.providerConfigFor ?? providerConfigFor;

  // Build the routing table once for display and agent-scan. The displayed alias table
  // reads the same per-provider record, so the two cannot disagree about the input.
  const aliases = aliasesByProvider(config);
  const { table, rejectedAliases, shadowedAliases, danglingAliases } = buildRoutingTable(MODEL_REGISTRY, aliases, { cursorFamilies: true });

  // Alias table — shows effective alias → canonical mapping for the current config.
  const acpRoutes = ["agy", "devin", "grok"] as const;
  const aliasLines = formatModelsReport({ registry: MODEL_REGISTRY, aliasesByProvider: aliases, isRemoved: isRemovedProvider,
    isDisabled: id => acpRoutes.some(route => route === id && !directProviderState(config, route).requestable) });
  for (const line of aliasLines) {
    io.write(`    ${line}`);
  }

  const aliasWarning = (text: string): void => io.write(row("alias warning:", pc.yellow(text)));
  for (const alias of config.rejectedProjectAliases ?? []) {
    aliasWarning(`${quotedLabel(alias)} — ${PROJECT_ALIAS_REJECTED}`);
  }
  for (const { alias, target } of rejectedAliases) {
    aliasWarning(`${quotedLabel(alias)} → ${quotedLabel(target)} — rejected`);
  }
  for (const { alias, target, reason } of shadowedAliases) {
    aliasWarning(`${quotedLabel(alias)} → ${quotedLabel(target)} — ${aliasShadowDetail[reason]}`);
  }

  // Dangling alias warnings: targets that are not in the registry.
  // The router still routes them (forward-compat), but the target won't appear in
  // model rows and is invisible to tools that enumerate the registry. This is an
  // explicit forward-compatible declaration, so warn without failing the check.
  for (const { alias, target } of danglingAliases) {
    aliasWarning(`${quotedLabel(alias)} → ${quotedLabel(target)} — target not in registry (explicit override; upstream support is not verified)`);
  }

  const redirects = buildRedirectTable(config, id => resolveProvider(config, id));
  if (!redirects.ok) {
    failures++;
    io.write(row("redirect:", failStr(`FAIL (Invalid modelRedirects: ${redirects.error.join(", ")})`)));
  }

  // N-provider auth check.
  //
  // PF-006 severity rules:
  // A missing credential fails the check if a provider block or an active redirect requires it.
  // An unused provider does not fail the check.
  //
  // Each check RETURNS its output instead of writing it, so N concurrent checks
  // cannot interleave — rows are written afterwards in PROVIDER_IDS order.

  const fieldRow = ({ label, value, pass }: DoctorAuthField): string => row(label, pass === true ? passStr(value) : value);

  const oauthFileCheck = (
    id: ProviderId, { authFile, loginCommand, result }: Extract<DoctorAuthInspection, { kind: "oauth-file" }>, optedIn: boolean,
  ): ProviderCheck => {
    const lines: string[] = [row(`${id}.authFile:`, authFile)];
    if (result.ok) {
      const { identity, expiresAt, renewal } = result.value;
      lines.push(...identity.map(fieldRow), row("token expires:", expiresAt ?? "(no exp claim)"), ...renewal.map(fieldRow));
      return { lines, failed: false, credentialUsable: true };
    }
    if (result.error.kind === "invalid") {
      // A malformed credential file causes a failure even without a provider block.
      lines.push(row(`${id} auth:`, failStr(`INVALID (${result.error.message})`)));
      return { lines, failed: true, credentialUsable: false };
    }
    if (!optedIn) {
      lines.push(row(`${id} auth:`, pc.dim("unconfigured") + ` (run \`${loginCommand}\` to enable ${id} routing)`));
      return { lines, failed: false, credentialUsable: false };
    }
    const detail = result.error.missing ? "no auth file" : "cannot read auth file";
    lines.push(row(`${id} auth:`, failStr("UNAVAILABLE") + ` (${detail} — run \`${loginCommand}\`)`));
    lines.push(`  note: the Anthropic leg works without ${id} auth; only ${id} models are affected`);
    return { lines, failed: true, credentialUsable: false };
  };

  const apiKeyCheck = (
    keyProvider: KeyProvider, { key }: Extract<DoctorAuthInspection, { kind: "api-key" }>, optedIn: boolean,
  ): ProviderCheck => {
    const { id, spec } = keyProvider;
    // Name the key source only, never the value.
    if (key.kind === "present") {
      return { lines: [row(`${id} auth:`, passStr(`OK (${key.source})`))], failed: false, credentialUsable: true };
    }
    const status = optedIn ? failStr("UNAVAILABLE") : pc.dim("unconfigured");
    const reason = key.kind === "malformed" ? " (key is malformed)" : "";
    const hint = id === "zai" ? ZAI_KEY_HINT : apiKeyHintFor(spec, keyReaderIo(io)[id]?.platform ?? process.platform);
    return { lines: [row(`${id} auth:`, `${status}${reason} (${hint})`)], failed: optedIn, credentialUsable: false };
  };

  const runtimeProviders = PROVIDER_IDS.map((id) => ({ id, credential: resolveProvider(config, id) }));

  // Dispatch by id: the generic key keeps each inspector paired with its own config slice.
  const inspectProvider = <K extends ProviderId>(id: K): Promise<DoctorAuthInspection> =>
    PROVIDER_AUTH_INSPECTORS[id](config.providers[id], io);

  const keyTableMismatch = (id: ProviderId): ProviderCheck => ({
    lines: [row(`${id} auth:`, failStr("UNAVAILABLE (internal key table mismatch)"))],
    failed: true, credentialUsable: false,
  });

  const checkOneProvider = async ({ id, credential }: typeof runtimeProviders[number]): Promise<ProviderCheck> => {
    const keyProvider = credentialKeyProvider(id, credential);
    if (!keyProvider.ok) return keyTableMismatch(id);
    const inspection = await inspectProvider(id);
    const optedIn = (credential.kind === "plan-key" ? credential.active : configuredProviderIds.has(id)) || (redirects.ok &&
      redirects.value.rules.some(rule => redirectTargets(rule).some(target => target.provider === id)));
    switch (inspection.kind) {
      case "removed": {
        const lines = [row(`${id} auth:`, pc.dim("removed"))];
        const keys = id === "gemini" ? config.ignoredGeminiKeys : undefined;
        if (keys !== undefined) {
          lines.push(row("gemini config:", `ignored keys: ${keys.map(key => `providers.gemini.${key}`).join(", ")}`));
        }
        return { lines, failed: false, credentialUsable: false };
      }
      case "agy-off": return {
        lines: [row("agy auth:", pc.dim("not turned on") + " (set `providers.agy.enabled` to `true`)")],
        failed: false, credentialUsable: false,
      };
      case "agy-auto": {
        const { layout } = inspection;
        const found = layout.ok ? "program found; sign-in not checked" : AGY_ERRORS[layout.error].text;
        return { lines: [row("agy auth:", `${pc.dim("auto (no block)")}; ${found}`)], failed: false, credentialUsable: false };
      }
      case "acp-cli": {
        const { layout, version, selfCheck } = inspection.check;
        let status = passStr("OK (local checks only)");
        if (!selfCheck.ok) {
          const fault = selfCheck.error;
          const code = typeof fault === "string" ? fault : fault.code;
          const detail = typeof fault === "string" ? code : `${code}: ${fault.cause}`;
          status = failStr(`FAIL (${detail}: ${AGY_ERRORS[code].text})`);
        }
        return {
          lines: [
            row("agy.binary:", layout.ok ? quotedLabel(layout.value.binaryPath) : "unavailable"),
            row("agy layout:", layout.ok ? layout.value.layout : layout.error),
            row("agy version:", version ?? "unavailable"),
            row("agy sign-in:", "not checked"),
            row("agy start self-check:", status),
            row("agy tool prevention:", "not proven for every tool class"),
            ...AGY_CONTROL_MATRIX.map(({ id, toolClass, status }) => row("", `${id}. ${toolClass}: ${status}`)),
          ],
          failed: !selfCheck.ok, credentialUsable: false,
        };
      }
      case "devin-off": return {
        lines: [row("devin auth:", pc.dim("not turned on") + " (set `providers.devin.enabled` to `true`)")],
        failed: false, credentialUsable: false,
      };
      case "grok-off": case "grok-auto": case "grok": return grokCheck(inspection, io.color);
      case "devin-auto": {
        const { layout } = inspection;
        const found = layout.ok ? "program found; sign-in not checked" : devinErrorReply(layout.error).text;
        return { lines: [row("devin auth:", `${pc.dim("auto (no block)")}; ${found}`)], failed: false, credentialUsable: false };
      }
      case "devin": {
        const { binaryPath, version, signIn, managed } = inspection.check;
        const lines: string[] = [];
        if (!version.ok && version.error.code === "state_in_repository") {
          lines.push(row("devin state:", failStr(`FAIL (${devinErrorReply(version.error).text})`)));
        } else {
          lines.push(row("devin.binary:", binaryPath === undefined ? "unavailable" : quotedLabel(binaryPath)),
            row("devin version:", version.ok ? passStr(version.value.version) : failStr(`FAIL (${devinErrorReply(version.error).text})`)));
          if (version.ok) lines.push(row("devin sign-in:", {
            "signed in": passStr("signed in"),
            "signed out": failStr(`FAIL (signed out. ${devinErrorReply({ code: "devin_not_signed_in" }).text})`),
            unknown: pc.yellow("WARN (unknown)"),
          }[signIn]));
        }
        if (managed) lines.push(row("devin system:", `Note: ${DEVIN_SYSTEM_FILE} can set the host, the account and the proxy.`));
        return { lines, failed: !version.ok || signIn === "signed out", credentialUsable: signIn === "signed in" };
      }
      case "not-opted-in": return {
        lines: [row(`${id} auth:`, pc.dim("not turned on") +
          (id === "zai" ? ` (run ${ZAI_LOGIN_COMMAND})` :
            ` (add a "providers.${id}" block to the user configuration or to a file selected with SUBSWITCH_CONFIG)`))],
        failed: false, credentialUsable: false,
      };
      case "local": return {
        lines: localRows(id, inspection.check),
        failed: false, credentialUsable: inspection.check.state === "signed_in",
      };
      case "oauth-file": return oauthFileCheck(id, inspection, optedIn);
      case "api-key": return keyProvider.value === undefined ? keyTableMismatch(id) : apiKeyCheck(keyProvider.value, inspection, optedIn);
      case "cli-signin": {
        const { check: result } = inspection;
        if (!result.ok) return {
          lines: [row("cursor.binary:", failStr(`FAIL (${CURSOR_DOCTOR_FAILURE_TEXT[result.error]})`))],
          failed: true, credentialUsable: false,
        };
        const { binaryPath, version, signIn, catalog } = result.value;
        const paid = config.providers.cursor.allowPaidModels;
        const billing = paid ? "paid-only" : "pool";
        const count = catalog.ok
          ? catalog.value.filter((id) => cursorBillingState(cursorBilling(id)) === billing).length
          : undefined;
        const modes = paid ? "enabled" : "disabled";
        const availability = count === undefined ? "model list unknown" : `${count}${paid ? " paid" : " base pool"} available`;
        const statusText = {
          "signed in": passStr("signed in"),
          "signed out": failStr("FAIL (signed out)"),
          unknown: pc.yellow("WARN (unknown)"),
        }[signIn];
        return {
          lines: [row("cursor.binary:", JSON.stringify(binaryPath)), row("cursor version:", version),
            row("cursor sign-in:", statusText),
            row("cursor paid models:", `${modes} (${availability}) — providers.cursor.allowPaidModels`)],
          failed: signIn === "signed out", credentialUsable: signIn === "signed in",
        };
      }
    }
  };

  // Run subswitch probe, anthropic TLS, per-provider TLS, and per-provider auth
  // checks concurrently. Results are written in deterministic order after all
  // complete — no check writes from inside its own closure. [F28/F5]
  const anthropicHost = new URL(config.anthropic.baseUrl).hostname;

  // Resolve provider hosts up front so the probes can all be issued in parallel.
  // Only URL parsing is guarded here; a probe rejection must never be swallowed.
  const providerHosts = runtimeProviders.map(({ id, credential }) => {
    // A provider without its block or a network host gets no probe.
    if (!credential.active || !("baseUrl" in credential)) return { id, host: "" };
    try {
      return { id, host: new URL(credential.baseUrl).hostname };
    } catch {
      // Unreachable: z.url() validated the URL at config parse time.
      return { id, host: "" };
    }
  });

  const [subswitchStatus, anthropicTls, providerResults, providerTls] = await Promise.all([
    probeSubswitch(config.port, { httpGet: io.httpGet }),
    probeTlsReachable(anthropicHost, { tlsConnect: io.tlsConnect }),
    Promise.all(runtimeProviders.map(checkOneProvider)),
    Promise.all(
      providerHosts.map(async ({ host }) =>
        host === "" ? undefined : probeTlsReachable(host, { tlsConnect: io.tlsConnect }),
      ),
    ),
  ]);

  // Fold provider auth results in PROVIDER_IDS order (deterministic).
  const providersWithCredentials = new Set<string>();
  for (const [i, id] of PROVIDER_IDS.entries()) {
    const result = providerResults[i];
    if (result === undefined) continue;
    for (const line of result.lines) io.write(redactCredentials(line));
    if (result.failed) failures++;
    if (result.credentialUsable) providersWithCredentials.add(id);
  }

  // Write subswitch probe result
  switch (subswitchStatus.kind) {
    case "running":
      io.write(row("subswitch running:", passStr(`YES (version ${subswitchStatus.version})`)));
      break;
    case "connection_refused":
      failures++;
      io.write(row("subswitch running:", failStr("NO") + ` (port ${config.port} not in use — run \`subswitch serve\`)`));
      break;
    case "not_subswitch":
      failures++;
      io.write(row("subswitch running:", failStr("UNKNOWN") + ` (something else is on port ${config.port})`));
      break;
  }

  if (redirects.ok) {
    for (const line of redirectDoctorRows(redirects.value, subswitchStatus)) io.write(line);
  }

  // Write TLS results using a shared helper to eliminate duplication. [F28]
  const checkTls = (label: string, host: string, status: TlsStatus): void => {
    if (status.kind === "reachable") {
      io.write(row(`${label}:`, passStr(`OK (${host})`)));
    } else {
      failures++;
      io.write(row(`${label}:`, failStr(`FAIL (${host}: ${status.message})`)));
    }
  };

  checkTls("anthropic TLS", anthropicHost, anthropicTls);

  // Per-provider TLS results (probed in parallel above; written in PROVIDER_IDS order).
  for (const [i, { id, host }] of providerHosts.entries()) {
    const status = providerTls[i];
    if (host === "" || status === undefined) continue;
    checkTls(`${id} TLS`, host, status);
  }

  // Agent frontmatter scan — check both project and user-level agent directories.
  // A missing directory resolves to an empty list — never an error. [F53]
  const projectAgentsDir = join(".", ".claude", "agents");
  const userAgentsDir = join(homedir(), ".claude", "agents");

  const [projectFiles, userFiles] = await Promise.all([
    io.listAgentFiles(projectAgentsDir),
    io.listAgentFiles(userAgentsDir),
  ]);

  // Read all discovered agent files (cap read errors to per-file; don't abort the scan).
  // Deduplication fires because makeLiveListAgentFiles resolves both dirs to absolute
  // paths in the factory — identical physical locations produce identical path strings.
  const allPaths = [...new Set([...projectFiles, ...userFiles])];
  const fileTexts = await Promise.all(
    allPaths.map(async (path) => {
      try {
        const text = await io.readTextFile(path);
        return { path, text };
      } catch {
        // Unreadable file → treat as empty (no frontmatter model).
        return { path, text: "" };
      }
    }),
  );

  // A pin to an API key provider fails the check if its key is absent.
  const pinNeedsKey: CredentialKindTable<boolean> = {
    "oauth-file": () => false, "api-key": () => true, "plan-key": () => true, "cli-signin": () => false, "acp-cli": () => false,
    removed: () => false, local: () => false,
  };
  const keyRequiredProviders = new Set(runtimeProviders.filter(({ credential }) => withCredential(credential, pinNeedsKey)).map(({ id }) => id));
  const cursor = config.providers.cursor;
  const namedSources = new Set(Object.keys(config.modelRedirects).filter(source => !isReservedAnthropicName(source)));
  // Auto mode is not credential evidence. Text doctor leaves its sign-in check to the request path.
  const autoProviders = new Set(PROVIDER_IDS.filter(id => directProviderState(config, id).kind === "auto"));
  // ACP pins depend on opt-in, not on sign-in or a local start check.
  const pinProviders = new Set(providersWithCredentials);
  for (const id of acpRoutes) if (directProviderState(config, id).requestable) pinProviders.add(id);
  // A project pin to one of these routes sends workspace content to a plan of the user.
  const planProviders = new Set(runtimeProviders.filter(({ credential }) => credential.kind === "plan-key").map(({ id }) => id));
  if (directProviderState(config, "grok").requestable) planProviders.add("grok");
  const agentFindings = checkAgentModels(fileTexts, table, pinProviders,
    cursor.optedIn && cursor.allowPaidModels, MODEL_REGISTRY, keyRequiredProviders, namedSources, autoProviders,
    new Set(projectFiles), planProviders);
  const findingTags = { fail: failStr("FAIL"), info: pc.dim("info") };

  // Label the first finding row; blank-label subsequent rows to avoid N identical "agent model:"
  // labels in the columnar output when multiple agents are misconfigured.
  let firstAgentFinding = true;
  for (const finding of agentFindings) {
    const label = firstAgentFinding ? "agent model:" : "";
    firstAgentFinding = false;

    // Severity travels with the finding, so this renderer never re-derives it.
    if (finding.severity === "fail") failures++;
    const tag = findingTags[finding.severity];
    const where = `${finding.file}: model "${finding.model}"`;

    switch (finding.kind) {
      case "unresolvable":
        io.write(row(label, `${tag} ${where} is not a known id or alias`));
        break;

      case "invalid_ollama_qualifier":
        io.write(row(label, `${tag} ${quotedLabel(finding.file)}: model ${quotedLabel(finding.model)}. ${OLLAMA_ERRORS.invalid_qualifier.text}`));
        break;

      case "ambiguous":
        io.write(
          row(label, `${tag} ${where} is ambiguous — claimed by: ${finding.providers.join(", ")} — qualify with provider:name`),
        );
        break;

      case "unknown_provider":
        io.write(row(label, `${tag} ${where} — unknown provider "${finding.qualifier}"`));
        break;

      case "retired":
        io.write(
          row(label, `${tag} ${where} resolves to "${finding.canonical}" which is retired — ${retiredPinAdvice(finding.canonical)}`),
        );
        break;

      case "provider_unconfigured":
        io.write(
          row(label, `${tag} ${where} resolves to "${finding.canonical}" but its provider is not configured`),
        );
        break;

      case "provider_removed":
        io.write(row(label, `${tag} ${quotedLabel(finding.file)}: model ${quotedLabel(finding.model)}. ${GEMINI_ROUTE_REMOVED_TEXT}`));
        break;

      case "provider_auto": {
        const { displayName } = providerConfigFor(config, finding.provider);
        const pin = `${quotedLabel(finding.file)}: model ${quotedLabel(finding.model)}`;
        io.write(row(label, `${tag} ${pin} uses your ${displayName} sign-in in auto mode. Set providers.${finding.provider}.enabled to false to turn it off.`));
        break;
      }

      case "plan_pin_project": {
        const { displayName } = providerConfigFor(config, finding.provider);
        const pin = `${quotedLabel(finding.file)}: model ${quotedLabel(finding.model)}`;
        io.write(redactCredentials(row(label, `${tag} ${pin} can send workspace content to your ${displayName} plan.`)));
        break;
      }

      case "cursor_paid_model": {
        const note = finding.billing === "paid-only" ? "is outside the Cursor base pool and can incur charges on your Cursor account"
          : "has no verified Cursor billing and cannot run";
        io.write(row(label, `${tag} ${where} ${note}`));
        break;
      }

      case "preview_only":
        io.write(
          row(label, `${tag} ${where} resolves to "${finding.canonical}" which is a preview model — use with care`),
        );
        break;

      default: {
        const _exhaustive: never = finding;
        void _exhaustive;
      }
    }
  }

  if (failures === 0) {
    io.write(passStr("all checks passed"));
  } else {
    io.write(failStr(`${failures} problem${failures === 1 ? "" : "s"} found`));
  }

  return failures === 0 ? 0 : 1;
};
