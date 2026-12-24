import { test } from "node:test";
import { runCrashSweep } from "../helpers/codex-config-repair-process.js";

test("recovers after a real stop during copy close or stage creation", async t => {
  await runCrashSweep(t, "stage");
});
