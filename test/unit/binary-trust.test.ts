import assert from "node:assert/strict";
import { it } from "node:test";
import {
  resolveTrustedAppBundle, resolveTrustedAppCli, resolveTrustedExecutable, resolveTrustedFile, type AppBundleTrustFs,
} from "../../src/binary-trust.js";
import { cliInstallFolders } from "../../src/cli-binary.js";
import { resolveCliBinary } from "../../src/cli-binary.js";
import { err, ok } from "../../src/result.js";
import * as trust from "../../src/binary-trust.js";

const appPaths = (parent: string) => {
  const bundle = `${parent}/Example.app`;
  const contents = `${bundle}/Contents`;
  return { bundle, contents, plist: `${contents}/Info.plist`, launcher: `${contents}/MacOS/Example`,
    cli: `${contents}/Resources/agent` };
};
const { bundle, contents, plist, launcher, cli } = appPaths("/install");
const alias = "/links/Example.app";
const cliLink = "/tools/agent";
const refused = err("untrusted_path");

type Entry = Readonly<{ kind: "file" | "directory" | "link"; uid: number; gid?: number; mode: number }>;
const directory: Entry = { kind: "directory", uid: 0, mode: 0o755 };
const file: Entry = { kind: "file", uid: 100, mode: 0o755 };
const link: Entry = { kind: "link", uid: 0, mode: 0o777 };
const adminDirectory: Entry = { ...directory, gid: 80, mode: 0o40775 };
const applicationFolder = "/Applications";
const mac = appPaths(applicationFolder);
const allowMacApplications = { allowMacApplications: true };

const fsWith = (
  overrides: Readonly<Record<string, Entry>> = {},
  resolves: Readonly<Record<string, string>> = {},
  links: Readonly<Record<string, string>> = {},
  parent = "/install",
): AppBundleTrustFs => {
  const { bundle, contents, plist, launcher, cli } = appPaths(parent);
  const entries: Readonly<Record<string, Entry>> = {
    "/": directory, [parent]: directory, "/links": directory, "/tools": directory,
    [alias]: link, [cliLink]: link, [bundle]: { ...directory, uid: 100 },
    [contents]: directory, [`${contents}/MacOS`]: directory, [`${contents}/Resources`]: directory,
    [plist]: { ...file, mode: 0o644 }, [launcher]: file, [cli]: file, ...overrides,
  };
  const targets: Readonly<Record<string, string>> = { [alias]: bundle, [cliLink]: cli };
  return {
    uid: 100,
    platform: "darwin",
    realpath: (path) => resolves[path] ?? targets[path] ?? path,
    lstat: (path) => {
      const entry = entries[path];
      assert.ok(entry, `Unexpected path: ${path}`);
      return { isFile: () => entry.kind === "file", isDirectory: () => entry.kind === "directory",
        isSymbolicLink: () => entry.kind === "link", uid: entry.uid, gid: entry.gid ?? 0, mode: entry.mode };
    },
    readlink: (path) => links[path] ?? targets[path] ?? assert.fail(`Unexpected link: ${path}`),
    checkExecutable: (path) => assert.notEqual((entries[path]?.mode ?? 0) & 0o111, 0, "Not executable"),
    readBundleExecutable: (path) => {
      assert.equal(path, plist);
      return "Example";
    },
  };
};

const macFsWith = (overrides: Readonly<Record<string, Entry>> = {}) =>
  fsWith({ [applicationFolder]: adminDirectory, ...overrides }, {}, {}, applicationFolder);

it("accepts the macOS Applications folder with the option on", () => {
  assert.deepEqual(resolveTrustedAppBundle(mac.bundle, macFsWith(), allowMacApplications),
    ok({ bundle: mac.bundle, executable: mac.launcher }));
});

it("refuses the macOS Applications folder by default", () => {
  assert.deepEqual(resolveTrustedAppBundle(mac.bundle, macFsWith()), refused);
  assert.deepEqual(resolveTrustedExecutable(cliLink, macFsWith()), refused);
});

