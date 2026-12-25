/**
 * Source-text guards — static assertions about prohibited patterns in src/.
 *
 * These tests are NOT behavioral coverage.  They encode structural obligations
 * that a runtime test cannot check for every provider id and every source file.
 * Each guard is clearly labelled so nobody mistakes it for a behavioral test.
 *
 * G1: no file in src/ reads PROVIDER_IDS at index 0.
 *
 *   Background: `collectAliasDeclarations` iterates PROVIDER_IDS and carries
 *   the declaring provider alongside each alias declaration.  Code that takes
 *   PROVIDER_IDS[0] as "the provider" is correct only for the provider that is
 *   first (codex; routing-table.test.ts keeps it first), so the mistake shows
 *   only on a request for another provider.  This guard checks every source file.
 *
 *   Mutation that proves it: insert `PROVIDER_IDS[0]` in any file under src/
 *   and this test goes RED.  Remove it and it returns GREEN.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { providerState } from "../../src/config.js";
import { upstreamStatusToAnthropicError } from "../../src/errors.js";

import { PROVIDER_IDS } from "../../src/models.js";

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../src");

const readSrc = (name: string): string =>
  readFileSync(join(SRC_DIR, name), "utf8");

const KEY_READERS: ReadonlySet<string> = new Set(["api-key-reader.ts", "together-auth.ts", "zai-auth.ts"]);

/** Include the selected live env and each provider env in health. */
const KEY_ENV_ROW = String.raw`keyEnvs\s*(?:\??\.\s*[\w$]+|(?:\?\.\s*)?\[[^\]\n]+\])`;
const ENV_REF = String.raw`(?<![\w$])(?:[\w$]+\s*\??\.\s*)*(?:env\b|liveKeyEnv\b|${KEY_ENV_ROW})`;
const COMPUTED_ENV_ACCESS = new RegExp(String.raw`${ENV_REF}\s*(?:\?\.\s*)?\[\s*(?!["'][\w-]+["']\s*\])`);
/** Other ways to select an env entry by a computed name, each with its violation text. */
const ENV_ACCESS_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // A copy under another name escapes the env index check, which keys on the name `env`.
  [new RegExp(String.raw`\b(?:const|let|var)\s+(?!env\b)[\w$]+\s*(?::[^=;]+)?=\s*(?:\{\s*\.\.\.\s*)?${ENV_REF}(?!\s*(?:\??\.|\[))`),
    "copies an env object under another name"],
  [new RegExp(String.raw`\}\s*=\s*(?:globalThis\s*\.\s*)?process\b(?!\s*\??\.)`), "destructures the process object"],
  [new RegExp(String.raw`\{[^{}]*\[[^\]]*\][^{}]*\}\s*=\s*${ENV_REF}`), "destructures an env object with a computed name"],
  [new RegExp(String.raw`\b(?:Reflect\s*\.\s*(?:get|getOwnPropertyDescriptor|has)|Object\s*\.\s*(?:entries|values|getOwnPropertyDescriptors?))\s*\(\s*${ENV_REF}`),
    "reads an env object through reflection"],
];

/** Return each way a source file could read the Together key outside the key reader. */
const keyAccessViolations = (source: string): string[] => {
  const violations: string[] = [];
  if (/\b(?:TOGETHER_API_KEY(?:_ENV)?|SUBSWITCH_ZAI_API_KEY)\b/.test(source)) violations.push("names the key env var or its constant");
  // An env index must be a quoted name, so a computed name cannot select the key.
  if (COMPUTED_ENV_ACCESS.test(source)) violations.push("indexes an env object with a computed name");
  for (const [pattern, violation] of ENV_ACCESS_PATTERNS) if (pattern.test(source)) violations.push(violation);
  return violations;
};

// ---------------------------------------------------------------------------
// G1 — no source file reads PROVIDER_IDS at index 0
//
// SOURCE-TEXT GUARD: this assertion checks code structure, not runtime behavior.
// ---------------------------------------------------------------------------

/**
 * `PROVIDER_IDS[0]`, `PROVIDER_IDS.at(0)` and the cast form `(PROVIDER_IDS as T)[0]`.
 * Whitespace is allowed at each joint, so a reformat can not hide a match.
 */
const FIRST_PROVIDER_ID_READ = /\bPROVIDER_IDS(?:\s+as\s+[^)]*\))?\s*(?:\[\s*0\s*\]|\.\s*at\s*\(\s*0\s*\))/;

describe("source-text guards", () => {
  it("G1: no source file assumes the first entry in PROVIDER_IDS is the intended provider", () => {
    const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
    assert.ok(files.includes("models.ts") && files.includes("server.ts"), "The source list must include models.ts and server.ts");
    for (const file of files) {
      assert.ok(
        !FIRST_PROVIDER_ID_READ.test(readSrc(file)),
        `src/${file} reads PROVIDER_IDS at index 0 — the declaring provider must always be in hand (see KNOWLEDGE.md anti-patterns)`,
      );
    }
  });

  it("G1: the first-entry pattern catches each form of the read", () => {
    for (const read of ["PROVIDER_IDS[0]", "PROVIDER_IDS [ 0 ]", "PROVIDER_IDS.at(0)", "(PROVIDER_IDS as readonly string[])[0]"]) {
      assert.ok(FIRST_PROVIDER_ID_READ.test(`const id = ${read};`), `the pattern must catch ${read}`);
    }
    assert.ok(!FIRST_PROVIDER_ID_READ.test("for (const id of PROVIDER_IDS) {}"), "a loop over the ids is not a first-entry read");
  });

  it("keeps direct API key env access in the key reader, including for health", () => {
    const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
    for (const reader of KEY_READERS) assert.ok(files.includes(reader), `The source list must include ${reader}`);
    for (const file of files) {
      const text = readSrc(file);
      assert.doesNotMatch(text, /\bZAI_API_KEY\b/, `src/${file} must not name the provider's default key env`);
      if (KEY_READERS.has(file)) continue;
      assert.deepEqual(keyAccessViolations(text), [], `Use the API key reader for env access in src/${file}`);
    }
  });

  it("catches a computed Together key name or a reference to its name constant", () => {
    const computed = [
      ["a name held in a variable", "const name = TOGETHER_API_KEY_ENV;\nconst raw = process.env[name];"],
      ["a name built from parts", 'const name = ["TOGETHER", "API", "KEY"].join("_");\nconst raw = process.env[name];'],
      ["a name in a template", "const raw = env[`TOGETHER_${part}`];"],
      ["the constant as a computed key", "const raw = deps.env[TOGETHER_API_KEY_ENV];"],
      ["the selected live env", "const raw = options.liveKeyEnv?.[spec.envName];"],
      ["a health env by id", "const raw = keyEnvs[row.id][row.spec.envName];"],
      ["a named health env", "const raw = deps.keyEnvs.together[name];"],
      ["an alias for a health env", "const vars = keyEnvs[id];\nconst raw = vars[name];"],
      ["the constant through Reflect", "const raw = Reflect.get(process.env, TOGETHER_API_KEY_ENV);"],
      ["an import of the name constant", 'import { TOGETHER_API_KEY_ENV } from "./together-auth.js";'],
      ["an env object alias", "const vars = process.env;\nconst raw = vars[name];"],
      ["a typed env object alias", "const vars: NodeJS.ProcessEnv = deps.env;\nconst raw = vars[name];"],
      ["a spread copy of the env object", "const vars = { ...process.env };\nconst raw = vars[name];"],
      ["a renamed env from the process object", "const { env: vars } = process;\nconst raw = vars[name];"],
      ["computed destructuring", "const { [name]: raw } = process.env;"],
      ["a computed name through Reflect", "const raw = Reflect.get(process.env, name);"],
      ["iteration over the env object", "const raw = Object.entries(deps.env).find(([key]) => key.endsWith(suffix));"],
    ] as const;
    for (const [label, source] of computed) {
      assert.notDeepEqual(keyAccessViolations(source), [], `The guard must catch ${label}`);
    }
    const runAction = [
      "  const env = { ...parent };",
      "  for (const name of Object.keys(env)) {",
      "    if (providerKeyEnvNames.has(name.toUpperCase())) Reflect.deleteProperty(env, name);",
      "  }",
      "    const env = childEnvWithoutProviderKeys(process.env);",
      '    const home = process.env["HOME"] ?? process.env.HOME;',
      '    env["ANTHROPIC_BASE_URL"] = base;',
    ].join("\n");
    assert.deepEqual(keyAccessViolations(runAction), []);
    assert.deepEqual(keyAccessViolations("apiKeyEnvPresence(keyEnvs[row.id], row.spec)"), []);
  });

  it("requires the fake marker on every Together key fixture", () => {
    const path = join(SRC_DIR, "../test/fixtures/together/keys.json");
    const fixtures: unknown = JSON.parse(readFileSync(path, "utf8"));
    assert.ok(typeof fixtures === "object" && fixtures !== null && !Array.isArray(fixtures));
    const values: unknown[] = Object.values(fixtures);
    assert.ok(values.length > 0);
    for (const value of values) {
      assert.ok(typeof value === "string" && value.startsWith("FAKE-TOGETHER-KEY-"), "Use marked Together key fixtures");
    }
  });
});

// ---------------------------------------------------------------------------
// G2 — check live factory names and child_process imports
//
// SOURCE-TEXT GUARD: only server.ts can define a live<Thing>Deps factory.
// cli.ts and run-action.ts can call it. Only the named files can import child_process.
// Only server.ts names the Kimi file store maker outside its module.
// This check does not find every function that opens a real store.
// ---------------------------------------------------------------------------

