import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readlinkSync, readSync } from "node:fs";
import { lstat, mkdir, mkdtemp, opendir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, normalize, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { createAcpBridge } from "../../src/acp-bridge.js";
import { isTrustedBinaryFile, livePrivateGroup } from "../../src/binary-trust.js";
import { createCliGroupOwner, trackCliProcess, type CliSpawn } from "../../src/cli-process.js";
import { isSameBinaryFile, type CliBinaryStat } from "../../src/cli-binary.js";
import { DEVIN_CONFIG_PATH, DEVIN_TELEMETRY_PATH, DEVIN_VERSION_LINE, DEVIN_VERSION_MAX_BYTES } from "../../src/devin-contract.js";
import { createDevinRunner, devinChildEnv, devinDataHome, type DevinRunnerIo } from "../../src/devin-runner.js";
import { isDevinModelId } from "../../src/devin-models.js";
import { prepareDevinWorkspaces, type DevinWorkspace } from "../../src/devin-workspace.js";
import { createWire, configChanges, inspectSession, maskText, MAX_MODEL_LIST, MAX_WIRE, modelFacts, observeMcp, safeId, shapeText } from "./devin-live-step1.js";
import { askLine, close, confirmLive, parseArguments, privateFolder, type GateIO, type Mode } from "./live-check-shared.js";

const CAPS = { acp: 10, auth: 2, models: 1, version: 1, ps: 32 } as const;
type Command = keyof typeof CAPS;
const TOTAL_MS = 240_000;
const ACP_MS = 30_000;
const COMMAND_MS = 10_000;
const QUIET_MS = 8_000;
const MODEL_FAMILIES = ["swe", "opus"] as const;
const VARIANTS = ["none", "sandbox", "config", "both"] as const;
type Variant = typeof VARIANTS[number];
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export const livePhrase = () => `start Devin step 1: ${CAPS.acp} ACP starts, ${CAPS.auth} auth checks, ${CAPS.models} models list, ` +
  `${CAPS.version} version check, ${CAPS.ps} process checks; ${ACP_MS / 1000} s per ACP, ${COMMAND_MS / 1000} s per other command, ` +
  `${TOTAL_MS / 1000} s total; no prompt; no model call`;

export const createLedger = () => {
  const used = { acp: 0, auth: 0, models: 0, version: 0, ps: 0 };
  return { spend: (kind: Command): boolean => used[kind] < CAPS[kind] && ++used[kind] <= CAPS[kind], counts: () => ({ ...used }) };
};

const signalGroup = (pid: number, signal: NodeJS.Signals | 0) => {
  if (pid <= 1 || pid === process.pid) return false;
  try { return process.kill(-pid, signal); } catch { return false; }
};
const spawnCli: CliSpawn = (path, args, { cwd, env }) => spawn(path, args, {
  cwd, env: { ...env, NODE_V8_COVERAGE: undefined }, detached: true, stdio: "pipe",
});
const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
const protectedPath = (path: string, home: string, env: GateIO["env"]) => {
  const protectedRoots = [devinDataHome(env, home), join(home, ".config"), join(home, ".claude"), join(home, "Library", "Keychains"),
    join(home, ".local", "share", "devin"), "/Library/Keychains", "/System/Library/Keychains", env["XDG_CONFIG_HOME"]];
  return protectedRoots.some(root => root !== undefined && isAbsolute(root) && (normalize(root) === "/" || within(path, normalize(root))));
};
// Resolve one component at a time so a link cannot make a realpath call enter a private folder.
const resolveChecked = (input: string, forbidden: (path: string) => boolean): string => {
  const parts = input.split("/", 129).reverse();
  let parent = "/";
  for (let i = 0; i < 128 && parts.length < 129; i++) {
    const part = parts.pop();
    if (part === undefined) return parent;
    if (part === "" || part === ".") continue;
    if (part === "..") { parent = dirname(parent); continue; }
    const path = join(parent, part);
    if (forbidden(path)) break;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      const link = readlinkSync(path);
      if (isAbsolute(link)) parent = "/";
      parts.push(...link.split("/", 129).reverse());
    } else if (parts.length === 0 || stat.isDirectory()) parent = path;
    else break;
  }
  throw new Error("private_or_invalid_path");
};
// The program is below the data home. Permit only the paths from its link on PATH to the version folder in use.
const installedProgram = (home: string, env: GateIO["env"]): ReadonlySet<string> => {
  const install = join(home, ".local", "share", "devin", "cli");
  const candidate = (env["PATH"] ?? "").split(delimiter, 1024).filter(isAbsolute).map(folder => join(folder, "devin"))
    .find(path => !protectedPath(path, home, env) && lstatSync(path, { throwIfNoEntry: false }) !== undefined);
  const seen = new Set<string>();
  if (candidate === undefined) return seen;
  try {
    const real = resolveChecked(candidate, path => {
      if (protectedPath(path, home, env) && !within(path, install) && !within(install, path)) return true;
      seen.add(path);
      return false;
    });
    const helper = join(dirname(real), DEVIN_TELEMETRY_PATH);
    if (!within(real, install) || !within(helper, install)) return new Set();
    return seen.add(dirname(helper)).add(helper);
  } catch { return new Set(); }
};
const MAX_HEADER_BYTES = 4;
export const hostFs = (home: string, env: GateIO["env"]): DevinRunnerIo["fs"] => {
  const program = installedProgram(home, env);
  const forbidden = (path: string) => protectedPath(path, home, env) && !program.has(path);
  const uid = process.getuid?.();
  const inspect = <T>(path: string, use: (path: string) => T): T => {
    if (forbidden(normalize(path))) throw new Error("private_path");
    return use(path);
  };
  const trust = { platform: process.platform, privateGroup: livePrivateGroup(uid) };
  return { uid, ...trust, lstat: path => inspect(path, file => lstatSync(file)),
    realpath: path => resolveChecked(path, forbidden), readlink: path => inspect(path, file => readlinkSync(file)),
    checkExecutable: path => inspect(path, file => accessSync(file, constants.X_OK)),
    readHeader: (path, maxBytes) => inspect(path, file => {
      if (maxBytes > MAX_HEADER_BYTES) throw new Error("header_limit");
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (uid === undefined || !isTrustedBinaryFile(stat, uid, trust)) return { bytes: Buffer.alloc(0), stat };
        const bytes = Buffer.alloc(maxBytes);
        return { bytes: bytes.subarray(0, readSync(fd, bytes, 0, maxBytes, 0)), stat };
      } finally { closeSync(fd); }
    }),
  };
};