for (const [name, parent] of Object.entries({
  "world write": { ...adminDirectory, mode: 0o40777 },
  "a setgid bit": { ...adminDirectory, mode: 0o42775 },
  "a sticky bit": { ...adminDirectory, mode: 0o41775 },
  "sticky world write": { ...adminDirectory, mode: 0o41777 },
  "another group": { ...adminDirectory, gid: 20 },
  "the current user's UID": { ...adminDirectory, uid: 100 },
  "a symlink instead of a directory": { ...adminDirectory, kind: "link" as const },
})) {
  it(`refuses the Applications folder with ${name}`, () => {
    const fs = macFsWith({ [applicationFolder]: parent });
    assert.deepEqual(resolveTrustedAppBundle(mac.bundle, fs, allowMacApplications), refused);
  });
}

it("refuses the Applications folder on another platform", () => {
  const fs = { ...macFsWith(), platform: "linux" as const };
  assert.deepEqual(resolveTrustedAppBundle(mac.bundle, fs, allowMacApplications), refused);
});

it("refuses another group-writable parent with the same metadata", () => {
  assert.deepEqual(resolveTrustedAppBundle(bundle, fsWith({ "/install": adminDirectory }), allowMacApplications), refused);
});

it("keeps the sticky ancestor rule for CLI programs only", () => {
  const fs = fsWith({ "/install": { ...directory, mode: 0o1777 } });
  assert.deepEqual(resolveTrustedExecutable(cliLink, fs), ok(cli));
  assert.deepEqual(resolveTrustedAppCli(cliLink, fs), refused);
  assert.deepEqual(resolveTrustedAppBundle(bundle, fs, allowMacApplications), refused);
});

it("accepts the CLI link into a trusted app bundle", () => {
  assert.deepEqual(resolveTrustedAppCli(cliLink, macFsWith(), allowMacApplications), ok(mac.cli));
});

it("refuses the CLI link into an app with writable metadata", () => {
  const fs = macFsWith({ [mac.plist]: { ...file, mode: 0o664 } });
  assert.deepEqual(resolveTrustedAppCli(cliLink, fs, allowMacApplications), refused);
});

it("refuses a foreign-owned CLI link even when the bundle is trusted", () => {
  const fs = macFsWith({ [cliLink]: { ...link, uid: 101 } });
  assert.deepEqual(resolveTrustedAppCli(cliLink, fs, allowMacApplications), refused);
});

it("refuses a CLI link under a writable directory even when the bundle is trusted", () => {
  const fs = macFsWith({ "/tools": { ...directory, mode: 0o775 } });
  assert.deepEqual(resolveTrustedAppCli(cliLink, fs, allowMacApplications), refused);
});

it("accepts a trusted standalone CLI without an app bundle", () => {
  const standalone = "/tools/standalone";
  assert.deepEqual(resolveTrustedAppCli(standalone, fsWith({ [standalone]: file }), allowMacApplications), ok(standalone));
});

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

const allowHomebrewCellar = { allowHomebrewCellar: true };
const userDirectory: Entry = { ...directory, uid: 100 };
const cellarDirectory: Entry = { ...userDirectory, gid: 80, mode: 0o40775 };
const homebrewNode = (prefix: string) => {
  const cellar = `${prefix}/Cellar`;
  const formula = `${cellar}/node`;
  const version = `${formula}/24.8.0`;
  return { cellar, formula, version, bin: `${version}/bin`, node: `${version}/bin/node` };
};
const brew = homebrewNode("/opt/homebrew");
const cellarFs = (overrides: Readonly<Record<string, Entry>> = {}, prefix = "/opt/homebrew") => {
  const paths = homebrewNode(prefix);
  return fsWith({
    "/opt": directory, "/usr": directory, [prefix]: userDirectory, [paths.cellar]: cellarDirectory,
    [paths.formula]: userDirectory, [paths.version]: userDirectory, [paths.bin]: userDirectory,
    [paths.node]: { ...file, mode: 0o555 }, ...overrides,
  });
};

for (const prefix of ["/opt/homebrew", "/usr/local"]) {
  for (const uid of [100, 0]) {
    it(`accepts the ${prefix} Cellar of UID ${uid} with the option on`, () => {
      const { cellar, node } = homebrewNode(prefix);
      const fs = cellarFs({ [cellar]: { ...cellarDirectory, uid } }, prefix);
      assert.deepEqual(resolveTrustedExecutable(node, fs, allowHomebrewCellar), ok(node));
    });
  }
}

