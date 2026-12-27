import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import childProcess from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { readBoundedRegularFile } from "../../src/bounded-file.js";
import { loadConfig, MAX_CONFIG_BYTES } from "../../src/config.js";
import { readDoctorFile } from "../../src/doctor-file-read.js";
import { runDoctorJson, type DoctorJsonDeps } from "../../src/doctor-json.js";
import { createKeychainReader, type KeychainReaderDeps } from "../../src/keychain-read.js";
import { KIMI_REGION_TABLE } from "../../src/kimi-constants.js";
import { PROVIDER_IDS, type ProviderId } from "../../src/models.js";
import { err, ok } from "../../src/result.js";
import { createTogetherKeyReader, type TogetherKeyReaderDeps } from "../../src/together-auth.js";
import { createApiKeyReader } from "../../src/api-key-reader.js";
import { ZAI_KEY_SPEC } from "../../src/zai-auth.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import { parseOllamaAddress } from "../../src/ollama-address.js";
import { stageOllamaSnapshot } from "../../src/ollama-snapshot.js";
import { doctorEndpoint, doctorEvidence, doctorInstall, doctorOwner, doctorTag, doctorVersion, noOllama } from "../helpers/ollama-doctor.js";

const now = Date.UTC(2026, 0, 1);
const expiresAt = "2025-12-31T23:59:59.000Z";
const home = join(tmpdir(), "doctor-json-fixture");
const keychain = join(home, "Library/Keychains/login.keychain-db");
const cursorPath = join(home, ".cursor/auth.json");
const codexPath = join(home, ".codex/auth.json");
const kimiPath = join(home, ".kimi", "credentials", KIMI_REGION_TABLE.global.credentialFile);
const account = "fixture-account-9d37c6";
const payload = Buffer.from(JSON.stringify({ exp: now / 1000 - 1 })).toString("base64url");
const codexRaw = JSON.stringify({ tokens: {
  access_token: `fixture.${payload}.fixture`, refresh_token: "fixture-renewal", account_id: account,
} });
const present = { stdout: '    "mdat"<timedate>=0x32303234303232393132333435365A00  "20240229123456Z\\000"\n' };
const fileError = (code: string) => Object.assign(new Error(cursorPath), { code });
const setTimer: KeychainReaderDeps["setTimer"] = (expire, ms) => {
  const timer = setTimeout(expire, ms);
  return () => clearTimeout(timer);
};

const config = (providers: object = {}) => {
  const result = loadConfig({ globalConfigPath: false, configPath: join(home, "subswitch.json"), readFile: () => JSON.stringify({ providers }) });
  assert.ok(result.ok);
  return result.value;
};
const emptyApiKey = { env: () => "absent", probe: async () => "absent" } satisfies DoctorJsonDeps["apiKeys"]["together"];
const togetherProbe = (probe: DoctorJsonDeps["apiKeys"]["together"]["probe"]): DoctorJsonDeps["apiKeys"] =>
  ({ together: { ...emptyApiKey, probe }, zai: emptyApiKey });
type LayoutFault = "binary_missing" | "launcher_unverified";
/** Fake runners for the layout checks. Each records every call, so a program start can not hide. */
const layouts = (agy: () => LayoutFault | undefined, devin: () => LayoutFault | undefined, calls: string[] = [],
  grok: () => LayoutFault | undefined = () => "binary_missing") => {
  const refused = async () => { calls.push("program start"); return err("start_failed" as const); };
  return {
    agyRunner: (binaryPath: string | undefined) => ({
      checkLayout: () => {
        calls.push(`agy layout ${binaryPath ?? "from PATH"}`);
        const fault = agy();
        return fault === undefined ? ok({ binaryPath: "/fixture/agy", layout: "native" as const }) : err(fault);
      },
      checkVersion: refused, start: refused,
    }),
    devin: {
      stateDir: home,
      runner: (binaryPath: string | undefined) => ({
        checkLayout: () => {
          calls.push(`devin layout ${binaryPath ?? "from PATH"}`);
          const code = devin();
          return code === undefined ? ok({ binaryPath: "/fixture/devin", layout: "curl" as const }) : err({ code });
        },
        checkVersion: async () => { calls.push("program start"); return err({ code: "start_failed" as const }); },
        start: async () => { calls.push("program start"); return err({ code: "start_failed" as const }); },
      }),
    },
    grokRunner: (binaryPath: string | undefined) => ({
      checkLayout: () => {
        calls.push(`grok layout ${binaryPath ?? "from PATH"}`);
        const fault = grok();
        return fault === undefined ? ok({ binaryPath: "/fixture/grok" }) : err(fault);
      },
      checkVersion: refused, start: refused,
    }),
  } satisfies Pick<DoctorJsonDeps, "agyRunner" | "devin" | "grokRunner">;
};
const notInstalled = () => "binary_missing" as const;
const installed = () => undefined;
const defaults = (overrides: Partial<DoctorJsonDeps> = {}): DoctorJsonDeps => ({
  now: () => now, home, platform: "darwin", apiKeys: { together: emptyApiKey, zai: emptyApiKey },
  ...layouts(notInstalled, notInstalled),
  readBoundedFile: async () => ok(undefined), readKimi: async () => err("credential_missing"),
  lstat: async () => { throw fileError("ENOENT"); },
  probeKeychain: async () => err("missing"),
  ollama: noOllama,
  ...overrides,
});
const expected = (id: ProviderId, enabled: boolean, state: string, expiry: string | null = null, renewable = false) => ({
  id, enabled, state, expiresAt: expiry, renewable,
});
const programRow = (id: "agy" | "devin" | "grok", enabled: boolean, state: string, program: string | null) =>
  ({ ...expected(id, enabled, state), program });

