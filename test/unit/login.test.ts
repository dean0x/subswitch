import "../helpers/keychain-guard.mjs";
import assert from "node:assert/strict";
import childProcess, { execFile } from "node:child_process";
import fs from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { registerHooks, syncBuiltinESMExports } from "node:module";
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
const { storeKeychainKey } = await import("../../src/api-key-store.js");
const { liveLoginKeychainDeps, vetConfig } = await import("../../src/server.js");
const { loadConfig, MAX_CONFIG_BYTES } = await import("../../src/config.js");
const { makeClackPrompts, makeRealFsDeps } = await import("../../src/init.js");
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
    prompts: async () => {
      events.push("prompt adapter");
      return {
        text: async () => { events.push("question"); return answer; },
        password: async ({ message }) => {
          assert.equal(message, "Z.ai Coding Plan key");
          events.push("masked");
          return password;
        },
      };
    },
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
    assert.deepEqual(f.events, ["output", "prompt adapter", "question", "output"]);
    assert.equal(await f.read(), "{}");
  }
});

it("accepts each case form of yes with outer space and asks once", async t => {
  const f = await fixture(t);
  for (const yes of ["yes", "yeS", "yEs", "yES", "Yes", "YeS", "YEs", "YES"]) {
    f.events.length = 0;
    f.setAnswer(` \t${yes} \t`);
    assert.equal(await f.run(), 0, yes);
    assert.deepEqual(f.events.filter(event => event === "question"), ["question"], yes);
  }
});

it("stores in Keychain after staging and before rename", async t => {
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
  assert.deepEqual(f.events.filter(event => event !== "output"), ["prompt adapter", "question", "masked", "stage", "store", "read back", "rename"]);
  assert.deepEqual(JSON.parse(await f.read()), { port: 5533, providers: { zai: { enabled: true, region: "international", requestTimeoutMs: 20000 } } });
  const after = await stat(f.path);
  assert.notEqual(after.ino, before.ino);
  assert.equal(after.mode & 0o777, 0o600);
  assert.equal(f.lines.filter(line => /takes precedence/.test(line)).length, 1);
  assert.deepEqual(f.lines.slice(-5), [
    "Z.ai key source: macOS Keychain.", `Subswitch config: ${f.path}`, "Run `subswitch doctor` to check the route.",
    "A relay that loads the same file and can read the key turns Z.ai on at its next hot reload.",
    "If you replaced a key, run `subswitch restart` to load the new key.",
  ]);
  assert.equal(f.lines.join("\n").includes(key), false);
  assert.equal((await f.read()).includes(key), false);
});

it("refuses non-TTY consent without the flag and does not open prompts", async t => {
  const f = await fixture(t);
  assert.equal(await f.run({ isTTY: false }), 1);
  assert.deepEqual(f.lines.slice(1), ["Use a terminal, or use --accept-terms with SUBSWITCH_ZAI_API_KEY."]);
  assert.deepEqual(f.events, ["output", "output"]);
  assert.equal(await f.read(), "{}");
});

it("uses the lazy prompt adapter and leaves the config intact when the masked prompt stops", async t => {
  const f = await fixture(t);
  const invalid = ["^~| ^~|", "<>? <>?", "@#$ @#$"];
  for (const answers of [[cancel], invalid, Array(3).fill("format_valid_fixture!")] as const) {
    f.events.length = 0;
    f.lines.length = 0;
    let attempt = 0;
    const prompts: LoginDeps["prompts"] = async () => {
      const shared = await f.deps.prompts();
      return { ...shared, password: opts => {
        f.setPassword(answers[attempt++]);
        return shared.password(opts);
      } };
    };
    assert.equal(await f.run({ prompts }), 1);
    assert.deepEqual(f.events.filter(event => event !== "output"),
      ["prompt adapter", "question", ...Array(answers.length).fill("masked")]);
    const refusal = answers === invalid ? "The Z.ai key format is not valid."
      : "This key cannot go into Keychain. Use SUBSWITCH_ZAI_API_KEY.";
    assert.deepEqual(f.lines.slice(1), [...Array(answers[0] === cancel ? 0 : 3).fill(refusal), "Nothing changed."]);
    if (answers === invalid) {
      for (const char of new Set(invalid.join("").replaceAll(" ", ""))) {
        assert.equal(f.lines.join("\n").includes(char), false, char);
      }
    } else if (answers[0] !== cancel) assert.equal(f.lines.join("\n").includes("format_valid_fixture!"), false);
    assert.deepEqual(f.storeSpecs, []);
    assert.deepEqual(f.readBackSpecs, []);
    assert.equal(await f.read(), "{}");
  }
});

