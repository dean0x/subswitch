import { vetCredentialUrl } from "./upstream-policy.js";
import { openaiErrorBody, registerExactCredential } from "./errors.js";
import { execFile, spawn, type SpawnOptions } from "node:child_process";
import { addAbortListener } from "node:events";
import { isDeepStrictEqual, promisify } from "node:util";
import { homedir } from "node:os";
import { createAgyLeg, replyAgyFailure, type AgyLegProbe, type AgyLegRuntime } from "./agy-leg.js";
import { AGY_MCP_PATH, createAgyMcp, type AgyMcp } from "./agy-mcp.js";
import { createAgyRunner, type AgyRunner, type AgyStartError } from "./agy-runner.js";
import { prepareAgyWorkspaces, type AgyStartTime, type AgyWorkspaceOptions } from "./agy-workspace.js";
import type { AcpProcessQueryError, AcpStartTime } from "./acp-workspace.js";
import { OLLAMA_ERRORS, renderOllamaError, type OllamaErrorCode } from "./ollama-errors.js";
import { createOllamaHandler } from "./ollama-handler.js";
import { formatOllamaAddress } from "./ollama-address.js";
import { ollamaModelNameKind } from "./ollama-models.js";
import { createLsofRunner, createOllamaOwnerProver } from "./ollama-owner.js";
import { createOllamaRuntime, type OllamaRuntime, type OllamaRuntimeDeps, type OllamaSpawn } from "./ollama-runtime.js";
import { stageOllamaSnapshot } from "./ollama-snapshot.js";
import { CursorConversations } from "./cursor-conversations.js";
import { isTrustedBinaryFile, livePrivateGroup, type AppBundleTrustFs, type LinkedBinaryTrustFs } from "./binary-trust.js";
import { CURSOR_ERRORS, CURSOR_START_RETRY_DELAY_MS, cursorStartupReply, isRetryableCursorStart, type CursorErrorCode } from "./cursor-errors.js";
import { countCursorTokens, prepareCursorRequest, type CursorLegLimits } from "./cursor-handler.js";
import { createCursorLegCore, replyCursorFailure } from "./cursor-leg.js";
import type { CursorModelLookups } from "./cursor-models.js";
import { createCursorMcpPreflight } from "./cursor-mcp-list.js";
import { CursorRegistry, registeredRunner } from "./cursor-registry.js";
import {
  createCursorRunner, prepareCursorFolders, resolveCursorBinary, type CursorFolders, type CursorRunner,
} from "./cursor-runner.js";
import { createCliGroupOwner, type CliSpawn, type SignalGroup } from "./cli-process.js";
import { cliInstallFolders } from "./cli-binary.js";
import { CursorUsageRecorder } from "./cursor-usage.js";
import { prepareCursorWorkspaces } from "./cursor-workspace.js";
import { isPrivateFolder, subswitchStateDir, subswitchStatePath } from "./routing/state-dir.js";
import { apiKeyEnvPresence, createApiKeyReader, type ApiKeyReaderDeps, type ApiKeySpec } from "./api-key-reader.js";
import { storeKeychainKey, type KeychainWriteExec } from "./api-key-store.js";
import { KEY_PROVIDER_IDS, PROVIDER_KEY_SPECS, type KeyProviderId } from "./api-key-specs.js";
import { createTogetherAuth, createTogetherKeyReader, type TogetherKeyReaderDeps } from "./together-auth.js";
import { createTogetherHandler } from "./together-handler.js";
import { createZaiAuth, ZAI_KEY_SPEC } from "./zai-auth.js";
import { ZAI_DISPLAY_NAME, ZAI_OPT_IN_HINT } from "./zai-constants.js";
import { createZaiHandler } from "./zai-handler.js";
import { createKimiAuth, type KimiStoreDeps } from "./kimi-native-auth.js";
import { KimiNativeError } from "./kimi-errors.js";
import { createKimiNativeStore } from "./kimi-native-store.js";
import { readDoctorFile } from "./doctor-file-read.js";
import type { DoctorJsonDeps } from "./doctor-json.js";
import { createKimiHandler } from "./kimi-handler.js";
import { createKeychainReader } from "./keychain-read.js";
import http from "node:http";
import { join } from "node:path";
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import type { IncomingMessage, OutgoingHttpHeader, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { Server as NetServer, type Socket } from "node:net";
import { toAnthropicErrorBody, SYNTHESIZED_HEADER, SYNTHESIZED_MARKER } from "./errors.js";
import { applyInboundPolicy, hostGateVerdict, SERVER_TUNING } from "./inbound-policy.js";
import { type Result, ok, err } from "./result.js";
import {
  buildRedirectTable, nonDefaultTriggers, redirectSummary, redirectTargets, redirectVerdict,
  type PrimaryRedirect, type PrimaryRedirectState, type RedirectTable,
} from "./model-redirect.js";
import { canDispatch, createFallbackCoordinator, type FallbackCoordinator } from "./model-fallback.js";
import { buildAuthFallbackTable, THINKING_DECLINE_NOTE, type AuthFallbackTable } from "./auth-fallback.js";
import { checkAuthFallbackEligibility } from "./auth-fallback-eligibility.js";
import { ParsedJsonBody } from "./json-members.js";
import { PinMap } from "./fallback-plan.js";
import {
  aliasesByProvider, enumerateDestinations, withCredential, codexCredentialFor, explicitAliasConflicts, isLoopbackHost, kimiCredentialFor,
  authFallbackSourceAllowed, authFallbackSourceErrors, credentialKeyProvider, directRequestable, parseCredentialUrl,
  routingNameCollisions, isRemovedProvider, providerConfigFor, providerState, PROJECT_ALIAS_REJECTED, PROVIDER_ADMISSION,
  type Config, type CredentialKindTable, type CursorProviderConfig, type LoadConfigResult, type RoutingDestination,
} from "./config.js";
import { readBoundedRegularFile } from "./bounded-file.js";
import { createConsoleLogger, isAuthFallbackLogTarget, noopLogger, type Logger } from "./logger.js";
import { ANTHROPIC_EVENTS, providerEvents } from "./provider-events.js";
import { decideRoute } from "./router.js";
import { createAnthropicForwarder, type AnthropicForwarder, type ForwardedBody } from "./anthropic-passthrough.js";
import { hasOllamaModelLiteral, sniffLeadingModel, sniffLeadingModelHead, MODEL_SNIFF_BYTES } from "./anthropic-parse.js";
import { createBufferedModelSelector, hasOllamaModelField, rewriteModel } from "./model-rewrite.js";
import { CodexAuthManager, createFsAuthFileStore } from "./codex-auth.js";
import type { ProviderAuth } from "./provider-auth.js";
import { ReasoningCache } from "./reasoning-cache.js";
import { createCodexHandler } from "./codex-handler.js";
import { ModelPeekSchema } from "./anthropic-wire-types.js";
import { drainRejectedUpload, respondJson } from "./provider-transport.js";
import {
  aliasShadowDetail,
  agyRouteReport,
  buildRoutingTable,
  closedQualifierOf,
  invalidQualifiedModelError,
  isReservedAnthropicName,
  resolveModel as resolveModelFromTable,
  MODEL_REGISTRY,
  routableModelCount,
  type ModelResolution,
  type ProviderId,
} from "./models.js";
import { SUBSWITCH_NAME, SUBSWITCH_VERSION } from "./version.js";
import type { HandOff, ProviderHandler } from "./provider-handler.js";
import { createProviderLifecycle, PROVIDER_SHUTDOWN_MS, waitForProviderCloses } from "./provider-lifecycle.js";
import type { PreparedConfigReload } from "./config-reload.js";
import { systemClock, type RoutingClock } from "./routing/clock.js";
import { createDevinBridge, createDevinLeg, DEVIN_MCP_PATH, replyDevinFailure,
  type DevinLegError, type DevinLegRuntime } from "./devin-leg.js";
import { createDevinRunner, type DevinCommandDeps, type DevinRunnerIo } from "./devin-runner.js";
import { checkDevinState } from "./devin-workspace.js";
import { devinRouteReport } from "./devin-models.js";
import { localBadRequestHandler, notOptedInHandler, removedRouteHandler, replyOllamaRuleOff } from "./provider-opt-in.js";
import { GROK_GUARD_PATH } from "./grok-contract.js";
import { GROK_ERRORS } from "./grok-errors.js";
import { createGrokGuard, type GrokGuard } from "./grok-guard.js";
import { createGrokBridge, createGrokLeg, GROK_MCP_PATH, replyGrokFailure,
  type GrokLegError, type GrokLegRuntime } from "./grok-leg.js";
import type { GrokCommandDeps } from "./grok-doctor.js";
import { createGrokRunner, type GrokRunnerIo } from "./grok-runner.js";
import { grokRouteReport } from "./grok-models.js";
import { codexRemovalBody, isRemovedCodexPath, rejectCodexUpgrade } from "./codex-client-removed.js";
import type { CodexRepairResult } from "./codex-config-repair.js";
import { claudeResolver } from "./claude-models.js";
import { SharedRouting } from "./routing/shared-routing.js";
import { QuotaStore, type Readiness } from "./routing/quota-store.js";
import { passthroughScope } from "./routing/quota-attempt.js";
import { RoutingError } from "./routing/routing-types.js";
import { object as routingObject } from "./plain-object.js";

interface ServerStaticDeps {
  readonly agyMcp?: AgyMcp;
  readonly devinMcp?: ReturnType<typeof createDevinBridge>;
  readonly grokMcp?: ReturnType<typeof createGrokBridge>;
  /** The hook commands of the Grok program ask here before each tool call. */
  readonly grokGuard?: GrokGuard;
  readonly sharedRouting?: SharedRouting;
  readonly logger: Logger;
  readonly keyEnvs: KeyProviderTable<Readonly<NodeJS.ProcessEnv>>;
  readonly identity?: { readonly pid: number; readonly nonce: string };
  /** Do not acknowledge a relay until its startup files and signal handlers are ready. */
  readonly healthReady?: () => boolean;
  readonly codexRepairResults?: () => readonly CodexRepairResult[];
  /** Privileged default leg — handles everything that is not POST /v1/messages*. */
  readonly forwardAnthropic: AnthropicForwarder;
  /** Record the TCP port before any request can start Cursor workspace recovery. */
  readonly recordBoundPort?: (ownedPort: number) => void;
}

export interface HotDeps {
  readonly config: Config;
  readonly destinations: readonly RoutingDestination[];
  readonly providers: Readonly<Record<ProviderId, ProviderHandler>>;
  readonly acquireProviders: () => () => void;
  readonly replyCursorNotOptedIn: (res: ServerResponse) => void;
  readonly replyZaiNotOptedIn: (res: ServerResponse) => void;
  readonly replyOllamaNotOptedIn: (res: ServerResponse) => void;
  readonly togetherRedirect: ProviderHandler;
  readonly ollamaHealth: () => { readonly enabled: boolean } & ReturnType<OllamaRuntime["snapshotState"]>;
  /** The resolver closes over the routing table of this snapshot. */
  readonly resolve: (name: string) => ModelResolution;
  readonly closedQualifier: (name: string) => ProviderId | undefined;
  readonly modelRedirects: RedirectTable;
  readonly authFallbacks: AuthFallbackTable;
  readonly selectBufferedModel: ReturnType<typeof createBufferedModelSelector>;
  readonly fallback?: FallbackCoordinator;
}

export interface ServerDeps extends ServerStaticDeps, HotDeps {
  readonly watchConfig: (prepared: PreparedConfigReload, clock?: Pick<RoutingClock, "monotonic">) => () => HotDeps;
  readonly initialSnapshot: HotDeps;
  readonly buildReloadSnapshot: (
    candidate: LoadConfigResult, previousFile: LoadConfigResult, current: HotDeps,
  ) => Result<HotDeps, "host" | "schema" | "deferred">;
  readonly shutdownProviders: () => Promise<void>;
  readonly activateOllama: (recordAvailable?: boolean) => void;
  readonly disableCursorSweep: () => void;
}

/**
 * Create and wire the Codex provider handler.
 *
 * Moving ReasoningCache and CodexAuthManager construction here ensures they are
 * only allocated when a Codex provider is actually wired — not unconditionally
 * for every process. (applies ADR-002)
 */
const createCodexAuth = (config: Config, logger: Logger, fetchImpl?: typeof fetch): ProviderAuth<"codex"> => new CodexAuthManager({
  store: createFsAuthFileStore(config.providers.codex.authFile),
  oauthTokenUrl: config.providers.codex.oauthTokenUrl, logger, events: providerEvents("codex"),
  ...(fetchImpl === undefined ? {} : { fetchImpl }),
});

const createCodexProvider = (config: Config, logger: Logger, auth: ProviderAuth<"codex">, fetchImpl?: typeof fetch): ProviderHandler => {
  const provider = config.providers.codex;
  return createCodexHandler({
    providerId: "codex",
    provider,
    pingIntervalMs: config.limits.pingIntervalMs,
    loginCommand: codexCredentialFor(provider).loginCommand,
    logger,
    auth,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
    cache: new ReasoningCache(provider.reasoningCache.maxEntries, provider.reasoningCache.maxBytes),
  });
};

/**
 * The deps of each provider that reads a store, starts a program or reads the environment.
 * A new provider must state its deps. Providers with no dependencies have no entry.
 * The integration test harness uses absent auth files for Codex and Claude by default.
 * The default test fakes refuse sign-in store calls and starts of local providers.
 * They also refuse connections to Ollama.
 */
type ApiKeyLegDeps =
  | { readonly transport: "live"; readonly reader: ApiKeyReaderDeps; readonly fetch?: typeof fetch }
  | { readonly transport: "fake"; readonly fetch: typeof fetch; readonly keyEnv: Readonly<Record<string, string>> };

export interface ProviderDepsById {
  readonly codex: { readonly fetch: typeof fetch } | undefined;
  readonly together: TogetherKeyReaderDeps;
  readonly kimi: KimiStoreDeps;
  readonly cursor: {
    readonly prepare: (port: number) => Promise<Result<CursorStartup, CursorErrorCode>>;
    readonly prepareWorkspaces?: typeof prepareCursorWorkspaces;
    readonly now?: () => number;
    readonly onStart?: (port: number) => void;
    readonly onClose?: () => void;
  };
  readonly zai: ApiKeyLegDeps;
  readonly agy: {
    readonly prepare: (port: number, binaryPath: string | undefined, sweep: () => boolean) =>
      Promise<Result<Omit<AgyLegRuntime, "port">, AgyStartError>>;
    readonly now?: () => number;
    readonly probe?: AgyLegProbe;
  };
  readonly devin: DevinProviderDeps;
  readonly grok: GrokProviderDeps;
  readonly ollama: (address: string) => ReturnType<typeof createOllamaRuntime>;
}

/** Injected provider deps, by provider id. buildDeps uses the live deps for a missing entry. */
export type ProviderDeps = { readonly [K in Exclude<ProviderId, "gemini">]?: ProviderDepsById[K] };

const zaiTransport = (deps: ProviderDeps | undefined) => deps?.zai?.transport === "fake" ? deps.zai.transport : "live";

const fakeZaiReader = (env: Readonly<Record<string, string>>): ApiKeyReaderDeps => ({
  env, platform: "linux", setTimer: scheduleTimer,
  exec: async () => Promise.reject(new Error("Z.ai fake transport can not use the Keychain")),
});

type KeyProviderTable<T> = { readonly [K in KeyProviderId]: T };

const mapKeyProviders = <T>(valueFor: (id: KeyProviderId) => T): KeyProviderTable<T> =>
  Object.fromEntries(KEY_PROVIDER_IDS.map(id => [id, valueFor(id)])) as KeyProviderTable<T>;

/** Only this file defines live deps factories. The CLI and run-action may call them. */
export const liveApiKeyReaderDeps = (env: Readonly<NodeJS.ProcessEnv> = process.env): KeyProviderTable<ApiKeyReaderDeps> => {
  const exec = promisify(execFile);
  return mapKeyProviders(() => ({ env, platform: process.platform, exec, setTimer: scheduleTimer }));
};

const execKeychainWrite: KeychainWriteExec = (file, args, options, input) => new Promise((resolve, reject) => {
  // execFile starts no shell. Drop the callback output, including error details.
  const child = execFile(file, args, options, error => error === null ? resolve() : reject(new Error("Keychain write failed")));
  if (child.stdin === null) { reject(new Error("Keychain stdin is unavailable")); return; }
  child.stdin.once("error", () => reject(new Error("Keychain stdin write failed")));
  child.stdin.end(input);
});

export const liveLoginKeychainDeps = (home: string) => ({
  store: (key: string, spec: ApiKeySpec) => storeKeychainKey(spec, key, execKeychainWrite, home),
  async readBack(spec: ApiKeySpec): Promise<string | undefined> {
    // A fresh reader checks the stored item, even if the shell has an override.
    const result = await createApiKeyReader(spec, {
      env: { HOME: home }, platform: process.platform, setTimer: scheduleTimer, exec: promisify(execFile),
    }).readKey(new AbortController().signal);
    return result.ok ? result.value.key : undefined;
  },
});

/** The Kimi CLI sign-in file store, the network and the clock. Calling it reads nothing. */
export const liveKimiStoreDeps = (): KimiStoreDeps => ({
  openStore: (authFile) => createKimiNativeStore(authFile),
  fetch,
  now: Date.now,
});

const scheduleTimer = (expire: () => void, delay: number): (() => void) => {
  const timer = setTimeout(expire, delay);
  return () => clearTimeout(timer);
};

const OLLAMA_LAUNCHER_MS = 5_000;
const ollamaStartFailed = err("start_failed" as const);

interface OllamaChild {
  on(event: "error", run: () => void): unknown;
  once(event: "spawn", run: () => void): unknown;
  once(event: "exit", run: (code: number | null) => void): unknown;
  kill(signal: "SIGKILL"): boolean;
  unref(): void;
}
type OllamaChildSpawn = (file: string, args: string[], options: SpawnOptions) => OllamaChild;

export function liveOllamaDoctorDeps(env: Readonly<NodeJS.ProcessEnv> = process.env, home = homedir()) {
  const uid = process.getuid?.();
  const binaryFs: AppBundleTrustFs = {
    uid, platform: process.platform, lstat: lstatSync, realpath: realpathSync.native, readlink: readlinkSync,
    checkExecutable: path => accessSync(path, constants.X_OK),
    readBundleExecutable(path) {
      if (uid === undefined) return undefined;
      const read = readBoundedRegularFile(path, 64 * 1024, { noFollow: true, acceptStat: stat => isTrustedBinaryFile(stat, uid) });
      if (!read.ok || read.value === undefined) return undefined;
      // Accept the XML metadata of the supported app layout.
      const matches = read.value.toString("utf8").matchAll(/<key>CFBundleExecutable<\/key>\s*<string>([^<&]+)<\/string>/g);
      const first = matches.next().value;
      return first !== undefined && matches.next().done ? first[1] : undefined;
    },
  };
  return { binaryFs, proveOwner: createOllamaOwnerProver({ platform: process.platform, uid, runLsof: createLsofRunner(execFile) }),
    snapshotDirectory: subswitchStatePath(env, home) };
}

async function prepareOllamaCwd(directory: string): Promise<Result<string, "start_failed">> {
  const cwd = join(directory, "ollama");
  try {
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    return isPrivateFolder(await lstat(cwd)) ? ok(cwd) : ollamaStartFailed;
  } catch {
    return ollamaStartFailed;
  }
}

function createOllamaSpawner(env: Readonly<NodeJS.ProcessEnv>, home: string, childSpawn: OllamaChildSpawn,
  clock: Pick<OllamaRuntimeDeps, "now" | "after">,
): OllamaSpawn {
  return async (plan, context) => {
    if (context.signal.aborted || !context.allowed()) return ollamaStartFailed;
    const directory = await subswitchStateDir(env, home);
    if (!directory.ok || context.signal.aborted || !context.allowed()) return ollamaStartFailed;
    const cwd = await prepareOllamaCwd(directory.value);
    if (!cwd.ok) return cwd;
    const { HOME, USER, LOGNAME, TMPDIR, LANG, LC_ALL, OLLAMA_MODELS } = env;
    const childEnv = { HOME, USER, LOGNAME, TMPDIR, LANG, LC_ALL, OLLAMA_MODELS,
      OLLAMA_HOST: formatOllamaAddress(context.address) };
    const app = plan.launcher === "app";
    try {
      if (context.signal.aborted || !context.allowed()) return ollamaStartFailed;
      const child = childSpawn(plan.command, [...plan.args], { cwd: cwd.value, env: childEnv,
        shell: false, stdio: "ignore", detached: !app });
      return await new Promise(resolve => {
        let settled = false;
        let exited = false;
        let cancel = () => {};
        let abort: ReturnType<typeof addAbortListener> | undefined;
        const finish = (result: Awaited<ReturnType<OllamaSpawn>>): void => {
          if (settled) return;
          settled = true;
          cancel();
          abort?.[Symbol.dispose]();
          resolve(result);
        };
        const stop = (): void => {
          if (settled) return;
          finish(ollamaStartFailed);
          if (app) { try { child.kill("SIGKILL"); } catch { /* The launcher can already be gone. */ } }
        };
        child.on("error", () => finish(ollamaStartFailed));
        child.once("exit", (code: number | null) => {
          exited = true;
          if (app) finish(code === 0 ? ok(undefined) : ollamaStartFailed);
        });
        if (!app) child.once("spawn", () => { child.unref(); finish(ok({ exited: () => exited })); });
        abort = addAbortListener(context.signal, stop);
        if (app) cancel = clock.after(OLLAMA_LAUNCHER_MS, stop);
        if (context.signal.aborted) stop();
      });
    } catch {
      return ollamaStartFailed;
    }
  };
}

export function liveOllamaDeps({ env = process.env, home = homedir(), childSpawn = spawn,
  clock = { now: Date.now, after: (ms, run) => { const timer = setTimeout(run, ms).unref(); return () => clearTimeout(timer); } },
}: { readonly env?: Readonly<NodeJS.ProcessEnv>; readonly home?: string; readonly childSpawn?: OllamaChildSpawn;
  readonly clock?: Pick<OllamaRuntimeDeps, "now" | "after"> } = {}): OllamaRuntimeDeps {
  return {
    ...clock, ...liveOllamaDoctorDeps(env, home), spawn: createOllamaSpawner(env, home, childSpawn, clock),
    async stageSnapshot(directory, address, snapshot, allowed = () => true) {
      if (!allowed()) return err("stale");
      const ready = await subswitchStateDir(env, home);
      return ready.ok && ready.value === directory ? stageOllamaSnapshot(directory, address, snapshot, allowed) : err("unsafe");
    },
  };
}

const loginKeychainDeps = () => ({
  env: process.env, platform: process.platform, loginKeychainPath: join(homedir(), "Library", "Keychains", "login.keychain-db"),
  exec: promisify(execFile), setTimer: scheduleTimer,
});

/** Give JSON doctor only local reads and presence probes. */
export const liveDoctorJsonDeps = (): DoctorJsonDeps => {
  const readers = liveApiKeyReaderDeps();
  const { env, platform } = readers.together;
  const apiKeys = mapKeyProviders(id => {
    const spec = PROVIDER_KEY_SPECS[id];
    const { env: keyEnv } = readers[id];
    const reader = createApiKeyReader(spec, readers[id]);
    return { env: () => apiKeyEnvPresence(keyEnv, spec), probe: reader.keychainItemPresence };
  });
  const { openStore } = liveKimiStoreDeps();
  const { probe } = createKeychainReader(loginKeychainDeps());
  return {
    now: Date.now, platform, home: env.HOME, env, apiKeys,
    ollama: liveOllamaDoctorDeps(),
    readBoundedFile: readDoctorFile,
    readKimi: async (path, signal) => {
      try {
        const { record } = await openStore(path).read(signal);
        return ok({ expires_at: record.expires_at });
      } catch (cause) {
        return err(cause instanceof KimiNativeError ? cause.code : "unavailable");
      }
    },
    probeKeychain: probe,
    lstat: (path) => lstat(path),
    agyRunner: (binaryPath) => resolveLiveAgy(binaryPath, env),
    devin: liveDevinCommandDeps(homedir(), env),
    grokRunner: (binaryPath) => liveGrokRunner(binaryPath, { home: homedir(), env }),
  };
};

/** The Kimi leg. Store construction does not read sign-in data. */
const createKimiProvider = (provider: Config["providers"]["kimi"], logger: Logger, deps: KimiStoreDeps): ProviderHandler => {
  const { maxEntries, maxBytes } = provider.reasoningCache;
  const { authFile, loginCommand } = kimiCredentialFor(provider);
  return createKimiHandler({
    provider, logger, fetchImpl: deps.fetch,
    auth: createKimiAuth({ store: deps.openStore(authFile), loginCommand, oauthTokenUrl: provider.oauthTokenUrl,
      fetch: deps.fetch, now: deps.now, logger }),
    cache: new ReasoningCache(maxEntries, maxBytes, true),
  });
};

export interface LiveCursorDeps extends CursorFolders {
  readonly stateDir: string;
  readonly binaryPath: string;
  readonly runner: CursorRunner;
}

const liveCliBinaryFs = () => ({
  realpath: realpathSync.native, lstat: (path) => lstatSync(path), readlink: readlinkSync,
  checkExecutable: (path) => accessSync(path, constants.X_OK), uid: process.getuid?.(), platform: process.platform,
  privateGroup: livePrivateGroup(process.getuid?.()),
} satisfies LinkedBinaryTrustFs);

// Node copies the parent's coverage setting unless the child env owns the key.
const spawnCli: CliSpawn = (path, args, { cwd, env }) => spawn(path, args, {
  cwd, env: { ...env, NODE_V8_COVERAGE: undefined }, detached: true, stdio: "pipe",
});

const queryAcpProcess = (pid: number, fields: readonly string[], timeout = 200):
Promise<Result<string, AcpProcessQueryError>> => new Promise((resolve) => {
  if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) { resolve(err("query_failed")); return; }
  execFile("/bin/ps", ["-p", String(pid), ...fields], {
    env: { LC_ALL: "C", TZ: "UTC" }, timeout, killSignal: "SIGKILL", maxBuffer: 256,
  }, (error, output, diagnostic) => {
    if (error === null) resolve(ok(output.trim()));
    else if (error.killed && error.signal === "SIGKILL" && error.code === null) resolve(err("timeout"));
    // With no headings and no match, ps exits with status 1 and no output.
    else if (error.code === 1 && output.trim() === "" && diagnostic.trim() === "") resolve(err("process_missing"));
    else resolve(err("query_failed"));
  });
});

