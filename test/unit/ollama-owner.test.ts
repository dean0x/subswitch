import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { createConnection } from "node:net";
import { Worker } from "node:worker_threads";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as owner from "../../src/ollama-owner.js";
import type { LinuxOwnerSource, OllamaOwnerConnection, OllamaOwnerDeps } from "../../src/ollama-owner.js";

const peer: OllamaOwnerConnection = {
  client: { host: "127.0.0.1", port: 40000, family: 4 },
  server: { host: "127.0.0.2", port: 11434, family: 4 },
};
const ownerUid = 501;
const ownerPid = 100;
const budget = () => ({ deadline: Date.now() + 2_000, signal: new AbortController().signal });
const denied = (error = "owner_unverified") => ({ ok: false, error });
const proven = { ok: true, value: { pid: ownerPid } };
const lsofProcess = (pid = ownerPid, uid = ownerUid) => `p${pid}\nu${uid}\n`;
const lsofSocket = (fd: number, name: string, state: string, family = 4) =>
  `f${fd}\ntIPv${family}\nn${name}\nTST=${state}\n`;
const accepted = "127.0.0.2:11434->127.0.0.1:40000";
const listener = "127.0.0.2:11434";
const established = lsofProcess() + lsofSocket(5, accepted, "ESTABLISHED");
const listen = lsofProcess() + lsofSocket(4, listener, "LISTEN");

async function macProof(a: string, b: string, connection = peer) {
  const calls: { file: string; args: readonly string[]; timeout: number }[] = [];
  const result = await owner.proveOllamaOwner(connection, budget(), {
    platform: "darwin", uid: ownerUid,
    runLsof: async (file, args, timeout) => {
      calls.push({ file, args, timeout });
      return calls.length === 1 ? a : b;
    },
  });
  return { result, calls };
}

test("macOS proves a real listener after its late accept", { skip: process.platform !== "darwin" }, async t => {
  const permit = new Int32Array(new SharedArrayBuffer(4));
  const release = () => { Atomics.store(permit, 0, 1); Atomics.notify(permit, 0); };
  const worker = new Worker(new URL("../helpers/late-accept-worker.mjs", import.meta.url), { workerData: permit.buffer });
  t.after(async () => { release(); await worker.terminate(); });
  const [port] = await once(worker, "message");
  assert.ok(Number.isInteger(port) && port > 1024 && port !== 11434);
  const socket = createConnection({ host: "127.0.0.1", port });
  t.after(() => { socket.destroy(); });
  await once(socket, "connect");
  assert.ok(socket.localPort);
  const tuple: OllamaOwnerConnection = { client: { host: "127.0.0.1", port: socket.localPort, family: 4 },
    server: { host: "127.0.0.1", port, family: 4 } };
  let scans = 0;
  const run = owner.createLsofRunner(childProcess.execFile);
  const result = await owner.proveOllamaOwner(tuple, { ...budget(), deadline: Date.now() + 5_000 }, {
    platform: "darwin", uid: process.getuid?.(),
    async runLsof(...args) {
      try { return await run(...args); } finally { if (++scans === 1) release(); }
    },
  });
  assert.deepEqual(result, { ok: true, value: { pid: process.pid } });
  assert.ok(scans >= 3);
});

test("macOS uses both port filters, intersects LISTEN, and requests every parsed field", async () => {
  assert.equal(typeof owner.proveOllamaOwner, "function");
  const { result, calls } = await macProof(established, listen);
  assert.deepEqual(result, proven);
  assert.deepEqual(calls.map(({ file, args }) => [file, ...args]), [
    ["/usr/sbin/lsof", "-nP", "-a", "-iTCP:40000", "-Ts", "-FpuftnT"],
    ["/usr/sbin/lsof", "-nP", "-a", "-iTCP:11434", "-sTCP:LISTEN", "-Ts", "-FpuftnT"],
  ]);
  assert.ok(calls.every(({ timeout }) => timeout > 0 && timeout <= 2_000));
});

