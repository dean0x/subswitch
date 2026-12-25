// A fake CLI for the process tests. Its only child is another copy of this file. Each copy ends by itself after a time limit.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [mode, marker = ""] = process.argv.slice(2);
const copy = (name, options) => spawn(process.execPath, [fileURLToPath(import.meta.url), name, marker], options);

if (mode === "stops-on-term") {
  process.on("SIGTERM", () => process.exit(0));
  console.log("descendant ready");
  process.stdin.resume();
} else if (mode === "survivor") {
  process.on("SIGTERM", () => {
    writeFileSync(marker, "stopped");
    process.exit(0);
  });
  setTimeout(() => process.exit(2), 10_000);
  process.send("ready");
} else if (mode === "ignores-term") {
  process.on("SIGTERM", () => {});
  setTimeout(() => process.exit(2), 7_000);
  copy("stops-on-term", { stdio: ["pipe", "inherit", "ignore"] })
    .on("exit", (code, signal) => console.log(JSON.stringify({ code, signal })));
} else if (mode === "held-pipe" || mode === "normal-close") {
  const detached = mode === "held-pipe";
  const child = copy("survivor", { detached, stdio: ["ignore", "ignore", detached ? "inherit" : "ignore", "ipc"] });
  if (detached) {
    process.on("SIGTERM", () => {});
    setTimeout(() => process.exit(2), 9_000);
  }
  child.once("message", () => {
    console.log(child.pid);
    child.disconnect();
    child.unref();
  });
} else {
  process.exitCode = 3;
}
