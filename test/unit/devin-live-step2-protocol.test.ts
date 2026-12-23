import { runDevinStep2Evidence } from "../helpers/devin-step2-evidence.js";

runDevinStep2Evidence([
  ["cancel-cut", "cancel", "pass"], ["list-permission-by-id", "roundtrip", "fail", "list_permission"],
  ["list-permission", "roundtrip", "fail", "list_permission"],
  ["other-server", "roundtrip", "fail", "list_form"], ["no-list", "roundtrip", "pass"], ["one-list", "roundtrip", "pass"],
  ["protocol-unread", "cancel", "invalid", "unreadable"], ["protocol-text", "cancel", "founder"], ["protocol-tool", "cancel", "founder"],
  ["no-cancel-reply", "cancel", "invalid", "no_cancel_reply"], ["exit-permission", "cancel", "invalid"], ["quota-text", "slow", "founder"],
]);