test("macOS proves the reversed pair, not the other end or a similar address", async () => {
  const other = "127.0.0.1:40000->127.0.0.2:11434";
  assert.deepEqual((await macProof(lsofProcess(101) + lsofSocket(5, other, "ESTABLISHED") + established, listen)).result, proven);
  for (const row of [other, accepted.replace("127.0.0.2", "127.0.0.3"), accepted.replace(":40000", ":40001")]) {
    assert.deepEqual((await macProof(lsofProcess() + lsofSocket(5, row, "ESTABLISHED"), listen)).result, denied());
  }
  assert.deepEqual((await macProof(established.replace("ESTABLISHED", "FIN_WAIT_1"), listen)).result, denied());
});

test("macOS refuses another owner, ambiguous peers, foreign listeners, and exposed listeners", async () => {
  assert.deepEqual((await macProof(established.replace("u501", "u502"), listen)).result, denied("owner_refused"));
  assert.deepEqual((await macProof(established + established.replace("p100", "p101"), listen)).result, denied());
  assert.deepEqual((await macProof(established, listen + listen.replace("p100", "p101"))).result, denied("owner_refused"));
  assert.deepEqual((await macProof(established, listen + lsofSocket(8, "*:11434", "LISTEN", 6))).result, denied("listener_exposed"));
  assert.deepEqual((await macProof(established, listen.replace("127.0.0.2", "192.0.2.1"))).result, denied("listener_exposed"));
  assert.deepEqual((await macProof(established, listen.replace("127.0.0.2", "127.0.0.3"))).result, denied());
  assert.deepEqual((await macProof(established, listen.replace("u501", "u502"))).result, denied("owner_refused"));
});

test("macOS refuses empty, truncated, malformed, and mixed lsof data", async () => {
  for (const bad of ["", established.slice(0, -1), established.replace("u501\n", ""), established.replace("tIPv4\n", ""),
    established.replace(`n${accepted}\n`, ""), established.replace("TST=ESTABLISHED\n", ""),
    established.replace("f5\n", ""), established.replace("p100\n", ""), established + "p110\nu501\n",
    established.replace("f5\n", "f5\nf6\n"), established.replace("tIPv4", "tIPv6"),
    established.replace("127.0.0.2", "127.2"), established.replace("127.0.0.1", "0177.0.0.1")]) {
    assert.deepEqual((await macProof(bad, listen)).result, denied());
  }
  assert.deepEqual((await macProof(established, "")).result, denied());
  assert.deepEqual((await macProof(established, listen.replace("LISTEN", "ESTABLISHED"))).result, denied());
  assert.deepEqual((await macProof(established, listen.replace(":11434", ":11435"))).result, denied());
});

test("macOS refuses valid lsof data above 64 KiB", async () => {
  const cap = 64 * 1024;
  const data = (count: number) => established + Array.from({ length: count }, (_, i) =>
    lsofSocket(i + 10, "127.0.0.1:40000->127.0.0.1:2", "ESTABLISHED")).join("");
  const under = data(10);
  const over = data(2_000);
  assert.ok(Buffer.byteLength(under) < cap && Buffer.byteLength(over) > cap);
  assert.deepEqual((await macProof(under, listen)).result, proven);
  assert.deepEqual((await macProof(over, listen)).result, denied());
});

const v6Peer: OllamaOwnerConnection = {
  client: { host: "::1", port: 40000, family: 6 }, server: { host: "::1", port: 11434, family: 6 },
};

test("macOS proves IPv6 loopback and accounts for listeners in both families", async () => {
  const connection = lsofProcess() + lsofSocket(5, "[0:0:0:0:0:0:0:1]:11434->[::1]:40000", "ESTABLISHED", 6);
  const samePid = listen + lsofSocket(6, "[::1]:11434", "LISTEN", 6);
  assert.deepEqual((await macProof(connection, samePid, v6Peer)).result, proven);
  assert.deepEqual((await macProof(connection, listen, v6Peer)).result, denied());
});

test("macOS returns unverified without a runner and does not start lsof", async (t) => {
  const exec = t.mock.method(childProcess, "execFile", () => { throw new Error("Unexpected lsof execution"); });
  syncBuiltinESMExports();
  t.after(() => { exec.mock.restore(); syncBuiltinESMExports(); });

  const result = await owner.proveOllamaOwner(peer, budget(), { platform: "darwin", uid: ownerUid });

  assert.deepEqual(result, denied());
  assert.equal(exec.mock.callCount(), 0);
});

