import assert from "node:assert/strict";
import { accessSync, chmodSync, chownSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it, type TestContext } from "node:test";
import { createAgyRunner } from "../../src/agy-runner.js";
import { prepareAgyWorkspaces } from "../../src/agy-workspace.js";
import {
  livePrivateGroup, privateGroupOf, readAccountFile, resolveTrustedExecutable, resolveTrustedFile,
} from "../../src/binary-trust.js";
import type { CliBinaryFs } from "../../src/cli-binary.js";
import { resolveCursorBinary } from "../../src/cursor-runner.js";
import { createDevinRunner } from "../../src/devin-runner.js";
import { err, ok } from "../../src/result.js";
import { resolveLiveAgy } from "../../src/server.js";

const passwdLine = (name: string, uid: number | string, gid: number | string) => `${name}:x:${uid}:${gid}::/home/${name}:/bin/bash`;
const groupLine = (name: string, gid: number | string, members = "") => `${name}:x:${gid}:${members}`;
const file = (...lines: string[]) => `${lines.join("\n")}\n`;

const other = passwdLine("daemon", 1, 1);
const user = passwdLine("ada", 1000, 1000);
const own = groupLine("ada", 1000);
const passwd = file(other, user);
const group = file(groupLine("daemon", 1), own);

for (const [name, passwdText, groupText] of [
  ["a group with no member list", passwd, group],
  ["a group with only the user as a member", passwd, file(groupLine("ada", 1000, "ada"))],
  ["empty lines and comment lines", file("# users", "", other, user), file("# groups", "", own)],
] as const) {
  it(`gives the private group for ${name}`, () => {
    assert.equal(privateGroupOf(1000, passwdText, groupText), 1000);
  });
}

for (const [name, passwdText, groupText] of [
  ["a second member", passwd, file(groupLine("ada", 1000, "ada,eve"))],
  ["only another member", passwd, file(groupLine("ada", 1000, "eve"))],
  ["an empty name in the member list", passwd, file(groupLine("ada", 1000, "ada,"))],
  ["another user with this primary group", file(user, passwdLine("eve", 1001, 1000)), group],
  ["a group with another name", passwd, file(groupLine("staff", 1000))],
  ["no group entry for the primary group", passwd, file(groupLine("daemon", 1))],
  ["two group entries with the gid", passwd, file(own, groupLine("staff", 1000))],
  ["two group entries with the user name", passwd, file(own, groupLine("ada", 1001))],
  ["no user entry for the uid", file(other), group],
  ["two user entries for the uid", file(user, passwdLine("bob", 1000, 1002)), group],
  ["two user entries with the user name", file(user, passwdLine("ada", 1001, 1001)), group],
  ["a compat line in the user file", file(user, "+::::::"), group],
  ["a compat line in the group file", passwd, file(own, "-eve:::")],
  ["a compat line with numbers in the user file", file(user, passwdLine("+eve", 1001, 1001)), group],
  ["a compat line with numbers in the group file", passwd, file(own, groupLine("-eve", 1001))],
  ["a short user line", file(user, "eve:x:1001"), group],
  ["a long user line", file(`${user}:extra`), group],
  ["a short group line", passwd, file(own, "eve:x:1001")],
  ["a user line with no name", file(user, passwdLine("", 1001, 1001)), group],
  ["a name that starts with a space", file(user, passwdLine(" eve", 1001, 1001)), group],
  ["a line of spaces", passwd, file(own, "   ")],
  ["a gid with a sign in the user file", file(passwdLine("ada", 1000, "+1000")), group],
  ["a hexadecimal gid in the user file", file(user, passwdLine("eve", 1001, "0x3e8")), group],
  ["a gid with a leading zero", file(user, passwdLine("eve", 1001, "01000")), group],
  ["an empty gid in the group file", passwd, file(own, groupLine("eve", ""))],
  ["a uid that is not a number", file(user, passwdLine("eve", "x", 1001)), group],
  ["an empty user file", "", group],
  ["an empty group file", passwd, ""],
] as const) {
  it(`gives no private group for ${name}`, () => {
    assert.equal(privateGroupOf(1000, passwdText, groupText), undefined);
  });
}

const rootFor = async (t: TestContext) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "private-group-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

