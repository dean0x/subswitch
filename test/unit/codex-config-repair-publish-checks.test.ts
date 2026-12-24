import { test } from "node:test";
import { runCrashSweep } from "../helpers/codex-config-repair-process.js";

test("recovers after a real stop during stage checks or early publish checks", async t => {
  await runCrashSweep(t, "publish-checks");
});