for (const [name, overrides] of Object.entries<Readonly<Record<string, Entry>>>({
  "a Cellar with world write": { [brew.cellar]: { ...cellarDirectory, mode: 0o40777 } },
  "a Cellar with a setgid bit": { [brew.cellar]: { ...cellarDirectory, mode: 0o42775 } },
  "a Cellar of another group": { [brew.cellar]: { ...cellarDirectory, gid: 20 } },
  "a Cellar of another owner": { [brew.cellar]: { ...cellarDirectory, uid: 101 } },
  "a Cellar that is a link": { [brew.cellar]: { ...cellarDirectory, kind: "link" } },
  "a shared-write Homebrew folder": { "/opt/homebrew": cellarDirectory },
  "a shared-write formula folder": { [brew.formula]: cellarDirectory },
  "a shared-write version folder": { [brew.version]: cellarDirectory },
  "a shared-write bin folder": { [brew.bin]: cellarDirectory },
  "a bin folder of another owner": { [brew.bin]: { ...userDirectory, uid: 101 } },
  "a group-writable Node file": { [brew.node]: { ...file, gid: 80, mode: 0o775 } },
  "a Node file of another owner": { [brew.node]: { ...file, uid: 101 } },
})) {
  it(`refuses ${name} with the Homebrew option on`, () => {
    assert.deepEqual(resolveTrustedExecutable(brew.node, cellarFs(overrides), allowHomebrewCellar), refused);
  });
}

it("refuses the Homebrew Cellar on another platform", () => {
  const fs = { ...cellarFs(), platform: "linux" as const };
  assert.deepEqual(resolveTrustedExecutable(brew.node, fs, allowHomebrewCellar), refused);
});

it("refuses a Cellar folder outside the two standard Homebrew locations", () => {
  const { node } = homebrewNode("/opt/other");
  assert.deepEqual(resolveTrustedExecutable(node, cellarFs({}, "/opt/other"), allowHomebrewCellar), refused);
});

it("keeps the Homebrew option separate from the Applications option", () => {
  assert.deepEqual(resolveTrustedExecutable(cliLink, macFsWith(), allowHomebrewCellar), refused);
  // Extra data in the app options has no effect.
  const mixed = { ...allowMacApplications, ...allowHomebrewCellar };
  assert.deepEqual(resolveTrustedAppCli(brew.node, cellarFs(), mixed), refused);
});

it("does not give the Cellar option to the app or CLI executable checks", () => {
  const fs = cellarFs();
  assert.deepEqual(resolveTrustedExecutable(brew.node, fs), refused);
  assert.deepEqual(resolveTrustedFile(brew.node, fs), refused);
  assert.deepEqual(resolveCliBinary(brew.node, undefined, fs, ["first", "second"], () => true), refused);
  assert.deepEqual(resolveCliBinary(brew.node, undefined, fs, ["agy"]), refused);
  assert.deepEqual(resolveTrustedAppCli(brew.node, fs, allowMacApplications), refused);
});

const allowHomebrewLib = { allowHomebrewLib: true };
const homebrewEntry = (prefix: string) => {
  const lib = `${prefix}/lib`;
  const modules = `${lib}/node_modules`;
  const pkg = `${modules}/subswitch`;
  return { lib, modules, pkg, dist: `${pkg}/dist`, entry: `${pkg}/dist/agy-deny-hook.js` };
};
const brewLib = homebrewEntry("/opt/homebrew");
const libFs = (overrides: Readonly<Record<string, Entry>> = {}, prefix = "/opt/homebrew") => {
  const paths = homebrewEntry(prefix);
  return fsWith({
    "/opt": directory, "/usr": directory, [prefix]: userDirectory, [paths.lib]: cellarDirectory,
    [paths.modules]: userDirectory, [paths.pkg]: userDirectory, [paths.dist]: userDirectory,
    [paths.entry]: { ...file, mode: 0o644 }, ...overrides,
  });
};