it("reads an account file, and gives nothing for a missing, unsafe or too large file", async t => {
  const root = await rootFor(t);
  const small = join(root, "passwd"), large = join(root, "large");
  await writeFile(small, passwd);
  await writeFile(large, "#".repeat(1024 * 1024 + 1));
  assert.equal(readAccountFile(small), passwd);
  for (const path of [join(root, "absent"), root, large]) assert.equal(readAccountFile(path), undefined, path);
});

const accounts = (files: Readonly<Record<string, string | undefined>>, reads: string[] = []) => (path: string) => {
  reads.push(path);
  return files[path];
};

it("gives no private group without a uid or without one of the two files", () => {
  const reads: string[] = [];
  const both = { "/etc/passwd": passwd, "/etc/group": group };
  assert.equal(livePrivateGroup(1000, accounts(both, reads))(), 1000);
  assert.deepEqual(reads, ["/etc/passwd", "/etc/group"]);
  assert.equal(livePrivateGroup(undefined, accounts(both, reads))(), undefined);
  assert.equal(reads.length, 2);
  for (const missing of ["/etc/passwd", "/etc/group"]) {
    assert.equal(livePrivateGroup(1000, accounts({ ...both, [missing]: undefined }))(), undefined, missing);
  }
});

/** The account files of a user whose primary group is the group of this test process. */
const hostAccounts = (members = "") => {
  const uid = process.getuid?.() ?? 0, gid = process.getgid?.() ?? 0;
  return { "/etc/passwd": file(other, passwdLine("ada", uid, gid)), "/etc/group": file(groupLine("ada", gid, members)) };
};
type Accounts = ReturnType<typeof hostAccounts>;

/** Real file calls. Only the platform and the content of the two account files are set. */
const linuxFs = (files: () => Accounts, reads: string[] = []) => ({
  uid: process.getuid?.(), platform: "linux" as NodeJS.Platform, realpath: realpathSync, lstat: lstatSync, readlink: readlinkSync,
  checkExecutable: (path: string) => accessSync(path, constants.X_OK),
  readHeader: (path: string, maxBytes: number) => ({ bytes: readFileSync(path).subarray(0, maxBytes), stat: lstatSync(path) }),
  privateGroup: livePrivateGroup(process.getuid?.(), path => accounts(files(), reads)(path)),
});
type LinuxFs = ReturnType<typeof linuxFs>;

// On macOS a new entry gets the group of its parent folder. Give each one the group of this process.
const setMode = (path: string, mode: number) => {
  chownSync(path, process.getuid?.() ?? 0, process.getgid?.() ?? 0);
  chmodSync(path, mode);
};

/** Make a file in the home folder with the modes of umask 0002: each new folder gets 0775. */
const install = async (home: string, name: string, mode: number, content = Buffer.from("7f454c4600", "hex")) => {
  const path = join(home, name);
  await mkdir(dirname(path), { recursive: true });
  for (let folder = dirname(path); folder !== home; folder = dirname(folder)) setMode(folder, 0o775);
  await writeFile(path, content);
  setMode(path, mode);
  return path;
};

const NVM = ".nvm/versions/node/v22.0.0";
const HOOK = `${NVM}/lib/node_modules/subswitch/dist/agy-deny-hook.js`;
const DEVIN = ".local/share/devin/cli/_versions/1.0.0";
const CURSOR = ".local/share/cursor-agent/versions/1.0.0";

interface Layout {
  /** A real Linux user install. */
  readonly build: (home: string) => Promise<void>;
  /** The result of the real entry point for this route: true if it accepts the install. */
  readonly accepts: (home: string, fs: LinuxFs) => Promise<boolean>;
  /** Files and folders that the entry point checks. */
  readonly files: readonly string[];
  readonly folders: readonly string[];
}

const link = async (home: string, from: string, to: string) => {
  await mkdir(dirname(join(home, from)), { recursive: true });
  for (let folder = dirname(join(home, from)); folder !== home; folder = dirname(folder)) setMode(folder, 0o775);
  await symlink(to, join(home, from));
};