test("macOS returns a closed verdict when the helper fails; unsupported systems do not start it", async () => {
  for (const code of ["ENOENT", 1, "ETIMEDOUT", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"]) {
    const deps: OllamaOwnerDeps = { platform: "darwin", uid: ownerUid,
      runLsof: async () => { throw Object.assign(new Error("private helper output"), { code }); } };
    assert.deepEqual(await owner.proveOllamaOwner(peer, budget(), deps), denied());
  }
  assert.deepEqual(await owner.proveOllamaOwner(peer, budget(), { platform: "win32", uid: ownerUid }), denied());
});

test("the lsof runner passes exact options and returns stdout", async () => {
  const signal = new AbortController().signal;
  const run = owner.createLsofRunner((file, args, options, done) => {
    assert.deepEqual([file, args, options], ["/usr/sbin/lsof", ["-nP"], {
      shell: false, env: {}, encoding: "utf8", maxBuffer: 65_536,
      timeout: 500, signal, killSignal: "SIGKILL",
    }]);
    done(null, established, "");
  });
  assert.equal(await run("/usr/sbin/lsof", ["-nP"], 500, signal), established);
});

for (const [name, error, stderr] of [
  ["a process error", new Error("helper failed"), ""], ["text on stderr", null, "helper warning"],
] as const) {
  test(`the lsof runner rejects ${name}`, async () => {
    const run = owner.createLsofRunner((_file, _args, _options, done) => done(error, established, stderr));
    await assert.rejects(run("/usr/sbin/lsof", ["-nP"], 500, new AbortController().signal), denied());
  });
}

const procHeader = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const proc6Header = procHeader.replace("rem_address", "remote_address");
const row = (local: string, remote: string, state: string, inode: string, uid = ownerUid) =>
  `  0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 ${inode} 1 00000000\n`;
const acceptedRow = row("0200007F:2CAA", "0100007F:9C40", "01", "612");
const listenRow = row("0200007F:2CAA", "00000000:0000", "0A", "611");
const uidLine = `Name:\tfixture\nUid:\t${ownerUid}\t${ownerUid}\t${ownerUid}\t${ownerUid}\n`;
const otherUids = [502, 503, 504, 505] as const;
const otherIdentity = (path: string) => /^\/proc\/(?:90|101)\/status$/.test(path) ? `Uid:\t${otherUids.join("\t")}\n` : undefined;
const stat = (pid: string, start = "321") => `${pid} (a name ) with parentheses) S ${"0 ".repeat(18)}${start} 0\n`;

function fakeProc(opts: {
  readonly tcp?: string; readonly tcp6?: string;
  readonly procs?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly text?: (path: string, count: number) => string | undefined;
  readonly fails?: Readonly<Record<string, string>>;
} = {}): LinuxOwnerSource {
  const procs = opts.procs ?? { "100": { "4": "socket:[611]", "5": "socket:[612]" }, "101": { "5": "socket:[613]" } };
  const reads = new Map<string, number>();
  const check = (path: string) => {
    const code = opts.fails?.[path];
    if (code !== undefined) throw Object.assign(new Error("unreadable path"), { code });
  };
  return {
    async text(path) {
      check(path);
      const count = (reads.get(path) ?? 0) + 1;
      reads.set(path, count);
      const override = opts.text?.(path, count);
      if (override !== undefined) return override;
      if (path === "/proc/net/tcp") return opts.tcp ?? procHeader + listenRow + acceptedRow;
      if (path === "/proc/net/tcp6") return opts.tcp6 ?? proc6Header;
      const [, pid, kind] = /^\/proc\/(\d+)\/(status|stat)$/.exec(path) ?? [];
      assert.ok(pid && kind);
      return kind === "status" ? uidLine : stat(pid);
    },
    async *entries(path) {
      check(path);
      if (path === "/proc") yield* Object.keys(procs);
      else yield* Object.keys(procs[path.split("/")[2] ?? ""] ?? {});
    },
    async link(path) {
      const [, pid, fd] = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(path) ?? [];
      assert.ok(pid && fd);
      check(path);
      return procs[pid]?.[fd] ?? "";
    },
  };
}

function linuxProof(source = fakeProc(), connection = peer) {
  return owner.proveOllamaOwner(connection, budget(), { platform: "linux", uid: ownerUid, proc: source });
}

test("Linux proves the reversed established tuple and joins every listen inode to its one pid", async () => {
  assert.equal(typeof owner.proveOllamaOwner, "function");
  const client = row("0100007F:9C40", "0200007F:2CAA", "01", "613");
  assert.deepEqual(await linuxProof(fakeProc({ tcp: procHeader + acceptedRow + listenRow + client })), proven);
  assert.deepEqual(await linuxProof(fakeProc({ procs: { "100": { "5": "socket:[612]" } } })), denied());
  assert.deepEqual(await linuxProof(fakeProc({ procs: { "100": { "4": "socket:[611]" } } })), denied());
  for (const bad of [acceptedRow.replace("0200007F", "0300007F"), acceptedRow.replace("9C40", "9C41"),
    acceptedRow.replace(" 01 ", " 06 "), acceptedRow.replace(" 612 ", " 0 "), acceptedRow + acceptedRow]) {
    assert.deepEqual(await linuxProof(fakeProc({ tcp: procHeader + listenRow + bad })), denied());
  }
});

test("Linux refuses foreign, shared, unprovable, exposed and mixed evidence", async () => {
  assert.deepEqual(await linuxProof(fakeProc({ tcp: procHeader + listenRow + acceptedRow.replace(" 501 ", " 502 ") })), denied("owner_refused"));
  assert.deepEqual(await linuxProof(fakeProc({ tcp: procHeader + listenRow.replace(" 501 ", " 502 ") + acceptedRow })), denied("owner_refused"));
  assert.deepEqual(await linuxProof(fakeProc({ procs: { "100": { "5": "socket:[612]" }, "101": { "4": "socket:[611]", "8": "socket:[612]" }, "99": { "8": "socket:[612]" } },
    text: (path) => path === "/proc/99/status" ? uidLine.replaceAll("501", "502") : undefined })), denied());
  assert.deepEqual(await linuxProof(fakeProc({ procs: { "100": { "5": "socket:[612]" }, "101": { "4": "socket:[611]" } } })), denied("owner_refused"));
  assert.deepEqual(await linuxProof(fakeProc({ tcp6: proc6Header + row("0".repeat(32) + ":2CAA", "0".repeat(32) + ":0000", "0A", "614") })), denied("listener_exposed"));
  for (const bad of ["", procHeader, procHeader + listenRow + acceptedRow.trimEnd(),
    procHeader + listenRow + acceptedRow.replace(" 0 612 ", " ")]) {
    assert.deepEqual(await linuxProof(fakeProc({ tcp: bad })), denied());
  }
});

test("Linux refuses a valid TCP table above 8 MiB", async () => {
  const cap = 8 * 1024 * 1024;
  const table = (count: number) => procHeader + listenRow + acceptedRow + Array.from({ length: count }, (_, i) =>
    row("0100007F:0001", "00000000:0000", "0A", String(1_000 + i))).join("");
  const under = table(10);
  const over = table(100_000);
  assert.ok(Buffer.byteLength(under) < cap && Buffer.byteLength(over) > cap);
  assert.deepEqual(await linuxProof(fakeProc({ tcp: under })), proven);
  assert.deepEqual(await linuxProof(fakeProc({ tcp: over })), denied());
});

test("the Linux source reads a file at the cap and refuses one byte more", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "subswitch-owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "tcp");
  const signal = new AbortController().signal;
  for (const cap of [16, 100_000]) {
    const content = "0123456789".repeat(cap / 2).slice(0, cap);
    await writeFile(path, content);
    assert.equal(await owner.linuxOwnerSource.text(path, cap, signal), content);
    await writeFile(path, content + "x");
    assert.equal(await owner.linuxOwnerSource.text(path, cap, signal), "");
  }
});

