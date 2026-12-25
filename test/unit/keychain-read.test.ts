import assert from "node:assert/strict";
import { it } from "node:test";
import { classifyExecError } from "../../src/keychain-read.js";

const fakeValue = "FAKE-CLAUDE-KEYCHAIN-VALUE";

for (const [name, fields, code] of [
  ["item not found (44, reported, not live)", { code: 44 }, "missing"],
  ["user canceled (128, reported, not live)", { code: 128 }, "denied"],
  ["interaction not allowed (36, reported, not live)", { code: 36 }, "denied"],
  ["authorization failed (51, reported, not live)", { code: 51 }, "denied"],
  ["exec buffer overflow", { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, "output_too_large"],
  ["unknown status", { code: 1 }, "exec_failed"],
  ["unexpected execution error", { code: "ENOENT" }, "exec_failed"],
  ["an error with no code", {}, "exec_failed"],
  ["signal end", { code: null, killed: true, signal: "SIGKILL" }, "exec_failed"],
  ["reported status with a signal", { code: 44, signal: "SIGTERM" }, "exec_failed"],
] as const) {
  it(`gives a fixed code for ${name} and reads no process output`, () => {
    const failure = Object.assign(new Error(fakeValue), fields);
    for (const output of ["stdout", "stderr", "message"]) {
      Object.defineProperty(failure, output, { get: () => assert.fail(`Must not read ${output}`) });
    }
    assert.equal(classifyExecError(failure), code);
  });
}

it("gives the fail-closed code for a thrown value that is not an object", () => {
  for (const cause of [null, undefined, fakeValue, 44]) assert.equal(classifyExecError(cause), "exec_failed");
});