const readAcpProcessStartTime: AcpStartTime = async (pid, timeout) => {
  const output = await queryAcpProcess(pid, ["-o", "pid=", "-o", "lstart="], timeout);
  if (!output.ok) return output;
  const time = new RegExp(`^${pid} +([^\\r\\n]+)$`).exec(output.value)?.[1];
  return time === undefined ? err("query_failed") : ok(time);
};

export const readAgyProcessStartTime: AgyStartTime = readAcpProcessStartTime;

// Read the group ID only for this relay. Never signal the relay's own group in a sweep.
const readRelayGroupId = async (): Promise<number | undefined> => {
  const output = await queryAcpProcess(process.pid, ["-o", "pgid="]);
  if (!output.ok) return undefined;
  const group = Number(output.value);
  return Number.isInteger(group) && group > 0 ? group : undefined;
};

const signalAcpGroup = (pid: number, signal: NodeJS.Signals | 0): "sent" | "gone" | "unknown" => {
  if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === process.pid) return "unknown";
  try { return process.kill(-pid, signal) ? "sent" : "unknown"; }
  catch (error) { return error instanceof Error && "code" in error && error.code === "ESRCH" ? "gone" : "unknown"; }
};

const signalCliGroup: SignalGroup = (pid, signal) => {
  try {
    return process.kill(-pid, signal);
  } catch {
    // A group can exit before a signal reaches it.
    return false;
  }
};

