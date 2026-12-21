import assert from "node:assert/strict";
import { it } from "node:test";
import { resolveTrustedAppBundle, resolveTrustedExecutable, type AppBundleTrustFs } from "../../src/binary-trust.js";
import { err, ok } from "../../src/result.js";

const bundle = "/install/Example.app";
const contents = `${bundle}/Contents`;
const plist = `${contents}/Info.plist`;
const launcher = `${contents}/MacOS/Example`;
const cli = `${contents}/Resources/agent`;
const alias = "/links/Example.app";
const cliLink = "/tools/agent";
const refused = err("untrusted_path");

type Entry = Readonly<{ kind: "file" | "directory" | "link"; uid: number; mode: number }>;
const directory: Entry = { kind: "directory", uid: 0, mode: 0o755 };
const file: Entry = { kind: "file", uid: 100, mode: 0o755 };
const link: Entry = { kind: "link", uid: 0, mode: 0o777 };

const fsWith = (
  overrides: Readonly<Record<string, Entry>> = {},
  resolves: Readonly<Record<string, string>> = {},
  links: Readonly<Record<string, string>> = {},
): AppBundleTrustFs => {
  const entries: Readonly<Record<string, Entry>> = {
    "/": directory, "/install": directory, "/links": directory, "/tools": directory,
    [alias]: link, [cliLink]: link, [bundle]: { ...directory, uid: 100 },
    [contents]: directory, [`${contents}/MacOS`]: directory, [`${contents}/Resources`]: directory,
    [plist]: { ...file, mode: 0o644 }, [launcher]: file, [cli]: file, ...overrides,
  };
  return {
    uid: 100,
    realpath: (path) => resolves[path] ?? (path === alias ? bundle : path === cliLink ? cli : path),
    lstat: (path) => {
      const entry = entries[path];
      assert.ok(entry, `Unexpected path: ${path}`);
      return { isFile: () => entry.kind === "file", isDirectory: () => entry.kind === "directory",
        isSymbolicLink: () => entry.kind === "link", uid: entry.uid, mode: entry.mode };
    },
    readlink: (path) => links[path] ?? (path === alias ? bundle : assert.fail(`Unexpected link: ${path}`)),
    checkExecutable: (path) => assert.notEqual((entries[path]?.mode ?? 0) & 0o111, 0, "Not executable"),
    readBundleExecutable: (path) => {
      assert.equal(path, plist);
      return "Example";
    },
  };
};

it("returns the real bundle and the launcher that its metadata names", () => {
  const differentLauncher = `${contents}/MacOS/Example GUI`;
  const fs = { ...fsWith({ [differentLauncher]: file }), readBundleExecutable: () => "Example GUI" };
  assert.deepEqual(resolveTrustedAppBundle(alias, fs), ok({ bundle, executable: differentLauncher }));
});

it("returns the canonical path of a trusted CLI link", () => {
  assert.deepEqual(resolveTrustedExecutable(cliLink, fsWith()), ok(cli));
});

it("refuses a CLI link with a writable target", () => {
  assert.deepEqual(resolveTrustedExecutable(cliLink, fsWith({ [cli]: { ...file, mode: 0o757 } })), refused);
});

it("refuses a CLI link with a writable parent of its target", () => {
  const fs = fsWith({ "/install": { ...directory, mode: 0o775 } });
  assert.deepEqual(resolveTrustedExecutable(cliLink, fs), refused);
});

it("refuses a bundle alias under a writable directory", () => {
  const fs = fsWith({ "/links": { ...directory, mode: 0o775 } });
  assert.deepEqual(resolveTrustedAppBundle(alias, fs), refused);
});

it("refuses a bundle under a writable directory, even through an alias", () => {
  const fs = fsWith({ "/install": { ...directory, mode: 0o775 } });
  assert.deepEqual(resolveTrustedAppBundle(alias, fs), refused);
});

it("refuses a foreign-owned bundle", () => {
  assert.deepEqual(resolveTrustedAppBundle(bundle, fsWith({ [bundle]: { ...directory, uid: 101 } })), refused);
});

it("refuses a shared-write bundle even with the sticky bit", () => {
  assert.deepEqual(resolveTrustedAppBundle(bundle, fsWith({ [bundle]: { ...directory, mode: 0o1777 } })), refused);
});

it("does not read a writable bundle metadata file", () => {
  let reads = 0;
  const fs = { ...fsWith({ [plist]: { ...file, mode: 0o664 } }), readBundleExecutable: () => { reads++; return "Example"; } };
  assert.deepEqual({ result: resolveTrustedAppBundle(bundle, fs), reads }, { result: refused, reads: 0 });
});

it("refuses a metadata name that points outside MacOS", () => {
  const fs = { ...fsWith(), readBundleExecutable: () => "../Resources/agent" };
  assert.deepEqual(resolveTrustedAppBundle(bundle, fs), refused);
});

it("refuses a launcher in a writable MacOS directory", () => {
  const fs = fsWith({ [`${contents}/MacOS`]: { ...directory, mode: 0o775 } });
  assert.deepEqual(resolveTrustedAppBundle(bundle, fs), refused);
});

it("accepts a launcher link to a trusted executable within the bundle", () => {
  const fs = fsWith({ [launcher]: link }, { [launcher]: cli }, { [launcher]: cli });
  assert.deepEqual(resolveTrustedAppBundle(bundle, fs), ok({ bundle, executable: cli }));
});

it("refuses a launcher link that leaves the bundle", () => {
  const target = "/tools/launcher";
  const fs = fsWith({ [launcher]: link, [target]: file }, { [launcher]: target }, { [launcher]: target });
  assert.deepEqual(resolveTrustedAppBundle(bundle, fs), refused);
});

it("refuses a launcher link that passes through a writable intermediate directory", () => {
  const hop = "/tools/next";
  const fs = fsWith({ [launcher]: link, [hop]: link, "/tools": { ...directory, mode: 0o777 } },
    { [launcher]: cli }, { [launcher]: hop, [hop]: cli });
  assert.deepEqual(resolveTrustedAppBundle(bundle, fs), refused);
});

it("refuses a foreign-owned launcher link", () => {
  const fs = fsWith({ [launcher]: { ...link, uid: 101 } }, { [launcher]: cli }, { [launcher]: cli });
  assert.deepEqual(resolveTrustedAppBundle(bundle, fs), refused);
});

it("requires the app launcher to be executable even when the CLI can execute", () => {
  const fs = fsWith({ [launcher]: { ...file, mode: 0o644 } });
  assert.deepEqual(resolveTrustedAppBundle(bundle, fs), refused);
});

it("refuses a foreign-owned app launcher", () => {
  assert.deepEqual(resolveTrustedAppBundle(bundle, fsWith({ [launcher]: { ...file, uid: 101 } })), refused);
});

it("refuses an app when its metadata cannot be read", () => {
  const fs = { ...fsWith(), readBundleExecutable: () => assert.fail("Read failed") };
  assert.deepEqual(resolveTrustedAppBundle(bundle, fs), refused);
});