test("Linux skips the unreadable processes of a systemd user session and proves the owner", async () => {
  const uids: Readonly<Record<string, string>> = { "90": uidLine, "91": uidLine, "92": `Uid:\t${ownerUid}\t0\t0\t0\n`, "93": "Uid:\t0\t0\t0\t0\n" };
  const source = fakeProc({
    // systemd --user, (sd-pam), sudo and a root process, before the server in the process list
    procs: { "100": { "4": "socket:[611]", "5": "socket:[612]" }, "90": { "0": "/dev/null", "1": "socket:[700]" }, "91": {}, "92": {}, "93": {} },
    fails: { "/proc/90/fd/0": "EACCES", "/proc/90/fd/1": "EACCES", "/proc/91/fd": "EACCES", "/proc/92/fd": "EACCES", "/proc/93/fd": "EACCES" },
    text: (path) => path.endsWith("/status") ? uids[path.split("/")[2] ?? ""] : undefined,
  });
  assert.deepEqual(await linuxProof(source), proven);
});

test("Linux returns unverified when only an unreadable process can hold a socket", async () => {
  const procs = { "100": { "5": "socket:[612]" }, "101": { "4": "socket:[611]" } };
  for (const path of ["/proc/101/fd", "/proc/101/fd/4"]) {
    assert.deepEqual(await linuxProof(fakeProc({ procs, fails: { [path]: "EACCES" } })), denied(), path);
    assert.deepEqual(await linuxProof(fakeProc({ procs, fails: { [path]: "EACCES" }, text: otherIdentity })), denied(), path);
  }
});

