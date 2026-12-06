import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig, MAX_CONFIG_BYTES, resolveConfigCandidates } from "../../src/config.js";
import { prepareConfigReload, type ConfigReloadSource } from "../../src/config-reload.js";
import { createConsoleLogger } from "../../src/logger.js";
import { checkServiceParents, loadServiceConfig } from "../../src/relay-service.js";
import { err, ok } from "../../src/result.js";

const reloaded = "level=info event=config_reloaded";
const rejected = (reason: string) => `level=warn event=config_reload_rejected reason=${reason}`;

function fixture(t: TestContext, base = tmpdir()) {
  const cwd = mkdtempSync(join(realpathSync(base), "subswitch-reload-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const user = join(cwd, "user.json");
  const project = join(cwd, "subswitch.config.json");
  const options = { env: {}, cwd, globalConfigPath: user };
  const source: ConfigReloadSource = { paths: [project, user], load: parse => parse(options) };
  return { cwd, user, project, source };
}

function watch(
  source: ConfigReloadSource,
  build: (port: number) => ReturnType<typeof ok<number>> | ReturnType<typeof err<"host">> = ok,
) {
  let elapsed = 0;
  let loads = 0;
  const lines: string[] = [];
  const prepared = prepareConfigReload({ ...source, load: parse => { loads++; return source.load(parse); } });
  assert.equal(prepared.ok, true);
  const get = prepared.value.watch({
    initialSnapshot: prepared.value.initial.config.port,
    build: ({ config }) => build(config.port),
    clock: { monotonic: () => elapsed },
    logger: createConsoleLogger("info", line => lines.push(line), false),
  });
  return { get, at: (ms: number) => { elapsed = ms; return get(); }, loads: () => loads, lines };
}

const setPort = (path: string, port: number) => writeFileSync(path, JSON.stringify({ port }), { mode: 0o600 });

it("selects one explicit or environment source, else the project and user candidates", () => {
  const options = { env: { SUBSWITCH_CONFIG: "/env.json", XDG_CONFIG_HOME: "/xdg" }, cwd: "/project" };
  assert.deepEqual(resolveConfigCandidates({ ...options, configPath: "/explicit.json" }).paths, ["/explicit.json"]);
  assert.deepEqual(resolveConfigCandidates(options).paths, ["/env.json"]);
  const implicit = { ...options, env: { ...options.env, SUBSWITCH_CONFIG: "" } };
  assert.deepEqual(resolveConfigCandidates(implicit).paths, ["/project/subswitch.config.json", "/xdg/subswitch/config.json"]);
  assert.deepEqual(resolveConfigCandidates({ ...implicit, globalConfigPath: false }).paths, ["/project/subswitch.config.json"]);
});

it("keeps the start candidate set and checks it at most once per second", t => {
  const { project, user } = fixture(t);
  const paths: [string] = [user];
  setPort(user, 22001);
  const relay = watch({ paths, load: () => loadConfig({ configPath: user }) });
  paths[0] = project;
  setPort(project, 22002);
  assert.equal(relay.at(1000), 22001);
  assert.equal(relay.loads(), 1);
  const replacement = `${user}.new`;
  setPort(replacement, 22003);
  renameSync(replacement, user);
  assert.equal(relay.at(1999), 22001);
  assert.equal(relay.at(2000), 22003);
  assert.equal(relay.loads(), 2);
  assert.deepEqual(relay.lines, [reloaded]);
});

it("accepts a new source and rejects its loss at stat after acceptance", t => {
  const { project, user, source } = fixture(t);
  setPort(user, 22001);
  const relay = watch(source);
  setPort(project, 22002);
  assert.equal(relay.at(1000), 22002);
  unlinkSync(project);
  assert.equal(relay.at(2000), 22002);
  assert.equal(relay.at(3000), 22002);
  assert.equal(relay.loads(), 2);
  assert.deepEqual(relay.lines, [reloaded, rejected("read")]);
});

it("rejects a successful load that omits a source lost after stat", t => {
  const { project, user, source } = fixture(t);
  setPort(user, 22001);
  setPort(project, 22002);
  let removeDuringLoad = false;
  const relay = watch({ ...source, load: parse => {
    if (removeDuringLoad) unlinkSync(project);
    return source.load(parse);
  } });
  setPort(project, 3200);
  removeDuringLoad = true;
  assert.equal(relay.at(1000), 22002);
  assert.equal(relay.loads(), 2);
  assert.deepEqual(relay.lines, [rejected("read")]);
});

it("checks again after a write inside a read", t => {
  const { project, source } = fixture(t);
  setPort(project, 22001);
  let writeDuringRead = true;
  const relay = watch({ ...source, load: parse => {
    const loaded = source.load(parse);
    if (writeDuringRead) setPort(project, 3200);
    return loaded;
  } });
  writeDuringRead = false;
  assert.equal(relay.get(), 22001);
  assert.equal(relay.at(1000), 3200);
  setPort(project, 23001);
  writeDuringRead = true;
  assert.equal(relay.at(2000), 23001);
  writeDuringRead = false;
  assert.equal(relay.at(3000), 3200);
});

it("keeps the active snapshot if stat throws", t => {
  const { cwd, project, source } = fixture(t);
  const parent = join(cwd, "parent");
  setPort(project, 22001);
  const relay = watch({ ...source, paths: [project, join(parent, "user.json")] });
  writeFileSync(parent, "not a directory");
  assert.equal(relay.at(1000), 22001);
  assert.equal(relay.loads(), 1);
  assert.deepEqual(relay.lines, [rejected("read")]);
});

it("uses the start loader and logs only its reason once per rejected key", t => {
  const { user, project, source } = fixture(t);
  setPort(user, 22001);
  const relay = watch(source);
  writeFileSync(project, "{");
  assert.equal(relay.at(1000), 22001);
  assert.equal(relay.at(2000), 22001);
  assert.equal(relay.loads(), 2);
  writeFileSync(project, JSON.stringify({ hints: {} }));
  assert.equal(relay.at(3000), 22001);
  writeFileSync(project, " ".repeat(MAX_CONFIG_BYTES + 1));
  assert.equal(relay.at(4000), 22001);
  setPort(project, 22002);
  assert.equal(relay.at(5000), 22002);
  assert.deepEqual(relay.lines, [rejected("parse"), rejected("schema"), rejected("size"), reloaded]);
});

it("serves the active snapshot if the file loader throws", t => {
  const { project, source } = fixture(t);
  setPort(project, 22001);
  let fail = false;
  const relay = watch({ ...source, load: parse => {
    if (fail) throw new Error("fixture read failure");
    return source.load(parse);
  } });
  fail = true;
  setPort(project, 3200);
  assert.equal(relay.at(1000), 22001);
  assert.equal(relay.at(2000), 22001);
  fail = false;
  setPort(project, 22003);
  assert.equal(relay.at(3000), 22003);
  assert.deepEqual(relay.lines, [rejected("read"), reloaded]);
});

it("keeps the snapshot and source set when the snapshot build rejects the load", t => {
  const { project, user, source } = fixture(t);
  setPort(user, 22001);
  const relay = watch(source, port => port === 22002 ? err("host" as const) : ok(port));
  setPort(project, 22002);
  assert.equal(relay.at(1000), 22001);
  unlinkSync(project);
  setPort(user, 3200);
  assert.equal(relay.at(2000), 3200);
  assert.deepEqual(relay.lines, [rejected("host"), reloaded]);
});

it("passes the last accepted file and snapshot to the builder after a rejection", t => {
  const { user, source } = fixture(t);
  setPort(user, 22001);
  const prepared = prepareConfigReload(source);
  assert.equal(prepared.ok, true);
  let now = 0;
  const transitions: number[][] = [];
  const get = prepared.value.watch({
    initialSnapshot: 1,
    build: (next, previous, current) => {
      transitions.push([next.config.port, previous.config.port, current]);
      return next.config.port === 22002 ? err("host") : ok(current + 1);
    },
    clock: { monotonic: () => now },
    logger: { log: () => {} },
  });
  for (const [port, snapshot] of [[22002, 1], [22003, 2], [22004, 3]] as const) {
    setPort(user, port);
    now += 1000;
    assert.equal(get(), snapshot);
  }
  assert.deepEqual(transitions, [[22002, 22001, 1], [22003, 22001, 1], [22004, 22003, 2]]);
});

function serviceFixture(t: TestContext) {
  const { cwd } = fixture(t, process.platform === "darwin" ? tmpdir() : homedir());
  const uid = process.getuid?.();
  assert.notEqual(uid, undefined);
  const pinned = join(cwd, "trusted", "pinned.json");
  mkdirSync(dirname(pinned), { mode: 0o700 });
  setPort(pinned, 22001);
  const source: ConfigReloadSource = {
    paths: [pinned], load: () => loadServiceConfig(pinned, uid),
    serviceParentsTrusted: path => uid !== undefined && checkServiceParents(path, uid),
  };
  return { cwd, pinned, source };
}

it("retries a rejected service file after only its ctime changes", async t => {
  const { cwd, pinned, source } = serviceFixture(t);
  const relay = watch(source);
  const other = join(cwd, "hardlink");
  setPort(pinned, 22002);
  const fixedTime = new Date("2020-01-01T00:00:00Z");
  utimesSync(pinned, fixedTime, fixedTime);
  linkSync(pinned, other);
  assert.equal(relay.at(1000), 22001);
  const before = statSync(pinned, { bigint: true });
  // Let the file system clock advance. The reload clock remains fake.
  await delay(25);
  unlinkSync(other);
  const after = statSync(pinned, { bigint: true });
  assert.deepEqual([after.dev, after.ino, after.size, after.mtimeNs], [before.dev, before.ino, before.size, before.mtimeNs]);
  assert.notEqual(after.ctimeNs, before.ctimeNs);
  assert.equal(relay.at(2000), 22002);
  assert.deepEqual(relay.lines, [rejected("read"), reloaded]);
});

it("retries a rejected service file after only a parent mode repair", t => {
  const { cwd, pinned, source } = serviceFixture(t);
  const relay = watch(source);
  setPort(pinned, 3200);
  chmodSync(cwd, 0o720);
  assert.equal(relay.at(1000), 22001);
  assert.equal(relay.at(2000), 22001);
  chmodSync(cwd, 0o700);
  assert.equal(relay.at(3000), 3200);
  assert.deepEqual(relay.lines, [rejected("read"), reloaded]);
});
