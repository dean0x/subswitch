import assert from "node:assert/strict";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { cliChildFolders, readExecLog, runCliChild } from "../helpers/cli-child.js";

const fixture = async (t: TestContext) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true }));
  return folders;
};

it("lists login and refuses unknown names, extra arguments and invalid flags without echo", async t => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const help = await runCliChild(folders, ["--help"]);
  assert.equal(help.code, 0);
  assert.ok(help.stdout.includes("  login zai [--accept-terms]\n"));
  for (const name of ["agy", "devin"]) assert.ok(help.stdout.includes(`  login ${name}\n`), name);
  assert.ok(!help.stdout.includes("login grok"), "Grok has no login command");
  for (const args of [
    ["never-echo-name"], ["zai", "never-echo-extra"], ["zai", "--never-echo-flag"], ["agy", "--never-echo-flag"], ["devin", "--never-echo-flag"],
  ]) {
    const result = await runCliChild(folders, ["login", ...args]);
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "subswitch: Accepted login commands: subswitch login zai [--accept-terms]; "
      + "subswitch login agy; subswitch login devin.\n");
    assert.doesNotMatch(result.stderr + result.stdout, /never-echo/);
  }
  assert.equal(await readFile(folders.configFile, "utf8"), "{}");
  assert.deepEqual(await readExecLog(folders), Array.from({ length: 6 }, () => "preload"));
});

it("prints one line for the agy and Devin logins and reads no config", async (t) => {
  const folders = await fixture(t);
  const config = join(folders.configHome, "explicit.json");
  await mkdir(folders.configHome);
  await writeFile(config, "not a config");
  const options = { env: { PATH: folders.home, SUBSWITCH_CONFIG: config }, recordFsUnder: folders.configHome };
  for (const name of ["agy", "devin"]) {
    for (const flags of [[], ["--accept-terms"]]) {
      const result = await runCliChild(folders, ["login", name, ...flags], options);
      assert.deepEqual([result.code, result.stdout, result.stderr],
        [0, `Nothing to do: this route is on, unless \`providers.${name}.enabled\` is \`false\`.\n`, ""]);
    }
  }
  assert.deepEqual(await readExecLog(folders), Array.from({ length: 4 }, () => "preload"));
  assert.equal(await readFile(config, "utf8"), "not a config");

  const control = await runCliChild(folders, ["doctor"], options);
  assert.equal(control.code, 1);
  assert.ok((await readExecLog(folders)).includes(`fs.openSync ${config}`), "The record shows a config read");
});

it("requires explicit terms consent on non-TTY input and saves only the opt-in", async t => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const key = "fixture_login_value_123";
  const options = { env: { SUBSWITCH_ZAI_API_KEY: key, SUBSWITCH_TEST_RECORD_NETWORK: "deny" }, offlineDarwin: true };
  const control = await runCliChild(folders, ["--help"], {
    ...options, env: { ...options.env, SUBSWITCH_TEST_RECORD_NETWORK: "control" },
  });
  assert.equal(control.code, 0);
  const networkControl = ["network net.connect", "network tls.connect", "network dns.lookup", "network fetch", "preload"];
  assert.deepEqual(await readExecLog(folders), networkControl);
  const refused = await runCliChild(folders, ["login", "zai"], options);
  assert.equal(refused.code, 1);
  assert.equal(refused.stdout.split("\n").at(-2), "Use a terminal, or use --accept-terms with SUBSWITCH_ZAI_API_KEY.");
  assert.equal(refused.stderr, "");
  assert.equal(await readFile(folders.configFile, "utf8"), "{}");
  const saved = await runCliChild(folders, ["login", "zai", "--accept-terms"], options);
  assert.equal(saved.code, 0);
  const config = await readFile(folders.configFile, "utf8");
  assert.deepEqual(JSON.parse(config), { providers: { zai: { enabled: true, region: "international" } } });
  assert.equal((await stat(folders.configFile)).mode & 0o777, 0o600);
  const log = await readExecLog(folders);
  assert.deepEqual(log, [...networkControl, "preload", "preload"]);
  assert.equal([saved.stdout, saved.stderr, refused.stdout, refused.stderr, config, ...log].some(text => text.includes(key)), false);
});

it("prints one line for a grok login and reads no config", async (t) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  await writeFile(folders.configFile, "not a config");
  const result = await runCliChild(folders, ["login", "grok"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "Subswitch has no sign-in command for Grok. Start `grok` in your terminal and sign in there.\n");
});