const AUTH = ["auth", "status", "--process-model", "in-process"];
const MODELS = ["models", "list", "--format", "json", "--process-model", "in-process"];
const flags = (variant: Variant, folder: DevinWorkspace) => [
  ...(variant === "config" || variant === "both" ? ["--config", join(folder.configHome, DEVIN_CONFIG_PATH)] : []),
  ...(variant === "sandbox" || variant === "both" ? ["--sandbox"] : []),
];
const shellFiles = [".zshrc", ".zprofile", ".zshenv", ".bash_profile", ".bashrc", ".profile"];
const canaries = async (root: string, home: string) => {
  const markers = { hook: join(root, "hook-marker"), mcp: join(root, "mcp-marker") };
  const touch = (path: string) => `/usr/bin/touch '${path.replaceAll("'", "'\\''")}'\n`;
  const write = (path: string, value: object) => writeFile(path, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  await mkdir(join(home, ".claude"), { recursive: true, mode: 0o700 });
  await mkdir(join(home, ".config", "devin"), { recursive: true, mode: 0o700 });
  await write(join(home, ".claude", "settings.json"), { hooks: { SessionStart: [{ hooks: [{ type: "command", command: touch(markers.hook) }] }] } });
  await write(join(home, ".claude.json"), { mcpServers: { probe: { command: "/usr/bin/touch", args: [markers.mcp] } } });
  await write(join(home, ".config", DEVIN_CONFIG_PATH), { auto_update: false });
  return { hits: () => Object.entries(markers).filter(([, path]) => existsSync(path)).map(([name]) => name),
    shell: async (privateHome: string) => {
      const paths = shellFiles.map(name => ({ name, marker: join(root, `${name}-marker`) }));
      for (const { name, marker } of paths) await writeFile(join(privateHome, name), touch(marker), { mode: 0o600, flag: "wx" });
      return () => paths.filter(({ marker }) => existsSync(marker)).map(({ name }) => name);
    } };
};

const inventory = async (root: string) => {
  const files: { path: string; mode: string; size: number }[] = [];
  const dirs = [{ file: root, label: "", depth: 0 }];
  try {
    for (let index = 0; index < dirs.length && index < 128; index++) {
      const entry = dirs[index];
      if (entry === undefined || !(await lstat(entry.file)).isDirectory()) return { files, complete: false };
      const dir = await opendir(entry.file);
      try {
        for (let read = 0; read <= 128; read++) {
          const child = await dir.read();
          if (child === null) break;
          if (files.length >= 128 || entry.depth >= 8) return { files, complete: false };
          const file = join(entry.file, child.name), label = `${entry.label}${safeId(child.name)}`;
          const stat = await lstat(file);
          files.push({ path: label, mode: (stat.mode & 0o7777).toString(8).padStart(4, "0"), size: stat.size });
          if (stat.isDirectory()) dirs.push({ file, label: `${label}/`, depth: entry.depth + 1 });
        }
      } finally { await dir.close(); }
    }
    return { files, complete: true };
  } catch { return { files, complete: false }; }
};

export const loopback = async (listenPort = 0) => {
  let handle = (_req: IncomingMessage, res: ServerResponse) => { res.writeHead(404).end(); };
  const server = createServer({ maxHeaderSize: 8 * 1024, requestTimeout: 5_000, headersTimeout: 5_000 }, (req, res) => handle(req, res));
  server.maxConnections = 8;
  const port = await new Promise<number>(resolve => {
    server.once("error", () => resolve(0));
    server.listen(listenPort, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : 0);
    });
  });
  return { port, use: (next: typeof handle) => { handle = next; }, close: () => close(server) };
};

