#!/usr/bin/env node
import { CLIENT_IDS, parseClientSelection, selectedClients, type ClientId, type ClientSelection as Client } from "./clients.js";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { createColors } from "picocolors";
import { type Config, type LoadConfigResult, aliasesByProvider, directRequestable, enumerateDestinations, isRemovedProvider, loadConfig, providerState, resolveConfigCandidates, DEFAULT_PORT } from "./config.js";
import { prepareConfigReload, type ConfigReloadSource, type PreparedConfigReload } from "./config-reload.js";
import { cursorPolicy, formatServeProviderBanner, formatRedirectBanner, modelProviderRows, modelRedirectRows, serveTermsNotice } from "./cli-report.js";
import { checkAgyLoginVersion, liveAgyDoctorDeps, liveDevinRunner, liveApiKeyReaderDeps, liveCursorCommandDeps, liveDoctorJsonDeps, liveKimiStoreDeps, liveLoginKeychainDeps, liveOllamaDoctorDeps, buildDeps, createProxyServer, listenServer, vetConfig } from "./server.js";
import { loginUsage, parseLogin, runLogin } from "./login.js";
import { CURSOR_ERRORS } from "./cursor-errors.js";
import { CURSOR_MODEL_QUALIFIER, cursorBilling, cursorBillingState } from "./cursor-models.js";
import { readCursorModels } from "./cursor-runner.js";
import { DEVIN_FAMILIES, DEVIN_MODEL_QUALIFIER, devinRouteReport } from "./devin-models.js";
import { noopLogger } from "./logger.js";
import { runDoctor, makeLiveHttpGet, makeLiveTlsConnect, makeLiveListAgentFiles, makeLiveReadTextFile } from "./doctor.js";
import { runDoctorJson } from "./doctor-json.js";
import {
  runInitInteractive,
  runInitNonInteractive,
  runInitDryRun,
  makeClackPrompts,
  makeRealFsDeps,
  resolveInitDispatch,
  PortSchema,
  type InitFlags,
} from "./init.js";
import { MODEL_REGISTRY, formatModelsReport, buildModelRows, PROVIDER_IDS } from "./models.js";
import { buildPickerCatalog, routableOllamaModels } from "./models-catalog.js";
import { formatOllamaAddress } from "./ollama-address.js";
import { OLLAMA_ERRORS } from "./ollama-errors.js";
import { detectOllamaInstall } from "./ollama-install.js";
import { readOllamaSnapshot } from "./ollama-snapshot.js";
import { subswitchStatePath } from "./routing/state-dir.js";
import { resolveColorEnabled } from "./tty.js";
import { SUBSWITCH_NAME, SUBSWITCH_VERSION } from "./version.js";
import { claudeModelRows } from "./claude-models.js";
import { routingDiscovery } from "./routing/routing-discovery.js";
import { runAction } from "./run-action.js";
import { publishActionControl, removeOwnActionControl } from "./routing/action-control.js";
import { detachRelay } from "./relay-detach.js";
import { runLaunchctl, spawnHandoverChild, spawnRelay } from "./relay-exec.js";
import { createRelayHandover, handoverNow, recoverHandover, stageHandoverPublication, startRelayDrain,
  takeOverRelay } from "./relay-handover.js";
import { checkServiceParents, installedServiceConfigPath, installService, loadServiceConfig, uninstallService, type ServiceDeps } from "./relay-service.js";
import { createRelayLogger, truncateLaunchdStderr, writeDrainDeadlineLineSync, writeFatalLineSync, writeStopLineSync, type RelayLogMode, type RelayStopFields } from "./relay-log.js";
import { classifyRelay, createRelayNonce, ensureRelayFolder, publishRelayRecord, readHandoverRequest, readRelayRecord,
  readRelayRecordForOwner, readStopRequest, relayFolder, removeOwnRelayRecord, requestLoopbackHealth, STOP_REQUEST_MAX_AGE_MS } from "./relay-record.js";
import { restartRelay } from "./relay-restart.js";
import { watchRelaySignals } from "./relay-signals.js";
import { stopRelay } from "./relay-stop.js";
import { appendRotatingPrivateFile } from "./private-file.js";
import { LimitRecorder, limitDirectory, withLimitRecorder, readLimitObservations } from "./limit-recorder.js";
import { settleNativeRefreshes } from "./native-auth-coordination.js";

const SHUTDOWN_GRACE_MS = 5000;
// Allow at least the full Kimi renewal deadline (20 s), including write-back.
const NATIVE_REFRESH_SHUTDOWN_MS = 25_000;

const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const errOut = (line: string): void => {
  process.stderr.write(`${line}\n`);
};

/** Write a prefixed error to stderr and set exit code 1. Always `return` after calling. */
const fail = (message: string): void => {
  process.stderr.write(`subswitch: ${message}\n`);
  process.exitCode = 1;
};

// ---------------------------------------------------------------------------
// Usage help (A3.23)
// ---------------------------------------------------------------------------

