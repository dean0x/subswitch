import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

it("with explicit opt-in, permits only spawn of the adjacent Devin fixture", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "subswitch-devin-preload-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const log = join(folder, "exec.log");
  const fixture = join(folder, "devin-test-bin");
  const other = join(folder, "other");
  const probe = join(folder, "probe.mjs");
  for (const file of [fixture, other]) writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  writeFileSync(probe, `
    import { spawn, spawnSync } from 'node:child_process';
    const [file, other] = process.argv.slice(2);
    const run = async (start, path) => {
      try { return await start(path); } catch (error) { return error.message; }
    };
    const launch = (path) => {
      const child = spawn(path, []);
      return new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
    };
    process.stdout.write(JSON.stringify([await run(launch, file), await run(launch, other), await run(spawnSync, file)]));
  `);
  for (const optIn of ["1", "0"]) {
    const result = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--import",
      new URL("../helpers/deny-exec-file.ts", import.meta.url).href, probe, fixture, other], {
      cwd: folder, env: { SUBSWITCH_TEST_EXEC_LOG: log, SUBSWITCH_TEST_DEVIN_FAKE: optIn },
      encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [optIn === "1" ? 0 : "spawn is disabled in this test process",
      "spawn is disabled in this test process", "spawnSync is disabled in this test process"]);
  }
});
