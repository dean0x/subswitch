import type { CheckCode } from "../../e2e/gates/cursor-live-check.js";
import { count, one, quiet, testRefusal, type RefusalCase, type Send } from "../helpers/cursor-live-refusals.js";

const pair: Send = [["counted", "first"], ["read", "first", "a", "alpha.txt"], ["read", "first", "b", "beta.txt"],
  ["results"], ...count(1)];
const finished: readonly [string, string, CheckCode][] = [
  ["an answer with one word absent", "wrong-answer", "answer"],
  ["a needed tool not used", "no-tool", "tools_missing"],
  ["no later text", "no-later", "later_text"],
  ["different usage counts", "wrong-usage", "usage_mismatch"],
  ["no usage record", "no-usage", "usage_mismatch"],
  ["no final observation", "no-observation", "observer_missing"],
  ["non-JSON output", "invalid-json", "client_output"],
  ["a second result", "second-result", "client_output"],
  ["no result", "no-result", "answer"],
];
const cases: readonly RefusalCase[] = [
  ...finished.map(([name, mode, code]) => ({ name, mode, code, sends: 1, scripts: one(mode === "no-tool" ? [...count(1), ...quiet] : pair) })),
  { name: "wrong Bearer key", mode: "bad-key", code: "auth", sends: 0 },
  { name: "other endpoint", mode: "bad-endpoint", code: "endpoint", sends: 0 },
  { name: "request cap", mode: "request-cap", code: "request_cap", sends: 0, statuses: "200\n".repeat(24) },
  { name: "scenario deadline", code: "timeout", sends: 1, limitMs: 240_000, scripts: one([["hang"]]) },
  { name: "whole-run deadline", code: "timeout", sends: 1, limitMs: 900_000, scripts: one([["hang"]]) },
];

for (const c of cases) testRefusal(c);