const USAGE = `\
subswitch — local subscription-routing proxy for Claude Code and Codex

Usage: subswitch [command] [flags]

Commands:
  serve     Start the proxy (default command)
  stop      Stop a verified local relay
  restart   Hand over the port to this version of subswitch
  service install     Install the macOS login service
  service uninstall   Remove the macOS login service
  doctor    Check config, sign-in, network reachability, and local Ollama status
            --json   Report provider sign-in and local Ollama status as JSON. Do not use with --client.
  init      Interactive setup — wires the selected client(s)
${loginUsage().map(line => `  ${line.slice("subswitch ".length)}`).join("\n")}
            Turn on a provider and set up its sign-in
  models    Show model aliases and checked local Ollama models
            --json   Output model registry as JSON (no color, no TTY check)
            --schema-version 3 --client <client> --json   Common route discovery
            --schema-version 4 --json   Claude Code picker catalog
  limits    Show recorded upstream limit/error formats (--json, --port <n>)
  run-action --client <client> [--conversation <id>] -- <native command>
            Scope one native invocation, including its tools and children

Flags (global):
  -h, --help       Show this help message
  -v, --version    Print version

Flags (serve):
      --verbose    Set log level to debug for this run
      --quiet      Set log level to warn for this run
      --port <n>   Override listen port (default: ${DEFAULT_PORT})
      --detach     Start the proxy in its own session and print its PID

Flags (stop):
      --port <n>   Select the relay port (default: user config port or ${DEFAULT_PORT})
      --by <label> Add a label to the stop request (1 to 32 lowercase letters,
                   digits, dots, underscores or dashes)

Flags (restart):
      --port <n>   Select the relay port (default: user config port or ${DEFAULT_PORT})
      --by <label> Add a label to the restart request (1 to 32 lowercase letters,
                   digits, dots, underscores or dashes)

Flags (service install):
      --port <n>       Override the config port
      --config <path>  Use an absolute config path instead of the user config

Flags (init):
  -y, --yes                  Non-interactive mode — use flags + defaults
      --dry-run              Show what would be written; writes nothing
      --port <n>             Proxy port (default: ${DEFAULT_PORT})
      --settings-target <t>  "local" (.claude/settings.local.json, default)
                             or "shared" (.claude/settings.json)

Flags (init, doctor, models):
      --client <client>     "claude-code", "codex", or "all"
                            init/models default to claude-code; doctor defaults to all
                            all selects supported clients; both is a compatibility alias

Examples:
  subswitch serve                      # start proxy on port ${DEFAULT_PORT}
  subswitch serve --port 8080          # start proxy on a custom port
  subswitch init                       # interactive setup
  subswitch init --yes                 # non-interactive with defaults
  subswitch init --dry-run             # preview what would be written
  subswitch doctor                     # check config, sign-in, and provider status
  subswitch models                     # show aliases and checked local Ollama models

Environment:
  NO_COLOR      Disable color output (also respected as standard)
  FORCE_COLOR   Force color output even when not a TTY
  CI            Non-interactive detection — init refuses without --yes
  SUBSWITCH_LIMIT_RECORDING=0   Disable private limit observations (enabled by default)
  SUBSWITCH_LIMIT_DIR           Override private observation root directory
`;

// ---------------------------------------------------------------------------
// Typed CLI command union (A3.18)
// ---------------------------------------------------------------------------

type CliCommand =
  | { readonly kind: "help" }
  | { readonly kind: "version" }
  | { readonly kind: "serve"; readonly verbose: boolean; readonly quiet: boolean; readonly detach: boolean;
      readonly takeover: boolean; readonly port?: string }
  | { readonly kind: "stop" | "restart"; readonly port?: string; readonly label?: string }
  | { readonly kind: "service"; readonly action: "install"; readonly port?: string; readonly configPath?: string }
  | { readonly kind: "service"; readonly action: "uninstall" }
  | { readonly kind: "doctor"; readonly client: Client; readonly json: boolean }
  | { readonly kind: "models"; readonly json: boolean; readonly client: Client; readonly schemaVersion?: 3 | 4 }
  | { readonly kind: "limits"; readonly json: boolean; readonly port?: string }
  | { readonly kind: "login"; readonly command: Parameters<typeof runLogin>[0] }
  | { readonly kind: "run-action"; readonly client: ClientId; readonly native: string[]; readonly conversation?: string }
  | { readonly kind: "init"; readonly yes: boolean; readonly dryRun: boolean; readonly flags: InitFlags; readonly client: Client };

// Flag sets per command — used for per-command validation (A3.19)
const GLOBAL_FLAGS = new Set(["help", "version"]);
const SERVE_FLAGS = new Set(["verbose", "quiet", "port", "detach", "takeover"]);
const RELAY_CONTROL_FLAGS = new Set(["by", "port"]);
const SERVICE_INSTALL_FLAGS = new Set(["port", "config"]);
const SERVICE_UNINSTALL_FLAGS = new Set<string>();
const DOCTOR_FLAGS = new Set(["client", "json"]);
const MODELS_FLAGS = new Set(["json", "client", "schema-version"]);
const LIMITS_FLAGS = new Set(["json", "port"]);
const INIT_FLAGS = new Set(["yes", "dry-run", "port", "settings-target", "client"]);

/**
 * Pure: parse process.argv slice into a typed CliCommand.
 * Returns err with a human-readable message (without "subswitch: " prefix —
 * callers pass it to fail() which adds the prefix). [A3.18/A3.19/A3.21]
 */
