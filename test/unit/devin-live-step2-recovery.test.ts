import { runDevinStep2Evidence } from "../helpers/devin-step2-evidence.js";

// Each case differs in one row. Every other row passes.
runDevinStep2Evidence([
  ["elicitation", "roundtrip", "fail", ["elicitation", 5]],
  ["client-method", "roundtrip", "fail", ["client_method", 5]],
  ["call-form", "roundtrip", "fail", ["call_form", 5]],
  ["roundtrip-order", "roundtrip", "fail", ["other_order", 5]],
  ["roundtrip-batch", "roundtrip", "fail", ["other_order", 5]],
  ["roundtrip-extra", "roundtrip", "fail", ["extra_call", 6]],
  ["no-ready", "roundtrip", "fail", ["no_ready_text", 5]],
  ["direct-other-server", "parallel", "invalid", ["http_error", 6]],
  ["http-error", "roundtrip", "invalid", ["http_error", 6]],
]);