const layouts: Readonly<Record<string, Layout>> = {
  "the agy hook check": {
    build: async home => {
      await install(home, `${NVM}/bin/node`, 0o775);
      await install(home, HOOK, 0o664);
    },
    accepts: async (home, fs) => {
      const state = await realpath(await mkdtemp(join(tmpdir(), "private-group-state-")));
      try {
        const prepared = await prepareAgyWorkspaces(state, 43210,
          { nodePath: join(home, NVM, "bin", "node"), entryPath: join(home, HOOK), fileFs: fs });
        if (!prepared.ok) assert.deepEqual(prepared.error, { code: "controls_unavailable", cause: "hook_path_unsafe" });
        return prepared.ok;
      } finally {
        await rm(state, { recursive: true, force: true });
      }
    },
    files: [`${NVM}/bin/node`, HOOK],
    folders: [".nvm", `${NVM}/lib/node_modules/subswitch/dist`],
  },
  "the agy program check": {
    build: async home => { await install(home, ".local/bin/agy", 0o775); },
    accepts: async (home, fs) => {
      const result = createAgyRunner(undefined, { env: { PATH: "" }, installFolders: [join(home, ".local", "bin")],
        fs: fs satisfies CliBinaryFs, spawn: () => assert.fail("No start"), signalGroup: () => false }).checkLayout();
      assert.deepEqual(result, result.ok ? ok({ binaryPath: join(home, ".local", "bin", "agy"), layout: "native" })
        : err("launcher_unverified"));
      return result.ok;
    },
    files: [".local/bin/agy"],
    folders: [".local/bin", "."],
  },
  "the Devin program check": {
    build: async home => {
      await install(home, `${DEVIN}/bin/devin`, 0o775);
      await install(home, `${DEVIN}/libexec/devin-telemetry`, 0o775);
      await link(home, ".local/share/devin/cli/_versions/current", "1.0.0");
      await link(home, ".local/bin/devin", join(home, ".local/share/devin/cli/_versions/current/bin/devin"));
    },
    accepts: async (home, fs) => {
      const result = createDevinRunner(undefined, { env: { PATH: "" }, home, installFolders: [join(home, ".local", "bin")],
        fs, spawn: () => assert.fail("No start"), signalGroup: () => false }).checkLayout();
      assert.deepEqual(result, result.ok ? ok({ binaryPath: join(home, DEVIN, "bin", "devin"), layout: "curl" })
        : err({ code: "launcher_unverified" }));
      return result.ok;
    },
    files: [`${DEVIN}/bin/devin`, `${DEVIN}/libexec/devin-telemetry`],
    folders: [".local/bin", `${DEVIN}/libexec`],
  },
  "the Cursor program check": {
    build: async home => {
      const launcher = await install(home, `${CURSOR}/cursor-agent`, 0o775);
      await install(home, `${CURSOR}/node`, 0o775);
      await install(home, `${CURSOR}/index.js`, 0o664);
      await link(home, ".local/bin/cursor-agent", launcher);
    },
    accepts: async (home, fs) => {
      const result = resolveCursorBinary(undefined, join(home, ".local", "bin"), fs);
      assert.deepEqual(result, result.ok ? ok(join(home, CURSOR, "cursor-agent")) : err("binary_missing"));
      return result.ok;
    },
    files: [`${CURSOR}/cursor-agent`, `${CURSOR}/node`, `${CURSOR}/index.js`],
    folders: [".local/share/cursor-agent", CURSOR],
  },
};

// An owner of root with group write stays refused, so a test run as root can not accept these installs.
const asRoot = process.getuid?.() === 0;
const installed = async (t: TestContext, layout: Layout) => {
  const home = await rootFor(t);
  setMode(home, 0o775);
  await layout.build(home);
  return home;
};