const acpProcessIdentity = { startTime: readAcpProcessStartTime, gone: (pid: number) => signalAcpGroup(pid, 0) === "gone" };
const liveAcpBinaryFs = (): DevinRunnerIo["fs"] => {
  const fs = liveCliBinaryFs();
  return {
    ...fs,
    readHeader: (path, maxBytes) => {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (fs.uid === undefined || !isTrustedBinaryFile(stat, fs.uid, fs)) return { bytes: Buffer.alloc(0), stat };
        const bytes = Buffer.alloc(maxBytes);
        const count = readSync(fd, bytes, 0, maxBytes, 0);
        return { bytes: bytes.subarray(0, count), stat };
      } finally {
        closeSync(fd);
      }
    },
  };
};

/** Build a runner without file access or a child start. Each command checks the install first. */
export const resolveLiveAgy = (
  binaryPath: string | undefined, env: Readonly<NodeJS.ProcessEnv> = process.env,
  admitSpawn?: (kind: "acp" | "version") => boolean, groups?: ReturnType<typeof createCliGroupOwner>,
): AgyRunner => createAgyRunner(binaryPath, { env, spawn: spawnCli,
  installFolders: cliInstallFolders(env["HOME"] ?? homedir()),
  signalGroup: (pid, signal) => signalAcpGroup(pid, signal) === "sent", processIdentity: acpProcessIdentity,
  ...(groups === undefined ? {} : { groups }), ...(admitSpawn === undefined ? {} : { admitSpawn }), fs: liveAcpBinaryFs() });

/** Resolve the executable before any CLI start. Call only from Cursor startup or explicit diagnostics. */
const resolveLiveCursor = async (
  binaryPath: string | undefined, env: Readonly<NodeJS.ProcessEnv>, home: string,
): Promise<Result<CursorStartup & { readonly binaryPath: string }, "binary_missing" | "state_folder">> => {
  const binary = resolveCursorBinary(binaryPath, env["PATH"], liveCliBinaryFs());
  if (!binary.ok) return binary;
  const stateDir = await subswitchStateDir(env, home);
  if (!stateDir.ok) return err("state_folder");
  return ok({ stateDir: stateDir.value, binaryPath: binary.value, runnerFor: (folders) =>
    createCursorRunner(binary.value, folders, { env, spawn: spawnCli, signalGroup: signalCliGroup }),
  });
};

export const liveCursorDeps = async (
  { binaryPath, port }: { readonly binaryPath?: string | undefined; readonly port: number },
  env: Readonly<NodeJS.ProcessEnv> = process.env, home: string = homedir(),
): Promise<Result<LiveCursorDeps, "binary_missing" | "state_folder">> => {
  const resolved = await resolveLiveCursor(binaryPath, env, home);
  if (!resolved.ok) return resolved;
  const { stateDir, binaryPath: resolvedPath, runnerFor } = resolved.value;
  const folders = await prepareCursorFolders(stateDir, port);
  if (!folders.ok) return folders;
  return ok({ stateDir, binaryPath: resolvedPath, ...folders.value, runner: runnerFor(folders.value) });
};

/** The standalone commands own no conversations, workspaces or usage records. */
export const liveCursorCommandDeps = async (options: Parameters<typeof liveCursorDeps>[0]) => {
  const ready = await liveCursorDeps(options);
  if (!ready.ok) return ready;
  const registry = new CursorRegistry({ maxConcurrentRuns: 1, removeWorkspace: () => {},
    conversations: { closeAll: () => {} }, usage: { flush: () => {} } });
  return ok({ binaryPath: ready.value.binaryPath, runner: registeredRunner(ready.value.runner, registry) });
};

interface CursorStartup {
  readonly stateDir: string;
  readonly runnerFor: (folders: CursorFolders) => CursorRunner;
  readonly entryPath?: string;
  readonly probe?: Parameters<typeof createCursorLegCore>[0]["probe"];
}

type CursorCore = ReturnType<typeof createCursorLegCore>;
type CursorReady = Result<CursorCore, CursorErrorCode>;

interface CursorViewState {
  readonly startup: () => Promise<CursorReady> | undefined;
  readonly isClosing: () => boolean;
  readonly close: () => Promise<void>;
}

export const createCursorHandlerView = (state: CursorViewState, limits: CursorLegLimits,
  logger: Pick<Logger, "log">, modelLookups?: CursorModelLookups): ProviderHandler => {
  const canReply = (res: ServerResponse): boolean => {
    if (res.destroyed || res.writableEnded) return false;
    if (!state.isClosing()) return true;
    replyCursorFailure(res, logger, CURSOR_ERRORS.relay_shutting_down);
    return false;
  };
  return {
    async handleMessages(_req, res, _raw, parsed, model, options) {
      if (!canReply(res)) return;
      const request = prepareCursorRequest(parsed, model, limits, modelLookups);
      if (!request.ok) { replyCursorFailure(res, logger, request.error); return; }

      let onClose = (): void => {};
      const disconnected = new Promise<null>((resolve) => {
        onClose = () => resolve(null);
        res.once("close", onClose);
      });
      const ready = await Promise.race([state.startup(), disconnected]).finally(() => res.off("close", onClose));
      if (ready === null || !canReply(res)) return;
      if (!ready?.ok) { replyCursorFailure(res, logger, cursorStartupReply(ready?.error ?? "state_folder")); return; }
      return ready.value.handlePrepared(res, request.value, options);
    },
    handleCountTokens(_req, res, raw) {
      if (canReply(res)) respondJson(res, 200, JSON.stringify(countCursorTokens(raw)));
    },
    close: state.close,
  };
};

const createCursorProvider = (ownedPort: () => number | undefined, sweep: () => boolean,
  logger: Logger, deps?: ProviderDepsById["cursor"]) => {
  let restartOnly: CursorRestartSettings | undefined;
  let stopPreparing: ((code: "startup_timeout" | "relay_shutting_down") => void) | undefined;
  let startup: Promise<CursorReady> | undefined;
  let retryAt: number | undefined;
  let closing: Promise<void> | undefined;
  let registry: CursorRegistry | undefined;
  const now = deps?.now ?? systemClock.monotonic;
  const prepare = async (port: number, settings: CursorRestartSettings, signal: AbortSignal): Promise<CursorReady> => {
    const inputs = await (deps?.prepare(port) ?? resolveLiveCursor(settings.binaryPath, process.env, homedir()));
    if (!inputs.ok) return inputs;
    if (signal.aborted) return err("startup_timeout");
    const { stateDir, runnerFor, entryPath, probe } = inputs.value;
    const workspaces = await (deps?.prepareWorkspaces ?? prepareCursorWorkspaces)(stateDir, port, {
      ...(entryPath === undefined ? {} : { entryPath }),
      onCleanupFault: () => logger.log("warn", CURSOR_ERRORS.state_folder.event),
      sweep,
    });
    if (!workspaces.ok) return workspaces;
    if (signal.aborted) return err("startup_timeout");
    const usage = new CursorUsageRecorder(stateDir, port, logger);
    const conversations = new CursorConversations({ maxConversations: settings.maxConversations,
      conversationIdleMs: settings.conversationIdleMs, now, onEvict: workspaces.value.remove });
    const nextRegistry = new CursorRegistry({ maxConcurrentRuns: settings.maxConcurrentRuns,
      removeWorkspace: workspaces.value.remove, conversations, usage });
    const runner = registeredRunner(runnerFor(workspaces.value.folders), nextRegistry);
    const core = createCursorLegCore({ provider: settings, runner, registry: nextRegistry, workspaces: workspaces.value, conversations,
      preflight: createCursorMcpPreflight(runner, now), usage, logger, probe });
    registry = nextRegistry;
    return ok(core);
  };
  const startCursor = (settings: CursorProviderConfig): Promise<CursorReady> | undefined => {
    if (closing !== undefined || stopPreparing !== undefined ||
        (startup !== undefined && (retryAt === undefined || now() < retryAt))) return startup;
    const port = ownedPort();
    if (port === undefined) return;
    deps?.onStart?.(port);
    restartOnly ??= cursorRestartSettings(settings);
    retryAt = undefined;
    const abort = new AbortController();
    let stop = (_code: "startup_timeout" | "relay_shutting_down"): void => {};
    const stopped = new Promise<CursorReady>((resolve) => {
      stop = (code) => { abort.abort(); resolve(err(code)); };
    });
    stopPreparing = stop;
    const timer = setTimeout(() => stop("startup_timeout"), restartOnly.requestTimeoutMs).unref();
    // A deadline ends the reply wait. The workspace sweep can still have work to do.
    const prepared = prepare(port, restartOnly, abort.signal)
      .catch((): CursorReady => err("state_folder"))
      .finally(() => { stopPreparing = undefined; });
    startup = Promise.race([prepared, stopped]).then((ready) => {
      if (!ready.ok && isRetryableCursorStart(ready.error) && closing === undefined) retryAt = now() + CURSOR_START_RETRY_DELAY_MS;
      return ready;
    }).finally(() => clearTimeout(timer));
    return startup;
  };
  const close = (): Promise<void> => {
    deps?.onClose?.();
    closing ??= registry?.closeAll(PROVIDER_SHUTDOWN_MS) ?? Promise.resolve();
    stopPreparing?.("relay_shutting_down");
    return closing;
  };
  const viewFor = (settings: CursorProviderConfig, limits: CursorLegLimits): ProviderHandler => createCursorHandlerView({
    startup: () => startCursor(settings),
    isClosing: () => closing !== undefined, close,
  }, limits, logger);
  return { get restartOnly() { return restartOnly; }, close, viewFor };
};

const acpSweepProcesses = { groupId: readRelayGroupId, startTime: readAcpProcessStartTime, signalGroup: signalAcpGroup };

const prepareAcpState = async <Workspaces, Fault>(prepare: (stateDir: string) => Promise<Result<Workspaces, Fault>>,
  env: Readonly<NodeJS.ProcessEnv> = process.env, home = homedir()) => {
  const state = await subswitchStateDir(env, home);
  if (!state.ok) return err({ code: "controls_unavailable", cause: "workspace_unsafe" } as const);
  const workspaces = await prepare(state.value);
  if (!workspaces.ok) return workspaces;
  return ok({ stateDir: state.value, workspaces: workspaces.value });
};

const prepareLiveAgyState = (port: number, options: AgyWorkspaceOptions,
  env?: Readonly<NodeJS.ProcessEnv>, home?: string) =>
  prepareAcpState((stateDir) => prepareAgyWorkspaces(stateDir, port, options), env, home);

/** Doctor prepares a separate workspace without a sweep, and can only check the version. */
export const liveAgyDoctorDeps = (config: Config, options: {
  readonly env?: Readonly<NodeJS.ProcessEnv>; readonly home?: string;
} & Pick<AgyWorkspaceOptions, "entryPath" | "fileFs"> = {}) => {
  const { env, home, ...files } = options;
  const { checkLayout, checkVersion } = resolveLiveAgy(config.providers.agy.binaryPath, env);
  return {
    runner: { checkLayout, checkVersion },
    prepareWorkspaces: async () => {
      const ready = await prepareLiveAgyState(config.port, { ...files, sweep: () => false }, env, home);
      return ready.ok ? ok(ready.value.workspaces) : ready;
    },
  };
};

const prepareLiveAgy = async (port: number, provider: Config["providers"]["agy"], sweep: () => boolean,
  groups: ReturnType<typeof createCliGroupOwner>) => {
  const ready = await prepareLiveAgyState(port, { sweep, sweepBudgetMs: Math.floor(provider.startTimeoutMs / 3),
    processes: acpSweepProcesses });
  if (!ready.ok) return err(ready.error.code);
  return ok({ ...ready.value, runner: resolveLiveAgy(provider.binaryPath, process.env, undefined, groups) });
};

type AcpProviderLeg = ProviderHandler & { close(): Promise<void> };
type AcpPrepareTest<Prepared, Fault> = {
  readonly prepare: (port: number, binaryPath: string | undefined, sweep: () => boolean) => Promise<Result<Prepared, Fault>>;
};

type DevinPrepared = Omit<DevinLegRuntime, "port">;
type DevinServerIo = Pick<DevinRunnerIo, "env" | "home" | "spawn">;
export const liveDevinRunner = (binaryPath: string | undefined, io: Omit<DevinServerIo, "spawn"> & { readonly spawn?: CliSpawn },
  groups?: ReturnType<typeof createCliGroupOwner>) => createDevinRunner(binaryPath, {
  ...io, spawn: io.spawn ?? spawnCli, fs: liveAcpBinaryFs(), installFolders: cliInstallFolders(io.home),
  signalGroup: (pid, signal) => signalAcpGroup(pid, signal) === "sent", ...(groups === undefined ? {} : { groups }),
});

/** The Devin checks of both doctor forms. */
export const liveDevinCommandDeps = (home: string, env: Readonly<NodeJS.ProcessEnv>): DevinCommandDeps => ({
  stateDir: subswitchStatePath(env, home), runner: (binaryPath) => liveDevinRunner(binaryPath, { home, env }),
});

type DevinProviderDeps = Partial<AcpPrepareTest<DevinPrepared, DevinLegError>> & {
  readonly io?: DevinServerIo;
  readonly now?: () => number;
};

const prepareLiveDevin = async (provider: Config["providers"]["devin"], sweep: () => boolean,
  groups: ReturnType<typeof createCliGroupOwner>, io?: DevinServerIo): Promise<Result<DevinPrepared, DevinLegError>> => {
  const { env, home, spawn } = io ?? { env: process.env, home: homedir(), spawn: spawnCli };
  const checked = checkDevinState(subswitchStatePath(env, home));
  if (!checked.ok) return err(checked.error.code);
  const state = await subswitchStateDir(env, home);
  if (!state.ok) return err("controls_unavailable");
  return ok({ stateDir: state.value, processIdentity: acpProcessIdentity,
    workspaceOptions: { sweep, sweepBudgetMs: Math.floor(provider.startTimeoutMs / 3), processes: acpSweepProcesses },
    runner: liveDevinRunner(provider.binaryPath, { env, home, spawn }, groups),
  });
};

