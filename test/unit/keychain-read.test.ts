import assert from "node:assert/strict";
import { it } from "node:test";
import { classifyExecError } from "../../src/keychain-read.js";

const fakeValue = "FAKE-KEYCHAIN-VALUE";

for (const [name, fields, code] of [
  ["item not found (44, reported, not live)", { code: 44 }, "missing"],
  ["user canceled (128, reported, not live)", { code: 128 }, "denied"],
  ["interaction not allowed (36, reported, not live)", { code: 36 }, "denied"],
  ["authorization failed (51, reported, not live)", { code: 51 }, "denied"],
  ["exec buffer overflow", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, "output_too_large"],
  ["unknown status", { code: 1 }, "exec_failed"],
  ["unexpected execution error", { code: "ENOENT" }, "exec_failed"],
  ["signal end", { code: null, killed: true, signal: "SIGKILL" }, "exec_failed"],
  ["reported status with a signal", { code: 44, signal: "SIGTERM" }, "exec_failed"],
] as const) {
  it(`returns a fixed code for ${name} without access to stderr`, () => {
    let stderrReads = 0;
    const failure = Object.assign(new Error(fakeValue), fields, { stdout: fakeValue });
    Object.defineProperty(failure, "stderr", { get: () => { stderrReads++; return fakeValue; } });
    assert.equal(classifyExecError(failure), code);
    assert.equal(stderrReads, 0);
  });
}

it("maps a value that is not an error object to the fixed fail-closed code", () => {
  for (const cause of [null, undefined, "failed", 44, {}]) assert.equal(classifyExecError(cause), "exec_failed");
});
