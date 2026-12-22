import assert from "node:assert/strict";
import { accessSync, closeSync, constants, lstatSync, openSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { resolveTrustedAppBundle, resolveTrustedAppCli, resolveTrustedHomebrewCli, type AppBundleTrustFs } from "../../src/binary-trust.js";
import { ok } from "../../src/result.js";

const bundle = "/Applications/Ollama.app";
const launcher = join(bundle, "Contents/MacOS/Ollama");
const bundledCli = join(bundle, "Contents/Resources/ollama");
const cliLink = "/usr/local/bin/ollama";
const homebrewCli = "/opt/homebrew/bin/ollama";
const options = { allowMacApplications: true };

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
  platform: process.platform,
  lstat: lstatSync,
  realpath: realpathSync.native,
  readlink: readlinkSync,
  checkExecutable: (path) => accessSync(path, constants.X_OK),
  readBundleExecutable,
};

const layoutSkipReason = (): string | undefined => {
  if (process.env["CI"]) return "Local install layout check; disabled on CI";
  if (process.platform !== "darwin") return "The app layout requires macOS";
  if (lstatSync(bundle, { throwIfNoEntry: false }) === undefined) return `No app at ${bundle}`;
};

it("accepts the installed Ollama app without a start", (t) => {
  const skip = layoutSkipReason();
  if (skip !== undefined) return t.skip(skip);

  assert.deepEqual(resolveTrustedAppBundle(bundle, fs, options), ok({ bundle, executable: launcher }));
});

it("accepts the installed Ollama CLI link without a start", (t) => {
  const skip = layoutSkipReason();
  if (skip !== undefined) return t.skip(skip);
  const link = lstatSync(cliLink, { throwIfNoEntry: false });
  if (link === undefined) return t.skip(`No CLI link at ${cliLink}`);

  assert.ok(link.isSymbolicLink(), `Expected a CLI link at ${cliLink}`);
  assert.deepEqual(resolveTrustedAppCli(cliLink, fs, options), ok(bundledCli));
  assert.deepEqual(resolveTrustedAppCli(bundledCli, fs, options), ok(bundledCli));
});

it("accepts the installed Homebrew Ollama without a start", (t) => {
  if (process.env["CI"]) return t.skip("Local install layout check; disabled on CI");
  if (process.platform !== "darwin") return t.skip("The Homebrew layout requires macOS");
  if (lstatSync(homebrewCli, { throwIfNoEntry: false }) === undefined) return t.skip(`No CLI link at ${homebrewCli}`);
  assert.deepEqual(resolveTrustedHomebrewCli("/opt/homebrew", "ollama", fs), ok(realpathSync.native(homebrewCli)));
});
