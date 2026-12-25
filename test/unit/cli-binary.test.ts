import assert from "node:assert/strict";
import { it } from "node:test";
import { isSameBinaryFile, readNativeBinaryStat, resolveCliBinary, type CliBinaryFs } from "../../src/cli-binary.js";
import { err, ok } from "../../src/result.js";

const binary = "/install/bin/sample";
const alias = "/links/sample";
const header = Buffer.from("7f454c46", "hex");
const layout = { headerBytes: 8, magicNumbers: [0x7f454c46] };
const file = { isFile: () => true, isDirectory: () => false, uid: 100, mode: 0o755,
  dev: 1, ino: 2, ctimeMs: 3, mtimeMs: 4, size: 5 };
const directory = { ...file, isFile: () => false, isDirectory: () => true };
const fixture = (overrides?: Partial<CliBinaryFs>): CliBinaryFs => ({
  uid: 100,
  realpath: (path) => {
    if (path === alias || path === binary) return binary;
    throw Object.assign(new Error("Missing sample file"), { code: "ENOENT" });
  },
  lstat: (path) => path === binary ? file : directory,
  checkExecutable: () => {},
  readHeader: () => ({ bytes: header, stat: file }),
  ...overrides,
});

it("refuses an explicit missing path without a PATH fallback", () => {
  const fs = fixture();
  assert.deepEqual(resolveCliBinary(undefined, "/links", fs, ["sample"]), ok(binary));
  assert.deepEqual(resolveCliBinary("/missing", "/links", fs, ["sample"]), err("missing_path"));
});

it("prefers the first name across all absolute PATH entries and ignores relative and empty entries", () => {
  const files: Readonly<Record<string, string>> = { "relative/sample": "/relative/sample", "/first/other": "/install/other", "/second/sample": binary };
  const fs = fixture({
    realpath: (path) => files[path] ?? fixture().realpath(path),
    lstat: (path) => path === binary || path === "/install/other" || path === "/relative/sample" ? file : directory,
  });
  assert.deepEqual(resolveCliBinary(undefined, "relative::/first:/second", fs, ["sample", "other"]), ok(binary));
  assert.deepEqual(resolveCliBinary(undefined, "relative::/first", fs, ["sample", "other"]), ok("/install/other"));
});

const untrusted = "/untrusted/bin/sample";
const untrustedFs = (program: object, parent: object = directory) => fixture({
  realpath: (path) => path === untrusted ? untrusted : fixture().realpath(path),
  lstat: (path) => {
    if (path === untrusted) return { ...file, ...program };
    if (path === "/untrusted") return { ...directory, ...parent };
    return path === binary ? file : directory;
  },
});
for (const [name, program, parent] of [
  ["a group-writable file", { mode: 0o775 }, {}],
  ["a world-writable file", { mode: 0o757 }, {}],
  ["a foreign-owned file", { uid: 101 }, {}],
  ["a path that is not a file", { isFile: () => false }, {}],
  ["a user-owned 0775 parent", {}, { mode: 0o775 }],
  ["a user-owned 0777 parent", {}, { mode: 0o777 }],
  ["a root-owned 0777 parent", {}, { uid: 0, mode: 0o777 }],
  ["a foreign-owned 0755 parent", {}, { uid: 101 }],
  ["a foreign-owned 0775 parent", {}, { uid: 101, mode: 0o775 }],
] as const) {
  it(`refuses an explicit path with ${name} and does not search PATH`, () => {
    assert.deepEqual(resolveCliBinary(untrusted, "/links", untrustedFs(program, parent), ["sample"]), err("untrusted_path"));
  });
}

it("accepts a root-owned file and a root-owned 1777 parent", () => {
  assert.deepEqual(resolveCliBinary(untrusted, undefined, untrustedFs({ uid: 0 }, { uid: 0, mode: 0o1777 }), ["sample"]), ok(untrusted));
});

it("refuses a real path whose parent would add another PATH entry", () => {
  const real = "/first:/second/sample";
  const fs = fixture({ realpath: () => real, lstat: (path) => path === real ? file : directory });
  assert.deepEqual(resolveCliBinary("/links/sample", undefined, fs, ["sample"]), err("untrusted_path"));
});

it("does not search after the first 1,024 PATH entries", () => {
  const path = `${"relative:".repeat(1_024)}/links`;
  assert.deepEqual(resolveCliBinary(undefined, path, fixture(), ["sample"]), err("missing_path"));
});

it("applies the layout check to the resolved file on both lookup paths", () => {
  for (const path of [alias, undefined]) {
    const fs = fixture();
    const seen: unknown[] = [];
    const checked = resolveCliBinary(path, "/links", fs, ["sample"], (file, directory, _fs, uid) => {
      seen.push([file, directory, uid]);
      return false;
    });
    assert.deepEqual(seen, [[binary, "/install/bin", 100]]);
    assert.deepEqual(checked, err("untrusted_path"));
  }
});

it("checks only the header bytes for the supplied native layout", () => {
  const fs = fixture({ readHeader: (path, maxBytes) => {
    assert.equal(path, binary);
    assert.equal(maxBytes, 8);
    return { bytes: header, stat: file };
  } });
  assert.deepEqual(readNativeBinaryStat(binary, fs, layout), ok(file));
});

for (const [name, bytes] of [
  ["a non-native header", Buffer.from("sample")],
  ["a short header", header.subarray(0, 3)],
  ["a header above the byte limit", Buffer.concat([header, Buffer.alloc(5)])],
] as const) {
  it(`refuses ${name}`, () => {
    const fs = fixture({ readHeader: () => ({ bytes, stat: file }) });
    assert.deepEqual(readNativeBinaryStat(binary, fs, layout), err("untrusted_path"));
  });
}

it("refuses a header from an untrusted open file", () => {
  const fs = fixture({ readHeader: () => ({ bytes: header, stat: { ...file, mode: 0o775 } }) });
  assert.deepEqual(readNativeBinaryStat(binary, fs, layout), err("untrusted_path"));
});

it("refuses a path whose file changes after the header read", () => {
  const fs = fixture({ lstat: () => ({ ...file, ino: 7 }) });
  assert.deepEqual(readNativeBinaryStat(binary, fs, layout), err("untrusted_path"));
});

it("refuses changed file identity before start", () => {
  assert.equal(isSameBinaryFile(file, { ...file }), true);
  for (const key of ["dev", "ino", "ctimeMs", "mtimeMs", "size"] as const) {
    assert.equal(isSameBinaryFile(file, { ...file, [key]: file[key] + 1 }), false, key);
  }
});
