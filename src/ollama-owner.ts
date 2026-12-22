import { closeSync, openSync, readlinkSync, readSync } from "node:fs";
import { opendir } from "node:fs/promises";
import { isIPv4, SocketAddress } from "node:net";
import { endianness } from "node:os";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import type { OllamaAddress } from "./ollama-address.js";
import { err, ok } from "./result.js";
import type { Result } from "./result.js";

const MAX_LSOF_BYTES = 64 * 1024;
const MAX_TCP_BYTES = 8 * 1024 * 1024;
const MAX_IDENTITY_BYTES = 64 * 1024;
const MAX_PROCESSES = 4_096;
const MAX_PROC_ENTRIES = MAX_PROCESSES + 256;
const MAX_DESCRIPTORS = 65_536;
const PROOF_MS = 2_000;
const ACCEPT_RETRIES = 10;
const ACCEPT_WAIT_MS = 20;
const NO_INODE = "0";
const FIRST_READ_BYTES = 16 * 1024;
const SERVER_NAME = "ollama";
const LSOF_PATH = "/usr/sbin/lsof";
const LITTLE_ENDIAN = endianness() === "LE";

export interface OllamaOwnerConnection {
  readonly client: OllamaAddress;
  readonly server: OllamaAddress;
}

export interface OllamaOwnerBudget {
  readonly deadline: number;
  readonly signal: AbortSignal;
}

type OwnerError = "owner_unverified" | "owner_refused" | "listener_exposed";
type OwnerResult<T> = Result<T, OwnerError>;
const unverified = err<OwnerError>("owner_unverified");
const refused = err<OwnerError>("owner_refused");
const exposed = err<OwnerError>("listener_exposed");

export interface LinuxOwnerSource {
  text(path: string, cap: number, signal: AbortSignal): Promise<string>;
  entries(path: string): AsyncIterable<string>;
  link(path: string): Promise<string>;
}

type RunLsof = (file: typeof LSOF_PATH, args: readonly string[], timeout: number, signal: AbortSignal) => Promise<string>;

