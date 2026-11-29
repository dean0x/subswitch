import assert from "node:assert/strict";
import { it } from "node:test";
import { main } from "../../e2e/gates/explicit-messages-live-check.js";

for (const gate of ["CI", "no stdin TTY", "no stdout TTY", "wrong phrase", "valid phrase"] as const) {
  it(`refuses live mode before any work with ${gate}`, async (t) => {
    const out = t.mock.fn<(line: string) => void>();
    const run = t.mock.fn(async () => false);
    const ask = t.mock.fn(async () => gate === "wrong phrase" ? "wrong phrase" :
      "start the explicit Messages live check: 4 Anthropic requests, no retries or refresh");
    const io = { env: gate === "CI" ? { CI: "" } : {}, stdinIsTTY: gate !== "no stdin TTY",
      stdoutIsTTY: gate !== "no stdout TTY", run, ask, out };

    assert.equal(await main(["--live"], io), 2);
    assert.equal(run.mock.callCount(), 0);
    assert.deepEqual(out.mock.calls.map(call => call.arguments), [["The explicit Messages probe supports dry runs only."]]);
    assert.equal(ask.mock.callCount(), 0);
  });
}