const report = (deps: DoctorJsonDeps, loaded = config()) => runDoctorJson(loaded, deps);
const decode = async (deps: DoctorJsonDeps, loaded = config()) => {
  const result = await report(deps, loaded);
  assert.ok(result.ok);
  return JSON.parse(result.value) as { schema: number; version: string; checkedAt: string; providers: ReturnType<typeof expected>[] };
};
const row = async (id: ProviderId, deps: DoctorJsonDeps, loaded = config()) =>
  (await decode(deps, loaded)).providers.find((value) => value.id === id);

const fakeKeychain = (result: KeychainReaderDeps["exec"]) => {
  const calls: { file: string; args: readonly string[] }[] = [];
  const { probe } = createKeychainReader({ platform: "darwin", env: { HOME: home }, loginKeychainPath: keychain, setTimer,
    exec: (file, args, options) => {
      calls.push({ file, args });
      assert.equal(options.shell, false);
      assert.ok(options.signal instanceof AbortSignal);
      return result(file, args, options);
    },
  });
  return { probe, calls };
};

test("checks the Z.ai key with a block or with none, and never when the config says off", async () => {
  const calls: string[] = [];
  const deps = defaults({ apiKeys: {
    together: { env: () => "present", probe: async () => { calls.push("together probe"); return "absent"; } },
    zai: { env: () => { calls.push("env"); return "absent"; }, probe: async () => { calls.push("probe"); return "present"; } },
  } });
  const off = await decode(deps, config({ zai: { enabled: false } }));
  assert.deepEqual(off.providers.find(value => value.id === "zai"), expected("zai", false, "not_checked"));
  assert.deepEqual(off.providers.find(value => value.id === "together"), expected("together", false, "signed_in"));
  assert.deepEqual(calls, []);
  assert.deepEqual(await row("zai", deps, config()), expected("zai", false, "signed_in"));
  assert.deepEqual(calls, ["env", "probe"]);
  assert.deepEqual(await row("zai", deps, config({ zai: {} })), expected("zai", true, "signed_in"));
  assert.deepEqual(calls, ["env", "probe", "env", "probe"]);
});

test("with no block, Z.ai reports each key source and asks no Keychain off macOS", async () => {
  for (const [zaiEnv, item, platform, state, probes] of [["present", "absent", "darwin", "signed_in", 0],
    ["unknown", "absent", "darwin", "unknown", 0], ["absent", "absent", "darwin", "signed_out", 1],
    ["absent", "unknown", "darwin", "unknown", 1], ["absent", "present", "linux", "unknown", 0]] as const) {
    let calls = 0;
    const deps = defaults({ platform, apiKeys: { together: emptyApiKey,
      zai: { env: () => zaiEnv, probe: async () => { calls++; return item; } } } });
    assert.deepEqual(await row("zai", deps), expected("zai", false, state));
    assert.equal(calls, probes);
  }
});

test("Z.ai with no block asks only for Keychain item attributes", async () => {
  const calls: unknown[] = [];
  const { keychainItemPresence } = createApiKeyReader(ZAI_KEY_SPEC, { platform: "darwin", env: {}, setTimer,
    exec: async (file, args) => { calls.push({ file, args }); return present; },
  });
  const deps = defaults({ apiKeys: { together: emptyApiKey, zai: { env: () => "absent", probe: keychainItemPresence } } });
  assert.deepEqual(await row("zai", deps), expected("zai", false, "signed_in"));
  assert.deepEqual(calls, [{ file: "/usr/bin/security",
    args: ["find-generic-password", "-s", "Subswitch Z.ai Coding Plan key", "-a", "subswitch"] }]);
});