type ExecLsof = (
  file: typeof LSOF_PATH,
  args: readonly string[],
  options: {
    readonly shell: false;
    readonly env: Readonly<Record<string, never>>;
    readonly encoding: "utf8";
    readonly maxBuffer: number;
    readonly timeout: number;
    readonly signal: AbortSignal;
    readonly killSignal: "SIGKILL";
  },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => void;

export interface OllamaOwnerDeps {
  readonly platform: string;
  readonly uid: number | undefined;
  readonly proc?: LinuxOwnerSource;
  readonly runLsof?: RunLsof;
}

type Family = OllamaAddress["family"];
interface Endpoint {
  readonly host: string;
  readonly port: number;
  readonly family: Family;
}
interface SocketRow {
  readonly local: Endpoint;
  readonly remote?: Endpoint;
  readonly state: "listen" | "established" | "other";
  readonly uid: number;
}
interface LsofRow extends SocketRow {
  readonly pid: number;
}
interface ProcRow extends SocketRow {
  readonly inode: string;
}

const DECIMAL = /^(?:0|[1-9]\d{0,9})$/;
const INODE = /^(?:0|[1-9]\d{0,19})$/;

function decimal(text: string | undefined): number | undefined {
  if (text === undefined || !DECIMAL.test(text)) return undefined;
  const value = Number(text);
  return value <= 0xffff_ffff ? value : undefined;
}

function loopback({ family, host }: Endpoint): boolean {
  return family === 4 ? host.startsWith("127.") && isIPv4(host) : host === "::1";
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65_535;
}

function sameEndpoint(a: Endpoint | undefined, b: Endpoint): boolean {
  return a?.family === b.family && a.host === b.host && a.port === b.port;
}

function matchesPeer(row: SocketRow, { client, server }: OllamaOwnerConnection): boolean {
  return row.state === "established" && sameEndpoint(row.local, server) && sameEndpoint(row.remote, client);
}

function parseLsofEndpoint(input: string, family: Family): Endpoint | undefined {
  const [, portText] = /^\*:([1-9]\d{0,4})$/.exec(input) ?? [];
  if (portText !== undefined) {
    const port = Number(portText);
    return port <= 65_535 ? { host: "*", port, family } : undefined;
  }
  if (!/^(?:[0-9.]+|\[[0-9a-fA-F:]+\]):[1-9]\d{0,4}$/.test(input)) return undefined;
  // SocketAddress.parse can expand a short or octal IPv4 literal before the tuple check.
  if (family === 4 && !isIPv4(input.slice(0, input.lastIndexOf(":")))) return undefined;
  const address = SocketAddress.parse(input);
  if (address?.family !== (family === 4 ? "ipv4" : "ipv6")) return undefined;
  return { host: address.address, port: address.port, family };
}

const LSOF_STATES = new Set([
  "LISTEN", "ESTABLISHED", "CLOSED", "SYN_SENT", "SYN_RCVD", "FIN_WAIT_1", "FIN_WAIT_2",
  "CLOSE_WAIT", "CLOSING", "LAST_ACK", "TIME_WAIT",
]);

export function parseLsofOwnerRows(text: string): OwnerResult<readonly LsofRow[]> {
  if (Buffer.byteLength(text) > MAX_LSOF_BYTES || !text.endsWith("\n")) return unverified;
  const lines = text.slice(0, -1).split("\n");
  const rows: LsofRow[] = [];
  const pids = new Set<number>();
  let pid: number | undefined;
  let uid: number | undefined;
  let fds = new Set<number>();
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (line?.startsWith("p")) {
      if (pid !== undefined && fds.size === 0) return unverified;
      pid = decimal(line.slice(1));
      const user = lines[i + 1];
      uid = user?.startsWith("u") ? decimal(user.slice(1)) : undefined;
      if (!pid || uid === undefined || pids.has(pid)) return unverified;
      pids.add(pid);
      fds = new Set();
      i += 2;
      continue;
    }
    const fd = line?.startsWith("f") ? decimal(line.slice(1)) : undefined;
    const type = lines[i + 1];
    const name = lines[i + 2];
    const stateLine = lines[i + 3];
    const stateText = stateLine?.startsWith("TST=") ? stateLine.slice(4) : "";
    if (pid === undefined || uid === undefined || fd === undefined || fds.has(fd) ||
      (type !== "tIPv4" && type !== "tIPv6") || !name?.startsWith("n") || !LSOF_STATES.has(stateText)) return unverified;
    fds.add(fd);
    const family = type === "tIPv4" ? 4 : 6;
    const pair = name.slice(1).split("->");
    const local = parseLsofEndpoint(pair[0] ?? "", family);
    if (local === undefined || pair.length > 2) return unverified;
    if (stateText === "LISTEN") {
      if (pair.length !== 1) return unverified;
      rows.push({ local, pid, uid, state: "listen" });
    } else {
      const remote = parseLsofEndpoint(pair[1] ?? "", family);
      if (remote === undefined || local.host === "*" || remote.host === "*") return unverified;
      rows.push({ local, remote, pid, uid, state: stateText === "ESTABLISHED" ? "established" : "other" });
    }
    i += 4;
    // The macOS helper can emit queue lengths with the requested TCP fields.
    if (/^TQR=\d{1,10}$/.test(lines[i] ?? "")) i++;
    if (/^TQS=\d{1,10}$/.test(lines[i] ?? "")) i++;
  }
  return fds.size > 0 ? ok(rows) : unverified;
}

const PROC_HEADER = /^\s*sl\s+local_address\s+rem(?:ote)?_address\s+st\s+tx_queue\s+rx_queue\s+tr\s+tm->when\s+retrnsmt\s+uid\s+timeout\s+inode\s*$/;
const PROC_ROW = /^ *\d+: ([0-9A-F]+):([0-9A-F]{4}) ([0-9A-F]+):([0-9A-F]{4}) (0[1-9A-D]) [0-9A-F]{8}:[0-9A-F]{8} [0-9A-F]{2}:[0-9A-F]{8} [0-9A-F]{8} +(\d+) +\d+ +(\d+)(?: +[0-9a-f-]+)* *$/;

