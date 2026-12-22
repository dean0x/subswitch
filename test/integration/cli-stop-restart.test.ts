/** Integration tests for the arguments of the stop and restart commands. No case reaches a relay. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runCli } from "../helpers/cached-cli-child.js";

describe("CLI restart argument validation", { concurrency: 3 }, () => {
  it("lists restart and its two flags in the help output", async () => {
    const result = await runCli(["restart", "--help"]);
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /^  restart +\S/m);
    assert.match(result.stdout, /^Flags \(restart\):\n      --port <n> +\S[^\n]*\n      --by <label> +\S/m);
  });

  for (const [args, reason] of [
    [["extra"], /does not take positional arguments/],
    [["--detach"], /not valid for 'restart'/],
    [["--by", "first", "--by", "second"], /accepts --by only once/],
  ] as const) {
    it(`refuses restart ${args.join(" ")}`, async () => {
      const result = await runCli(["restart", "--port", "0", ...args]);
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, reason);
    });
  }
});

describe("CLI stop argument validation", { concurrency: 3 }, () => {
  for (const [args, message] of [
    [["stop", "--port", "23123", "extra"], /stop does not take positional arguments/],
    [["stop", "--port", "23123", "--by=PRIVATE INPUT"], /invalid --by/],
    [["stop", "--port", "23123", "--by=PRIVATE INPUT", "--by=ops"], /stop accepts --by only once/],
    [["stop", "--port", "65536"], /invalid --port/],
    [["stop", "--port", "23123", "--detach"], /flag '--detach' is not valid for 'stop'/],
    [["doctor", "--by=ops"], /flag '--by' is not valid for 'doctor'/],
  ] as const) {
    it(`refuses ${args.join(" ")}`, async () => {
      const result = await runCli([...args]);
      assert.equal(result.exitCode, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.stderr, /PRIVATE INPUT/);
    });
  }
});
