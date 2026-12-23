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