const parseCliArgs = (argv: string[]): { ok: true; value: CliCommand } | { ok: false; error: { message: string } } => {
  if (argv[0] === "login") {
    const parsed = parseLogin(argv.slice(1));
    return parsed.ok ? { ok: true, value: { kind: "login", command: parsed.value } }
      : { ok: false, error: { message: parsed.error } };
  }
  try {
    if (argv[0] === "run-action") {
      const boundary = argv.indexOf("--");
      if (boundary < 0 || !argv[boundary + 1]) throw new Error("run-action requires -- <native command>");
      const { values } = parseArgs({ args: argv.slice(1, boundary), options: { client: { type: "string" }, conversation: { type: "string" } }, strict: true });
      if (values.client !== "codex" && values.client !== "claude-code") throw new Error("run-action requires --client codex or claude-code");
      return { ok: true, value: { kind: "run-action", client: values.client, native: argv.slice(boundary + 1),
        ...(values.conversation ? { conversation: values.conversation } : {}) } };
    }
    const parseResult = parseArgs({
      args: argv,
      options: {
        help:              { type: "boolean", short: "h" },
        version:           { type: "boolean", short: "v" },
        // serve flags
        verbose:           { type: "boolean" },
        quiet:             { type: "boolean" },
        detach:            { type: "boolean" },
        takeover:          { type: "boolean" },
        // init flags
        yes:               { type: "boolean", short: "y" },
        "dry-run":         { type: "boolean" },
        port:              { type: "string" },
        "settings-target": { type: "string" },
        // models flags
        json:              { type: "boolean" },
        client:            { type: "string" },
        "schema-version":  { type: "string" },
        by:                { type: "string" },
        config:            { type: "string" },
      },
      allowPositionals: true,
      strict: true,
      tokens: true,
    });

    const { values, positionals, tokens } = parseResult;

    // Global flags take precedence over everything
    if (values.help === true) return { ok: true, value: { kind: "help" } };
    if (values.version === true) return { ok: true, value: { kind: "version" } };

    const command = positionals[0] ?? "serve";
    if (command === "doctor" && values.json === true && values.client !== undefined) {
      return { ok: false, error: { message: "doctor --json does not accept --client" } };
    }
    const client = parseClientSelection(values.client ?? (command === "doctor" ? "all" : "claude-code"));
    if (!client) return { ok: false, error: { message: `client must be ${CLIENT_IDS.join(", ")}, or all` } };

    const relayControl = command === "stop" || command === "restart";
    // Unknown command
    if (command !== "serve" && !relayControl && command !== "service" && command !== "doctor" && command !== "init" && command !== "models" && command !== "limits") {
      return {
        ok: false,
        error: { message: `unknown command "${command}" — run \`subswitch --help\` for usage` },
      };
    }

    const serviceAction = positionals[1];
    if (command === "service" && (positionals.length !== 2 || (serviceAction !== "install" && serviceAction !== "uninstall"))) {
      return { ok: false, error: { message: "service requires install or uninstall with no extra arguments" } };
    }

    // Per-command flag validation from tokens (A3.19)
    let allowedFlags: Set<string>;
    if (command === "serve") {
      allowedFlags = SERVE_FLAGS;
    } else if (relayControl) {
      allowedFlags = RELAY_CONTROL_FLAGS;
    } else if (command === "service") {
      allowedFlags = serviceAction === "install" ? SERVICE_INSTALL_FLAGS : SERVICE_UNINSTALL_FLAGS;
    } else if (command === "doctor") {
      allowedFlags = DOCTOR_FLAGS;
    } else if (command === "models") {
      allowedFlags = MODELS_FLAGS;
    } else if (command === "limits") {
      allowedFlags = LIMITS_FLAGS;
    } else {
      allowedFlags = INIT_FLAGS;
    }

    if (tokens !== undefined) {
      let sawRelayLabel = false;
      for (const token of tokens) {
        if (token.kind !== "option") continue;
        const flagName = token.name;
        if (GLOBAL_FLAGS.has(flagName)) continue;
        if (!allowedFlags.has(flagName)) {
          return {
            ok: false,
            error: {
              message: `flag '--${flagName}' is not valid for '${command}' — run \`subswitch --help\` for usage`,
            },
          };
        }
        if (relayControl && flagName === "by") {
          if (sawRelayLabel) return { ok: false, error: { message: `${command} accepts --by only once` } };
          sawRelayLabel = true;
        }
      }
    }

    if (relayControl) {
      if (positionals.length > 1) return { ok: false, error: { message: `${command} does not take positional arguments` } };
      return { ok: true, value: { kind: command,
        ...(values.port === undefined ? {} : { port: values.port }),
        ...(values.by === undefined ? {} : { label: values.by }),
      } };
    }

    if (command === "service") {
      if (serviceAction === "uninstall") return { ok: true, value: { kind: "service", action: "uninstall" } };
      return { ok: true, value: { kind: "service", action: "install",
        ...(values.port === undefined ? {} : { port: values.port }),
        ...(values.config === undefined ? {} : { configPath: values.config }),
      } };
    }

    if (command === "init") {
      return {
        ok: true,
        value: {
          kind: "init",
          client,
          yes: values.yes === true,
          dryRun: values["dry-run"] === true,
          flags: {
            ...(typeof values.port === "string" ? { port: values.port } : {}),
            ...(typeof values["settings-target"] === "string"
              ? { settingsTarget: values["settings-target"] }
              : {}),
          },
        },
      };
    }

    if (command === "serve") {
      return {
        ok: true,
        value: {
          kind: "serve",
          verbose: values.verbose === true,
          quiet: values.quiet === true,
          detach: values.detach === true,
          takeover: values.takeover === true,
          ...(typeof values.port === "string" ? { port: values.port } : {}),
        },
      };
    }

    if (command === "doctor") {
      return { ok: true, value: { kind: "doctor", client, json: values.json === true } };
    }
    if (command === "limits")
      return { ok: true, value: { kind: "limits", json: values.json === true, ...(typeof values.port === "string" ? { port: values.port } : {}) } };

    // command === "models"
    const version = values["schema-version"];
    const json = values.json === true;
    if (version === "4") {
      if (!json || client !== "claude-code")
        return { ok: false, error: { message: "schema-version 4 requires models --json --schema-version 4 with client claude-code" } };
      return { ok: true, value: { kind: "models", json, client, schemaVersion: 4 } };
    }
    if (version !== undefined && (version !== "3" || !json || values.client === undefined))
      return { ok: false, error: { message: "schema-version requires models --schema-version 3 --client <client> --json" } };
    return { ok: true, value: { kind: "models", json, client,
      ...(version === "3" ? { schemaVersion: 3 as const } : {}) } };
  } catch (e) {
    // Translate parseArgs throw to Result err (A3.21)
    if (e instanceof Error) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
        // Extract flag name from message: "Unknown option '--foo'." or similar
        const match = /[Uu]nknown option '(--?[^']+)'/.exec(e.message);
        const flag = match?.[1] ?? "unknown";
        return { ok: false, error: { message: `unknown flag '${flag}' — run \`subswitch --help\`` } };
      }
      if (code?.startsWith("ERR_PARSE_ARGS_")) {
        return { ok: false, error: { message: `invalid arguments — run \`subswitch --help\`` } };
      }
    }
    throw e; // Unexpected error — let it propagate
  }
};

// ---------------------------------------------------------------------------
// serve
// ---------------------------------------------------------------------------

function serveConfigSource(managedBy: "detach" | "launchd" | undefined): ConfigReloadSource {
  if (managedBy === "launchd") {
    const pinned = process.env["SUBSWITCH_CONFIG"] ?? "";
    const uid = process.getuid?.();
    return {
      paths: [pinned],
      load: parse => loadServiceConfig(pinned, uid, parse),
      serviceParentsTrusted: path => uid !== undefined && checkServiceParents(path, uid),
    };
  }
  const options = { allowProjectPort: managedBy === undefined, env: { ...process.env }, cwd: process.cwd() };
  return { paths: resolveConfigCandidates(options).paths, load: parse => parse(options) };
}

