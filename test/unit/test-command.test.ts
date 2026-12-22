import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const root = fileURLToPath(new URL("../..", import.meta.url));
const { scripts } = z.object({ scripts: z.object({ test: z.string() }) })
  .parse(JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")));

test("the test command ends after a failed clean-up leaves a handle open", () => {
  const flags = scripts.test.split(" ").filter(part => part.startsWith("--test"));
  assert.ok(flags.includes("--test"));
  const env = { ...process.env };
  // This variable makes a nested test run report to the outer run.
  delete env["NODE_TEST_CONTEXT"];
  const run = spawnSync(process.execPath, ["--import", "tsx", ...flags, "test/fixtures/failed-cleanup.ts"],
    { cwd: root, env, encoding: "utf8", timeout: 25_000, killSignal: "SIGKILL" });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /Fixture clean-up fault/);
  assert.doesNotMatch(run.stdout, /The open handle kept the program alive/);
});
