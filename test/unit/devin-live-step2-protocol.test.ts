import { runDevinStep2Evidence } from "../helpers/devin-step2-evidence.js";

runDevinStep2Evidence([
  ["cancel-cut", "cancel", "pass"], ["list-permission-by-id", "roundtrip", "fail"], ["list-permission", "roundtrip", "fail"],
  ["other-server", "roundtrip", "fail"], ["no-list", "roundtrip", "pass"], ["one-list", "roundtrip", "pass"],
  ["protocol-unread", "cancel", "invalid"], ["protocol-text", "cancel", "founder"], ["protocol-tool", "cancel", "founder"],
  ["no-cancel-reply", "cancel", "invalid"], ["exit-permission", "cancel", "invalid"], ["quota-text", "slow", "founder"],
]);
