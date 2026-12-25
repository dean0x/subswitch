import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { createInterface } from "node:readline";
import "../helpers/network-guard.mjs";

const channel = new Socket({ fd: 3, readable: true, writable: true });
createInterface({ input: channel }).on("line", (line) => {
  const { kind, generation, operationId } = JSON.parse(line);
  const reply = (kind) => channel.write(`${JSON.stringify({ generation, operationId, kind })}\n`);
  if (kind === "hello") reply("ready");
  if (kind === "create") reply("ack");
  if (kind === "shutdown" || kind === "check") {
    if (kind === "shutdown") reply("ack");
    const mode = readFileSync("exit-mode", "utf8");
    channel.end();
    setTimeout(() => { process.exitCode = 0; }, mode === "soon" ? 150 : 30_000);
  }
});
