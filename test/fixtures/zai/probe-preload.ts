import "../../helpers/keychain-guard.mjs";
import assert from "node:assert/strict";
import { appendFileSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { recordNetwork } from "../../helpers/network-recorder.js";

const log = process.env["PROBE_TEST_LOG"];
assert.ok(log);
const record = (event: string) => appendFileSync(log, `${event}\n`);
let socket: string | undefined;
recordNetwork(record, path => {
  const parent = dirname(path);
  if (basename(path) !== "relay.sock" || dirname(parent) !== realpathSync(tmpdir()) || !basename(parent).startsWith("zai-")) return false;
  if (socket !== undefined) return path === socket;
  assert.equal(resolve(path), path);
  assert.equal(statSync(parent).mode & 0o777, 0o700);
  const config = join(parent, "probe.json");
  assert.equal(statSync(config).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { providers: {
    zai: { enabled: true, region: "international" }, kimi: { enabled: false }, cursor: { enabled: false },
  }, codexIngress: { enabled: false } });
  const folders = readdirSync(parent).filter(name => name.startsWith("client-"));
  assert.equal(folders.length, 1);
  const client = join(parent, folders[0] ?? "");
  assert.equal(statSync(client).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(client), ["package.json"]);
  const fixture = join(client, "package.json");
  assert.equal(statSync(fixture).mode & 0o777, 0o600);
  assert.match(readFileSync(fixture, "utf8"), /^\{"name":"probe-[a-f0-9-]{36}"\}$/);
  record(`scratch ${parent}`);
  socket = path;
  return true;
});
record("preload");
