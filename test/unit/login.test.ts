import "../helpers/keychain-guard.js";
import assert from "node:assert/strict";
import childProcess, { execFile } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it, mock, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { ApiKeyReaderDeps, ApiKeySpec } from "../../src/api-key-reader.js";
import type { LoginDeps } from "../../src/login.js";

const key = "fixture_key_value_123";
const read = mock.fn(async (..._args: Parameters<ApiKeyReaderDeps["exec"]>) => ({ stdout: `${key}\n` }));
const originalExecFile = Object.getOwnPropertyDescriptor(childProcess, "execFile");
assert.ok(originalExecFile);
const fake = Object.assign(() => assert.fail("Unexpected process call"), { [promisify.custom]: read });
Object.defineProperty(childProcess, "execFile", { ...originalExecFile, value: fake });
syncBuiltinESMExports();
after(() => { Object.defineProperty(childProcess, "execFile", originalExecFile); syncBuiltinESMExports(); });
// Load source modules only after the fake is in place.
const { liveLoginKeychainDeps, vetConfig } = await import("../../src/server.js");
const { loadConfig, MAX_CONFIG_BYTES } = await import("../../src/config.js");
const { makeRealFsDeps } = await import("../../src/init.js");
const { loginUsage, parseLogin, runLogin } = await import("../../src/login.js");
const { err, ok } = await import("../../src/result.js");

const envName = "SUBSWITCH_ZAI_API_KEY";
const cancel = Symbol("cancel");

type Answer = string | symbol | undefined;
const fixture = async (t: TestContext, content = "{}") => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "subswitch-login-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "project");
  const path = join(home, "config.json");
  await mkdir(cwd);
  await writeFile(path, content, { mode: 0o600 });
  const events: string[] = [];
  const lines: string[] = [];
  const storeSpecs: ApiKeySpec[] = [];
  const readBackSpecs: ApiKeySpec[] = [];
  const recordReadBack = (spec: ApiKeySpec): void => { readBackSpecs.push(spec); events.push("read back"); };
  const fs = makeRealFsDeps({ privateTarget: true });
  let answer: Answer = "yes";
  let password: Answer = key;
  const deps: LoginDeps = {
    platform: "darwin", isTTY: true, env: { HOME: home, SUBSWITCH_CONFIG: path }, cwd,
    prompts: async () => ({
      text: async () => { events.push("question"); return answer; },
      password: async () => { events.push("masked"); return password; },
    }),
    fs: {
      readFile: fs.readFile,
      async stageWrite(...args) {
        events.push("stage");
        const stage = await fs.stageWrite(...args);
        if (!stage.ok) return stage;
        return ok({ ...stage.value, commit: async () => { events.push("rename"); return stage.value.commit(); } });
      },
    },
    store: async (value, spec) => { storeSpecs.push(spec); assert.equal(value, key); events.push("store"); return ok(undefined); },
    readBack: async spec => { recordReadBack(spec); return key; },
    serviceConfigPath: () => undefined,
    validateConfig: config => vetConfig(config, { log() {} }).ok,
    write: line => { lines.push(line); events.push("output"); },
  };
  const run = (changes: Partial<LoginDeps> = {}, accept = false) => {
    const parsed = parseLogin(accept ? ["zai", "--accept-terms"] : ["zai"]);
    assert.ok(parsed.ok);
    return runLogin(parsed.value, { ...deps, ...changes });
  };
  return { deps, run, home, cwd, path, events, lines, storeSpecs, readBackSpecs, recordReadBack,
    read: () => readFile(path, "utf8"), setAnswer: (value: Answer) => { answer = value; },
    setPassword: (value: Answer) => { password = value; } };
};

