import { runDevinStep2Evidence } from "../helpers/devin-step2-evidence.js";

runDevinStep2Evidence([
  ["cancel-cut", "cancel", "pass"], ["list-permission-by-id", "roundtrip", "founder"], ["list-permission", "roundtrip", "founder"],
  ["other-server", "roundtrip", "founder"], ["no-list", "roundtrip", "pass"], ["one-list", "roundtrip", "pass"],
  ["protocol-unread", "cancel", "invalid"], ["protocol-text", "cancel", "founder"], ["protocol-tool", "cancel", "founder"],
  ["no-cancel-reply", "cancel", "founder"], ["exit-permission", "cancel", "founder"], ["quota-text", "slow", "founder"],
]);
