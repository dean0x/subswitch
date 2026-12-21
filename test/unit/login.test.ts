import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { loadConfig, MAX_CONFIG_BYTES } from "../../src/config.js";
import { makeRealFsDeps } from "../../src/init.js";
import { loginUsage, parseLogin, runLogin, type LoginDeps } from "../../src/login.js";
import { err, ok } from "../../src/result.js";
import { vetConfig } from "../../src/server.js";

const key = "fixture_key_value_123";
const envName = "SUBSWITCH_ZAI_API_KEY";
const cancel = Symbol("cancel");

type Answer = string | symbol | undefined;
const fixture = async (t: TestContext, content = "{}") => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "subswitch-login-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, "project");
  const path = join(home, "config.json");
  await mkdir(cwd);
  await writeFile(path, content);
  const events: string[] = [];
  const lines: string[] = [];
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
    store: async value => { assert.equal(value, key); events.push("store"); return ok(undefined); },
    readBack: async () => { events.push("read back"); return key; },
    serviceConfigPath: () => undefined,
    validateConfig: config => vetConfig(config, { log() {} }).ok,
    write: line => { lines.push(line); events.push("output"); },
  };
  const run = (changes: Partial<LoginDeps> = {}, accept = false) => {
    const parsed = parseLogin(accept ? ["zai", "--accept-terms"] : ["zai"]);
    assert.ok(parsed.ok);
    return runLogin(parsed.value, { ...deps, ...changes });
  };
  return { deps, run, home, cwd, path, events, lines, read: () => readFile(path, "utf8"),
    setAnswer: (value: Answer) => { answer = value; }, setPassword: (value: Answer) => { password = value; } };
};

it("prints the terms first and changes nothing without yes", async t => {
  const f = await fixture(t);
  for (const answer of ["no", "y", "yes please", "", undefined, cancel]) {
    f.events.length = 0;
    f.lines.length = 0;
    f.setAnswer(answer);
    assert.equal(await f.run(), 1);
    assert.match(f.lines[0] ?? "", /officially supported tools.*local relay.*restrict.*ban.*does not hide.*https:\/\/docs\.z\.ai\//);
    assert.equal(f.lines[1], "Nothing changed.");
    assert.deepEqual(f.events, ["output", "question", "output"]);
    assert.equal(await f.read(), "{}");
  }
});

it("accepts trimmed mixed-case yes once and stores before rename and after staging", async t => {
  const f = await fixture(t, '{"port":5533,"providers":{"zai":{"enabled":false,"requestTimeoutMs":20000}}}');
  const before = await stat(f.path);
  f.setAnswer("  YeS \t");
  assert.equal(await f.run({ env: { ...f.deps.env, [envName]: key }, readBack: async () => {
    f.events.push("read back");
    assert.equal((await stat(f.path)).ino, before.ino);
    return key;
  } }), 0);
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
