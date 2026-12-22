import assert from "node:assert/strict";
import type { RequestListener } from "node:http";
import type { TestContext } from "node:test";
import type { AppBundleTrustFs } from "../../src/binary-trust.js";
import { err, ok } from "../../src/result.js";
import { ollamaTagsRow } from "../fixtures/ollama-replies.js";
import { startFakeUpstream } from "../integration/fake-upstreams.js";

export const doctorVersion = "0.40.23";
export const doctorTag = (name = "llama3:latest") => ({ ...ollamaTagsRow, name, model: name });
export const doctorEvidence = (address: string, name?: string, serverVersion = doctorVersion) => ({
  key: { address, canonicalName: doctorTag(name).name, digest: ollamaTagsRow.digest, serverVersion },
  locality: "local", hasTools: true, trainedContext: 65_536, runner: "llamacpp", runnerKind: "llama-shift", hasUnverifiedKeys: false,
} as const);

export function doctorInstall(present: boolean, paths: string[] = []): AppBundleTrustFs {
  return {
    uid: 501, platform: "linux", realpath(path) {
      paths.push(path);
      if (!present || path !== "/usr/local/bin/ollama") throw new Error("No fixture binary");
      return path;
    },
    lstat: path => ({ uid: 0, mode: 0o755, isSymbolicLink: () => false,
      isFile: () => path === "/usr/local/bin/ollama", isDirectory: () => path !== "/usr/local/bin/ollama" }),
    checkExecutable: () => {}, readlink: () => assert.fail("No fixture link"), readBundleExecutable: () => undefined,
  };
}

export const noOllama = {
  connect: () => { throw Object.assign(new Error("No fixture listener"), { code: "ECONNREFUSED" }); },
  binaryFs: doctorInstall(false), snapshotDirectory: "/unused", proveOwner: async () => err("owner_unverified" as const),
};

export const doctorOwner = async () => ok({ pid: 123 });

export async function doctorEndpoint(t: TestContext, respond: RequestListener) {
  const fake = await startFakeUpstream(respond);
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= fake.close();
  t.after(stop);
  const { host, port } = new URL(fake.url);
  assert.notEqual(port, "11434");
  return { address: host, stop, get connections() { return fake.connectionCount; } };
}
