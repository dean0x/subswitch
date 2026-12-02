import assert from "node:assert/strict";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { runNamedClientCheck } from "../../e2e/gates/named-source-client-check.js";

const fixture = fileURLToPath(new URL("../fixtures/named-source-client.mjs", import.meta.url));
for (const variant of ["agent", "task", "bad-A", "bad-B"] as const) {
  it(`checks the named model from a fake client process: ${variant}`, { skip: process.platform !== "darwin", timeout: 15_000 }, async () => {
    const lines: string[] = [];
    const passed = await runNamedClientCheck(line => lines.push(line), { command: process.execPath, args: [fixture, variant] });
    assert.deepEqual({ passed, lines }, { passed: !variant.startsWith("bad-"), lines: [
      "claudeVersion=2.1.334",
      variant === "bad-A" ? "case=A result=fail model=unexpected" : "case=A result=pass model=live-check-named",
      variant === "bad-B" ? "case=B result=fail model=unexpected" : "case=B result=pass model=live-check-named",
    ] });
  });
}