test("reports the program of agy, Devin and Grok from the layout check, and starts no program", async () => {
  const cases = [
    [installed, "found"],
    [notInstalled, "not_found"],
    [() => "launcher_unverified" as const, "unknown"],
    [() => { throw new Error(cursorPath); }, "unknown"],
  ] as const;
  for (const [layout, program] of cases) {
    const calls: string[] = [];
    const loaded = config({ agy: { binaryPath: "/fixture/agy" }, devin: { binaryPath: "/fixture/devin" },
      grok: { binaryPath: "/fixture/grok" } });
    const result = await report(defaults(layouts(layout, layout, calls, layout)), loaded);
    assert.ok(result.ok);
    const { schema, providers } = JSON.parse(result.value) as { schema: number; providers: ReturnType<typeof expected>[] };
    assert.equal(schema, 1);
    assert.deepEqual(providers.filter(value => "program" in value),
      [programRow("agy", true, "not_checked", program), programRow("devin", true, "signed_out", program),
        programRow("grok", true, "not_checked", program)]);
    assert.deepEqual(calls, ["agy layout /fixture/agy", "devin layout /fixture/devin", "grok layout /fixture/grok"]);
    assert.equal(result.value.includes("/fixture"), false, "The report must omit program paths");
    assert.equal(result.value.includes(home), false, "The report must omit program text");
  }
});

test("gives a null program and runs no layout check when the route is off", async () => {
  const calls: string[] = [];
  const deps = defaults(layouts(installed, installed, calls));
  const off = config({ agy: { enabled: false }, devin: { enabled: false }, grok: { enabled: false } });
  assert.deepEqual(await row("agy", deps, off), programRow("agy", false, "not_checked", null));
  assert.deepEqual(await row("devin", deps, off), programRow("devin", false, "not_checked", null));
  assert.deepEqual(await row("grok", deps, off), programRow("grok", false, "not_checked", null));
  assert.deepEqual(calls, []);
});

test("checks the agy, Devin and Grok programs with no block, because the routes are on", async () => {
  const calls: string[] = [];
  const { providers } = await decode(defaults(layouts(installed, installed, calls, installed)));
  assert.deepEqual(providers.filter(value => "program" in value),
    [programRow("agy", false, "not_checked", "found"), programRow("devin", false, "signed_out", "found"),
      programRow("grok", false, "not_checked", "found")]);
  assert.deepEqual(calls, ["agy layout from PATH", "devin layout from PATH", "grok layout from PATH"]);
});

test("reports an unknown program when no layout check is wired", async () => {
  const { agyRunner: _agyRunner, devin: _devin, grokRunner: _grokRunner, ...deps } = defaults();
  assert.deepEqual(await row("agy", deps, config({ agy: {} })), programRow("agy", true, "not_checked", "unknown"));
  assert.deepEqual(await row("devin", deps), programRow("devin", false, "signed_out", "unknown"));
  assert.deepEqual(await row("grok", deps, config({ grok: {} })), programRow("grok", true, "not_checked", "unknown"));
});

test("runs the layout checks after every other check, in the order agy, Devin, Grok", async () => {
  const calls: string[] = [];
  const later = async (name: string) => { await new Promise<void>((resolve) => setImmediate(resolve)); calls.push(name); };
  const deps = defaults({ ...layouts(installed, installed, calls),
    readKimi: async () => { await later("kimi"); return err("credential_missing"); },
    lstat: async () => { await later("lstat"); throw fileError("ENOENT"); },
  });
  await decode(deps, config({ agy: {} }));
  assert.deepEqual(calls.slice(-3), ["agy layout from PATH", "devin layout from PATH", "grok layout from PATH"]);
  assert.ok(calls.length > 3, "Record the other checks");
});

test("after the time limit, the next layout check does not run and gives unknown", async (t) => {
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const calls: string[] = [];
  const deps = defaults(layouts(() => { clock += 3_000; return undefined; }, installed, calls));
  const { providers } = await decode(deps, config({ agy: {} }));
  assert.deepEqual(providers.filter(({ id }) => id === "agy" || id === "devin"),
    [programRow("agy", true, "not_checked", "found"), programRow("devin", false, "signed_out", "unknown")]);
  assert.deepEqual(calls, ["agy layout from PATH"]);
});

test("after cancel, no further layout check runs", async () => {
  for (const [cancelFirst, agyProgram, ran] of [[false, "found", ["agy layout from PATH"]], [true, "unknown", []]] as const) {
    const cancel = new AbortController();
    if (cancelFirst) cancel.abort();
    const calls: string[] = [];
    const deps = defaults(layouts(() => { cancel.abort(); return undefined; }, installed, calls));
    const result = await runDoctorJson(config({ agy: {} }), deps, cancel.signal);
    assert.ok(result.ok);
    const { providers } = JSON.parse(result.value) as { providers: ReturnType<typeof programRow>[] };
    assert.deepEqual(providers.filter(({ id }) => id === "agy" || id === "devin").map(({ program }) => program),
      [agyProgram, "unknown"]);
    assert.deepEqual(calls, ran);
  }
});

const checkedLookup = (service: string, accountName: string) => ({
  file: "/usr/bin/security", args: ["find-generic-password", "-s", service, "-a", accountName, keychain],
});

