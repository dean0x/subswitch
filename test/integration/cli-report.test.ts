import assert from "node:assert/strict";
import { it } from "node:test";
import { startRelayChild } from "../helpers/relay-child.js";

const cases = [
  ["auto", {}, [
    "  together  6 models  (not turned on)",
    "  kimi      4 models  (auto)",
    "  gemini    0 models  (removed)",
    "  cursor    4 models  (auto)",
    "  zai       3 models  (not turned on)",
  ]],
  ["off", { providers: {
    kimi: { enabled: false }, gemini: { enabled: false }, cursor: { enabled: false }, zai: { enabled: false },
  } }, [
    "  together  6 models  (not turned on)",
    "  kimi      4 models  (not turned on)",
    "  gemini    0 models  (removed); ignored keys: providers.gemini.enabled",
    "  cursor    0 models  (not turned on)",
    "  zai       3 models  (not turned on)",
  ]],
  ["configured", { providers: { kimi: {}, gemini: {}, cursor: { allowPaidModels: true }, together: {}, zai: {} } }, [
    "  together  6 models  → api.together.ai",
    "  kimi      4 models  → api.kimi.ai",
    "  gemini    0 models  (removed)",
    "  cursor    12 models  → Cursor CLI",
    "  zai       3 models  → api.z.ai",
  ]],
] as const;

for (const [mode, config, expected] of cases) {
  it(`shows the ${mode} provider rows in the serve banner`, async (t) => {
    const relay = await startRelayChild({ config, env: { NO_COLOR: "1", SUBSWITCH_LIMIT_RECORDING: "0" } });
    t.after(relay.cleanup);
    await relay.waitFor("run `subswitch doctor`");
    const rows = relay.stderr.split("\n");
    assert.equal(rows.filter(row => /^  zai terms:/.test(row)).length, mode === "configured" ? 1 : 0);
    assert.deepEqual(rows.filter((row) => /^  (together|kimi|gemini|cursor|zai) +\d+ models?/.test(row)), expected);
  });
}
