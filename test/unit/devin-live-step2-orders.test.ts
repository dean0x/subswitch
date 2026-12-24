import { runDevinStep2Scenarios } from "../helpers/devin-step2-scenarios.js";

runDevinStep2Scenarios([
  "different", "unnamed", "id-first", "UPH", "UHP", "PUH", "PHU", "HUP", "HPU",
  "quota", "permission-title", "wide-thoughts", "direct", "wrapper-only", "live-form",
], { concurrency: 4 });
