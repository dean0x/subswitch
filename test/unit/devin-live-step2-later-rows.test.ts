import { runDevinStep2Evidence } from "../helpers/devin-step2-evidence.js";

// Each case differs in one row. Every other row passes.
runDevinStep2Evidence([
  ["serial", "parallel", "fail", ["separate_calls", 5]],
  ["slow-extra", "slow", "fail", ["extra_call", 5]],
  ["sequence-order", "sequence", "fail", ["other_order", 5]],
  ["reply-limit", "slow", "invalid", ["reply_limit", 6]],
  ["request-timeout", "slow", "invalid", ["request_timeout", 6]],
  ["relay-stop", "slow", "invalid", ["relay_stop", 6]],
  ["no-edit", "edit", "not_seen", ["not_tried", 6]],
]);
