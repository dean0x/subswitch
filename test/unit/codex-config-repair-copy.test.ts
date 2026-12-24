import { test } from "node:test";
import { runCrashSweep } from "../helpers/codex-config-repair-process.js";

test("recovers after a real stop during copy checks, creation or sync", async t => {
  await runCrashSweep(t, "copy-write");
});
