import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CURSOR_COMMAND_ERRORS } from "../../src/cursor-errors.js";
import { CURSOR_SDK_ERRORS } from "../../src/cursor-sdk-loader.js";

const repoRoot = new URL("../../", import.meta.url);
const workflowsDir = new URL(".github/workflows/", repoRoot);

const workflowFiles = readdirSync(workflowsDir).filter((name) =>
  /\.ya?ml$/.test(name),
);

const readWorkflow = (name: string): string =>
  readFileSync(new URL(name, workflowsDir), "utf8");

/**
 * The npm package publishes through npm trusted publishing (OIDC). A token
 * name in any workflow would bring back a token path for the publish.
 * `_auth` also matches `_authToken`.
 */
const TOKEN_NAMES = [
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "_auth",
  "_password",
] as const;

/** Trusted publishing needs npm 11.5.1 or newer. */
const MIN_TRUSTED_NPM = [11, 5, 1] as const;

const atLeast = (
  version: readonly number[],
  min: readonly number[],
): boolean => {
  for (const [i, part] of min.entries()) {
    const got = version[i] ?? 0;
    if (got !== part) return got > part;
  }
  return true;
};

/** The text of each job in the release workflow, with no comment lines. */
const releaseJobs = (text: string): ReadonlyMap<string, string> => {
  const jobs = text.slice(text.search(/^jobs:$/m)).replace(/^\s*#.*\n/gm, "");
  return new Map(jobs.split(/^(?=  [\w-]+:$)/m).slice(1).map((job) => [/^ {2}([\w-]+):/.exec(job)?.[1] ?? "", job]));
};
const runLines = (job: string): string[] => [...job.matchAll(/^\s*(?:- )?run: (.*)$/gm)].map(([, line = ""]) => line);
const releaseJob = (name: string): string => {
  const job = releaseJobs(readWorkflow("release.yml")).get(name);
  assert.ok(job, `no ${name} job`);
  return job;
};
const SMOKE = "./scripts/smoke-tarball.sh";

describe("release workflow", () => {
  it("finds the workflow files", () => {
    assert.ok(workflowFiles.includes("release.yml"));
  });

  for (const name of workflowFiles) {
    it(`${name} names no npm token`, () => {
      const text = readWorkflow(name);
      for (const token of TOKEN_NAMES) {
        assert.ok(!text.includes(token), `${name} names ${token}`);
      }
    });
  }

  it("the repo root has no .npmrc", () => {
    assert.equal(existsSync(new URL(".npmrc", repoRoot)), false);
  });

  it("release.yml uses no secrets", () => {
    assert.ok(!readWorkflow("release.yml").includes("secrets."));
  });

  it("release.yml gives setup-node no registry-url", () => {
    // With registry-url, setup-node writes an npm token line to .npmrc.
    assert.doesNotMatch(readWorkflow("release.yml"), /^\s*registry-url:/m);
  });

  it("release.yml runs no dependency install scripts", () => {
    const text = readWorkflow("release.yml");
    const installs = text.match(/\bnpm (?:ci|i|install)\b.*$/gm)?.filter((line) => !line.includes("--package-lock-only"));
    assert.deepEqual(installs, ["npm ci --ignore-scripts", "npm ci --ignore-scripts"]);
  });

  it("release.yml restores no npm cache", () => {
    assert.doesNotMatch(readWorkflow("release.yml"), /^\s*cache:/m);
  });

  it("only the publish job can request the workflow identity token", () => {
    const text = readWorkflow("release.yml");
    assert.deepEqual([...releaseJobs(text).keys()], ["verify", "publish"]);
    assert.match(releaseJob("publish"), /^ {4}permissions:\n {6}contents: read\n {6}id-token: write\n/m);
    assert.equal(text.match(/id-token/g)?.length, 1);
    assert.match(text, /^permissions:\n {2}contents: read\n\n/m);
    assert.doesNotMatch(releaseJob("verify"), /permissions:/);
  });

  it("the publish job waits for the tests and the smoke test of the verify job", () => {
    assert.match(releaseJob("publish"), /^ {4}needs: verify$/m);
    const runs = runLines(releaseJob("verify"));
    assert.deepEqual(runs.slice(-3), ["npm run check", "npm run build", SMOKE]);
    assert.doesNotMatch(readWorkflow("release.yml"), /continue-on-error|^ {4,6}(?:- )?if:/m);
  });

  it("the publish job only installs with no scripts, builds and publishes", () => {
    const runs = runLines(releaseJob("publish"));
    assert.deepEqual(runs.slice(0, 2), ["npm ci --ignore-scripts", "npm run build"]);
    assert.equal(runs.length, 3);
    assert.match(runs[2] ?? "", /^npx -y npm@\S+ publish --ignore-scripts /);
  });

  it("the smoke test makes global installs with and without the optional packages", () => {
    const script = readFileSync(new URL("scripts/smoke-tarball.sh", repoRoot), "utf8");
    assert.equal(spawnSync("/bin/bash", ["-n", fileURLToPath(new URL("scripts/smoke-tarball.sh", repoRoot))]).status, 0);
    assert.deepEqual(script.match(/^.*npm install .*$/gm)?.map((line) => line.trim().split(" ").slice(0, 5)),
      [["npm", "install", "-g", "--prefix", '"${prefix}"']]);
    assert.deepEqual(script.match(/^install_package ".*$/gm),
      ['install_package "${SCRATCH}/default"', 'install_package "${SCRATCH}/no-optional" --omit=optional']);
    // The SDK loader refuses a shared parent folder.
    assert.match(script, /^SCRATCH="\$\(mktemp -d "\$\{HOME\}\/\.subswitch-smoke\.X+"\)"$/m);
    // The script compares fixed texts of the product.
    assert.ok(script.includes(`message: ${JSON.stringify(CURSOR_SDK_ERRORS.sdk_missing)}`));
    assert.ok(script.includes("Subswitch has no valid Cursor sign-in") && CURSOR_COMMAND_ERRORS.signed_out.startsWith("Subswitch has no valid Cursor sign-in"));
  });

  it("the smoke test uses a fixture key only for the SDK load check and the relay without the SDK", () => {
    const script = readFileSync(new URL("scripts/smoke-tarball.sh", repoRoot), "utf8");
    assert.deepEqual(script.match(/^.*\bCURSOR_API_KEY=.*$/gm)?.map((line) => line.split(" ").slice(0, 3)), [
      ['CURSOR_API_KEY="${CURSOR_FIXTURE_KEY}"', '"${SUBSWITCH}"', "doctor"],
      ['CURSOR_API_KEY="${CURSOR_FIXTURE_KEY}"', '"${SUBSWITCH}"', "serve"],
    ]);
    assert.ok(script.includes(String.raw`^ *cursor sign-in: +CURSOR_API_KEY \(from this shell; Cursor did not check it\)$`));
    assert.match(script, /^SUBSWITCH="\$\{SCRATCH\}\/no-optional\/bin\/subswitch"\n"\$\{SUBSWITCH\}" doctor --json [^\n]+\nCURSOR_API_KEY=/m);
  });

  it("release.yml publishes with a pinned npm that has trusted publishing", () => {
    const match =
      /^\s*run: npx -y npm@(\d+)\.(\d+)\.(\d+) publish --ignore-scripts --provenance --access public\s*$/m.exec(
        readWorkflow("release.yml"),
      );
    assert.ok(match, "no pinned npx npm publish step");
    const version = match.slice(1, 4).map(Number);
    assert.ok(
      atLeast(version, MIN_TRUSTED_NPM),
      `npm ${version.join(".")} is older than ${MIN_TRUSTED_NPM.join(".")}`,
    );
  });

  it("the version check orders npm versions", () => {
    assert.equal(atLeast([11, 5, 1], MIN_TRUSTED_NPM), true);
    assert.equal(atLeast([11, 19, 1], MIN_TRUSTED_NPM), true);
    assert.equal(atLeast([12, 0, 0], MIN_TRUSTED_NPM), true);
    assert.equal(atLeast([11, 5, 0], MIN_TRUSTED_NPM), false);
    assert.equal(atLeast([11, 4, 9], MIN_TRUSTED_NPM), false);
    assert.equal(atLeast([10, 9, 4], MIN_TRUSTED_NPM), false);
  });
});