type GrokPrepared = Omit<GrokLegRuntime, "port">;
type GrokServerIo = Pick<GrokRunnerIo, "env" | "home" | "spawn">;
export const liveGrokRunner = (binaryPath: string | undefined, io: Omit<GrokServerIo, "spawn"> & { readonly spawn?: CliSpawn },
  groups?: ReturnType<typeof createCliGroupOwner>) => createGrokRunner(binaryPath, {
  ...io, spawn: io.spawn ?? spawnCli, fs: liveAcpBinaryFs(),
  signalGroup: (pid, signal) => signalAcpGroup(pid, signal) === "sent", ...(groups === undefined ? {} : { groups }),
});

const isExecutableFile = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
};

/** The Grok checks of the text doctor. */
export const liveGrokCommandDeps = (home: string, env: Readonly<NodeJS.ProcessEnv>): GrokCommandDeps => ({
  stateDir: subswitchStatePath(env, home), runner: (binaryPath) => liveGrokRunner(binaryPath, { home, env }),
  executable: isExecutableFile,
});

type GrokProviderDeps = Partial<AcpPrepareTest<GrokPrepared, GrokLegError>> & {
  readonly io?: GrokServerIo;
  readonly now?: () => number;
};

const prepareLiveGrok = async (provider: Config["providers"]["grok"], sweep: () => boolean,
  groups: ReturnType<typeof createCliGroupOwner>, io?: GrokServerIo): Promise<Result<GrokPrepared, GrokLegError>> => {
  const { env, home, spawn } = io ?? { env: process.env, home: homedir(), spawn: spawnCli };
  // The private state folder must not be in a project. The Devin route has the same check.
  const checked = checkDevinState(subswitchStatePath(env, home));
  if (!checked.ok) return err(checked.error.code);
  const state = await subswitchStateDir(env, home);
  if (!state.ok) return err("controls_unavailable");
  return ok({ stateDir: state.value, processIdentity: acpProcessIdentity,
    workspaceOptions: { sweep, sweepBudgetMs: Math.floor(provider.startTimeoutMs / 3), processes: acpSweepProcesses },
    runner: liveGrokRunner(provider.binaryPath, { env, home, spawn }, groups),
  });
};

interface AcpProviderOptions<Settings, Restart, Prepared, Fault, TestDeps> {
  readonly createLeg: (settings: Settings, pingIntervalMs: number, hooks: {
    readonly onStart: () => void;
    readonly prepare: () => Promise<Result<Prepared & { readonly port: number }, Fault | "controls_unavailable">>;
  }, testDeps?: TestDeps) => AcpProviderLeg;
  readonly prepareLive: (port: number, settings: Settings, sweep: () => boolean,
    groups: ReturnType<typeof createCliGroupOwner>) => Promise<Result<Prepared, Fault>>;
  readonly restartSettings: (settings: Settings) => Restart;
  readonly replyShuttingDown: (res: ServerResponse) => void;
  readonly testDeps?: TestDeps;
}

export const createAcpProvider = <Settings extends { readonly binaryPath?: string | undefined }, Restart,
  Prepared, Fault extends string, TestDeps extends Partial<AcpPrepareTest<Prepared, Fault>>>(
  ownedPort: () => number | undefined, sweep: () => boolean,
  { createLeg, prepareLive, restartSettings, replyShuttingDown, testDeps }: AcpProviderOptions<Settings, Restart, Prepared, Fault, TestDeps>,
) => {
  const groups = createCliGroupOwner((pid, signal) => signalAcpGroup(pid, signal) === "sent");
  let started: { readonly settings: Restart; readonly leg: AcpProviderLeg } | undefined;
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => closing ??= (started?.leg.close() ?? Promise.resolve()).finally(groups.close);
  const viewFor = (settings: Settings, pingIntervalMs: number): ProviderHandler => {
    const leg = createLeg(settings, pingIntervalMs, {
      onStart: () => { started ??= { settings: restartSettings(settings), leg }; },
      prepare: async () => {
        const port = ownedPort();
        if (port === undefined) return err("controls_unavailable");
        const ready = await (testDeps?.prepare === undefined ? prepareLive(port, settings, sweep, groups)
          : testDeps.prepare(port, settings.binaryPath, sweep));
        return ready.ok ? ok({ ...ready.value, port }) : ready;
      },
    }, testDeps);
    return {
      handleMessages: async (req, res, raw, parsed, model) => {
        if (closing !== undefined) { replyShuttingDown(res); return; }
        return (started?.leg ?? leg).handleMessages(req, res, raw, parsed, model);
      },
      handleCountTokens: (req, res, raw) => {
        if (closing !== undefined) { replyShuttingDown(res); return; }
        leg.handleCountTokens(req, res, raw);
      },
      close,
    };
  };
  return { get restartOnly() { return started?.settings; }, close, viewFor };
};

const bindAgyProvider = (ownedPort: () => number | undefined, sweep: () => boolean,
  logger: Logger, mcp: AgyMcp, deps?: ProviderDepsById["agy"]) => createAcpProvider<Config["providers"]["agy"], AgyRestartSettings,
    Omit<AgyLegRuntime, "port">, AgyStartError, ProviderDepsById["agy"]>(ownedPort, sweep, {
  createLeg: (provider, pingIntervalMs, hooks, testDeps) => {
    const { now, probe } = testDeps ?? {};
    return createAgyLeg({ provider, logger, mcp, pingIntervalMs, ...hooks,
      ...(now === undefined ? {} : { now }), ...(probe === undefined ? {} : { probe }) });
  },
  prepareLive: prepareLiveAgy,
  restartSettings: agyRestartSettings,
  replyShuttingDown: (res) => replyAgyFailure(res, "relay_shutting_down"),
  ...(deps === undefined ? {} : { testDeps: deps }),
});

const bindDevinProvider = (ownedPort: () => number | undefined, sweep: () => boolean,
  logger: Logger, bridge: ReturnType<typeof createDevinBridge>, deps?: DevinProviderDeps) =>
  createAcpProvider<Config["providers"]["devin"], ReturnType<typeof devinRestartSettings>, DevinPrepared, DevinLegError,
    DevinProviderDeps>(ownedPort, sweep, {
    createLeg: (limits, pingIntervalMs, hooks, testDeps) => createDevinLeg({ limits, pingIntervalMs, logger, bridge, ...hooks,
      ...(testDeps?.now === undefined ? {} : { now: testDeps.now }) }),
    prepareLive: (_port, settings, sweep, groups) => prepareLiveDevin(settings, sweep, groups, deps?.io),
    restartSettings: devinRestartSettings,
    replyShuttingDown: res => replyDevinFailure(res, "relay_shutting_down"),
    ...(deps === undefined ? {} : { testDeps: deps }),
  });

const bindGrokProvider = (ownedPort: () => number | undefined, sweep: () => boolean, logger: Logger,
  bridge: ReturnType<typeof createGrokBridge>, guard: GrokGuard, deps?: GrokProviderDeps) =>
  createAcpProvider<Config["providers"]["grok"], ReturnType<typeof grokRestartSettings>, GrokPrepared, GrokLegError,
    GrokProviderDeps>(ownedPort, sweep, {
    createLeg: (limits, pingIntervalMs, hooks, testDeps) => createGrokLeg({ limits, pingIntervalMs, logger, bridge, guard, ...hooks,
      ...(testDeps?.now === undefined ? {} : { now: testDeps.now }) }),
    prepareLive: (_port, settings, sweep, groups) => prepareLiveGrok(settings, sweep, groups, deps?.io),
    restartSettings: grokRestartSettings,
    replyShuttingDown: res => replyGrokFailure(res, "relay_shutting_down"),
    ...(deps === undefined ? {} : { testDeps: deps }),
  });

/**
 * The first Kimi URL key on a loopback address. Only injected test deps can serve one:
 * the live store pairs only with the region hosts.
 */
const loopbackKimiKey = ({ baseUrl, oauthTokenUrl }: Config["providers"]["kimi"]): "baseUrl" | "oauthTokenUrl" | undefined => {
  const urls = { baseUrl, oauthTokenUrl };
  return (["baseUrl", "oauthTokenUrl"] as const).find((key) => URL.canParse(urls[key]) && isLoopbackHost(new URL(urls[key]).hostname));
};

const createTogetherProvider = (provider: Config["providers"]["together"], logger: Logger, keyReaderDeps: TogetherKeyReaderDeps,
  fetchImpl: typeof fetch = fetch): ProviderHandler => {
  const { maxEntries, maxBytes } = provider.reasoningCache;
  const cache = new ReasoningCache(maxEntries, maxBytes, true);
  // A key that the error scrub can not hold is refused with the fixed "malformed" error.
  const reader = createTogetherKeyReader({ ...keyReaderDeps, onKeyLoaded: (key) => registerExactCredential("together", key) });
  return createTogetherHandler({
    provider, logger, fetchImpl, auth: createTogetherAuth(reader),
    putReasoning: (key, text) => cache.put(key, [text]),
    getReasoning: (key) => {
      const text = cache.get(key)?.[0];
      return typeof text === "string" ? text : undefined;
    },
  });
};

const createZaiProvider = (provider: Config["providers"]["zai"], logger: Logger, auth: ReturnType<typeof createZaiAuth>,
  fetchImpl: typeof fetch = fetch): ProviderHandler => {
  const { maxEntries, maxBytes } = provider.reasoningCache;
  return createZaiHandler({
    provider, logger, fetchImpl, auth, cache: new ReasoningCache(maxEntries, maxBytes, "entry"),
  });
};

type CredentialUrl = Pick<Parameters<typeof vetCredentialUrl>[0],
  "url" | "expectedHost" | "allowOverride" | "refreshToken" | "requireHttps" | "together" | "requireDefaultHost"> & {
  readonly key: string;
  /** The block has an allowInsecureBaseUrl key, so the host error can name it. */
  readonly hostOptIn: boolean;
};

const CREDENTIAL_URLS: CredentialKindTable<readonly CredentialUrl[]> = {
  "cli-signin": () => [],
  "acp-cli": () => [],
  "oauth-file": ({ baseUrl, defaultHost, oauthTokenUrl, defaultOauthHost, allowInsecureBaseUrl, hostOptIn, requireHttps }) => [
    { url: baseUrl, expectedHost: defaultHost, key: "baseUrl", allowOverride: allowInsecureBaseUrl, hostOptIn, refreshToken: false,
      requireHttps },
    { url: oauthTokenUrl, expectedHost: defaultOauthHost, key: "oauthTokenUrl", allowOverride: allowInsecureBaseUrl, hostOptIn,
      refreshToken: true, requireHttps },
  ],
  "api-key": ({ baseUrl, defaultHost, allowInsecureBaseUrl }) => [
    { url: baseUrl, expectedHost: defaultHost, key: "baseUrl", allowOverride: allowInsecureBaseUrl, hostOptIn: true, together: true },
  ],
  "plan-key": ({ baseUrl, defaultHost }) => [
    { url: baseUrl, expectedHost: defaultHost, key: "baseUrl", allowOverride: false, hostOptIn: false,
      requireHttps: true, requireDefaultHost: true },
  ],
  removed: () => [],
  local: () => [],
};

const configRefusal = (reason: "schema" | "host", message: string) => ({ ...err(message), reason });

interface VetConfigOptions {
  readonly providerDeps?: ProviderDeps;
  readonly providerDestinations?: readonly RoutingDestination[];
  readonly providerConfigFor?: typeof providerConfigFor;
}

const vetCredentialHosts = (config: Config, logger: Logger, options: VetConfigOptions): Result<void, string> => {
  const configuredDestinations = enumerateDestinations(config);
  // The handlers use config. An injected report must not replace the checks for their URLs.
  const urlsToVet = options.providerDestinations === undefined ? configuredDestinations
    : [...configuredDestinations, ...options.providerDestinations];
  for (const destination of urlsToVet) {
    if (destination.routing === "passthrough") continue;
    const { id, credential } = destination;
    for (const { hostOptIn, requireDefaultHost, ...url } of withCredential(credential, CREDENTIAL_URLS)) {
      const path = `providers.${id}.${url.key}`;
      const events = providerEvents(id);
      let fakeZai = false;
      if (credential.kind === "plan-key") {
        const parsed = parseCredentialUrl(url.url);
        if (parsed === undefined) {
          logger.log("error", events.baseUrlHostRejected, { path });
          return err(`${path} must use the default host on port 443.`);
        }
        fakeZai = id === "zai" && zaiTransport(options.providerDeps) !== "live";
        if (!fakeZai && isLoopbackHost(parsed.hostname)) {
          logger.log("error", events.baseUrlHostRejected, { path });
          return err(`${path} points at a loopback address, which only test deps can serve. Remove the key to use the region host.`);
        }
      }
      const result = vetCredentialUrl({ ...url, path,
        ...(requireDefaultHost === undefined || fakeZai ? {} : { requireDefaultHost }),
        ...(hostOptIn ? { optInKey: `providers.${id}.allowInsecureBaseUrl` } : {}), logger, events });
      if (!result.ok) return result;
    }
  }
  // Without injected deps, buildDeps uses the live Kimi store, which never pairs with a loopback URL.
  const kimiLoopback = options.providerDeps?.kimi === undefined ? loopbackKimiKey(config.providers.kimi) : undefined;
  if (kimiLoopback !== undefined) {
    const path = `providers.kimi.${kimiLoopback}`;
    logger.log("error", providerEvents("kimi").baseUrlHostRejected, { path });
    return err(`${path} points at a loopback address, which only test deps can serve. ` +
      `Remove the key to use the ${config.providers.kimi.region} region host.`);
  }
  const anthropic = vetCredentialUrl({ url: config.anthropic.baseUrl, path: "anthropic.baseUrl", expectedHost: "api.anthropic.com",
    optInKey: "anthropic.allowInsecureBaseUrl", allowOverride: config.anthropic.allowInsecureBaseUrl, logger, events: ANTHROPIC_EVENTS });
  return anthropic.ok ? ok(undefined) : anthropic;
};

const vetRedirects = (config: Config, resolveProvider: typeof providerConfigFor = providerConfigFor) => {
  const redirects = buildRedirectTable(config, id => resolveProvider(config, id));
  return redirects.ok ? redirects : configRefusal("schema", `Invalid modelRedirects: ${redirects.error.join(", ")}`);
};

