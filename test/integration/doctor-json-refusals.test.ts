/**
 * Integration tests for the doctor --json commands that stop before the provider probes.
 * They run one at a time, because the probe tests can run next to this file and have a short deadline.
 */
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { describe, it, type TestContext } from "node:test";
import { cliChildFolders, offlineDoctorConfig, readExecLog, runCliChild } from "../helpers/cli-child.js";

const args = ["doctor", "--json"];
const opts = { offlineDarwin: true, env: { SUBSWITCH_TEST_DOCTOR_JSON: "darwin", FORCE_COLOR: "1" } };
const testFolders = async (t: TestContext) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  return folders;
};

describe("CLI doctor --json refusals", () => {
  it("refuses --client with --json before it checks config", async (t) => {
    const folders = await testFolders(t);
    await writeFile(folders.configFile, "{");
    for (const client of ["codex", "all", "invalid-client"]) {
      assert.deepEqual(await runCliChild(folders, [...args, "--client", client], opts),
        { code: 1, stdout: "", stderr: "subswitch: doctor --json does not accept --client\n" });
    }
  });

  for (const entry of [
    { label: "a config parse error", reason: "parse" },
    { label: "a redirect to a provider that is off", reason: "schema", config: { modelRedirects: { sonnet: { target: "kimi:kimi-for-coding" } } } },
    { label: "a credential host mismatch", reason: "host", config: { providers: { codex: { baseUrl: "https://fixture-host.invalid" } } } },
    { label: "a Kimi loopback URL", reason: "host", config: { providers: { kimi: { baseUrl: "http://127.0.0.1:9" } } } },
    { label: "Codex to Claude without zstd", reason: "schema", config: {}, mode: "no-zstd" },
  ]) {
    it(`refuses ${entry.label} with a fixed config reason`, async (t) => {
      const folders = await testFolders(t);
      if (entry.config === undefined) await writeFile(folders.configFile, "{");
      else await writeFile(folders.configFile, JSON.stringify({
        ...await offlineDoctorConfig({ codexIngress: { enabled: true, claude: { enabled: true } } }), providers: {}, ...entry.config }));
      assert.deepEqual(await runCliChild(folders, args, { ...opts, env: { ...opts.env,
        SUBSWITCH_TEST_DOCTOR_JSON: entry.mode ?? "darwin" } }),
        { code: 2, stdout: "", stderr: `subswitch: config ${entry.reason}\n` });
      assert.deepEqual(await readExecLog(folders), ["preload"]);
    });
  }
});
