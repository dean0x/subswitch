import assert from "node:assert/strict";
import { it } from "node:test";
import { runAcpLogin, type AcpLoginDeps, type AcpLoginProfile } from "../../src/acp-login.js";
import { err, ok } from "../../src/result.js";

const path = "/sample/user/config.json";
const profile: AcpLoginProfile = {
  notice: "Sample terms.",
  question: "Accept the sample terms?",
  configName: "sample",
  configBlock: {},
  checkVersion: async () => ok({ binaryPath: "/sample/bin/client", version: "1.2.3" }),
  closingLines: (binary, version) => [`Sample: ${binary} (${version})`, "Check the sample route."],
};

const fixture = (answer = "yes", isTTY = true, version = profile.checkVersion) => {
  const trace: string[] = [];
  let saved: string | undefined;
  const deps: AcpLoginDeps = {
    platform: "darwin", cwd: "/sample/project", env: { SUBSWITCH_CONFIG: path }, isTTY,
    fs: {
      readFile: async (file) => { trace.push(`read:${file}`); return "{}"; },
      stageWrite: async (file, content) => {
        trace.push(`stage:${file}`);
        return ok({ commit: async () => { trace.push("commit"); saved = content; return ok(undefined); },
          discard: async () => { trace.push("discard"); } });
      },
    },
    prompts: async () => ({ text: async ({ message }) => { trace.push(message); return answer; },
      password: async () => assert.fail("The login must not ask for a password") }),
    validateConfig: () => true, serviceConfigPath: () => "/sample/service/config.json",
    write: (line) => { trace.push(line); },
  };
  const run = (accept = false, configBlock = profile.configBlock) => runAcpLogin(new Set(accept ? ["--accept-terms"] : []), deps, {
    ...profile, configBlock, checkVersion: async (config) => { trace.push("version"); return version(config); },
  });
  return { run, trace, saved: () => saved };
};

it("reads no config when the user does not accept the terms", async () => {
  const f = fixture("no");
  assert.equal(await f.run(), 1);
  assert.deepEqual(f.trace, ["Sample terms.", "Accept the sample terms?", "Nothing changed."]);
});

it("asks no question without a terminal or the flag", async () => {
  const f = fixture("yes", false);
  assert.equal(await f.run(), 1);
  assert.deepEqual(f.trace, ["Sample terms.",
    "Login needs a terminal. Use --accept-terms to accept the terms without a terminal."]);
});

it("does not stage a config if the version check fails", async () => {
  const f = fixture("yes", true, async () => err("Sample version is not supported."));
  assert.equal(await f.run(), 1);
  assert.deepEqual(f.trace, ["Sample terms.", "Accept the sample terms?", `read:${path}`, "version",
    "Sample version is not supported."]);
});

it("uses the flag without a terminal and saves only after the version check", async () => {
  const f = fixture("no", false);
  assert.equal(await f.run(true), 0);
  assert.deepEqual(f.trace, ["Sample terms.", `read:${path}`, "version", `stage:${path}`, "commit", "discard",
    `Subswitch config: ${path}`, 'Sample: "/sample/bin/client" (1.2.3)', "Check the sample route.",
    `The macOS service uses "/sample/service/config.json". This command updated ${path}.`]);
  assert.deepEqual(JSON.parse(f.saved() ?? "null"), { providers: {} });
});

it("uses the provider block and name to plan the config before a write", async () => {
  const f = fixture();
  assert.equal(await f.run(true, { sample: { enabled: true } }), 1);
  assert.deepEqual(f.trace, ["Sample terms.", `read:${path}`, "version", "Cannot prepare a valid sample config."]);
});