/** Run the serve-time config checks without constructing handlers or stores. */
export const vetConfig = (config: Config, logger: Logger, options: VetConfigOptions = {}):
  ReturnType<typeof ok<RedirectTable>> | ReturnType<typeof configRefusal> => {
  const hosts = vetCredentialHosts(config, logger, options);
  return hosts.ok ? vetRedirects(config, options.providerConfigFor) : configRefusal("host", hosts.error);
};

interface RoutingOptions {
  readonly fetchImpl?: typeof fetch;
  readonly liveKeyEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly providerDeps?: ProviderDeps;
  readonly providerConfigFor?: typeof providerConfigFor;
}

interface HotBuildDeps {
  readonly logger: Logger;
  readonly quota: QuotaStore;
  readonly pins: PinMap;
  readonly forwardAnthropic: AnthropicForwarder;
  readonly codex: ProviderHandler;
  readonly lifecycle: ReturnType<typeof createProviderLifecycle<ReturnType<typeof createCursorProvider>, ReturnType<typeof bindAgyProvider>, ReturnType<typeof bindDevinProvider>,
    ReturnType<typeof bindGrokProvider>>>;
  readonly keyReaders: KeyProviderTable<ApiKeyReaderDeps>;
  readonly zaiAuth: ReturnType<typeof createZaiAuth>;
  readonly kimiDeps: KimiStoreDeps;
  readonly ollamaRuntime: OllamaRuntime;
  readonly routingOptions: RoutingOptions;
}

const signInInput = (destinations: HotDeps["destinations"], id: ProviderId): string | boolean => {
  const destination = destinations.find(entry => entry.id === id);
  if (destination?.routing !== "registry" || (!destination.active && destination.credential.kind !== "local")) return false;
  return withCredential<string | boolean>(destination.credential, {
    "oauth-file": ({ authFile }) => authFile,
    removed: () => false,
    "api-key": () => true,
    "plan-key": () => true,
    "cli-signin": () => false,
    "acp-cli": () => false,
    local: () => true,
  });
};

function reuseFallback(current: HotDeps | undefined, rules: readonly PrimaryRedirect[],
  providers: HotDeps["providers"], destinations: HotDeps["destinations"],
): FallbackCoordinator | undefined {
  if (current?.fallback === undefined ||
      current.modelRedirects.rules.filter(rule => rule.kind === "primary").length !== rules.length) return undefined;
  // Only a primary-rule target can use these handlers or sign-in inputs.
  const unchanged = rules.every(rule => isDeepStrictEqual(rule, current.modelRedirects.match(rule.source)) &&
    rule.fallbacks.every(({ provider }) => providers[provider] === (provider === "together" ? current.togetherRedirect : current.providers[provider]) &&
      signInInput(destinations, provider) === signInInput(current.destinations, provider)));
  return unchanged ? current.fallback : undefined;
}

const acpOff = {
  agy: notOptedInHandler("agy", "agy", "Set `providers.agy.enabled` to `true`."),
  devin: notOptedInHandler("Devin", "devin", "Set `providers.devin.enabled` to `true`."),
  grok: localBadRequestHandler(GROK_ERRORS.route_off.text, GROK_ERRORS.route_off.headers),
};
const isAcpRoute = (id: ProviderId): id is keyof typeof acpOff => id === "agy" || id === "devin" || id === "grok";
const acpRouteReports = { agy: agyRouteReport, devin: devinRouteReport, grok: grokRouteReport };

function replyOllamaError(res: ServerResponse, code: OllamaErrorCode): void {
  const failure = renderOllamaError(code, "before_headers");
  if (failure.form === "http") {
    respondJson(res, failure.status, toAnthropicErrorBody(failure.type, failure.message), failure.headers);
  }
}

function buildHotDeps(config: Config, modelRedirects: RedirectTable, deps: HotBuildDeps, current?: HotDeps): Result<HotDeps, "deferred"> {
  const { logger, quota, pins, forwardAnthropic, codex, lifecycle, keyReaders, zaiAuth, kimiDeps, ollamaRuntime, routingOptions } = deps;
  const { together, kimi, cursor: cursorConfig, zai, ollama } = config.providers;
  const ollamaEnabled = directRequestable(config, "ollama");
  // These factories read only their provider slices. Global limits act at ingress or on the static Codex leg.
  const generation = lifecycle.replace({
    together: { config: together, deps: keyReaders.together, create: () => createTogetherProvider(together, logger, keyReaders.together, routingOptions.fetchImpl) },
    ...(directRequestable(config, "kimi") ? { kimi: { config: kimi, deps: kimiDeps, create: () => createKimiProvider(kimi, logger, kimiDeps) } } : {}),
    ...(directRequestable(config, "zai") ? { zai: { config: zai, deps: zaiAuth,
      create: () => createZaiProvider(zai, logger, zaiAuth, routingOptions.providerDeps?.zai?.fetch) } } : {}),
  }, directRequestable(config, "cursor"), directRequestable(config, "agy"),
  { enabled: ollamaEnabled, startTimeoutMs: ollama.startTimeoutMs }, directRequestable(config, "devin"),
  directRequestable(config, "grok"));
  if (!generation.ok) return generation;

  const destinations = enumerateDestinations(config, routingOptions.providerConfigFor);
  // Each snapshot closes over its own routing table.
  const {
    table, rejectedAliases, shadowedAliases, danglingAliases, ambiguousFamilies, reservedNameEntries, unknownReasoningEfforts,
  } = buildRoutingTable(MODEL_REGISTRY, aliasesByProvider(config), { cursorFamilies: true });

  for (const alias of config.rejectedProjectAliases ?? []) {
    logger.log("warn", "alias_rejected", { model: `${alias} (${PROJECT_ALIAS_REJECTED})`, provider: "codex" });
  }
  for (const { alias, target } of rejectedAliases) {
    logger.log("warn", "alias_rejected", { model: `${alias} -> ${target}` });
  }
  for (const { alias, target, provider, reason } of shadowedAliases) {
    logger.log("warn", "alias_shadowed", { model: `${alias} -> ${target} (${aliasShadowDetail[reason]})`, provider });
  }
  for (const { alias, target } of danglingAliases) {
    logger.log("warn", "alias_dangling_target", { model: `${alias} -> ${target} (target not in registry; forward-compat routing active)` });
  }
  for (const { family, providers } of ambiguousFamilies) {
    logger.log("warn", "ambiguous_family", { model: `${family} (${providers.join(", ")})` });
  }
  for (const id of reservedNameEntries) {
    logger.log("warn", "registry_entry_uses_reserved_name", { model: id });
  }
  // Same reason as the loops above: a registry entry declaring an effort the backend never
  // accepts silently stops accepting an effort it should, and every request-level warning
  // names the request rather than the registry line that caused it.
  for (const { id, efforts } of unknownReasoningEfforts) {
    logger.log("warn", "registry_entry_unknown_effort", { model: `${id} (${efforts.join(", ")})` });
  }

  for (const rule of modelRedirects.rules) {
    if (rule.kind === "dead") {
      logger.log("warn", "model_redirect_dead", { model: rule.source });
      continue;
    }
    const triggers = nonDefaultTriggers(rule.kind === "primary" ? rule.triggers : undefined);
    for (const target of redirectTargets(rule)) {
      if (target.ollamaOff) logger.log("warn", "model_redirect_ollama_off", { model: target.marker });
      if (target.metered) {
        logger.log("warn", "model_redirect_metered", {
          model: target.marker,
          ...(triggers === undefined ? {} : { triggers }),
        });
      }
    }
  }
  for (const model of modelRedirects.uncatalogued) logger.log("warn", "model_redirect_source_not_catalog", { model });
  const hint = config.hints?.notEnabled;
  const cursorNotOptedInHandler = notOptedInHandler("Cursor", "cursor", hint);
  const cursor = lifecycle.cursor;
  const { allowPaidModels, maxRunOutputTokens } = cursorConfig;
  let cursorHandler: ProviderHandler = cursorNotOptedInHandler;
  if (directRequestable(config, "cursor") && cursor !== undefined) {
    cursorHandler = current !== undefined && isDeepStrictEqual(current.config.providers.cursor, cursorConfig)
      ? current.providers.cursor : cursor.viewFor(cursorConfig, { allowPaidModels, maxRunOutputTokens });
  }
  const acpHandler = <K extends keyof typeof acpOff>(id: K,
    slot: { viewFor: (settings: Config["providers"][K], pingIntervalMs: number) => ProviderHandler } | undefined): ProviderHandler => {
    if (!directRequestable(config, id) || slot === undefined) return acpOff[id];
    return current !== undefined && isDeepStrictEqual(current.config.providers[id], config.providers[id])
      ? current.providers[id] : slot.viewFor(config.providers[id], config.limits.pingIntervalMs);
  };
  const hot = generation.value.providers;
  const ollamaOff = notOptedInHandler("Ollama", "ollama", hint);
  const ollamaGeneration = generation.value.ollama;
  const ollamaHandler = ollamaEnabled && ollamaGeneration !== undefined ? createOllamaHandler({
    provider: ollama, bodyWindow: config.limits.maxBufferedBodyBytes, logger,
    binding: { runtime: ollamaRuntime, generation: ollamaGeneration, clock: ollamaRuntime.clock },
  }) : ollamaOff;
  const togetherOff = notOptedInHandler("Together", "together", hint);
  const zaiOff = notOptedInHandler(ZAI_DISPLAY_NAME, "zai", ZAI_OPT_IN_HINT);
  const providers = {
    codex,
    together: directRequestable(config, "together") ? hot.together : togetherOff,
    // A local off reply makes no credential, file or network call.
    kimi: hot.kimi ?? notOptedInHandler("Kimi", "kimi", hint),
    gemini: removedRouteHandler,
    cursor: cursorHandler,
    zai: hot.zai ?? zaiOff,
    agy: acpHandler("agy", lifecycle.agy),
    ollama: ollamaHandler,
    devin: acpHandler("devin", lifecycle.devin),
    grok: acpHandler("grok", lifecycle.grok),
  } satisfies HotDeps["providers"];
  const signedIn = (id: ProviderId): boolean => {
    const input = signInInput(destinations, id);
    return typeof input === "string" ? existsSync(input) : input;
  };

  const primaryRules = modelRedirects.rules.filter(rule => rule.kind === "primary");
  // A metered redirect opts in only for that rule. Direct requests still need the block.
  const redirectProviders = { ...providers, together: hot.together };
  const fallback = primaryRules.length === 0 ? undefined : reuseFallback(current, primaryRules, redirectProviders, destinations) ??
    createFallbackCoordinator({ quota, clock: quota.clock, pins, logger, forwardAnthropic, providers: redirectProviders, signedIn });

  const resolve: HotDeps["resolve"] = name => resolveModelFromTable(table, name);
  return ok({
    config,
    destinations,
    providers,
    authFallbacks: buildAuthFallbackTable(config, resolve, id => {
      if (!directRequestable(config, id) || !authFallbackSourceAllowed(config, id)) return false;
      if (id !== "codex" && PROVIDER_ADMISSION[id] === "auto") return true;
      return destinations.some(destination => destination.id === id && destination.active);
    }, logger),
    acquireProviders: generation.value.acquire,
    replyCursorNotOptedIn: cursorNotOptedInHandler.reply,
    replyZaiNotOptedIn: zaiOff.reply,
    replyOllamaNotOptedIn: ollamaOff.reply,
    togetherRedirect: hot.together,
    ollamaHealth: () => ({ enabled: ollamaRuntime.enabled, ...ollamaRuntime.snapshotState() }),
    ...(fallback === undefined ? {} : { fallback }),
    resolve,
    closedQualifier: name => closedQualifierOf(table, name),
    modelRedirects,
    selectBufferedModel: createBufferedModelSelector(modelRedirects),
  });
}

function restartSettings({ configVersion, accessProfiles, routes, logLevel, anthropic, providers, limits }: Config) {
  const { aliases: _aliases, ...codex } = providers.codex;
  return {
    ...(configVersion === undefined ? {} : { configVersion }),
    ...(accessProfiles === undefined ? {} : { accessProfiles }),
    ...(routes === undefined ? {} : { routes }),
    logLevel, anthropic, codex, ollamaAddress: providers.ollama.address, pingIntervalMs: limits.pingIntervalMs,
  };
}

function cursorRestartSettings(cursor: CursorProviderConfig) {
  const { binaryPath, requestTimeoutMs, streamIdleTimeoutMs, maxConversationTokens, toolCallWindowMs,
    maxConversations, conversationIdleMs, maxConcurrentRuns } = cursor;
  return { ...(binaryPath === undefined ? {} : { binaryPath }), requestTimeoutMs, streamIdleTimeoutMs,
    maxConversationTokens, toolCallWindowMs, maxConversations, conversationIdleMs, maxConcurrentRuns };
}

type CursorRestartSettings = ReturnType<typeof cursorRestartSettings>;
type AgyRestartSettings = Omit<Config["providers"]["agy"], "optedIn" | "enabled">;

function agyRestartSettings({ optedIn: _optedIn, enabled: _enabled, ...settings }: Config["providers"]["agy"]): AgyRestartSettings {
  return settings;
}

function devinRestartSettings({ optedIn: _optedIn, enabled: _enabled, aliases: _aliases, termsNotice: _terms,
  ...settings }: Config["providers"]["devin"]) { return settings; }

function grokRestartSettings({ optedIn: _optedIn, enabled: _enabled, ...settings }: Config["providers"]["grok"]) { return settings; }

type StartedSettings = { readonly cursor: CursorRestartSettings | undefined; readonly agy: AgyRestartSettings | undefined;
  readonly devin: ReturnType<typeof devinRestartSettings> | undefined;
  readonly grok: ReturnType<typeof grokRestartSettings> | undefined };

