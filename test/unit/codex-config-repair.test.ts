import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { TextDecoder } from "node:util";
import { runCrashSweep } from "../helpers/codex-config-repair-process.js";

const PORT = 4321;
const api = `http://127.0.0.1:${PORT}/codex/v1`;
const subscription = `http://127.0.0.1:${PORT}/codex/backend-api/codex`;
const line = (url = api): string => `openai_base_url = "${url}"`;
const original = `${line()}\nmodel = "native"\n`;
const repaired = 'model = "native"\n';

function fixture(t: TestContext, contents: string | Buffer = original) {
  const base = fs.realpathSync(tmpdir());
  const home = fs.mkdtempSync(join(base, "subswitch-repair-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const folder = join(home, ".codex");
  const file = join(folder, "config.toml");
  const settings = join(home, "settings.json");
  fs.mkdirSync(folder);
  fs.writeFileSync(file, contents);
  const env: Record<string, string | undefined> = { HOME: home, CODEX_HOME: folder, SUBSWITCH_CONFIG: settings };
  const input = { port: PORT, env, home };
  const backup = (number = 1) => `${file}.subswitch-backup-${number}`;
  const text = () => fs.readFileSync(file, "utf8");
  const run = async () => {
    const { prepare } = await import("../../src/codex-config-repair.js");
    return (await prepare(input))();
  };
  return { home, folder, file, settings, env, input, backup, text, run };
}

test("uses the system home folder if the environment names none", async () => {
  const { codexRepairInput } = await import("../../src/codex-config-repair.js");
  // Compare names only. This test must not open a file in the real home folder.
  assert.equal(codexRepairInput(PORT, {}).home, homedir());
  assert.equal(codexRepairInput(PORT, { HOME: "/fixture-home" }).home, "/fixture-home");
});

test("removes only the old setup line and keeps the other bytes", async t => {
  const cases = [api, subscription].flatMap(endpoint => {
    const ownLine = line(endpoint);
    const prefix = `title = "日本語🦉"\nnotes = '''\n${ownLine}\n'''\n`;
    return [
      [`${ownLine}\n${repaired}`, repaired],
      [`${ownLine}\r\nmodel = "native"\r\n`, 'model = "native"\r\n'],
      [`a = 1\n\t${ownLine}\r\nb = 2\n`, "a = 1\nb = 2\n"],
      [`a = 1\n${ownLine}`, "a = 1\n"],
      [`\uFEFF${ownLine}\r\n`, "\uFEFF"],
      [ownLine, ""],
      [`\t${ownLine} \t # keep\r\n`, "\t \t # keep\r\n"],
      [`${prefix}"openai_base_url" = "${endpoint}"\n`, prefix],
    ] as const;
  });
  for (const [before, after] of cases) {
    const f = fixture(t, before);
    const [outcome] = await f.run();
    assert.equal(outcome?.kind, "changed");
    assert.equal(f.text(), after);
    assert.equal(fs.readFileSync(f.backup(), "utf8"), before);
  }
});

test("leaves near forms, comments and table fields unchanged", async t => {
  const cases = [
    line(api.replace("127.0.0.1", "localhost")), line(api.replace("127.0.0.1", "[::1]")), line(`${api}/`),
    `openai_base_url = '${api}'`, line(api.replace(":4321", ":4322")), line(api.replace(":4321", ":04321")),
    `# ${line()}`, `[profiles.native]\n${line()}`, `[profiles.native]\n${line(api.replace(":4321", ":4322"))}`,
    `openai_base_url = "http://127.0.0.1:4321/codex/\\u00761"\n# ${line()}`,
  ];
  for (const before of cases) {
    const f = fixture(t, before);
    assert.equal((await f.run())[0]?.kind, "none", before);
    assert.equal(f.text(), before);
    assert.deepEqual(fs.readdirSync(f.folder), ["config.toml"]);
  }
});

test("uses the running port even when the current address is elsewhere in the file", async t => {
  const before = `${line(api.replace(":4321", ":4322"))}\n# ${line()}`;
  const f = fixture(t, before);
  assert.deepEqual(await f.run(), [{ kind: "none" }]);
  assert.equal(f.text(), before);
  assert.deepEqual(fs.readdirSync(f.folder), ["config.toml"]);
});

test("refuses invalid UTF-8 or invalid TOML with a hit", async t => {
  const marker = "CODEX_FILE_TEXT_MARKER";
  for (const before of [Buffer.concat([Buffer.from(`${original}# ${marker}`), Buffer.from([0xff])]), `${original}[${marker}`]) {
    const f = fixture(t, before);
    const [result] = await f.run();
    assert.equal(result?.kind, "manual");
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.deepEqual(fs.readFileSync(f.file), Buffer.from(before));
    assert.deepEqual(fs.readdirSync(f.folder), ["config.toml"]);
  }
});

test("uses only the earlier address key for the exact endpoint", async t => {
  for (const [current, url, key] of [
    [api, "https://api.openai.com/custom", "apiBaseUrl"],
    [subscription, "http://127.0.0.1:1234/codex/local", "subscriptionBaseUrl"],
  ] as const) {
    const f = fixture(t, `\t${line(current)} # keep\r\n`);
    fs.writeFileSync(f.settings, JSON.stringify({ codexIngress: {
      apiBaseUrl: "https://api.openai.com/custom", subscriptionBaseUrl: "http://127.0.0.1:1234/codex/local",
    } }));
    const [result] = await f.run();
    assert.equal(result?.kind, "changed");
    assert.equal(result.earlier, "restored");
    assert.equal(result.key, key);
    assert.ok(!JSON.stringify(result).includes(url));
    assert.equal(f.text(), `\t${line(url)} # keep\r\n`);
  }
});

test("refuses an earlier address that fails the scheme, host, port or text rule", async t => {
  const cases = [
    ["https://example.test/private", false], ["https://127.0.0.1.example.test/private", false],
    ["https://api.openai.com:444/private", false], ["http://example.test/private", true],
    ["https://a@api.openai.com/private", true], ["https://api.openai.com/\nprivate", true],
    ['https://api.openai.com/"private', true], ["https://api.openai.com/éprivate", true],
    ["https://api.openai.com/\\private", true],
  ] as const;
  for (const [url, allowInsecureBaseUrl] of cases) {
    const f = fixture(t);
    fs.writeFileSync(f.settings, JSON.stringify({ codexIngress: { apiBaseUrl: url, allowInsecureBaseUrl } }));
    const [result] = await f.run();
    assert.equal(result?.kind, "changed");
    assert.equal(result.earlier, "refused", url);
    assert.ok(result.message.includes("It did not put back codexIngress.apiBaseUrl."));
    assert.ok(!JSON.stringify(result).includes("https://"));
    assert.ok(!JSON.stringify(result).includes("http://"));
    assert.equal(f.text(), repaired);
  }
});

test("takes a user opt-in but ignores defaults, own addresses and wrong types", async t => {
  for (const [ingress, earlier] of [
    [{ apiBaseUrl: "https://example.test/path", allowInsecureBaseUrl: true }, "restored"],
    [{ apiBaseUrl: "https://example.test/path", allowInsecureBaseUrl: "true" }, "refused"],
    [{ apiBaseUrl: "https://api.openai.com/v1" }, "none"],
    [{ apiBaseUrl: "http://localhost:9876/codex/backend-api/codex/" }, "none"],
    [{ apiBaseUrl: ["https://example.test/path"], allowInsecureBaseUrl: true }, "none"],
    [{ subscriptionBaseUrl: "http://localhost:9876/my-path" }, "none"],
    [{}, "none"],
  ] as const) {
    const f = fixture(t);
    fs.writeFileSync(f.settings, JSON.stringify({ codexIngress: ingress }));
    const [result] = await f.run();
    assert.equal(result?.kind, "changed");
    assert.equal(result.earlier, earlier);
    assert.equal(f.text(), earlier === "restored" ? `${line("https://example.test/path")}\n${repaired}` : repaired);
  }
});

for (const [path, earlier] of [["/earlier-subscription-marker", "restored"], ["/backend-api/codex", "none"]] as const) {
  test(`reports ${earlier} for an earlier subscription address at ${path}`, async t => {
    const address = `https://chatgpt.com${path}`;
    const f = fixture(t, `${line(subscription)}\n${repaired}`);
    fs.writeFileSync(f.settings, JSON.stringify({ codexIngress: { subscriptionBaseUrl: address } }));
    const [result] = await f.run();
    assert.equal(result?.kind, "changed");
    assert.equal(result.key, "subscriptionBaseUrl");
    assert.equal(result.earlier, earlier);
    assert.equal(f.text(), earlier === "restored" ? `${line(address)}\n${repaired}` : repaired);
    assert.ok(!result.message.includes("earlier-subscription-marker"));
  });
}

const configByteLimit = 1024 * 1024;
const padConfig = (text: string, size: number) => text + "#" + " ".repeat(size - Buffer.byteLength(text) - 1);

function assertUnchanged(f: ReturnType<typeof fixture>, text: string) {
  assert.ok(fs.readFileSync(f.file).equals(Buffer.from(text)), "The config bytes changed");
  assert.deepEqual(fs.readdirSync(f.folder), ["config.toml"]);
}

test("refuses a config above one MiB at the first read", async t => {
  const before = padConfig(repaired, configByteLimit + 1);
  const f = fixture(t, before);
  assert.equal((await f.run())[0]?.kind, "manual");
  assertUnchanged(f, before);
});

test("refuses to restore an address that makes the config exceed one MiB", async t => {
  const before = padConfig(original, configByteLimit);
  const f = fixture(t, before);
  fs.writeFileSync(f.settings, JSON.stringify({ codexIngress: { apiBaseUrl: "https://api.openai.com/longer-than-the-local-address" } }));
  assert.equal((await f.run())[0]?.kind, "manual");
  assertUnchanged(f, before);
});

test("reports manual repair when the line appears after prepare", async t => {
  const { prepare } = await import("../../src/codex-config-repair.js");
  const f = fixture(t, repaired);
  const run = await prepare(f.input);
  fs.writeFileSync(f.file, original);
  assert.equal(run()[0]?.kind, "manual");
  assertUnchanged(f, original);
});

test("does not report manual repair when the line disappears between reads", async t => {
  const { prepare } = await import("../../src/codex-config-repair.js");
  const f = fixture(t);
  const run = await prepare(f.input);
  const open = fs.openSync;
  const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    const [file, flags] = args;
    if (file === f.file && typeof flags === "number" && (flags & fs.constants.O_NOFOLLOW) !== 0) {
      fs.writeFileSync(f.file, repaired);
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try { assert.deepEqual(run(), [{ kind: "none" }]); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assertUnchanged(f, repaired);
});

test("broken settings give manual advice only for the exact old line", async t => {
  const { readDoctorState } = await import("../../src/codex-config-repair.js");
  for (const [before, withCopy] of [[undefined, false], [repaired, false], [`# ${line()}\n`, false],
    [original, false], [repaired, true]] as const) {
    const f = fixture(t, before);
    if (before === undefined) fs.unlinkSync(f.file);
    if (withCopy) fs.writeFileSync(f.backup(), original, { mode: 0o600 });
    fs.writeFileSync(f.settings, '{ "MARKER_FILE_TEXT":');
    const names = fs.readdirSync(f.folder);
    const [result] = await f.run();
    const [doctor] = (await readDoctorState(f.input)).homes;
    const kind = before === original ? "manual" : "none";
    assert.equal(result?.kind, kind);
    assert.equal(doctor?.kind, withCopy ? "copies" : kind);
    if (doctor?.kind === "copies") assert.deepEqual(doctor.copies, [f.backup()]);
    if (before === undefined) assert.ok(!fs.existsSync(f.file));
    else assert.equal(f.text(), before);
    assert.deepEqual(fs.readdirSync(f.folder), names);
    assert.ok(!JSON.stringify([result, doctor]).includes("MARKER_FILE_TEXT"));
  }
});

test("reads the selected settings file when a link precedes a parent step", async t => {
  const f = fixture(t);
  const selected = join(f.home, "selected");
  const nested = join(selected, "nested");
  fs.mkdirSync(nested, { recursive: true });
  fs.symlinkSync(nested, join(f.home, "link"));
  f.env["SUBSWITCH_CONFIG"] = `${f.home}/link/../settings.json`;
  const expected = "https://api.openai.com/selected";
  fs.writeFileSync(join(selected, "settings.json"), JSON.stringify({ codexIngress: { apiBaseUrl: expected } }));
  fs.writeFileSync(f.settings, '{"codexIngress":{"apiBaseUrl":"https://api.openai.com/other"}}');
  assert.equal((await f.run())[0]?.kind, "changed");
  assert.equal(f.text(), `${line(expected)}\n${repaired}`);
});

test("keeps environment read errors out of the repair and doctor results", async t => {
  const { readDoctorState } = await import("../../src/codex-config-repair.js");
  const f = fixture(t);
  for (const key of ["SUBSWITCH_CONFIG", "CODEX_HOME"]) {
    Object.defineProperty(f.env, key, { get() { throw new Error("ENVIRONMENT_ERROR_MARKER"); } });
  }
  const results = await f.run();
  const state = await readDoctorState(f.input);
  assert.equal(results[0]?.kind, "manual");
  assert.equal(state.homes[0]?.kind, "manual");
  assert.ok(state.invalidCodexHome);
  assert.ok(!JSON.stringify([results, state]).includes("ENVIRONMENT_ERROR_MARKER"));
  assert.equal(f.text(), original);
  assert.deepEqual(fs.readdirSync(f.folder), ["config.toml"]);
});

test("prepare reads only, and run refuses a change to its settings source", async t => {
  for (const remove of [false, true]) {
    const f = fixture(t);
    fs.writeFileSync(f.settings, '{"codexIngress":{"apiBaseUrl":"https://example.test/path","allowInsecureBaseUrl":true}}');
    const { prepare } = await import("../../src/codex-config-repair.js");
    const run = await prepare(f.input);
    assert.equal(f.text(), original);
    assert.deepEqual(fs.readdirSync(f.folder), ["config.toml"]);
    if (remove) fs.unlinkSync(f.settings);
    else fs.writeFileSync(f.settings, '{"codexIngress":{"apiBaseUrl":"https://example.test/path"}}');
    const [result] = run();
    assert.equal(result?.kind, "manual");
    assert.equal(f.text(), original);
    assert.ok(!JSON.stringify(result).includes("example.test"));
  }
});

test("finds at most three homes and continues when one home fails", async t => {
  for (const readOnly of [false, true]) {
    const f = fixture(t);
    const other = join(f.home, "other");
    const auth = join(f.home, "auth");
    for (const folder of [other, auth]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(join(folder, "config.toml"), original);
    }
    if (readOnly) fs.chmodSync(join(other, "config.toml"), 0o400);
    f.env["CODEX_HOME"] = "~/other";
    fs.writeFileSync(f.settings, '{"providers":{"codex":{"authFile":"~/auth/auth.json"}}}');
    const results = await f.run();
    assert.deepEqual(results.map(result => result.kind), [readOnly ? "manual" : "changed", "changed", "changed"]);
    assert.equal(fs.readFileSync(join(other, "config.toml"), "utf8"), readOnly ? original : repaired);
    assert.equal(fs.readFileSync(join(auth, "config.toml"), "utf8"), repaired);
    assert.equal(f.text(), repaired);
  }
});

test("ignores empty, relative and dot-dot home values and checks each equal home only once", async t => {
  for (const value of ["", "relative-codex", "~/ignored/../other", "~/.codex/."]) {
    const f = fixture(t, repaired);
    const other = join(f.home, "other");
    fs.mkdirSync(other);
    fs.mkdirSync(join(f.home, "ignored"));
    fs.writeFileSync(join(other, "config.toml"), original);
    f.env["CODEX_HOME"] = value;
    fs.writeFileSync(f.settings, '{"providers":{"codex":{"authFile":"~/.codex/auth.json"}}}');
    let reads = 0;
    const open = fs.openSync;
    const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === f.file) reads++;
      return open(...args);
    });
    syncBuiltinESMExports();
    try {
      const { prepare, readDoctorState } = await import("../../src/codex-config-repair.js");
      const run = await prepare(f.input);
      assert.equal(reads, 1);
      assert.deepEqual(run(), [{ kind: "none" }]);
      assert.equal(reads, 2);
      const doctor = await readDoctorState(f.input);
      assert.equal(doctor.invalidCodexHome, value === "relative-codex" || value.includes(".."));
      assert.equal(reads, 3);
      assert.deepEqual(fs.readdirSync(other), ["config.toml"]);
      assert.equal(fs.readFileSync(join(other, "config.toml"), "utf8"), original);
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("does not use the folder of an invalid credential file name", async t => {
  const f = fixture(t, repaired);
  const folder = join(f.home, "other");
  const file = join(folder, "config.toml");
  fs.mkdirSync(folder);
  fs.writeFileSync(file, original);
  for (const suffix of ["", ".", "..", "bad\0name"]) {
    fs.writeFileSync(f.settings, JSON.stringify({ providers: { codex: { authFile: `${folder}/${suffix}` } } }));
    assert.deepEqual(await f.run(), [{ kind: "none" }]);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    assert.deepEqual(fs.readdirSync(folder), ["config.toml"]);
  }
});

test("does not print a home with control characters or a system read error", async t => {
  const f = fixture(t);
  const unsafe = join(f.home, "bad\nPATH_MARKER");
  fs.mkdirSync(unsafe);
  fs.writeFileSync(join(unsafe, "config.toml"), original);
  f.env["CODEX_HOME"] = unsafe;
  fs.unlinkSync(f.file);
  fs.mkdirSync(f.file);
  const results = await f.run();
  assert.deepEqual(results.map(result => result.kind), ["manual", "manual"]);
  const [unsafeResult] = results;
  assert.equal(unsafeResult?.kind, "manual");
  assert.equal(unsafeResult.file, undefined);
  assert.ok(!JSON.stringify(results).includes("PATH_MARKER"));
  assert.ok(!JSON.stringify(results).includes("EISDIR"));
  assert.equal(fs.readFileSync(join(unsafe, "config.toml"), "utf8"), original);
  assert.equal(dirname(f.file), f.folder);
  const { readDoctorState } = await import("../../src/codex-config-repair.js");
  for (const separator of ["\u2028", "\u2029"]) {
    f.env["CODEX_HOME"] = join(f.home, `bad${separator}PATH_MARKER`);
    const state = await readDoctorState(f.input);
    assert.equal(state.homes[0]?.kind, "none");
    assert.ok(!JSON.stringify(state).includes("PATH_MARKER"));
  }
});

for (const [operation, inspect] of [
  ["repair", async (f: ReturnType<typeof fixture>) => f.run()],
  ["doctor", async (f: ReturnType<typeof fixture>) => {
    const { readDoctorState } = await import("../../src/codex-config-repair.js");
    return (await readDoctorState(f.input)).homes;
  }],
] as const) {
  for (const [name, contents] of [["no file", undefined], ["no old line", repaired], ["our exact line", original]] as const) {
    test(`${operation} checks a path it cannot print with ${name}`, async t => {
      const f = fixture(t, repaired);
      const folder = join(f.home, "bad\u200dPATH_MARKER");
      const file = join(folder, "config.toml");
      f.env["CODEX_HOME"] = folder;
      fs.mkdirSync(folder);
      if (contents !== undefined) fs.writeFileSync(file, contents);

      const [result, defaultHome] = await inspect(f);
      assert.deepEqual(defaultHome, { kind: "none" });
      if (contents === original) {
        assert.equal(result?.kind, "manual");
        assert.ok(!Object.hasOwn(result, "file"));
        assert.ok(!result.message.includes("PATH_MARKER"));
        assert.deepEqual(result.lines, [line()]);
      } else {
        assert.deepEqual(result, { kind: "none" });
      }
      assert.deepEqual(fs.readdirSync(folder), contents === undefined ? [] : ["config.toml"]);
      if (contents !== undefined) assert.equal(fs.readFileSync(file, "utf8"), contents);
    });
  }
}

test("doctor omits table, other port and copy results at a path it cannot print", async t => {
  const { readDoctorState } = await import("../../src/codex-config-repair.js");
  const f = fixture(t, repaired);
  const folder = join(f.home, "bad\u200dPATH_MARKER");
  const file = join(folder, "config.toml");
  f.env["CODEX_HOME"] = folder;
  fs.mkdirSync(folder);
  fs.writeFileSync(`${file}.subswitch-backup-1`, original, { mode: 0o600 });
  for (const contents of [`[profiles.native]\n${line()}`, line(api.replace(":4321", ":4322")), repaired]) {
    fs.writeFileSync(file, contents);
    assert.deepEqual((await readDoctorState(f.input)).homes, [{ kind: "none" }, { kind: "none" }]);
    assert.equal(fs.readFileSync(file, "utf8"), contents);
  }
});

function atStageSync(t: TestContext, file: string, action: (path: string) => void) {
  const sync = fs.fsyncSync;
  const actionSpy = t.mock.method(fs, "fsyncSync", (fd: number) => {
    sync(fd);
    const name = fs.readdirSync(dirname(file)).find(name => name.endsWith(".tmp"));
    if (name) action(join(dirname(file), name));
  });
  syncBuiltinESMExports();
  return () => { actionSpy.mock.restore(); syncBuiltinESMExports(); };
}

function setSupplementaryGroup(file: string, uid: number, defaultGid: number): number | undefined {
  for (const gid of process.getgroups?.() ?? []) {
    if (gid === defaultGid) continue;
    try { fs.chownSync(file, uid, gid); }
    catch { continue; }
    return gid;
  }
}

test("makes an exact private copy and preserves mode, owner and group", async t => {
  for (const mode of [0o644, 0o640]) {
    const f = fixture(t);
    fs.chmodSync(f.file, mode);
    const { uid, gid: defaultGid } = fs.statSync(f.file);
    const group = setSupplementaryGroup(f.file, uid, defaultGid);
    const gid = group ?? defaultGid;
    assert.equal(fs.statSync(f.file).gid, gid);
    const chown = group === undefined ? t.mock.method(fs, "fchownSync") : undefined;
    if (chown) syncBuiltinESMExports();
    const mask = process.umask(0o777);
    try {
      assert.equal((await f.run())[0]?.kind, "changed");
      if (chown) assert.deepEqual(chown.mock.calls.map(call => call.arguments[2]), [gid]);
    } finally {
      process.umask(mask);
      if (chown) {
        chown.mock.restore();
        syncBuiltinESMExports();
      }
    }
    assert.equal(fs.statSync(f.backup()).mode & 0o7777, 0o600);
    assert.equal(fs.readFileSync(f.backup(), "utf8"), original);
    const stat = fs.statSync(f.file);
    assert.deepEqual([stat.mode & 0o7777, stat.uid, stat.gid], [mode, uid, gid]);
  }
});

test("does not overwrite occupied copy names or make a sixth copy", async t => {
  const f = fixture(t);
  fs.writeFileSync(f.backup(), original, { mode: 0o400 });
  const other = join(f.home, "other-file");
  fs.writeFileSync(other, original, { mode: 0o600 });
  fs.linkSync(other, f.backup(2));
  assert.equal((await f.run())[0]?.kind, "changed");
  assert.equal(fs.readFileSync(f.backup(3), "utf8"), original);
  assert.equal(fs.statSync(f.backup()).mode & 0o7777, 0o400);
  assert.equal(fs.statSync(f.backup(2)).nlink, 2);
  fs.writeFileSync(f.file, original);
  fs.writeFileSync(f.backup(3), "not a match");
  fs.mkdirSync(f.backup(4));
  fs.symlinkSync(other, f.backup(5));
  assert.equal((await f.run())[0]?.kind, "manual");
  assert.equal(f.text(), original);
  assert.equal(fs.readdirSync(f.folder).length, 6);
});

test("does not overwrite a copy name that appears just before exclusive create", async t => {
  const f = fixture(t);
  const open = fs.openSync;
  let appeared = false;
  const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    if (!appeared && args[0] === f.backup() && typeof args[1] === "number" && (args[1] & fs.constants.O_CREAT) !== 0) {
      appeared = true;
      fs.writeFileSync(f.backup(), "other writer", { mode: 0o600 });
    }
    return open(...args);
  });
  syncBuiltinESMExports();
  try {
    assert.equal((await f.run())[0]?.kind, "changed");
    assert.ok(appeared);
    assert.equal(fs.readFileSync(f.backup(), "utf8"), "other writer");
    assert.equal(fs.readFileSync(f.backup(2), "utf8"), original);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test("refuses unsafe files, ownership and directories before a write", async t => {
  const changes: readonly [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["link", f => { fs.renameSync(f.file, join(f.home, "linked")); fs.symlinkSync(join(f.home, "linked"), f.file); }],
    ["parent link", f => { fs.renameSync(f.folder, join(f.home, "linked")); fs.symlinkSync(join(f.home, "linked"), f.folder); }],
    ["hard link", f => fs.linkSync(f.file, join(f.home, "second"))],
    ["group write", f => fs.chmodSync(f.file, 0o660)],
    ["other write", f => fs.chmodSync(f.file, 0o606)],
    ["special bit", f => fs.chmodSync(f.file, 0o4640)],
    ["read only", f => fs.chmodSync(f.file, 0o400)],
    ["group-writable parent", f => fs.chmodSync(f.folder, 0o770)],
  ];
  for (const [name, change] of changes) {
    const f = fixture(t);
    change(f);
    assert.equal((await f.run())[0]?.kind, "manual", name);
    assert.equal(f.text(), original);
    assert.deepEqual(fs.readdirSync(f.folder), ["config.toml"]);
  }
  const f = fixture(t);
  const uid = Object.getOwnPropertyDescriptor(process, "getuid");
  assert.ok(uid);
  Object.defineProperty(process, "getuid", { ...uid, value: undefined });
  try { assert.equal((await f.run())[0]?.kind, "manual"); }
  finally { Object.defineProperty(process, "getuid", uid); }
  const { dev, ino } = fs.statSync(f.file);
  const otherOwner = (stat: fs.Stats) => stat.dev === dev && stat.ino === ino
    ? Object.assign(stat, { uid: stat.uid + 1 }) : stat;
  const fstat = fs.fstatSync;
  const lstat = fs.lstatSync;
  const byFd = t.mock.method(fs, "fstatSync", (fd: number) => otherOwner(fstat(fd)));
  const byPath = t.mock.method(fs, "lstatSync", (path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const stat = lstat(path, options);
    return stat instanceof fs.Stats ? otherOwner(stat) : stat;
  });
  syncBuiltinESMExports();
  try { assert.equal((await f.run())[0]?.kind, "manual"); }
  finally { byFd.mock.restore(); byPath.mock.restore(); syncBuiltinESMExports(); }
  assertUnchanged(f, original);
});

test("ignores a linked config without our line", async t => {
  const f = fixture(t, repaired);
  fs.renameSync(f.file, join(f.home, "linked"));
  fs.symlinkSync(join(f.home, "linked"), f.file);
  assert.deepEqual(await f.run(), [{ kind: "none" }]);
  assert.equal(f.text(), repaired);
  assert.deepEqual(fs.readdirSync(f.folder), ["config.toml"]);
});

test("does not write through a folder link that replaces the sampled folder", async t => {
  for (const when of ["before copy", "after copy open", "before stage"] as const) {
    const f = fixture(t);
    const old = join(f.home, "old");
    const destination = join(f.home, "destination");
    fs.mkdirSync(destination);
    const swap = () => {
      fs.renameSync(f.folder, old);
      fs.symlinkSync(destination, f.folder);
    };
    const open = fs.openSync;
    const sync = fs.fsyncSync;
    const opens = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
      if (when === "before copy" && args[0] === f.backup(5)) swap();
      const fd = open(...args);
      if (when === "after copy open" && args[0] === f.backup()) swap();
      return fd;
    });
    const syncs = t.mock.method(fs, "fsyncSync", (fd: number) => {
      sync(fd);
      if (when === "before stage" && fs.fstatSync(fd).isDirectory()) swap();
    });
    syncBuiltinESMExports();
    try { assert.equal((await f.run())[0]?.kind, "manual", when); }
    finally { opens.mock.restore(); syncs.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(fs.readFileSync(join(old, "config.toml"), "utf8"), original);
    assert.deepEqual(fs.readdirSync(destination), []);
    const copy = join(old, "config.toml.subswitch-backup-1");
    if (when === "before stage") assert.equal(fs.readFileSync(copy, "utf8"), original);
    else if (fs.existsSync(copy)) assert.equal(fs.statSync(copy).size, 0);
  }
});

test("refuses changes to the original file or folder at the last check", async t => {
  const cases: readonly [string, (f: ReturnType<typeof fixture>) => void, string][] = [
    ["same size content", f => fs.writeFileSync(f.file, original.replace("native", "edited")), original.replace("native", "edited")],
    ["mode", f => fs.chmodSync(f.file, 0o600), original],
    ["same bytes, new file", f => { fs.renameSync(f.file, join(f.home, "old")); fs.writeFileSync(f.file, original); }, original],
    ["parent mode", f => fs.chmodSync(f.folder, 0o770), original],
    ["new safe folder", f => {
      const oldFolder = join(f.home, "old");
      fs.renameSync(f.folder, oldFolder);
      fs.mkdirSync(f.folder, { mode: 0o700 });
      for (const name of fs.readdirSync(oldFolder)) fs.renameSync(join(oldFolder, name), join(f.folder, name));
    }, original],
  ];
  for (const [name, change, expected] of cases) {
    const f = fixture(t);
    const restore = atStageSync(t, f.file, () => change(f));
    try {
      assert.equal((await f.run())[0]?.kind, "manual", name);
      assert.equal(f.text(), expected);
      assert.equal(fs.readFileSync(f.backup(), "utf8"), original);
    } finally { restore(); }
  }
});

test("refuses a changed copy or staged file without deleting a replacement", async t => {
  for (const target of ["copy", "stage"]) {
    for (const replace of [false, true]) {
      const f = fixture(t);
      const old = join(f.home, "old");
      const before = target === "copy" ? original : repaired;
      const edited = before.replace("native", "edited");
      let changed: string | undefined;
      const restore = atStageSync(t, f.file, path => {
        changed = target === "copy" ? f.backup() : path;
        if (replace) fs.renameSync(changed, old);
        fs.writeFileSync(changed, edited, { mode: 0o600 });
      });
      try {
        assert.equal((await f.run())[0]?.kind, "manual", `${target}, replacement: ${replace}`);
        assert.equal(f.text(), original);
        assert.ok(changed);
        if (replace || target === "copy") assert.equal(fs.readFileSync(changed, "utf8"), edited);
        else assert.ok(!fs.existsSync(changed));
        if (replace) assert.equal(fs.readFileSync(old, "utf8"), before);
      } finally { restore(); }
    }
  }
});

test("checks changed or missing settings at the last check", async t => {
  for (const remove of [false, true]) {
    const f = fixture(t);
    fs.writeFileSync(f.settings, '{"codexIngress":{"apiBaseUrl":"https://example.test/path","allowInsecureBaseUrl":true}}');
    const restore = atStageSync(t, f.file, () => {
      if (remove) fs.unlinkSync(f.settings);
      else fs.writeFileSync(f.settings, '{"codexIngress":{"apiBaseUrl":"https://example.test/path"}}');
    });
    try {
      assert.equal((await f.run())[0]?.kind, "manual");
      assert.equal(f.text(), original);
      assert.equal(fs.readFileSync(f.backup(), "utf8"), original);
    } finally { restore(); }
  }
});

test("refuses a valid edit if its other declarations are different", async t => {
  const f = fixture(t);
  const { prepare } = await import("../../src/codex-config-repair.js");
  const run = await prepare(f.input);
  const decode = TextDecoder.prototype.decode;
  let altered = false;
  const mock = t.mock.method(TextDecoder.prototype, "decode", function (this: TextDecoder, ...args: Parameters<TextDecoder["decode"]>) {
    const text = decode.apply(this, args);
    if (text !== repaired) return text;
    altered = true;
    return 'model = "edited"\n';
  });
  try { assert.equal(run()[0]?.kind, "manual"); }
  finally { mock.mock.restore(); }
  assert.ok(altered);
  assert.equal(f.text(), original);
  assert.deepEqual(fs.readdirSync(f.folder), ["config.toml"]);
});

test("keeps a complete copy when the read after the write is short", async t => {
  const f = fixture(t);
  const read = fs.readSync;
  const mock = t.mock.method(fs, "readSync", (fd: number, buf: Buffer, offset: number, length: number, position: number) => {
    const copy = fs.statSync(f.backup(), { throwIfNoEntry: false });
    return read(fd, buf, offset, copy?.ino === fs.fstatSync(fd).ino ? 1 : length, position);
  });
  syncBuiltinESMExports();
  try { assert.equal((await f.run())[0]?.kind, "manual"); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(f.text(), original);
  assert.equal(fs.readFileSync(f.backup(), "utf8"), original);
});

test("keeps complete copies and removes only this run's incomplete files on error", async t => {
  for (const cause of ["short write", "copy sync", "rename", "chown", "last sync"] as const) {
    const f = fixture(t);
    fs.writeFileSync(f.backup(5), "other copy", { mode: 0o600 });
    const leftover = `${f.file}.subswitch-earlier.tmp`;
    fs.writeFileSync(leftover, "other stage");
    const failure = new Error("SYSTEM_ERROR_MARKER");
    const write = fs.writeSync;
    const sync = fs.fsyncSync;
    const fstat = fs.fstatSync;
    let syncs = 0;
    const mocks = [
      ...(cause === "short write" ? [t.mock.method(fs, "writeSync", (fd: number, bytes: Buffer) => write(fd, bytes, 0, 5, 0))] : []),
      ...(cause === "copy sync" || cause === "last sync" ? [t.mock.method(fs, "fsyncSync", (fd: number) => {
        syncs++;
        if ((cause === "copy sync" && syncs === 1 && fstat(fd).isFile()) || (cause === "last sync" && syncs === 4)) throw failure;
        sync(fd);
      })] : []),
      ...(cause === "rename" ? [t.mock.method(fs, "renameSync", () => { throw failure; })] : []),
      ...(cause === "chown" ? [t.mock.method(fs, "fchownSync", () => { throw failure; })] : []),
    ];
    syncBuiltinESMExports();
    try {
      const [result] = await f.run();
      assert.equal(result?.kind, cause === "last sync" ? "changed" : "manual", cause);
      assert.ok(!JSON.stringify(result).includes(failure.message));
      assert.equal(f.text(), cause === "last sync" ? repaired : original, cause);
      assert.deepEqual(fs.readdirSync(f.folder).filter(name => name.endsWith(".tmp")), ["config.toml.subswitch-earlier.tmp"]);
      assert.equal(fs.readFileSync(leftover, "utf8"), "other stage");
      assert.equal(fs.readFileSync(f.backup(5), "utf8"), "other copy");
      if (cause === "short write") assert.ok(!fs.existsSync(f.backup()));
      else assert.equal(fs.readFileSync(f.backup(), "utf8"), original);
    } finally { for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("doctor reports our line, another port, a table and copy names without writes", async t => {
  const { readDoctorState } = await import("../../src/codex-config-repair.js");
  const other = api.replace(":4321", ":4322");
  for (const [before, kind, expectedLine] of [
    [original, "manual", line()],
    [line(other), "other_port", line(other)],
    [`[profiles.native]\n${line()}\n`, "table", line()],
    [repaired, "copies", undefined],
  ] as const) {
    const f = fixture(t, before);
    fs.writeFileSync(f.backup(), original, { mode: 0o600 });
    f.env["CODEX_HOME"] = "relative-name";
    const state = await readDoctorState(f.input);
    assert.ok(state.invalidCodexHome);
    assert.ok(!JSON.stringify(state).includes("relative-name"));
    const [entry] = state.homes;
    assert.equal(entry?.kind, kind);
    assert.equal(entry.file, f.file);
    if (entry.kind === "manual") assert.deepEqual(entry.lines, [expectedLine]);
    if (entry.kind === "other_port" || entry.kind === "table") assert.equal(entry.line, expectedLine);
    if (entry.kind === "copies") assert.deepEqual(entry.copies, [f.backup()]);
    assert.equal(f.text(), before);
    assert.equal(fs.readFileSync(f.backup(), "utf8"), original);
    assert.deepEqual(fs.readdirSync(f.folder), ["config.toml", "config.toml.subswitch-backup-1"]);
  }
});

test("recovers after a real stop during the initial file checks", async t => {
  await runCrashSweep(t, "look");
});
