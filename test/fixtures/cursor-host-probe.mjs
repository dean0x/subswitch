// A host that writes what it got from the relay to its working folder, and then answers hello and shutdown.
import { fstatSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";

const isNull = (fd) => fstatSync(fd).rdev === fstatSync(0).rdev && fstatSync(fd).isCharacterDevice();
const { env, argv, execArgv } = process;
const channel = new Socket({ fd: 3, readable: true, writable: true });
channel.on("end", () => process.exit(0));
let input = "";
channel.on("data", (chunk) => {
  input += chunk;
  const lines = input.split("\n");
  input = lines.pop();
  for (const line of lines) {
    const { kind, generation, operationId } = JSON.parse(line);
    if (kind === "hello") {
      writeFileSync("probe.json", JSON.stringify({ env, argv: argv.slice(1), execArgv, cwd: process.cwd(), ignored: [0, 1, 2].map(isNull) }));
    }
    const answer = { hello: "ready", create: "ack", shutdown: "ack" }[kind];
    if (answer !== undefined) channel.write(`${JSON.stringify({ generation, operationId, kind: answer })}\n`);
    if (kind === "shutdown") channel.end();
  }
});
