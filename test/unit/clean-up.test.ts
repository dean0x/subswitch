import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { cleanUp } from "../helpers/clean-up.js";

test("runs the newest clean-up step first, and runs each step after a fault", async () => {
  const hooks: (() => unknown)[] = [];
  const context: Pick<TestContext, "after"> = { after: hook => { hooks.push(hook as () => unknown); } };
  const order: string[] = [];
  cleanUp(context, () => order.push("remove the folder"));
  cleanUp(context, async () => { order.push("close the upstream"); throw new Error("fixture fault"); });
  cleanUp(context, () => order.push("close the relay"));
  assert.equal(hooks.length, 1);
  await assert.rejects(async () => hooks[0]?.(), /fixture fault/);
  assert.deepEqual(order, ["close the relay", "close the upstream", "remove the folder"]);
});