function procEndpoint(ip: string, port: number, family: Family): Endpoint | undefined {
  const bytes = Buffer.from(ip, "hex");
  if (LITTLE_ENDIAN) bytes.swap32();
  if (family === 4) return { host: [...bytes].join("."), port, family };
  const words = Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2).toString(16));
  const address = SocketAddress.parse(`[${words.join(":")}]:${port}`);
  return address === undefined ? undefined : { host: address.address, port, family };
}

export function parseProcOwnerRows(text: string, family: Family, port: number): OwnerResult<readonly ProcRow[]> {
  if (Buffer.byteLength(text) > MAX_TCP_BYTES || !text.endsWith("\n")) return unverified;
  const lines = text.slice(0, -1).split("\n");
  if (!PROC_HEADER.test(lines[0] ?? "")) return unverified;
  const addressLength = family === 4 ? 8 : 32;
  const rows: ProcRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.length > 512) return unverified;
    const [, ip, localPort, peerIp, peerPort, state, uidText, inode] = PROC_ROW.exec(line) ?? [];
    const uid = decimal(uidText);
    if (ip?.length !== addressLength || peerIp?.length !== addressLength || !localPort || !peerPort ||
      !state || !inode || !INODE.test(inode) || uid === undefined) return unverified;
    if (Number.parseInt(localPort, 16) !== port || (state !== "01" && state !== "0A")) continue;
    const local = procEndpoint(ip, port, family);
    if (local === undefined) return unverified;
    if (state === "0A") {
      if (inode === NO_INODE || peerPort !== "0000" || peerIp !== "0".repeat(addressLength)) return unverified;
      rows.push({ local, state: "listen", uid, inode });
    } else {
      const remote = procEndpoint(peerIp, Number.parseInt(peerPort, 16), family);
      if (remote === undefined || remote.port === 0) return unverified;
      rows.push({ local, remote, state: "established", uid, inode });
    }
  }
  return ok(rows);
}

function selectListeners<T extends SocketRow>(rows: readonly T[], server: OllamaAddress): OwnerResult<readonly T[]> {
  if (rows.length === 0 || rows.some((row) => row.state !== "listen" || row.local.port !== server.port)) return unverified;
  if (rows.some((row) => !loopback(row.local))) return exposed;
  return rows.some((row) => sameEndpoint(row.local, server)) ? ok(rows) : unverified;
}

export function createLsofRunner(execFile: ExecLsof): RunLsof {
  return (file, args, timeout, signal) => new Promise((resolve, reject) => {
    execFile(file, [...args], {
      shell: false, env: {}, encoding: "utf8", maxBuffer: MAX_LSOF_BYTES,
      timeout, signal, killSignal: "SIGKILL",
    }, (error, stdout, stderr) => {
      if (error || stderr !== "") reject(unverified);
      else resolve(stdout);
    });
  });
}