test("Linux refuses a table row with another UID before and after the scan, also when the scan skips every process", async () => {
  const skipAll = { "/proc/100/fd": "EACCES", "/proc/101/fd": "EACCES" };
  assert.deepEqual(await linuxProof(fakeProc({ fails: skipAll })), denied());
  for (const tcp of [procHeader + listenRow + acceptedRow.replace(" 501 ", " 502 "), procHeader + listenRow.replace(" 501 ", " 502 ") + acceptedRow]) {
    assert.deepEqual(await linuxProof(fakeProc({ tcp, fails: skipAll })), denied("owner_refused"));
    assert.deepEqual(await linuxProof(fakeProc({ text: (path, count) => path === "/proc/net/tcp" && count === 2 ? tcp : undefined })), denied("owner_refused"));
  }
});

test("Linux refuses a holder when any of its four UIDs is not the relay UID", async () => {
  for (const index of otherUids.keys()) {
    const uids = otherUids.map((uid, i) => i === index ? uid : ownerUid);
    const proc = fakeProc({ text: (path) => path === "/proc/100/status" ? `Uid:\t${uids.join("\t")}\n` : undefined });
    assert.deepEqual(await linuxProof(proc), denied("owner_refused"), `other UID at index ${index}`);
  }
});

test("Linux ignores a process or descriptor that ends during the scan", async () => {
  for (const code of ["ENOENT", "ESRCH"]) {
    for (const path of ["/proc/90/stat", "/proc/90/status", "/proc/90/fd", "/proc/90/fd/5"]) {
      assert.deepEqual(await linuxProof(fakeProc({ procs: beforeServer, fails: { [path]: code } })), proven, `${code} ${path}`);
    }
    for (const path of ["/proc/100/stat", "/proc/100/status", "/proc/100/fd", "/proc/100/fd/4", "/proc/100/fd/5"]) {
      assert.deepEqual(await linuxProof(fakeProc({ fails: { [path]: code } })), denied(), `${code} ${path}`);
    }
  }
});

test("Linux accepts a changed process list during the scan", async () => {
  const proc = fakeProc();
  let lists = 0;
  assert.deepEqual(await linuxProof({ ...proc, async *entries(path) {
    yield* proc.entries(path);
    if (path === "/proc" && ++lists > 1) yield "102";
  } }), proven);
});

test("Linux returns unverified when the holder ends after its descriptors were read", async () => {
  // Read 1 gives the name, read 2 comes before the descriptors.
  for (const count of [3, 4]) {
    const proc = fakeProc({ text: (path, n) => {
      if (path === "/proc/100/stat" && n === count) throw Object.assign(new Error("ended"), { code: "ESRCH" });
      return undefined;
    } });
    assert.deepEqual(await linuxProof(proc), denied(), `identity read ${count}`);
  }
});

/** Process 90 comes before the server in the process list. */
const beforeServer = { "90": { "5": "/dev/null", "6": "socket:[613]" }, "100": { "4": "socket:[611]", "5": "socket:[612]" } };

