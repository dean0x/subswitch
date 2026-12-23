import { runDevinStep2Scenarios } from "../helpers/devin-step2-scenarios.js";

runDevinStep2Scenarios([
  "edit", "unseen", "no-edit", "one-builtin", "no-builtins", "failed-edit", "failed-read",
  "empty-edit", "unknown-end", "late-edit", "late-exec", "other-tool", "all-repeat",
], { concurrency: 4 });
