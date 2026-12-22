import { createServer } from "node:net";
import { parentPort, workerData } from "node:worker_threads";

const server = createServer();
server.listen(0, "127.0.0.1", () => {
  parentPort.postMessage(server.address().port);
  // TCP can connect while this thread cannot accept the socket.
  Atomics.wait(new Int32Array(workerData), 0, 0, 5_000);
});