const pendingProbe = () => {
  let active = 0;
  const wait = <T>(signal: AbortSignal): Promise<T> => new Promise((_, reject) => {
    assert.equal(signal.aborted, false);
    active++;
    signal.addEventListener("abort", () => {
      active--;
      reject(signal.reason);
    }, { once: true });
  });
  return { wait, active: () => active };
};

test("writes one schema 1 object with every provider and no file or account text", async () => {
  const deps = defaults({
    readBoundedFile: async (path, cap) => {
      assert.equal(path, codexPath);
      assert.equal(cap, MAX_CONFIG_BYTES);
      return ok(Buffer.from(codexRaw));
    },
    readKimi: async (path) => { assert.equal(path, kimiPath); return err("reauthorization_required"); },
    probeKeychain: async (item) => err(item.service === "cursor-access-token" ? "denied" : "missing"),
  });
  const result = await report(deps, config({ codex: { authFile: codexPath }, kimi: { authFile: kimiPath } }));
  assert.ok(result.ok);
  for (const marker of [home, account, "fixture-renewal", payload, "cursor-access-token", "cursor-user"]) {
    assert.equal(result.value.includes(marker), false, `The report must omit ${marker}`);
  }
  assert.deepEqual(JSON.parse(result.value), { schema: 1, version: SUBSWITCH_VERSION, checkedAt: new Date(now).toISOString(), providers: [
    expected("codex", true, "signed_in", expiresAt, true), expected("together", false, "not_checked"),
    expected("kimi", true, "expired"), expected("gemini", false, "removed"), expected("cursor", false, "unknown"), expected("zai", false, "signed_out"),
    programRow("agy", false, "not_checked", "not_found"),
    expected("ollama", false, "not_checked"), programRow("devin", false, "signed_out", "not_found"), programRow("grok", false, "not_checked", "not_found"),
  ] });
});

test("does not check agy sign-in even with a configured block", async () => {
  assert.deepEqual(await row("agy", defaults(), config({ agy: {} })), programRow("agy", true, "not_checked", "not_found"));
});

test("an import from an unrelated worker does not start a doctor read", async (t) => {
  const worker = new Worker(new URL("../helpers/import-doctor-reader.mjs", import.meta.url), {
    workerData: { path: join(home, "missing-fixture"), cap: 16 },
  });
  t.after(() => worker.terminate());
  let replies = 0;
  worker.on("message", () => { replies++; });
  const exit = await new Promise<number>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("exit", resolve);
  });
  assert.equal(exit, 0);
  assert.equal(replies, 0);
});

// The CLI tests of the reader start the built program. This test covers the worker of the source program.
test("the source reader returns the file bytes, a missing file and the size refusal from its worker", async (t) => {
  const scratch = await fsPromises.mkdtemp(join(tmpdir(), "doctor-json-"));
  t.after(() => fsPromises.rm(scratch, { recursive: true, force: true }));
  const path = join(scratch, "auth.json");
  const { signal } = new AbortController();
  // Node 24 adds its test runner options here, and a worker refuses them.
  const { execArgv } = process;
  process.execArgv = [];
  t.after(() => { process.execArgv = execArgv; });
  assert.deepEqual(await readDoctorFile(path, codexRaw.length, signal), ok(undefined));
  await fsPromises.writeFile(path, codexRaw);
  assert.deepEqual(await readDoctorFile(path, codexRaw.length, signal), ok(Buffer.from(codexRaw)));
  assert.deepEqual(await readDoctorFile(path, codexRaw.length - 1, signal), err({ reason: "size", message: "credential read failed" }));
});

test("Codex accepts a valid record within the file cap and refuses bad record bytes", async (t) => {
  const scratch = await fsPromises.mkdtemp(join(tmpdir(), "doctor-json-"));
  t.after(() => fsPromises.rm(scratch, { recursive: true, force: true }));
  const path = join(scratch, "auth.json");
  const loaded = config({ codex: { authFile: path } });
  const deps = defaults({ readBoundedFile: async (target, cap) => readBoundedRegularFile(target, cap) });
  assert.deepEqual(await row("codex", deps, loaded), expected("codex", true, "signed_out"));

  await fsPromises.writeFile(path, codexRaw);
  assert.deepEqual(await row("codex", deps, loaded), expected("codex", true, "signed_in", expiresAt, true));
  await fsPromises.writeFile(path, codexRaw.padEnd(MAX_CONFIG_BYTES + 1, " "));
  assert.deepEqual(await row("codex", deps, loaded), expected("codex", true, "unknown"));

  const badEncoding = Buffer.concat([Buffer.from('{"tokens":{"access_token":"'), Buffer.from([0xff]),
    Buffer.from('","refresh_token":"","account_id":"fixture"}}')]);
  for (const raw of [badEncoding, "{", "{}", '{"tokens":{"access_token":"","refresh_token":""}}']) {
    await fsPromises.writeFile(path, raw);
    assert.deepEqual(await row("codex", deps, loaded), expected("codex", true, "unknown"));
  }
  assert.deepEqual(await row("codex", defaults({ readBoundedFile: async () => err({ reason: "read", message: path }) }), loaded),
    expected("codex", true, "unknown"));
});

