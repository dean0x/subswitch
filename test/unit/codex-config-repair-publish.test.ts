import { test } from "node:test";
import { runCrashSweep } from "../helpers/codex-config-repair-process.js";

test("recovers after a real stop during the final checks or publish", async t => {
  await runCrashSweep(t, "publish");
});