test("Linux returns unverified for any other read error, even for another user", async () => {
  for (const code of ["EIO", "EPERM", "EMFILE"]) {
    for (const path of ["/proc/90/fd", "/proc/90/fd/5"]) {
      assert.deepEqual(await linuxProof(fakeProc({ procs: beforeServer, fails: { [path]: code }, text: otherIdentity })), denied(), `${code} ${path}`);
    }
  }
  assert.deepEqual(await linuxProof(fakeProc({ procs: beforeServer, fails: { "/proc/90/stat": "EACCES" } })), denied());
});

test("Linux returns unverified for EACCES after the first link of a process was read", async () => {
  assert.deepEqual(await linuxProof(fakeProc({ procs: beforeServer, fails: { "/proc/90/fd/6": "EACCES" }, text: otherIdentity })), denied());
  const proc = fakeProc({ procs: beforeServer, text: otherIdentity });
  assert.deepEqual(await linuxProof({ ...proc, async *entries(path) {
    yield* proc.entries(path);
    if (path === "/proc/90/fd") throw Object.assign(new Error("partial folder"), { code: "EACCES" });
  } }), denied());
});

/** Record the order in which the proof opens the descriptor folders. */
function watchScan(source: LinuxOwnerSource) {
  const scanned: string[] = [];
  return { scanned, source: { ...source, entries(path: string) {
    const [, pid] = /^\/proc\/(\d+)\/fd$/.exec(path) ?? [];
    if (pid !== undefined) scanned.push(pid);
    return source.entries(path);
  } } };
}
const named = (pid: string, name: string, start = "321") => stat(pid, start).replace("a name ) with parentheses", name);

test("Linux looks at processes with the server name first and stops at the one that holds every socket", async () => {
  const names: Readonly<Record<string, string>> = { "/proc/95/stat": named("95", "ollama"), "/proc/100/stat": named("100", "ollama") };
  const { scanned, source } = watchScan(fakeProc({
    procs: { ...beforeServer, "95": { "3": "/dev/null" } }, text: (path) => names[path],
    // A full scan refuses this error.
    fails: { "/proc/90/fd": "EIO" },
  }));
  assert.deepEqual(await linuxProof(source), proven);
  assert.deepEqual(scanned, ["95", "100"]);
});

test("Linux gives the server name no weight as evidence", async () => {
  const { scanned, source } = watchScan(fakeProc({ procs: beforeServer, text: (path) => path === "/proc/90/stat" ? named("90", "ollama") : undefined }));
  assert.deepEqual(await linuxProof(source), proven);
  assert.deepEqual(scanned, ["90", "100"]);
  const other = fakeProc({ text: (path) => path === "/proc/100/stat" ? named("100", "ollama") :
    path === "/proc/100/status" ? uidLine.replaceAll("501", "502") : undefined });
  assert.deepEqual(await linuxProof(other), denied("owner_refused"));
});

test("Linux proves one holder of every socket even if another process of the user shares one of them", async () => {
  const procs = { ...beforeServer, "90": { "8": "socket:[612]" } };
  assert.deepEqual(await linuxProof(fakeProc({ procs })), proven);
  const foreign = (path: string) => path === "/proc/90/status" ? uidLine.replaceAll("501", "502") : undefined;
  assert.deepEqual(await linuxProof(fakeProc({ procs, text: foreign })), denied("owner_refused"));
});

test("Linux looks at the last owner first, and only for the same port, process and start time", async () => {
  const starts = ["321"];
  const { scanned, source } = watchScan(fakeProc({ procs: beforeServer,
    text: (path) => path === "/proc/100/stat" ? stat("100", starts.at(-1)) : undefined }));
  const prove = owner.createOllamaOwnerProver({ platform: "linux", uid: ownerUid, proc: source });
  const scan = async (connection = peer) => {
    scanned.length = 0;
    return { result: await prove(connection, budget()), order: scanned.join() };
  };
  assert.deepEqual(await scan(), { result: proven, order: "90,100" });
  assert.deepEqual(await scan(), { result: proven, order: "100" });
  starts.push("322");
  assert.deepEqual(await scan(), { result: proven, order: "90,100" });
  assert.deepEqual(await scan(), { result: proven, order: "100" });
  assert.deepEqual((await scan({ ...peer, client: { ...peer.client, port: 40001 } })).result, denied());
  assert.deepEqual(await scan(), { result: proven, order: "90,100" }, "a failed proof clears the last owner");
});