test("Kimi checks the store also when off and reports only proven state", async () => {
  const cases = [
    [ok({ expires_at: now / 1000 - 1 }), expected("kimi", false, "signed_in", expiresAt, true)],
    [err("credential_missing" as const), expected("kimi", false, "signed_out")],
    [err("reauthorization_required" as const), expected("kimi", false, "expired")],
    [err("invalid_record" as const), expected("kimi", false, "unknown")],
  ] as const;
  for (const [result, want] of cases) assert.deepEqual(await row("kimi", defaults({ readKimi: async () => result })), want);
});

test("Together calls Keychain only when configured and the environment key is absent", async () => {
  let calls = 0;
  for (const [enabled, togetherEnv, state] of [[false, "absent", "not_checked"], [false, "present", "signed_in"],
    [true, "present", "signed_in"], [true, "unknown", "unknown"], [true, "absent", "signed_out"]] as const) {
    const deps = defaults({ apiKeys: { together: { env: () => togetherEnv, probe: async () => { calls++; return "absent"; } }, zai: emptyApiKey } });
    assert.deepEqual(await row("together", deps, config(enabled ? { together: {} } : {})), expected("together", enabled, state));
    assert.equal(calls, enabled && togetherEnv === "absent" ? 1 : 0);
  }
});

test("Together uses attribute-only lookup and treats only exit 44 as absent", async () => {
  for (const [code, state] of [[0, "signed_in"], [44, "signed_out"], [36, "unknown"]] as const) {
    const calls: unknown[] = [];
    const exec: TogetherKeyReaderDeps["exec"] = async (file, args) => {
      calls.push({ file, args });
      if (code !== 0) throw { code };
      return present;
    };
    const { keychainItemPresence } = createTogetherKeyReader({ platform: "darwin", env: {}, exec, setTimer });
    assert.deepEqual(await row("together", defaults({ apiKeys: togetherProbe(keychainItemPresence) }), config({ together: {} })), expected("together", true, state));
    assert.deepEqual(calls, [{ file: "/usr/bin/security", args: ["find-generic-password", "-s", "Subswitch Together API key", "-a", "subswitch"] }]);
  }
});

test("reports Gemini as removed and probes only Cursor for every Gemini block form", async () => {
  for (const gemini of [undefined, {}, { enabled: true }, { enabled: false }]) {
    const { probe, calls } = fakeKeychain(async () => present);
    const result = await decode(defaults({ probeKeychain: probe }), config({ gemini }));
    assert.deepEqual(calls, [checkedLookup("cursor-access-token", "cursor-user")]);
    assert.deepEqual(result.providers.find(({ id }) => id === "gemini"), expected("gemini", false, "removed"));
  }
});

test("Cursor on and off use one lstat and one exact attribute-only lookup", async () => {
  for (const enabled of [false, true]) {
    const { probe, calls } = fakeKeychain(async () => present);
    const paths: string[] = [];
    const deps = defaults({ probeKeychain: (item, signal) => item.service === "cursor-access-token" ? probe(item, signal) : Promise.resolve(err("missing")),
      lstat: async (path) => { paths.push(path); throw fileError("ENOENT"); },
    });
    // Devin is off, so each lstat belongs to Cursor.
    const loaded = config({ devin: { enabled: false }, ...(enabled ? { cursor: {} } : {}) });
    assert.deepEqual(await row("cursor", deps, loaded), expected("cursor", enabled, "signed_in"));
    assert.deepEqual(calls, [checkedLookup("cursor-access-token", "cursor-user")]);
    assert.deepEqual(paths, [cursorPath]);
  }
});

test("Cursor combines presence, absence and faults without following a file link", async t => {
  const file = { isFile: () => true };
  const link = { isFile: () => false, isSymbolicLink: () => true };
  const folder = { isFile: () => false, isDirectory: () => true };
  for (const [code, entry, state] of [[44, "ENOENT", "signed_out"], [36, "ENOENT", "unknown"], [44, "EACCES", "unknown"],
    [44, "ENOTDIR", "unknown"], [44, link, "unknown"], [44, folder, "unknown"], [36, file, "signed_in"],
    [44, file, "signed_in"], [0, "EACCES", "signed_in"]] as const) {
    const { probe } = fakeKeychain(async () => { if (code !== 0) throw { code }; return present; });
    const deps = defaults({ probeKeychain: probe, lstat: async () => { if (typeof entry === "string") throw fileError(entry); return entry; } });
    assert.deepEqual(await row("cursor", deps), expected("cursor", false, state));
  }
  for (const [entry, state] of [["ENOENT", "signed_out"], ["EACCES", "unknown"], [link, "unknown"], [file, "signed_in"]] as const) {
    await t.test(`TP-36 maps Devin presence for ${state} without an API key read`, async () => {
      const paths: string[] = [];
      const deps = defaults({ env: { WINDSURF_API_KEY: randomUUID() }, lstat: async (path) => {
        if (path === cursorPath) throw fileError("ENOENT");
        paths.push(path);
        if (typeof entry === "string") throw fileError(entry);
        return entry;
      } });
      assert.deepEqual(await row("devin", deps, config({ devin: { enabled: true } })), programRow("devin", true, state, "not_found"));
      assert.deepEqual(paths, [join(home, ".local", "share", "devin", "credentials.toml")]);
    });
  }
  for (const invalid of [undefined, "relative"]) {
    const paths: string[] = [];
    const deps = defaults({ home: invalid, lstat: async (path) => { paths.push(path); return file; } });
    assert.deepEqual(await row("cursor", deps), expected("cursor", false, "unknown"));
    assert.deepEqual(paths, []);
  }
});