async function runBounded<T>(budget: OllamaOwnerBudget, action: (signal: AbortSignal, timeout: number) => Promise<OwnerResult<T>>): Promise<OwnerResult<T>> {
  const timeout = Math.min(PROOF_MS, Math.floor(budget.deadline - Date.now()));
  if (!Number.isFinite(timeout) || timeout < 1 || budget.signal.aborted) return unverified;
  const expires = performance.now() + timeout;
  const controller = new AbortController();
  const signal = AbortSignal.any([budget.signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(), timeout);
  let onAbort = () => {};
  try {
    const cancelled = new Promise<typeof unverified>((resolve) => {
      onAbort = () => resolve(unverified);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([cancelled, action(signal, timeout)]);
    return signal.aborted || performance.now() >= expires || Date.now() >= budget.deadline ? unverified : result;
  } catch {
    return unverified;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function proveMac(connection: OllamaOwnerConnection, uid: number, budget: OllamaOwnerBudget, run: RunLsof): Promise<OwnerResult<{ readonly pid: number }>> {
  const inspect = async (port: number, filters: readonly string[], signal: AbortSignal, timeout: number) => {
    const text = await run(LSOF_PATH, ["-nP", "-a", `-iTCP:${port}`, ...filters, "-Ts", "-FpuftnT"], timeout, signal);
    return parseLsofOwnerRows(text);
  };
  const established = await runBounded<LsofRow>(budget, async (signal, timeout) => {
    const expires = performance.now() + timeout;
    for (let tries = 0; tries <= ACCEPT_RETRIES; tries++) {
      if (tries > 0) await delay(ACCEPT_WAIT_MS, undefined, { signal });
      const left = Math.floor(expires - performance.now());
      if (signal.aborted || left < 1) return unverified;
      const rows = await inspect(connection.client.port, [], signal, left);
      if (!rows.ok) return rows;
      const peers = rows.value.filter((row) => matchesPeer(row, connection));
      const [peer] = peers;
      if (peers.length === 1 && peer !== undefined) return ok(peer);
      // Only the exact client end can indicate an accept that has not occurred yet.
      const reversed = { client: connection.server, server: connection.client };
      if (peers.length !== 0 || !rows.value.some(row => row.uid === uid && matchesPeer(row, reversed))) return unverified;
    }
    return unverified;
  });
  if (!established.ok) return established;
  const peer = established.value;
  if (peer.uid !== uid) return refused;
  const rows = await runBounded(budget, (signal, timeout) => inspect(connection.server.port, ["-sTCP:LISTEN"], signal, timeout));
  if (!rows.ok) return rows;
  const listeners = selectListeners(rows.value, connection.server);
  if (!listeners.ok) return listeners;
  return listeners.value.every((row) => row.pid === peer.pid && row.uid === uid) ? ok({ pid: peer.pid }) : refused;
}

/**
 * The files and links of procfs come from kernel memory. A synchronous read is much faster than a
 * trip through the thread pool. Each read stays small, and the event loop runs between the reads.
 */
export const linuxOwnerSource: LinuxOwnerSource = {
  async text(path, cap, signal) {
    const file = openSync(path, "r");
    try {
      // procfs does not report its length. Start small, grow to the cap, and keep one byte for the cap check.
      let bytes = Buffer.allocUnsafe(Math.min(cap + 1, FIRST_READ_BYTES));
      let used = 0;
      for (let read = 0; read <= cap && used <= cap; read++) {
        await nextTurn();
        signal.throwIfAborted();
        if (used === bytes.length) {
          const next = Buffer.allocUnsafe(Math.min(cap + 1, bytes.length * 2));
          bytes.copy(next, 0, 0, used);
          bytes = next;
        }
        const bytesRead = readSync(file, bytes, used, Math.min(bytes.length - used, FIRST_READ_BYTES), null);
        if (bytesRead === 0) return bytes.toString("latin1", 0, used);
        used += bytesRead;
      }
      return "";
    } finally {
      closeSync(file);
    }
  },
  async *entries(path) {
    const dir = await opendir(path);
    // The consumer bounds iteration. The iterator closes the directory on early exit.
    // Its reads are asynchronous, so the event loop also runs between groups of links.
    for await (const entry of dir) yield entry.name;
  },
  async link(path) { return readlinkSync(path); },
};

interface ProcStat {
  readonly name: string;
  readonly start: string;
}
interface ProcIdentity {
  readonly start: string;
  readonly uids: readonly number[];
}

async function readStat(source: LinuxOwnerSource, pid: string, signal: AbortSignal): Promise<OwnerResult<ProcStat>> {
  if (signal.aborted) return unverified;
  const stat = await source.text(`/proc/${pid}/stat`, MAX_IDENTITY_BYTES, signal);
  if (signal.aborted || Buffer.byteLength(stat) > MAX_IDENTITY_BYTES || !stat.startsWith(`${pid} (`) || !stat.endsWith("\n")) return unverified;
  const open = pid.length + 2;
  const close = stat.lastIndexOf(") ");
  if (close < open) return unverified;
  const [, start] = /^[A-Za-z](?: -?\d{1,20}){18} ((?:0|[1-9]\d{0,19})) /.exec(stat.slice(close + 2)) ?? [];
  return start === undefined ? unverified : ok({ name: stat.slice(open, close), start });
}

async function readIdentity(source: LinuxOwnerSource, pid: string, signal: AbortSignal): Promise<OwnerResult<ProcIdentity>> {
  const stat = await readStat(source, pid, signal);
  if (!stat.ok) return stat;
  const { start } = stat.value;
  const status = await source.text(`/proc/${pid}/status`, MAX_IDENTITY_BYTES, signal);
  if (signal.aborted || Buffer.byteLength(status) > MAX_IDENTITY_BYTES || !status.endsWith("\n")) return unverified;
  const lines = status.split("\n").filter((line) => line.startsWith("Uid:"));
  const match = /^Uid:[\t ]+(\d+)[\t ]+(\d+)[\t ]+(\d+)[\t ]+(\d+)$/.exec(lines[0] ?? "");
  if (lines.length !== 1 || !match) return unverified;
  const uids = match.slice(1).map(decimal);
  return uids.every((uid) => uid !== undefined) ? ok({ start, uids }) : unverified;
}

function sameIdentity(a: ProcIdentity, b: ProcIdentity): boolean {
  return a.start === b.start && a.uids.every((uid, i) => uid === b.uids[i]);
}

function hasOnlyUid({ uids }: ProcIdentity, uid: number): boolean {
  return uids.every((id) => id === uid);
}

async function listPids(source: LinuxOwnerSource, signal: AbortSignal): Promise<OwnerResult<ReadonlySet<string>>> {
  const pids = new Set<string>();
  let entries = 0;
  for await (const entry of source.entries("/proc")) {
    if (signal.aborted || ++entries > MAX_PROC_ENTRIES) return unverified;
    if (!/^\d/.test(entry)) continue;
    if (!decimal(entry) || pids.has(entry) || pids.size >= MAX_PROCESSES) return unverified;
    pids.add(entry);
  }
  return pids.size > 0 ? ok(pids) : unverified;
}

interface Holder {
  readonly pid: string;
  readonly identity: ProcIdentity;
  readonly path: string;
}

function hasCode(error: unknown, ...codes: readonly string[]): boolean {
  return error instanceof Error && "code" in error && typeof error.code === "string" && codes.includes(error.code);
}

async function unlessCode<T>(read: Promise<T>, ...codes: readonly string[]): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if (hasCode(error, ...codes)) return undefined;
    throw error;
  }
}

/** A process or descriptor that ends during the scan holds no socket. Every other error still rejects. */
function unlessEnded<T>(read: Promise<T>): Promise<T | undefined> {
  return unlessCode(read, "ENOENT", "ESRCH");
}

async function scanDescriptors(
  source: LinuxOwnerSource, pid: string, remaining: number, wanted: ReadonlySet<string>, signal: AbortSignal,
): Promise<OwnerResult<{ count: number; matches: ReadonlyMap<string, string> }>> {
  const seen = new Set<string>();
  const matches = new Map<string, string>();
  let linkRead = false;
  try {
    for await (const fd of source.entries(`/proc/${pid}/fd`)) {
      if (signal.aborted || seen.size >= remaining || decimal(fd) === undefined || seen.has(fd)) return unverified;
      seen.add(fd);
      const path = `/proc/${pid}/fd/${fd}`;
      const target = await unlessEnded(source.link(path));
      if (target === undefined) continue;
      linkRead = true;
      const inode = /^socket:\[([1-9]\d{0,19})\]$/.exec(target)?.[1];
      if (inode === undefined && (target === "" || target.startsWith("socket:"))) return unverified;
      if (inode !== undefined && wanted.has(inode)) matches.set(inode, path);
    }
  } catch (error) {
    // Linux hides the descriptors of some processes, also of the same user (systemd --user, sudo).
    // A skip can not pass another user's server: the socket tables must name the relay UID, and a readable process must hold each socket.
    const unreadable = !linkRead && hasCode(error, "EACCES");
    if (!unreadable && !hasCode(error, "ENOENT", "ESRCH")) return unverified;
    return ok({ count: seen.size, matches: new Map() });
  }
  return ok({ count: seen.size, matches });
}

/** The last process that passed a proof. It is a hint for the scan order, never evidence. */
interface LastOwner {
  readonly port: number;
  readonly pid: string;
  readonly start: string;
}

/** A failed read gives no hint. The scan reads the process again and decides. */
async function readHint(source: LinuxOwnerSource, pid: string, signal: AbortSignal): Promise<ProcStat | undefined> {
  try {
    const stat = await readStat(source, pid, signal);
    return stat.ok ? stat.value : undefined;
  } catch {
    return undefined;
  }
}

/** Give the likely holders first: the last owner, then each process with the server name. Then give all others. */
async function* scanOrder(source: LinuxOwnerSource, pids: ReadonlySet<string>, last: LastOwner | undefined, signal: AbortSignal): AsyncGenerator<string> {
  const given = new Set<string>();
  if (last !== undefined && pids.has(last.pid) && (await readHint(source, last.pid, signal))?.start === last.start) {
    given.add(last.pid);
    yield last.pid;
  }
  for (const pid of pids) {
    if (signal.aborted) return;
    if (given.has(pid) || (await readHint(source, pid, signal))?.name !== SERVER_NAME) continue;
    given.add(pid);
    yield pid;
  }
  for (const pid of pids) if (!given.has(pid)) yield pid;
}

/**
 * Find the readable processes that hold the wanted sockets. The result can miss a socket.
 * The scan stops at one process of the relay user that holds all of them. The socket tables
 * already name the relay UID, so the other processes can only show one more process of that user.
 */
async function scanHolders(
  source: LinuxOwnerSource, wanted: ReadonlySet<string>, uid: number, last: LastOwner | undefined, signal: AbortSignal,
): Promise<OwnerResult<ReadonlyMap<string, Holder>>> {
  const pids = await listPids(source, signal);
  if (!pids.ok || wanted.size > MAX_DESCRIPTORS) return unverified;
  const holders = new Map<string, Holder>();
  // Reserve one recheck per inode inside the same descriptor budget.
  let remaining = MAX_DESCRIPTORS - wanted.size;
  for await (const pid of scanOrder(source, pids.value, last, signal)) {
    const before = await unlessEnded(readIdentity(source, pid, signal));
    if (before === undefined) continue;
    if (!before.ok) return before;
    const scanned = await scanDescriptors(source, pid, remaining, wanted, signal);
    if (!scanned.ok) return scanned;
    remaining -= scanned.value.count;
    if (scanned.value.matches.size === 0) continue;
    const after = await unlessEnded(readIdentity(source, pid, signal));
    if (after === undefined) continue;
    if (!after.ok || !sameIdentity(before.value, after.value)) return unverified;
    const found = [...scanned.value.matches].map(([inode, path]) => [inode, { pid, identity: before.value, path }] as const);
    if (found.length === wanted.size && hasOnlyUid(before.value, uid)) {
      return [...holders.values()].every(({ identity }) => hasOnlyUid(identity, uid)) ? ok(new Map(found)) : refused;
    }
    for (const [inode, holder] of found) {
      if (holders.has(inode)) return unverified;
      holders.set(inode, holder);
    }
  }
  return ok(holders);
}

interface ProcEvidence {
  readonly peer: ProcRow;
  readonly wanted: ReadonlyMap<string, ProcRow>;
  readonly hasIpv6: boolean;
}

/** Read the socket tables. The value is undefined while the server has not accepted this connection. */
async function procEvidence(source: LinuxOwnerSource, connection: OllamaOwnerConnection, uid: number, signal: AbortSignal): Promise<OwnerResult<ProcEvidence | undefined>> {
  if (signal.aborted) return unverified;
  const { server } = connection;
  const v4 = parseProcOwnerRows(await source.text("/proc/net/tcp", MAX_TCP_BYTES, signal), 4, server.port);
  if (!v4.ok || signal.aborted) return unverified;
  // Linux has no IPv6 table when IPv6 is off. Then no IPv6 socket can exist.
  const text6 = await unlessCode(source.text("/proc/net/tcp6", MAX_TCP_BYTES, signal), "ENOENT");
  const v6 = text6 === undefined ? ok([]) : parseProcOwnerRows(text6, 6, server.port);
  if (!v6.ok || signal.aborted) return unverified;
  const rows = [...v4.value, ...v6.value];
  const peers = rows.filter((row) => matchesPeer(row, connection));
  const [peer] = peers;
  if (peers.length !== 1 || peer === undefined) return unverified;
  // Check the inode first: before the accept, the row can also show UID 0.
  if (peer.inode === NO_INODE) return ok(undefined);
  if (peer.uid !== uid) return refused;
  const listeners = selectListeners(rows.filter((row) => row.state === "listen"), server);
  if (!listeners.ok) return listeners;
  if (listeners.value.some((row) => row.uid !== uid)) return refused;
  const wanted = new Map([peer, ...listeners.value].map((row) => [row.inode, row]));
  return wanted.size === listeners.value.length + 1 ? ok({ peer, wanted, hasIpv6: text6 !== undefined }) : unverified;
}

async function acceptedEvidence(source: LinuxOwnerSource, connection: OllamaOwnerConnection, uid: number, signal: AbortSignal): Promise<OwnerResult<ProcEvidence>> {
  for (let retries = 0; retries <= ACCEPT_RETRIES; retries++) {
    if (retries > 0) await delay(ACCEPT_WAIT_MS, undefined, { signal });
    const evidence = await procEvidence(source, connection, uid, signal);
    if (!evidence.ok) return evidence;
    if (evidence.value !== undefined) return ok(evidence.value);
  }
  return unverified;
}

async function proveLinux(
  connection: OllamaOwnerConnection, uid: number, source: LinuxOwnerSource, last: LastOwner | undefined, signal: AbortSignal,
): Promise<OwnerResult<LastOwner>> {
  const before = await acceptedEvidence(source, connection, uid, signal);
  if (!before.ok) return before;
  const { peer, wanted, hasIpv6 } = before.value;
  const holders = await scanHolders(source, new Set(wanted.keys()), uid, last, signal);
  if (!holders.ok) return holders;
  const found = [...holders.value.values()];
  if (!found.every(({ identity }) => hasOnlyUid(identity, uid))) return refused;
  const owner = holders.value.get(peer.inode);
  // The tables name the relay UID here, so a socket with no readable holder is unverified, not refused.
  if (owner === undefined || found.length !== wanted.size) return unverified;
  if (found.some(({ pid }) => pid !== owner.pid)) return refused;
  const after = await procEvidence(source, connection, uid, signal);
  if (!after.ok) return after;
  if (after.value === undefined || peer.inode !== after.value.peer.inode || wanted.size !== after.value.wanted.size ||
    hasIpv6 !== after.value.hasIpv6) return unverified;
  for (const [inode, row] of wanted) {
    const current = after.value.wanted.get(inode);
    const holder = holders.value.get(inode);
    if (signal.aborted || !current || !holder || !sameEndpoint(current.local, row.local) ||
      await source.link(holder.path) !== `socket:[${inode}]`) return unverified;
  }
  const identity = await readIdentity(source, owner.pid, signal);
  return identity.ok && sameIdentity(owner.identity, identity.value)
    ? ok({ port: connection.server.port, pid: owner.pid, start: owner.identity.start }) : unverified;
}

export type ProveOllamaOwner = (
  connection: OllamaOwnerConnection, budget: OllamaOwnerBudget,
) => Promise<OwnerResult<{ readonly pid: number }>>;

/**
 * Make a function that proves the owner of the live connection described by the client and server
 * socket addresses. Each call is a full proof. On Linux, the last owner only sets the scan order.
 */
export function createOllamaOwnerProver(
  deps: OllamaOwnerDeps = { platform: process.platform, uid: process.getuid?.() },
): ProveOllamaOwner {
  let last: LastOwner | undefined;
  return async (connection, budget) => {
    const { client, server } = connection;
    if (deps.uid === undefined || client.family !== server.family || sameEndpoint(client, server) ||
      !validPort(client.port) || !validPort(server.port) || !loopback(client) || !loopback(server)) return unverified;
    switch (deps.platform) {
      case "darwin": return deps.runLsof === undefined ? unverified : proveMac(connection, deps.uid, budget, deps.runLsof);
      case "linux": {
        const { uid, proc = linuxOwnerSource } = deps;
        const hint = last?.port === server.port ? last : undefined;
        const proof = await runBounded(budget, (signal) => proveLinux(connection, uid, proc, hint, signal));
        last = proof.ok ? proof.value : undefined;
        return proof.ok ? ok({ pid: Number(proof.value.pid) }) : proof;
      }
      default: return unverified;
    }
  };
}

/** Prove one connection with no remembered owner. */
export function proveOllamaOwner(connection: OllamaOwnerConnection, budget: OllamaOwnerBudget, deps?: OllamaOwnerDeps): ReturnType<ProveOllamaOwner> {
  return createOllamaOwnerProver(deps)(connection, budget);
}
