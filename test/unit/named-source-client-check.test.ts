import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { runNamedClientCheck } from "../../e2e/gates/named-source-client-check.js";

const fixture = fileURLToPath(new URL("../fixtures/named-source-client.mjs", import.meta.url));
for (const variant of ["agent", "task", "background", "bad-A", "bad-B", "wrong-prompt", "bad-notice", "duplicate-notice"] as const) {
  it(`checks the named model from a fake client process: ${variant}`, { skip: process.platform !== "darwin", timeout: 15_000 }, async () => {
    const lines: string[] = [];
    const passed = await runNamedClientCheck(line => lines.push(line), { command: process.execPath, args: [fixture, variant] });
    const passedA = variant !== "bad-A";
    const passedB = variant === "agent" || variant === "task" || variant === "background" || variant === "bad-A";
    const modelB = { "bad-B": "unexpected", "wrong-prompt": "none" };
    assert.deepEqual({ passed, lines }, { passed: passedA && passedB, lines: [
      "claudeVersion=2.1.334",
      passedA ? "case=A result=pass model=live-check-named" : "case=A result=fail model=unexpected",
      `case=B result=${passedB ? "pass" : "fail"} model=${variant === "bad-B" || variant === "wrong-prompt" ? modelB[variant] : "live-check-named"}`,
    ] });
  });
}
