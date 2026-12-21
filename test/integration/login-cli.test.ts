import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { cliChildFolders, readExecLog, runCliChild } from "../helpers/cli-child.js";

const fixture = async (t: TestContext) => {
  const folders = await cliChildFolders();
  t.after(() => rm(folders.home, { recursive: true }));
  return folders;
};

it("lists the login syntax and row flags in help", async (t) => {
  const folders = await fixture(t);
  const main = await runCliChild(folders, ["--help"]);
  const login = await runCliChild(folders, ["login", "--help"]);
  assert.equal(main.code, 0);
  assert.match(main.stdout, /login <provider> \[flags\]/);
  assert.equal(login.code, 0);
  assert.match(login.stdout, /agy \[--accept-terms\]/);
  assert.deepEqual(await readExecLog(folders), ["preload", "preload"]);
});

it("refuses a login argument outside the provider row without echoing it", async (t) => {
  const folders = await fixture(t);
  const result = await runCliChild(folders, ["login", "agy", "--unexpected-input"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /agy \[--accept-terms\]/);
  assert.doesNotMatch(result.stderr, /unexpected-input/);
  assert.equal(result.stdout, "");
  assert.deepEqual(await readExecLog(folders), ["preload"]);
});

it("prints the notice but requires explicit consent with pipes", async (t) => {
  const folders = await fixture(t);
  const config = join(folders.configHome, "explicit.json");
  await mkdir(folders.configHome);
  await writeFile(config, "{}");
  const options = { env: { PATH: folders.home, SUBSWITCH_CONFIG: config }, recordFsUnder: folders.configHome };
  const result = await runCliChild(folders, ["login", "agy"], options);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /https:\/\/antigravity\.google\/terms/);
  assert.match(result.stderr, /--accept-terms/);
  assert.deepEqual(await readExecLog(folders), ["preload"]);

  const control = await runCliChild(folders, ["login", "agy", "--accept-terms"], options);
  assert.equal(control.code, 1);
  assert.match(control.stderr, /Install the Antigravity CLI first/);
  assert.deepEqual(await readExecLog(folders), ["preload", "preload", `fs.openSync ${config}`]);
  assert.equal(await readFile(config, "utf8"), "{}");
});

it("accepts the script flag but never starts an unverified launcher", async (t) => {
  const folders = await fixture(t);
  await writeFile(join(folders.home, "agy"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const result = await runCliChild(folders, ["login", "agy", "--accept-terms"], { env: { PATH: folders.home } });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /https:\/\/antigravity\.google\/terms/);
  assert.match(result.stderr, /Subswitch could not verify the agy installation/);
  assert.equal(await readFile(folders.configFile, "utf8"), "{}");
  assert.deepEqual(await readExecLog(folders), ["preload"]);
});
