import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { cursorHostEnv, cursorHostHome, prepareCursorHostFolders, removeCursorHostStore } from "../../src/cursor-host-folders.js";
import { cleanUp } from "../helpers/clean-up.js";

const fixture = (t: TestContext) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "cursor-host-folders-")));
  cleanUp(t, () => rmSync(base, { recursive: true, force: true }));
  const env = { XDG_CACHE_HOME: join(base, "cache") };
  const root = join(base, "cache/subswitch/cursor-sdk");
  const prepare = (sweep = true, scope: number | "commands" = 4141) => prepareCursorHostFolders(env, base, { scope, sweep: () => sweep });
  const ready = async (sweep?: boolean) => {
    const folders = await prepare(sweep);
    if (!folders.ok) throw new Error(folders.error);
    return folders.value;
  };
  const refusal = async (sweep?: boolean): Promise<string> => {
    const folders = await prepare(sweep);
    return folders.ok ? "accepted" : folders.error;
  };
  return { base, env, root, prepare, ready, refusal };
};
const mode = (path: string): number => lstatSync(path).mode & 0o777;

it("makes four private folders, and a new empty store for each start", async (t) => {
  const { base, env, root, ready, prepare } = fixture(t);
  const first = await ready();
  assert.deepEqual({ ...first, store: "" }, { home: join(root, "home"), cwd: join(root, "4141/cwd"), path: join(root, "4141/path"), store: "" });
  assert.equal(first.home, cursorHostHome(env, base));
  assert.deepEqual(Object.values(first).map(mode), [0o700, 0o700, 0o700, 0o700]);
  assert.deepEqual([readdirSync(first.path), readdirSync(first.store)], [[], []]);
  const second = await ready(false);
  assert.notEqual(second.store, first.store);
  const command = await prepare(false, "commands");
  assert.equal(command.ok && command.value.cwd, join(root, "commands/cwd"));
});

it("removes old stores and keeps the sign-in, but not while another relay can be alive", async (t) => {
  const { ready } = fixture(t);
  const first = await ready();
  writeFileSync(join(first.home, "auth.json"), "x");
  writeFileSync(join(first.store, "run"), "x");
  await ready(false);
  assert.equal(existsSync(join(first.store, "run")), true);
  const third = await ready();
  assert.deepEqual([existsSync(first.store), readdirSync(join(third.store, "..")).length, readdirSync(third.home)], [false, 1, ["auth.json"]]);
  removeCursorHostStore(third);
  removeCursorHostStore(third);
  assert.equal(existsSync(third.store), false);
});

it("removes the folders of the earlier route and keeps the sign-in and each other folder", async (t) => {
  const { base, root, ready, prepare } = fixture(t);
  const { home } = await ready();
  const state = join(root, "..");
  const signIn = join(home, ".cursor/sdk/auth.json");
  mkdirSync(join(home, ".cursor/sdk"), { recursive: true, mode: 0o700 });
  writeFileSync(signIn, "sign-in", { mode: 0o600 });
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "x");
  const old = ["cursor", "cursor-cwd", "cursor-config"];
  const kept = ["agy", "cursor-usage", "cursor-other", "cursor-sdk"];
  const plant = (): void => {
    for (const name of [...old, ...kept]) {
      mkdirSync(join(state, name, "4141/inner"), { recursive: true, mode: 0o700 });
      writeFileSync(join(state, name, "4141/inner/file"), "x");
    }
    for (const name of old) symlinkSync(outside, join(state, name, "link"));
  };
  plant();
  assert.equal((await prepare(false)).ok, true);
  assert.deepEqual(readdirSync(state).sort(), [...old, ...kept].sort());
  assert.equal((await prepare()).ok, true);
  assert.deepEqual(readdirSync(state).sort(), [...kept].sort());
  for (const name of kept) assert.equal(readFileSync(join(state, name, "4141/inner/file"), "utf8"), "x", name);
  assert.equal(readFileSync(signIn, "utf8"), "sign-in");
  assert.deepEqual(readdirSync(outside), ["keep"]);
});

it("leaves an earlier folder that is open to others or is a link, and still starts", async (t) => {
  const { base, root, ready } = fixture(t);
  await ready();
  const state = join(root, "..");
  const outside = join(base, "outside");
  mkdirSync(outside, { mode: 0o700 });
  mkdirSync(join(state, "cursor-cwd"), { mode: 0o700 });
  chmodSync(join(state, "cursor-cwd"), 0o755);
  for (const folder of [outside, join(state, "cursor-cwd")]) writeFileSync(join(folder, "keep"), "x");
  symlinkSync(outside, join(state, "cursor"));
  writeFileSync(join(state, "cursor-config"), "x");
  await ready();
  assert.deepEqual([readdirSync(outside), readdirSync(join(state, "cursor-cwd")), lstatSync(join(state, "cursor")).isSymbolicLink()], [["keep"], ["keep"], true]);
  assert.equal(readFileSync(join(state, "cursor-config"), "utf8"), "x");
});

