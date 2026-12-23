import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { createLedger, hostFs, runDevinGate } from "../../e2e/gates/devin-live-check.js";
import { configChanges, sendStep1Request, shapeText } from "../../e2e/gates/devin-live-step1.js";

type DevinFs = ReturnType<typeof hostFs>;
const temp = async (t: TestContext) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "devin-probe-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o700);
  return root;
};

const expectDry = async (t: TestContext, scenario: string, expected: number) => {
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

describe("step 1 simulated CLI", { concurrency: 4 }, () => {
it("runs step 1 in CI without a terminal and keeps only bounded observations", async t => {
  const report = await expectDry(t, "pass", 0);
  assert.equal(report.liveCheck, "not run");
  assert.deepEqual(report.counts, { acp: 10, auth: 2, models: 1, version: 1, ps: 31 });
  const checks = new Map<string, Record<string, unknown>>(report.checks.map((row: { check: string }) => [row.check, row]));
  assert.match(JSON.stringify(checks.get("auth")), /logged in as <word>/);
  assert.match(JSON.stringify(checks.get("models")), /"ids":\["swe"\].*"name":"variants".*"ids":\["swe-2-flash-medium","swe-1-6-slow"\]/);
  assert.match(JSON.stringify(checks.get("isolated")), /"currentMode":"accept-edits".*"current":"swe-2-flash-medium","values":\["swe-2-flash-medium","swe-1-6-slow"\]/);
  assert.match(JSON.stringify(checks.get("positive_control")), /"markers":\["hook","mcp"\]/);
  assert.match(JSON.stringify(checks.get("isolated")), /"files":\[.*sessions\/session.json/);
  const isolated = JSON.stringify(checks.get("isolated"));
  assert.match(isolated, /"methods":\[.*server\/discover.*initialize.*notifications\/initialized/);
  assert.doesNotMatch(isolated, /tools\/list/);
  assert.match(isolated, /"spawnToSessionMs":\d+.*"rssKiB":\d+/);
  assert.match(isolated, /config_option_update.*current_mode_update.*session_info_update.*available_commands_update.*session\/new:reply.*usage_update/);
  assert.match(isolated, /_cognition\.ai\/mcp\/serversChanged.*_cognition\.ai\/output.*initialize:reply/);
  assert.match(isolated, /"config":\{"parsed":true,"added":\[\],"removed":\[\],"changed":\[\]\}/);
  assert.match(JSON.stringify(checks.get("signed_out_session")), /"sessionAccepted":true.*"values":\[\]/);
  assert.match(JSON.stringify(checks.get("model_opus")), /"model":"opus".*"current":"swe-2-flash-medium"/);
});

for (const [scenario, fault, later] of [
  ["marker", "isolation_marker", false], ["prompt", "unexpected_activity", false],
  ["refused_flag", "initialize_refused", true], ["signed_out", "signed_out", true],
  ["permission", "permission_refused", true], ["elicitation", "elicitation_declined", true],
  ["client_method", "client_method_refused", true], ["non_json", "acp_protocol", true], ["hang", "timeout", true],
] as const) {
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
});

it("shows an unknown version line only as character classes", () => {
  assert.equal(shapeText("devin 3000.17.27 (Ab12-x)\n"), "aaaaa 9999.99.99 (Aa99-a)\n");
  assert.equal(shapeText("user@host/\u00e9"), "aaaa?aaaa??");
  assert.equal(shapeText("x".repeat(500)).length, 200);
});

it("names the config keys that the CLI changes and keeps no value", () => {
  assert.deepEqual(configChanges('{"a":{"b":true,"c":["x"]},"d":1}', '{"a":{"b":false,"c":["x"]},"e":{"f":"private text"},"g h":1}'), {
    parsed: true, added: [{ key: "e.f", type: "string" }, { key: "<other>", type: "number" }], removed: ["d"], changed: ["a.b"] });
  assert.equal(configChanges("{}", "not json").parsed, false);
});

it("blocks every request method except initialize and session/new before a write", () => {
  const sent: object[] = [];
  const send = (frame: object) => sent.push(frame);
  for (const method of ["session/prompt", "session/set_model", "authenticate", "session/cancel"]) {
    assert.throws(() => sendStep1Request(send, 1, method, {}), { message: "forbidden_step1_method" });
  }
  assert.deepEqual(sent, []);
  sendStep1Request(send, 1, "initialize", {});
  sendStep1Request(send, 2, "session/new", {});
  assert.deepEqual(sent.map(frame => Reflect.get(frame, "method")), ["initialize", "session/new"]);
});

for (const [kind, cap] of [["acp", 10], ["auth", 2], ["models", 1], ["version", 1], ["ps", 32]] as const) {
  it(`does not admit a ${kind} start above its cap`, () => {
    const ledger = createLedger();
    for (let i = 0; i < cap; i++) assert.equal(ledger.spend(kind), true);
    assert.equal(ledger.spend(kind), false);
    assert.equal(ledger.counts()[kind], cap);
  });
}

for (const [step, env, tty, phrase, fault] of [
  ["1", { CI: "" }, true, undefined, "ci"],
  ["1", { GITHUB_ACTIONS: "false" }, true, undefined, "ci"], ["1", {}, false, undefined, "no_tty"],
  ["1", {}, true, "yes", "phrase_mismatch"],
] as const) {
  it(`refuses live mode with ${fault} before it creates evidence`, async t => {
    const root = await temp(t);
    const output: string[] = [];
    const code = await runDevinGate(["--step", step, "--live", "--evidence-root", root], {
      env, stdinIsTTY: tty, stdoutIsTTY: tty, out: line => output.push(line), ask: async prompt => {
        assert.equal(fault, "phrase_mismatch");
        assert.match(prompt, /10 ACP starts.*no prompt; no model call/);
        return phrase;
      },
    });
    assert.equal(code, 2);
    assert.deepEqual(JSON.parse(output[0] ?? "{}"), { success: false, code: fault, liveCheck: "not run" });
    assert.deepEqual(await readdir(root), []);
  });
}

it("reads only the installed program in the data home", async t => {
  const home = await temp(t);
  const data = join(home, ".local", "share", "devin"), versions = join(data, "cli", "_versions"), path = join(home, ".local", "bin");
  for (const version of ["1.0.0", "2.0.0"]) {
    for (const [folder, file] of [["bin", "devin"], ["libexec", "devin-telemetry"]] as const) {
      await mkdir(join(versions, version, folder), { recursive: true, mode: 0o700 });
      await writeFile(join(versions, version, folder, file), Buffer.from("feedfacf00", "hex"), { mode: 0o700 });
    }
  }
  await writeFile(join(data, "credentials.toml"), "FAKE-DEVIN", { mode: 0o600 });
  await mkdir(path);
  await symlink("1.0.0", join(versions, "current"));
  await symlink(join(versions, "current", "bin", "devin"), join(path, "devin"));
  const fs = hostFs(home, { PATH: path });
  const program = join(versions, "1.0.0", "bin", "devin");
  assert.equal(fs.realpath(join(path, "devin")), program);
  assert.equal(fs.readlink(join(versions, "current")), "1.0.0");
  for (const file of [program, join(versions, "1.0.0", "libexec", "devin-telemetry")]) {
    assert.equal(fs.readHeader(file, 4).bytes.toString("hex"), "feedfacf");
    assert.throws(() => fs.readHeader(file, 5), /header_limit/);
  }
  const refused = (files: DevinFs, file: string) => {
    for (const read of [files.lstat, files.realpath, files.readlink, files.checkExecutable,
      (item: string) => files.readHeader(item, 4)]) assert.throws(() => read(file), /private_(?:path|or_invalid_path)/, file);
  };
  for (const file of [join(data, "credentials.toml"), join(data, "sessions.db"), join(versions, "2.0.0"),
    join(versions, "2.0.0", "bin", "devin"), join(versions, "1.0.0", "bin", "other"), join(home, ".config", "devin")]) refused(fs, file);
  await rm(join(path, "devin"));
  await symlink(join(data, "credentials.toml"), join(path, "devin"));
  refused(hostFs(home, { PATH: path }), join(data, "credentials.toml"));
});
