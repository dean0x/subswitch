import { runDevinStep2Evidence } from "../helpers/devin-step2-evidence.js";

runDevinStep2Evidence([
  ["cancel-cut", "cancel", "pass"], ["list-permission-by-id", "roundtrip", "fail", ["list_permission", 6]],
  ["list-permission", "roundtrip", "fail", ["list_permission", 6]],
  ["other-server", "roundtrip", "fail", ["list_form", 6]], ["no-list", "roundtrip", "pass"], ["one-list", "roundtrip", "pass"],
  ["protocol-unread", "cancel", "invalid", ["unreadable", 5]], ["protocol-text", "cancel", "founder"], ["protocol-tool", "cancel", "founder"],
  ["no-cancel-reply", "cancel", "invalid", ["no_cancel_reply", 5]], ["exit-permission", "cancel", "invalid"], ["quota-text", "slow", "founder"],
]);