test("does not look for the Devin sign-in file when the route is off", async () => {
  const paths: string[] = [];
  const deps = defaults({ lstat: async (path) => { paths.push(path); throw fileError("ENOENT"); } });
  assert.deepEqual(await row("devin", deps, config({ devin: { enabled: false } })), programRow("devin", false, "not_checked", null));
  assert.deepEqual(paths.filter(path => path.endsWith("credentials.toml")), []);
});

for (const [label, providers] of [["off", { ollama: { enabled: false } }], ["not configured", {}]] as const) test(`does not check Ollama when ${label}`, async () => {
  const calls: string[] = [];
  const ollama = { ...noOllama, binaryFs: doctorInstall(true, calls),
    readSnapshot: () => { calls.push("snapshot"); return err("absent" as const); },
    connect: () => { calls.push("connect"); return new net.Socket(); } };
  assert.deepEqual(await row("ollama", defaults({ ollama }), config(providers)),
    expected("ollama", false, "not_checked"));
  assert.deepEqual(calls, []);
});

test("does not start an Ollama check after cancel", async () => {
  const calls: string[] = [];
  const ollama = { ...noOllama, binaryFs: doctorInstall(false, calls) };
  const result = await runDoctorJson(config({ ollama: {} }), defaults({ ollama }), AbortSignal.abort());
  assert.ok(result.ok);
  assert.deepEqual((JSON.parse(result.value).providers as ReturnType<typeof expected>[]).find(({ id }) => id === "ollama"), expected("ollama", true, "unknown"));
  assert.deepEqual(calls, []);
});

test("reports no trusted Ollama binary with an empty Ollama block", async () => {
  const calls: string[] = [];
  const ollama = { ...noOllama, binaryFs: doctorInstall(false, calls) };
  assert.deepEqual(await row("ollama", defaults({ ollama }), config({ ollama: {} })), expected("ollama", true, "signed_out"));
  assert.ok(calls.length > 0);
});

test("uses live tags and stored facts with one proof and no show or chat", async (t) => {
  const paths: string[] = [];
  const fake = await doctorEndpoint(t, (req, res) => {
    paths.push(`${req.method} ${req.url}`);
    res.end(req.url === "/api/version" ? JSON.stringify({ version: doctorVersion }) : JSON.stringify({ models: [doctorTag()] }));
  });
  const directory = await fsPromises.mkdtemp(join(tmpdir(), "doctor-snapshot-"));
  t.after(() => fsPromises.rm(directory, { recursive: true, force: true }));
  const staged = await stageOllamaSnapshot(directory, fake.address, { serverVersion: doctorVersion, revision: 1,
    evidence: [doctorEvidence(fake.address)] });
  assert.ok(staged.ok);
  assert.ok((await staged.value.publish(() => true)).ok);
  let proofs = 0;
  const calls: string[] = [];
  const ollama = { binaryFs: doctorInstall(false, calls), snapshotDirectory: directory,
    proveOwner: async () => { proofs++; return doctorOwner(); } };
  const loaded = config({ ollama: {} });
  const address = parseOllamaAddress(fake.address);
  assert.ok(address.ok);
  const providers = { ...loaded.config.providers, ollama: { ...loaded.config.providers.ollama, address: address.value } };
  assert.deepEqual(await row("ollama", defaults({ ollama }), { ...loaded, config: { ...loaded.config, providers } }),
    expected("ollama", true, "signed_in"));
  assert.deepEqual(paths, ["GET /api/version", "GET /api/tags"]);
  assert.equal(proofs, 1);
  assert.equal(fake.connections, 1);
  assert.deepEqual(calls, []);
});