it("removes an old copy of the sign-in at each start, also of a command, and no other file", async (t) => {
  const { base, ready, prepare } = fixture(t);
  const { home } = await ready();
  const folder = join(home, ".cursor/sdk");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const copy = (digits: string): string => `.auth.json.${digits}.tmp`;
  const place = (name: string, ageMs: number): void => {
    writeFileSync(join(folder, name), "x", { mode: 0o600 });
    const at = (Date.now() - ageMs) / 1000;
    utimesSync(join(folder, name), at, at);
  };
  const target = join(base, "target");
  writeFileSync(target, "x");
  const kept = [copy("0123456789ac"), copy("xyz"), "auth.json", "other.tmp"].sort();
  const old = copy("0123456789ab");
  for (const [scope, sweep] of [["commands", false], [4141, true], [4141, false]] as const) {
    // A young copy can belong to a sign-in that runs now.
    for (const name of [old, ...kept]) place(name, name === copy("0123456789ac") ? 1_000 : 120_000);
    assert.equal((await prepare(sweep, scope)).ok, true);
    assert.deepEqual(readdirSync(folder).sort(), kept);
  }
  symlinkSync(target, join(folder, old));
  await ready();
  assert.equal(existsSync(join(folder, old)), true);
  unlinkSync(join(folder, old));

  place(old, 120_000);
  chmodSync(folder, 0o755);
  await ready();
  assert.equal(existsSync(join(folder, old)), true);
});

for (const name of ["home", "4141", "4141/cwd", "4141/path", "4141/store"]) {
  it(`refuses a ${name} folder that is open to others or is a link`, async (t) => {
    const { base, root, ready, refusal } = fixture(t);
    await ready();
    const folder = join(root, name);
    chmodSync(folder, 0o750);
    assert.equal(await refusal(), "state_folder");
    rmSync(folder, { recursive: true });
    mkdirSync(join(base, "target"), { mode: 0o700 });
    symlinkSync(join(base, "target"), folder);
    assert.equal(await refusal(), "state_folder");
    unlinkSync(folder);
    writeFileSync(folder, "x");
    assert.equal(await refusal(), "state_folder");
  });
}

it("refuses a folder of another user", async (t) => {
  const { ready, refusal } = fixture(t);
  const { uid } = lstatSync((await ready()).home);
  t.mock.method(process, "getuid", () => uid + 1, {});
  assert.equal(await refusal(), "state_folder");
});

it("refuses state in a repository and makes no folder there", async (t) => {
  const { base, refusal } = fixture(t);
  mkdirSync(join(base, ".git"));
  assert.equal(await refusal(), "state_in_repository");
  assert.equal(existsSync(join(base, "cache")), false);
});

for (const name of ["home", "4141/cwd", "4141"]) {
  it(`refuses a ${name} folder that is a repository itself`, async (t) => {
    const { root, ready, refusal } = fixture(t);
    await ready();
    writeFileSync(join(root, name, ".git"), "gitdir: elsewhere\n");
    assert.equal(await refusal(), "state_in_repository");
  });
}

it("gives the host only the names of the list", () => {
  const passed = { USER: "u", LOGNAME: "l", LANG: "en", LC_ALL: "C", LC_CTYPE: "UTF-8", TMPDIR: "/t" };
  const dropped = ["CURSOR_API_KEY", "CURSOR_BASE_URL", "GROK_BUILD_API_KEY", "HTTPS_PROXY", "http_proxy", "NO_PROXY", "NODE_OPTIONS",
    "NODE_EXTRA_CA_CERTS", "ANTHROPIC_API_KEY", "SHELL", "XDG_CACHE_HOME", "LC_all", "XLC_ALL", "USERNAME", "TMPDIR2"];
  const env = cursorHostEnv({
    ...passed, ...Object.fromEntries(dropped.map((name) => [name, "x"])), HOME: "/real", PATH: "/usr/bin", NODE_V8_COVERAGE: "/coverage",
  }, { home: "/state/home", path: "/state/path" }, "[]");
  assert.deepEqual(env, {
    ...passed, HOME: "/state/home", PATH: "/state/path", NO_OPEN_BROWSER: "1", CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON: "[]", NODE_V8_COVERAGE: undefined,
  });
  assert.equal(Object.hasOwn(env, "NODE_V8_COVERAGE"), true);
});
