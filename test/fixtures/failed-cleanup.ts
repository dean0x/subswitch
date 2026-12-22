import assert from "node:assert/strict";
import { test } from "node:test";

test("leaves a handle open after a failed clean-up", t => {
  // The handle ends by itself, so a wrong test command can not leave this program alive.
  const handle = setTimeout(() => console.log("The open handle kept the program alive"), 20_000);
  t.after(() => assert.fail("Fixture clean-up fault"));
  // Node skips this hook, because the hook before it fails.
  t.after(() => clearTimeout(handle));
});
