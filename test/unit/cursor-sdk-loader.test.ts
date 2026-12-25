import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { it, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { resolveTrustedTreePath } from "../../src/binary-trust.js";
import { loadCursorSdk, locateCursorSdk } from "../../src/cursor-sdk-loader.js";

const SDK = "@cursor/sdk";
const ENTRY = "dist/esm/index.js";
const UID = process.getuid?.() ?? 501;
const VERSION = "1.6.1";
const fakeSdk = {
  Agent: class {
    static async create() { return {}; }
    static async disposeLocalStores() {}
  },
  Cursor: class {
    static readonly auth = { login: async () => ({}) };
    static readonly models = { list: async () => [] };
  },
  FileCredentialStore: class {},
  JsonlLocalAgentStore: class {},
  AuthenticationError: class extends Error {},
  RateLimitError: class extends Error {},
  NetworkError: class extends Error {},
  RunLimitReachedError: class extends Error {},
  emptyFs: () => ({}),
  tool: () => ({}),
};

type Layout = "global" | "homebrew" | "nvm" | "npx" | "project";

const fixture = (t: TestContext, layout: Layout = "global") => {
  const base = mkdtempSync(join(realpathSync(tmpdir()), "subswitch-sdk-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const working = join(base, "work");
  const home = join(base, "home");
  const prefix = {
    global: join(base, "prefix/lib"),
    homebrew: join(base, "opt/homebrew/lib"),
    nvm: join(home, ".nvm/versions/node/v22.0.0/lib"),
    npx: join(home, ".npm/_npx/0123456789abcdef"),
    project: join(base, "project"),
  }[layout];
  const installRoot = join(prefix, "node_modules/subswitch");
  const root = layout === "npx" ? dirname(installRoot) : join(installRoot, "node_modules");
  const sdk = join(root, SDK);
  [working, home, installRoot, root].forEach((dir) => mkdirSync(dir, { recursive: true, mode: 0o700 }));
  if (layout === "npx") writeFileSync(join(prefix, "package.json"), JSON.stringify({ dependencies: { subswitch: "*" } }));
  const imports: URL[] = [];
  const fs = { uid: UID, platform: "darwin" as const, realpath: realpathSync,
    lstat: (path: string) => {
      const stat = lstatSync(path);
      if (path !== base && base.startsWith(`${path === sep ? "" : path}${sep}`)) stat.mode &= ~0o022;
      return stat;
    } };
  const deps = { installRoot, cwd: working, homedir: () => home, fs, arch: "arm64",
    importModule: async (url: URL): Promise<unknown> => { imports.push(url); return fakeSdk; } };
  return { base, home, working, installRoot, root, sdk, imports, deps };
};

type Fixture = ReturnType<typeof fixture>;

const writePackage = (folder: string, name: string, fields: Record<string, unknown> = {}) => {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name, version: VERSION, ...fields }));
};

const writeSdk = (f: Fixture, fields: Record<string, unknown> = {}) => {
  writePackage(f.sdk, SDK, { type: "module", exports: { ".": { import: `./${ENTRY}` } }, ...fields });
  const entry = join(f.sdk, ENTRY);
  mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
  writeFileSync(entry, "export {};");
  return entry;
};

const refuseLoad = async (f: Fixture) => {
  assert.deepEqual(await loadCursorSdk([f.root], f.deps), { ok: false, error: "sdk_incompatible" });
  assert.deepEqual(f.imports, []);
};

const refused = { ok: false, error: "sdk_incompatible" } as const;

for (const layout of ["global", "npx"] as const) {
  it(`locates a trusted npm ${layout} layout without evaluating the module`, async (t) => {
    const f = fixture(t, layout);
    const entryUrl = pathToFileURL(writeSdk(f));
    const location = { root: f.root, entryUrl, version: VERSION };
    assert.deepEqual(locateCursorSdk(f.deps), { ok: true, value: location });
    assert.deepEqual(f.imports, []);
    assert.deepEqual(await loadCursorSdk([f.root], f.deps), { ok: true, value: fakeSdk });
    assert.deepEqual(f.imports, [entryUrl]);
  });
}

it("accepts a working folder at or above the account home", (t) => {
  const f = fixture(t, "npx");
  writeSdk(f);
  assert.equal(locateCursorSdk({ ...f.deps, cwd: f.home }).ok, true);
  assert.equal(locateCursorSdk({ ...f.deps, cwd: f.base }).ok, true);
});

