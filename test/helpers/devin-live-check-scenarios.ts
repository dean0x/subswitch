import assert from "node:assert/strict";
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { runDevinGate } from "../../e2e/gates/devin-live-check.js";

export const temp = async (t: TestContext) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "devin-probe-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o700);
  return root;
};

export const expectDry = async (t: TestContext, scenario: string, expected: number) => {
  const root = await temp(t);
  const output: string[] = [];
  const code = await runDevinGate(["--step", "1", "--evidence-root", root], {
    env: { CI: "1" }, stdinIsTTY: false, stdoutIsTTY: false, ask: async () => assert.fail("dry run asked"),
    out: line => output.push(line),
  }, scenario);
  assert.equal(code, expected, output[0]?.slice(0, 200));
  const folders = await readdir(root);
  assert.equal(folders.length, 1);
  const path = join(root, folders[0] ?? "", "report.json");
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  const report = await readFile(path, "utf8");
  assert.doesNotMatch(report, /FAKE-DEVIN|fake-account|fake-org|fake-token|fake-email|\/private\/|\/Users\//);
  return JSON.parse(report);
};

const faults = [
  ["marker", "isolation_marker", false], ["prompt", "unexpected_activity", false],
  ["refused_flag", "initialize_refused", true], ["signed_out", "signed_out", true],
  ["permission", "permission_refused", true], ["elicitation", "elicitation_declined", true],
  ["client_method", "client_method_refused", true], ["non_json", "acp_protocol", true], ["hang", "timeout", true],
] as const;

export function runDevinLiveCheckFaults(selected: readonly (typeof faults)[number][0][]) {
for (const [scenario, fault, later] of faults) {
  if (!selected.includes(scenario)) continue;
  it(`records ${fault} and ${later ? "runs" : "does not run"} later checks`, async t => {
    const report = await expectDry(t, scenario, 1);
    assert.match(JSON.stringify(report.checks), new RegExp(`"fault":"${fault}"`));
    assert.equal(report.checks.some((row: { check: string }) => row.check === "signed_out_session"), later);
    if (scenario === "refused_flag") assert.match(JSON.stringify(report.checks), /"check":"isolated".*"variant":"config"/);
    if (scenario === "signed_out") {
      const isolated = report.checks.find((row: { check: string }) => row.check === "isolated");
      assert.equal(isolated?.observed.fault, "signed_out");
    }
    if (scenario === "hang") assert.match(JSON.stringify(report.checks), /"signal":"SIGKILL"/);
  });
}
}
