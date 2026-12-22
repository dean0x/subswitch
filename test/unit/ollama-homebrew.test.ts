import assert from "node:assert/strict";
import { it } from "node:test";
import { resolveTrustedAppCli } from "../../src/binary-trust.js";
import { detectOllamaInstall } from "../../src/ollama-install.js";
import { err, ok } from "../../src/result.js";
import { homebrewEntries, homebrewOllama, homebrewPaths } from "../fixtures/ollama-homebrew.js";

const ADDRESS = "127.0.0.1:11434";
const paths = homebrewPaths();
const { folder, sharedFolder, file, link } = homebrewEntries;
const missing = err("binary_missing");
const detect = (overrides: Parameters<typeof homebrewOllama>[1] = {}, platform: NodeJS.Platform = "darwin") =>
  detectOllamaInstall(ADDRESS, { ...homebrewOllama([], overrides), platform });

for (const prefix of ["/opt/homebrew", "/usr/local"] as const) {
  for (const uid of [501, 0]) {
    it(`starts the Homebrew Ollama below ${prefix} when UID ${uid} owns the shared folders`, () => {
      const { bin, cellar, program } = homebrewPaths(prefix);
      const fs = homebrewOllama([], { [bin]: { uid }, [cellar]: { uid } }, prefix);
      assert.deepEqual(detectOllamaInstall(ADDRESS, fs),
        ok({ kind: "homebrew", launcher: "server", command: program, args: ["serve"] }));
    });
  }
}

it("accepts a program file directly in the bin folder of the Homebrew version", () => {
  assert.deepEqual(detect({ [paths.kegLink]: file }),
    ok({ kind: "homebrew", launcher: "server", command: paths.kegLink, args: ["serve"] }));
});

for (const [folderName, path] of [["bin", paths.bin], ["Cellar", paths.cellar]] as const) {
  for (const [name, change] of Object.entries({
    "world write": { mode: 0o40777 },
    "a setgid bit": { mode: 0o42775 },
    "a sticky bit": { mode: 0o41775 },
    "another group": { gid: 20 },
    "another owner": { uid: 502 },
    "a link in its place": { ...link("/opt/homebrew/other") },
  })) {
    it(`refuses the Homebrew ${folderName} folder with ${name}`, () => {
      assert.deepEqual(detect({ [path]: change }), missing);
    });
  }
}

for (const [name, path] of Object.entries({
  "Homebrew": "/opt/homebrew", "formula": paths.formula, "version": paths.keg,
  "version bin": paths.kegBin, "libexec": paths.libexec,
})) {
  it(`refuses a shared-write ${name} folder`, () => {
    assert.deepEqual(detect({ [path]: sharedFolder }), missing);
  });
}

for (const [name, overrides] of Object.entries<Parameters<typeof homebrewOllama>[1] & object>({
  "a program with group write": { [paths.program]: { mode: 0o100775 } },
  "a program of another owner": { [paths.program]: { uid: 502 } },
  "a bin link of another owner": { [paths.link]: { uid: 502 } },
  "a version link of another owner": { [paths.kegLink]: { uid: 502 } },
  "a plain file in the bin folder": { [paths.link]: file },
  "a link to a trusted program outside Homebrew": { [paths.link]: link("/opt/ollama"), "/opt/ollama": file },
  "a link to another Homebrew folder": {
    [paths.link]: link("../var/ollama"), "/opt/homebrew/var": folder, "/opt/homebrew/var/ollama": file },
  "a link to another formula": {
    [paths.link]: link("../Cellar/other/1.0/ollama"), "/opt/homebrew/Cellar/other": folder,
    "/opt/homebrew/Cellar/other/1.0": folder, "/opt/homebrew/Cellar/other/1.0/ollama": file },
  "a link that leaves Homebrew and comes back": {
    [paths.link]: link("/opt/hop"), "/opt/hop": link(paths.program) },
  "a version link that leaves Homebrew": { [paths.kegLink]: link("/opt/ollama"), "/opt/ollama": file },
  ...Object.fromEntries(["cur/ollama", "cur//ollama", "cur/./ollama"].map((target) => [
    `a link through a folder link that leaves Homebrew (${target})`, {
      [paths.link]: link(`../Cellar/ollama/${target}`), [`${paths.formula}/cur`]: link("/opt/open/dir"),
      "/opt/open": { ...sharedFolder, mode: 0o40777 }, "/opt/open/dir": folder, "/opt/open/dir/ollama": link(paths.program) }])),
  "a link that passes another folder with dot segments": {
    [paths.link]: link("../var/../Cellar/ollama/0.40.23/bin/ollama"), "/opt/homebrew/var": sharedFolder },
})) {
  it(`refuses ${name}`, () => assert.deepEqual(detect(overrides), missing));
}

it("refuses the shared Homebrew folders on another platform", () => {
  assert.deepEqual(detect({}, "linux"), missing);
});

it("does not give the Homebrew rule to the app check", () => {
  assert.deepEqual(resolveTrustedAppCli(paths.link, homebrewOllama(), { allowMacApplications: true }), err("untrusted_path"));
});
