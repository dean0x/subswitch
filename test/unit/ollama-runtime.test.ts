import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { it } from "node:test";
import type { AppBundleTrustFs } from "../../src/binary-trust.js";
import { parseOllamaTagsReply } from "../../src/ollama-discovery.js";
import type { OllamaConnection } from "../../src/ollama-http.js";
import { ollamaModelRoutability } from "../../src/ollama-models.js";
import { createOllamaRuntime, detectOllamaInstall, type OllamaRuntimeDeps } from "../../src/ollama-runtime.js";
import { ollamaSnapshotLocation, readOllamaSnapshot, stageOllamaSnapshot, type OllamaSnapshot, type OllamaSnapshotInput } from "../../src/ollama-snapshot.js";
import { err, ok, type Result } from "../../src/result.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import { ollamaShowReply, ollamaTagsRow, OLLAMA_DISCOVERY_VERSION as VERSION } from "../fixtures/ollama-replies.js";

const ADDRESS = "127.0.0.1:11434";
const BINARY = "/usr/local/bin/ollama";
const APP = "/Applications/Ollama.app";
const LAUNCHER = `${APP}/Contents/MacOS/Ollama`;
const CLI = `${APP}/Contents/Resources/ollama`;
const folder = "/fake/state";
const sleepTurn = () => setImmediate();