test("uses a stopped snapshot only after a connection refusal", async (t) => {
  const fake = await doctorEndpoint(t, (_req, res) => res.end());
  const directory = await fsPromises.mkdtemp(join(tmpdir(), "doctor-stopped-"));
  t.after(() => fsPromises.rm(directory, { recursive: true, force: true }));
  const staged = await stageOllamaSnapshot(directory, fake.address, { serverVersion: doctorVersion, revision: 1,
    evidence: [doctorEvidence(fake.address)] });
  assert.ok(staged.ok);
  assert.ok((await staged.value.publish(() => true)).ok);
  const loaded = config({ ollama: { address: fake.address } });
  const ollama = { binaryFs: doctorInstall(true), snapshotDirectory: directory, proveOwner: async () => err("owner_refused" as const) };
  assert.deepEqual(await row("ollama", defaults({ ollama }), loaded), expected("ollama", true, "unknown"));
  await fake.stop();
  assert.deepEqual(await row("ollama", defaults({ ollama }), loaded), expected("ollama", true, "signed_in"));
  await fsPromises.rm(directory, { recursive: true, force: true });
  assert.deepEqual(await row("ollama", defaults({ ollama }), loaded), expected("ollama", true, "unknown"));
});

for (const condition of ["empty", "pending", "digest mismatch", "no tools", "old version", "bad version", "bad tags", "missing proof"] as const) {
  test(`reports unknown for Ollama with ${condition}`, async (t) => {
    const version = condition === "old version" ? "0.40.22" : condition === "bad version" ? "0.40.23\u200b" : doctorVersion;
    const models = condition === "empty" ? [] : [doctorTag()];
    const fake = await doctorEndpoint(t, (req, res) => res.end(req.url === "/api/version" ? JSON.stringify({ version }) :
      condition === "bad tags" ? "bad reply" : JSON.stringify({ models })));
    const directory = await fsPromises.mkdtemp(join(tmpdir(), "doctor-unknown-"));
    t.after(() => fsPromises.rm(directory, { recursive: true, force: true }));
    const evidence = doctorEvidence(fake.address);
    const checked = condition === "pending" ? [] : [{ ...evidence, hasTools: condition !== "no tools",
      key: { ...evidence.key, digest: condition === "digest mismatch" ? "f".repeat(64) : evidence.key.digest } }];
    const staged = await stageOllamaSnapshot(directory, fake.address, { serverVersion: doctorVersion, revision: 1, evidence: checked });
    assert.ok(staged.ok);
    assert.ok((await staged.value.publish(() => true)).ok);
    const ollama = { binaryFs: doctorInstall(true), snapshotDirectory: directory,
      proveOwner: condition === "missing proof" ? noOllama.proveOwner : doctorOwner };
    assert.deepEqual(await row("ollama", defaults({ ollama }), config({ ollama: { address: fake.address } })),
      expected("ollama", true, "unknown"));
  });
}

test("does not give version and tags separate deadlines", async (t) => {
  const paths: string[] = [];
  const fake = await doctorEndpoint(t, (req, res) => {
    paths.push(req.url ?? "");
    const version = req.url === "/api/version";
    const timer = setTimeout(() => res.end(version ? JSON.stringify({ version: doctorVersion }) :
      JSON.stringify({ models: [doctorTag()] })), version ? 400 : 800);
    res.once("close", () => clearTimeout(timer));
  });
  let snapshotReads = 0;
  const ollama = { ...noOllama, connect: net.createConnection, binaryFs: doctorInstall(true), proveOwner: doctorOwner,
    readSnapshot: () => { snapshotReads++; return err("absent" as const); } };
  assert.deepEqual(await row("ollama", defaults({ ollama }), config({ ollama: { address: fake.address } })),
    expected("ollama", true, "unknown"));
  assert.deepEqual(paths, ["/api/version", "/api/tags"]);
  assert.equal(snapshotReads, 0);
});

for (const end of ["cancel", "deadline"] as const) {
  test(`closes the Ollama owner helper and socket on ${end}`, async (t) => {
    const fake = await doctorEndpoint(t, (_req, res) => { assert.fail("No HTTP before proof"); res.end(); });
    const cancel = new AbortController();
    const stalled = pendingProbe();
    let closed: Promise<unknown> | undefined;
    const ollama = { ...noOllama, binaryFs: doctorInstall(true), readSnapshot: () => assert.fail("No snapshot after abort"),
      connect: (port: number, host: string) => {
        const socket = net.createConnection(port, host);
        closed = new Promise(resolve => socket.once("close", resolve));
        return socket;
      },
      proveOwner: async (_connection: unknown, { deadline, signal }: { deadline: number; signal: AbortSignal }) => {
        assert.ok(deadline - Date.now() <= 1_000);
        if (end === "cancel") setImmediate(() => cancel.abort());
        return stalled.wait<Awaited<ReturnType<typeof doctorOwner>>>(signal);
      } };
    const result = await runDoctorJson(config({ ollama: { address: fake.address } }), defaults({ ollama }), cancel.signal);
    assert.ok(result.ok);
    assert.deepEqual((JSON.parse(result.value).providers as ReturnType<typeof expected>[]).find(({ id }) => id === "ollama"), expected("ollama", true, "unknown"));
    assert.ok(closed);
    await closed;
    assert.equal(stalled.active(), 0);
  });
}