it("reports that an SDK not installed in the allowed root is missing", async (t) => {
  const f = fixture(t);
  writePackage(join(f.working, "node_modules", SDK), SDK);
  const missing = { ok: false, error: "sdk_missing" };
  assert.deepEqual(locateCursorSdk(f.deps), missing);
  assert.deepEqual(await loadCursorSdk([f.root], f.deps), missing);
  assert.deepEqual(f.imports, []);
});

it("rejects a project install even if it has an SDK nested in Subswitch", async (t) => {
  const f = fixture(t, "project");
  writeSdk(f);
  assert.deepEqual(locateCursorSdk(f.deps), { ok: false, error: "sdk_missing" });
  await refuseLoad(f);
});

for (const [layout, ancestor, hasManifest] of [
  ["homebrew", "opt/homebrew", false],
  ["nvm", "home/.nvm", true],
  ["npx", "home", true],
] as const) {
  it(`accepts a trusted npm ${layout} install below a repository`, (t) => {
    const f = fixture(t, layout);
    writeSdk(f);
    const folder = join(f.base, ancestor);
    mkdirSync(join(folder, ".git"));
    if (hasManifest) writePackage(folder, "local-project");
    assert.equal(locateCursorSdk(f.deps).ok, true);
  });
}

for (const [layout, project] of [
  ["global", "prefix"], ["global", "prefix/lib"],
  ["npx", "home/.npm/_npx"], ["npx", "home/.npm"],
] as const) {
  it(`refuses an npm-shaped install with a project manifest at ${project}`, async (t) => {
    const f = fixture(t, layout);
    writeSdk(f);
    writePackage(join(f.base, project), "local-project");
    assert.deepEqual(locateCursorSdk(f.deps), refused);
    await refuseLoad(f);
  });
}

it("refuses a project manifest check that fails with a filesystem error", (t) => {
  const f = fixture(t);
  writeSdk(f);
  const marker = join(f.base, "prefix/lib/package.json");
  const fs = { ...f.deps.fs, lstat: (path: string) => {
    if (path === marker) throw Object.assign(new Error("no access"), { code: "EACCES" });
    return f.deps.fs.lstat(path);
  } };
  assert.deepEqual(locateCursorSdk({ ...f.deps, fs }), refused);
});

it("rejects an SDK under the relay working folder", (t) => {
  const f = fixture(t);
  writeSdk(f);
  assert.deepEqual(locateCursorSdk({ ...f.deps, cwd: join(f.base, "prefix") }), refused);
});

it("rejects a symlink at the SDK root before resolving it", async (t) => {
  const f = fixture(t);
  writeSdk(f);
  const other = join(f.base, "other");
  mkdirSync(other);
  rmSync(f.root, { recursive: true });
  symlinkSync(other, f.root);
  let resolvedRoot = false;
  const fs = { ...f.deps.fs, realpath: (path: string) => {
    resolvedRoot ||= path === f.root;
    return realpathSync(path);
  } };
  assert.deepEqual(locateCursorSdk({ ...f.deps, fs }), refused);
  assert.equal(resolvedRoot, false);
  await refuseLoad(f);
});

it("rejects an escaped SDK package link and a link within a dependency", async (t) => {
  const f = fixture(t);
  writeSdk(f, { dependencies: { zod: "*" } });
  const outside = join(f.base, "other");
  writePackage(outside, "zod");
  const dep = join(f.root, "zod");
  symlinkSync(outside, dep);
  await refuseLoad(f);
  unlinkSync(dep);
  writePackage(dep, "zod");
  symlinkSync(join(outside, "package.json"), join(dep, "index.js"));
  await refuseLoad(f);
});

it("rejects an entry symlink and a manifest entry outside the SDK package", async (t) => {
  const f = fixture(t);
  const entry = writeSdk(f);
  rmSync(entry);
  symlinkSync(join(f.sdk, "package.json"), entry);
  await refuseLoad(f);
  writePackage(f.sdk, SDK, { type: "module", exports: { ".": { import: "../other.js" } } });
  await refuseLoad(f);
});

for (const [label, fields] of [
  ["unreviewed patch", { version: "1.6.2" }],
  ["prerelease", { version: "1.6.1-beta.1" }],
  ["wrong name", { name: "other" }],
  ["oversized manifest", { ignored: " ".repeat(128 * 1024) }],
  ["invalid dependency name", { dependencies: { "../other": "*" } }],
] as const) {
  it(`rejects ${label} before import`, async (t) => {
    const f = fixture(t);
    writeSdk(f, fields);
    await refuseLoad(f);
  });
}

it("refuses a peer that Node could find only above the root", async (t) => {
  const f = fixture(t);
  writeSdk(f, { peerDependencies: { zod: "^4.0.0" } });
  writePackage(join(dirname(f.installRoot), "zod"), "zod");
  await refuseLoad(f);
});