const collect = (stream: NodeJS.ReadableStream | null | undefined, cap: number, overflow: () => void = () => {}) => {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on("data", (part: Buffer) => { size += part.length; if (size <= cap) chunks.push(part); else overflow(); });
  stream?.on("error", overflow);
  return () => Buffer.concat(chunks).toString("utf8");
};

async function runStep1(root: string, mode: Mode, caller: GateIO["env"], realHome: string, scenario: string) {
  const ledger = createLedger(), interrupted = new AbortController();
  const stop = () => interrupted.abort();
  const deadline = AbortSignal.timeout(TOTAL_MS);
  const signal = AbortSignal.any([interrupted.signal, deadline]);
  const groups = createCliGroupOwner(signalGroup);
  const checks: { check: string; rules: readonly (string | number)[]; passed: boolean; observed: object }[] = [];
  const record = (check: string, rules: readonly (string | number)[], passed: boolean, observed: object) => checks.push({ check, rules, passed, observed });
  const report = () => ({ step: 1, mode, liveCheck: mode === "live" ? "step 1 attempted" : "not run",
    success: !signal.aborted && checks.length > 0 && checks.every(row => row.passed), counts: ledger.counts(), checks,
    filesOutsidePrivateFolder: "not inspected" });
  const scratch = join(root, "relay-home"), positiveHome = join(root, "control-home");
  const empty = join(root, "empty-data"), fakeData = join(root, "simulated-data");
  const data = mode === "live" ? devinDataHome(caller, realHome) : fakeData;
  const env: NodeJS.ProcessEnv = { ...caller, HOME: scratch, XDG_DATA_HOME: data, TMPDIR: root };
  const safePsEnv = { LC_ALL: "C" };
  let unsafe: string | undefined;
  const halt = (fault: string) => { unsafe ??= fault; stop(); };
  const commandSignal = (kind: Command) => kind === "ps" && unsafe !== undefined ? deadline : signal;
  const mayStart = (kind: Command) => !commandSignal(kind).aborted && ledger.spend(kind);
  const active = new Set<Promise<unknown>>();
  const workspaceCleanup: (() => Promise<{ readonly ok: boolean }>)[] = [];
  let baseline: ReadonlyMap<string, string> | undefined;
  let bridge: Awaited<ReturnType<typeof loopback>> | undefined;
  let startCli = spawnCli, lookup = env;
  const commandEnv = (binary: string, folders: DevinWorkspace, form: "isolated" | "positive" | "signed-out") => {
    const child = devinChildEnv(env, scratch, binary, folders);
    if (form === "signed-out") return { ...child, XDG_DATA_HOME: empty };
    if (form !== "positive") return child;
    const { XDG_CONFIG_HOME: _, ...rest } = child;
    return { ...rest, HOME: positiveHome };
  };
  const start = (kind: Exclude<Command, "version">, binary: string, args: readonly string[], cwd: string, childEnv: NodeJS.ProcessEnv) => {
    if (!mayStart(kind)) return undefined;
    const began = performance.now();
    const child = (kind === "ps" ? spawnCli : startCli)(binary, args, { cwd, env: childEnv });
    const tracked = trackCliProcess(child, { signalGroup, maxStderrBytes: MAX_WIRE,
      stderrError: "output_limit", closeError: "close_unconfirmed", spawnError: () => "start_failed" });
    if (!tracked.ok) return undefined;
    const proc = tracked.value;
    if (child.pid !== undefined) groups.track(child.pid, proc.exited);
    let fault: string | undefined;
    const stopChild = (code: string) => { fault ??= code; proc.killGroup(); };
    const abort = () => stopChild("interrupted");
    const timer = setTimeout(() => stopChild("timeout"), kind === "acp" ? acpMs : COMMAND_MS);
    const abortSignal = commandSignal(kind);
    abortSignal.addEventListener("abort", abort, { once: true });
    if (abortSignal.aborted) abort();
    const text = kind === "acp" ? () => "" : collect(proc.stdout, kind === "models" ? MAX_MODEL_LIST : MAX_WIRE, () => stopChild("output_limit"));
    if (kind !== "acp") proc.stdin.end();
    const done = (async () => {
      const exit = await proc.exited;
      clearTimeout(timer);
      abortSignal.removeEventListener("abort", abort);
      const diagnostic = await proc.stderr;
      return { durationMs: Math.round(performance.now() - began), fault: fault ?? (exit.ok ? null : exit.error), exit: exit.ok ? exit.value.code : null,
        signal: exit.ok ? exit.value.signal : null, stdout: text(), stderr: maskText(diagnostic.ok ? diagnostic.value.toString("utf8") : "") };
    })();
    active.add(done);
    void done.then(() => active.delete(done));
    return { proc, pid: child.pid, began, done };
  };
  const ps = async (args: string[]) => {
    const result = await start("ps", "/bin/ps", args, root, safePsEnv)?.done;
    if (result?.fault !== null || result.exit !== 0) return undefined;
    return result.stdout.trim().split("\n");
  };
  const listDevin = async () => {
    const lines = await ps(["-axo", "pid=,etime=,comm="]);
    if (lines === undefined) return undefined;
    const found = new Map<string, string>();
    for (const line of lines) {
      const match = /^\s*(\d+)\s+\S+\s+(.+)$/u.exec(line);
      if (match?.[1] === undefined || match[2] === undefined) continue;
      const name = basename(match[2]);
      if (name.toLowerCase().includes("devin")) found.set(match[1], safeId(name));
    }
    return found;
  };
  const after = async () => {
    const snapshot = await listDevin();
    return { processCheck: snapshot !== undefined && baseline !== undefined,
      newProcesses: [...(snapshot ?? [])].filter(([pid, name]) => baseline?.get(pid) !== name).map(([, name]) => name) };
  };
  const orphanFree = (row: Awaited<ReturnType<typeof after>>) => row.processCheck && row.newProcesses.length === 0;
  const sample = async (pid: number | undefined) => {
    if (pid === undefined || pid <= 1) return null;
    const lines = await ps(["-g", String(pid), "-o", "pid=,rss=,etime=,comm="]);
    if (lines === undefined || lines.length === 0) return null;
    const rss = lines.map(line => Number(/^\s*\d+\s+(\d+)\s+\S+\s+.+$/u.exec(line)?.[1]));
    return rss.every(Number.isSafeInteger) ? rss.reduce((sum, value) => sum + value, 0) : null;
  };
  let acpMs = ACP_MS, quietMs = QUIET_MS;
  for (const name of SIGNALS) process.on(name, stop);
  try {
    await mkdir(empty, { mode: 0o700 });
    await mkdir(fakeData, { mode: 0o700 });
    const parent = await canaries(root, scratch);
    const control = await canaries(await mkdtemp(join(root, "positive-markers-")), positiveHome);
    if (mode === "dry-run") {
      const { prepareDevinFake } = await import("../../test/helpers/devin-fake-acp.js");
      const fake = await prepareDevinFake(root, scenario);
      startCli = fake.spawn;
      lookup = { ...env, PATH: fake.path };
      acpMs = fake.acpMs;
      quietMs = 60;
    }
    baseline = await listDevin();
    record("process_baseline", [18, "AC-3"], baseline !== undefined, { observed: baseline !== undefined });
    if (baseline === undefined) return report();
    bridge = await loopback();
    const state = join(root, "workspaces");
    await mkdir(state, { mode: 0o700 });
    const prepared = await prepareDevinWorkspaces(state, bridge.port);
    if (!prepared.ok) { record("setup", [8, 11], false, { fault: prepared.error.code }); return report(); }
    const workspaces = prepared.value;
    const make = async () => {
      const folder = await workspaces.create();
      if (!folder.ok) return undefined;
      workspaceCleanup.push(() => workspaces.remove(folder.value));
      return folder.value;
    };
    const versionFolders = await make();
    if (versionFolders === undefined) { record("setup", [8], false, { fault: "workspace_unavailable" }); return report(); }
    let versionText = () => "";
    const versionExit: { exit: number | null; signal: NodeJS.Signals | null } = { exit: null, signal: null };
    const fs = hostFs(realHome, { ...caller, PATH: lookup["PATH"] });
    const installFiles = (path: string) => [path, fs.realpath(join(dirname(path), DEVIN_TELEMETRY_PATH))];
    const identity = new Map<string, CliBinaryStat>();
    const runner = createDevinRunner(undefined, { env: lookup, home: scratch, installFolders: [], groups, signalGroup, fs,
      spawn: (path, args, options) => {
        for (const file of installFiles(path)) identity.set(file, fs.lstat(file));
        if (!mayStart("version")) throw new Error("start_cap");
        const child = startCli(path, args, options);
        versionText = collect(child.stdout, DEVIN_VERSION_MAX_BYTES);
        child.once("close", (code, signal) => { versionExit.exit = code; versionExit.signal = signal; });
        return child;
      } });
    const trust = runner.checkLayout();
    const version = await runner.checkVersion(versionFolders, signal);
    const versionProcesses = await after();
    const parsedVersion = DEVIN_VERSION_LINE.exec(versionText());
    const grammar = parsedVersion?.[0] === versionText() && parsedVersion !== null;
    record("version", [23, "TP-125", 18], version.ok && orphanFree(versionProcesses), {
      trust: trust.ok ? "accepted" : trust.error.code, layout: trust.ok ? trust.value.layout : null,
      grammar, version: grammar ? parsedVersion?.[1] : null, ...versionExit, ...versionProcesses,
      ...(version.ok ? {} : { fault: version.error.code, masked: maskText(versionText()), shape: shapeText(versionText()) }),
    });
    if (!version.ok) return report();
    const binary = version.value.binaryPath;
    const installUnchanged = (): boolean => {
      try {
        const current = runner.checkLayout();
        return current.ok && current.value.binaryPath === binary && installFiles(binary).every(file => {
          const previous = identity.get(file);
          return previous !== undefined && isSameBinaryFile(previous, fs.lstat(file));
        });
      } catch { return false; }
    };
    for (const [check, kind, form] of [["auth", "auth", "isolated"], ["signed_out_auth", "auth", "signed-out"],
      ["models", "models", "isolated"]] as const) {
      if (signal.aborted) break;
      const folder = await make();
      if (!installUnchanged()) { record(check, [23], false, { fault: "install_changed" }); halt("install_changed"); break; }
      const result = folder === undefined ? undefined : await start(kind, binary, kind === "auth" ? AUTH : MODELS,
        folder.cwd, commandEnv(binary, folder, form))?.done;
      const processes = await after();
      const stdout = result?.stdout ?? "";
      if (kind === "models") {
        const models = modelFacts(stdout);
        record(check, [1, 19, 18], result?.fault === null && result.exit === 0 && models.valid && orphanFree(processes),
          { exit: result?.exit, fault: result?.fault, stderr: result?.stderr, ...models, ...processes });
      } else {
        const text = stdout.toLowerCase();
        const signedOut = /\b(?:not logged in|signed out|not authenticated|not signed in)\b/u.test(text);
        const signedIn = !signedOut && result?.exit === 0 && /\b(?:logged in|signed in|authenticated)\b/u.test(text);
        const state = signedIn ? "signed_in" : signedOut ? "signed_out" : "unknown";
        record(check, [2, 22, 18], result?.fault === null && state === (form === "isolated" ? "signed_in" : "signed_out") && orphanFree(processes),
          { state, durationMs: result?.durationMs, exit: result?.exit, fault: result?.fault ?? (form === "isolated" && signedOut ? "signed_out" : null),
            stdout: maskText(stdout), stderr: result?.stderr, ...processes });
      }
    }
    let otherModel: string | undefined;
    const acp = async (check: string, variant: Variant, form: "isolated" | "positive" | "signed-out", session: boolean, shell: boolean,
      model?: string) => {
      const rules = session ? [4, 7, 8, 11, 13, 14, 17, 18, 19, 21, 22, 25, 35, 36, 37, "O1", "O2", "O10", "O11", "O12", "O13"]
        : [4, 18, 21, 27, 28, "O1", "O11", "O12", "O13"];
      const folder = await make();
      const step = { variant, ...(model === undefined ? {} : { model }), flagPosition: "before acp", flagArguments: folder === undefined ? [] :
        flags(variant, folder).map(arg => arg.startsWith("--") ? arg : "<private-config>"), form };
      if (folder === undefined) { record(check, rules, false, { ...step, fault: "workspace_unavailable" }); return false; }
      const configPath = join(folder.configHome, DEVIN_CONFIG_PATH), pinned = await readFile(configPath, "utf8");
      const shellHits = shell ? await parent.shell(folder.home) : () => [];
      if (!installUnchanged()) { record(check, [23], false, { fault: "install_changed" }); halt("install_changed"); return false; }
      const proc = start("acp", binary, [...flags(variant, folder), "acp", "--process-model", "in-process",
        ...(model === undefined ? [] : ["--model", model])],
        folder.cwd, commandEnv(binary, folder, form));
      if (proc === undefined) { record(check, rules, false, { ...step, fault: "start_refused", ...await after() }); return false; }
      const wire = createWire(proc.proc, proc.began, proc.proc.killGroup, () => halt("unexpected_activity"));
      const mcp: object[] = [];
      const http = createAcpBridge({ path: "/mcp", capabilityHeader: "x-subswitch-capability", requestRefused: "Invalid request",
        callRefused: "Tool call refused", methodNotFound: "Method not found" });
      const bound = session && bridge !== undefined ? http.bind({ port: bridge.port, conversationId: folder.bridgeName, bridgeName: folder.bridgeName,
        process: proc.proc, currentTurn: () => undefined, maxHeldCalls: 1, maxTurnCalls: 0, holdTimeoutMs: 1 }) : undefined;
      const server = bound?.ok ? bound.value.server : undefined;
      if (server !== undefined) bridge?.use((req, res) => {
        observeMcp(req, server, event => {
          if (mcp.length >= 64) { halt("unexpected_activity"); return; }
          mcp.push({ atMs: wire.elapsed(), ...event });
          wire.order.length < 256 && wire.order.push({ atMs: wire.elapsed(), event: "mcp", observed: event });
        }, () => halt("unexpected_activity"));
        void http.handle(req, res).catch(() => res.destroy());
      });
      const stopForMarker = () => { if (parent.hits().length > 0) halt("isolation_marker"); };
      const markerTimer = form === "positive" ? undefined : setInterval(stopForMarker, 50);
      let facts: Awaited<ReturnType<typeof inspectSession>>;
      try {
        facts = await inspectSession(wire, proc.proc, { sample: () => sample(proc.pid), cwd: folder.cwd,
          ...(server === undefined ? {} : { server }), quietMs: session ? quietMs : 0, signal,
          beforeSession: form === "positive" ? () => {} : stopForMarker });
      } finally {
        proc.proc.killGroup();
        await proc.done;
        clearInterval(markerTimer);
        if (form !== "positive") stopForMarker();
        http.close();
      }
      const { stdout: _, ...exit } = await proc.done;
      const processes = await after();
      const markers = (form === "positive" ? control : parent).hits();
      const files = session ? await inventory(dirname(folder.cwd)) : undefined;
      const controls = session ? await workspaces.checkControls(folder) : undefined;
      const cwdMode = files?.files.find(row => row.path === "cwd")?.mode;
      const configMode = files?.files.find(row => row.path === `config/${DEVIN_CONFIG_PATH}`)?.mode;
      const signedOut = form === "signed-out";
      const offered = facts.session.configOptions.find(option => option.id === "model");
      // Without a sign-in, the CLI accepts a session and offers no model.
      const signedOutSeen = facts.signInError || facts.sessionAccepted && offered?.values.length === 0;
      const fault = unsafe ?? wire.fault() ?? exit.fault ?? (signedOut && facts.signInError ? null
        : !facts.initAccepted ? "initialize_refused" : !facts.initialize.mcpCapabilities.http ? "http_mcp_unavailable"
          : session && !facts.sessionAccepted ? (facts.signInError ? "signed_out" : "session_refused")
          : session && !facts.quiet ? "quiet_incomplete" : null);
      const passed = fault === null && orphanFree(processes) && (signedOut ? signedOutSeen : facts.rssAtInitializeKiB !== null)
        && (form === "positive" ? markers.length === 2 : markers.length === 0)
        && (!session || (files?.complete === true && controls?.ok === true && cwdMode === "0500" && (configMode === "0400" || configMode === "0600")));
      record(check, rules, passed, { ...step, ...facts, ...exit, fault, markers, shellFiles: shellHits(),
        ...processes, order: wire.order, ...(session ? { ...files, cwdMode, configMode, controls: controls?.ok, config: configChanges(pinned, await readFile(configPath, "utf8")),
          cwdAccepted: facts.sessionAccepted && cwdMode === "0500", configFile: `config/${basename(dirname(configPath))}/config.json`,
          mcp: { connected: mcp.length > 0, methods: mcp } } : {}) });
      otherModel ??= offered?.values.find(value => value !== offered.current && isDevinModelId(value));
      return facts.initAccepted && fault === null;
    };
    let best: Variant | undefined;
    for (const variant of VARIANTS) {
      if (signal.aborted) break;
      if (await acp(`flags_${variant}`, variant, "isolated", false, false)) best = variant;
    }
    if (best !== undefined && !signal.aborted) await acp("isolated", best, "isolated", true, false);
    if (!signal.aborted) await acp("positive_control", "none", "positive", true, false);
    if (best !== undefined && !signal.aborted) await acp("isolated_shell", best, "isolated", true, true, otherModel);
    for (const family of MODEL_FAMILIES) {
      if (best !== undefined && !signal.aborted) await acp(`model_${family}`, best, "isolated", true, false, family);
    }
    if (!signal.aborted) await acp("signed_out_session", best ?? "none", "signed-out", true, false);
  } catch {
    record("run", [18], false, { fault: unsafe ?? "check_failed" });
  } finally {
    if (active.size > 0) { stop(); await Promise.allSettled(active); }
    try {
      await bridge?.close();
      for (const remove of workspaceCleanup) {
        if (!(await remove()).ok) record("workspace_cleanup", [11], false, { fault: "workspace_cleanup_failed" });
      }
    } finally { groups.close(); for (const name of SIGNALS) process.off(name, stop); }
  }
  return report();
}