test("Cursor makes no Keychain calls off Darwin", async () => {
  const { probe, calls } = fakeKeychain(async () => present);
  const deps = defaults({ platform: "linux", probeKeychain: probe });
  const result = await decode(deps);
  assert.deepEqual(calls, []);
  assert.deepEqual(result.providers.filter(({ id }) => id === "gemini" || id === "cursor"), [expected("gemini", false, "removed"), expected("cursor", false, "unknown")]);
  assert.deepEqual(await row("cursor", { ...deps, lstat: async () => ({ isFile: () => true }) }), expected("cursor", false, "signed_in"));
});

test("deadlines cancel stalled credential probes in parallel and preserve Cursor file evidence", async () => {
  const stalled = pendingProbe();
  const { probe, calls } = fakeKeychain((_file, _args, options) => stalled.wait(options.signal));
  const { keychainItemPresence } = createTogetherKeyReader({ platform: "darwin", env: {}, setTimer,
    exec: (_file, _args, options) => stalled.wait(options.signal),
  });
  const deps = defaults({ probeKeychain: probe, apiKeys: togetherProbe(keychainItemPresence), readBoundedFile: (_path, _cap, signal) => stalled.wait(signal),
    readKimi: (_path, signal) => stalled.wait(signal), lstat: async () => ({ isFile: () => true }),
  });
  const start = performance.now();
  const pending = decode(deps, config({ together: {} }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stalled.active(), 4);
  const { providers } = await pending;
  assert.ok(performance.now() - start < 2_000, "All probes must end near the one-second deadline");
  assert.equal(stalled.active(), 0, "No stalled read or Keychain child can remain active");
  assert.equal(calls.length, 1);
  assert.deepEqual(providers, [expected("codex", true, "unknown"), expected("together", true, "unknown"),
    expected("kimi", false, "unknown"), expected("gemini", false, "removed"), expected("cursor", false, "signed_in"), expected("zai", false, "signed_out"),
    programRow("agy", false, "not_checked", "not_found"), expected("ollama", false, "not_checked"), programRow("devin", false, "signed_in", "not_found"),
    programRow("grok", false, "not_checked", "not_found")]);
});

test("Cursor returns unknown when lstat stalls and Keychain confirms absence", async () => {
  const stalled = pendingProbe();
  assert.deepEqual(await row("cursor", defaults({ lstat: (_path, signal) => stalled.wait(signal) })), expected("cursor", false, "unknown"));
  assert.equal(stalled.active(), 0);
});

test("with Ollama off, JSON doctor does not spawn, write, use the network, or open, read or follow auth.json", async (t) => {
  const ollama = { enabled: false };
  const loaded = [config({ ollama }), config({ ollama, cursor: {} })];
  const deps = defaults({ home: join(home, "effect-guard") });
  const effects: string[] = [];
  const block = (name: string) => () => { effects.push(name); throw new Error(name); };
  for (const name of ["exec", "execFile", "spawn", "execSync", "execFileSync", "spawnSync", "fork"] as const) t.mock.method(childProcess, name, block(name));
  for (const name of ["mkdir", "open", "readFile", "stat", "writeFile"] as const) t.mock.method(fsPromises, name, block(name));
  for (const name of ["mkdirSync", "openSync", "readFileSync", "statSync", "writeFileSync", "createReadStream"] as const) t.mock.method(fs, name, block(name));
  for (const transport of [http, https]) for (const name of ["get", "request"] as const) t.mock.method(transport, name, block(name));
  t.mock.method(net, "connect", block("connect"));
  t.mock.method(globalThis, "fetch", block("fetch"));
  syncBuiltinESMExports();
  try {
    // Use the static import so this test intercepts probe I/O, not module loader I/O.
    for (const options of loaded) assert.ok((await report(deps, options)).ok);
    assert.deepEqual(effects, [], "Only injected I/O is permitted");
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("fails closed if the serialized report exceeds the byte cap", async (t) => {
  const stringify = JSON.stringify;
  const loaded = config();
  t.mock.method(JSON, "stringify", (value: unknown) =>
    typeof value === "object" && value !== null && "schema" in value ? "é".repeat(8193) : stringify(value));
  assert.deepEqual(await report(defaults(), loaded), err("output_limit"));
});

test("fails closed if the provider list exceeds its cap", async () => {
  const loaded = config();
  const length = PROVIDER_IDS.length;
  Object.defineProperty(PROVIDER_IDS, "length", { value: 17 });
  try {
    assert.deepEqual(await report(defaults(), loaded), err("provider_limit"));
  } finally {
    Object.defineProperty(PROVIDER_IDS, "length", { value: length });
  }
});

test("fails closed when the clock cannot produce an ISO date", async () => {
  assert.deepEqual(await report(defaults({ now: () => Infinity })), err("invalid_clock"));
});
