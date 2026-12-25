import { BAD, count, one, quiet, testRefusal, type RefusalCase } from "../helpers/cursor-live-refusals.js";

const cases: readonly RefusalCase[] = [
  { name: "foreign tool", code: "foreign_tool", sends: 1, scripts: one([["update", { type: "shell-tool-call-delta", command: BAD }]]) },
  { name: "wrong argument", code: "tool_call", sends: 1, scripts: one([["tool", "model", "r", "Read", { file_path: BAD }], ["hang"]]) },
  { name: "wrong result", code: "tool_result", sends: 1, mode: "wrong-result",
    scripts: one([["read", "model", "a", "alpha.txt"], ["read", "model", "b", "beta.txt"], ["hang"]]) },
  { name: "private prompt", code: "private_text", sends: 0, mode: "private", bad: `${BAD}@example.invalid` },
  { name: "foreign rule", code: "rule_text", sends: 0, mode: "rule", bad: `Bash(${BAD})` },
  { name: "send cap", code: "send_cap", sends: 8, mode: "send-cap",
    scripts: [{ sends: Array.from({ length: 9 }, () => [...count(1), ...quiet]) }] },
  { name: "model-call budget", code: "model_call_cap", sends: 4, mode: "call-cap",
    scripts: [{ sends: Array.from({ length: 5 }, () => quiet) }] },
  { name: "per-send model-call cap", code: "run_limit_reached", sends: 1, scripts: one(count(13)) },
  { name: "provider refusal", code: "provider_refusal", sends: 1,
    scripts: one([["reject", { code: "OPENAI", message: `blocked under the model provider's usage guidelines: ${BAD}` }]]) },
  { name: "usage limit", code: "usage_limit", sends: 1, scripts: one([["reject", { code: "PRO_USER_USAGE_LIMIT", message: BAD }]]) },
  { name: "refused host", code: "refused_host", sends: 1, scripts: one([["lookup", "127.0.0.1"], ["hang"]]) },
  { name: "program attempt", code: "program_start", sends: 1, sdk: { observerProgram: true }, scripts: one([["observeProgram"], ["hang"]]) },
  { name: "client error", code: "client_failed", sends: 0, mode: "client" },
  { name: "signal during the run", code: "interrupted", sends: 1, abort: true, scripts: one([["hang"]]) },
];

for (const c of cases) testRefusal(c);