function effectiveConfig(start: Config, candidate: Config, started: StartedSettings): Config {
  const { codex, ollamaAddress, pingIntervalMs, ...kept } = restartSettings(start);
  const { optedIn, enabled, aliases, allowPaidModels, maxRunOutputTokens } = candidate.providers.cursor;
  const { devin, grok } = candidate.providers;
  const { configVersion: _version, accessProfiles: _profiles, routes: _routes, ...hot } = candidate;
  return {
    ...hot,
    ...kept,
    port: start.port,
    limits: { ...candidate.limits, pingIntervalMs },
    providers: {
      ...candidate.providers,
      codex: { ...codex, aliases: candidate.providers.codex.aliases },
      cursor: providerState("cursor", candidate.providers.cursor).requestable && started.cursor !== undefined
        ? { ...started.cursor, optedIn, ...(enabled === undefined ? {} : { enabled }), aliases, allowPaidModels, maxRunOutputTokens }
        : candidate.providers.cursor,
      agy: providerState("agy", candidate.providers.agy).requestable && started.agy !== undefined
        ? { ...started.agy, optedIn: candidate.providers.agy.optedIn,
          ...(candidate.providers.agy.enabled === undefined ? {} : { enabled: candidate.providers.agy.enabled }) }
        : candidate.providers.agy,
      devin: directRequestable(candidate, "devin") && started.devin !== undefined
        ? { ...started.devin, optedIn: devin.optedIn, aliases: devin.aliases,
          ...(devin.enabled === undefined ? {} : { enabled: devin.enabled }) }
        : devin,
      grok: directRequestable(candidate, "grok") && started.grok !== undefined
        ? { ...started.grok, optedIn: grok.optedIn, ...(grok.enabled === undefined ? {} : { enabled: grok.enabled }) }
        : grok,
      ollama: { ...candidate.providers.ollama, address: ollamaAddress },
    },
  };
}

function restartRequired(start: Config, candidate: Config, previousFile: Config, started: StartedSettings): boolean {
  return candidate.port !== previousFile.port ||
    !isDeepStrictEqual(restartSettings(candidate), restartSettings(start)) ||
    (providerState("cursor", candidate.providers.cursor).requestable && started.cursor !== undefined &&
      !isDeepStrictEqual(cursorRestartSettings(candidate.providers.cursor), started.cursor)) ||
    (providerState("agy", candidate.providers.agy).requestable && started.agy !== undefined &&
      !isDeepStrictEqual(agyRestartSettings(candidate.providers.agy), started.agy)) ||
    (directRequestable(candidate, "devin") && started.devin !== undefined &&
      !isDeepStrictEqual(devinRestartSettings(candidate.providers.devin), started.devin)) ||
    (directRequestable(candidate, "grok") && started.grok !== undefined &&
      !isDeepStrictEqual(grokRestartSettings(candidate.providers.grok), started.grok));
}

/** Vet config before the server wires its production dependencies. */
export const buildDeps = (config: Config, logger: Logger = createConsoleLogger(config.logLevel),
  routingOptions: RoutingOptions = {},
): Result<ServerDeps, string> => {
  const vetOptions = (raw: Config): VetConfigOptions => routingOptions.providerConfigFor === undefined ? routingOptions : {
    ...routingOptions, providerDestinations: enumerateDestinations(raw, routingOptions.providerConfigFor),
  };
  const redirects = vetConfig(config, logger, vetOptions(config));
  if (!redirects.ok) return err(redirects.error);
  const resolveClaude = claudeResolver(config.claudeAliases);
  if (resolveClaude.rejectedAliases.length) return err(`Invalid Claude aliases: ${resolveClaude.rejectedAliases.join(", ")}`);

  const live = liveApiKeyReaderDeps(routingOptions.liveKeyEnv);
  const zai = routingOptions.providerDeps?.zai;
  const keyReaders = {
    together: routingOptions.providerDeps?.together ?? live.together,
    zai: zai === undefined ? live.zai : zai.transport === "live" ? zai.reader : fakeZaiReader(zai.keyEnv),
  } satisfies KeyProviderTable<ApiKeyReaderDeps>;
  const codexFetch = routingOptions.providerDeps?.codex?.fetch;
  const codexAuth = createCodexAuth(config, logger, codexFetch);
  const quota = new QuotaStore();
  const sharedRouting = new SharedRouting(config, logger, quota.clock, routingOptions.fetchImpl, undefined, quota);
  const forwardAnthropic = createAnthropicForwarder({
    baseUrl: config.anthropic.baseUrl,
    connectTimeoutMs: config.anthropic.connectTimeoutMs,
    maxUpstreamSockets: config.anthropic.maxUpstreamSockets,
    logger,
  });
  const ollamaAddress = formatOllamaAddress(config.providers.ollama.address);
  const ollamaFactory = routingOptions.providerDeps?.ollama;
  const ollamaRuntime = ollamaFactory === undefined
    ? createOllamaRuntime(ollamaAddress, liveOllamaDeps()) : ollamaFactory(ollamaAddress);
  if (!ollamaRuntime.ok) return err("Invalid Ollama address");
  const agyMcp = createAgyMcp();
  const devinMcp = createDevinBridge();
  const grokMcp = createGrokBridge();
  const grokGuard = createGrokGuard({ logger });
  const lifecycle = createProviderLifecycle(
    (ownedPort, sweep) => createCursorProvider(ownedPort, sweep, logger, routingOptions.providerDeps?.cursor),
    (ownedPort, sweep) => bindAgyProvider(ownedPort, sweep, logger, agyMcp, routingOptions.providerDeps?.agy),
    ollamaRuntime.value,
    (ownedPort, sweep) => bindDevinProvider(ownedPort, sweep, logger, devinMcp, routingOptions.providerDeps?.devin),
    (ownedPort, sweep) => bindGrokProvider(ownedPort, sweep, logger, grokMcp, grokGuard, routingOptions.providerDeps?.grok),
  );
  const pins = new PinMap(quota.clock);
  // Keep the static plan key for the process lifetime, not the lifetime of a route snapshot.
  const zaiAuth = createZaiAuth(createApiKeyReader(ZAI_KEY_SPEC, {
    ...keyReaders.zai, onKeyLoaded: key => registerExactCredential("zai", key),
  }));
  const hotBuild = { logger, quota, pins, forwardAnthropic, routingOptions, keyReaders, lifecycle, zaiAuth,
    kimiDeps: routingOptions.providerDeps?.kimi ?? liveKimiStoreDeps(), ollamaRuntime: ollamaRuntime.value,
    codex: createCodexProvider(config, logger, codexAuth, codexFetch) };
  const initial = buildHotDeps(config, redirects.value, hotBuild);
  if (!initial.ok) return err("Cannot build initial providers");
  const initialSnapshot = initial.value;
  pins.publishBindings(initialSnapshot.modelRedirects);
  let stopping = false;
  const reloadBuilder = (startFile: Config): ServerDeps["buildReloadSnapshot"] => ({ config: raw }, previousFile, current) => {
    if (stopping) return err("deferred");
    if (!vetCredentialHosts(raw, noopLogger, vetOptions(raw)).ok) return err("host");
    const started = { cursor: lifecycle.cursor?.restartOnly, agy: lifecycle.agy?.restartOnly, devin: lifecycle.devin?.restartOnly,
      grok: lifecycle.grok?.restartOnly };
    const effective = effectiveConfig(config, raw, started);
    // The overlay must neither hide a file conflict nor introduce a live one.
    if (explicitAliasConflicts(raw).length > 0 || routingNameCollisions(effective).length > 0 ||
        authFallbackSourceErrors(effective).length > 0) return err("schema");
    const table = vetRedirects(effective, routingOptions.providerConfigFor);
    if (!table.ok) return err("schema");
    const snapshot = buildHotDeps(effective, table.value, hotBuild, current);
    if (!snapshot.ok) return snapshot;
    // Report host warnings for the settings that take effect, not for the file candidate.
    vetCredentialHosts(effective, logger, vetOptions(effective));
    if (restartRequired(startFile, raw, previousFile.config, started)) logger.log("info", "config_restart_required");
    // The reload gate publishes this snapshot in the same synchronous call.
    pins.publishBindings(snapshot.value.modelRedirects);
    return snapshot;
  };

  return ok({
    ...initialSnapshot,
    initialSnapshot,
    buildReloadSnapshot: reloadBuilder(config),
    watchConfig(prepared, clock = systemClock) {
      // Compare the files, not the verbosity flag that sets the logger level.
      const check = prepared.watch({ initialSnapshot, build: reloadBuilder(prepared.initial.config), clock, logger });
      let current = initialSnapshot;
      return () => stopping ? current : (current = check());
    },
    logger,
    agyMcp,
    devinMcp,
    grokMcp,
    grokGuard,
    sharedRouting,
    forwardAnthropic,
    recordBoundPort: lifecycle.recordBoundPort,
    disableCursorSweep: lifecycle.disableSweep,
    activateOllama: lifecycle.activateOllama,
    shutdownProviders() {
      stopping = true;
      const drain = lifecycle.shutdown();
      agyMcp.close();
      devinMcp.close();
      grokMcp.close();
      grokGuard.close();
      return drain;
    },
    keyEnvs: mapKeyProviders(id => keyReaders[id].env),
  });
};

/** Start every provider close before the HTTP listener drains. */
export const closeProviders = (providers: ServerDeps["providers"]): Promise<void> =>
  waitForProviderCloses(Object.values(providers).map(async (provider) => provider.close?.()));

/**
 * Listen on `port`/`host` and return a Result rather than throwing.
 * Attaches the error listener before calling listen() so EADDRINUSE is captured cleanly.
 */
export const listenServer = (
  server: NetServer,
  ...target: [port: number, host: string] | [handle: NetServer]
): Promise<Result<void, { code: string; message: string }>> =>
  new Promise((resolve) => {
    const onErr = (e: NodeJS.ErrnoException): void => {
      server.removeListener("listening", onListen);
      server.removeListener("error", onErr);
      resolve(err({ code: e.code ?? "UNKNOWN", message: e.message }));
    };
    const onListen = (): void => {
      server.removeListener("error", onErr);
      resolve(ok(undefined));
    };
    server.once("error", onErr);
    server.once("listening", onListen);
    try {
      if (target.length === 1) server.listen(target[0]);
      else server.listen(...target);
    } catch (error) {
      onErr(error instanceof Error ? error : new Error("Cannot listen"));
    }
  });

const PRIMARY_STATE: Readonly<Record<Readiness, PrimaryRedirectState>> = {
  unknown: "ready",
  available: "ready",
  exhausted: "cooldown",
  "eligible-for-retry": "retry",
  probing: "probing",
};

/**
 * Build the health response body for a given config.
 * Dynamic: includes per-destination status (configured + model count).
 * Never includes credentials, tokens, or secrets — only structural metadata. [compliance]
 *
 * Uses enumerateDestinations so the topology (Anthropic passthrough + registry
 * providers) is the single source of truth shared with models --json.  (ARCH-04)
 */
const buildHealthBody = (
  destinations: readonly RoutingDestination[], keyEnvs: ServerDeps["keyEnvs"], identity: ServerDeps["identity"],
  modelRedirects: RedirectTable, quota: QuotaStore | undefined, inFlight: number, ollama: ReturnType<HotDeps["ollamaHealth"]>,
): string =>
  JSON.stringify({
    name: SUBSWITCH_NAME,
    version: SUBSWITCH_VERSION,
    inFlight,
    handover: 1,
    ollama,
    modelRedirects: modelRedirects.rules.length > 0
      ? redirectSummary(modelRedirects, source => PRIMARY_STATE[quota?.readiness(passthroughScope(source)) ?? "unknown"])
      : undefined,
    providers: destinations.map((d) => {
      if (d.routing === "passthrough") {
        // Anthropic is always reachable — no auth file, no model list. (applies ADR-002)
        return { id: d.id, configured: true, modelCount: 0 };
      }
      if (isRemovedProvider(d.id)) return { id: d.id, configured: false, modelCount: 0, state: "removed" };
      const { id, credential } = d;
      const modelCount = routableModelCount(MODEL_REGISTRY, id);
      const keyProvider = credentialKeyProvider(id, credential);
      if (!keyProvider.ok) return { id, configured: false, keySource: null, modelCount };
      if (isAcpRoute(id)) {
        return { id, configured: d.active, ...acpRouteReports[id](d.requestable) };
      }
      // A provider without its block is not configured, and health does not stat its file.
      if (!d.active) return { id, configured: false, modelCount };
      const apiKeyStatus = (): { configured: boolean; keySource: "env" | null } => {
        const row = keyProvider.value;
        const configured = row !== undefined && apiKeyEnvPresence(keyEnvs[row.id], row.spec) === "present";
        return { configured, keySource: configured ? "env" : null };
      };
      const status = withCredential<{ configured: boolean; keySource?: "env" | null }>(credential, {
        "oauth-file": ({ authFile }) => ({ configured: existsSync(authFile) }),
        removed: () => ({ configured: false }),
        "cli-signin": () => ({ configured: true }),
        "acp-cli": () => ({ configured: false }),
        local: () => ({ configured: false }),
        "api-key": apiKeyStatus,
        "plan-key": apiKeyStatus,
      });
      return { id, ...status, modelCount };
    }),
    ...(identity === undefined ? {} : { pid: identity.pid, nonce: identity.nonce }),
  });

/**
 * Local error type for readBodyForRouting.  The only failure is `client_disconnected`.
 * An over-window body is a successful (ok) result: it is a routing outcome, not a
 * failure.  The 413 for translated-route over-window bodies is emitted in the dispatch
 * switch, not here, keeping readBodyForRouting protocol-agnostic.
 *
 * Deliberately excluded from ProxyError so proxyErrorToAnthropic can never
 * accidentally be called with it.  The compiler enforces this: any future code path
 * that tries to pass an IngestError into proxyErrorToAnthropic will fail to type-check.
 */
type IngestError = { readonly kind: "client_disconnected"; readonly message: string };

/**
 * What readBodyForRouting hands back on success.
 *
 * "complete" — `body` holds the full request within the routing window.
 *
 * "over_window" — The body or Content-Length exceeds the window.
 * `prefix` holds the bytes read so far. The rest stays on `req`.
 * `routingPrefixBytes` marks the original sniff span for non-Ollama routes.
 */
type IngestedBody =
  | { readonly kind: "complete"; readonly body: Buffer }
  | { readonly kind: "over_window"; readonly prefix: Buffer; readonly routingPrefixBytes: number };

