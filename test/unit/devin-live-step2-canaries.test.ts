import assert from "node:assert/strict";
import { it } from "node:test";
import { step2Support } from "../../e2e/gates/devin-live-check.js";
import { runStep2 } from "../../e2e/gates/devin-live-step2.js";
import { runDevinStep2Scenarios, setup } from "../helpers/devin-step2-scenarios.js";

runDevinStep2Scenarios([
  "edit", "unseen", "no-edit", "one-builtin", "no-builtins", "failed-edit", "failed-read",
  "empty-edit", "unknown-end", "late-edit", "late-exec", "other-tool", "all-repeat",
], { concurrency: 4 });

it("does not pass a canary if a process stays in its group", async t => {
  const { io, root } = await setup(t);
  const groups = new Set<number>();
  t.after(() => { for (const pid of groups) step2Support.signalGroup(pid, "SIGTERM"); });
  const report = await runStep2(root, "dry-run", io.env, root, "swe-1-6-slow", "group-stays", { ...step2Support,
    signalGroup: (pid, signal) => {
      if (signal === 0) return step2Support.signalGroup(pid, signal);
      groups.add(pid);
      try { return process.kill(pid, signal); } catch { return false; }
    },
  });
  assert.equal(report.checks.edit, "founder");
});
