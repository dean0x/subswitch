import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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

const fileIn = (root: string, path: string): string => {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, "x", { mode: 0o600 });
  return file;
};

const transcriptPath = "agent-transcripts/chat/chat.jsonl";
const homeProject = (home: string, cwd: string): string =>
  join(home, ".cursor/projects", cwd.split(/[^a-zA-Z0-9]+/).filter(Boolean).join("-"));

it("removes this port's stores and home transcripts at a sweep and at stop", async (t) => {
  const { ready, prepare } = fixture(t);
  const first = await ready();
  const other = await prepare(false, 4242);
  const command = await prepare(false, "commands");
  assert.ok(other.ok && command.ok);
  const ownProject = homeProject(first.home, first.cwd);
  const kept = [fileIn(first.home, ".cursor/sdk/auth.json"), fileIn(other.value.store, transcriptPath),
    fileIn(homeProject(first.home, other.value.cwd), transcriptPath), fileIn(homeProject(first.home, command.value.cwd), transcriptPath)];
  const stale = [fileIn(first.store, transcriptPath), fileIn(ownProject, transcriptPath)];
  await ready(false);
  assert.ok(stale.every(existsSync));
  const next = await ready();
  assert.ok(stale.every((file) => !existsSync(file)));
  assert.equal(readdirSync(join(next.store, "..")).length, 1);
  const current = [fileIn(next.store, transcriptPath), fileIn(ownProject, transcriptPath)];
  removeCursorHostStore(next, true);
  removeCursorHostStore(next, true);
  assert.ok(current.every((file) => !existsSync(file)));
  assert.ok(kept.every(existsSync));
});

it("does not follow a link in the SDK home transcript path", async (t) => {
  const { base, ready } = fixture(t);
  const folders = await ready();
  const project = homeProject(folders.home, folders.cwd);
  const projects = dirname(project);
  const outside = join(base, "outside");
  const keep = fileIn(outside, join(basename(project), transcriptPath));
  mkdirSync(dirname(projects), { mode: 0o700 });
  symlinkSync(outside, projects);
  const next = await ready();
  removeCursorHostStore(next, true);
  assert.equal(lstatSync(projects).isSymbolicLink(), true);
  assert.ok(existsSync(keep));
});

it("removes only the earlier route folders of its own port", async (t) => {
  const { root, prepare } = fixture(t);
  const state = join(root, "..");
  const own = [fileIn(state, "cursor/4141/chat/AGENTS.md"), fileIn(state, "cursor-config/4141/cli/file")];
  const other = [fileIn(state, "cursor/4242/chat/AGENTS.md"), fileIn(state, "cursor-config/4242/cli/file")];
  mkdirSync(join(state, "cursor-cwd"), { mode: 0o700 });
  assert.equal((await prepare(false)).ok, true);
  assert.equal((await prepare(true, "commands")).ok, true);
  assert.ok([...own, ...other].every(existsSync));
  assert.equal((await prepare()).ok, true);
  assert.ok(own.every((file) => !existsSync(file)));
  assert.ok(other.every(existsSync));
  assert.ok(existsSync(join(state, "cursor-cwd")));
  // Version 0.17.0 creates each chat under these existing port folders.
  for (const path of ["cursor/4242/new-chat", "cursor-config/4242/new-chat"]) mkdirSync(join(state, path), { mode: 0o700 });
});

it("keeps shared folders while a legacy relay starts before it makes its port folders", async (t) => {
  const { root, prepare } = fixture(t);
  const state = join(root, "..");
  for (const path of ["cursor/4141", "cursor-config/4141", "cursor-cwd"]) {
    mkdirSync(join(state, path), { recursive: true, mode: 0o700 });
  }
  assert.equal((await prepare()).ok, true);
  assert.deepEqual(readdirSync(join(state, "cursor-cwd")), []);
  // A legacy relay can still be between the parent and port mkdir calls.
  for (const path of ["cursor/4242", "cursor-config/4242"]) mkdirSync(join(state, path), { mode: 0o700 });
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
    ...passed, ...Object.fromEntries(dropped.map((name) => [name, "x"])), HOME: "/real", PATH: "/usr/bin",
    CURSOR_DATA_DIR: "/foreign-data", NODE_V8_COVERAGE: "/coverage",
  }, { home: "/state/home", path: "/state/path", store: "/state/private-store" }, "[]");
  assert.deepEqual(env, {
    ...passed, HOME: "/state/home", PATH: "/state/path", CURSOR_DATA_DIR: "/state/private-store",
    NO_OPEN_BROWSER: "1", CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON: "[]", NODE_V8_COVERAGE: undefined,
  });
  assert.equal(Object.hasOwn(env, "NODE_V8_COVERAGE"), true);
});