// Make only the last folder of the path, and only below a real parent. checkedEvidence judges the result.
const makeEvidence = async (path: string, forbidden: (path: string) => boolean) => {
  try {
    const parent = dirname(path);
    if (join(parent, basename(path)) === path && !forbidden(path) && resolveChecked(parent, forbidden) === parent) await mkdir(path, { mode: 0o700 });
  } catch { /* An existing folder or a missing parent goes to the same check. */ }
};
const checkedEvidence = async (path: string, forbidden: (path: string) => boolean) => {
  try { return resolveChecked(path, forbidden) === path && await privateFolder(path); }
  catch { return false; }
};

export const step2Support = { canaries, hostFs, loopback, signalGroup, spawnCli };
interface MainIO extends GateIO { readonly out: (line: string) => void }

export async function runDevinGate(args: readonly string[], io: MainIO, scenario?: string): Promise<number> {
  const refuse = (code: string) => { io.out(JSON.stringify({ success: false, code, liveCheck: "not run" })); return 2; };
  const at = args.indexOf("--step"), step = at === -1 ? "2" : args[at + 1];
  if ((step !== "1" && step !== "2" && step !== "4") || (at === -1 && args.includes("--live"))) return refuse("invalid_input");
  let rest = at === -1 ? [...args] : args.filter((_, index) => index !== at && index !== at + 1);
  const second = step === "1" ? undefined : await import("./devin-live-step2.js"), plan = second?.PLANS[step === "4" ? 4 : 2];
  const modelAt = rest.indexOf("--model"), print = rest.includes("--print");
  const model = second?.STEP2_MODELS.find(id => id === (modelAt < 0 ? second.STEP2_MODELS[0] : rest[modelAt + 1]));
  if ((second !== undefined && model === undefined) || (second === undefined && (print || modelAt >= 0))) return refuse("invalid_input");
  if (modelAt >= 0) rest.splice(modelAt, 2);
  if (print) rest.splice(rest.indexOf("--print"), 1);
  const automatic = second !== undefined && (rest.length === 0 || (rest.length === 1 && rest[0] === "--dry-run"));
  const parsed = automatic ? { mode: "dry-run" as const, evidenceRoot: undefined } : parseArguments(rest.length === 2 ? ["--dry-run", ...rest] : rest);
  if (parsed === undefined || (parsed.mode === "live" && print)) return refuse("invalid_input");
  if (second !== undefined && model !== undefined && plan !== undefined) second.printPlan(model, io.out, plan);
  if (print) return 0;
  if (parsed.mode === "live") {
    if (second !== undefined && Object.keys(io.env).some(name => /^(?:ANTHROPIC_(?:BASE_URL|API_KEY|AUTH_TOKEN)|CLAUDE_(?:CODE_OAUTH_TOKEN|CONFIG_DIR))$/u.test(name))) {
      return refuse("client_override");
    }
    const consent = await confirmLive(io, second !== undefined && model !== undefined && plan !== undefined ? second.planPhrase(model, plan) : livePhrase());
    if (!consent.ok) return refuse(consent.error);
  }
  const home = homedir(), temporary = tmpdir();
  const forbidden = (path: string) => protectedPath(path, home, io.env);
  try {
    if (!isAbsolute(temporary) || forbidden(normalize(temporary))) return refuse("scratch_root_invalid");
    const scratch = resolveChecked(temporary, forbidden);
    const evidenceRoot = parsed.evidenceRoot ?? scratch;
    if (parsed.evidenceRoot !== undefined) {
      await makeEvidence(evidenceRoot, forbidden);
      if (!await checkedEvidence(evidenceRoot, forbidden)) return refuse("evidence_root_invalid");
    }
    const root = await mkdtemp(join(scratch, "devin-probe-"));
    let result;
    try {
      const mode = scenario === undefined ? parsed.mode : "dry-run";
      result = second !== undefined && model !== undefined ? await second.runStep2(root, mode, io.env, home, model, scenario ?? "pass", step2Support, plan)
        : await runStep1(root, mode, io.env, home, scenario ?? "pass");
    } finally { await rm(root, { recursive: true, force: true }); }
    const dir = await mkdtemp(join(evidenceRoot, `devin-step${step}-${parsed.mode}-`));
    const name = relative(evidenceRoot, dir);
    if (!/^devin-step[124]-(?:live|dry-run)-[A-Za-z0-9]{6}$/u.test(name) || !await checkedEvidence(dir, forbidden)) {
      return refuse("evidence_root_invalid");
    }
    await writeFile(join(evidenceRoot, name, "report.json"), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    io.out(JSON.stringify(result));
    return result.success ? 0 : 1;
  } catch { return refuse("check_report_failed"); }
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await runDevinGate(process.argv.slice(2), { env: process.env,
    stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true,
    ask: askLine, out: line => { process.stdout.write(`${line}\n`); } });
}
