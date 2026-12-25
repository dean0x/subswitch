import { spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import { resolve } from "node:path";

const probe = process.argv[2];
const host = probe === "simulated" ? "api2.cursor.sh" : "127.0.0.1";
const catches = async (run) => {
  try { await run(); return "allowed"; }
  catch (error) { return error.code; }
};
const socket = () => new Promise((_, reject) => {
  const child = connect({ host, port: 1 });
  child.once("error", reject).once("connect", () => child.destroy(new Error("unexpected connection")));
});
const program = () => spawnSync(resolve("no-such-program"), [], { shell: false });
const codes = probe === "program" ? [await catches(program)] : [await catches(socket), await catches(() => lookup(host))];
process.stdout.write(JSON.stringify(codes));