/**
 * Keep an over-window body out of the JSON parser. Preserve each consumed chunk
 * for passthrough. If the model is unread, keep up to `guardBytes` to classify it.
 * Outside that guard, use the original routing limit and pause at its first crossing.
 */
const readBodyForRouting = (req: IncomingMessage, windowBytes: number, guardBytes: number): Promise<Result<IngestedBody, IngestError>> =>
  new Promise((resolve) => {
    const declared = Number(req.headers["content-length"]);
    const declaredOverflow = Number.isInteger(declared) && declared > windowBytes;
    const routingLimit = declaredOverflow ? Math.min(MODEL_SNIFF_BYTES, windowBytes) : windowBytes;

    const chunks: Buffer[] = [];
    let total = 0;
    let routingPrefixBytes: number | undefined;
    let settled = false;
    const settle = (result: Result<IngestedBody, IngestError>): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      // Push the chunk FIRST — every byte must be kept for forwarding.
      chunks.push(chunk);
      total += chunk.length;
      if (total > routingLimit || (declaredOverflow && guardBytes > 0 && total >= guardBytes)) {
        const firstCrossing = routingPrefixBytes === undefined;
        routingPrefixBytes ??= total;
        // A read model does not need the literal guard. Dispatch it without more input.
        if (total < guardBytes && (!firstCrossing || sniffLeadingModel(Buffer.concat(chunks, total)) === undefined)) return;
        // Pause and detach in the same tick. Drain or pipe owns the rest of the upload.
        req.pause();
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onError);
        onEnd();
      }
    };
    const onEnd = (): void => {
      if (settled) return;
      const bytes = Buffer.concat(chunks, total);
      chunks.length = 0;
      settle(ok(routingPrefixBytes === undefined
        ? { kind: "complete", body: bytes }
        : { kind: "over_window", prefix: bytes, routingPrefixBytes }));
    };
    const onError = (): void =>
      settle(err({ kind: "client_disconnected", message: "client aborted while sending body" }));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });

/**
 * Peek the model name from an already-parsed JSON value.
 *
 * Separated from the JSON.parse call so the body is parsed exactly once (P4).
 * Returns undefined when `parsed` is not an object with a string `model` field.
 */
const peekModel = (parsed: unknown): string | undefined => {
  const result = ModelPeekSchema.safeParse(parsed);
  return result.success ? result.data.model : undefined;
};

/**
 * Base headers for every response the relay generates itself (as opposed to
 * responses proxied verbatim from an upstream).  The synthesized marker is
 * included here so callers cannot forget it and future synthesized response
 * sites are correct by default.
 */
const synthesizedHeaders = (): Record<string, string> => ({
  "content-type": "application/json",
  [SYNTHESIZED_HEADER]: SYNTHESIZED_MARKER,
});

function closeHeaders(headers: OutgoingHttpHeaders | OutgoingHttpHeader[] | undefined): OutgoingHttpHeaders | OutgoingHttpHeader[] {
  if (!Array.isArray(headers)) {
    return { ...Object.fromEntries(Object.entries(headers ?? {}).filter(([key]) => key.toLowerCase() !== "connection")), connection: "close" };
  }
  const result: OutgoingHttpHeader[] = [];
  for (let i = 0; i + 1 < headers.length; i += 2) {
    const key = headers[i];
    const value = headers[i + 1];
    if (key !== undefined && value !== undefined && String(key).toLowerCase() !== "connection") result.push(key, value);
  }
  return [...result, "connection", "close"];
}

class SubswitchServer extends http.Server {
  private readonly sockets = new Set<Socket>();

  constructor(readonly closeUpstreamConnections: () => void, handler: http.RequestListener,
    private readonly admission = { draining: false }) {
    super({ maxHeaderSize: SERVER_TUNING.maxHeaderSize, ServerResponse: class <Request extends IncomingMessage> extends http.ServerResponse<Request> {
      override writeHead(status: number, reason?: string | OutgoingHttpHeaders | OutgoingHttpHeader[],
        headers?: OutgoingHttpHeaders | OutgoingHttpHeader[]): this {
        if (admission.draining) {
          this.shouldKeepAlive = false;
          this.removeHeader("connection");
          return typeof reason === "string" ? super.writeHead(status, reason, closeHeaders(headers)) :
            super.writeHead(status, closeHeaders(reason ?? headers));
        }
        return typeof reason === "string" ? super.writeHead(status, reason, headers) : super.writeHead(status, reason ?? headers);
      }
    } }, handler);
    this.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => { this.sockets.delete(socket); });
    });
  }

  /** Close this process's listener, not its existing HTTP or upgraded connections. Call once. */
  stopAccepting(drained: () => void): void {
    this.admission.draining = true;
    NetServer.prototype.close.call(this, drained);
  }

  connectionCount(): number { return this.sockets.size; }
  destroyConnections(): void { for (const socket of this.sockets) socket.destroy(); }

  override close(callback?: (error?: Error) => void): this {
    this.closeUpstreamConnections();
    return super.close(callback);
  }
}

