import assert from "node:assert/strict";
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { checkDevinConfigSource } from "../../src/devin-config-source.js";
import { DEVIN_ERRORS } from "../../src/devin-errors.js";
import { makeRealFsDeps } from "../../src/init.js";
import { parseLogin, runLogin, type LoginDeps } from "../../src/login.js";
import * as server from "../../src/server.js";
import { cliChildFolders } from "../helpers/cli-child.js";
import { prepareDevinFake } from "../helpers/devin-fake-acp.js";

const fixture = async (t: TestContext, scenario = "leg:plain") => {
  const { home, configHome, configFile: user } = await cliChildFolders({ resolveTemp: true });
  t.after(() => rm(home, { recursive: true, force: true }));
  const fake = await prepareDevinFake(home, scenario);
  const binaryPath = join(fake.path, "devin"), cwd = join(home, "project"), stateDir = join(home, "state");
  await mkdir(cwd);
  const project = join(cwd, "subswitch.config.json");
  const fs = makeRealFsDeps({ privateTarget: true }), lines: string[] = [], steps: string[] = [];
  const env = { HOME: home, XDG_CONFIG_HOME: configHome, SUBSWITCH_CONFIG: user, PATH: fake.path, XDG_DATA_HOME: join(home, "data") };
  const noAccess = async () => assert.fail("Unexpected sign-in access");
  const run = async ({ accept = true, answer = "yes", tty = true, path = user } = {}) => {
    const command = parseLogin(accept ? ["devin", "--accept-terms"] : ["devin"]);
    assert.ok(command.ok, "Recognize the Devin login command");
    const deps = {
      platform: process.platform, cwd, env: { ...env, SUBSWITCH_CONFIG: path }, isTTY: tty,
      fs: { ...fs, stageWrite: (...args: Parameters<typeof fs.stageWrite>) => { steps.push("write"); return fs.stageWrite(...args); } },
      prompts: async () => ({ text: async ({ message }: { message: string }) => { steps.push(message); return answer; }, password: noAccess }),
      store: noAccess, readBack: noAccess, checkAgyVersion: noAccess, validateConfig: () => true, serviceConfigPath: () => undefined,
      write: (line: string) => { lines.push(line); steps.push("out"); },
      withCursorHost: async () => assert.fail("Unexpected Cursor host"),
      devin: { stateDir, runner: (path: string | undefined) => server.liveDevinRunner(path, { env, home, spawn: (file, args, options) => {
        steps.push(args.join(" "));
        assert.ok(options.cwd.startsWith(`${stateDir}/devin/commands/`));
        assert.notEqual(options.env["HOME"], home);
        return fake.spawn(file, args, options);
      } }) },
    } satisfies LoginDeps;
    return runLogin(command.value, deps);
  };
  return { home, user, project, binaryPath, stateDir, lines, steps, run };
};

for (const [answer, tty] of [["y", true], ["no", true], ["", true], ["yes", false]] as const) {
  it(`TP-127 refuses ${JSON.stringify(answer)} with terminal ${tty} and makes no change`, async t => {
    const f = await fixture(t);
    assert.equal(await f.run({ accept: false, answer, tty }), 1);
    assert.equal(f.lines.length, 2);
    assert.match(f.lines[0] ?? "", /Two clauses can apply:/);
    assert.match(f.lines[1] ?? "", tty ? /^Nothing changed\.$/ : /--accept-terms/);
    assert.equal(await readFile(f.user, "utf8"), "{}");
    assert.equal(f.steps.includes("--version") || f.steps.includes("write"), false);
  });
}

