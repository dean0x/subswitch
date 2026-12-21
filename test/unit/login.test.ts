import assert from "node:assert/strict";
import { lstat, link, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { MAX_CONFIG_BYTES } from "../../src/config.js";
import { makeRealFsDeps } from "../../src/init.js";
import { loadLoginConfig, writeLoginConfig } from "../../src/login-config.js";
import { LOGIN_PROVIDERS, loginUsage, parseLoginArgs, runLogin, type LoginIo, type LoginProvider } from "../../src/login.js";
import { cliChildFolders } from "../helpers/cli-child.js";

const fixture = async (t: TestContext, explicit?: string) => {
  const { home, configHome, configFile } = await cliChildFolders();
  t.after(() => rm(home, { recursive: true }));
  const project = join(home, "subswitch.config.json");
  const env = { HOME: home, XDG_CONFIG_HOME: configHome, SUBSWITCH_CONFIG: explicit === undefined ? configFile : explicit };
  return { home, project, configFile, user: join(configHome, "subswitch", "config.json"),
    config: { cwd: home, env, fs: makeRealFsDeps() } };
};

it("uses the same table to show help, reject arguments and dispatch another provider", async (t) => {
  const f = await fixture(t);
  const received: string[][] = [];
  const io: LoginIo = { ...f.config, home: f.home, terminal: false,
    ask: async () => undefined, out: () => {}, errOut: () => {}, pinnedServiceConfig: () => undefined };
  const fake: LoginProvider = { name: "sample", flags: ["--agree"], handle: async flags => { received.push([...flags]); return 0; } };
  const rows = [...LOGIN_PROVIDERS, fake];
  const usage = loginUsage(rows);
  assert.match(usage, /agy \[--accept-terms\]/);
  assert.match(usage, /sample \[--agree\]/);
  for (const args of [[], ["unknown"], ["--accept-terms", "agy"], ["agy", "other"], ["agy", "--agree"], ["sample", "--accept-terms"],
    ["agy", "--accept-terms", "--accept-terms"], ["agy", "--accept-terms=yes"], ["agy", "--", "--accept-terms"]]) {
    const parsed = parseLoginArgs(args, rows);
    assert.ok(!parsed.ok);
    assert.ok(parsed.error.message.includes(usage));
  }
  const parsed = parseLoginArgs(["sample", "--agree"], rows);
  assert.ok(parsed.ok && parsed.value.kind === "login");
  assert.equal(await runLogin(parsed.value, io), 0);
  assert.deepEqual(received, [["--agree"]]);
});

it("selects only the user file by default and does not load or write the project file", async (t) => {
  const f = await fixture(t, "");
  await writeFile(f.project, "not JSON");
  const loaded = await loadLoginConfig(f.config);
  assert.ok(loaded.ok);
  assert.equal(loaded.value.path, f.user);
  assert.ok((await writeLoginConfig(loaded.value, { port: 4444 }, f.config)).ok);
  assert.deepEqual(JSON.parse(await readFile(f.user, "utf8")), { port: 4444 });
  assert.equal(await readFile(f.project, "utf8"), "not JSON");
});

it("refuses the cwd project file even if it is selected explicitly", async (t) => {
  const f = await fixture(t);
  await writeFile(f.project, "{}");
  const alias = join(f.home, "project-alias");
  await symlink(f.home, alias);
  for (const path of ["./subswitch.config.json", join(alias, "subswitch.config.json")]) {
    assert.ok(!(await loadLoginConfig({ ...f.config, env: { ...f.config.env, SUBSWITCH_CONFIG: path } })).ok);
  }
  assert.equal(await readFile(f.project, "utf8"), "{}");
});

for (const type of ["symbolic", "hard"] as const) {
  it(`refuses a ${type} link without a write`, async (t) => {
    const f = await fixture(t);
    const alias = join(f.home, "link.json");
    await (type === "symbolic" ? symlink : link)(f.configFile, alias);
    assert.ok(!(await loadLoginConfig({ ...f.config, env: { ...f.config.env, SUBSWITCH_CONFIG: alias } })).ok);
    if (type === "hard") assert.ok(!(await loadLoginConfig(f.config)).ok);
    assert.equal(await readFile(f.configFile, "utf8"), "{}");
  });
}

for (const [label, text] of [
  ["oversized", " ".repeat(MAX_CONFIG_BYTES + 1)], ["not JSON", "{"], ["not an object", "[]"],
  ["legacy", '{"codex":{}}'], ["non-object providers", '{"providers":null}'],
  ["non-object provider", '{"providers":{"agy":false}}'],
]) {
  it(`does not load a config that is ${label}`, async (t) => {
    const f = await fixture(t);
    assert.ok(text !== undefined);
    await writeFile(f.configFile, text);
    assert.ok(!(await loadLoginConfig(f.config)).ok);
    assert.equal(await readFile(f.configFile, "utf8"), text);
  });
}

it("checks merged text before any replacement of a valid file", async (t) => {
  const f = await fixture(t);
  const loaded = await loadLoginConfig(f.config);
  assert.ok(loaded.ok);
  assert.ok(!(await writeLoginConfig(loaded.value, { port: "bad" }, f.config)).ok);
  assert.equal(await readFile(f.configFile, "utf8"), "{}");
});

it("replaces the file atomically, preserves raw fields and uses owner-only access", async (t) => {
  const f = await fixture(t);
  await writeFile(f.configFile, '{"port":4000,"providers":{"cursor":{"enabled":false}}}');
  const old = await lstat(f.configFile);
  const loaded = await loadLoginConfig(f.config);
  assert.ok(loaded.ok);
  assert.ok((await writeLoginConfig(loaded.value, { providers: { codex: { aliases: {} } } }, f.config)).ok);
  const stat = await lstat(f.configFile);
  assert.notEqual(stat.ino, old.ino);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(f.configFile, "utf8")), { port: 4000,
    providers: { cursor: { enabled: false }, codex: { aliases: {} } } });
});
