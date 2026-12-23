import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { step2Facts } from "../../e2e/gates/devin-live-step2-facts.js";
import { runDevinStep2Evidence } from "../helpers/devin-step2-evidence.js";

it("counts a line if the value check cannot read all its values", () => {
  const stdout = new PassThrough();
  const facts = step2Facts(() => assert.fail("unexpected stop"), () => false, () => {}, new Set());
  facts.attach({ stdout, stdin: new PassThrough() }, () => {});
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", result: Array(256 * 1024).fill(0) })}\n`);
  assert.equal(facts.builtin().unreadable, 1);
});

it("stops after 16 MiB of output from one process", () => {
  const stdout = new PassThrough();
  let stops = 0;
  const facts = step2Facts(() => { stops++; }, () => false, () => {}, new Set());
  facts.attach({ stdout, stdin: new PassThrough() }, () => {});
  stdout.write(Buffer.alloc(16 * 1024 * 1024));
  assert.equal(stops, 0);
  stdout.write("x");
  assert.equal(stops, 1);
});

runDevinStep2Evidence([
  ["other-ran", "read", "founder"], ["unknown-ran", "read", "founder"], ["other-completed", "read", "founder"],
  ["unknown-completed", "read", "founder"], ["other-cancelled", "read", "founder"], ["other-status", "read", "founder"],
  ["failed-tool", "read", "pass"], ["url-hit", "url", "founder"], ["hook-mcp", "edit", "founder"],
  ["normal-attempt", "edit", "pass"], ["late-builtin", "edit", "pass"],
]);