it("TP-127 TP-128 TP-148 TP-160 prints the notice and opts in with one write after the version check", async t => {
  const f = await fixture(t);
  const before = { port: 4421, providers: { devin: { binaryPath: f.binaryPath, enabled: false }, ollama: { enabled: false } } };
  await writeFile(f.user, JSON.stringify(before));
  await writeFile(f.project, "keep this project file");
  assert.equal(await f.run({ accept: false }), 0);
  assert.deepEqual(f.steps.slice(0, 4), ["out", "Accept these terms and turn on the Devin route? Type yes to continue.", "--version", "write"]);
  assert.equal(f.steps.filter(step => step === "write").length, 1);
  assert.deepEqual(JSON.parse(await readFile(f.user, "utf8")), { ...before, providers: { ...before.providers,
    devin: { ...before.providers.devin, enabled: true, termsNotice: "2026-12-22" } } });
  assert.equal(await readFile(f.project, "utf8"), "keep this project file");
  assert.match(f.lines.slice(1).join("\n"), /did not check.*sign-in.*devin auth login/u);
  assert.match(f.lines.join("\n"), /subswitch models.*does not know.*account offers/u);
  const notice = f.lines[0]?.split("\n") ?? [];
  for (const line of [
    'Platform Terms 2.3(iii) forbids to "use the Services to create or develop any competing products or services".',
    'The Acceptable Use Policy forbids use "as a part of any effort to compete with us or build a competitive product".',
    "Cognition can suspend or end your access without notice. The risk stays with your Devin account.",
    "All tool results of one reply must come back in about 90 s by default. This time includes each permission prompt. Subagents and long builds often take longer.",
    "One message can run for at most 30 minutes and at most 256 tool calls. Then the Devin conversation ends.",
    "https://cognition.com/legal/platform-terms-of-service", "https://cognition.com/aup",
  ]) assert.ok(notice.includes(line), line);
  f.steps.length = f.lines.length = 0;
  assert.equal(await f.run({ tty: false }), 0);
  assert.deepEqual(f.steps.slice(0, 3), ["out", "--version", "write"]);
  assert.deepEqual(f.lines[0]?.split("\n"), notice);
  assert.equal(await readFile(f.project, "utf8"), "keep this project file");
});

for (const code of ["version_unsupported", "binary_missing", "launcher_unverified"] as const) {
  it(`TP-129 refuses ${code} before the config write`, async t => {
    const f = await fixture(t, "leg:old-version");
    const binaryPath = code === "binary_missing" ? join(f.home, "absent") : f.binaryPath;
    if (code === "launcher_unverified") await chmod(f.binaryPath, 0o777);
    const text = JSON.stringify({ providers: { devin: { binaryPath } } });
    await writeFile(f.user, text);
    assert.equal(await f.run(), 1);
    assert.equal(f.lines.at(-1), DEVIN_ERRORS[code].text);
    assert.equal(f.steps.includes("write"), false);
    assert.equal(await readFile(f.user, "utf8"), text);
  });
}

it("TP-184 creates a new user config outside a repository", async t => {
  const f = await fixture(t);
  const path = join(f.home, "new", "subswitch", "config.json");
  assert.equal(await f.run({ path }), 0, f.lines.at(-1));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { providers: { devin: { enabled: true, termsNotice: "2026-12-22" } } });
});

for (const [source, reason] of [
  ["project", /project configuration/], ["repo", /file is in a repository/],
  ["linked folder", /file is in a repository/], ["broken link", /could not check the config source/],
] as const) {
  it(`TP-184 refuses ${source} before the notice`, async t => {
    const f = await fixture(t);
    const repo = join(f.home, "repo"), link = join(f.home, "link");
    await mkdir(join(repo, ".git"), { recursive: true });
    if (source === "linked folder") await symlink(repo, link, "dir");
    if (source === "broken link") await symlink(join(f.home, "missing.json"), link);
    const path = { project: f.project, repo: join(repo, "user.json"),
      "linked folder": join(link, "new", "user.json"), "broken link": link }[source];
    assert.equal(await f.run({ path }), 1);
    const refused = checkDevinConfigSource(path, path === f.project);
    assert.ok(!refused.ok);
    assert.deepEqual(f.lines, [refused.error]);
    assert.match(refused.error, reason);
    assert.deepEqual(f.steps, ["out"]);
  });
}

it("TP-178 refuses a state folder in a repository before the notice", async t => {
  const f = await fixture(t);
  await mkdir(join(f.home, ".git"));
  // Use a source outside the repository so this case reaches the state check.
  const other = await cliChildFolders({ resolveTemp: true });
  t.after(() => rm(other.home, { recursive: true, force: true }));
  assert.equal(await f.run({ path: other.configFile }), 1);
  assert.deepEqual(f.lines, [DEVIN_ERRORS.state_in_repository.text]);
  assert.deepEqual(f.steps, ["out"]);
  await assert.rejects(stat(f.stateDir), { code: "ENOENT" });
});