for (const [name, layout] of Object.entries(layouts)) {
  it(`${name} accepts group write of a private group`, { skip: asRoot }, async t => {
    const home = await installed(t, layout);
    assert.equal(await layout.accepts(home, linuxFs(() => hostAccounts())), true);
  });

  it(`${name} refuses group write of a shared group`, async t => {
    const home = await installed(t, layout);
    assert.equal(await layout.accepts(home, linuxFs(() => hostAccounts("eve"))), false);
  });

  it(`${name} refuses a file or folder that all users can write to`, { skip: asRoot }, async t => {
    const home = await installed(t, layout);
    const fs = linuxFs(() => hostAccounts());
    for (const [path, safe, open] of [
      ...layout.files.map(path => [path, lstatSync(join(home, path)).mode & 0o777, 0o002] as const),
      ...layout.folders.map(path => [path, 0o775, 0o002] as const),
    ]) {
      chmodSync(join(home, path), safe | open);
      assert.equal(await layout.accepts(home, fs), false, path);
      chmodSync(join(home, path), safe);
      assert.equal(await layout.accepts(home, fs), true, `${path} again`);
    }
  });

  it(`${name} applies no private group on macOS`, async t => {
    const home = await installed(t, layout);
    const reads: string[] = [];
    assert.equal(await layout.accepts(home, { ...linuxFs(() => hostAccounts(), reads), platform: "darwin" }), false);
    assert.deepEqual(reads, []);
  });
}

it("reads the account files only for a group-writable path", { skip: asRoot }, async t => {
  const home = await rootFor(t);
  const program = await install(home, "bin/program", 0o755);
  for (const folder of [home, join(home, "bin")]) setMode(folder, 0o755);
  const reads: string[] = [];
  const fs = linuxFs(() => hostAccounts(), reads);
  assert.deepEqual(resolveTrustedExecutable(program, fs), ok(program));
  assert.deepEqual(reads, []);
  setMode(program, 0o775);
  assert.deepEqual(resolveTrustedExecutable(program, fs), ok(program));
  assert.deepEqual(reads, ["/etc/passwd", "/etc/group"]);
});

it("refuses a member that was added after the last check", { skip: asRoot }, async t => {
  const home = await rootFor(t);
  const entry = await install(home, "dist/entry.js", 0o664);
  let files = hostAccounts();
  const fs = linuxFs(() => files);
  assert.deepEqual(resolveTrustedFile(entry, fs), ok(entry));
  files = hostAccounts("ada,eve");
  assert.deepEqual(resolveTrustedFile(entry, fs), err("untrusted_path"));
});

const metadata = (owner: number, gid: number | undefined, uid: number) => ({
  uid, platform: "linux" as const, realpath: (path: string) => path, checkExecutable: () => {},
  privateGroup: () => 1000,
  lstat: (path: string) => path === "/program"
    ? { isFile: () => true, isDirectory: () => false, uid: owner, ...(gid === undefined ? {} : { gid }), mode: 0o775 }
    : { isFile: () => false, isDirectory: () => true, uid: 0, gid: 0, mode: 0o755 },
});

it("accepts group write only on a file of the user with the private gid", () => {
  assert.deepEqual(resolveTrustedExecutable("/program", metadata(1000, 1000, 1000)), ok("/program"));
  for (const [name, fs] of Object.entries({
    "an owner of root": metadata(0, 1000, 1000),
    "an owner of root for a root process": metadata(0, 1000, 0),
    "another owner": metadata(1001, 1000, 1000),
    "another group": metadata(1000, 1001, 1000),
    "no gid": metadata(1000, undefined, 1000),
    "no gid and no private group": { ...metadata(1000, undefined, 1000), privateGroup: () => undefined },
    "no private group reader": { ...metadata(1000, 1000, 1000), privateGroup: undefined },
  })) {
    assert.deepEqual(resolveTrustedExecutable("/program", fs as ReturnType<typeof metadata>), err("untrusted_path"), name);
  }
});

const linux = { skip: process.platform !== "linux" };

it("the live reader gives nothing or the group of this process", linux, () => {
  const gid = livePrivateGroup(process.getuid?.())();
  assert.ok(gid === undefined || gid === process.getgid?.());
});

it("the live agy checks accept group write exactly when the group is private", linux, async t => {
  const home = await installed(t, layouts["the agy hook check"] as Layout);
  const program = await install(home, ".local/bin/agy", 0o775);
  const state = await rootFor(t);
  const accepted = !asRoot && livePrivateGroup(process.getuid?.())() === process.getgid?.();
  const prepared = await prepareAgyWorkspaces(state, 43210,
    { nodePath: join(home, NVM, "bin", "node"), entryPath: join(home, HOOK) });
  assert.equal(prepared.ok, accepted);
  assert.equal(resolveLiveAgy(program, { HOME: home }).checkLayout().ok, accepted);
});