const LIVE_FACTORY_HOME = "server.ts";
const LIVE_FACTORY_CALLERS: ReadonlySet<string> = new Set(["cli.ts", "run-action.ts"]);
/** A live factory name: live<Thing>Deps. */
const LIVE_FACTORY_NAME = /\blive[A-Z][\w$]*Deps\b/;
/** A declaration, a rename by `as`, an assignment, a property key or a method of that name. */
const LIVE_FACTORY_DEFINITION =
  /(?:\b(?:function\s*\*?|const|let|var|class)\s+|\bas\s+)live[A-Z][\w$]*Deps\b|\blive[A-Z][\w$]*Deps\s*(?:[:=](?!=)|\([^)]*\)\s*(?::[^{;]*)?\{)/;
/** The files that may load node:child_process, each with its reason. */
const CHILD_PROCESS_FILES: ReadonlyMap<string, string> = new Map([
  ["server.ts", "the live deps factories build the program runners"],
  ["run-action.ts", "run-action starts the client command that the user names"],
  ["relay-exec.ts", "starts the detached relay and runs launchctl"],
  ["cursor-program-block.ts", "replaces each start function in the SDK host"],
]);
const CHILD_PROCESS_MODULE = /(["'`])(?:node:)?child_process\1/;
/** The Kimi file store module, and the name of its maker. Only the live Kimi factory may name it. */
const KIMI_STORE_MODULE = "kimi-native-store.ts";
const KIMI_STORE_MAKER = /\bcreateKimiNativeStore\b/;

const liveFactoryViolations = (file: string, source: string): string[] => {
  if (file === LIVE_FACTORY_HOME) return [];
  const violations: string[] = [];
  if (CHILD_PROCESS_MODULE.test(source) && !CHILD_PROCESS_FILES.has(file)) violations.push("loads node:child_process");
  for (const line of source.split("\n").map((text) => text.trim())) {
    if (!LIVE_FACTORY_NAME.test(line)) continue;
    if (LIVE_FACTORY_DEFINITION.test(line)) violations.push(`defines a live factory: ${line}`);
    else if (!LIVE_FACTORY_CALLERS.has(file)) violations.push(`uses a live factory: ${line}`);
  }
  return violations;
};

// ---------------------------------------------------------------------------
// G3 — only the CLI-child helper and this guard can name the CLI entry file in test/
//
// SOURCE-TEXT GUARD: this check matches literal command and entry file names.
// It does not detect commands or file names that a test computes.
// ---------------------------------------------------------------------------

const TEST_DIR = join(SRC_DIR, "../test");
const CLI_CHILD_HELPER = "helpers/cli-child.ts";
const CLI_ENTRY_NAMED_BY: ReadonlySet<string> = new Set([CLI_CHILD_HELPER, "unit/source-text-guards.test.ts"]);
const CLI_ENTRY_FILE = /\bcli\.[cm]?[jt]s\b|\bnode_modules\/\.bin\/subswitch\b/;

describe("source-text guards: CLI child processes", () => {
  it("G3: only the helper and this guard name the CLI entry file in test/", () => {
    const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs,sh}", { cwd: TEST_DIR });
    assert.ok([...CLI_ENTRY_NAMED_BY, "integration/cli.test.ts"].every((file) => files.includes(file)),
      "The test file list must include the helper, the guard and the CLI tests");
    assert.match(readFileSync(join(TEST_DIR, CLI_CHILD_HELPER), "utf8"), CLI_ENTRY_FILE);
    for (const file of files) {
      if (CLI_ENTRY_NAMED_BY.has(file)) continue;
      assert.doesNotMatch(readFileSync(join(TEST_DIR, file), "utf8"), CLI_ENTRY_FILE,
        `Start the CLI child in test/${file} through test/${CLI_CHILD_HELPER}`);
    }
  });

  it("G3: the entry pattern catches literal CLI entry names", () => {
    const paths = [
      'join(repoRoot, "src", "cli.ts")',
      'resolve("src/cli.ts")',
      'new URL("../../src/cli.ts", import.meta.url)',
      'join(root, "dist", "cli.js")',
      'resolve("src/cli.js")',
      'join(root, "src",\n  "cli.ts")',
      'join(srcDir, "cli.ts")',
      'node_modules/.bin/subswitch serve',
    ];
    assert.deepEqual(paths.filter((text) => !CLI_ENTRY_FILE.test(text)), [], "The pattern must catch each CLI path");
    assert.doesNotMatch('import { cliChildCommand } from "../helpers/cli-child.js";', CLI_ENTRY_FILE);
  });
});

describe("source-text guards: live deps factories", () => {
  it("G2: only server.ts defines a live factory, and only cli.ts and run-action.ts call one", () => {
    const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
    for (const file of [LIVE_FACTORY_HOME, ...LIVE_FACTORY_CALLERS, "claude-auth.ts", "relay-exec.ts", "relay-service.ts",
      "acp-login.ts",
      "agy-runner.ts", "agy-login.ts", "login.ts"]) {
      assert.ok(files.includes(file), `The source list must include ${file}`);
    }
    assert.ok(/export const liveApiKeyReaderDeps = /.test(readSrc(LIVE_FACTORY_HOME)),
      "server.ts must define the live API key reader deps factory");
    assert.match(readSrc(LIVE_FACTORY_HOME), /export const liveKimiStoreDeps = /);
    assert.match(readSrc(LIVE_FACTORY_HOME), /export const liveDoctorJsonDeps = /);
    for (const file of files) {
      assert.deepEqual(liveFactoryViolations(file, readSrc(file)), [], `Move the live factory to src/${LIVE_FACTORY_HOME}`);
    }
  });

  it("keeps Ollama process calls in the live deps and limits the HTTP paths", () => {
    const files = globSync("ollama-*.ts", { cwd: SRC_DIR });
    assert.ok(files.includes("ollama-http.ts") && files.includes("ollama-runtime.ts"));
    const forbidden = /\/api\/(?:pull|create|copy|push|delete|generate|embed(?:dings)?)\b/;
    for (const file of files) {
      const source = readSrc(file);
      assert.doesNotMatch(source, forbidden, file);
      assert.doesNotMatch(source, CHILD_PROCESS_MODULE, file);
    }
  });

  it("G2: the CLI and run action do not pass provider deps", () => {
    const providerDeps = /\bproviderDeps\b/;
    assert.match('buildDeps(config, logger, { "providerDeps": fakes })', providerDeps);
    assert.doesNotMatch('buildDeps(config, logger, { liveKeyEnv: { HOME: home } })', providerDeps);
    for (const file of LIVE_FACTORY_CALLERS) {
      assert.ok(!providerDeps.test(readSrc(file)), `Do not pass provider deps in src/${file}`);
    }
  });

  it("TP-22: launchd passes only HOME to the live key readers", () => {
    const launchd = /buildDeps\(effectiveConfig, logger, mode === "launchd"\s*\? \{ liveKeyEnv: \{ HOME: home \} \} : \{\}\)/;
    assert.ok(launchd.test(readSrc("cli.ts")), "Pass only HOME to the key readers in launchd mode");
  });

  it("G2: the exec module runs the absolute launchctl path without a shell", () => {
    assert.match(readSrc("relay-service.ts"), /LAUNCHCTL_PATH = "\/bin\/launchctl"/);
    assert.match(readSrc("relay-exec.ts"), /execFile\(LAUNCHCTL_PATH, \[\.\.\.args\], \{[\s\S]*?shell: false/);
  });

  it("G2: only server.ts names the Kimi file store maker outside its own module", () => {
    const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
    assert.ok(files.includes(KIMI_STORE_MODULE), `The source list must include ${KIMI_STORE_MODULE}`);
    assert.match(readSrc(KIMI_STORE_MODULE), KIMI_STORE_MAKER);
    assert.match(readSrc(LIVE_FACTORY_HOME), KIMI_STORE_MAKER);
    for (const file of files) {
      if (file === LIVE_FACTORY_HOME || file === KIMI_STORE_MODULE) continue;
      assert.doesNotMatch(readSrc(file), KIMI_STORE_MAKER, `Make the Kimi file store only in the live factory of src/${LIVE_FACTORY_HOME}`);
    }
    assert.match('import { createKimiNativeStore } from "./kimi-native-store.js";', KIMI_STORE_MAKER);
  });

  it("G2: the guard catches each way to define a live factory or a runner outside server.ts", () => {
    const definitions = [
      "export const liveKimiStoreDeps = () => ({",
      "function liveFooDeps() {",
      "export function* liveFooDeps() {",
      "let liveFooDeps;",
      "export { build as liveFooDeps };",
      "const deps = { liveFooDeps: () => ({}) };",
      "liveFooDeps(): FooDeps {",
      "liveFooDeps = () => ({});",
    ];
    for (const line of definitions) {
      assert.notDeepEqual(liveFactoryViolations("cli.ts", line), [], `The guard must catch: ${line}`);
    }
    const runners = ['import { spawn } from "node:child_process";', "const { execFile } = await import('child_process');"];
    for (const line of runners) {
      assert.deepEqual(liveFactoryViolations("relay-service.ts", line), ["loads node:child_process"]);
      assert.deepEqual(liveFactoryViolations("relay-exec.ts", line), []);
      assert.notDeepEqual(liveFactoryViolations("fixture-renewal.ts", line), [], `The guard must catch: ${line}`);
    }
    assert.notDeepEqual(liveFactoryViolations("doctor.ts", "togetherKeyReader: liveApiKeyReaderDeps().together,"), [],
      "a file that is not a named caller must not call a live factory");
    const calls = [
      'import { liveApiKeyReaderDeps, buildDeps, createProxyServer, listenServer } from "./server.js";',
      "togetherKeyReader: liveApiKeyReaderDeps().together,",
      "const deps = cond === liveFooDeps() ? a : b;",
    ];
    for (const line of calls) assert.deepEqual(liveFactoryViolations("cli.ts", line), [], `A named caller may call: ${line}`);
  });
});

// ---------------------------------------------------------------------------
// G4 — Kimi fixtures stay in Kimi-named test files
//
// SOURCE-TEXT GUARD: shared tests use Claude or Codex fixtures, so the removal of a
// provider can not take a shared test with it. This check finds only the Kimi fixtures
// that carry the FAKE-KIMI marker, in any letter case.
// ---------------------------------------------------------------------------

const KIMI_FIXTURE_MARKER = /FAKE-KIMI/i;
// The transport can be a separate object or follow nested fields in the deps literal.
const fakeZaiDeps = /\btransport["'`]?\s*:\s*["'`]fake["'`]/;

it("TP-32: reserves construction of fake Z.ai deps for tests", () => {
  const srcFiles = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
  const e2eDir = join(SRC_DIR, "../e2e");
  const e2eFiles = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: e2eDir });
  assert.ok(srcFiles.includes("server.ts") && e2eFiles.includes("gates/zai-live-check.ts"));
  const fakeLiteral = /["'`]fake["'`]/;
  for (const file of srcFiles) {
    if (file !== "server.ts") assert.doesNotMatch(readSrc(file), fakeLiteral, `src/${file}`);
  }
  for (const file of e2eFiles) assert.doesNotMatch(readFileSync(join(e2eDir, file), "utf8"), fakeZaiDeps, `e2e/${file}`);
  assert.deepEqual(readSrc("server.ts").split("\n").filter(line => fakeLiteral.test(line)).map(line => line.trim()), [
    '| { readonly transport: "fake"; readonly fetch: typeof fetch; readonly keyEnv: Readonly<Record<string, string>> };',
    'const zaiTransport = (deps: ProviderDeps | undefined) => deps?.zai?.transport === "fake" ? deps.zai.transport : "live";',
  ]);
});

it("TP-32: distinguishes fake Z.ai deps from native transport reports", () => {
  assert.match('providerDeps: { zai: { transport: "fake", fetch, keyEnv } }', fakeZaiDeps);
  assert.match('const deps = { keyEnv: {}, fetch, "transport": "fake" }', fakeZaiDeps);
  assert.doesNotMatch('providerDeps: { zai: { transport: "live", reader } }', fakeZaiDeps);
  assert.doesNotMatch('transport: "local"', fakeZaiDeps);
});

const KIMI_TEST_FILE = /(?:^|\/)kimi-[^/]*\.ts$/;
const THIS_GUARD = "unit/source-text-guards.test.ts";
const RELAY_CHILD_HELPER = "helpers/relay-child.ts";
// Literal arrays only. The runCli wrapper takes the array as its first argument.
const CLI_CHILD_ARRAY = /\b(?:runCli\s*\(|(?:cliChildCommand|runCliChild)\s*\([^,]*,)\s*\[([^\]]*)\](?:\s*\))?/g;
// Help and version exit before command selection. The unknown option fixture fails in parseArgs.
const NON_SERVE_ARGS = /^\s*(["'`])(?:--help|--version|--nope)\1\s*,?\s*$/;
const serveLaunches = (source: string): string[] => [...source.matchAll(CLI_CHILD_ARRAY)]
  .filter(([, args = ""]) => !NON_SERVE_ARGS.test(args) &&
    /^\s*(?:$|["'`]-)|(?:^|,)\s*(["'`])serve\1\s*(?:,|$)/.test(args))
  .map(([call]) => call);

// These exact calls in cli-serve.test.ts fail port validation before bind. Each entry permits one call.
const CLI_PORT_VALIDATION_CALLS = [
  'runCli(["serve", "--port", "abc"])', // Reject a non-numeric port.
  'runCli(["serve", "--port", "abc"])', // Check that the rejection has no ready banner.
  'runCli(["serve", "--port", "99999"])', // Reject a port above 65535.
];
const unexpectedServeLaunches = (file: string, source: string): string[] => {
  const allowed = file === "integration/cli-serve.test.ts" ? [...CLI_PORT_VALIDATION_CALLS] : [];
  return serveLaunches(source).filter((call) => {
    const index = allowed.indexOf(call);
    if (index < 0) return true;
    allowed.splice(index, 1);
    return false;
  });
};
const healthProbe = (source: string): boolean => source.includes("/__subswitch/health") && /\b(?:fetch|get|request)\s*\(/.test(source);
const RELAY_DETACH_SIGNAL = /\.\s*kill\s*\(|\[\s*["'`]kill["'`]\s*\]/;

describe("source-text guards: relay lifecycle", () => {
  it("G7: serve launches use the isolated relay child helper", () => {
    const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: TEST_DIR });
    assert.ok(files.includes(RELAY_CHILD_HELPER));
    assert.deepEqual([...files].sort().flatMap((file) =>
      [RELAY_CHILD_HELPER, THIS_GUARD].includes(file) ? [] :
        unexpectedServeLaunches(file, readFileSync(join(TEST_DIR, file), "utf8")).map((call) => `${file}: ${call}`)), []);
  });

  it("G7 positive control: detects direct serve, empty and flag-first arrays", () => {
    for (const args of ['["serve"]', "['models', 'serve']", "[ ]", '[\n "--port", "42193"]']) {
      for (const name of ["cliChildCommand", "runCliChild"]) {
        const call = `${name}(folders, ${args}`;
        assert.deepEqual(serveLaunches(`${call}, options)`), [call]);
      }
    }
    assert.deepEqual(serveLaunches('runCliChild(folders, ["models", "--json"])'), []);
  });

  for (const args of ['["serve"]', '[]', '["--verbose"]']) {
    it(`G7 positive control: detects runCli(${args})`, () => {
      const call = `runCli(${args})`;
      assert.deepEqual(unexpectedServeLaunches("integration/cli-serve.test.ts", call), [call]);
    });
  }

  it("G8: only the record module probes health for the relay lifecycle", () => {
    const files = globSync("**/relay-*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
    assert.ok(files.includes("relay-record.ts") && files.includes("relay-log.ts"));
    assert.ok(healthProbe(readSrc("relay-record.ts")), "The guard must find the owner probe");
    assert.deepEqual(files.filter((file) => file !== "relay-record.ts" && healthProbe(readSrc(file))), []);
  });

  it("G9: relay detach sends no signal and only relay exec can load child_process", () => {
    assert.match('process.kill(pid, "SIGTERM");', RELAY_DETACH_SIGNAL);
    const exec = readSrc("relay-exec.ts");
    assert.match(exec, CHILD_PROCESS_MODULE);
    assert.match(CHILD_PROCESS_FILES.get("relay-exec.ts") ?? "", /detached relay.*launchctl/);
    assert.deepEqual(liveFactoryViolations("relay-detach.ts", exec), ["loads node:child_process"]);
    assert.deepEqual(liveFactoryViolations("relay-exec.ts", exec), []);
    const files = globSync("**/relay-detach.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
    assert.ok(files.includes("relay-detach.ts"));
    for (const file of files) {
      assert.doesNotMatch(readSrc(file), RELAY_DETACH_SIGNAL, `src/${file} must not send signals`);
    }
  });
});

describe("source-text guards: model redirects", () => {
  it("G10: each provider leg declares a PROVIDER-ISOLATION test", () => {
    const legs = new Set(["agy", "devin", ...PROVIDER_IDS.filter(id => providerState(id, { optedIn: true }).requestable)]);
    for (const id of legs) {
      const file = `integration/${id}-leg.test.ts`;
      assert.ok(/^\s*(?:it|test)\(\s*["'`]PROVIDER-ISOLATION\b/m.test(readFileSync(join(TEST_DIR, file), "utf8")),
        `test/${file} must declare a PROVIDER-ISOLATION test`);
    }
  });

  for (const file of ["model-redirect.ts", "model-fallback.ts", "fallback-plan.ts"]) {
    it(`G11: ${file} names no provider id literal`, () => {
      const source = readSrc(file);
      for (const id of PROVIDER_IDS) {
        for (const quote of ['"', "'", "`"]) {
          assert.ok(!source.includes(`${quote}${id}${quote}`) && !source.includes(`${quote}${id}:`),
            `src/${file} must not name ${id} as a literal`);
        }
      }
    });
  }
});

describe("source-text guards: provider fixtures", () => {
  it("keeps marked Z.ai fixtures in the Z.ai files and marks every fixture key", () => {
    const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs,json,sse}", { cwd: TEST_DIR });
    const marked = files.filter(file => file !== THIS_GUARD && /FAKE-ZAI/i.test(readFileSync(join(TEST_DIR, file), "utf8")));
    assert.ok(marked.includes("integration/zai-leg.test.ts") && marked.includes("fixtures/zai/keys.json"));
    assert.deepEqual(marked.filter(file => !/^(?:fixtures\/zai\/|(?:unit|integration)\/zai-)/.test(file)), []);
    const keys: unknown = JSON.parse(readFileSync(join(TEST_DIR, "fixtures/zai/keys.json"), "utf8"));
    assert.ok(typeof keys === "object" && keys !== null && !Array.isArray(keys));
    const values: unknown[] = Object.values(keys);
    assert.ok(values.length > 0 && values.every(value => typeof value === "string" && value.startsWith("FAKE-ZAI-PLAN-KEY-")));
  });

  it("G4: only Kimi-named test files hold a marked Kimi fixture", () => {
    const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs,json,sse}", { cwd: TEST_DIR });
    const marked = files.filter((file) => file !== THIS_GUARD && KIMI_FIXTURE_MARKER.test(readFileSync(join(TEST_DIR, file), "utf8")));
    assert.ok(marked.includes("integration/kimi-leg.test.ts"), "The marker search must find the Kimi leg fixtures");
    assert.deepEqual(marked.filter((file) => !KIMI_TEST_FILE.test(file)), [], "Move each Kimi fixture to a Kimi-named test file");
  });

  for (const file of ["integration/kimi-leg.test.ts", "unit/kimi-native-auth.test.ts"]) {
    it(`G4 control: accepts ${file}`, () => {
      assert.match(file, KIMI_TEST_FILE);
    });
  }

  for (const file of ["integration/together-leg.test.ts", "helpers/server-deps.ts", "unit/akimi-x.test.ts", "kimi/shared.test.ts"]) {
    it(`G4 control: refuses ${file}`, () => {
      assert.doesNotMatch(file, KIMI_TEST_FILE);
    });
  }
});

const CURSOR_TEST_FILE = /(?:^|\/)cursor-[^/]*\.(?:ts|mjs)$/;
const CURSOR_FIXTURE_MARKER = /FAKE-CURSOR/i;
const misplacedCursorFixture = (file: string, source: string): boolean =>
  file !== THIS_GUARD && !CURSOR_TEST_FILE.test(file) && CURSOR_FIXTURE_MARKER.test(source);

const MODULE_LITERAL_IMPORT = /\b(?:from\s*|import\s*|(?:import|require|getBuiltinModule)\s*\(\s*)(["'`])([^"'`]+)\1/g;
const SHARED_CLI_FILES = ["cli-binary.ts", "cli-process.ts"];
const PROVIDER_SOURCE = /(?:^|\/)(?:cursor|agy|devin)-[^/]+$/;
const MODULE_REEXPORT = /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s+from\s*(["'])([^"']+)\1/g;
const LOCAL_EXPORT = /^\s*export\s+(?:type\s+)?\{[^}]*\}\s*;?\s*$/gm;
const STATIC_IMPORT = /^\s*import\s+(?:[^;"'`]*?\s+from\s*)?(["'])[^"']+\1\s*;?\s*$/gm;

const sharedSourceFiles = (files: readonly string[]): string[] => {
  for (const file of SHARED_CLI_FILES) assert.ok(files.includes(file), `Check the shared file ${file}`);
  return files.filter((file) => /^acp-[^/]+\.ts$/.test(file) || SHARED_CLI_FILES.includes(file));
};

const localModules = (file: string, source: string, pattern = MODULE_LITERAL_IMPORT): string[] =>
  [...source.matchAll(pattern)].flatMap(([, , specifier = ""]) => specifier.startsWith(".")
    ? [join(dirname(file), specifier.replace(/\.js$/, ".ts"))] : []);

const sharedImportViolations = (file: string, read: (name: string) => string): string[] =>
  localModules(file, read(file)).flatMap((dependency) => {
    if (PROVIDER_SOURCE.test(dependency)) return [dependency];
    const source = read(dependency);
    const onlyImportsAndExports = source.replace(STATIC_IMPORT, "").replace(LOCAL_EXPORT, "").trim() === "";
    const forwarded = localModules(dependency, source, onlyImportsAndExports ? MODULE_LITERAL_IMPORT : MODULE_REEXPORT);
    return forwarded.filter((name) => PROVIDER_SOURCE.test(name)).map((name) => `${dependency} -> ${name}`);
  });

it("shared ACP and CLI source do not load provider modules", () => {
  const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
  const sources = new Set(files);
  for (const file of sharedSourceFiles(files)) {
    assert.deepEqual(sharedImportViolations(file, (name) => sources.has(name) ? readSrc(name) : ""), [], file);
  }
});

it("shared source control catches static, dynamic, type and re-export loads", () => {
  for (const sample of ['import { x } from "./agy-x.js";', 'import "./agy-x.js";', 'import type { X } from "./agy-x.js";',
    'const x = await import(`./agy-x.js`);', 'type X = typeof import("./agy-x.js");', 'export * from "./agy-x.js";',
    'export type { X } from "./agy-x.js";', 'export * as provider from "./agy-x.js";']) {
    assert.deepEqual(sharedImportViolations("acp-sample.ts", () => sample), ["agy-x.ts"], sample);
  }
  assert.deepEqual(sharedImportViolations("cli-binary.ts", () => 'import { x } from "node:path";'), []);
});

it("shared source control catches a Devin module import", () => {
  const sample = 'import { x } from "./devin-x.js";';
  assert.deepEqual(sharedImportViolations("cli-binary.ts", () => sample), ["devin-x.ts"]);
});

it("shared source control catches a provider module behind a neutral export", () => {
  for (const entry of ['import { X } from "./pass.js";', 'export { X } from "./pass.js";']) {
    for (const pass of ['export * from "./nested/../cursor-x.js";', 'export type { X } from "./cursor-x.js";',
      'import { X } from "./cursor-x.js";\nexport { X };']) {
      assert.deepEqual(sharedImportViolations("acp-sample.ts", (name) => name === "pass.ts" ? pass : entry),
        ["pass.ts -> cursor-x.ts"], pass);
    }
  }
});

it("shared source control requires both CLI files and leaves other CLI source out", () => {
  assert.deepEqual(sharedSourceFiles(["cli-binary.ts", "cli-process.ts", "cli-report.ts", "acp-next.ts"]),
    ["cli-binary.ts", "cli-process.ts", "acp-next.ts"]);
  for (const missing of SHARED_CLI_FILES) {
    assert.throws(() => sharedSourceFiles(SHARED_CLI_FILES.filter((file) => file !== missing)), { message: `Check the shared file ${missing}` });
  }
});

const ACP_PROVIDER_NAME = /devin|cursor|antigravity|agy|gemini|grok|ollama/i;

it("shared ACP source names no provider", () => {
  const files = globSync("acp-*.ts", { cwd: SRC_DIR });
  assert.ok(files.includes("acp-profile.ts"), "The source list must include acp-profile.ts");
  for (const file of files) {
    assert.equal(ACP_PROVIDER_NAME.exec(readSrc(file))?.[0], undefined, `src/${file} must not name a provider`);
  }
});

it("shared ACP source control catches provider names in identifiers, comments and strings", () => {
  for (const name of ["devin", "cursor", "antigravity", "agy", "gemini", "grok", "ollama"]) {
    for (const spelling of [name, name.toUpperCase()]) {
      assert.match(`const build${spelling}Leg = sample;`, ACP_PROVIDER_NAME);
      assert.match(`// ${spelling} profile`, ACP_PROVIDER_NAME);
      assert.match(`const name = "${spelling}";`, ACP_PROVIDER_NAME);
    }
  }
  assert.doesNotMatch('const name = "sample";', ACP_PROVIDER_NAME);
});

/** Flags that make a CLI skip its own checks. No route may use one. */
const FORBIDDEN_CLI_FLAG = /--(?:force|yolo|approve-mcps)\b/;

it("source names no flag that makes a CLI skip its checks", () => {
  for (const file of globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR })) assert.doesNotMatch(readSrc(file), FORBIDDEN_CLI_FLAG, file);
});

it("CLI flag control catches each forbidden flag", () => {
  for (const flag of ["--force", "--yolo", "--approve-mcps"]) assert.match(`args.push(${JSON.stringify(flag)})`, FORBIDDEN_CLI_FLAG);
  assert.doesNotMatch('args.push("--forced")', FORBIDDEN_CLI_FLAG);
});

const FORBIDDEN_DEVIN_FLAG = /--(?:permission-mode|cloud|refusal-fallback|export|agent-type|respect-workspace-trust)(?![\w-])/;
const FORBIDDEN_DEVIN_MODE = /(["'`])(?:dangerous|bypass|autonomous|accept-edits|yolo)\1/;
const START_MODE_DECLARATION = /^export const DEVIN_START_MODE = "accept-edits";$/m;
const START_MODE_IMPORT = /^import \{ DEVIN_START_MODE \} from "\.\/devin-contract\.js";$/m;
const START_MODE_CHECK = /^const isStartMode = \(current: unknown\): boolean => current === DEVIN_START_MODE;$/m;
const ALWAYS_PERMISSION = /(["'`])(?:allow_always|reject_always)\1/;
const ALLOW_ONCE = /(["'`])allow_once\1/;
const DEVIN_RUNNER_MAKER = /\bcreateDevinRunner\b/;
const DEVIN_FIXTURE_MARKER = new RegExp(["FAKE", "DEVIN"].join("-"), "i");

const devinSourceViolations = (file: string, source: string): string[] => {
  const violations: string[] = [];
  const modes = file === "devin-contract.ts" ? source.replace(START_MODE_DECLARATION, "") : source;
  const references = file === "devin-profile.ts" ? modes.replace(START_MODE_IMPORT, "").replace(START_MODE_CHECK, "") : modes;
  if (FORBIDDEN_DEVIN_FLAG.test(source) || FORBIDDEN_DEVIN_MODE.test(modes)
    || /accept-edits|\bDEVIN_START_MODE\b|session\/set_mode\b/.test(references)) violations.push("names an excluded Devin option");
  if (ALWAYS_PERMISSION.test(source) || (file !== "acp-client.ts" && ALLOW_ONCE.test(source))) {
    violations.push("names an excluded ACP permission");
  }
  if (file !== LIVE_FACTORY_HOME && file !== "devin-runner.ts" && DEVIN_RUNNER_MAKER.test(source)) {
    violations.push("names the Devin runner factory outside its two files");
  }
  return violations;
};

const misplacedDevinFixture = (file: string, source: string): boolean =>
  !(file.startsWith("test/") && /devin/i.test(basename(file))) && DEVIN_FIXTURE_MARKER.test(source);

describe("source-text guards: Devin route", () => {
  it("keeps excluded Devin controls out of source", () => {
    for (const file of globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR })) {
      assert.deepEqual(devinSourceViolations(file, readSrc(file)), [], file);
    }
  });

  it("keeps marked Devin fixtures out of other files", () => {
    const files = globSync("{src,test,e2e}/**/*.{ts,mts,cts,js,mjs,cjs,json,sse}", { cwd: REPO_DIR });
    assert.deepEqual(files.filter((file) => misplacedDevinFixture(file, readRepo(file))), []);
  });
  it("catches each excluded Devin flag and mode in source", () => {
    for (const flag of ["--permission-mode", "--cloud", "--refusal-fallback", "--export", "--agent-type",
      "--respect-workspace-trust", "--force-manual-token-flow"]) {
      for (const value of [flag, `${flag}=sample`]) {
        const source = JSON.stringify(value);
        assert.ok(FORBIDDEN_CLI_FLAG.test(source) || devinSourceViolations("server.ts", source).length > 0, value);
      }
    }
    for (const mode of ["dangerous", "bypass", "autonomous", "accept-edits", "yolo"]) {
      for (const quote of ['"', "'", "`"]) {
        assert.notDeepEqual(devinSourceViolations("server.ts", `${quote}${mode}${quote}`), [], mode);
      }
    }
    assert.deepEqual(devinSourceViolations("devin-runner.ts", '["--config", "file", "--sandbox", "acp"]'), []);
  });

  it("permits one start mode declaration and only a read-side comparison", () => {
    const declaration = 'export const DEVIN_START_MODE = "accept-edits";';
    const profile = 'import { DEVIN_START_MODE } from "./devin-contract.js";\n'
      + 'const isStartMode = (current: unknown): boolean => current === DEVIN_START_MODE;';
    assert.deepEqual(devinSourceViolations("devin-contract.ts", declaration), []);
    assert.deepEqual(devinSourceViolations("devin-profile.ts", profile), []);
    for (const [file, source] of [
      ["devin-profile.ts", declaration], ["other.ts", declaration], ["nested/devin-contract.ts", declaration],
      ["devin-contract.ts", `${declaration}\n${declaration}`],
      ["devin-contract.ts", declaration.replace("DEVIN_START_MODE", "OTHER_MODE")],
      ["devin-contract.ts", declaration.replaceAll('"', "'")],
      ["devin-contract.ts", `${declaration}\n// accept-edits`],
      ["other.ts", profile], ["devin-profile.ts", `${profile}\nsend({ mode: DEVIN_START_MODE });`],
      ["devin-profile.ts", 'send({ method: "session/set_mode" });'],
    ] as const) assert.notDeepEqual(devinSourceViolations(file, source), [], `${file}: ${source}`);
  });

  it("limits source permissions to single-use options in the ACP client", () => {
    for (const quote of ['"', "'", "`"]) {
      for (const kind of ["allow_always", "reject_always"]) {
        for (const file of ["server.ts", "acp-client.ts"]) {
          assert.notDeepEqual(devinSourceViolations(file, `${quote}${kind}${quote}`), [], `${file}: ${kind}`);
        }
      }
      assert.notDeepEqual(devinSourceViolations("nested/acp-client.ts", `${quote}allow_once${quote}`), []);
      assert.deepEqual(devinSourceViolations("acp-client.ts", `${quote}allow_once${quote}`), []);
      assert.deepEqual(devinSourceViolations("acp-client.ts", `${quote}reject_once${quote}`), []);
    }
  });

  it("keeps process loads out of ACP and Devin source", () => {
    for (const file of ["nested/devin-runner.mts", "acp-client.ts"]) {
      for (const sample of ['import { spawn } from "node:child_process";', "const cp = await import('child_process');",
        'const cp = require("node:child_process");', 'export { spawn } from "node:child_process";',
        'process.getBuiltinModule(`node:child_process`);']) {
        assert.deepEqual(liveFactoryViolations(file, sample), ["loads node:child_process"], `${file}: ${sample}`);
      }
    }
  });

  it("permits the Devin runner factory name only in its module and server.ts", () => {
    const call = "const runner = createDevinRunner(path, io);";
    assert.notDeepEqual(devinSourceViolations("cli.ts", call), []);
    assert.deepEqual(devinSourceViolations("server.ts", call), []);
    assert.deepEqual(devinSourceViolations("devin-runner.ts", "export const createDevinRunner = () => runner;"), []);
  });

  it("catches excluded ACP session methods", () => {
    for (const method of ["session/load", "session/resume", "session/list"]) {
      for (const quote of ['"', "'", "`"]) assert.match(`${quote}${method}${quote}`, FORBIDDEN_AGY_METHOD);
    }
  });

  it("Devin login names no Devin settings or sign-in paths", () => {
    const privatePath = /credentials\.toml|["'`/]\.devin(?=["'`/])|devin\//i;
    assert.equal(privatePath.test(readSrc("devin-login.ts")), false);
    for (const sample of ['"credentials.toml"', '".devin"', '"devin/config.json"']) assert.match(sample, privatePath);
  });

  it("keeps marked Devin fixtures in Devin-named test files", () => {
    const marker = ["FAKE", "DEVIN"].join("-");
    assert.equal(misplacedDevinFixture("test/devin/shared.ts", marker), true);
    assert.equal(misplacedDevinFixture("src/devin-runner.ts", marker), true);
    assert.equal(misplacedDevinFixture("test/fixtures/fixture-devin.json", marker.toLowerCase()), false);
  });
});

const CURSOR_PROGRAM_BLOCK = "cursor-program-block.ts";
const cursorSourceViolations = (file: string, source: string): string[] => {
  const violations: string[] = [];
  if (file !== CURSOR_PROGRAM_BLOCK && /(?:^|\/)cursor-[^/]*\.[cm]?[jt]s$/.test(file) && CHILD_PROCESS_MODULE.test(source)) {
    violations.push("loads node:child_process");
  }
  return violations;
};
const liveCheckHasOverride = (source: string): boolean => CLIENT_VARIABLE.test(source);

it("G4: only Cursor-named test files hold marked Cursor fixtures", () => {
  const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs,json,sse}", { cwd: TEST_DIR });
  assert.match(readFileSync(join(TEST_DIR, "fixtures/cursor-sdk-events.ts"), "utf8"), CURSOR_FIXTURE_MARKER);
  assert.deepEqual(files.filter((file) => misplacedCursorFixture(file, readFileSync(join(TEST_DIR, file), "utf8"))), []);
});

it("no Cursor module loads node:child_process", () => {
  const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
  for (const file of ["cursor-host.ts", "cursor-sdk-host.ts", "cursor-sdk-run.ts"]) assert.ok(files.includes(file), file);
  assert.match(readSrc(CURSOR_PROGRAM_BLOCK), CHILD_PROCESS_MODULE);
  for (const file of files) assert.deepEqual(cursorSourceViolations(file, readSrc(file)), [], file);
});

it("G4 control: catches a marked Cursor fixture in a shared file", () => {
  assert.equal(misplacedCursorFixture("integration/shared.test.ts", "// fake-cursor fixture"), true);
  assert.equal(misplacedCursorFixture("cursor/shared.test.ts", "FAKE-CURSOR"), true);
  assert.equal(misplacedCursorFixture("fixtures/cursor-sdk-events.ts", "// FAKE-CURSOR"), false);
});

it("Cursor source control catches child_process loads", () => {
  for (const sample of ['import { spawn } from "node:child_process";', "const child = await import('child_process');",
    'const child = require("node:child_process");', 'export { spawn } from "node:child_process";',
    'process.getBuiltinModule("node:child_process");']) {
    assert.deepEqual(cursorSourceViolations("cursor-host.ts", sample), ["loads node:child_process"], sample);
  }
});

const CURSOR_SDK_LOADER = "cursor-sdk-loader.ts";
const CURSOR_SDK_ERRORS_FILE = "cursor-sdk-errors.ts";
const CURSOR_FILE = /^cursor-[^/]*\.ts$/;
const CURSOR_SDK_PACKAGE = /(["'`])@cursor\/sdk(?:\/[^"'`]*)?\1/;
const ERROR_TEXT = /\.(?:message|stack|cause)\b|\[\s*["'`](?:message|stack|cause)["'`]\s*\]|(?:\bString\(|\$\{)\s*(?:e|err|error|fault|reason)\s*[)}]|\b(?:e|err|error|fault|reason)\.toString\(|\{[^}]*\bmessage\b[^}]*\}\s*=/;
const FORBIDDEN_SDK_OPTION = /\b(?:force|systemPrompt|CURSOR_HOST_APP_NAME)\b/;
/** The hosts of the provider. Only the SDK calls them. */
const PROVIDER_HOST = /\b(?:cursor\.(?:sh|com)|(?:grok|x)\.(?:com|ai))\b/i;
/** Two fixed texts that name a host: the service of a stored key, which is only compared, and the source of the billing data. */
const HOST_TEXTS: Readonly<Record<string, string>> = {
  "cursor-sdk-sign-in.ts": 'const KEY_BACKEND = "https://api2.cursor.sh";',
  "cursor-models.ts": "url: `https://docs.grok.com/build/agents-window/models/${slug}`",
};
const NETWORK_CALL = /\b(?:fetch|WebSocket|EventSource|XMLHttpRequest)\b|(["'`])(?:node:)?(?:https?|http2|tls|dgram|dns(?:\/promises)?|undici)\1/;
const TYPE_IMPORT = /^import type [^;]*;$/gm;
/** The program, the sign-in stores and the config names of the Cursor CLI. The SDK route uses none of them. */
const CURSOR_CLI_NAME = /cursor-agent|agent login|cursor-(?:access|refresh)-token|cursor-user\b|cli-config\.json|CURSOR_CONFIG_DIR|\.?\bcursor(?:\/|["'`]\s*,\s*["'`])(?:auth|mcp|cli)\.json/;
const START_ARGUMENT = /\bspawn(?:Sync)?\(\s*([^,)]*)/g;
/** The file name of the SDK host, and the start of a Node child with that entry. */
const SDK_HOST_START = /cursor-sdk-host\.[jt]s|\(\s*process\.execPath\s*,\s*\[\s*hostEntry\b/g;

const cursorSdkViolations = (file: string, source: string): string[] => {
  const violations: string[] = [];
  if (file !== CURSOR_SDK_LOADER && CURSOR_SDK_PACKAGE.test(source)) violations.push("names the SDK package outside the loader");
  if (file !== LIVE_FACTORY_HOME && source.match(SDK_HOST_START) !== null) violations.push("starts the SDK host outside server.ts");
  if (PROVIDER_HOST.test(source.replace(HOST_TEXTS[file] ?? "", ""))) violations.push("names a host of the provider");
  if (CURSOR_CLI_NAME.test(source)) violations.push("names the Cursor CLI or its stores");
  if (!CURSOR_FILE.test(file)) return violations;
  if (NETWORK_CALL.test(source.replace(TYPE_IMPORT, ""))) violations.push("makes a network call of its own");
  const errorText = source.split("\n").filter((line) => ERROR_TEXT.test(line)).length;
  if (errorText > (file === CURSOR_SDK_ERRORS_FILE ? 1 : 0)) violations.push("reads SDK error text outside the refusal check");
  if (FORBIDDEN_SDK_OPTION.test(source)) violations.push("uses a forbidden SDK option");
  if (file === CURSOR_PROGRAM_BLOCK && [...source.matchAll(START_ARGUMENT)].some(([, path]) => path !== "NO_PROGRAM")) {
    violations.push("starts a path that the caller gives");
  }
  return violations;
};

it("AC-28: the SDK host source keeps its rules", () => {
  const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
  for (const file of ["cursor-sdk-host.ts", "cursor-sdk-run.ts", "cursor-sdk-chats.ts", "cursor-host.ts", "cursor-host-connection.ts", CURSOR_SDK_LOADER, CURSOR_SDK_ERRORS_FILE, CURSOR_PROGRAM_BLOCK]) {
    assert.ok(files.includes(file) && CURSOR_FILE.test(file), file);
  }
  for (const [file, text] of Object.entries(HOST_TEXTS)) assert.equal(readSrc(file).split(text).length, 2, file);
  assert.match(readSrc(CURSOR_SDK_LOADER), CURSOR_SDK_PACKAGE);
  assert.match(readSrc(CURSOR_SDK_ERRORS_FILE), ERROR_TEXT);
  assert.equal([...readSrc(CURSOR_PROGRAM_BLOCK).matchAll(START_ARGUMENT)].length, 2);
  for (const file of files) assert.deepEqual(cursorSdkViolations(file, readSrc(file)), [], file);
});

it("AC-28: server.ts starts the SDK host in one place, with no Node option and only the channel", () => {
  const server = readSrc(LIVE_FACTORY_HOME);
  assert.equal(server.match(SDK_HOST_START)?.length, 2);
  assert.match(server, /=> spawn\(process\.execPath, \[hostEntry\], \{\n    cwd: folders\.cwd, env: cursorHostEnv\(env, folders, modelCatalog\), shell: false, stdio: \["ignore", "ignore", "ignore", "pipe"\],\n  \}\)/);
});

it("AC-28 control: catches a start of the SDK host outside server.ts", () => {
  for (const sample of ['const entry = new URL("./cursor-sdk-host.js", import.meta.url);', 'import "./cursor-sdk-host.js";',
    "spawn(process.execPath, [hostEntry], options);", "fork(process.execPath, [ hostEntry, port ]);"]) {
    for (const file of ["cursor-host.ts", "cli.ts", "cursor-login.ts"]) {
      assert.deepEqual(cursorSdkViolations(file, sample), ["starts the SDK host outside server.ts"], sample);
    }
    assert.deepEqual(cursorSdkViolations(LIVE_FACTORY_HOME, sample), []);
  }
});

it("AC-28 control: catches an SDK load outside the loader", () => {
  for (const sample of ['import { Agent } from "@cursor/sdk";', "const sdk = await import('@cursor/sdk/sqlite');", 'require("@cursor/sdk/agent");']) {
    for (const file of ["cursor-sdk-host.ts", "server.ts"]) assert.deepEqual(cursorSdkViolations(file, sample), ["names the SDK package outside the loader"]);
  }
});

it("AC-28 control: catches SDK error text outside the one check", () => {
  const samples = ["write(error.message);", 'log(error["message"]);', "const { message } = error;", "log(String(error));", "log(`${fault}`);", "log(reason.toString());", "log(error.stack);", "throw error.cause;"];
  for (const sample of samples) assert.deepEqual(cursorSdkViolations("cursor-sdk-run.ts", sample), ["reads SDK error text outside the refusal check"], sample);
  assert.deepEqual(cursorSdkViolations(CURSOR_SDK_ERRORS_FILE, "a.message;"), []);
  assert.notDeepEqual(cursorSdkViolations(CURSOR_SDK_ERRORS_FILE, "a.message;\nb.message;"), []);
});

it("AC-28 control: catches a host name of the provider in each source file", () => {
  for (const sample of ['const url = "https://api2.cursor.sh";', "// see cursor.com/docs", 'host: "API.X.AI"', "`https://docs.grok.com/${slug}`"]) {
    for (const file of ["cursor-session.ts", "server.ts"]) assert.deepEqual(cursorSdkViolations(file, sample), ["names a host of the provider"], sample);
  }
  for (const [file, text] of Object.entries(HOST_TEXTS)) {
    assert.deepEqual(cursorSdkViolations(file, text), [], file);
    assert.deepEqual(cursorSdkViolations(file, `${text}\n${text}`), ["names a host of the provider"], file);
    assert.deepEqual(cursorSdkViolations("cursor-leg.ts", text), ["names a host of the provider"], file);
  }
});

it("AC-28 control: catches a network call of a Cursor module", () => {
  for (const sample of ["await fetch(url);", "globalThis.fetch(url);", "new WebSocket(url);", 'import { request } from "node:https";',
    'import { request } from "http";', "const tls = await import('node:tls');", 'import { lookup } from "node:dns/promises";', 'require("undici");']) {
    for (const file of ["cursor-session.ts", "cursor-sdk-run.ts"]) {
      assert.deepEqual(cursorSdkViolations(file, sample), ["makes a network call of its own"], sample);
    }
  }
  assert.deepEqual(cursorSdkViolations("cursor-leg.ts", 'import type { ServerResponse } from "node:http";'), []);
});

it("AC-28 control: catches a name of the Cursor CLI or its stores in each source file", () => {
  for (const sample of ['["agent", "cursor-agent"]', "Run `agent login`.", 'service: "cursor-access-token"', 'service: "cursor-refresh-token"',
    'account: "cursor-user"', 'join(home, ".cursor", "cli-config.json")', 'join(home, ".cursor", "auth.json")', '"~/.config/cursor/auth.json"',
    'join(cwd, ".cursor", "mcp.json")', "env.CURSOR_CONFIG_DIR"]) {
    for (const file of ["cursor-auth.ts", "doctor-json.ts"]) {
      assert.deepEqual(cursorSdkViolations(file, sample), ["names the Cursor CLI or its stores"], sample);
    }
  }
  assert.deepEqual(cursorSdkViolations("cursor-auth.ts", 'join(home, ".cursor", "sdk", "auth.json")'), []);
});

it("AC-28 control: catches the forbidden SDK options and a program path of a caller", () => {
  for (const sample of ["local: { force: true }", 'systemPrompt: { append: "x" }', 'env.CURSOR_HOST_APP_NAME = "x";']) {
    for (const file of ["cursor-sdk-chats.ts", "cursor-session.ts"]) assert.deepEqual(cursorSdkViolations(file, sample), ["uses a forbidden SDK option"], sample);
  }
  for (const sample of ["spawn(file, [], FIXED)", "spawnSync(...args)", "spawn(NO_PROGRAM, []); spawn(command, [])"]) {
    assert.deepEqual(cursorSdkViolations(CURSOR_PROGRAM_BLOCK, sample), ["starts a path that the caller gives"], sample);
  }
  assert.deepEqual(cursorSourceViolations("cursor-sdk-run.ts", 'import { spawn } from "node:child_process";'), ["loads node:child_process"]);
});

/** Each src file that a program loads from its entry file. Type-only imports load nothing. */
const loadedSourceFiles = (entry: string, read: (file: string) => string = readSrc): string[] => {
  const loaded = new Set([entry]);
  // A Set iterator also visits the files that this loop adds. Each file is added once.
  for (const file of loaded) {
    const source = read(file).replace(/^(?:import|export)\s+type\s[^;="']*\bfrom\s*(["'])[^"']+\1/gm, "");
    for (const [, , name = ""] of source.matchAll(MODULE_LITERAL_IMPORT)) {
      if (name.startsWith(".")) loaded.add(join(dirname(file), name).replace(/\.js$/, ".ts"));
      else assert.ok(isBuiltin(name), `${file} loads the package ${name}`);
    }
  }
  return [...loaded].sort();
};

// The probe deadline includes the start of the reader worker, so the worker must load few files.
it("the doctor file reader worker loads only the bounded file read", () => {
  assert.deepEqual(loadedSourceFiles("doctor-file-read.ts"), ["bounded-file.ts", "doctor-file-read.ts", "result.ts"]);
});

it("worker load control catches direct, indirect and package loads but not type imports", () => {
  const files: Readonly<Record<string, string>> = { "leaf.ts": "", "config.ts": "", "middle.ts": 'export { x } from "./config.js";' };
  const loads = (source: string) => loadedSourceFiles("entry.ts", (file) => file === "entry.ts" ? source : files[file] ?? assert.fail(file));
  for (const sample of ['import { x } from "./config.js";', 'import {\n  x,\n} from "./config.js";', 'const x = await import("./config.js");',
    'import { x } from "./middle.js";', 'import "./config.js";', 'import { type X, y } from "./config.js";',
    'import type { X } from "./leaf.js"\nimport { y } from "./config.js"']) {
    assert.ok(loads(sample).includes("config.ts"), sample);
  }
  assert.deepEqual(loads('import type {\n  X,\n} from "./config.js";\nimport { y } from "./leaf.js";'), ["entry.ts", "leaf.ts"]);
  assert.throws(() => loads('import { z } from "zod";'), /entry\.ts loads the package zod/);
});

const AGY_RUNNER_FILE = "agy-runner.ts";
const AGY_RUNNER_MAKER = /\bcreateAgyRunner\b/;
const AGY_HOOK_ENTRY = "agy-deny-hook.ts";
const AGY_TEST_FILE = /(?:^|\/)agy-[^/]*\.ts$/;
const AGY_FIXTURE_MARKER = /FAKE-AGY/i;
const FORBIDDEN_AGY_FLAG = /(?<![\w-])--?(?:cloud[-_]code[-_]endpoint|override[-_]user[-_]agent[-_]name|dangerously[-_]skip[-_]permissions|use[-_]stubby[-_]auth)(?![\w-])/i;
const FORBIDDEN_AGY_METHOD = /(["'`])(?:authenticate|session\/(?:set_mode|set_config_option|load|resume|list))\1/;
const AGY_LOGIN_PRIVATE_TEXT = /keychain|["'`](?:\/usr\/bin\/)?security(?=["'`\s])|(?:["'`/])\.(?:agy|antigravity|gemini)(?=["'`/])|\b(?:settings|auth|credentials)\.json\b/i;

const nonBuiltinHookImports = (source: string): string[] => [...source.matchAll(MODULE_LITERAL_IMPORT)]
  .map(([, , name]) => name ?? "")
  .filter(name => !isBuiltin(name));

const misplacedAgyFixture = (file: string, source: string): boolean =>
  file !== THIS_GUARD && !AGY_TEST_FILE.test(file) && AGY_FIXTURE_MARKER.test(source);

describe("source-text guards: agy route", () => {
  const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });

  it("G2 control: catches child_process in agy source and shared login", () => {
    for (const file of [
      ...sharedSourceFiles(files).filter((file) => file !== "acp-login.ts"),
      "acp-login.ts",
      AGY_RUNNER_FILE, "agy-login.ts", "login.ts"]) {
      for (const sample of ['import { spawn } from "node:child_process";', "const child = await import('child_process');",
        'const child = require("node:child_process");', 'export { spawn } from "node:child_process";',
        'process.getBuiltinModule(`node:child_process`);']) {
        assert.deepEqual(liveFactoryViolations(file, sample), ["loads node:child_process"], `${file}: ${sample}`);
      }
    }
  });

  it("only server.ts builds an agy runner", () => {
    const runner = readSrc(AGY_RUNNER_FILE);
    assert.ok(/export\s+const\s+createAgyRunner\s*=/.test(runner), "The runner module defines the factory");
    assert.equal(runner.match(/\bcreateAgyRunner\b/g)?.length, 1, "The runner module does not call the factory");
    assert.ok(/\bcreateAgyRunner\s*\(/.test(readSrc(LIVE_FACTORY_HOME)), "server.ts calls the runner factory");
    for (const file of files) {
      if (file === LIVE_FACTORY_HOME || file === AGY_RUNNER_FILE) continue;
      assert.equal(AGY_RUNNER_MAKER.test(readSrc(file)), false, `Build the agy runner in server.ts, not ${file}`);
    }
  });

  it("agy login names no Keychain call or agy settings and sign-in paths", () => {
    for (const file of [
      "acp-login.ts",
      "devin-login.ts",
      "agy-login.ts", "login-config.ts"]) {
      assert.equal(AGY_LOGIN_PRIVATE_TEXT.test(readSrc(file)), false, `Keep agy sign-in access out of ${file}`);
    }
  });

  it("agy login control catches a Keychain name, command and private paths", () => {
    for (const sample of ['const service = AGY_KEYCHAIN_SERVICE;', 'const command = "security";',
      'const command = "/usr/bin/security";', 'join(home, ".antigravity", "settings.json");',
      'join(home, ".agy", "auth.json");', 'const path = "credentials.json";']) {
      assert.match(sample, AGY_LOGIN_PRIVATE_TEXT);
    }
    assert.doesNotMatch('const runner = "agy";', AGY_LOGIN_PRIVATE_TEXT);
  });

  it("source names no forbidden agy flag", () => {
    for (const file of files) assert.equal(FORBIDDEN_AGY_FLAG.test(readSrc(file)), false, `Forbidden agy flag in ${file}`);
  });

  it("source names no forbidden ACP method literal", () => {
    for (const file of files) assert.equal(FORBIDDEN_AGY_METHOD.test(readSrc(file)), false, `Forbidden ACP method in ${file}`);
  });

  it("agy flag control catches each dash, separator, case and value form", () => {
    for (const name of ["cloud_code_endpoint", "override_user_agent_name", "dangerously_skip_permissions", "use_stubby_auth"]) {
      const [first = "", ...parts] = name.split("_");
      const spellings = parts.reduce((prefixes, part) => prefixes.flatMap(prefix => [`${prefix}_${part}`, `${prefix}-${part}`]), [first]);
      for (const spelling of spellings) {
        const mixedCase = spelling.replace(/(^|[_-])[a-z]/g, part => part.toUpperCase());
        for (const variant of [spelling, spelling.toUpperCase(), mixedCase]) {
          for (const dash of ["-", "--"]) {
            for (const value of ["", "=fixture"]) {
              assert.match(JSON.stringify(`${dash}${variant}${value}`), FORBIDDEN_AGY_FLAG);
            }
          }
        }
      }
    }
    assert.doesNotMatch('["acp", "--version", "--use-stubby-auth-example"]', FORBIDDEN_AGY_FLAG);
  });

  it("agy ACP control catches each prohibited method and accepts set_model", () => {
    for (const name of ["authenticate", "session/set_mode", "session/set_config_option"]) {
      for (const quote of ['"', "'", "`"]) assert.match(`${quote}${name}${quote}`, FORBIDDEN_AGY_METHOD);
    }
    assert.doesNotMatch('const method = "session/set_model";', FORBIDDEN_AGY_METHOD);
  });

  it("agy passes only the shared allow-listed env to its child", () => {
    const allowList = readSrc("cli-process.ts").match(/^const ENV_NAME\s*=\s*(.+);$/m)?.[1];
    assert.equal(allowList, "/^(?:HOME|USER|LOGNAME|LANG|LC_[A-Za-z0-9_]*|TMPDIR)$/");
    assert.match(readSrc(AGY_RUNNER_FILE), /\bio\.spawn\([^\n]+,\s*\{\s*cwd\s*,\s*env:\s*cliChildEnv\(io\.env,\s*install\.binaryPath\)\s*\}\s*\)/);
  });

  it("G4: only agy-named test files hold marked agy fixtures", () => {
    const tests = globSync("**/*.{ts,mts,cts,js,mjs,cjs,json,sse}", { cwd: TEST_DIR });
    assert.match(readFileSync(join(TEST_DIR, "integration/agy-leg.test.ts"), "utf8"), AGY_FIXTURE_MARKER);
    assert.deepEqual(tests.filter(file => misplacedAgyFixture(file, readFileSync(join(TEST_DIR, file), "utf8"))), []);
    assert.equal(misplacedAgyFixture("fixtures/shared.ts", 'const marker = "FAKE-AGY";'), true);
  });

  it("the agy deny hook imports only Node built-in modules", () => {
    const source = readSrc(AGY_HOOK_ENTRY);
    assert.match(source, /from\s+["']node:fs["']/);
    assert.deepEqual(nonBuiltinHookImports(source), []);
  });

  it("agy hook control catches relay imports and accepts built-ins", () => {
    for (const sample of ['import { loadConfig } from "./config.js";', 'import "./config.js";',
      'const config = await import(`./config.js`);', 'const config = require("./config.js");', 'export * from "./config.js";']) {
      assert.deepEqual(nonBuiltinHookImports(sample), ["./config.js"], sample);
    }
    assert.deepEqual(nonBuiltinHookImports('import { resolve } from "node:path";'), []);
    assert.deepEqual(nonBuiltinHookImports('import "node:unknown";'), ["node:unknown"]);
  });
});

it("G5 Cursor control catches a Claude Code override", () => {
  assert.equal(liveCheckHasOverride("env.ANTHROPIC_BASE_URL = base;"), true);
});

it("does not use a shell for the API key Keychain read or write", () => {
  const store = readSrc("api-key-store.ts");
  assert.doesNotMatch(store, CHILD_PROCESS_MODULE);
  for (const source of [readSrc("api-key-reader.ts"), store, readSrc("server.ts")]) {
    assert.doesNotMatch(source, /import\s*\{[^}]*\bexec\b[^}]*\}\s*from\s*["']node:child_process["']/);
    assert.doesNotMatch(source, /\bshell\s*:(?!\s*false\s*[,}])/);
  }
});

it("uses the shared lazy masked prompt and does not name a key or network transport in login", () => {
  assert.doesNotMatch(readSrc("login.ts"), /SUBSWITCH_ZAI_API_KEY|\bfetch\s*\(|node:(?:http|https|http2|net|tls)\b/);
  assert.match(readSrc("init.ts"), /const clack = await import\("@clack\/prompts"\);[\s\S]*?password: \(opts\) => withEof\(signal => clack\.password\(/);
  assert.match(readSrc("cli.ts"), /prompts: \(\) => makeClackPrompts\(\{ cancelOnEof: true \}\)/);
});

const namesGemini = (text: string): boolean => /gemini/i.test(text);
const namesCause = (text: string): boolean => /quota|rate[\s_-]*limit/i.test(text);
const sourceNamesGeminiCause = (file: string, source: string): boolean => {
  if (namesGemini(file)) return namesCause(source);
  const namesBoth = (block: string): boolean => namesGemini(block) && namesCause(block);
  // A message can span lines. Keep separate statements apart from the generic HTTP status map.
  return source.split(/;[ \t]*\r?\n|\n\s*\n/).some(namesBoth) ||
    [...source.matchAll(/\/\*[\s\S]*?\*\//g)].some(([comment]) => namesBoth(comment)) ||
    [...source.matchAll(/(?:^[ \t]*\/\/[^\n]*(?:\n|$))+/gm)].some(([comment]) => namesBoth(comment));
};

const docsNameGeminiCause = (text: string): boolean => {
  let geminiLevel: number | undefined;
  for (const section of text.split(/(?=^#{1,6}[ \t]+)/m)) {
    const heading = /^(#{1,6})[ \t]+([^\n]*)/.exec(section);
    const level = heading?.[1]?.length;
    if (level !== undefined) {
      if (geminiLevel !== undefined && level <= geminiLevel) geminiLevel = undefined;
      if (geminiLevel === undefined && namesGemini(heading?.[2] ?? "")) geminiLevel = level;
    }
    if (geminiLevel !== undefined && namesCause(section)) return true;
    if (section.split(/\n\s*\n/).some(block => namesGemini(block) && namesCause(block))) return true;
  }
  return false;
};

const geminiErrorTable = (text: string): boolean => /\b(?:gemini-errors|GEMINI_ERRORS)\b/i.test(text);
const removedGeminiPatterns: ReadonlyArray<readonly [RegExp, string]> = [
  [/antigravity\/cli/i, 'const identity = "antigravity/cli/1.5";'],
  [/\bGEMINI_USER_AGENT\b/, 'const GEMINI_USER_AGENT = "old-identity";'],
  [/\bGEMINI_KEYCHAIN_/, 'const GEMINI_KEYCHAIN_SERVICE = "legacy-service";'],
  [/(?:\b\w*service\s*[:=]|["'`]-s["'`]\s*,)\s*["'`]gemini["'`]/i, 'const item = { service: "gemini" };'],
  [/["'`]antigravity["'`]/i, 'const account = "antigravity";'],
];
const removedGeminiIdentity = (text: string): string[] =>
  removedGeminiPatterns.filter(([pattern]) => pattern.test(text)).map(([pattern]) => pattern.source);

const geminiTermsSentence = (text: string): boolean => text.includes("Google's terms do not allow third-party tools");

describe("source-text guards: removed Gemini route", () => {
  const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });

  it("TP-15: source Gemini text does not name a quota or rate limit cause", () => {
    assert.ok(files.includes("gemini-models.ts"));
    assert.deepEqual(files.filter(file => sourceNamesGeminiCause(file, readSrc(file))), []);
  });

  it("TP-15: current Gemini docs do not name a quota or rate limit cause", () => {
    const docs = ["README.md", "e2e/gates/README.md"];
    assert.deepEqual(docs.filter(file => docsNameGeminiCause(readRepo(file))), []);
  });

  it("TP-15 control: catches cause words in source blocks and Gemini doc sections", () => {
    for (const cause of ["quota", "rate limit", "rate_limit_error", "rate-limit"]) {
      assert.equal(sourceNamesGeminiCause("gemini-old.ts", `const reason = "${cause}";`), true, cause);
      assert.equal(sourceNamesGeminiCause("routing.ts", `/* Gemini\n * ${cause}\n */`), true, cause);
      assert.equal(sourceNamesGeminiCause("routing.ts", `// Gemini\n// ${cause}`), true, cause);
      assert.equal(sourceNamesGeminiCause("routing.ts", `const reason = "Gemini ${cause}";`), true, cause);
      assert.equal(sourceNamesGeminiCause("routing.ts", `const GEMINI_REASON =\n  "${cause}";`), true, cause);
      assert.equal(sourceNamesGeminiCause("routing.ts", `// Gemini;\n// ${cause}\nconst id = 1;`), true, cause);
      assert.equal(docsNameGeminiCause(`## Gemini\n\n### Details\n\nThis was a ${cause}.`), true, cause);
      assert.equal(docsNameGeminiCause(`## Providers\n\nGemini\nreturned a ${cause}.`), true, cause);
    }
    assert.equal(sourceNamesGeminiCause("routing.ts", "const GEMINI_QUOTA_ERROR = 429;"), true);
    assert.equal(docsNameGeminiCause("## Gemini\n\nRemoved.\n\n## Claude\n\nThis was a rate limit."), false);
  });

  it("TP-16: the generic 429 mapping stays and the Gemini error table is absent", () => {
    assert.deepEqual(upstreamStatusToAnthropicError(429), { status: 429, type: "rate_limit_error" });
    assert.equal(sourceNamesGeminiCause("errors.ts", readSrc("errors.ts")), false);
    assert.deepEqual(files.filter(file => geminiErrorTable(file) || geminiErrorTable(readSrc(file))), []);
  });

  it("TP-16 control: catches the old Gemini error table name", () => {
    assert.equal(geminiErrorTable("routing/gemini-errors.ts"), true);
    assert.equal(geminiErrorTable("const GEMINI_ERRORS = {};"), true);
  });

  it("TP-17: source omits the old Gemini identity and Keychain names", () => {
    for (const file of files) assert.deepEqual(removedGeminiIdentity(readSrc(file)), [], file);
  });

  it("TP-17 control: catches each old Gemini identity and Keychain name", () => {
    for (const [pattern, sample] of removedGeminiPatterns) {
      assert.deepEqual(removedGeminiIdentity(sample), [pattern.source], sample);
    }
  });

  it("TP-98: source files and current docs omit the Gemini terms sentence", () => {
    const currentFiles = globSync([
      "{src,e2e,scripts}/**/*.{ts,mts,cts,js,mjs,cjs,sh}",
      "*.md", "{docs,e2e,.github,.devflow/features,.release,.claude}/**/*.md",
    ], { cwd: REPO_DIR });
    assert.ok(currentFiles.includes("src/gemini-models.ts") && currentFiles.includes("README.md"));
    assert.deepEqual(currentFiles.filter(file => {
      const text = readRepo(file);
      const currentText = file === "CHANGELOG.md" ? text.split(/^## \[\d/m, 1)[0] ?? "" : text;
      return geminiTermsSentence(currentText);
    }), []);
  });

  it("TP-98 control: catches the removed Gemini terms sentence", () => {
    assert.equal(geminiTermsSentence("Note: Google's terms do not allow third-party tools to use this sign-in."), true);
  });
});

// G5: only named native children receive a loopback URL and in-memory admission value.
const REPO_DIR = join(SRC_DIR, "..");
const DEVIN_FORMS_CHILD = "e2e/gates/devin-client-forms.ts";
const LIVE_CHECKS = ["e2e/gates/kimi-live-check.ts", "e2e/gates/cursor-live-check.ts",
  "e2e/gates/zai-live-check.ts", "e2e/gates/live-check-shared.ts", "e2e/gates/agy-live-check.ts", "e2e/gates/agy-live-dry.ts",
  "e2e/gates/devin-live-check.ts", "e2e/gates/devin-live-step1.ts", DEVIN_FORMS_CHILD,
  "e2e/gates/devin-live-step2.ts", "e2e/gates/devin-live-step2-facts.ts",
  "e2e/gates/agy-live-mode.ts"];
const LIVE_CHECK_FILES = ["e2e/gates/kimi-live-*", "e2e/gates/cursor-live-*", "e2e/gates/zai-live-*", "e2e/gates/agy-live-*",
  "e2e/gates/devin-live-*", DEVIN_FORMS_CHILD,
  "e2e/gates/live-check-shared.ts"];
const CLIENT_VARIABLE = /\b(?:ANTHROPIC_BASE_URL|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)\b/;
/** An object key, a property or index assignment, or a shell prefix that sets one of these variables. */
const CLIENT_VARIABLE_SET = /\b(?:ANTHROPIC_BASE_URL|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)["'`]?\]?\s*(?::|=(?!=))/;
const readRepo = (name: string): string => readFileSync(join(REPO_DIR, name), "utf8");

it("only the report and run-action gates name the CLI entry outside the test helpers", () => {
  const e2e = join(REPO_DIR, "e2e");
  const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: e2e });
  const uses = files.flatMap(file => Array.from(readFileSync(join(e2e, file), "utf8").matchAll(new RegExp(CLI_ENTRY_FILE.source, "g")), () => file));
  assert.deepEqual(uses.sort(), ["gates/kimi-live-check.ts", "gates/ollama-live-check.ts"]);
});

it("the smoke script is the only shell script that starts the packaged relay", () => {
  const files = globSync("{test,e2e,scripts}/**/*.sh", { cwd: REPO_DIR });
  assert.ok(files.includes("scripts/smoke-tarball.sh"));
  for (const file of files) {
    if (file === "scripts/smoke-tarball.sh") continue;
    assert.doesNotMatch(readRepo(file), /(?:^|[\s/])subswitch\s+(?:serve|restart|service)\b/m, file);
    assert.doesNotMatch(readRepo(file), CLI_ENTRY_FILE, file);
  }
});

it("the package smoke script isolates each serve and checks repair and normal exit", () => {
  const script = readRepo("scripts/smoke-tarball.sh");
  const lines = script.replaceAll("\\\n", "").split("\n");
  const starts = lines.flatMap((line, index) => /"\$\{SUBSWITCH\}" /.test(line) ? [index] : []);
  assert.deepEqual(starts.map((index) => lines[index]).filter((line) => line?.includes(" serve")), [
    '"${SUBSWITCH}" serve &', '"${SUBSWITCH}" serve &', 'CURSOR_API_KEY="${CURSOR_FIXTURE_KEY}" "${SUBSWITCH}" serve &',
  ]);
  assert.doesNotMatch(script, /\bbin\/subswitch"? (?:serve|doctor|models)\b/);
  for (const name of ["HOME", "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "npm_config_cache"]) {
    // One export before the first program gives each program the scratch folder.
    const sets = lines.flatMap((line, index) => new RegExp(`(?:^|\\s)${name}=`).test(line) ? [index] : []);
    assert.equal(sets.length, 1, name);
    assert.match(lines[sets[0] ?? -1] ?? "", new RegExp(`^export (?:.* )?${name}="\\$\\{SCRATCH\\}/[^" ]+"`), name);
    assert.ok((sets[0] ?? Infinity) < (starts[0] ?? -1), name);
  }
  assert.match(script, /^export SUBSWITCH_CONFIG="\$\{WORK\}\/[^" ]+"$/m);
  assert.match(script, /^WORK="\$\{SCRATCH\}\/work"$/m);
  assert.match(script, /^unset CURSOR_API_KEY$/m);
  assert.match(script, /^set -euo pipefail$/m);
  assert.match(script, /local pid="\$\{SERVE_PID\}"[\s\S]*?kill "\$\{pid\}"[\s\S]*?wait "\$\{pid\}"/);
  assert.match(script, /umask 077[\s\S]*?openai_base_url[\s\S]*?"\$\{CODEX_HOME\}\/config\.toml"/);
  assert.match(script, /wait_for_health\n[\s\S]*?subswitch-backup-1[\s\S]*?readFileSync\(copy,[\s\S]*?\/codex\/v1\/responses[\s\S]*?subswitch_codex_client_removed[\s\S]*?\nstop_serve/);
});

const CURSOR_LIVE_CHILD = "e2e/gates/cursor-live-check.ts";
const AGY_LIVE_CHILD = "e2e/gates/agy-live-check.ts";
const CLIENT_CHILD_ENV = /env: \{ PATH: process\.env\["PATH"\], HOME: clientHome, CLAUDE_CONFIG_DIR: clientConfig,\s+\.\.\.claudeClientEnv\(MAX_OUTPUT_TOKENS\), ANTHROPIC_BASE_URL: `http:\/\/127\.0\.0\.1:\$\{address\.port\}`,\s+ANTHROPIC_AUTH_TOKEN: session\.key \}/;
const FORMS_CHILD_ENV = /env: \{ PATH: process\.env\["PATH"\], HOME: clientHome, CLAUDE_CONFIG_DIR: clientConfig, TMPDIR: root,\s+\.\.\.claudeClientEnv\(MAX_OUTPUT_TOKENS\), ANTHROPIC_BASE_URL: `http:\/\/127\.0\.0\.1:\$\{address\.port\}`,\s+ANTHROPIC_API_KEY: clientKey \}/u;
const stripNativeChildEnv = (file: string, text: string): string => {
  if (file === DEVIN_FORMS_CHILD) return text.replace(FORMS_CHILD_ENV, "");
  return file === CURSOR_LIVE_CHILD || file === AGY_LIVE_CHILD ? text.replace(CLIENT_CHILD_ENV, "") : text;
};

describe("source-text guards: live checks", () => {
  it("G5: the client forms probe uses a private child with a loopback URL", () => {
    const text = readRepo(DEVIN_FORMS_CHILD);
    assert.match(text, /server\.listen\(0, "127\.0\.0\.1"/u);
    assert.match(text, /\(deny network\*\)/u);
    assert.match(text, /\(allow network-outbound \(remote ip "localhost:\$\{address\.port\}"\)\)/u);
    assert.match(text, /nativeProcess\("\/usr\/bin\/sandbox-exec", \["-p", policy, "claude", \.\.\.args\]/u);
    assert.match(text, FORMS_CHILD_ENV);
  });

  it("G5: only the permitted native children get a loopback URL and admission value", () => {
    const files = globSync(LIVE_CHECK_FILES, { cwd: REPO_DIR });
    for (const file of [...LIVE_CHECKS, "e2e/gates/kimi-live-fake-client.mjs",
      "e2e/gates/cursor-live-fake-client.ts"]) {
      assert.ok(files.includes(file), `The search must find ${file}`);
    }
    assert.match(readRepo(CURSOR_LIVE_CHILD), CLIENT_CHILD_ENV);
    assert.match(readRepo(AGY_LIVE_CHILD), CLIENT_CHILD_ENV);
    const checked = (file: string): string => stripNativeChildEnv(file, readRepo(file));
    assert.deepEqual(LIVE_CHECKS.filter((file) => liveCheckHasOverride(checked(file))), []);
    assert.deepEqual(files.filter((file) => CLIENT_VARIABLE_SET.test(checked(file))), []);
  });

  it("G5 control: refuses the exact native child environment in a third gate file", () => {
    const exact = CLIENT_CHILD_ENV.exec(readRepo(CURSOR_LIVE_CHILD))?.[0];
    assert.ok(exact);
    assert.match(stripNativeChildEnv("e2e/gates/agy-live-third.ts", exact), CLIENT_VARIABLE_SET);
  });

  it("G5 control: refuses client overrides in all four Devin gate files", () => {
    const files = globSync(LIVE_CHECK_FILES, { cwd: REPO_DIR });
    for (const file of ["e2e/gates/devin-live-check.ts", "e2e/gates/devin-live-step1.ts",
      "e2e/gates/devin-live-step2.ts", "e2e/gates/devin-live-step2-facts.ts"]) {
      assert.ok(LIVE_CHECKS.includes(file), file);
      assert.ok(files.includes(file), file);
      const checked = stripNativeChildEnv(file, 'process.env.ANTHROPIC_API_KEY = "sample";');
      assert.ok(liveCheckHasOverride(checked), file);
      assert.match(checked, CLIENT_VARIABLE_SET, file);
    }
  });

  it("G5 positive control: the pattern finds each way to set a variable, and not a read", () => {
    assert.match(readRepo("e2e/gates/native-claude.ts"), CLIENT_VARIABLE_SET, "A gate that sets the variables must match");
    for (const text of ["env: { ANTHROPIC_BASE_URL: base }", 'process.env["CLAUDE_CODE_OAUTH_TOKEN"] = token',
      "env.ANTHROPIC_BASE_URL = base", "ANTHROPIC_BASE_URL=http://127.0.0.1:1 claude", "{ 'CLAUDE_CODE_OAUTH_TOKEN': token }"]) {
      assert.match(text, CLIENT_VARIABLE_SET, text);
    }
    for (const text of ["const base = process.env.ANTHROPIC_BASE_URL;", "if (env.ANTHROPIC_BASE_URL === base) {}"]) {
      assert.doesNotMatch(text, CLIENT_VARIABLE_SET, text);
    }
  });

  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) {
    it(`G5 positive control: the patterns find a read and a write to ${name}`, () => {
      assert.match(`const value = process.env.${name};`, CLIENT_VARIABLE);
      assert.match(`env: { ${name}: value }`, CLIENT_VARIABLE_SET);
    });
  }
});

it("only the three owners of the Cursor session name its lower step limit, so no setting of a user can give it", () => {
  const files = globSync("**/*.{ts,mts,cts,js,mjs,cjs}", { cwd: SRC_DIR });
  assert.deepEqual(files.filter((file) => /rotateModelSteps/i.test(readSrc(file))).sort(), ["cursor-leg.ts", "cursor-session.ts", "server.ts"]);
  assert.doesNotMatch(readSrc("server.ts"), /rotateModelSteps\s*:/);
});

// G6: Public text must not hold home paths, workspace IDs or private plan paths.
const CLI_KNOWLEDGE = ".devflow/features/cli-ux/KNOWLEDGE.md";
const PUBLIC_TEXT = ["*.md", "e2e/**/*.md", "src/**/*.{ts,mts,cts,js,mjs,cjs}", ...LIVE_CHECK_FILES, CLI_KNOWLEDGE];
const PRIVATE_SHAPES: readonly RegExp[] = [
  /\/(?:Users|home)\/[A-Za-z0-9._-]+/,
  /\b[A-Za-z]:\\{1,2}Users\\{1,2}[A-Za-z0-9._-]+/,
  /\bwrkspc_[A-Za-z0-9]/,
  /\.devflow\/docs\/lanes\//,
  /\.orchestrator\b/,
];
/** A machine path with at least two segments, so that a short home such as "/root" is not a word search. */
const machinePaths = (): readonly string[] =>
  [homedir(), dirname(REPO_DIR)].filter((path) => path.split("/").filter(Boolean).length >= 2);
const privateText = (text: string, paths: readonly string[] = machinePaths()): boolean =>
  PRIVATE_SHAPES.some((shape) => shape.test(text)) || paths.some((path) => text.includes(path));

describe("source-text guards: public text", () => {
  it("G6: no public doc, source file or live check file holds local text", () => {
    const files = globSync(PUBLIC_TEXT, { cwd: REPO_DIR });
    for (const name of ["README.md", "SECURITY.md", "CHANGELOG.md", CLI_KNOWLEDGE,
      "src/cli.ts", "src/logger.ts", "src/server.ts", "src/relay-detach.ts", "src/relay-exec.ts", "src/relay-log.ts",
      "src/relay-record.ts", "src/relay-service.ts", "src/relay-stop.ts", "src/kimi-native-auth.ts", ...LIVE_CHECKS]) {
      assert.ok(files.includes(name), `The search must find ${name}`);
    }
    assert.deepEqual(files.filter((file) => privateText(readRepo(file))), [], "Remove the local text from these files");
  });

  it("G6 positive control: each shape and each machine path is found", () => {
    for (const text of ["see /Users/someone/project", "see /Users/someone", "in /home/someone/repo", "C:\\Users\\someone", "wrkspc_01ABC",
      "notes in .devflow/docs/lanes/plan.md", "the .orchestrator folder", `${homedir()}/project`, `${dirname(REPO_DIR)}/other`]) {
      assert.equal(privateText(text), true, text);
    }
    for (const text of ["~/.kimi-code/credentials", "~/Library/LaunchAgents/com.subswitch.relay.plist",
      ".devflow/docs/usability/run/", "$HOME/.config/subswitch/config.json", "/home/<user>/.cache"]) {
      assert.equal(privateText(text), false, text);
    }
    // A machine path that no shape matches is found only through the machine path values.
    assert.equal(privateText("built in /srv/build/work/x", ["/srv/build"]), true);
    assert.equal(privateText("built in /srv/build/work/x", []), false);
    assert.ok(machinePaths().includes(dirname(REPO_DIR)) || dirname(REPO_DIR).split("/").filter(Boolean).length < 2);
  });
});

// G12: each assert.ok or assert call in src/ and e2e/gates gives a fixed message.
//
//   Background: without a message, Node 22.15 makes the assert.ok message from the source text.
//   It reads the file at the stack position and parses it again and again with acorn. For the Cursor
//   fake client, which tsx runs, this parse did not end within 30 s, so the client did not exit and the
//   byte-cap dry run timed out on Node 22.15.0 in CI. Node 22.22 and 24.22 do not parse the file.
//   The package supports Node ^22.15.0, so a failed product assert without a message can stop the relay
//   for users on that version.
//
//   Mutation that proves it: remove the message from one assert call in src/ or a gate file and this
//   test goes RED. Put the message back and it returns GREEN.
const ASSERT_CALL = /(?<![\w$.])assert(?:\.ok)?\s*\(/g;
const OPENERS: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };
/** A "/" after one of these characters (or at the start) opens a regex literal, not a division. */
const REGEX_PREFIX = /[(,=:[!&|?{};]$|^$/;

/** The index of the last character of the string, template or regex literal that starts at `start`. */
const literalEnd = (text: string, start: number): number => {
  const quote = text[start];
  let inClass = false;
  for (let i = start + 1; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") { i++; continue; }
    if (quote === "/") {
      if (char === "[") inClass = true;
      else if (char === "]") inClass = false;
      else if (char === "/" && !inClass) return i;
      continue;
    }
    if (char === quote) return i;
  }
  return text.length;
};

/** True when the call whose "(" is at `open` has two or more non-empty top-level arguments; undefined when it does not close. */
const hasMessage = (text: string, open: number): boolean | undefined => {
  const closers: string[] = [];
  let args = 0;
  let filled = false;
  for (let i = open; i < text.length; i++) {
    const char = text[i] ?? "";
    const next = text[i + 1];
    if (char === "/" && next === "/") { i = text.indexOf("\n", i); if (i < 0) return undefined; continue; }
    if (char === "/" && next === "*") { i = text.indexOf("*/", i + 2) + 1; if (i <= 0) return undefined; continue; }
    if (closers.length === 1 && char === ",") { if (filled) args++; filled = false; continue; }
    if (closers.length === 1 && char === ")") return args + (filled ? 1 : 0) >= 2;
    if (i > open && char.trim() !== "") filled = true;
    if (char === '"' || char === "'" || char === "`" ||
      (char === "/" && REGEX_PREFIX.test(text.slice(open, i).trimEnd().slice(-1)))) {
      i = literalEnd(text, i);
      continue;
    }
    const closer = OPENERS[char];
    if (closer !== undefined) closers.push(closer);
    else if (char === closers.at(-1)) closers.pop();
  }
  return undefined;
};

/** The line numbers of the assert.ok or assert calls in `text` that give no message or do not close. */
const assertsWithoutMessage = (text: string): number[] => [...text.matchAll(ASSERT_CALL)]
  .filter((match) => hasMessage(text, match.index + match[0].length - 1) !== true)
  .map((match) => text.slice(0, match.index).split("\n").length);

describe("source-text guards: assert messages", () => {
  it("G12: each assert.ok call in src/ and e2e/gates gives a fixed message", () => {
    const files = globSync(["src/**/*.{ts,mts,cts,js,mjs,cjs}", "e2e/gates/**/*.{ts,mts,cts,js,mjs,cjs}"], { cwd: REPO_DIR });
    for (const [file, calls] of [["e2e/gates/cursor-live-fake-client.ts", 8], ["src/reasoning-cache.ts", 5]] as const) {
      assert.ok(files.includes(file), `The search must find ${file}`);
      assert.ok([...readRepo(file).matchAll(ASSERT_CALL)].length >= calls, `The scan must find the assert calls in ${file}`);
    }
    const found = files.flatMap((file) => assertsWithoutMessage(readRepo(file)).map((line) => `${file}:${line}`));
    assert.deepEqual(found, [], "Give each of these assert.ok calls a fixed message");
  });

  it("G12 positive control: the scan finds a call without a message and accepts a call with one", () => {
    for (const text of ["assert.ok(a);", "assert(a && b);", "assert.ok(f(a, b));", "assert.ok(/^\\d{1,5}$/.test(x));",
      'assert.ok(s.includes("a, b"));', "assert.ok(`${a}, ${b}`);", "assert.ok([a, b].includes(c));", "assert.ok(a,);",
      "assert.ok(a // why, not a message\n);", "assert.ok(a"]) {
      assert.deepEqual(assertsWithoutMessage(text), [1], text);
    }
    for (const text of ['assert.ok(a, "m");', 'assert(a && b, "m");', 'assert.ok(/\\(/.test(x), "m");', "assert.ok(f(a, b), `m`);",
      'assert.ok(\n  a,\n  "m",\n);', 'assert.ok(x / 2 > 1, "m");', 'assert.equal(a, b); notassert(a); x.assert(a);']) {
      assert.deepEqual(assertsWithoutMessage(text), [], text);
    }
  });
});