const serve = async (
  reload: PreparedConfigReload,
  verbose: boolean,
  quiet: boolean,
  mode: RelayLogMode,
  portStr?: string,
  takeover = false,
): Promise<void> => {
  const { config, configPath, fileFound } = reload.initial;

  // Validate --port if given, with byte-identical wording to init port validation. [F3/F15]
  let effectivePort = config.port;
  if (portStr !== undefined) {
    const portResult = PortSchema.safeParse(portStr);
    if (!portResult.success) {
      fail(`invalid --port "${portStr}": port must be an integer between 1 and 65535`);
      return;
    }
    effectivePort = portResult.data;
  }

  // Apply verbosity flag override without mutating config.
  let logLevel: Config["logLevel"];
  if (verbose) {
    logLevel = "debug";
  } else if (quiet) {
    logLevel = "warn";
  } else {
    logLevel = config.logLevel;
  }

  const effectiveConfig = { ...config, logLevel, port: effectivePort };

  const home = homedir();
  const pid = process.pid;
  const nonce = createRelayNonce();
  const relayLog = createRelayLogger({
    directory: relayFolder(effectivePort, home), minLevel: logLevel, mode,
    append: (target, lines) => ensureRelayFolder(effectivePort, home).ok
      ? appendRotatingPrivateFile(target, lines) : Promise.reject(new Error("relay log unavailable")),
  });
  const recorder = process.env["SUBSWITCH_LIMIT_RECORDING"] === "0" ? undefined : new LimitRecorder(limitDirectory(effectivePort), relayLog.logger);
  const logger = recorder ? withLimitRecorder(relayLog.logger, recorder) : relayLog.logger;
  const depsResult = buildDeps(effectiveConfig, logger, mode === "launchd"
    ? { liveKeyEnv: { HOME: home } } : {});
  if (!depsResult.ok) {
    fail(depsResult.error);
    return;
  }
  const deps = depsResult.value;
  if (takeover) deps.disableCursorSweep();
  let ready = false;
  const server = createProxyServer({ ...deps, identity: { pid, nonce }, healthReady: () => ready }, deps.watchConfig(reload));
  const clock = {
    now: handoverNow,
    after(ms: number, run: () => void) {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  };
  const drain = (): void => startRelayDrain({ clock, server,
    finish: async () => {
      const providersClosed = deps.shutdownProviders();
      server.closeUpstreamConnections();
      await Promise.all([providersClosed, recorder?.flush(), relayLog.flush(), settleNativeRefreshes(NATIVE_REFRESH_SHUTDOWN_MS)]);
    },
    logDeadline: (count) => {
      const folder = ensureRelayFolder(effectivePort, home);
      if (folder.ok) writeDrainDeadlineLineSync(folder.value, count);
    },
    exit: (code) => process.exit(code),
  });
  const capability = effectiveConfig.configVersion === 2 ? deps.sharedRouting?.actions.capability : undefined;
  const watchSignals = () => watchRelaySignals((signal, run) => process.on(signal, run), process.platform, Date.now);
  const earlySignals = takeover ? watchSignals() : undefined;
  let published;
  if (takeover) {
    const owner = { schemaVersion: 1, port: effectivePort, pid, nonce, version: SUBSWITCH_VERSION,
      startedAt: new Date().toISOString(), managedBy: "none" } as const;
    const parentPid = process.ppid;
    published = await takeOverRelay({ owner, parentPid, capability: capability ?? null, clock, drain,
      observe(receive, lost) {
        process.on("message", receive).once("disconnect", lost);
        return () => { process.off("message", receive).off("disconnect", lost); };
      },
      send(message) { process.send?.(message, (error) => { if (error && process.connected) process.disconnect?.(); }); },
      disconnect() { if (process.connected) process.disconnect?.(); },
      async listen(handle) {
        const listened = await listenServer(server, handle);
        if (listened.ok) ready = true;
        return listened;
      },
      readOwner: () => readRelayRecordForOwner(effectivePort, home),
      parentDead: () => {
        try { process.kill(parentPid, 0); return false; }
        catch (cause) { return cause instanceof Error && "code" in cause && cause.code === "ESRCH"; }
      },
      recover: (parent, allowed) => recoverHandover(home, parent, owner, capability ?? null, allowed),
    });
    if (!published.ok) {
      if (published.error === "refused") fail("relay takeover refused");
      return;
    }
  } else {
    const listenResult = await listenServer(server, effectiveConfig.port, "127.0.0.1");
    if (!listenResult.ok) {
      if (listenResult.error.code === "EADDRINUSE") {
        fail(`port ${effectiveConfig.port} already in use — is another subswitch running?`);
      } else {
        fail(`failed to start: ${listenResult.error.message}`);
      }
      return;
    }
    published = await publishRelayRecord(effectivePort, home, nonce, mode === "launchd" ? "launchd" : "none");
  }
  if (!published.ok) {
    if (mode !== "foreground") {
      await deps.shutdownProviders();
      server.close();
      server.closeAllConnections();
      fail("relay record unavailable");
      return;
    }
    errOut("subswitch: relay record unavailable");
  }
  let triedRecordCleanup = false;
  const removeRelayRecordOnce = (): void => {
    // Do not retry record cleanup after the port is free.
    if (triedRecordCleanup) return;
    triedRecordCleanup = true;
    removeOwnRelayRecord(effectivePort, home, nonce);
  };
  let stop: Omit<RelayStopFields, "pid" | "exitCode"> | undefined;
  process.once("exit", (exitCode) => {
    removeRelayRecordOnce();
    if (takeover && capability !== undefined) removeOwnActionControl(effectivePort, { pid, capability });
    const folder = ensureRelayFolder(effectivePort, home);
    writeStopLineSync(folder.ok ? folder.value : undefined, { pid, exitCode, ...stop }, mode === "foreground");
  });
  process.once("uncaughtExceptionMonitor", () => {
    const folder = ensureRelayFolder(effectivePort, home);
    if (folder.ok) writeFatalLineSync(folder.value, pid);
  });
  deps.logger.log("info", "relay_started", { pid, version: SUBSWITCH_VERSION });

  let removeActionControl: (() => Promise<void>) | undefined;
  if (!takeover && capability !== undefined) {
    try { removeActionControl = await publishActionControl(effectivePort, capability); }
    catch (error) { removeRelayRecordOnce(); await deps.shutdownProviders(); server.close(); throw error; }
  }
  const owner = published.ok ? published.value : undefined;
  const handover = owner !== undefined ? createRelayHandover({
    owner, clock, listener: server, drain,
    readRequest: () => readHandoverRequest(effectivePort, home, pid, nonce),
    spawn: (request) => spawnHandoverChild(request, effectivePort, home, process),
    disableCursorSweep: deps.disableCursorSweep,
    log: (event) => deps.logger.log("warn", event),
    stage: (next, childCapability) => stageHandoverPublication(home, owner, next,
      capability === undefined ? undefined : { pid, capability }, childCapability),
  }) : undefined;
  const shutdown = (signal: NonNullable<RelayStopFields["signal"]>, signalAt: number): void => {
    const request = readStopRequest(effectivePort, home, pid, nonce);
    if (stop !== undefined) return;
    stop = { signal };
    const providersClosed = deps.shutdownProviders();
    if (signal === "SIGTERM" && request.ok && request.value !== undefined) {
      const { requestedAt, requesterPid, requesterPpid } = request.value;
      const age = signalAt - Date.parse(requestedAt);
      if (age >= 0 && age <= STOP_REQUEST_MAX_AGE_MS) stop = { signal, requesterPid, requesterPpid };
    }
    const exitAfterRenewals = (code: number): Promise<never> =>
      settleNativeRefreshes(NATIVE_REFRESH_SHUTDOWN_MS).then(() => process.exit(code));
    deps.logger.log("info", "shutting_down");
    removeRelayRecordOnce();
    void providersClosed.then(() => {
      server.close(() => {
        void Promise.all([providersClosed, removeActionControl?.(), recorder?.flush(), relayLog.flush()])
          .finally(() => exitAfterRenewals(0));
      });
      server.closeIdleConnections();
    });
    setTimeout(() => { void exitAfterRenewals(1); }, SHUTDOWN_GRACE_MS).unref();
  };
  const activateSignals = earlySignals ?? watchSignals();
  activateSignals((signal, at) => {
    if (signal === "SIGUSR2") {
      if (handover === undefined) deps.logger.log("warn", "handover_refused");
      else handover.start();
    } else if (handover === undefined || stop !== undefined) {
      // Once shutdown starts, later signals still consume their stop requests.
      shutdown(signal, at);
    } else handover.stop(() => shutdown(signal, at));
  });
  if (stop !== undefined) return;
  deps.activateOllama(published.ok);
  ready = true;

  deps.logger.log("info", "config_loaded", {
    path: configPath,
    eventType: fileFound ? "loaded" : "defaults",
  });

  deps.logger.log("info", "listening", { path: `http://127.0.0.1:${effectiveConfig.port}` });

  // Human-readable ready banner.
  const ollamaCount = routableOllamaModels(readModelsSnapshot(effectiveConfig, home)?.snapshot).length;
  errOut(`\nsubswitch ready — http://127.0.0.1:${effectiveConfig.port}`);
  for (const id of PROVIDER_IDS) errOut(formatServeProviderBanner(effectiveConfig, id, ollamaCount));
  const terms = serveTermsNotice(effectiveConfig);
  if (terms !== undefined) errOut(terms);
  for (const entry of deps.modelRedirects.rules) errOut(formatRedirectBanner(entry));
  if (effectiveConfig.codexIngress.enabled) {
    errOut(effectiveConfig.codexIngress.claude.enabled ? "  codex ingress  OpenAI passthrough + Claude model routing (HTTP/WebSocket)" :
      "  codex ingress  native OpenAI passthrough (HTTP/WebSocket); Claude translation unavailable");
  }
  errOut(`  run \`subswitch doctor\` to verify setup\n`);

  if (recorder) errOut("  limit observations: " + recorder.directory + " (view with subswitch limits --json)\n");
};

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

const doctorJson = async (loaded: ReturnType<typeof loadConfig>): Promise<void> => {
  if (!loaded.ok) {
    errOut(`subswitch: config ${loaded.error.reason}`);
    process.exitCode = 2;
    return;
  }
  const vetted = vetConfig(loaded.value.config, noopLogger);
  if (!vetted.ok) {
    errOut(`subswitch: config ${vetted.reason}`);
    process.exitCode = 2;
    return;
  }
  const report = await runDoctorJson(loaded.value, liveDoctorJsonDeps());
  if (!report.ok) {
    fail(`doctor ${report.error}`);
    return;
  }
  process.stdout.write(report.value, (error) => process.exit(error ? 1 : 0));
};

const prepareCursorCommand = ({ providers: { cursor }, port }: Config) =>
  cursor.optedIn ? liveCursorCommandDeps({ binaryPath: cursor.binaryPath, port }) : undefined;

const devinCommandDeps = (home: string, env: Readonly<NodeJS.ProcessEnv>) => ({
  stateDir: subswitchStatePath(env, home), runner: (binaryPath: string | undefined) => liveDevinRunner(binaryPath, { home, env }),
});

const doctor = async (result: LoadConfigResult, client: Client): Promise<void> => {
  const color = resolveColorEnabled(
    process.env as Record<string, string | undefined>,
    process.stdout.isTTY === true,
  );

  // Doctor gets the Kimi store maker and the clock, not the fetch, so it can not renew a sign-in.
  const { openStore, now } = liveKimiStoreDeps();
  const keyReaders = liveApiKeyReaderDeps();
  process.exitCode = client === "codex" ? 0 : await runDoctor(
    result.config,
    result.configPaths.length ? result.configPaths.join(" + ") : result.configPath,
    result.fileFound,
    {
      write: out,
      readAuthFile: (path) => readFile(path, "utf8"),
      togetherKeyReader: keyReaders.together,
      ...(directRequestable(result.config, "zai") ? { zaiKeyReader: keyReaders.zai } : {}),
      kimiStore: { openStore, now },
      ollama: liveOllamaDoctorDeps(),
      cursorRunner: await prepareCursorCommand(result.config),
      agy: liveAgyDoctorDeps(result.config),
      devin: devinCommandDeps(homedir(), process.env),
      httpGet: makeLiveHttpGet(),
      tlsConnect: makeLiveTlsConnect(),
      color,
      listAgentFiles: makeLiveListAgentFiles(),
      readTextFile: makeLiveReadTextFile(),
    },
    // A provider with a block or an active redirect target can cause a nonzero exit code.
    result.configuredProviders,
  );
  if (client === "codex" || (client === "all" && result.config.codexIngress.claude.enabled)) {
    const { runCodexDoctor } = await import("./codex-doctor.js");
    process.exitCode = Math.max(Number(process.exitCode ?? 0), await runCodexDoctor(result.config, out, { color }));
  }
};

// ---------------------------------------------------------------------------
// Print model aliases and local models, or a JSON report.
// ---------------------------------------------------------------------------

function readModelsSnapshot(config: Config, home = homedir()) {
  if (!directRequestable(config, "ollama")) return undefined;
  const address = formatOllamaAddress(config.providers.ollama.address);
  return { address, snapshot: readOllamaSnapshot(subswitchStatePath(process.env, home), address) };
}

/**
 * Output model registry as machine-readable JSON.
 *
 * This function returns BEFORE resolveColorEnabled is called so that FORCE_COLOR
 * in the environment never affects JSON output (structural: not conditional). [7b]
 *
 * Never writes credentials, tokens, PII, or secrets. [compliance]
 */
const modelsJson = (result: LoadConfigResult, client: Client): void => {
  const { config, configPath, fileFound } = result;
  const agyOn = providerState("agy", config.providers.agy).requestable;
  const devinOn = directRequestable(config, "devin");
  const rows = buildModelRows(MODEL_REGISTRY, aliasesByProvider(config))
    .filter(({ provider }) => provider !== "zai")
    .map(row => isRemovedProvider(row.provider) || (row.provider === "agy" && !agyOn) ? { ...row, routable: false } : row);

  const payload = {
    kind: "models",
    schemaVersion: 1,
    subswitchVersion: SUBSWITCH_VERSION,
    name: SUBSWITCH_NAME,
    fallbackProvider: "anthropic",
    configPath,
    // Reported straight from the load that produced `models`, so the flag always
    // describes the config those rows were actually built from.
    configFileFound: fileFound,
    // enumerateDestinations provides the single topology source shared with the health
    // endpoint — Anthropic (passthrough) first, then registered providers.  (ARCH-04)
    providers: modelProviderRows(enumerateDestinations(config)).filter(({ id }) => id !== "zai" && id !== "ollama"),
    models: rows,
    modelRedirects: modelRedirectRows(config),
    cursor: cursorPolicy(config),
    ...(devinOn ? { devin: { qualifier: DEVIN_MODEL_QUALIFIER, ...devinRouteReport(devinOn),
      families: DEVIN_FAMILIES.map(({ id }) => id) } } : {}),
  };

  const reverse = { kind: "models", schemaVersion: 2, client: "codex", subswitchVersion: SUBSWITCH_VERSION,
    fallbackProvider: "codex", enabled: config.codexIngress.enabled && config.codexIngress.claude.enabled,
    models: claudeModelRows(config.codexIngress.claude.aliases) };
  const catalogs = { "claude-code": payload, codex: reverse } satisfies Record<ClientId, object>;
  if (client === "all") {
    out(JSON.stringify({ kind: "models", schemaVersion: 2, client: "all", clients: catalogs }));
    return;
  }
  out(JSON.stringify(catalogs[client]));
};

const cursorModelsLine = async ({ providers: { cursor }, port }: Config): Promise<string> => {
  const prefix = `  ${CURSOR_MODEL_QUALIFIER}<model-id>`;
  const state = providerState("cursor", cursor);
  switch (state.kind) {
    case "auto": return `${prefix}  →  auto (no block)`;
    case "off": return `${prefix}  →  turned off (enabled: false)`;
    case "removed": return `${prefix}  →  removed`;
    case "configured": break;
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
  const ready = await liveCursorCommandDeps({ binaryPath: cursor.binaryPath, port });
  const { allowPaidModels } = cursor;
  const mode = allowPaidModels ? "paid models allowed" : "base pool only";
  const summary = `${prefix}  →  ${mode}`;
  if (!ready.ok) return `${summary}; ${CURSOR_ERRORS[ready.error].text}`;
  const catalog = await readCursorModels(ready.value.runner);
  if (!catalog.ok) return `${summary}; model list unknown`;

  const base: string[] = [];
  const paid: string[] = [];
  for (const id of catalog.value) {
    const billing = cursorBillingState(cursorBilling(id));
    if (billing === "pool") base.push(`${CURSOR_MODEL_QUALIFIER}${id}`);
    else if (billing === "paid-only" && allowPaidModels) paid.push(`${CURSOR_MODEL_QUALIFIER}${id}`);
  }
  const groups: string[] = [];
  if (base.length > 0) groups.push(`base pool: ${base.join(", ")}`);
  if (paid.length > 0) groups.push(`paid: ${paid.join(", ")} (can incur charges)`);
  return `${summary}; ${groups.length > 0 ? groups.join("; ") : "no eligible models listed"}`;
};

const models = async (config: Config, client: Client): Promise<void> => {
  if (client === "all") { for (const id of selectedClients(client)) await models(config, id); return; }
  if (client === "codex") {
    out(`subswitch models — Codex → Claude (${config.codexIngress.enabled && config.codexIngress.claude.enabled ? "enabled" : "disabled"})`);
    for (const row of claudeModelRows(config.codexIngress.claude.aliases)) out(`  ${row.id}${row.aliases.length ? `  ${row.aliases.join(", ")}` : ""}`);
    return;
  }
  const color = resolveColorEnabled(
    process.env as Record<string, string | undefined>,
    process.stdout.isTTY === true,
  );
  const pc = createColors(color);

  const lines = formatModelsReport({
    registry: MODEL_REGISTRY,
    aliasesByProvider: aliasesByProvider(config),
    isRemoved: isRemovedProvider,
    isDisabled: id => id === "agy" && !providerState("agy", config.providers.agy).requestable,
  });

  out("subswitch models");
  if (lines.length === 0) out("  (no aliases configured)");
  for (const line of lines) {
    // Colorize the status and source columns while keeping the already-aligned text intact.
    const colorized = line
      .replace("enabled", pc.green("enabled"))
      .replace("disabled", pc.dim("disabled"))
      .replace("(config)", pc.yellow("(config)"))
      .replace("(derived)", pc.dim("(derived)"))
      .replace("(direct)", pc.dim("(direct)"));
    out(`  ${colorized}`);
  }
  out(formatServeProviderBanner(config, "agy"));
  out(await cursorModelsLine(config));
  if (directRequestable(config, "devin")) {
    out("  Devin families. Subswitch does not know what the account offers.");
    for (const { id } of DEVIN_FAMILIES) out(`  ${DEVIN_MODEL_QUALIFIER}${id}`);
  }
  const local = readModelsSnapshot(config);
  if (local !== undefined) {
    const models = routableOllamaModels(local.snapshot);
    for (const { name, numCtx } of models) out(`  ollama:${name}  (context ${numCtx})`);
    if (models.length === 0) {
      const hasSavedModels = local.snapshot.ok && local.snapshot.value.rows.length > 0;
      if (!hasSavedModels && !detectOllamaInstall(local.address, liveOllamaDoctorDeps().binaryFs).ok) {
        const { text, hint } = OLLAMA_ERRORS.not_installed;
        out(`  ${text} ${hint}`);
      } else {
        out("  No checked Ollama models. The relay fills this list after it reads the local server.");
      }
    }
  }
  // Any id with the together: prefix routes, so the vetted rows above are not the whole set.
  out(`  together:<model-id>  →  any Together AI model (pass-through; output cap ${config.providers.together.outputCap} tokens)`);
};

// ---------------------------------------------------------------------------
// init dispatch (A3.22 — single unified dispatch)
// ---------------------------------------------------------------------------

const runInit = async (command: Extract<CliCommand, { kind: "init" }>): Promise<void> => {
  const projectDir = process.cwd();
  const fsDeps = makeRealFsDeps();
  const env = process.env as Record<string, string | undefined>;

  if (command.client !== "claude-code") {
    const decision = resolveInitDispatch(process.stdin.isTTY === true, process.stdout.isTTY === true, "CI" in env, command.yes);
    if (!command.dryRun && decision === "refuse") { fail("no interactive terminal detected. Re-run with --yes, or preview with --dry-run."); return; }
    let port = command.flags.port;
    if (!command.dryRun && decision === "interactive") {
      const prompts = await makeClackPrompts(); prompts.intro("SubSwitch setup");
      const selected = await prompts.text({ message: "Proxy port", initialValue: port ?? String(DEFAULT_PORT), validate: value => PortSchema.safeParse(value).success ? undefined : "Use a port between 1 and 65535" });
      if (prompts.isCancel(selected)) { prompts.cancel("Setup cancelled"); process.exitCode = 1; return; }
      port = String(selected);
    }
    const { runCodexInit } = await import("./codex-init.js");
    const result = await runCodexInit({ client: command.client, dryRun: command.dryRun,
      ...(port === undefined ? {} : { port }), ...(command.flags.settingsTarget === undefined ? {} : { settingsTarget: command.flags.settingsTarget }),
    }, fsDeps, env, projectDir, out);
    if (!result.ok) fail(result.error.message);
    return;
  }

  // --dry-run: always use non-interactive planning path; no TTY check required
  // because it writes nothing — the fail-closed contract only protects writes. [F34]
  if (command.dryRun) {
    process.exitCode = await runInitDryRun(command.flags, projectDir, fsDeps, out, errOut);
    return;
  }

  const decision = resolveInitDispatch(
    process.stdin.isTTY === true,
    process.stdout.isTTY === true,
    "CI" in env,
    command.yes,
  );

  if (decision === "interactive") {
    const prompts = await makeClackPrompts();
    process.exitCode = await runInitInteractive(projectDir, fsDeps, env, prompts, command.flags);
  } else if (decision === "non-interactive") {
    process.exitCode = await runInitNonInteractive(command.flags, projectDir, fsDeps, out, errOut);
  } else {
    // refuse: non-TTY / CI without --yes — fail closed, no files written [F18]
    fail(
      "no interactive terminal detected. Re-run with --yes to accept defaults " +
        "(optionally with --port / --settings-target), or run in an interactive shell.",
    );
  }
};

// ---------------------------------------------------------------------------
// main — exhaustive switch with never guard
// ---------------------------------------------------------------------------

const runStop = (home: string, uid: number | undefined, port?: string, label?: string): Promise<0 | 1> => stopRelay({
  home, uid, port, pid: process.pid, ppid: process.ppid,
  ...(label === undefined ? {} : { label }),
  kill: (pid, signal) => process.kill(pid, signal), requestHealth: requestLoopbackHealth,
  clock: { now: Date.now, monotonic: () => performance.now() }, sleep, loadConfig, out, errOut,
});

const main = async (): Promise<void> => {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (!parsed.ok) {
    fail(parsed.error.message);
    return;
  }

  const command = parsed.value;

  switch (command.kind) {
    case "help":
      out(USAGE);
      return;

    case "version":
      out(SUBSWITCH_VERSION);
      return;

    case "init":
      await runInit(command);
      return;

    case "login": {
      const home = homedir();
      const uid = process.getuid?.();
      process.exitCode = await runLogin(command.command, {
        ...liveLoginKeychainDeps(home), cwd: process.cwd(), platform: process.platform, env: process.env,
        isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
        prompts: () => makeClackPrompts({ cancelOnEof: true }), fs: makeRealFsDeps({ privateTarget: true }), write: out,
        validateConfig: config => vetConfig(config, noopLogger).ok,
        serviceConfigPath: () => process.platform === "darwin" && uid !== undefined ? installedServiceConfigPath(home, uid) : undefined,
        checkAgyVersion: binaryPath => checkAgyLoginVersion(binaryPath, home, process.env),
        devin: devinCommandDeps(home, process.env),
      });
      return;
    }

    case "serve": {
      const managedBy = process.env["SUBSWITCH_MANAGED_BY"];
      if (managedBy !== undefined && managedBy !== "detach" && managedBy !== "launchd") {
        fail("SUBSWITCH_MANAGED_BY must be unset, detach or launchd");
        return;
      }
      if (command.takeover && (!process.connected || process.send === undefined)) {
        fail("takeover requires an IPC channel");
        return;
      }
      if (command.takeover && (command.detach || managedBy === "launchd" || command.port === undefined)) {
        fail("takeover requires --port and cannot use detach or launchd");
        process.disconnect?.();
        return;
      }
      if (command.detach) {
        process.exitCode = await detachRelay({
          platform: process.platform, home: homedir(),
          verbose: command.verbose, quiet: command.quiet,
          ...(command.port === undefined ? {} : { port: command.port }),
          node: { execPath: process.execPath, execArgv: process.execArgv, entry: process.argv[1], env: process.env },
          clock: { now: () => performance.now(), after: (ms, run) => {
            const timer = setTimeout(run, ms);
            return () => clearTimeout(timer);
          } },
          plistExists: existsSync, spawn: spawnRelay, classify: classifyRelay, readRecord: readRelayRecord, loadConfig, out, errOut, fail,
        });
        return;
      }
      if (managedBy === "launchd") truncateLaunchdStderr();
      const reload = prepareConfigReload(serveConfigSource(managedBy));
      if (!reload.ok) {
        fail(reload.error.message);
        return;
      }
      await serve(reload.value, command.verbose, command.quiet, managedBy ?? "foreground", command.port, command.takeover);
      return;
    }

    case "stop":
      process.exitCode = await runStop(homedir(), process.getuid?.(), command.port, command.label);
      return;

    case "restart":
      process.exitCode = await restartRelay({
        home: homedir(), port: command.port, pid: process.pid, version: SUBSWITCH_VERSION,
        execPath: process.execPath, entry: process.argv[1],
        ...(command.label === undefined ? {} : { label: command.label }),
        kill: (pid, signal) => process.kill(pid, signal), requestHealth: requestLoopbackHealth,
        clock: { now: Date.now, monotonic: () => performance.now() }, sleep, loadConfig, out, errOut,
      });
      return;

    case "service": {
      const platform = process.platform;
      if (platform !== "darwin") { fail("the service needs launchd on macOS"); return; }
      const uid = process.getuid?.();
      if (uid === undefined) { fail("the service needs a user ID"); return; }
      const home = homedir();
      const deps: ServiceDeps = {
        home, uid, platform, execPath: process.execPath, entry: process.argv[1] ?? "",
        runner: runLaunchctl, probe: classifyRelay, stop: (port) => runStop(home, uid, String(port)),
        vet: vetConfig, logger: noopLogger, monotonic: () => performance.now(), sleep, out, errOut,
      };
      if (command.action === "install") {
        const ca = process.env["NODE_EXTRA_CA_CERTS"];
        process.exitCode = await installService({
          ...deps,
          ...(command.port === undefined ? {} : { port: command.port }),
          ...(command.configPath === undefined ? {} : { configPath: command.configPath }),
          ...(ca === undefined ? {} : { nodeExtraCaCerts: ca }),
        });
      } else {
        process.exitCode = await uninstallService(deps);
      }
      return;
    }

    case "doctor": {
      const configResult = loadConfig();
      if (command.json) return doctorJson(configResult);
      if (!configResult.ok) {
        fail(configResult.error.message);
        return;
      }
      await doctor(configResult.value, command.client);
      return;
    }

    case "models": {
      const configResult = loadConfig();
      if (!configResult.ok) {
        fail(configResult.error.message);
        return;
      }
      // JSON branch returns before resolveColorEnabled — FORCE_COLOR cannot bleed into JSON. [7b]
      if (command.json) {
        if (command.schemaVersion === 3) { out(JSON.stringify(routingDiscovery(configResult.value.config, command.client))); return; }
        if (command.schemaVersion === 4) {
          const { config } = configResult.value;
          out(JSON.stringify(buildPickerCatalog(config, readModelsSnapshot(config)?.snapshot)));
          return;
        }
        modelsJson(configResult.value, command.client);
        return;
      }
      await models(configResult.value.config, command.client);
      return;
    }
    case "limits": {
      const loaded = command.port === undefined ? loadConfig() : undefined;
      const parsedPort = command.port === undefined ? { success: true, data: loaded?.ok ? loaded.value.config.port : DEFAULT_PORT } : PortSchema.safeParse(command.port);
      if (!parsedPort.success) { fail("invalid --port: expected an integer between 1 and 65535"); return; }
      const directory = limitDirectory(parsedPort.data!);
      const records = await readLimitObservations(directory);
      if (command.json) out(JSON.stringify({ schemaVersion: 1, directory, records }));
      else {
        out("Limit observations: " + directory);
        if (!records.length) out("No recorded upstream failures.");
        for (const record of records) out(record.observedAt + " " + record.context.product + " " + record.transport +
          " status=" + (record.status ?? "unknown") + " candidate=" + record.candidate + " body=" + record.bodyState);
        out("Use subswitch limits --json to inspect sanitized envelopes and reset/retry headers.");
      }
      return;
    }
    case "run-action": {
      const loaded = loadConfig({ allowProjectPort: false }); if (!loaded.ok) { fail(loaded.error.message); return; }
      process.exitCode = await runAction(loaded.value.config, command.client, command.native, command.conversation);
      return;
    }

    default: {
      const _exhaustive: never = command;
      fail(`unreachable command: ${JSON.stringify(_exhaustive)}`);
    }
  }
};

// Any escaped rejection must still produce the clean `subswitch: <message>` contract
// on stderr rather than a raw Node stack trace.
void main().catch((cause: unknown) => {
  fail(cause instanceof Error ? cause.message : String(cause));
});
