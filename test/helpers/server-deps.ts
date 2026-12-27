import { err, ok } from "../../src/result.js";
import { buildDeps, type ProviderDepsById } from "../../src/server.js";
import type { KimiStoreDeps } from "../../src/kimi-native-auth.js";
import type { KimiNativeStore } from "../../src/kimi-native-store.js";
import { createOllamaRuntime } from "../../src/ollama-runtime.js";

/**
 * A Kimi fake whose store members, the queue key included, its fetch and its clock record
 * the call and throw. Making the store is not a call: it reads nothing.
 */
const refusingKimiDeps = (refused: string[]): KimiStoreDeps => {
  const refuse = (call: string): never => {
    refused.push(`kimi.${call}`);
    throw new Error("Unexpected Kimi store call: inject the Kimi deps");
  };
  const store: KimiNativeStore = {
    get coordinationKey(): string {
      return refuse("coordinationKey");
    },
    read: async () => refuse("read"),
    readMarker: async () => refuse("readMarker"),
    withLease: async () => refuse("withLease"),
  };
  return { openStore: () => store, fetch: async () => refuse("fetch"), now: () => refuse("now") };
};

const refusingOllamaDeps = (refused: string[]): ProviderDepsById["ollama"] => address => {
  const refuse = (call: string): never => {
    refused.push(`ollama.${call}`);
    throw new Error("Unexpected Ollama call: inject the Ollama deps");
  };
  return createOllamaRuntime(address, {
    now: Date.now, after: () => refuse("timer"), snapshotDirectory: "unused-fixture",
    binaryFs: { uid: undefined, lstat: () => refuse("install"), realpath: () => refuse("install"),
      readlink: () => refuse("install"), readBundleExecutable: () => refuse("install"), checkExecutable: () => refuse("install") },
    withConnection: async () => refuse("connect"), proveOwner: async () => refuse("owner"), spawn: async () => refuse("spawn"),
    readSnapshot: () => err("absent"), stageSnapshot: async () => refuse("snapshot"),
  });
};

/** The default test deps record each store call or local provider start in `refused` and throw. */
export const refusingProviderDeps = (refused: string[]) => ({
  codex: undefined,
  together: {
    // Select the store call on every test platform.
    env: {}, platform: "darwin", setTimer: () => () => {},
    exec: async () => {
      refused.push("together.exec");
      throw new Error("Unexpected Keychain call: inject the Together deps");
    },
  },
  kimi: refusingKimiDeps(refused),
  zai: {
    transport: "live",
    reader: {
      env: {}, platform: "darwin", setTimer: () => () => {},
      exec: async () => {
        refused.push("zai.exec");
        throw new Error("Unexpected Z.ai Keychain call: inject the Z.ai deps");
      },
    },
    fetch: async () => {
      refused.push("zai.fetch");
      throw new Error("Unexpected Z.ai fetch: inject the Z.ai deps");
    },
  },
  cursor: {
    prepare: async (_port: number) => {
      refused.push("cursor.prepare");
      throw new Error("Unexpected Cursor start: inject the Cursor deps");
    },
  },
  agy: {
    prepare: async () => {
      refused.push("agy.prepare");
      throw new Error("Unexpected agy start: inject the agy deps");
    },
  },
  devin: { prepare: async () => {
    refused.push("devin.prepare");
    throw new Error("Unexpected Devin start: inject the Devin deps");
  } },
  grok: { prepare: async () => {
    refused.push("grok.prepare");
    throw new Error("Unexpected Grok start: inject the Grok deps");
  } },
  ollama: refusingOllamaDeps(refused),
} satisfies ProviderDepsById);

/** A prepared Devin start whose program is missing. The real workspaces and their sweep run below `stateDir`. */
export const preparedDevin = (stateDir: string, sweep: () => boolean) => ok({
  stateDir, workspaceOptions: { sweep }, runner: { start: async () => err({ code: "binary_missing" as const }) },
  processIdentity: { startTime: async () => err("query_failed" as const), gone: () => true },
});

export const missingCursorBinaryDeps = {
  prepare: async () => err("binary_missing"),
} satisfies ProviderDepsById["cursor"];

type TestOptions = NonNullable<Parameters<typeof buildDeps>[2]> & { readonly refusedStoreCalls?: string[] };

/** Use the refusing fakes unless the test supplies its own deps. */
export const buildTestDeps = (
  config: Parameters<typeof buildDeps>[0], logger?: Parameters<typeof buildDeps>[1],
  { refusedStoreCalls = [], providerDeps, ...options }: TestOptions = {},
): ReturnType<typeof buildDeps> => buildDeps(config, logger, {
  ...options,
  providerDeps: { ...refusingProviderDeps(refusedStoreCalls), ...providerDeps },
});