for (const prefix of ["/opt/homebrew", "/usr/local"]) {
  for (const uid of [100, 0]) {
    it(`accepts a file below the ${prefix} lib folder of UID ${uid} with the option on`, () => {
      const { lib, entry } = homebrewEntry(prefix);
      const fs = libFs({ [lib]: { ...cellarDirectory, uid } }, prefix);
      assert.deepEqual(resolveTrustedFile(entry, fs, allowHomebrewLib), ok(entry));
    });
  }
}

for (const [name, overrides] of Object.entries<Readonly<Record<string, Entry>>>({
  "a lib folder with world write": { [brewLib.lib]: { ...cellarDirectory, mode: 0o40777 } },
  "a lib folder with a setgid bit": { [brewLib.lib]: { ...cellarDirectory, mode: 0o42775 } },
  "a lib folder of another group": { [brewLib.lib]: { ...cellarDirectory, gid: 20 } },
  "a lib folder of another owner": { [brewLib.lib]: { ...cellarDirectory, uid: 101 } },
  "a lib folder that is a link": { [brewLib.lib]: { ...cellarDirectory, kind: "link" } },
  "a shared-write Homebrew folder": { "/opt/homebrew": cellarDirectory },
  "a shared-write npm folder": { [brewLib.modules]: cellarDirectory },
  "a shared-write package folder": { [brewLib.pkg]: cellarDirectory },
  "a shared-write dist folder": { [brewLib.dist]: cellarDirectory },
  "a group-writable file": { [brewLib.entry]: { ...file, gid: 80, mode: 0o664 } },
  "a file of another owner": { [brewLib.entry]: { ...file, uid: 101 } },
})) {
  it(`refuses ${name} with the lib option on`, () => {
    assert.deepEqual(resolveTrustedFile(brewLib.entry, libFs(overrides), allowHomebrewLib), refused);
  });
}

it("refuses a link from the lib folder to a file below another shared-write folder", () => {
  const fs = libFs({ "/install": cellarDirectory, "/install/hook.js": file });
  assert.deepEqual(resolveTrustedFile(brewLib.entry, { ...fs, realpath: () => "/install/hook.js" }, allowHomebrewLib), refused);
});

it("refuses the lib folder on another platform, in another location and without the option", () => {
  assert.deepEqual(resolveTrustedFile(brewLib.entry, { ...libFs(), platform: "linux" }, allowHomebrewLib), refused);
  assert.deepEqual(resolveTrustedFile(homebrewEntry("/opt/other").entry, libFs({}, "/opt/other"), allowHomebrewLib), refused);
  assert.deepEqual(resolveTrustedFile(brewLib.entry, libFs()), refused);
});

it("keeps the sticky ancestor rule for the lib folder", () => {
  const fs = libFs({ [brewLib.lib]: { ...cellarDirectory, mode: 0o41775 } });
  assert.deepEqual(resolveTrustedFile(brewLib.entry, fs, allowHomebrewLib), ok(brewLib.entry));
});

it("keeps the Cellar option and the lib option separate", () => {
  const program = { [brewLib.entry]: file };
  assert.deepEqual(resolveTrustedExecutable(brewLib.entry, libFs(program), allowHomebrewCellar), refused);
  assert.deepEqual(resolveTrustedFile(brew.node, cellarFs(), allowHomebrewLib), refused);
});

const folderLink = "/tools/current";
const targetBin = "/install/version/bin";
const targetFile = `${targetBin}/sample`;
const throughFolder = `${folderLink}/bin/sample`;
for (const [name, parent, alias, expected] of [
  ["a relative directory link with dot segments", directory, link, true],
  ["a group-writable link parent", adminDirectory, link, false],
  ["a foreign-owned directory link", directory, { ...link, uid: 101 }, false],
] as const) {
  it(`checks ${name} before it accepts the final file`, () => {
    const fs = fsWith({ "/tools": parent, [folderLink]: alias, "/install/version": directory,
      [targetBin]: directory, [targetFile]: file }, { [throughFolder]: targetFile },
    { [folderLink]: "../install/./version" });
    assert.equal(trust.checkExecutableLinks(throughFolder, targetFile, fs), expected);
  });
}

