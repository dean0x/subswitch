import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it } from "node:test";
import { hookCommand } from "../../src/grok-guard.js";

type Start = readonly [name: "spawn" | "spawnSync" | "execFile", file: string, args: readonly string[], options?: object];

const REFUSED = "spawn is disabled in this test process";

it("with explicit opt-in, permits only spawn of the adjacent Grok fixture and of the hook commands of its chats", (t) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "subswitch-grok-preload-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "subswitch-grok-outside-")));
  t.after(() => { for (const path of [folder, outside]) rmSync(path, { recursive: true, force: true }); });
  const log = join(folder, "exec.log"), fake = join(folder, "grok"), other = join(folder, "other"), probe = join(folder, "probe.mjs");
  for (const file of [fake, other]) writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(probe, `
    import { execFile, spawn, spawnSync } from 'node:child_process';
    const starts = { execFile, spawnSync, spawn: (...call) => {
      const child = spawn(...call);
      return new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
    } };
    const results = {};
    for (const [label, [name, ...call]] of JSON.parse(process.argv[2])) {
      try { results[label] = await starts[name](...call); } catch (error) { results[label] = error.message; }
    }
    process.stdout.write(JSON.stringify(results));
  `);
  const chat = join(folder, "cache", "chat");
  // No chat folder exists, so curl reads no file and reaches no server. The tool hook then refuses with code 2.
  const toolHook = hookCommand(join(chat, "plugin"), "PreToolUse");
  const startHook = hookCommand(join(chat, "plugin"), "SessionStart");
  const shell = (command: string, more: readonly string[] = []): Start => ["spawn", "/bin/sh", ["-c", command, ...more]];
  const permitted: readonly (readonly [string, Start, number])[] = [
    ["the fake grok", ["spawn", fake, []], 0],
    ["the tool hook", shell(toolHook), 2],
    ["the start hook", shell(startHook), 0],
    ["the hook of a fault folder", shell(hookCommand(join(chat, "fault-drop"), "PreToolUse")), 2],
  ];
  const refused: readonly (readonly [string, Start])[] = [
    ["a different file", ["spawn", other, []]],
    ["a different shell command", shell("exit 0")],
    ["a hook command with an added command", shell(`${startHook}; exit 0`)],
    ["a chat folder outside the log folder", shell(hookCommand(join(outside, "plugin"), "SessionStart"))],
    // `hookCommand` removes `..` from its folder, so the path goes into the command text here.
    ["a chat folder that leaves the log folder",
      shell(startHook.replace(join(chat, "plugin"), `${chat}/../../../${basename(outside)}/plugin`))],
    ["a folder that is not of a chat", shell(hookCommand(join(chat, "other"), "SessionStart"))],
    ["a second argument after the command", shell(startHook, ["sh"])],
    ["another shell argument list", ["spawn", "/bin/sh", ["-lc", startHook]]],
    ["a shell by its name", ["spawn", "sh", ["-c", startHook]]],
    ["the shell option", ["spawn", fake, [], { shell: "/bin/sh" }]],
    ["spawnSync of the fake", ["spawnSync", fake, []]],
    ["execFile of a hook", ["execFile", "/bin/sh", ["-c", startHook]]],
  ];
  const cases = [...permitted, ...refused].map(([label, start]) => [label, start] as const);
  const disabled = ([name]: Start): string => REFUSED.replace("spawn", name);

  for (const optIn of ["1", "0"]) {
    rmSync(log, { force: true });
    const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--import",
      new URL("../helpers/deny-exec-file.ts", import.meta.url).href, probe, JSON.stringify(cases)], {
      cwd: folder, env: { SUBSWITCH_TEST_EXEC_LOG: log, SUBSWITCH_TEST_GROK_FAKE: optIn },
      encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), Object.fromEntries([
      ...permitted.map(([label, start, code]) => [label, optIn === "1" ? code : disabled(start)]),
      ...refused.map(([label, start]) => [label, disabled(start)]),
    ]), `SUBSWITCH_TEST_GROK_FAKE=${optIn}`);
    assert.deepEqual(readFileSync(log, "utf8").split("\n").filter(line => line.startsWith("allowed ")),
      optIn === "1" ? permitted.map(([, [, file]]) => `allowed spawn ${file}`) : []);
  }
});
