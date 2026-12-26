import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { chmodSync, constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { it, type TestContext } from "node:test";
import { noopLogger } from "../../src/logger.js";
import { err, ok } from "../../src/result.js";
import { classifyRelay, relayFolder } from "../../src/relay-record.js";
import { installedServiceConfigPath, installService, loadServiceConfig, servicePlistPath, uninstallService, type ServiceDeps } from "../../src/relay-service.js";
import * as server from "../../src/server.js";

const PORT = 23123;
const LABEL = "com.subswitch.relay";
const UID = process.getuid?.() ?? 501;
const DOMAIN = `gui/${UID}`;
const JOB = `${DOMAIN}/${LABEL}`;
const noListener = { kind: "none" } as const;
const verified = (managedBy: "none" | "launchd") => ({
  kind: "verified", version: "0.8.0", capabilities: { handover: false },
  record: { schemaVersion: 1, pid: 24680, port: PORT, version: "0.8.0", startedAt: "2026-11-22T00:00:00Z",
    nonce: "aa".repeat(16), managedBy },
} as const);

function underHome(home: string, path: string): void {
  const local = relative(home, path);
  assert.ok(isAbsolute(path) && !isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`),
    "service path must stay under the temp home");
}

function fixture(t: TestContext) {
  const base = process.platform === "darwin" ? tmpdir() : homedir();
  const home = mkdtempSync(join(realpathSync(base), "subswitch-service-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const configPath = join(home, ".config", "subswitch", "config.json");
  const execPath = join(home, "node's & tools", "node");
  const entry = join(home, 'entry <&> ".js');
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  mkdirSync(join(execPath, ".."));
  writeFileSync(configPath, JSON.stringify({ port: PORT }), { mode: 0o600 });
  writeFileSync(execPath, "");
  writeFileSync(entry, "");
  const calls: string[][] = [];
  const events: string[] = [];
  const errors: string[] = [];
  const output: string[] = [];
  const plist = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
  const folder = join(home, ".cache", "subswitch", "relay", String(PORT));
  const boot = join(folder, "boot.log");
  for (const path of [servicePlistPath(home), relayFolder(PORT, home), boot, configPath, execPath, entry]) underHome(home, path);
  let elapsed = 0;
  let loaded = false;
  const deps: ServiceDeps = {
    home, uid: UID, platform: "darwin", execPath, entry, logger: noopLogger,
    monotonic: () => elapsed, sleep: async (ms) => { elapsed += ms; },
    errOut: (line) => errors.push(line), out: (line) => output.push(line),
    stop: t.mock.fn(async (port) => { assert.equal(port, PORT); events.push("stop"); return 0; }),
    vet: t.mock.fn<typeof server.vetConfig>((config, logger) => { events.push("vet"); return server.vetConfig(config, logger); }),
    probe: t.mock.fn(async (port) => { assert.equal(port, PORT); return loaded ? verified("launchd") : noListener; }),
    runner: async (path, args) => {
      const [op, , file] = args;
      calls.push([path, ...args]);
      events.push(op ?? "missing");
      if (op === "bootstrap") {
        assert.ok(file);
        underHome(home, file);
        assert.equal(file, plist);
        assert.equal(lstatSync(file).mode & 0o777, 0o644);
        loaded = true;
      }
      if (op === "print") return ok(loaded ? 0 : 113);
      if (op === "bootout") {
        if (!loaded) return ok(3);
        loaded = false;
      }
      return ok(0);
    },
  };
  return { deps, configPath, plist, folder, boot, calls, events, errors, output,
    install: (overrides: Partial<ServiceDeps> = {}) => installService({ ...deps, ...overrides }),
    uninstall: (overrides: Partial<ServiceDeps> = {}) => uninstallService({ ...deps, ...overrides }),
  };
}

it("installs the closed plist with real paths, private logs and only pinned environment values", async (t) => {
  const f = fixture(t);
  const { home, execPath, entry } = f.deps;
  const nodeAlias = join(home, "node-alias");
  const entryAlias = join(home, "entry-alias");
  const ca = join(home, "ca.pem");
  writeFileSync(ca, "test CA file", { mode: 0o600 });
  symlinkSync(execPath, nodeAlias);
  symlinkSync(entry, entryAlias);
  assert.equal(await f.install({ execPath: nodeAlias, entry: entryAlias, nodeExtraCaCerts: ca }), 0);
  const xml = readFileSync(f.plist, "utf8");
  const esc = (path: string) => path.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
  assert.deepEqual([...xml.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]), [
    LABEL, esc(execPath), esc(entry), "serve", "--port", String(PORT), "Interactive", f.folder, "/dev/null", f.boot,
    home, `/usr/bin:/bin:/usr/sbin:/sbin:${esc(join(execPath, ".."))}`, f.configPath, "launchd", ca,
  ]);
  assert.deepEqual([...xml.matchAll(/<key>([^<]*)<\/key>/g)].map((match) => match[1]), [
    "Label", "ProgramArguments", "RunAtLoad", "KeepAlive", "SuccessfulExit", "ThrottleInterval", "ExitTimeOut",
    "ProcessType", "WorkingDirectory", "StandardOutPath", "StandardErrorPath", "EnvironmentVariables",
    "HOME", "PATH", "SUBSWITCH_CONFIG", "SUBSWITCH_MANAGED_BY", "NODE_EXTRA_CA_CERTS",
  ]);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(xml, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
  assert.match(xml, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
  assert.match(xml, /<key>ExitTimeOut<\/key>\s*<integer>40<\/integer>/);
  assert.equal(lstatSync(f.folder).mode & 0o777, 0o700);
  assert.equal(lstatSync(f.boot).mode & 0o777, 0o600);
  assert.deepEqual(f.calls, [["/bin/launchctl", "print", JOB], ["/bin/launchctl", "bootstrap", DOMAIN, f.plist]]);
  assert.equal(servicePlistPath(home), f.plist);
  for (const path of [servicePlistPath(home), f.plist, f.folder, f.boot, f.configPath, nodeAlias, entryAlias, execPath, entry, ca]) {
    underHome(home, path);
  }
  assert.throws(() => underHome(home, join(home, "..", "elsewhere")), /must stay under the temp home/);
});

it("reports a pin only from an owned Subswitch service plist with no process start", async (t) => {
  const f = fixture(t);
  const configPath = join(dirname(f.configPath), 'config & <"\'>.json');
  writeFileSync(configPath, JSON.stringify({ port: PORT }), { mode: 0o600 });
  assert.equal(installedServiceConfigPath(f.deps.home, UID), undefined);
  assert.equal(await f.install({ configPath }), 0);
  const calls = f.calls.length;
  assert.equal(installedServiceConfigPath(f.deps.home, UID), configPath);
  assert.equal(f.calls.length, calls);
  chmodSync(f.plist, 0o664);
  assert.equal(installedServiceConfigPath(f.deps.home, UID), undefined);
});

it("reports the CA path when install succeeds", async (t) => {
  const f = fixture(t);
  const ca = join(f.deps.home, "extra ca.pem");
  writeFileSync(ca, "test CA file", { mode: 0o600 });

  assert.equal(await f.install({ nodeExtraCaCerts: ca }), 0);
  assert.deepEqual(f.output, [`Service NODE_EXTRA_CA_CERTS: ${ca}`]);
});

const caCases = {
  "file is missing": () => {},
  "file is a directory": (path: string) => mkdirSync(path),
  "file is writable by other users": (path: string) => {
    writeFileSync(path, "test CA file", { mode: 0o600 });
    chmodSync(path, 0o622);
  },
  "file is a symbolic link": (path: string, file: string) => symlinkSync(file, path),
  "file has a hard link": (path: string, file: string) => linkSync(file, path),
  "ancestor is writable by other users": (path: string) => {
    writeFileSync(path, "test CA file", { mode: 0o600 });
    chmodSync(dirname(dirname(path)), 0o777);
  },
};

for (const [kind, prepare] of Object.entries(caCases)) {
  it(`refuses install if the CA ${kind}`, async (t) => {
    const f = fixture(t);
    const source = join(f.deps.home, "source.pem");
    const ca = join(f.deps.home, "certs", "extra", "ca.pem");
    mkdirSync(dirname(ca), { recursive: true, mode: 0o700 });
    writeFileSync(source, "test CA file", { mode: 0o600 });
    prepare(ca, source);

    assert.equal(await f.install({ nodeExtraCaCerts: ca }), 1);
    assert.match(f.errors.join("\n"), /NODE_EXTRA_CA_CERTS/);
    assert.deepEqual(f.events, []);
    assert.equal(existsSync(f.plist), false);
  });
}

it("refuses a config path with a symbolic link in a parent folder", async (t) => {
  const f = fixture(t);
  const alias = join(f.deps.home, "config-alias");
  symlinkSync(join(f.deps.home, ".config"), alias);
  const configPath = join(alias, "subswitch", "config.json");

  assert.equal(await f.install({ configPath }), 1);
  assert.match(f.errors.join("\n"), /config path/);
  assert.deepEqual(f.events, []);
  assert.equal(existsSync(f.plist), false);
});

it("refuses the pinned config on the next start if a parent folder becomes writable", async (t) => {
  const f = fixture(t);
  assert.equal(await f.install(), 0);
  assert.equal(loadServiceConfig(f.configPath, UID).ok, true);
  chmodSync(dirname(dirname(f.configPath)), 0o777);

  assert.equal(loadServiceConfig(f.configPath, UID).ok, false);
});

it("refuses an oversized service config before it reads any bytes", (t) => {
  const f = fixture(t);
  writeFileSync(f.configPath, "{}".padEnd(1024 * 1024 + 1));
  const read = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  t.after(() => { read.mock.restore(); syncBuiltinESMExports(); });

  const result = loadServiceConfig(f.configPath, UID);
  assert.ok(!result.ok);
  assert.equal(result.error.reason, "size");
  assert.match(result.error.message, /regular user-owned config file with one link/);
  assert.equal(read.mock.callCount(), 0);
});

for (const phase of ["start", "reload"] as const) {
  it(`refuses a service config FIFO with no writer at ${phase}`, { skip: process.platform === "win32" }, (t) => {
    const f = fixture(t);
    const load = () => loadServiceConfig(f.configPath, UID);
    if (phase === "reload") assert.ok(load().ok);
    unlinkSync(f.configPath);
    execFileSync("mkfifo", ["-m", "600", f.configPath], { timeout: 2_000 });

    const openSync = fs.openSync;
    const requiredFlags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
    let flags = 0;
    const open = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
      if (args[0] === f.configPath) {
        flags = typeof args[1] === "number" ? args[1] : 0;
        // Do not let a regression block the runner in openSync.
        if ((flags & requiredFlags) !== requiredFlags) throw new Error("missing FIFO open flags");
      }
      return openSync(...args);
    });
    const read = t.mock.method(fs, "readSync");
    syncBuiltinESMExports();
    t.after(() => { open.mock.restore(); read.mock.restore(); syncBuiltinESMExports(); });

    const result = load();
    assert.equal(flags & requiredFlags, requiredFlags);
    assert.equal(result.ok ? "accepted" : result.error.reason, "read");
    assert.equal(read.mock.callCount(), 0);
  });
}

it("refuses a config file owned by another user even if root owns its parents", async (t) => {
  const f = fixture(t);
  assert.equal(loadServiceConfig(f.configPath, UID).ok, true);
  const statPath = fs.lstatSync;
  const statMock = t.mock.method(fs, "lstatSync", (path: Parameters<typeof lstatSync>[0]) => {
    const stat = statPath(path, { throwIfNoEntry: false });
    // Model root-owned parents without changes to their real ownership.
    return stat && typeof path === "string" && f.configPath.startsWith(`${path}${sep}`)
      ? Object.assign(stat, { uid: 0 }) : stat;
  });
  syncBuiltinESMExports();
  t.after(() => { statMock.mock.restore(); syncBuiltinESMExports(); });

  assert.equal(await f.install({ uid: UID + 1 }), 1);
  assert.match(f.errors.at(-1) ?? "", /regular user-owned config file/);
  assert.deepEqual(f.events, []);
  assert.equal(existsSync(f.plist), false);
});

it("refuses a hard-linked config file", async (t) => {
  const f = fixture(t);
  const link = join(f.deps.home, "config-link.json");
  linkSync(f.configPath, link);

  assert.equal(await f.install(), 1);
  assert.match(f.errors.at(-1) ?? "", /regular user-owned config file with one link/);
  assert.deepEqual(f.events, []);
  assert.equal(existsSync(f.plist), false);

  unlinkSync(link);
  assert.equal(await f.install(), 0);
});

it("refuses install when LaunchAgents allows writes by other users", async (t) => {
  const f = fixture(t);
  const agents = dirname(f.plist);
  mkdirSync(agents, { recursive: true, mode: 0o755 });
  chmodSync(agents, 0o777);

  assert.equal(await f.install(), 1);
  assert.match(f.errors.at(-1) ?? "", /unsafe LaunchAgents folder/);
  assert.deepEqual(f.calls, []);
  assert.equal(existsSync(f.plist), false);

  chmodSync(agents, 0o755);
  assert.equal(await f.install(), 0);
});

it("stops a verified detached relay and unloads an old job before bootstrap", async (t) => {
  const f = fixture(t);
  assert.equal(await f.install(), 0);
  assert.doesNotMatch(readFileSync(f.plist, "utf8"), /NODE_EXTRA_CA_CERTS/);
  f.events.length = 0;
  const probe = t.mock.fn(f.deps.probe);
  probe.mock.mockImplementationOnce(async () => verified("none"));
  assert.equal(await f.install({ probe }), 0);
  assert.deepEqual(f.events, ["vet", "print", "stop", "bootout", "print", "bootstrap"]);
  assert.deepEqual(f.calls.slice(-4), [
    ["/bin/launchctl", "print", JOB], ["/bin/launchctl", "bootout", JOB], ["/bin/launchctl", "print", JOB],
    ["/bin/launchctl", "bootstrap", DOMAIN, f.plist],
  ]);
});

it("does not publish a plist or bootstrap if the detached relay cannot stop", async (t) => {
  const f = fixture(t);
  assert.equal(await f.install({ probe: async () => verified("none"), stop: async () => 1 }), 1);
  assert.match(f.errors.join("\n"), /could not stop the detached relay/);
  assert.deepEqual(f.calls, [["/bin/launchctl", "print", JOB]]);
  assert.equal(existsSync(f.plist), false);
  assert.equal(existsSync(f.boot), false);
});

it("reports the publish error and the prior stop when the boot log cannot open", async (t) => {
  const f = fixture(t);
  mkdirSync(f.boot, { recursive: true, mode: 0o700 });

  assert.equal(await f.install({ probe: async () => verified("none") }), 1);
  assert.deepEqual(f.events, ["vet", "print", "stop"]);
  assert.deepEqual(f.errors, ["subswitch: cannot open the service boot log; the earlier detached relay was stopped"]);
  assert.equal(existsSync(f.plist), false);
});

it("refuses a non-macOS request before it touches service files or runs dependencies", async (t) => {
  const f = fixture(t);
  const bad = { platform: "linux", home: join(f.deps.home, "missing") } as const;
  assert.equal(await f.install(bad), 1);
  assert.equal(await f.uninstall(bad), 1);
  assert.ok(f.errors.length === 2 && f.errors.every((line) => /launchd on macOS/.test(line)));
  assert.deepEqual(f.events, []);
  assert.equal(existsSync(bad.home), false);
});

it("uses the pinned explicit config and refuses an Anthropic host before any write", async (t) => {
  const f = fixture(t);
  const configPath = join(f.deps.home, "selected.json");
  writeFileSync(configPath, JSON.stringify({ port: PORT, anthropic: { baseUrl: "https://other.example" } }), { mode: 0o600 });
  const result = await f.install({ configPath, vet: server.vetConfig });
  assert.equal(result, 1);
  assert.match(f.errors.join("\n"), /anthropic\.baseUrl/);
  assert.equal(existsSync(join(f.deps.home, "Library")), false);
  assert.equal(existsSync(f.folder), false);
  assert.deepEqual(f.calls, []);
});

it("keeps the current relay in place when a redirect target is invalid", async (t) => {
  const f = fixture(t);
  writeFileSync(f.configPath, JSON.stringify({ port: PORT, modelRedirects: {
    "claude-opus-5-5": { target: "codex:unknown-model" },
  } }));
  assert.equal(await f.install({ probe: async () => verified("none") }), 1);
  assert.match(f.errors.join("\n"), /Invalid modelRedirects: modelRedirects\.claude-opus-5-5:/);
  assert.deepEqual(f.events, ["vet"]);
  assert.deepEqual(f.calls, []);
  assert.equal(existsSync(f.plist), false);
});

it("refuses relative and control paths, writable config, symlink parents and symlink plists", async (t) => {
  const f = fixture(t);
  for (const overrides of [{ configPath: "relative.json" }, { nodeExtraCaCerts: "relative.pem" },
    { entry: `${f.deps.entry}\n` }, { execPath: "node" }]) {
    assert.equal(await f.install(overrides), 1);
  }
  chmodSync(f.configPath, 0o622);
  assert.equal(await f.install(), 1);
  chmodSync(f.configPath, 0o600);
  assert.equal(existsSync(join(f.deps.home, "Library")), false);
  const library = join(f.deps.home, "Library");
  mkdirSync(library, { mode: 0o755 });
  const agents = join(library, "LaunchAgents");
  symlinkSync(f.deps.home, agents);
  assert.equal(await f.install(), 1);
  unlinkSync(agents);
  mkdirSync(agents, { mode: 0o755 });
  symlinkSync(f.configPath, f.plist);
  assert.equal(await f.install(), 1);
  assert.equal(lstatSync(f.plist).isSymbolicLink(), true);
  assert.equal(existsSync(f.folder), false);
  assert.deepEqual(f.calls, []);
});

for (const kind of ["foreign", "legacy"] as const) {
  it(`refuses a ${kind} listener without service writes or stop`, async (t) => {
    const f = fixture(t);
    assert.equal(await f.install({ probe: async () => ({ kind }) }), 1);
    assert.deepEqual(f.events, ["vet"]);
    assert.equal(existsSync(join(f.deps.home, "Library")), false);
    assert.equal(existsSync(f.folder), false);
  });
}

it("refuses an unanswered listener without a plist or launchctl call", async (t) => {
  const f = fixture(t);
  const probe: ServiceDeps["probe"] = (port, deps) => classifyRelay(port, {
    ...deps, requestHealth: async () => { throw Object.assign(new Error(), { code: "ECONNRESET" }); },
  });
  assert.equal(await f.install({ probe }), 1);
  assert.deepEqual(f.events, ["vet"]);
  assert.equal(existsSync(f.plist), false);
});

for (const stage of ["bootstrap", "verify"] as const) {
  it(`rolls back a failed ${stage} and reports that the detached relay stopped`, async (t) => {
    const f = fixture(t);
    let probes = 0;
    const runner: ServiceDeps["runner"] = async (...args) => {
      const result = await f.deps.runner(...args);
      return stage === "bootstrap" && args[1][0] === "bootstrap" ? err("failed") : result;
    };
    assert.equal(await f.install({ runner, probe: async () => { probes++; return verified("none"); } }), 1);
    assert.deepEqual(f.events, ["vet", "print", "stop", "bootstrap", "bootout", "print"]);
    assert.equal(existsSync(f.plist), false);
    assert.equal(existsSync(f.boot), true);
    assert.equal(f.errors.length, 1);
    assert.match(f.errors[0] ?? "", /earlier detached relay was stopped/);
    assert.doesNotMatch(f.errors[0] ?? "", /earlier service was removed/);
    assert.equal(f.deps.monotonic(), stage === "verify" ? 8_000 : 0);
    assert.ok(probes <= 42);
  });
}

for (const rollbackFails of [false, true]) {
  it(`reports ${rollbackFails ? "a rollback failure without a removal claim" : "the removal and how to reinstall"} after a failed reinstall`, async (t) => {
    const f = fixture(t);
    assert.equal(await f.install(), 0);
    assert.equal(existsSync(f.plist), true);
    const probe = t.mock.fn<ServiceDeps["probe"]>(async () => noListener);
    probe.mock.mockImplementationOnce(f.deps.probe);
    let bootouts = 0;
    const runner: ServiceDeps["runner"] = (...args) => {
      if (args[1][0] === "bootout" && ++bootouts === 2 && rollbackFails) return Promise.resolve(err("failed"));
      return f.deps.runner(...args);
    };

    assert.equal(await f.install({ probe, runner }), 1);
    assert.equal(existsSync(f.plist), rollbackFails);
    assert.equal(bootouts, 2);
    assert.equal(f.deps.monotonic(), 8_000);
    assert.deepEqual(f.errors, [rollbackFails
      ? "subswitch: the launchd relay did not start; rollback failed: launchctl bootout failed"
      : "subswitch: the launchd relay did not start; the earlier service was removed; run install again with the earlier settings"]);
  });
}

it("leaves no service on a print failure and keeps an existing plist on a bootout failure", async (t) => {
  const f = fixture(t);
  assert.equal(await f.install({ probe: async () => verified("none"), runner: async () => err("unavailable") }), 1);
  assert.deepEqual(f.events, ["vet"]);
  assert.equal(existsSync(f.plist), false);
  assert.equal(await f.install(), 0);
  const original = readFileSync(f.plist, "utf8");
  const runner: ServiceDeps["runner"] = (...args) => args[1][0] === "bootout" ? Promise.resolve(ok(5)) : f.deps.runner(...args);
  const ca = join(f.deps.home, "new.pem");
  writeFileSync(ca, "test CA file", { mode: 0o600 });
  assert.equal(await f.install({ nodeExtraCaCerts: ca, runner }), 1);
  assert.match(f.errors.at(-1) ?? "", /launchctl bootout failed/);
  assert.equal(readFileSync(f.plist, "utf8"), original);
});

it("unloads an installed job, removes its plist and keeps its logs; a second uninstall succeeds", async (t) => {
  const f = fixture(t);
  assert.equal(await f.install(), 0);
  writeFileSync(f.boot, "keep this log");
  assert.equal(await f.uninstall(), 0);
  assert.equal(await f.uninstall(), 0);
  assert.equal(existsSync(f.plist), false);
  assert.equal(readFileSync(f.boot, "utf8"), "keep this log");
  assert.deepEqual(f.calls.slice(-4), [
    ["/bin/launchctl", "bootout", JOB], ["/bin/launchctl", "print", JOB],
    ["/bin/launchctl", "bootout", JOB], ["/bin/launchctl", "print", JOB],
  ]);
});

it("preserves the plist on uninstall when LaunchAgents allows writes by other users", async (t) => {
  const f = fixture(t);
  assert.equal(await f.install(), 0);
  const original = readFileSync(f.plist, "utf8");
  chmodSync(dirname(f.plist), 0o777);

  assert.equal(await f.uninstall(), 1);
  assert.match(f.errors.at(-1) ?? "", /unsafe LaunchAgents folder/);
  assert.equal(readFileSync(f.plist, "utf8"), original);

  chmodSync(dirname(f.plist), 0o755);
  assert.equal(await f.uninstall(), 0);
  assert.equal(existsSync(f.plist), false);
});

it("preserves the plist if another user requests uninstall (a plist-only owner test needs root)", async (t) => {
  const f = fixture(t);
  assert.equal(await f.install(), 0);
  const original = readFileSync(f.plist, "utf8");

  assert.equal(await f.uninstall({ uid: UID + 1 }), 1);
  assert.match(f.errors.at(-1) ?? "", /unsafe LaunchAgents folder/);
  assert.equal(readFileSync(f.plist, "utf8"), original);

  assert.equal(await f.uninstall(), 0);
  assert.equal(existsSync(f.plist), false);
});

it("preserves a plist with a different label and reports a launchctl error or 45 second timeout", async (t) => {
  const f = fixture(t);
  assert.equal(await f.install(), 0);
  const xml = readFileSync(f.plist, "utf8");
  writeFileSync(f.plist, xml.replace(LABEL, "other.relay"));
  assert.equal(await f.uninstall(), 1);
  assert.match(readFileSync(f.plist, "utf8"), /other\.relay/);
  writeFileSync(f.plist, xml);
  assert.equal(await f.uninstall({ runner: async () => ok(5) }), 1);
  assert.equal(f.deps.monotonic(), 0);
  assert.equal(await f.uninstall({ runner: async () => ok(0) }), 1);
  assert.equal(f.deps.monotonic(), 45_000);
  assert.equal(readFileSync(f.plist, "utf8"), xml);
});

it("TP-183 loads a pinned user config in a repository with a full Devin block", t => {
  const f = fixture(t);
  const devin = { enabled: true, binaryPath: "/fixture/bin/devin", termsNotice: "2026-12-22" };
  writeFileSync(f.configPath, JSON.stringify({ providers: { devin } }));
  writeFileSync(join(f.deps.home, ".git"), "");
  const result = loadServiceConfig(f.configPath, UID);
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  const loaded = result.value.config.providers.devin;
  assert.deepEqual({ enabled: loaded.enabled, binaryPath: loaded.binaryPath, termsNotice: loaded.termsNotice }, devin);
});
it("makes the default user config for a new user, and the next start accepts it", async (t) => {
  const f = fixture(t);
  const folder = dirname(f.configPath);
  rmSync(dirname(folder), { recursive: true });
  assert.equal(await f.install({ port: String(PORT) }), 0, f.errors.join("\n"));
  assert.equal(readFileSync(f.configPath, "utf8"), "{}\n");
  assert.equal(lstatSync(f.configPath).mode & 0o777, 0o600);
  assert.equal(lstatSync(folder).mode & 0o777, 0o700);
  assert.ok(f.output.some(line => line.includes(f.configPath)), "the output names the new file");
  assert.equal(installedServiceConfigPath(f.deps.home, UID), f.configPath);
  assert.equal(loadServiceConfig(f.configPath, UID).ok, true);
});

it("keeps an existing user config and does not report a new file", async (t) => {
  const f = fixture(t);
  const before = readFileSync(f.configPath, "utf8");
  assert.equal(await f.install(), 0);
  assert.equal(readFileSync(f.configPath, "utf8"), before);
  assert.deepEqual(f.output, []);
});

it("does not make a config file for an absent --config path or below a linked folder", async (t) => {
  const f = fixture(t);
  const selected = join(f.deps.home, "selected.json");
  assert.equal(await f.install({ configPath: selected, port: String(PORT) }), 1);
  assert.equal(existsSync(selected), false);

  const real = join(f.deps.home, "real-config");
  const config = dirname(dirname(f.configPath));
  rmSync(config, { recursive: true });
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, config);
  assert.equal(await f.install({ port: String(PORT) }), 1);
  assert.match(f.errors.at(-1) ?? "", /parent folders of the service config path/);
  assert.equal(existsSync(join(real, "subswitch")), false);
  assert.deepEqual(f.calls, []);
});