it("uses the shared Clack adapter only for the interactive key prompt", async t => {
  const f = await fixture(t);
  const calls: string[] = [];
  const source = `
    export const text = ({ message, signal }) => {
      if (message !== "Do you accept this risk? Type yes to continue." || !(signal instanceof AbortSignal)) return "no";
      return "yes";
    };
    export const password = ({ message, signal }) => {
      if (message !== "Z.ai Coding Plan key" || !(signal instanceof AbortSignal)) return "invalid";
      return Symbol("cancel");
    };
  `;
  const hooks = registerHooks({ resolve(specifier, ctx, next) {
    if (specifier !== "@clack/prompts") return next(specifier, ctx);
    calls.push(specifier);
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  } });
  t.after(() => hooks.deregister());
  const prompts = () => makeClackPrompts({ cancelOnEof: true });
  assert.equal(await f.run({ prompts }, true), 1);
  assert.deepEqual(calls, []);
  f.lines.length = 0;
  assert.equal(await f.run({ prompts }), 1);
  assert.deepEqual(calls, ["@clack/prompts"]);
  assert.deepEqual(f.lines.slice(1), ["Nothing changed."]);
  assert.equal(await f.read(), "{}");
  assert.deepEqual(f.storeSpecs, []);
  assert.deepEqual(f.readBackSpecs, []);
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
      assert.equal(f.events.includes("prompt adapter"), !accept);
      assert.ok(!f.events.some(event => ["masked", "store", "read back"].includes(event)));
      if (value?.endsWith("!")) {
        assert.deepEqual(f.lines.slice(1), [
          "Z.ai key source: SUBSWITCH_ZAI_API_KEY.", `Subswitch config: ${f.path}`, "Run `subswitch doctor` to check the route.",
          "A relay that loads the same file and can read the key turns Z.ai on at its next hot reload.",
          "If the relay started before you set the key, run `subswitch stop`, then `subswitch serve --detach` from a shell that has the key.",
          `The macOS service uses ${pin}. This command updated ${f.path}.`,
        ]);
        assert.deepEqual(JSON.parse(await f.read()), { providers: { zai: { enabled: true, region: "international" } } });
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
  for (const mode of ["write_failed", "timeout"] as const) {
    const deadline = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
    const markers = ["fixture-program-error", "fixture-program-stdout", "fixture-program-stderr"] as const;
    const processError = Object.assign(new Error(markers[0]), { stdout: markers[1], stderr: markers[2] });
    const exec = t.mock.fn(async () => {
      if (mode === "timeout") queueMicrotask(() => deadline.abort());
      throw processError;
    });
    f.events.length = 0;
    f.lines.length = 0;
    try {
      const store: LoginDeps["store"] = async (key, spec) => {
        const result = await storeKeychainKey(spec, key, exec, f.home);
        assert.deepEqual(result, { ok: false, error: mode });
        return result;
      };
      assert.equal(await f.run({ store }), 1);
    } finally { timeout.mock.restore(); }
    assert.equal(exec.mock.callCount(), 1);
    assert.deepEqual(f.lines.slice(1), ["Could not store the Z.ai key in Keychain. The config did not change."]);
    assert.equal(markers.some(marker => f.lines.join("\n").includes(marker)), false);
    assert.equal(await f.read(), "{}");
    assert.deepEqual((await readdir(f.home)).sort(), ["config.json", "project"]);
  }
  const successfulExec = t.mock.fn(async () => {});
  const store: LoginDeps["store"] = (key, spec) => storeKeychainKey(spec, key, successfulExec, f.home);
  for (const [label, value] of [["absent", undefined], ["different", "fixture_wrong_value_123"]] as const) {
    f.events.length = 0;
    f.lines.length = 0;
    successfulExec.mock.resetCalls();
    const readBack: LoginDeps["readBack"] = async spec => { f.recordReadBack(spec); return value; };
    assert.equal(await f.run({ store, readBack }), 1, label);
    assert.equal(successfulExec.mock.callCount(), 1, label);
    assert.deepEqual(f.lines.slice(1), ["Could not verify the Z.ai key in Keychain. The config did not change."], label);
    assert.deepEqual(f.events.filter(event => event !== "output"), ["prompt adapter", "question", "masked", "stage", "read back"], label);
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
  const invalidConfig = "The Subswitch config is not valid. Correct it before you run login.";
  const overLimit = `Subswitch config exceeds ${MAX_CONFIG_BYTES} bytes`;
  for (const [content, diagnostic] of [
    ["\uFEFF{}", `${f.path}: malformed JSON — fix or delete this file and run init again`],
    ["[]", `${f.path}: expected a JSON object — fix or delete this file and run init again`],
    ['{"codex":{}}', `unsupported config keys in ${f.path} — move \`codex\` to \`providers.codex\`. `
      + "Edit the file to match subswitch.config.example.json, or delete it and run init again."],
    ['{"providers":null}', invalidConfig], ['{"providers":{"zai":[]}}', invalidConfig],
    ['{"providers":{"nonexistent":{}}}', invalidConfig],
    ['{"providers":{"zai":{"baseUrl":"http://127.0.0.1:8080"}}}', invalidConfig],
    ['{"authFallbacks":{"sol":{"claudeModel":"sonnet"},"sol":{"claudeModel":"opus"}}}', invalidConfig],
    ["{}".padEnd(MAX_CONFIG_BYTES + 1), overLimit],
    [nearLimit, overLimit],
  ] as const) {
    f.events.length = 0;
    f.lines.length = 0;
    await writeFile(f.path, content);
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.lines.slice(1), [diagnostic]);
    assert.deepEqual(f.events, ["output", "prompt adapter", "question", "masked", "output"]);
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
  assert.deepEqual(f.storeSpecs, []);
  assert.deepEqual(f.readBackSpecs, []);
  assert.deepEqual(f.lines.slice(1), ["Cannot prepare the Subswitch config file. Nothing changed."]);
  f.lines.length = 0;
  const marker = "fixture-raw-rename-error";
  const failed = t.mock.method(fs, "renameSync", () => { throw new Error(marker); });
  syncBuiltinESMExports();
  try { assert.equal(await f.run(), 1); }
  finally { failed.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(failed.mock.callCount(), 1);
  assert.equal(f.storeSpecs.length, 1);
  assert.equal(f.readBackSpecs.length, 1);
  assert.deepEqual(f.lines.slice(1), [
    "The Z.ai key is stored. The config did not change. You can safely run `subswitch login zai` again.",
  ]);
  assert.equal(f.lines.join("\n").includes(marker), false);
  assert.equal(await f.read(), "{}");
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

for (const name of ["agy", "devin"]) {
  it(`accepts the ${name} script flag without listing it, and uses no login dependency`, async t => {
    const f = await fixture(t, "not a config");
    const unused = async () => assert.fail(`The ${name} login must not use this dependency`);
    for (const args of [[name], [name, "--accept-terms"]]) {
      const parsed = parseLogin(args);
      assert.ok(parsed.ok);
      assert.equal(await runLogin(parsed.value, { ...f.deps, fs: { readFile: unused, stageWrite: unused }, prompts: unused }), 0);
    }
    assert.deepEqual(f.lines, Array.from({ length: 2 },
      () => `Nothing to do: this route is on, unless \`providers.${name}.enabled\` is \`false\`.`));
    assert.deepEqual(f.events, ["output", "output"]);
    assert.ok(loginUsage().includes(`subswitch login ${name}`));
    assert.equal(parseLogin([name, "--other"]).ok, false);
    assert.equal(parseLogin([name, "--accept-terms", "--accept-terms"]).ok, false);
  });
}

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

it("answers a grok login with one line, does not list it, and uses no login dependency", async t => {
  const f = await fixture(t, "not a config");
  const unused = async () => assert.fail("The grok login must not use this dependency");
  for (const args of [["grok"], ["grok", "--accept-terms"]]) {
    const parsed = parseLogin(args);
    assert.ok(parsed.ok);
    assert.equal(await runLogin(parsed.value, { ...f.deps, fs: { readFile: unused, stageWrite: unused }, prompts: unused }), 0);
  }
  assert.deepEqual(f.lines, Array.from({ length: 2 },
    () => "Subswitch has no sign-in command for Grok. Start `grok` in your terminal and sign in there."));
  assert.deepEqual(f.events, ["output", "output"]);
  assert.ok(!loginUsage().some(line => line.includes("grok")));
  assert.equal(parseLogin(["grok", "--other"]).ok, false);
});