function value<T, E>(result: Result<T, E>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

function deferred<T>() {
  let resolve: (result: T) => void = () => assert.fail("Missing deferred resolver");
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function filesystem(files = [BINARY], unsafe?: string) {
  const inspected: string[] = [];
  const directories = ["/", "/usr", "/usr/local", "/usr/local/bin",
    "/Applications", APP, `${APP}/Contents`, `${APP}/Contents/MacOS`, `${APP}/Contents/Resources`];
  const fs: AppBundleTrustFs = {
    platform: "darwin", uid: 501,
    realpath(path) {
      inspected.push(path);
      if (!files.includes(path) && !(path === APP && files.includes(LAUNCHER))) throw new Error("ENOENT");
      return path;
    },
    lstat(path) {
      return { uid: 0, gid: 80, mode: path === "/Applications" ? 0o775 : path === unsafe ? 0o777 : 0o755,
        isFile: () => files.includes(path), isDirectory: () => directories.includes(path), isSymbolicLink: () => false };
    },
    checkExecutable: () => undefined, readlink: () => assert.fail("Unexpected link"), readBundleExecutable: () => "Ollama",
  };
  return { fs, inspected };
}

function tag(name: string, id = 1) {
  return { ...ollamaTagsRow, name, model: name, digest: id.toString(16).padStart(64, "0") };
}

function fixture(address = ADDRESS) {
  const timers = new Map<number, { at: number; run: () => void }>();
  const snapshots = new Map<string, Result<OllamaSnapshot, "absent" | "unsafe" | "invalid">>();
  const writes: OllamaSnapshotInput[] = [];
  const calls: { name: string; deadline: number; socket: number; signal: AbortSignal }[] = [];
  const spawns: string[] = [];
  let discardCount = 0;
  let now = 0;
  let next = 0;
  let sockets = 0;
  let activeShows = 0;
  let peak = 0;
  let tagsReads = 0;
  const state = {
    version: VERSION as string, tags: [tag("one:latest")], stopped: false, broken: false, writeFails: false,
    ownerRefused: false,
    holdStages: undefined as ((input: OllamaSnapshotInput) => Promise<void>) | undefined,
    spawn: () => Promise.resolve(ok(undefined)),
    show: (_name: string, _signal: AbortSignal): ReturnType<OllamaConnection["readShow"]> =>
      Promise.resolve(ok({ status: 200, text: JSON.stringify(ollamaShowReply) })),
  };
  const deps = {
    now: () => now,
    after(ms, run) { const id = ++next; timers.set(id, { at: now + ms, run }); return () => { timers.delete(id); }; },
    binaryFs: filesystem().fs,
    proveOwner: async () => assert.fail("The fake supplies the proven connection"),
    snapshotDirectory: folder,
    readSnapshot(dir, host) { assert.equal(dir, folder); return snapshots.get(host) ?? err("absent"); },
    async stageSnapshot(dir, host, input, allowed = () => true) {
      assert.equal(dir, folder);
      if (!allowed()) return err("stale");
      if (state.writeFails) return err("write_failed");
      writes.push(input);
      await state.holdStages?.(input);
      return ok({
        discard: async () => { discardCount++; },
        async publish(mayPublish) {
          const old = snapshots.get(host);
          if (!mayPublish() || (old?.ok === true && old.value.revision >= input.revision)) return err("stale");
          if (old?.ok === false && old.error === "unsafe") return err("unsafe");
          snapshots.set(host, ok({ ...input, endpointId: host, rows: input.evidence.map((evidence) => {
            const check = ollamaModelRoutability(evidence);
            return { evidence, verdict: check.ok ? { routable: true, numCtx: check.value.numCtx }
              : { routable: false, reason: check.error } };
          }) }));
          return ok(undefined);
        },
      });
    },
    spawn(plan) { spawns.push(plan.command); return state.spawn(); },
    async withConnection(host, budget, use) {
      assert.equal(host, address);
      const socket = ++sockets;
      const http = (status: number, text: unknown) => ok({ status, text: JSON.stringify(text) });
      return use({
        chatUrl: `http://${address}/api/chat`, chat: () => assert.fail("Runtime must not send chat"),
        readVersion: async () => {
          if (state.ownerRefused) return err({ code: "owner_refused" });
          return state.stopped ? err({ code: "unreachable", connectCause: "refused" }) : http(200, { version: state.version });
        },
        readTags: async () => { tagsReads++; return http(state.broken ? 500 : 200, { models: state.tags }); },
        async readShow(name) {
          calls.push({ name, deadline: budget.deadline, socket, signal: budget.signal });
          peak = Math.max(peak, ++activeShows);
          try { return await state.show(name, budget.signal); } finally { activeShows--; }
        },
      });
    },
  } satisfies OllamaRuntimeDeps;
  const runtime = value(createOllamaRuntime(address, deps));
  const apply = (enabled = true, ms?: number) => value(runtime.apply(enabled, ms));
  const start = async () => { const owner = apply(); value(runtime.activate()); await owner.refresh(); return owner; };
  async function advance(ms: number) {
    now += ms;
    for (const [id, timer] of timers) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.run();
    }
    await sleepTurn();
  }
  const snapshot = () => value(runtime.readSnapshot());
  return { address, deps, state, runtime, apply, start, advance, snapshots, snapshot, writes, calls, spawns,
    get tagsReads() { return tagsReads; }, get peak() { return peak; }, get discards() { return discardCount; },
    get now() { return now; }, get sockets() { return sockets; } };
}

type Fake = ReturnType<typeof fixture>;
function work(f: Fake, row = f.state.tags[0]) {
  assert.ok(row);
  const [item] = value(parseOllamaTagsReply(JSON.stringify({ models: [row] }), f.address, f.state.version)).rows;
  assert.ok(item?.kind === "show");
  return item;
}

it("TP-12 drains a frozen first-seen list by bounded passes", async () => {
  const f = fixture();
  const names = Array.from({ length: 40 }, (_, i) => `model${i}:latest`);
  f.state.tags = names.map((name, i) => tag(name, i));
  const first = deferred<void>();
  const show = f.state.show;
  f.state.show = async (name, signal) => { await first.promise; return show(name, signal); };
  const started = f.start();
  await sleepTurn();
  assert.equal(f.calls.length, 4);
  f.state.tags.reverse();
  await f.advance(1);
  f.state.show = async (name, signal) => {
    if (name.endsWith("15:latest") || name.endsWith("31:latest")) await f.advance(1);
    return show(name, signal);
  };
  first.resolve();
  await started;
  assert.equal(f.tagsReads, 1);
  assert.deepEqual(f.calls.map(({ name }) => name), names);
  assert.equal(f.peak, 4);
  assert.equal(new Set(f.calls.slice(0, 4).map(({ socket }) => socket)).size, 4);
  assert.deepEqual(f.calls.map(({ deadline }) => deadline), names.map((_, i) => i < 16 ? 10_000 : i < 32 ? 10_002 : 10_003));
  assert.equal(f.snapshot().rows.length, 40);
  assert.ok(f.now < 60_000);
});

it("TP-13 coalesces misses and defers incomplete work to cadence", async () => {
  const f = fixture();
  f.state.tags.push(tag("two:latest", 2));
  const pending = deferred<Awaited<ReturnType<OllamaConnection["readShow"]>>>();
  const show = f.state.show;
  f.state.show = (name, signal) => name === "two:latest" ? pending.promise : show(name, signal);
  const owner = f.apply();
  value(f.runtime.activate());
  const first = owner.refresh();
  await sleepTurn();
  assert.equal(f.calls.length, 2);
  const second = owner.refresh();
  pending.resolve(err({ code: "timeout" }));
  value(await first);
  value(await second);
  assert.deepEqual(f.runtime.readRows().map((row) => row.verdict), [
    { routable: true, numCtx: 39_936 }, { routable: false, reason: "model_pending" },
  ]);
  assert.equal(f.snapshot().rows.length, 1);
  f.state.show = show;
  await owner.refresh();
  await f.advance(59_999);
  assert.equal(f.calls.length, 2);
  await f.advance(1);
  assert.deepEqual(f.calls.map(({ name }) => name), ["one:latest", "two:latest", "two:latest"]);
});

it("TP-12 ends each pass at its deadline and moves to the next pass", async () => {
  const f = fixture();
  f.state.tags = Array.from({ length: 17 }, (_, i) => tag(`name${i}:latest`, i));
  const show = f.state.show;
  f.state.show = (_name, signal) => new Promise((resolve) => {
    assert.equal(signal.aborted, false);
    signal.addEventListener("abort", () => resolve(err({ code: "cancelled" })), { once: true });
  });
  const started = f.start();
  await sleepTurn();
  assert.equal(f.calls.length, 4);
  f.state.show = show;
  await f.advance(10_000);
  assert.equal(f.calls[0]?.signal.aborted, true);
  await started;
  assert.deepEqual(f.calls.map(({ name }) => name), ["name0:latest", "name1:latest", "name2:latest", "name3:latest", "name16:latest"]);
});

it("TP-15 and TP-77 block late writes and renames; discard failed stages", async () => {
  const f = fixture();
  const old = await f.start();
  assert.equal(f.discards, 0);
  f.state.writeFails = true;
  await f.advance(60_000);
  assert.deepEqual(await old.refresh(), err("write_failed"));
  assert.equal(f.snapshot().revision, 1);
  f.state.writeFails = false;
  const held = deferred<void>();
  f.state.holdStages = () => held.promise;
  await f.advance(60_000);
  assert.equal(f.writes.length, 2);
  f.apply(false);
  held.resolve();
  await sleepTurn();
  assert.equal(f.snapshot().revision, 1);
  assert.equal(f.discards, 1);
  const missed = deferred<Awaited<ReturnType<OllamaConnection["readShow"]>>>();
  f.state.tags = [tag("new:latest")];
  f.state.show = () => missed.promise;
  f.apply();
  await sleepTurn();
  f.apply(false);
  missed.resolve(ok({ status: 200, text: JSON.stringify(ollamaShowReply) }));
  await sleepTurn();
  assert.equal(f.writes.length, 2);
  assert.equal(f.calls.at(-1)?.signal.aborted, true);
});

it("TP-16 keeps the greatest revision when a stage finishes after owner retirement", async () => {
  const f = fixture();
  const older = deferred<void>();
  f.state.holdStages = () => f.writes.length === 1 ? older.promise : Promise.resolve();
  const first = f.apply();
  value(f.runtime.activate());
  const late = first.refresh();
  await sleepTurn();
  const second = f.apply();
  assert.equal(first.request.epoch, second.request.epoch);
  value(await second.refresh());
  assert.equal(f.snapshot().revision, 2);
  older.resolve();
  assert.deepEqual(await late, err("aborted"));
  assert.equal(f.snapshot().revision, 2);
  assert.equal(f.discards, 1);
});

it("TP-19, TP-76, TP-80 bootstrap an absent snapshot only once per enabled epoch", async () => {
  const f = fixture();
  f.state.stopped = true;
  const owner = f.apply();
  const inactive = owner.refresh();
  await sleepTurn();
  assert.equal(f.sockets, 0);
  assert.deepEqual(await inactive, err("aborted"));
  value(f.runtime.activate());
  await sleepTurn();
  assert.deepEqual(f.spawns, [BINARY]);
  f.state.stopped = false;
  await f.advance(249);
  assert.equal(f.writes.length, 0);
  await f.advance(1);
  value(await owner.refresh());
  assert.equal(f.snapshot().rows.length, 1);
  f.snapshots.delete(ADDRESS);
  f.state.stopped = true;
  await f.advance(60_000);
  assert.equal(f.spawns.length, 1);
  f.apply(false);
  f.apply();
  await sleepTurn();
  assert.equal(f.spawns.length, 2);
  f.runtime.close();
});

it("TP-19 refuses unsafe and invalid bootstrap, then replaces only invalid", async () => {
  for (const fault of ["unsafe", "invalid"] as const) {
    const f = fixture();
    f.snapshots.set(ADDRESS, err(fault));
    f.state.stopped = true;
    const started = f.start();
    await sleepTurn();
    assert.equal(f.spawns.length, 0);
    await started;
    assert.deepEqual(f.runtime.readSnapshot(), err(fault));
    f.state.stopped = false;
    await f.advance(60_000);
    assert.equal(f.runtime.readSnapshot().ok, fault === "invalid");
  }
});

it("TP-22 and TP-56 bind the names, addresses, versions and digests apart", async () => {
  const f = fixture();
  f.state.tags.push(tag("alias:latest"));
  const show = f.state.show;
  f.state.show = (name, signal) => name === "alias:latest" ? Promise.resolve(ok({ status: 403, text: "" })) : show(name, signal);
  await f.start();
  const key = work(f).key;
  assert.equal(f.runtime.readEvidence(key)?.locality, "local");
  assert.equal(f.runtime.readEvidence(work(f, f.state.tags[1]).key)?.locality, "unverified");
  assert.equal(f.runtime.readEvidence({ ...key, canonicalName: "unknown:latest" }), undefined);
  assert.equal(f.runtime.readEvidence({ ...key, address: "[::1]:11500" }), undefined);
  assert.equal(f.runtime.readEvidence({ ...key, serverVersion: "0.40.24" }), undefined);
  assert.equal(f.runtime.readEvidence({ ...key, digest: "f".repeat(64) }), undefined);
  const other = fixture("[::1]:11500");
  assert.deepEqual(other.runtime.readSnapshot(), err("absent"));
  await other.start();
  assert.equal(other.snapshot().endpointId, other.address);
  assert.equal(f.snapshot().endpointId, f.address);
});

it("bounds the live evidence count and rejects unbounded key fields", async () => {
  const f = fixture();
  const owner = await f.start();
  const budget = { deadline: 10, signal: new AbortController().signal };
  const first = work(f);
  await f.runtime.withConnection(budget, async (connection) => {
    for (let i = 0; i < 256; i++) {
      value(await owner.finishDiscovery(connection, work(f, tag(`another${i}:latest`, i)), budget));
    }
    assert.equal(f.runtime.readEvidence(first.key), undefined);
    assert.ok(f.runtime.readEvidence(work(f, tag("another255:latest", 255)).key));
    for (const change of [{ canonicalName: "a".repeat(1024) }, { serverVersion: "1".repeat(1024) }, { digest: "a".repeat(1024) }]) {
      assert.deepEqual(await owner.finishDiscovery(connection, { ...first, key: { ...first.key, ...change } }, budget), err("model_pending"));
    }
    return ok(undefined);
  });
  assert.equal(f.calls.length, 257);
});

it("TP-23 preserves the snapshot on failure but publishes a checked empty list", async () => {
  const f = fixture();
  const owner = await f.start();
  const old = f.snapshot();
  f.state.tags = [];
  f.state.broken = true;
  await f.advance(60_000);
  assert.deepEqual(await owner.refresh(), err({ code: "bad_reply" }));
  assert.deepEqual(f.snapshot(), old);
  f.state.broken = false;
  await f.advance(60_000);
  value(await owner.refresh());
  assert.deepEqual(f.snapshot().rows, []);
  assert.equal(f.snapshot().revision, 2);
  assert.deepEqual(f.runtime.readRows(), []);
});

it("TP-66 detects only trusted app and bin candidates", () => {
  const app = filesystem([LAUNCHER, CLI, `${APP}/Contents/Info.plist`, BINARY]);
  assert.deepEqual(value(detectOllamaInstall(ADDRESS, app.fs)), {
    kind: "app_bundle", command: "/usr/bin/open", args: ["-j", "-a", APP], launcher: "app",
  });
  assert.deepEqual(value(detectOllamaInstall("[::1]:11500", app.fs)), {
    kind: "app_bundle", command: CLI, args: ["serve"], launcher: "server",
  });
  assert.equal(value(detectOllamaInstall(ADDRESS, filesystem().fs)).kind, "other");
  const unsafe = filesystem([CLI, LAUNCHER, `${APP}/Contents/Info.plist`, BINARY, "/workspace/bin/ollama"], "/usr/local/bin");
  assert.deepEqual(detectOllamaInstall("[::1]:11500", { ...unsafe.fs, readBundleExecutable: () => "unknown" }), err("binary_missing"));
  assert.equal(unsafe.inspected.includes("/workspace/bin/ollama"), false);
});

it("TP-177 keeps other models checked after one show 403", async () => {
  const f = fixture();
  f.state.tags.unshift(tag("forbidden:latest", 2));
  const show = f.state.show;
  f.state.show = (name, signal) => name === "forbidden:latest" ? Promise.resolve(ok({ status: 403, text: "" })) : show(name, signal);
  await f.start();
  assert.deepEqual(f.snapshot().rows.map(({ verdict }) => verdict), [
    { routable: false, reason: "model_unverified" }, { routable: true, numCtx: 39_936 },
  ]);
});

it("TP-182 excludes cloud names in background and cold discovery", async () => {
  const f = fixture();
  f.state.tags = [tag("x:cloudy")];
  const owner = await f.start();
  const cold = work(f, tag("ordinary:latest"));
  const cloud = { ...cold, request: { ...cold.request, model: "x:cloudy" }, key: { ...cold.key, canonicalName: "x:cloudy" } };
  const signal = new AbortController().signal;
  await f.deps.withConnection(ADDRESS, { deadline: 5, signal }, async (connection) => {
    assert.deepEqual(await owner.finishDiscovery(connection, cloud, { deadline: 5, signal }), err("cloud_refused"));
    return ok(undefined);
  });
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.snapshot().rows[0]?.verdict, { routable: false, reason: "cloud_refused" });
});

