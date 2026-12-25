import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { isPlainObject } from "../../src/plain-object.js";
import { fixture } from "../helpers/cursor-live-dry-run.js";

it("refuses the first send when the go file cannot be used up", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "cursor-consume-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const sendTrace = join(parent, "sends");
  await writeFile(sendTrace, "", { mode: 0o600 });
  const site = await fixture({ parent, consumeGo: () => false, sdk: { sendTrace } });
  t.after(site.remove);
  const report = await site.run();
  assert.deepEqual([report.success, report.code], [false, "go_consume_failed"]);
  assert.deepEqual(report.scenarios.map(({ id, code }) => [id, code]), [["L1", "go_consume_failed"]]);
  assert.equal((await readFile(sendTrace)).length, 0, "No send can reach the SDK.");
});

it("stops part 2 when the relay reply names another model", async (t) => {
  const site = await fixture({ part: 2 });
  t.after(site.remove);
  const stringify = JSON.stringify;
  // Change the model in the wire reply, not the model of the request or SDK chat.
  t.mock.method(JSON, "stringify", (value: unknown, replacer?: ((key: string, item: unknown) => unknown) | (string | number)[] | null,
    space?: string | number) => {
    const reply = isPlainObject(value) && value["type"] === "message_start" && isPlainObject(value["message"])
      ? { ...value, message: { ...value["message"], model: "cursor-grok-4.6-low" } } : value;
    return typeof replacer === "function" ? stringify(reply, replacer, space) : stringify(reply, replacer, space);
  });
  const report = await site.run();
  assert.deepEqual([report.success, report.code], [false, "model_changed"]);
  assert.deepEqual(report.scenarios.map(({ id, code, guard }) => [id, code, guard?.stopped]), [["E1", "model_changed", null]]);
});