it("prints the terms first and changes nothing without yes", async t => {
  const f = await fixture(t);
  for (const answer of ["no", "y", "yes please", "", undefined, cancel]) {
    f.events.length = 0;
    f.lines.length = 0;
    f.setAnswer(answer);
    assert.equal(await f.run(), 1);
    const notice = f.lines[0] ?? "";
    assert.match(notice, /officially supported tools.*local relay.*restrict.*ban.*does not hide.*https:\/\/docs\.z\.ai\//);
    assert.match(notice, /A Standard key can charge your Z\.ai balance\. Subswitch cannot tell a Standard key from a Coding Plan key\./);
    assert.equal(f.lines[1], "Nothing changed.");
    assert.deepEqual(f.events, ["output", "question", "output"]);
    assert.equal(await f.read(), "{}");
  }
});

it("accepts trimmed mixed-case yes once and stores before rename and after staging", async t => {
  const f = await fixture(t, '{"port":5533,"providers":{"zai":{"enabled":false,"requestTimeoutMs":20000}}}');
  await chmod(f.path, 0o644);
  const before = await stat(f.path);
  f.setAnswer("  YeS \t");
  const shellKey = "fixture_shell_value_123";
  const oldEnvValue = process.env[envName];
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(platform);
  process.env[envName] = shellKey;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  t.after(() => {
    if (oldEnvValue === undefined) delete process.env[envName];
    else process.env[envName] = oldEnvValue;
    Object.defineProperty(process, "platform", platform);
  });
  assert.equal(execFile, fake);
  assert.equal(promisify(execFile), read);
  const readBack = liveLoginKeychainDeps(f.home).readBack;
  assert.equal(await f.run({ env: { ...f.deps.env, [envName]: shellKey }, readBack: async spec => {
    f.recordReadBack(spec);
    assert.equal((await stat(f.path)).ino, before.ino);
    return readBack(spec);
  } }), 0);
  const destination = (spec: ApiKeySpec) => [spec.keychainService, spec.keychainAccount];
  assert.deepEqual(f.storeSpecs.map(destination), [["Subswitch Z.ai Coding Plan key", "subswitch"]]);
  assert.deepEqual(f.readBackSpecs.map(destination), [["Subswitch Z.ai Coding Plan key", "subswitch"]]);
  assert.equal(read.mock.callCount(), 1);
  const [call] = read.mock.calls;
  assert.ok(call);
  const [program, args, options] = call.arguments;
  assert.equal(program, "/usr/bin/security");
  assert.deepEqual(args, ["find-generic-password", "-s", "Subswitch Z.ai Coding Plan key", "-a", "subswitch", "-w"]);
  assert.deepEqual(options.env, { HOME: f.home });
  assert.deepEqual(f.events.filter(event => event !== "output"), ["question", "masked", "stage", "store", "read back", "rename"]);
  assert.deepEqual(JSON.parse(await f.read()), { port: 5533, providers: { zai: { enabled: true, region: "international", requestTimeoutMs: 20000 } } });
  const after = await stat(f.path);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  assert.equal(f.lines.filter(line => /takes precedence/.test(line)).length, 1);
  assert.match(f.lines.join("\n"), /Keychain.*\n[\s\S]*config.*\n[\s\S]*subswitch doctor/i);
  assert.match(f.lines.join("\n"), /same file.*hot reload/);
  assert.match(f.lines.join("\n"), /replaced.*subswitch restart/i);
  assert.ok(f.lines.some(line => line.includes(f.path)));
  assert.equal(f.lines.join("\n").includes(key), false);
  assert.equal((await f.read()).includes(key), false);
});

it("refuses non-TTY consent without the flag and does not open prompts", async t => {
  const f = await fixture(t);
  assert.equal(await f.run({ isTTY: false }), 1);
  assert.match(f.lines.join("\n"), /--accept-terms.*SUBSWITCH_ZAI_API_KEY/);
  assert.ok(f.events.every(event => event === "output"));
  assert.equal(await f.read(), "{}");
});

it("uses the masked prompt at most three times and makes no change on cancel", async t => {
  const f = await fixture(t);
  for (const [value, attempts] of [[cancel, 1], ["not a valid fixture key", 3], ["format_valid_fixture!", 3]] as const) {
    f.events.length = 0;
    f.lines.length = 0;
    f.setPassword(value);
    assert.equal(await f.run(), 1);
    assert.equal(f.events.filter(event => event === "masked").length, attempts);
    assert.ok(f.events.every(event => ["question", "masked", "output"].includes(event)));
    if (typeof value === "string") assert.equal(f.lines.join("\n").includes(value), false);
    if (value === "format_valid_fixture!") assert.match(f.lines.join("\n"), /SUBSWITCH_ZAI_API_KEY/);
    assert.equal(await f.read(), "{}");
  }
});

it("uses only env presence on other systems or with the flag", async t => {
  const f = await fixture(t);
  const pin = join(f.home, "other.json");
  for (const [platform, accept] of [["linux", false], ["darwin", true]] as const) {
    for (const value of [undefined, "bad", "valid_env_fixture!" ]) {
      f.events.length = 0;
      f.lines.length = 0;
      await writeFile(f.path, "{}");
      assert.equal(await f.run({ platform, env: { ...f.deps.env, [envName]: value }, serviceConfigPath: () => pin }, accept), value?.endsWith("!") ? 0 : 1);
      assert.equal(f.events.includes("question"), !accept);
      assert.ok(!f.events.some(event => ["masked", "store", "read back"].includes(event)));
      if (value?.endsWith("!")) {
        assert.match(f.lines.join("\n"), /before.*subswitch restart.*shell/i);
        assert.ok(f.lines.some(line => line.includes(f.path) && line.includes(pin)));
        assert.equal(f.lines.join("\n").includes(value), false);
      } else {
        assert.match(f.lines.join("\n"), /SUBSWITCH_ZAI_API_KEY/);
        assert.equal(await f.read(), "{}");
      }
    }
  }
});

it("leaves the original config on failed, timed-out, absent or different Keychain results", async t => {
  const f = await fixture(t);
  for (const change of [{ store: async () => err("write_failed" as const) }, { store: async () => err("timeout" as const) },
    { readBack: async () => undefined }, { readBack: async () => "fixture_wrong_value_123" }]) {
    f.events.length = 0;
    f.lines.length = 0;
    assert.equal(await f.run(change), 1);
    assert.match(f.lines.join("\n"), /could not (store|verify) the Z\.ai key/i);
    assert.ok(!f.events.includes("rename"));
    assert.equal(await f.read(), "{}");
    assert.deepEqual((await readdir(f.home)).sort(), ["config.json", "project"]);
  }
});

it("refuses bad config before any Keychain call, with no change", async t => {
  const f = await fixture(t);
  const configWithAgent = (userAgent: string) => JSON.stringify({ providers: { codex: { userAgent } } });
  const nearLimit = configWithAgent("x".repeat(MAX_CONFIG_BYTES - configWithAgent("").length));
  assert.equal(Buffer.byteLength(nearLimit), MAX_CONFIG_BYTES);
  assert.ok(loadConfig({ configPath: f.path, env: {}, readFile: () => nearLimit }).ok);
  for (const [content, diagnostic] of [
    ["\uFEFF{}", /malformed JSON/], ["[]", /expected a JSON object/], ['{"codex":{}}', /unsupported config keys/],
    ['{"providers":null}', /config/i], ['{"providers":{"zai":[]}}', /config/i],
    ['{"providers":{"nonexistent":{}}}', /config/i],
    ['{"providers":{"zai":{"baseUrl":"http://127.0.0.1:8080"}}}', /config/i],
    ['{"authFallbacks":{"sol":{"claudeModel":"sonnet"},"sol":{"claudeModel":"opus"}}}', /config/i],
    ["{}".padEnd(MAX_CONFIG_BYTES + 1), /config exceeds/],
    [nearLimit, /config exceeds/],
  ] as const) {
    f.events.length = 0;
    f.lines.length = 0;
    await writeFile(f.path, content);
    assert.equal(await f.run(), 1);
    assert.match(f.lines.join("\n"), diagnostic);
    assert.ok(!f.events.includes("store"));
    assert.equal(await f.read(), content);
  }
});

for (const mode of [0o602, 0o660, 0o664]) {
  it(`leaves a config with mode ${mode.toString(8)} intact before any Keychain call`, async t => {
    const content = '{"port":5533}\n';
    const f = await fixture(t, content);
    await chmod(f.path, mode);
    assert.equal(await f.run(), 1);
    assert.match(f.lines.join("\n"), /Cannot read the Subswitch config file\./);
    assert.deepEqual(f.storeSpecs, []);
    assert.deepEqual(f.readBackSpecs, []);
    assert.equal(await f.read(), content);
    assert.equal((await stat(f.path)).mode & 0o777, mode);
    assert.deepEqual((await readdir(f.home)).sort(), ["config.json", "project"]);
  });
}

it("preserves a regular config file that changes after the write stage", async t => {
  const f = await fixture(t);
  const edited = '{  "port": 5533 }\n';
  const readBack: LoginDeps["readBack"] = async spec => {
    await writeFile(f.path, edited);
    return f.deps.readBack(spec);
  };
  assert.equal(await f.run({ readBack }), 1);
  assert.match(f.lines.join("\n"), /key is stored.*config did not change.*subswitch login zai/i);
  assert.equal(await f.read(), edited);
  assert.deepEqual((await readdir(f.home)).sort(), ["config.json", "project"]);
});

it("does not store before the staged write and explains a failed rename without a raw error", async t => {
  const f = await fixture(t);
  const blocked = { ...f.deps.fs, stageWrite: async () => err("write" as const) };
  assert.equal(await f.run({ fs: blocked }), 1);
  assert.ok(!f.events.includes("store"));
  const changed = join(f.home, "original.json");
  const interrupted = { ...f.deps, readBack: async () => { await rename(f.path, changed); await mkdir(f.path); return key; } };
  assert.equal(await f.run(interrupted), 1);
  assert.match(f.lines.join("\n"), /key is stored.*config did not change.*subswitch login zai/i);
  assert.equal(await readFile(changed, "utf8"), "{}");
  assert.ok((await stat(f.path)).isDirectory());
});

it("selects the user file and refuses relative, project and linked targets", async t => {
  const f = await fixture(t);
  const project = join(f.cwd, "subswitch.config.json");
  await writeFile(project, '{"port":5533}');
  const userEnv = { HOME: f.home, [envName]: key };
  assert.equal(await f.run({ env: userEnv }, true), 0);
  const user = join(f.home, ".config/subswitch/config.json");
  assert.deepEqual(JSON.parse(await readFile(user, "utf8")), { providers: { zai: { enabled: true, region: "international" } } });
  assert.equal((await stat(user)).mode & 0o777, 0o600);
  const symbolic = join(f.home, "symbolic.json");
  const hard = join(f.home, "hard.json");
  const linkedFolder = join(f.home, "alias");
  await symlink(project, symbolic);
  await link(project, hard);
  await symlink(f.cwd, linkedFolder);
  f.events.length = 0;
  for (const path of ["config.json", project, join(f.cwd, "SUBSWITCH.CONFIG.JSON"), symbolic, hard,
    join(linkedFolder, "config.json"), `${linkedFolder}/../config.json`, `${f.path}/`]) {
    assert.equal(await f.run({ env: { ...userEnv, SUBSWITCH_CONFIG: path } }), 1);
  }
  assert.ok(!f.events.includes("store"));
  assert.equal(await f.read(), "{}");
  assert.equal(await readlink(symbolic), project);
  assert.equal(await readFile(hard, "utf8"), '{"port":5533}');
  assert.equal(await readFile(project, "utf8"), '{"port":5533}');
});

it("uses only the exact flags of the selected provider and lists fake and real rows", () => {
  const table = [{ name: "fixture", flags: ["--other"], run: async () => 0 },
    { name: "zai", flags: ["--accept-terms"], run: async () => 0 }] as const;
  assert.deepEqual(loginUsage(table), ["subswitch login fixture [--other]", "subswitch login zai [--accept-terms]"]);
  for (const args of [["fixture", "--accept-terms"], ["zai", "--other"], ["fixture", "extra"], ["fixture", "--other", "--other"]]) {
    const result = parseLogin(args, table);
    assert.ok(!result.ok);
    assert.match(result.error, /fixture \[--other\].*zai \[--accept-terms\]/);
  }
  assert.ok(parseLogin(["fixture", "--other"], table).ok);
});