it("TP-53, TP-183 each cold request rechecks on its socket after a remote chunk", async () => {
  const f = fixture();
  const owner = await f.start();
  const item = work(f);
  owner.dropEvidence(item.key);
  assert.equal(f.runtime.readEvidence(item.key), undefined);
  await f.advance(60_000);
  assert.equal(f.runtime.readEvidence(item.key), undefined);
  const signal = new AbortController().signal;
  const budget = { deadline: f.now + 5, signal };
  const cold = () => f.deps.withConnection(ADDRESS, budget, (connection) => owner.finishDiscovery(connection, item, budget));
  const checked = await Promise.all([cold(), cold()]);
  assert.ok(checked.every((result) => result.ok));
  const [a, b] = f.calls.slice(-2);
  assert.ok(a && b && a.socket !== b.socket);
  assert.equal(a.deadline, budget.deadline);
  assert.equal(f.runtime.readEvidence(item.key)?.locality, "local");
  await f.advance(5);
  assert.deepEqual(await cold(), err("model_pending"));
  assert.equal(f.calls.at(-1), b);
});

it("TP-199 keeps an unknown-key verdict through an unchanged refresh", async () => {
  const f = fixture();
  const owner = await f.start();
  const item = work(f);
  const evidence = f.runtime.readEvidence(item.key);
  assert.ok(evidence);
  owner.markUnverified(evidence);
  assert.equal(f.runtime.readEvidence(item.key)?.hasUnverifiedKeys, true);
  await f.advance(60_000);
  assert.deepEqual(f.snapshot().rows[0]?.verdict, { routable: false, reason: "model_unverified" });
  f.state.tags = [tag("one:latest", 2)];
  await f.advance(60_000);
  assert.equal(f.snapshot().rows[0]?.verdict.routable, true);
});

