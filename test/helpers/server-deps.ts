import { err } from "../../src/result.js";
import { buildDeps, type ProviderDepsById } from "../../src/server.js";
import type { KimiStoreDeps } from "../../src/kimi-native-auth.js";
import type { KimiNativeStore } from "../../src/kimi-native-store.js";
import type { OllamaHandlerRuntime } from "../../src/ollama-handler.js";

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

const refusingOllamaDeps = (refused: string[]): OllamaHandlerRuntime => {
  const refuse = (call: string): never => {
    refused.push(`ollama.${call}`);
    throw new Error("Unexpected Ollama call: inject the Ollama deps");
  };
  return {
    runtime: { withConnection: async () => refuse("connect"), readEvidence: () => refuse("evidence"), readInstall: () => refuse("install") },
    generation: {
      request: { epoch: 0, signal: AbortSignal.abort(), allowed: () => false, start: async () => refuse("start") },
      finishDiscovery: async () => refuse("discover"), dropEvidence: () => refuse("drop"),
      markUnverified: () => refuse("mark"),
    },
  };
};

/** The default test deps refuse store access and local provider starts. */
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
  ollama: refusingOllamaDeps(refused),
} satisfies ProviderDepsById & { readonly ollama: OllamaHandlerRuntime });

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
