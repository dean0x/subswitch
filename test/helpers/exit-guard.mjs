// Stop a test file that stays alive after its last test, for example because a failed clean-up skipped a close.
// Do not use --test-force-exit: on Node 22 it can lose test results and still exit 0.
import { after } from "node:test";
import { isMainThread } from "node:worker_threads";

const LIMIT_MS = 10_000;

// Only a test file reports to an outer run. Worker threads load this preload again.
if (isMainThread && process.env.NODE_TEST_CONTEXT === "child-v8") {
  after(() => {
    setTimeout(() => {
      console.error(`The test file stayed alive after its last test. Open: ${process.getActiveResourcesInfo().join(", ")}`);
      process.exit(1);
    }, LIMIT_MS).unref();
  });
}
