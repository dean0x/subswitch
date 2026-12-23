import { runDevinStep2Scenarios } from "../helpers/devin-step2-scenarios.js";

runDevinStep2Scenarios([
  "different", "absent", "no-tool-wait", "UPH", "UHP", "PUH", "PHU", "HUP", "HPU",
  "quota", "open-permission", "end-permission", "permission-title", "wide-thoughts",
], { concurrency: 4 });