test("Linux scans every other process when the last owner does not hold this connection", async () => {
  const procs: Record<string, Record<string, string>> = { "100": { "4": "socket:[611]", "5": "socket:[612]" }, "101": {} };
  const prove = owner.createOllamaOwnerProver({ platform: "linux", uid: ownerUid, proc: fakeProc({ procs }) });
  assert.deepEqual(await prove(peer, budget()), proven);
  procs["101"] = { "5": "socket:[612]" };
  procs["100"] = { "4": "socket:[611]" };
  assert.deepEqual(await prove(peer, budget()), denied("owner_refused"));
});

test("Linux proves an IPv4 owner without an IPv6 table and treats a changed table set as unverified", async () => {
  const missing = () => { throw Object.assign(new Error("no table"), { code: "ENOENT" }); };
  assert.deepEqual(await linuxProof(fakeProc({ fails: { "/proc/net/tcp6": "ENOENT" } })), proven);
  assert.deepEqual(await linuxProof(fakeProc({ fails: { "/proc/net/tcp6": "ENOENT" } }), v6Peer), denied());
  for (const count of [1, 2]) {
    const proc = fakeProc({ text: (path, n) => path === "/proc/net/tcp6" && n === count ? missing() : undefined });
    assert.deepEqual(await linuxProof(proc), denied(), `no table in read ${count}`);
  }
  for (const [path, code] of [["/proc/net/tcp", "ENOENT"], ["/proc/net/tcp6", "ESRCH"], ["/proc/net/tcp6", "EACCES"], ["/proc/net/tcp6", "EIO"]] as const) {
    assert.deepEqual(await linuxProof(fakeProc({ fails: { [path]: code } })), denied(), `${code} ${path}`);
  }
});

const pendingRow = row("0200007F:2CAA", "0100007F:9C40", "01", "0", 0);

test("Linux waits for the accept of this connection and then checks the new tables", async () => {
  const until = (reads: number, tcp = procHeader + listenRow + acceptedRow) => fakeProc({ tcp,
    text: (path, count) => path === "/proc/net/tcp" && count <= reads ? procHeader + listenRow + pendingRow : undefined });
  assert.deepEqual(await linuxProof(until(1)), proven);
  assert.deepEqual(await linuxProof(until(10)), proven);
  assert.deepEqual(await linuxProof(until(11)), denied());
  for (const tcp of [procHeader + listenRow + acceptedRow.replace(" 501 ", " 502 "), procHeader + listenRow.replace(" 501 ", " 502 ") + acceptedRow]) {
    assert.deepEqual(await linuxProof(until(1, tcp)), denied("owner_refused"));
  }
  const after = fakeProc({ text: (path, count) => path === "/proc/net/tcp" && count === 2 ? procHeader + listenRow + pendingRow : undefined });
  assert.deepEqual(await linuxProof(after), denied());
});

test("Linux ignores another connection that waits for its accept, but not a listener without an inode", async () => {
  const other = row("0200007F:2CAA", "0100007F:9C41", "01", "0", 0);
  assert.deepEqual(await linuxProof(fakeProc({ tcp: procHeader + listenRow + other + acceptedRow })), proven);
  assert.deepEqual(await linuxProof(fakeProc({ tcp: procHeader + listenRow.replace(" 611 ", " 0 ") + acceptedRow })), denied());
});

test("Linux stops the wait for the accept on cancellation and at the deadline", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let reads = 0;
    const proc = fakeProc({ tcp: procHeader + listenRow + pendingRow, text: (path) => {
      if (path === "/proc/net/tcp" && ++reads === 2 && cancel) controller.abort();
      return undefined;
    } });
    const limit = cancel ? { ...budget(), signal: controller.signal } : { ...budget(), deadline: Date.now() + 50 };
    assert.deepEqual(await owner.proveOllamaOwner(peer, limit, { platform: "linux", uid: ownerUid, proc }), denied());
    const stopped = reads;
    await delay(60);
    assert.equal(reads, stopped);
    assert.ok(cancel ? reads === 2 : reads <= 4);
  }
});

