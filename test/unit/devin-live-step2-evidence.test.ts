import { runDevinStep2Evidence } from "../helpers/devin-step2-evidence.js";

runDevinStep2Evidence([
  ["read-status", "read", "founder"], ["read-text", "read", "founder"], ["read-thought", "read", "founder"],
  ["read-content", "read", "founder"], ["read-escaped", "read", "founder"], ["read-split", "read", "founder"],
  ["read-error", "read", "founder"], ["bad-line", "read", "invalid"], ["cut-line", "read", "invalid"],
  ["blocked-cut", "read", "pass"], ["blocked-cut-text", "read", "founder"],
]);
