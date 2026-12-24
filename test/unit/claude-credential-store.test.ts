import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, stat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createClaudeCredentialStore } from "../../src/claude-auth.js";

describe("native Claude credential persistence", () => {
  it("atomically replaces a credential file with private permissions and no temporary residue", async () => {
    const directory = await mkdtemp(join(tmpdir(), "subswitch-store-"));
    try {
      const path = join(directory, "credentials.json");
      await writeFile(path, '{"old":true}', { mode: 0o644 });
      const store = createClaudeCredentialStore({ authFile: path });
      assert.equal(await store.read(), '{"old":true}');
      await store.write('{"new":"private fixture"}');
      assert.equal(await store.read(), '{"new":"private fixture"}');
      assert.equal((await stat(path)).mode & 0o777, 0o600);
      assert.deepEqual(await readdir(directory), ["credentials.json"]);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
