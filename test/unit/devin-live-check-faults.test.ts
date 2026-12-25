import { describe } from "node:test";
import { runDevinLiveCheckFaults } from "../helpers/devin-live-check-scenarios.js";

describe("step 1 simulated CLI", { concurrency: 4 }, () => {
  runDevinLiveCheckFaults(["permission", "elicitation", "client_method", "non_json", "hang"]);
});
