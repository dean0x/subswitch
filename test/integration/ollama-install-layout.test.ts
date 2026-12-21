import assert from "node:assert/strict";
import { accessSync, closeSync, constants, lstatSync, openSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { resolveTrustedAppBundle, resolveTrustedExecutable, type AppBundleTrustFs } from "../../src/binary-trust.js";
import { err, ok } from "../../src/result.js";

const bundle = "/Applications/Ollama.app";
const launcher = join(bundle, "Contents/MacOS/Ollama");
const bundledCli = join(bundle, "Contents/Resources/ollama");
const cliCandidates = [bundledCli, "/usr/local/bin/ollama", "/opt/homebrew/bin/ollama"];

// Read only the XML form of the installed test app's metadata.
const readBundleExecutable = (path: string): string | undefined => {
  const buffer = Buffer.alloc(64 * 1024 + 1);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const count = readSync(fd, buffer);
    if (count === buffer.length) return undefined;
    return /<key>CFBundleExecutable<\/key>\s*<string>([^<&]+)<\/string>/.exec(buffer.toString("utf8", 0, count))?.[1];
  } finally {
    closeSync(fd);
  }
};

const fs: AppBundleTrustFs = {
  uid: process.getuid?.(),
  lstat: lstatSync,
  realpath: realpathSync.native,
  readlink: readlinkSync,
  checkExecutable: (path) => accessSync(path, constants.X_OK),
  readBundleExecutable,
};

it("checks the installed Ollama app and its CLI paths without a start", (t) => {
  if (process.env["CI"]) return t.skip("Local install layout check; disabled on CI");
  if (process.platform !== "darwin") return t.skip("The app layout requires macOS");
  if (lstatSync(bundle, { throwIfNoEntry: false }) === undefined) return t.skip("No app at /Applications/Ollama.app");

  assert.equal(readBundleExecutable(join(bundle, "Contents/Info.plist")), "Ollama");
  assert.ok(lstatSync(launcher).isFile());
  const app = resolveTrustedAppBundle(bundle, fs);
  const parentMode = lstatSync(dirname(bundle)).mode;
  // A group- or world-writable Applications directory lacks the supported layout.
  const unsupported = (parentMode & 0o022) !== 0 && (parentMode & 0o1000) === 0;
  const rejected = err("untrusted_path");

  assert.deepEqual(app, unsupported ? rejected : ok({ bundle, executable: launcher }));
  assert.deepEqual(resolveTrustedExecutable(launcher, fs), unsupported ? rejected : ok(launcher));
  for (const path of cliCandidates) {
    if (path !== bundledCli && lstatSync(path, { throwIfNoEntry: false }) === undefined) continue;
    const target = realpathSync.native(path);
    const blocked = unsupported && target.startsWith(`${bundle}/`);
    assert.deepEqual(resolveTrustedExecutable(path, fs), blocked ? rejected : ok(target), path);
  }
  if (unsupported) t.skip(`No supported app layout: /Applications has mode ${(parentMode & 0o7777).toString(8)}`);
});