for (const [label, fields, blocked] of [
  ["older version", { subswitchVersion: "0.0.1" }, false],
  ["same version", { subswitchVersion: SUBSWITCH_VERSION }, true],
  ["legacy file", {}, false],
] as const) {
  it(`uses a saved block only for the same Subswitch version: ${label}`, async (t) => {
    const f = fixture();
    const directory = await mkdtemp(join(tmpdir(), "subswitch-ollama-runtime-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const { path, endpointId } = value(ollamaSnapshotLocation(directory, ADDRESS));
    const { key } = work(f);
    await writeFile(path, JSON.stringify({ schemaVersion: 1, address: ADDRESS, endpointId, serverVersion: VERSION,
      revision: 4, evidence: [{ key, locality: "unverified", hasUnverifiedKeys: true, hasTools: true }], ...fields }),
    { mode: 0o600 });
    const runtime = value(createOllamaRuntime(ADDRESS, { ...f.deps, snapshotDirectory: directory,
      readSnapshot: readOllamaSnapshot, stageSnapshot: stageOllamaSnapshot }));
    assert.deepEqual(value(runtime.readSnapshot()).rows.map(({ verdict }) => verdict), [{ routable: false, reason: "model_unverified" }]);
    assert.equal(runtime.readEvidence(key), undefined);
    const generation = value(runtime.apply(true));
    value(runtime.activate());
    value(await generation.refresh());
    assert.deepEqual(f.calls.map(({ name }) => name), blocked ? [] : [key.canonicalName]);
    assert.equal(runtime.readEvidence(key)?.locality, blocked ? "unverified" : "local");
    runtime.close();
  });
}

for (const saved of [true, false]) {
  // The refresh saves a block, up to about 60 s later. This test records that limit.
  it(saved ? "keeps a saved block after a restart" : "loses a block if the relay restarts before the save", async (t) => {
    const f = fixture();
    const directory = await mkdtemp(join(tmpdir(), "subswitch-ollama-block-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const { key } = work(f);
    const relay = async () => {
      const runtime = value(createOllamaRuntime(ADDRESS, { ...f.deps, snapshotDirectory: directory,
        readSnapshot: readOllamaSnapshot, stageSnapshot: stageOllamaSnapshot }));
      const owner = value(runtime.apply(true));
      value(runtime.activate());
      value(await owner.refresh());
      return { runtime, owner };
    };
    const { runtime, owner } = await relay();
    const evidence = runtime.readEvidence(key);
    assert.equal(evidence?.locality, "local");
    owner.markUnverified(evidence);
    assert.equal(runtime.readEvidence(key)?.hasUnverifiedKeys, true);
    if (saved) {
      await f.advance(60_000);
      value(await owner.refresh());
    }
    runtime.close();
    const next = await relay();
    assert.equal(next.runtime.readEvidence(key)?.hasUnverifiedKeys, saved);
    next.runtime.close();
  });
}

it("TP-79 aborts a start poll without a second spawn or a later read", async () => {
  const f = fixture();
  f.state.stopped = true;
  f.apply();
  value(f.runtime.activate());
  await sleepTurn();
  assert.equal(f.spawns.length, 1);
  const sockets = f.sockets;
  f.runtime.close();
  await f.advance(60_000);
  assert.equal(f.sockets, sockets);
  assert.equal(f.spawns.length, 1);
});

it("TP-77 rechecks permission after detection in the spawn turn", async (t) => {
  const f = fixture();
  f.state.stopped = true;
  t.mock.method(f.deps.binaryFs, "checkExecutable", () => f.apply(false));
  f.apply();
  value(f.runtime.activate());
  await sleepTurn();
  assert.equal(f.runtime.enabled, false);
  assert.deepEqual(f.spawns, []);
});

it("TP-77 never spawns on a taken port or with a late epoch", async () => {
  const f = fixture();
  const owner = await f.start();
  const taken = await owner.request.start({ deadline: 100 });
  assert.equal(taken.ok, true);
  f.state.ownerRefused = true;
  const shouldRefuse = owner.request.start({ deadline: 100 });
  await sleepTurn();
  assert.deepEqual(f.spawns, []);
  assert.deepEqual(await shouldRefuse, err("owner_refused"));
  f.apply(false);
  f.apply();
  f.state.stopped = true;
  assert.equal((await owner.request.start({ deadline: 100 })).ok, false);
  assert.deepEqual(f.spawns, []);
});