it("refuses a dependency main path that leaves its package", async (t) => {
  const f = fixture(t);
  writeSdk(f, { dependencies: { zod: "*" } });
  const dep = join(f.root, "zod");
  writePackage(dep, "zod", { main: "../../outside.js" });
  writeFileSync(join(f.installRoot, "outside.js"), "export {};");
  await refuseLoad(f);
});

it("resolves nested dependencies from their dependent package", (t) => {
  const f = fixture(t);
  writeSdk(f, { dependencies: { a: "*" } });
  writePackage(join(f.root, "a"), "a", { dependencies: { b: "*" } });
  writePackage(join(f.root, "a/node_modules/b"), "b");
  assert.equal(locateCursorSdk(f.deps).ok, true);
});

it("refuses missing packages except optional SDK packages for other systems", async (t) => {
  const f = fixture(t);
  const other = "@cursor/sdk-linux-x64";
  const local = "@cursor/sdk-darwin-arm64";
  writeSdk(f, { optionalDependencies: { [other]: VERSION } });
  assert.equal(locateCursorSdk(f.deps).ok, true);
  writeSdk(f, { optionalDependencies: { [other]: VERSION, [local]: VERSION } });
  await refuseLoad(f);
  writePackage(join(f.root, local), local);
  assert.equal(locateCursorSdk(f.deps).ok, true);
  writeSdk(f, { dependencies: { absent: "*" } });
  await refuseLoad(f);
});

it("refuses a dependency edge that exceeds depth four", async (t) => {
  const f = fixture(t);
  writeSdk(f, { dependencies: { a: "*" } });
  for (const [name, next] of [["a", "b"], ["b", "c"], ["c", "d"], ["d", "e"], ["e", ""]] as const) {
    writePackage(join(f.root, name), name, next === "" ? {} : { dependencies: { [next]: "*" } });
  }
  await refuseLoad(f);
});

it("refuses a tree of more than 32 packages", async (t) => {
  const f = fixture(t);
  const dependencies = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`pkg-${index}`, "*"]));
  writeSdk(f, { dependencies });
  for (const name of Object.keys(dependencies)) writePackage(join(f.root, name), name);
  await refuseLoad(f);
});

it("refuses a foreign owner and a writable file in a package", async (t) => {
  const f = fixture(t);
  const entry = writeSdk(f);
  const fs = { ...f.deps.fs, lstat: (path: string) => {
    const stat = f.deps.fs.lstat(path);
    if (path === f.sdk) stat.uid = UID + 1;
    return stat;
  } };
  assert.deepEqual(locateCursorSdk({ ...f.deps, fs }), refused);
  chmodSync(entry, 0o664);
  await refuseLoad(f);
});

it("rejects malformed exports and maps a failed import to a fixed result", async (t) => {
  const f = fixture(t);
  writeSdk(f);
  const noDispose = class { static async create() { return {}; } };
  for (const changed of [{ tool: undefined }, { Agent: noDispose }, { FileCredentialStore: undefined }, { JsonlLocalAgentStore: {} },
    { AuthenticationError: undefined }]) {
    assert.deepEqual(await loadCursorSdk([f.root], { ...f.deps, importModule: async () => ({ ...fakeSdk, ...changed }) }), refused);
  }
  assert.deepEqual(await loadCursorSdk([f.root], { ...f.deps, importModule: async () => Promise.reject(new Error("private")) }), refused);
});

for (const [label, platform, mode, gid, symlink, passes] of [
  ["standard lib", "darwin", 0o775, 80, false, true],
  ["another group", "darwin", 0o775, 81, false, false],
  ["mode 0777", "darwin", 0o777, 80, false, false],
  ["symlink at lib", "darwin", 0o775, 80, true, false],
  ["Linux", "linux", 0o775, 80, false, false],
  ["sticky shared parent", "darwin", 0o1777, 80, false, false],
] as const) {
  it(`applies the strict parent policy to Homebrew: ${label}`, () => {
    const lib = "/opt/homebrew/lib";
    const root = `${lib}/node_modules/subswitch/node_modules`;
    let resolved = false;
    const fs = { uid: UID, platform, lstat: (path: string) => ({
      isDirectory: () => !(path === lib && symlink), isFile: () => false, uid: 0,
      mode: path === lib ? mode : 0o755, gid: path === lib ? gid : 0,
    }), realpath: (path: string) => { resolved = true; return path; } };
    assert.deepEqual(resolveTrustedTreePath(root, "directory", fs), passes
      ? { ok: true, value: root } : { ok: false, error: "untrusted_path" });
    assert.equal(resolved, passes);
  });
}
