import { createSocket } from "node:dgram";
import { lookup, resolve4 } from "node:dns";
import { lookup as lookupPromise } from "node:dns/promises";
import { once } from "node:events";
import { createServer, get, request } from "node:http";
import { get as getTls } from "node:https";
import { connect, createServer as createNetServer } from "node:net";
import { connect as connectTls } from "node:tls";
import { Worker } from "node:worker_threads";

// These addresses are for documentation only (RFC 5737). They have no host.
const HOST = "192.0.2.1";
// fetch refuses some low ports itself.
const PORT = 8080;
const attempts: Readonly<Record<string, () => unknown>> = {
  "net host": () => once(connect(PORT, HOST), "connect"),
  "net options": () => once(connect({ port: PORT, host: HOST }), "connect"),
  "any address": () => once(connect(PORT, "0.0.0.0"), "connect"),
  tls: () => once(connectTls({ port: PORT, host: HOST, servername: "fixture.invalid" }), "secureConnect"),
  http: () => once(get({ host: HOST, port: PORT }), "response"),
  "http write": () => {
    const sent = request({ host: HOST, port: PORT, method: "POST" });
    sent.end("fixture body");
    return once(sent, "response");
  },
  https: () => once(getTls("https://fixture.invalid/"), "response"),
  fetch: () => fetch(`http://${HOST}:${PORT}/`),
  "fetch name": () => fetch("https://fixture.invalid/", { method: "POST", body: "fixture body" }),
  "dns lookup": () => new Promise((done) => lookup("fixture.invalid", done)),
  "dns resolve": () => new Promise((done) => resolve4("fixture.invalid", done)),
  "dns promise": () => lookupPromise("fixture.invalid"),
  connect: () => { connect(PORT, process.argv[3] ?? "").on("error", () => {}).destroy(); },
  dgram: () => {
    const socket = createSocket("udp4");
    try { socket.send("fixture", PORT, HOST); } finally { socket.close(); }
  },
  worker: async () => {
    const worker = new Worker(new URL("./network-guard-worker.mjs", import.meta.url), { argv: [`http://${HOST}:${PORT}/`] });
    // In a worker thread, the guard sets the exit code of that worker only.
    process.exitCode = Number((await once(worker, "exit"))[0]);
  },
};

const mode = process.argv[2] ?? "";
if (mode === "local") {
  const server = createServer((_request, response) => { response.end("local"); }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("No port");
  const texts = [await (await fetch(`http://127.0.0.1:${address.port}/`)).text()];
  for (const socket of [connect(address.port, "127.0.0.1"), connect({ port: address.port, host: "127.0.0.1" })]) {
    await once(socket, "connect");
    socket.destroy();
    texts.push("connected");
  }
  server.closeAllConnections();
  server.close();
  const path = process.argv[3] ?? "";
  const unix = createNetServer((socket) => { socket.end("unix"); }).listen(path);
  await once(unix, "listening");
  const socket = connect(path);
  texts.push(String((await once(socket, "data"))[0]));
  unix.close();
  console.log(texts.join(" "));
} else {
  const attempt = attempts[mode];
  if (attempt === undefined) throw new Error("Unknown mode");
  // The caller of a real program can hide the fault. The run must fail all the same.
  try { await attempt(); } catch { /* The guard refuses the call. */ }
  console.log("continued");
}
