// TEMPORARY CI diagnostic for #164. Remove before the final head.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { test } from "node:test";
import { writeHandoverRequest } from "../../src/relay-record.js";
import { SUBSWITCH_VERSION } from "../../src/version.js";
import { CLI_ENTRY, cliChildFolders } from "../helpers/cli-child.js";

const facts = (path: string) => {
  const out: Record<string, unknown> = { path };
  try {
    const real = realpathSync(path);
    const l = lstatSync(real);
    out.real = real;
    out.uid = l.uid;
    out.mode = (l.mode & 0o7777).toString(8);
    out.file = l.isFile();
    const parent = statSync(dirname(real));
    out.parentUid = parent.uid;
    out.parentMode = (parent.mode & 0o7777).toString(8);
  } catch (e) { out.error = String(e); }
  return out;
};

test("DIAG runner launch path facts", async () => {
  const { home } = await cliChildFolders();
  try {
    const result = await writeHandoverRequest(29911, home, {
      targetPid: process.pid, nonce: "ab".repeat(16), requesterPid: process.pid,
      requestedAt: new Date().toISOString(), expectedVersion: SUBSWITCH_VERSION,
      execPath: process.execPath, entry: CLI_ENTRY,
    });
    console.log("DIAG " + JSON.stringify({
      node: process.version, uid: process.getuid?.(), umask: process.umask().toString(8),
      exec: facts(process.execPath), entry: facts(CLI_ENTRY), home: facts(home),
      result: result.ok ? "ok" : result.error,
    }));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
