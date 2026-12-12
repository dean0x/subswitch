import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { CursorArgv, CursorProcess, WorkspaceDir } from "../../src/cursor-runner.js";
import { createCursorSignIn } from "../../src/cursor-sign-in.js";
import { ok } from "../../src/result.js";

const workspace = (id: string): WorkspaceDir => ({ cwd: `/work/${id}`, configDir: `/config/${id}` }) as WorkspaceDir;

const fixture = () => {
  const starts: CursorArgv[] = [];
  const children: { readonly reply: (text: string) => void }[] = [];
  const check = createCursorSignIn({ start: (form) => {
    starts.push(form);
    const stdout = new PassThrough();
    let finish = (exit: Awaited<CursorProcess["exited"]>): void => { void exit; };
    const exited = new Promise<Awaited<CursorProcess["exited"]>>(resolve => { finish = resolve; });
    const reply = (text: string) => { stdout.end(text); finish(ok({ code: 0, signal: null })); };
    children.push({ reply });
    return ok({ stdin: new PassThrough(), stdout, stderr: Promise.resolve(ok(Buffer.alloc(0))), exited,
      killGroup: () => reply("") });
  } });
  return { check, starts, children };
};

test("shares only concurrent checks for the same Cursor workspace and detects a later sign-out", async () => {
  const { check, starts, children } = fixture();
  const chat = workspace("chat");
  const first = check(chat);
  const concurrent = check(chat);
  await Promise.resolve();
  children.forEach(child => child.reply("Logged in\n"));
  assert.deepEqual(await Promise.all([first, concurrent]), ["signed in", "signed in"]);
  assert.deepEqual(starts, [{ kind: "status", workspace: chat }]);

  const later = check(chat);
  await Promise.resolve();
  children[1]?.reply("Not logged in\n");
  assert.equal(await later, "signed out");
  assert.deepEqual(starts, [{ kind: "status", workspace: chat }, { kind: "status", workspace: chat }]);
});

test("checks a new Cursor sign-in on the next request without restart", async () => {
  const { check, starts, children } = fixture();
  const chat = workspace("chat");
  const absent = check(chat);
  await Promise.resolve();
  children[0]?.reply("Not logged in\n");
  assert.equal(await absent, "signed out");
  const current = check(chat);
  await Promise.resolve();
  children[1]?.reply("Logged in\n");
  assert.equal(await current, "signed in");
  assert.equal(starts.length, 2);
});

test("does not share sign-in evidence across Cursor workspaces", async () => {
  const { check, starts, children } = fixture();
  const left = check(workspace("left"));
  const right = check(workspace("right"));
  await Promise.resolve();
  const bothStarted = children.length === 2;
  children[0]?.reply("Logged in\n");
  assert.equal(await left, "signed in");
  children[1]?.reply("Not logged in\n");
  assert.equal(await right, "signed out");
  assert.equal(bothStarted, false);
  assert.deepEqual(starts.map(form => form.kind), ["status", "status"]);
});

test("does not start a status check for a cancelled caller", async () => {
  const { check, starts } = fixture();
  assert.equal(await check(workspace("cancelled"), AbortSignal.abort()), "unknown");
  assert.deepEqual(starts, []);
});
