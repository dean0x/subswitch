import assert from "node:assert/strict";
import { readFile, rm, stat } from "node:fs/promises";
import { it } from "node:test";
import { cliChildFolders, readExecLog, runCliChild } from "../helpers/cli-child.js";

it("lists login and refuses unknown names, extra arguments and invalid flags without echo", async t => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true, force: true }));
  const help = await runCliChild(folders, ["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /login zai \[--accept-terms\]/);
  for (const args of [["never-echo-name"], ["zai", "never-echo-extra"], ["zai", "--never-echo-flag"]]) {
    const result = await runCliChild(folders, ["login", ...args]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Accepted login commands: subswitch login zai \[--accept-terms\]/);
    assert.doesNotMatch(result.stderr + result.stdout, /never-echo/);
  }
  assert.equal(await readFile(folders.configFile, "utf8"), "{}");
  assert.deepEqual(await readExecLog(folders), Array.from({ length: 4 }, () => "preload"));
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