test("Linux refuses a descriptor replaced after the scan", async () => {
  const proc = fakeProc();
  let reads = 0;
  assert.deepEqual(await linuxProof({ ...proc, async link(path) {
    if (path === "/proc/100/fd/5" && ++reads === 2) return "socket:[999]";
    return proc.link(path);
  } }), denied());
});

test("Linux accounts for IPv6 and checks the process UID, start time and refreshed socket table", async () => {
  const loop = "00000000000000000000000001000000";
  const tcp6 = proc6Header + row(`${loop}:2CAA`, `${"0".repeat(32)}:0000`, "0A", "611") +
    row(`${loop}:2CAA`, `${loop}:9C40`, "01", "612");
  assert.deepEqual(await linuxProof(fakeProc({ tcp: procHeader, tcp6 }), v6Peer), proven);
  assert.deepEqual(await linuxProof(fakeProc({ tcp: procHeader, tcp6 }), peer), denied());
  for (const [path, count, value] of [["/proc/100/stat", 3, stat("100", "322")], ["/proc/100/stat", 4, stat("100", "322")],
    ["/proc/100/status", 2, uidLine.replaceAll("501", "502")], ["/proc/100/status", 3, uidLine.replaceAll("501", "502")],
    ["/proc/net/tcp", 2, procHeader + listenRow + acceptedRow.replace(" 612 ", " 622 ")]] as const) {
    assert.deepEqual(await linuxProof(fakeProc({ text: (p, n) => p === path && n === count ? value : undefined })), denied(), `${path} read ${count}`);
  }
  assert.deepEqual(await linuxProof(fakeProc({ text: (p) => p === "/proc/100/status" ? "Name:\tfixture\n" : undefined })), denied());
});

for (const [name, address, error] of [
  ["loopback", "0300007F", "owner_unverified"], ["wildcard", "00000000", "listener_exposed"],
] as const) {
  test(`Linux refuses a ${name} listener added before the second table read`, async () => {
    const tcp = procHeader + listenRow + acceptedRow + row(`${address}:2CAA`, "00000000:0000", "0A", "615");
    const proc = fakeProc({ text: (path, count) => path === "/proc/net/tcp" && count === 2 ? tcp : undefined });
    assert.deepEqual(await linuxProof(proc), denied(error));
  });
}

test("Linux refuses excess process folders or descriptor entries before it can prove the owner", async () => {
  for (const [path, cap] of [["/proc", 4_096], ["/proc/100/fd", 65_536]] as const) {
    const base = fakeProc();
    let lastOpened: string | undefined;
    const source: LinuxOwnerSource = { ...base,
      async *entries(dir) {
        lastOpened = dir;
        if (dir !== path) { yield* base.entries(dir); return; }
        for (let i = 0; i <= cap; i++) yield String(i + (path === "/proc" ? 100 : 1));
      },
      async link(file) {
        if (file === "/proc/100/fd/4" || file === "/proc/100/fd/5") return base.link(file);
        return "/dev/null";
      },
    };
    assert.deepEqual(await linuxProof(source), denied());
    assert.equal(lastOpened, path);
  }
});

test("the proof refuses expired work and returns on cancellation or a stalled OS call", async () => {
  const never = () => new Promise<string>(() => {});
  const observed: AbortSignal[] = [];
  const deps: OllamaOwnerDeps = { platform: "darwin", uid: ownerUid,
    runLsof: (_file, _args, _timeout, signal) => { observed.push(signal); return never(); } };
  assert.deepEqual(await owner.proveOllamaOwner(peer, { ...budget(), deadline: Date.now() - 1 }, deps), denied());
  assert.equal(observed.length, 0);
  const cancel = new AbortController();
  const pending = owner.proveOllamaOwner(peer, { ...budget(), signal: cancel.signal }, deps);
  cancel.abort();
  assert.deepEqual(await pending, denied());
  assert.equal(observed[0]?.aborted, true);
  assert.deepEqual(await owner.proveOllamaOwner(peer, { ...budget(), deadline: Date.now() + 30 }, deps), denied());
  assert.equal(observed[1]?.aborted, true);
  const proc = { ...fakeProc(), text: never };
  assert.deepEqual(await owner.proveOllamaOwner(peer, { ...budget(), deadline: Date.now() + 30 },
    { platform: "linux", uid: ownerUid, proc }), denied());
});
