import assert from "node:assert/strict";
import { it } from "node:test";
import { aliasesByProvider, loadConfig } from "../../src/config.js";
import { buildRoutingTable, invalidQualifiedModelError, MODEL_REGISTRY, resolveModel } from "../../src/models.js";

const routing = (aliases: Record<string, string> = {}) => {
  const loaded = loadConfig({ env: {}, globalConfigPath: false, readFile: () => "{}" });
  assert.ok(loaded.ok);
  return buildRoutingTable(MODEL_REGISTRY, { ...aliasesByProvider(loaded.value.config), devin: aliases });
};

for (const id of ["swe", "opus", "swe-2-flash-medium"]) {
  it(`TP-38 resolves devin:${id}`, () => {
    assert.deepEqual(resolveModel(routing().table, `devin:${id}`), { kind: "resolved", target: { id, provider: "devin" } });
  });
}

it("TP-38 rejects a malformed qualified ID with a local 400", () => {
  const result = resolveModel(routing().table, "devin:swe/bad");
  assert.deepEqual(result, { kind: "invalid_qualified", provider: "devin" });
  assert.equal(invalidQualifiedModelError(undefined, "devin").status, 400);
});

it("TP-39 TP-121 keeps bare names reserved and resolves qualified aliases in one hop", () => {
  const { table } = routing({ fast: "other", other: "swe" });
  for (const name of ["opus", "sonnet", "haiku", "fast"]) assert.deepEqual(resolveModel(table, name), { kind: "unresolved" });
  assert.deepEqual(resolveModel(table, "devin:fast"), { kind: "resolved", target: { id: "other", provider: "devin" } });
});

for (const [alias, target] of [["opus", "swe"], ["fast", "haiku"], ["bad/id", "swe"], ["fast", "codex:swe"]] as const) {
  it(`TP-39 TP-122 reports invalid alias ${alias} → ${target}`, () => {
    const { table, rejectedAliases } = routing({ [alias]: target });
    assert.deepEqual(rejectedAliases, [{ alias, target }]);
    assert.deepEqual(resolveModel(table, `devin:${alias}`), /^[a-z]+$/.test(alias)
      ? { kind: "resolved", target: { id: alias, provider: "devin" } }
      : { kind: "invalid_qualified", provider: "devin" });
  });
}
