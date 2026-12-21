import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { recordNetwork } from "../../helpers/network-recorder.js";

const log = process.env["SUBSWITCH_TEST_EXEC_LOG"];
assert.ok(log);
const name = "SUBSWITCH_ZAI_API_KEY";
const record = (event: string) => appendFileSync(log, `${event}\n`);
process.env = new Proxy(process.env, { get(target, property, receiver) {
  if (property === name) record("zai env read");
  return Reflect.get(target, property, receiver);
} });
assert.ok(process.env[name]);
record("zai env control done");
recordNetwork(record);