export const createProxyServer = (deps: ServerDeps, getSnapshot?: () => HotDeps): SubswitchServer => {
  const { logger } = deps;
  const agyMcp = deps.agyMcp ?? createAgyMcp();
  const devinMcp = deps.devinMcp ?? createDevinBridge();
  const grokMcp = deps.grokMcp ?? createGrokBridge();
  const grokGuard = deps.grokGuard ?? createGrokGuard({ logger });
  let inFlight = 0;

  const server = new SubswitchServer(() => {
    void deps.shutdownProviders();
    agyMcp.close();
    devinMcp.close();
    grokMcp.close();
    grokGuard.close();
    deps.sharedRouting?.close();
    deps.forwardAnthropic.close?.();
  }, (req, res) => {
    const startedAt = Date.now();
    deps.sharedRouting?.stripPrefix(req);
    const path = req.url ?? "/";
    const pathname = path.split("?")[0] ?? path;
    const isRemovedCodex = isRemovedCodexPath(path);
    const bridge = pathname === AGY_MCP_PATH ? { handler: agyMcp, route: "agy_mcp" }
      : pathname === DEVIN_MCP_PATH ? { handler: devinMcp, route: "devin_mcp" }
      : pathname === GROK_MCP_PATH ? { handler: grokMcp, route: "grok_mcp" }
      : pathname === GROK_GUARD_PATH ? { handler: grokGuard, route: "grok_guard" } : undefined;
    let logPath = pathname;
    if (bridge !== undefined) logPath = pathname;
    else if (pathname.startsWith("/__subswitch/actions")) logPath = "/__subswitch/actions";
    else if (isRemovedCodex) logPath = "/codex";
    let model: string | undefined;
    let entry: number | undefined;
    let redirect: string | undefined;
    let attemptOrder: number | undefined;
    let fallbackTo: string | undefined;
    let route = "anthropic";
    let bodyMode: "buffered" | "streamed" | undefined;
    const counted = !pathname.startsWith("/__subswitch/");
    if (counted) inFlight++;

    res.once("close", () => {
      if (counted) inFlight--;
      // One record per request, and only one of the two shapes.  When no response
      // ever reached the client there is no status to report: `res.statusCode` is
      // Node's 200 initialiser, so `request_complete status=200` would render a
      // client that vanished mid-upload identically to a served request.
      if (!res.headersSent) {
        logger.log("info", "client_disconnected", {
          path: logPath,
          route,
          ...(model !== undefined ? { model } : {}),
          ...(entry !== undefined ? { entry } : {}),
          ...(redirect !== undefined ? { redirect } : {}),
          ...(attemptOrder !== undefined ? { attemptOrder } : {}),
          ...(fallbackTo !== undefined ? { fallbackTo } : {}),
          latencyMs: Date.now() - startedAt,
        });
        return;
      }
      logger.log("info", "request_complete", {
        path: logPath,
        route,
        ...(model !== undefined ? { model } : {}),
        ...(entry !== undefined ? { entry } : {}),
        ...(redirect !== undefined ? { redirect } : {}),
        ...(attemptOrder !== undefined ? { attemptOrder } : {}),
        ...(fallbackTo !== undefined ? { fallbackTo } : {}),
        ...(bodyMode !== undefined ? { bodyMode } : {}),
        status: res.statusCode,
        latencyMs: Date.now() - startedAt,
      });
    });

    const dispatch = async (): Promise<void> => {
      // Loopback Host/Origin gate — first, for every path and every method.
      //
      // The relay binds 127.0.0.1 and requires no authentication, so reachability is
      // its only access control, and DNS rebinding defeats reachability: a page on
      // http://evil.test:4141 that resolves to 127.0.0.1 is same-origin with the relay
      // in the browser's eyes and can read the response — including Codex output paid
      // for with the operator's OAuth material.  The Host header is the one thing that
      // page cannot change, so it is what the gate reads (hostGateVerdict, inbound-policy.ts).
      //
      // Placed above the /__subswitch/* branch deliberately: those endpoints are
      // relay-owned, disclose its topology, and are exactly as reachable from a
      // rebound page as /v1/messages is.  Placed above readBodyForRouting so a rejected
      // upload is never accumulated.
      const gate = hostGateVerdict(req.headers);
      if (gate.kind === "reject") {
        route = "host_rejected";
        // The rejected value is sanitised and capped by hostGateVerdict; the body
        // carries a fixed message and never echoes it back to the caller.
        logger.log("warn", "host_rejected", { path: logPath, errorCode: bridge !== undefined ? gate.reason : `${gate.reason} ${gate.observed}`, status: 403 });
        // 403/permission_error: a status and type the origin itself emits (applies
        // ADR-010 — a Host naming a domain this relay does not serve is a request the
        // origin would never have received), rendered through the error chokepoint
        // (applies ADR-008).
        res.writeHead(403, synthesizedHeaders());
        res.end(isRemovedCodex ? openaiErrorBody(gate.message, "subswitch_host_rejected") :
          toAnthropicErrorBody("permission_error", gate.message));
        // The upload may still be in flight.  Same reasoning as the 413 below:
        // destroying the socket here makes the kernel send RST and the client may
        // discard the 403 it was just sent.
        drainRejectedUpload(req);
        return;
      }

      if (res.destroyed) return;
      if (isRemovedCodex) {
        route = "codex_removed";
        res.writeHead(400, synthesizedHeaders());
        res.end(codexRemovalBody(deps.codexRepairResults?.()));
        drainRejectedUpload(req);
        return;
      }
      // This local bridge does not take a lease on a provider snapshot.
      if (bridge !== undefined) {
        route = bridge.route;
        await bridge.handler.handle(req, res);
        return;
      }
      const snapshot: HotDeps = getSnapshot === undefined ? deps : getSnapshot();
      res.once("close", snapshot.acquireProviders());
      const { config } = snapshot;

      deps.sharedRouting?.admitHttp(req, res, "claude-code");
      if (pathname.startsWith("/__subswitch/actions") && deps.sharedRouting) {
        await deps.sharedRouting.control(req, res); route = "action_control"; return;
      }

      // /__subswitch/* namespace: handled locally, never forwarded upstream.
      if (pathname.startsWith("/__subswitch/")) {
        if (req.method === "GET" && pathname === "/__subswitch/health") {
          if (deps.healthReady?.() === false) { res.destroy(); return; }
          res.writeHead(200, synthesizedHeaders());
          res.end(buildHealthBody(snapshot.destinations, deps.keyEnvs, deps.identity,
            snapshot.modelRedirects, deps.sharedRouting?.quota, inFlight, snapshot.ollamaHealth()));
          return;
        }
        res.writeHead(404, synthesizedHeaders());
        // toAnthropicErrorBody shapes the 404 identically to every other synthesized error,
        // preventing path reflection and credential leakage (ADR-008, chokepoint pattern).
        // Do NOT echo the requested path: path reflection is a log-injection / reflection
        // surface — use a fixed message only.
        res.end(toAnthropicErrorBody("not_found_error", "not found"));
        return;
      }

      // Inspect only POST /v1/messages* bodies to select a route.
      // Read the full body within the buffer limit, or keep a prefix above that limit.
      // The Anthropic route uses those bytes for passthrough.
      if (req.method !== "POST" || !pathname.startsWith("/v1/messages")) {
        deps.forwardAnthropic(req, res);
        return;
      }

      const supportsOllama = pathname === "/v1/messages" || pathname === "/v1/messages/count_tokens";
      const ingest = await readBodyForRouting(req, config.limits.maxBufferedBodyBytes, MODEL_SNIFF_BYTES);
      if (!ingest.ok) {
        switch (ingest.error.kind) {
          case "client_disconnected":
            // The client is gone before the upload finished, so no response can reach
            // it and nothing is written to `res`.  `res` has already emitted "close" by
            // the time this runs (measured on Node 22.22: `res` "close" precedes `req`
            // "error"), and the close handler above has recorded the disconnect.
            return;

          default: {
            // Exhaustive check — a new IngestError variant is a compile error here
            // rather than a request that returns nothing and is logged as a success.
            const _exhaustive: never = ingest.error.kind;
            void _exhaustive;
            return;
          }
        }
      }

      // Parse the body JSON once (complete path only). The parsed value is passed to
      // the provider handler so it never needs to call JSON.parse again (P4 contract).
      // On a parse failure, the local literal guard and closed qualifiers can refuse.
      // Otherwise Anthropic returns its own error.
      const document = ingest.value.kind === "complete" ? ParsedJsonBody.parse(ingest.value.body) : undefined;
      const parsedBody = document?.value ?? null;
      let requestedModel: string | undefined;
      let forwardBody: ForwardedBody;

      if (ingest.value.kind === "complete") {
        requestedModel = peekModel(parsedBody);
        model = requestedModel;
        forwardBody = { kind: "complete", bytes: ingest.value.body };
        bodyMode = "buffered";
      } else {
        const sniffed = sniffLeadingModel(ingest.value.prefix);
        // The extra prefix bytes can identify Ollama, not change another route.
        if (sniffed !== undefined && (sniffed.end <= ingest.value.routingPrefixBytes || ollamaModelNameKind(sniffed.name) !== undefined)) {
          model = sniffed.name;
        }
        forwardBody = { kind: "prefix", bytes: ingest.value.prefix };
        bodyMode = "streamed";
      }

      if (!supportsOllama && (ollamaModelNameKind(model) !== undefined ||
          (forwardBody.kind === "prefix" && hasOllamaModelField(forwardBody.bytes)))) {
        model = undefined;
        route = "ollama:unsupported_path";
        replyOllamaError(res, "unsupported_path");
        if (!req.readableEnded) drainRejectedUpload(req);
        return;
      }

      // Named redirects can select an earlier field to refuse a duplicate. Keep the
      // request name separate from that selection for the auth fallback lookup.
      if (forwardBody.kind === "complete" && parsedBody !== null && ollamaModelNameKind(requestedModel) !== "near_miss") {
        model = snapshot.selectBufferedModel(forwardBody.bytes, requestedModel);
      }

      if (supportsOllama && model === undefined && hasOllamaModelLiteral(forwardBody.bytes)) {
        route = "ollama:unread_model";
        logger.log("warn", OLLAMA_ERRORS.unread_model.event);
        replyOllamaError(res, "unread_model");
        if (!req.readableEnded) drainRejectedUpload(req);
        return;
      }

      const ollamaName = ollamaModelNameKind(model);
      // A matched rule skips explicit routes and aliases. Target rules use the snapshot resolution.
      const rule = model === undefined || ollamaName === "near_miss" ? undefined : snapshot.modelRedirects.match(model);
      redirect = rule?.marker;
      if (ingest.value.kind === "over_window" && model === undefined &&
          snapshot.modelRedirects.rules.some(entry => entry.kind === "on" || "claudeModel" in entry)) {
        logger.log("warn", "model_redirect_unsniffed", { path: logPath });
      }
      const routedBody = routingObject(parsedBody);
      const explicit = rule === undefined && model && ollamaName === undefined &&
        deps.sharedRouting?.match({ model }, "claude-code");
      if (explicit && deps.sharedRouting) {
        route = `explicit:${explicit}`;
        if (ingest.value.kind === "over_window") {
          respondJson(res, 413, toAnthropicErrorBody("request_too_large", "routed_request_too_large"));
          if (!req.readableEnded) drainRejectedUpload(req);
          return;
        }
        if (pathname === "/v1/messages/count_tokens") {
          respondJson(res, 200, JSON.stringify({ input_tokens: Math.ceil(ingest.value.body.length / 4) }), { "x-subswitch-token-count": "estimated" }); return;
        }
        if (pathname === "/v1/messages" && routedBody) { await deps.sharedRouting.http(req, res, routedBody, "claude-code", explicit); return; }
      }
      let resolution: ModelResolution = { kind: "unresolved" };
      if (rule?.kind === "on") resolution = { kind: "resolved", target: { provider: rule.provider, id: rule.id } };
      else if (rule === undefined) {
        if (model !== undefined) resolution = snapshot.resolve(model);
        else {
          const prefix = ingest.value.kind === "over_window"
            ? ingest.value.prefix.subarray(0, ingest.value.routingPrefixBytes) : forwardBody.bytes;
          const head = sniffLeadingModelHead(prefix);
          const provider = head === undefined ? undefined : snapshot.closedQualifier(head);
          if (provider !== undefined) resolution = { kind: "invalid_qualified", provider };
        }
      }
      const decision = decideRoute(req.method ?? "POST", path, resolution);
      // Rewrite only the Anthropic leg, after rule, route and alias selection.
      const rewrite = decision.kind === "anthropic" && rule && "claudeModel" in rule && rule.claudeModel !== undefined
        ? rewriteModel(forwardBody, req.rawHeaders, rule.source, rule.claudeModel)
        : undefined;
      if (redirectVerdict(rule, decision) === "refuse" || rewrite?.ok === false) {
        route = "redirect_refused";
        respondJson(res, 400, toAnthropicErrorBody("invalid_request_error", "Model redirect is not available for this request."));
        if (ingest.value.kind === "over_window" && !req.readableEnded) drainRejectedUpload(req);
        return;
      }

      if (rule?.kind === "on" && rule.ollamaOff) {
        route = "ollama:redirect_off";
        replyOllamaRuleOff(res, rule.source);
        if (!req.readableEnded) drainRejectedUpload(req);
        return;
      }

      switch (decision.kind) {
        case "anthropic": {
          const rewritten = rewrite?.value;
          if (rule?.kind === "primary") {
            attemptOrder = 1;
            if (snapshot.fallback && pathname === "/v1/messages" && ingest.value.kind === "complete") {
              await snapshot.fallback.run(req, res, rule, ingest.value.body, parsedBody, state => {
                ({ route, redirect, attemptOrder, fallbackTo } = state);
              }, rewritten && { bytes: rewritten.body.bytes, rawHeaders: rewritten.rawHeaders });
              return;
            }
          }
          // Over-window Anthropic-bound bodies are forwarded as a stream: the relay
          // buffers only a prefix, then pipes the rest.  This is the correct behavior
          // per ADR-010: a relay-synthesized 413 for a body the origin would have
          // accepted is a status the origin never emits.  Anthropic enforces its own
          // payload limits with authoritative errors; we must not invent one first.
          if (ingest.value.kind === "over_window") {
            // Distinguish sniff-resolved from fail-open for post-hoc log analysis.
            // "anthropic:streamed" means the prefix contained a recognized model key.
            // "anthropic:streamed:unsniffed" means the key was absent or beyond the sniff
            // window — the relay fails open to Anthropic per ADR-010.
            route = model !== undefined ? "anthropic:streamed" : "anthropic:streamed:unsniffed";
          }
          if (rule === undefined && resolution.kind === "unresolved" && model !== undefined && !isReservedAnthropicName(model)) {
            route = "anthropic:unresolved";
            logger.log("warn", "model_unresolved", { model });
          }
          deps.forwardAnthropic(req, res, rewritten?.body ?? forwardBody, undefined, rewritten?.rawHeaders);
          return;
        }

        case "provider": {
          // Fold canonical id into route log field: "codex:messages:gpt-5.6-sol"
          route = `${decision.provider}:${decision.endpoint}:${decision.model}`;
          if (ingest.value.kind === "over_window") {
            if (decision.provider === "gemini") {
              removedRouteHandler.reply(res);
            } else if (decision.provider === "cursor" && !providerState("cursor", config.providers.cursor).requestable) {
              snapshot.replyCursorNotOptedIn(res);
            } else if (decision.provider === "zai" && !directRequestable(config, "zai")) {
              snapshot.replyZaiNotOptedIn(res);
            } else if (isAcpRoute(decision.provider) && !directRequestable(config, decision.provider)) {
              acpOff[decision.provider].reply(res);
            } else if (decision.provider === "ollama" && !directRequestable(config, "ollama")) {
              snapshot.replyOllamaNotOptedIn(res);
            } else {
              // The relay is the origin on the translated leg. It cannot translate a body it cannot hold.
              const headers = synthesizedHeaders();
              if (isAcpRoute(decision.provider)) headers["x-should-retry"] = "false";
              res.writeHead(413, headers);
              res.end(toAnthropicErrorBody("request_too_large", `request body exceeds ${config.limits.maxBufferedBodyBytes} bytes`));
            }
            if (!req.readableEnded) drainRejectedUpload(req);
            return;
          }
          const handler = decision.provider === "together" && rule?.kind === "on"
            ? snapshot.togetherRedirect : snapshot.providers[decision.provider];
          if (decision.endpoint === "count_tokens") {
            handler.handleCountTokens(req, res, ingest.value.body, parsedBody);
            return;
          }
          const row = requestedModel === undefined ? undefined : snapshot.authFallbacks.get(requestedModel);
          if (row === undefined || requestedModel === undefined || document === undefined) {
            await handler.handleMessages(req, res, ingest.value.body, parsedBody, decision.model);
            return;
          }

          const identity = row.identity;
          const logLabel = "model" in identity ? identity.model : `entry=${identity.entry}`;
          const original = rule === undefined ? resolution : snapshot.resolve(requestedModel);
          if (!isAuthFallbackLogTarget(logLabel) || original.kind !== "resolved" ||
              original.target.provider !== decision.provider || original.target.id !== decision.model) {
            await handler.handleMessages(req, res, ingest.value.body, parsedBody, decision.model);
            return;
          }

          model = "model" in identity ? identity.model : undefined;
          entry = "entry" in identity ? identity.entry : undefined;
          route = `${decision.provider}:${decision.endpoint}:${logLabel}`;
          const eligibility = checkAuthFallbackEligibility(document, req.rawHeaders, requestedModel, row);
          let handOff: HandOff | undefined;
          if (eligibility.ok) handOff = { mode: "take" };
          else if (eligibility.error === "history_thinking") handOff = { mode: "report", note: THINKING_DECLINE_NOTE };
          const outcome = await handler.handleMessages(req, res, ingest.value.body, parsedBody, decision.model, {
            logLabel, ...(handOff === undefined ? {} : { handOff }),
          });
          if (outcome === undefined) return;

          const fields = { provider: decision.provider, ...identity };
          if (!eligibility.ok) {
            if (eligibility.error === "history_thinking") logger.log("warn", "auth_fallback_declined", { ...fields, reason: "history_thinking" });
            return;
          }
          if (!canDispatch(res)) return;
          const { body, rawHeaders } = eligibility.value;
          route = `auth_fallback:${decision.provider}`;
          logger.log("warn", "auth_fallback", { ...fields, target: logLabel, reason: outcome.reason });
          deps.forwardAnthropic(req, res, body, undefined, rawHeaders);
          return;
        }

        case "invalid_qualified": {
          route = "invalid_qualified";
          if (decision.provider === "gemini") {
            removedRouteHandler.reply(res);
          } else {
            const { status, type, text, headers } = invalidQualifiedModelError(model, decision.provider);
            respondJson(res, status, toAnthropicErrorBody(type, text), headers);
          }
          model = undefined;
          if (ingest.value.kind === "over_window" && !req.readableEnded) drainRejectedUpload(req);
          return;
        }

        case "ambiguous": {
          // Pass ambiguous names to Anthropic and log a warning.
          //
          // Rationale: the same as `unknown_provider`.  A relay-invented 400 that names OUR
          // provider registry in the error message is an ADR-010 violation — it produces a
          // status the origin never emits in this situation.  The origin may support the name
          // unambiguously; at minimum, forwarding lets it answer with its own error, which is
          // always preferable to the relay inventing one.
          //
          // No family has two providers in the registry today, so this branch is currently
          // unreachable in practice.  It becomes live when two providers claim one family —
          // the forward-safe policy ensures correctness by default.
          //
          // The warn log preserves diagnostic value: `model` carries the ambiguous name
          // annotated with the provider list ("name (p1, p2)") so operators can identify and
          // disambiguate the alias.
          logger.log("warn", "ambiguous_model_name", { model: `${decision.name} (${decision.providers.join(", ")})` });
          // Distinct route label so request_complete is distinguishable from an intended
          // Anthropic route in post-hoc log analysis (applies ADR-010, avoids PF-023).
          route = "anthropic:ambiguous";
          deps.forwardAnthropic(req, res, forwardBody);
          return;
        }

        case "unknown_provider": {
          // "claude-sonnet-9:preview" or "kimee:k2" — colon prefix is not a known provider id.
          // Fail open: forward to Anthropic and log a diagnostic warning. The origin may
          // support the name (future namespaced/variant ids); a relay-invented 400 that names
          // OUR provider registry in the error message is confusing and incorrect.
          // Log the full as-requested model name (e.g. "kimee:k2") so operators see what the
          // client sent, not just the extracted qualifier — the qualifier alone loses the model
          // part of the name and is less actionable (I-051).
          logger.log("warn", "unknown_provider_qualifier", { model: model ?? decision.qualifier });
          // Distinct route label so request_complete is distinguishable from an intended
          // Anthropic route in post-hoc log analysis (applies ADR-010, avoids PF-023).
          route = "anthropic:fallback";
          deps.forwardAnthropic(req, res, forwardBody);
          return;
        }

        default: {
          // Exhaustive check — compiler enforces that all Route arms are handled.
          const _exhaustive: never = decision;
          void _exhaustive;
          deps.forwardAnthropic(req, res, forwardBody);
        }
      }
    };

    dispatch().catch((cause: unknown) => {
      route = "internal_error";
      logger.log("error", "request_failed", { path: logPath, errorCode: cause instanceof Error ? cause.name : "unknown" });
      if (!res.headersSent) {
        res.writeHead(cause instanceof RoutingError ? cause.status : 500, synthesizedHeaders());
        const message = cause instanceof RoutingError ? cause.code : "subswitch internal error — this is a proxy fault, not an upstream failure";
        res.end(toAnthropicErrorBody("api_error", message));
      } else if (!res.writableEnded) {
        res.destroy();
      }
      // If the body was paused mid-upload (over_window path) when dispatch() threw,
      // resume and discard it so the socket is not left wedged.
      drainRejectedUpload(req);
    });
  });

  if (deps.recordBoundPort !== undefined) {
    const recordBoundPort = deps.recordBoundPort;
    server.once("listening", () => {
      const address = server.address();
      if (address !== null && typeof address === "object") recordBoundPort(address.port);
    });
  }

  // Inbound transport policy: the post-construction tuning knobs and the
  // clientError handler that owns the responses those knobs produce.  One call —
  // the two halves are not separately applicable by design (PF-021).
  // `maxHeaderSize` is the exception: it is constructor-only and is passed into
  // SubswitchServer above.
  applyInboundPolicy(server, logger);

  server.on("upgrade", (req, socket) => {
    deps.sharedRouting?.stripPrefix(req);
    socket.on("error", () => socket.destroy());
    const gate = hostGateVerdict(req.headers);
    const isRemovedCodex = isRemovedCodexPath(req.url ?? "/");
    if (gate.kind === "reject") {
      rejectCodexUpgrade(req, socket, 403, isRemovedCodex ? openaiErrorBody(gate.message) :
        toAnthropicErrorBody("permission_error", gate.message));
      return;
    }
    if (isRemovedCodex) {
      rejectCodexUpgrade(req, socket, 426, codexRemovalBody(deps.codexRepairResults?.()));
      return;
    }
    rejectCodexUpgrade(req, socket, 404, toAnthropicErrorBody("not_found_error", "unknown upgrade path"));
  });
  return server;
};
