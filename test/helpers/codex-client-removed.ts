import assert from "node:assert/strict";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { cliChildFolders, readExecLog, runCliChild } from "./cli-child.js";

const removal = "subswitch: Subswitch no longer gives Claude models to the Codex CLI. Use --client claude-code, or omit --client.\n";

export const fixture = async (t: TestContext) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const codex = join(folders.home, "codex");
  await mkdir(codex);
  await writeFile(join(codex, "config.toml"), 'model = "gpt-6-sol"\n');
  await writeFile(folders.configFile, JSON.stringify({ codexIngress: { enabled: true, claude: { enabled: true } } }));
  return { folders, env: { CODEX_HOME: codex, NO_COLOR: "1", SUBSWITCH_TEST_DOCTOR_JSON: "darwin" } };
};

async function snapshot(home: string, execLog: string) {
  const paths = (await readdir(home, { recursive: true })).sort();
  return Promise.all(paths.map(async path => {
    const full = join(home, path);
    if (full === execLog) return { path };
    const stat = await lstat(full);
    return { path, mode: stat.mode, mtime: stat.mtimeMs, contents: stat.isFile() ? await readFile(full) : undefined };
  }));
}

export function testOldClientRefusal(command: "init" | "doctor" | "models" | "run-action", ...flags: readonly string[]) {
  it(`refuses old client values on ${command} without changes, network calls or child starts`, async t => {
    const { folders, env } = await fixture(t);
    // The preload writes its own log. Skip its contents in the folder comparison and check them below.
    await writeFile(folders.execLog, "");
    const before = await snapshot(folders.home, folders.execLog);
    const native = command === "run-action" ? ["--", process.execPath, "--version"] : [];
    const cases = [["codex"], ["all"], ["both"], ["invalid-client"], ["codex", "--client=claude-code"]] as const;
    for (const [value, ...extra] of cases) {
      const args = [command, ...flags, "--client", value, ...extra, ...native];
      const result = await runCliChild(folders, args, { env: { ...env, SUBSWITCH_TEST_RECORD_NETWORK: "deny" } });
      const stderr = value === "invalid-client" ? "subswitch: client must be claude-code\n" : removal;
      assert.deepEqual(result, { code: 1, stdout: "", stderr }, `client ${value}`);
      assert.deepEqual(await snapshot(folders.home, folders.execLog), before, `client ${value} changed the home`);
    }
    assert.deepEqual(await readExecLog(folders), Array.from({ length: cases.length }, () => "preload"));
  });
}