for (const hops of [40, 41]) {
  it(`checks the directory link limit at ${hops} links`, () => {
    const entries = Object.fromEntries(Array.from({ length: hops }, (_, i) => [`/tools/link${i}`, link]));
    const targets = Object.fromEntries(Array.from({ length: hops }, (_, i) =>
      [`/tools/link${i}`, i + 1 === hops ? "/install" : `link${i + 1}`]));
    const candidate = "/tools/link0/app";
    const real = "/install/app";
    const fs = fsWith({ ...entries, [real]: file }, { [candidate]: real }, targets);
    assert.equal(trust.checkExecutableLinks(candidate, real, fs), hops === 40);
  });
}

it("refuses a link walk that ends at a different file than the checked real path", () => {
  assert.equal(trust.checkExecutableLinks(cliLink, launcher, fsWith({}, { [cliLink]: launcher })), false);
});

const caskroom = "/opt/homebrew/Caskroom";
const cask = `${caskroom}/example-cli`;
const caskFile = `${cask}/program`;
const caskOptions = { allowHomebrewCaskroom: "example-cli" };
const caskFs = (overrides: Readonly<Record<string, Entry>> = {}) => fsWith({
  "/opt": directory, "/opt/homebrew": userDirectory, [caskroom]: adminDirectory, [cask]: userDirectory,
  [caskFile]: file, [`${caskroom}/sibling`]: file, ...overrides,
});

it("accepts the standard Caskroom only for the named package", () => {
  assert.deepEqual(resolveTrustedExecutable(caskFile, caskFs(), caskOptions), ok(caskFile));
  assert.deepEqual(resolveTrustedExecutable(`${caskroom}/sibling`, caskFs(), caskOptions), refused);
});

for (const [name, overrides] of Object.entries<Readonly<Record<string, Entry>>>({
  "foreign owner": { [caskroom]: { ...adminDirectory, uid: 101 } },
  "wrong group": { [caskroom]: { ...adminDirectory, gid: 20 } },
  "wrong mode without shared write": { [caskroom]: { ...adminDirectory, mode: 0o755 } },
  "sticky mode": { [caskroom]: { ...adminDirectory, mode: 0o1775 } },
  "link": { [caskroom]: link },
  "shared-write package directory": { [cask]: adminDirectory },
  "sticky shared-write package directory": { [cask]: { ...adminDirectory, mode: 0o1775 } },
  "shared-write program": { [caskFile]: { ...file, mode: 0o775 } },
})) {
  it(`refuses a Caskroom install with ${name}`, () => {
    assert.deepEqual(resolveTrustedExecutable(caskFile, caskFs(overrides), caskOptions), refused);
  });
}

it("does not admit a Caskroom program for other trust rules", () => {
  const fs = caskFs();
  assert.deepEqual(resolveCliBinary(caskFile, undefined, fs, ["first", "second"], () => true), refused);
  assert.deepEqual(resolveCliBinary(caskFile, undefined, fs, ["agy"]), refused);
  assert.deepEqual(resolveTrustedAppCli(caskFile, fs, allowMacApplications), refused);
  assert.deepEqual(resolveTrustedExecutable(caskFile, fs, allowHomebrewCellar), refused);
  assert.deepEqual(resolveTrustedFile(caskFile, fs, allowHomebrewLib), refused);
});

it("applies the same Caskroom rule to a Homebrew link that the install folder search finds", () => {
  const entry = "/opt/homebrew/bin/program";
  const fs = { ...caskFs({ "/opt/homebrew/bin": adminDirectory, [entry]: link }), realpath: (path: string) => {
    if (path === entry) return caskFile;
    throw Object.assign(new Error("No entry"), { code: "ENOENT" });
  } };
  const search = (options: typeof caskOptions | undefined) =>
    resolveCliBinary(undefined, "", fs, ["program"], undefined, options, cliInstallFolders("/account/home"));
  assert.deepEqual(search(caskOptions), ok(caskFile));
  assert.deepEqual(search(undefined), refused);
});

it("gives a lookup with no folder list no install folder", () => {
  const asked: string[] = [];
  const fs = { ...caskFs(), realpath: (path: string) => {
    asked.push(path);
    throw Object.assign(new Error("No entry"), { code: "ENOENT" });
  } };
  assert.deepEqual(resolveCliBinary(undefined, "/tools", fs, ["first", "second"]), err("missing_path"));
  assert.deepEqual(asked, ["/tools/first", "/tools/second"]);
});
