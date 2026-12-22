import assert from "node:assert/strict";
import { test } from "node:test";
import { CursorConversations, type CursorConversationData } from "../../src/cursor-conversations.js";
import { CURSOR_ERRORS } from "../../src/cursor-errors.js";
import { cursorSystemDigest, cursorToolDigest, hashCursorHistory, splitCursorResume } from "../../src/cursor-history.js";
import type { WorkspaceDir } from "../../src/cursor-runner.js";

const model = "cursor:fixture-model";
const user = (content: string) => ({ role: "user", content });
const history = (reply: string) => [user("same first message"), { role: "assistant", content: reply }];
const getValue = <T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T => {
  assert.equal(result.ok, true);
  return result.value;
};
const systemDigest = () => cursorSystemDigest("fixture instructions");
const tools = [{ name: "fixture_tool", input_schema: { type: "object" } }];
const digestOf = (list: Parameters<typeof cursorToolDigest>[0]) => getValue(cursorToolDigest(list));
const location = (id: number): WorkspaceDir => ({ cwd: `/fixture/workspaces/${id}`, configDir: `/fixture/config/${id}` }) as WorkspaceDir;
const entry = (id: number, reply = `reply ${id}`): CursorConversationData => ({
  history: getValue(hashCursorHistory(model, history(reply))), chatId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
  workspace: location(id), pendingIds: [], lateSiblingNames: [], tokenSum: 17,
  systemDigest: systemDigest(), toolDigest: digestOf(tools), toolNames: new Set(["fixture_tool"]),
});
const request = (reply: string) => ({ ...getValue(splitCursorResume(model, [...history(reply), user("continue")])),
  systemDigest: systemDigest(), toolDigest: digestOf(tools), tools, found: new Set<string>() });
const setup = (maxConversations = 3) => {
  let now = 0;
  const evicted: WorkspaceDir[] = [];
  const chats = new CursorConversations({ maxConversations, conversationIdleMs: 100,
    now: () => now, onEvict: (workspace) => { evicted.push(workspace); } });
  return { chats, evicted, advance: (ms: number) => { now += ms; } };
};

test("the same first turn can resume only the matching full history", async () => {
  const { chats } = setup();
  assert.equal(await chats.insert(entry(1)), true);
  assert.equal(await chats.insert(entry(2)), true);
  assert.deepEqual(getValue(chats.acquire(request("reply 1"))).entry.workspace, location(1));
  assert.deepEqual(getValue(chats.acquire(request("reply 2"))).entry.workspace, location(2));
  assert.deepEqual(chats.acquire(request("unknown reply")), { ok: false, error: "history_mismatch" });
});

test("an equal history disables both chats even if one leaves the map", async () => {
  const { chats, evicted } = setup(2);
  assert.equal(await chats.insert(entry(1)), true);
  assert.equal(await chats.insert(entry(2, "reply 1")), true);
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "history_unusable" });
  assert.equal(await chats.insert(entry(3)), true);
  assert.deepEqual(evicted, [location(1)]);
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "history_unusable" });
});

test("a changed system digest gives its own fixed 400 without taking the lock", async () => {
  const { chats } = setup();
  await chats.insert(entry(1));
  const changed = chats.acquire({ ...request("reply 1"), systemDigest: cursorSystemDigest("different instructions") });
  assert.deepEqual(changed, { ok: false, error: "system_text_changed" });
  assert.equal(CURSOR_ERRORS[changed.error].status, 400);
  assert.match(CURSOR_ERRORS[changed.error].text, /Start a new session, or use \/compact\.$/);
  assert.equal(chats.acquire(request("reply 1")).ok, true);
});

test("a changed tool list gives its own fixed 400 without taking the lock", async () => {
  const { chats } = setup();
  await chats.insert(entry(1));
  const changed = chats.acquire({ ...request("reply 1"), toolDigest: digestOf([{ name: "other_tool" }]), tools: [{ name: "other_tool" }] });
  assert.deepEqual(changed, { ok: false, error: "tool_list_changed" });
  assert.equal(CURSOR_ERRORS[changed.error].status, 400);
  assert.match(CURSOR_ERRORS[changed.error].text, /Start a new session, or use \/compact\.$/);
  assert.equal(chats.acquire(request("reply 1")).ok, true);
});

const grown = (found: readonly string[]) => {
  const list = [...tools, { name: "found_tool" }];
  return { ...request("reply 1"), toolDigest: digestOf(list), tools: list, found: new Set(found) };
};

test("a tool that a search found needs a new chat, and the old chat stays usable until its replacement", async () => {
  const { chats, evicted } = setup(1);
  await chats.insert(entry(1));
  assert.deepEqual(chats.acquire(grown([])), { ok: false, error: "tool_list_changed" });
  const failed = getValue(chats.acquire(grown(["found_tool"])));
  assert.equal(failed.restart, true);
  assert.deepEqual(chats.acquire(grown(["found_tool"])), { ok: false, error: "busy_chat" });
  failed.finish({ type: "not_started" });
  const lease = getValue(chats.acquire(grown(["found_tool"])));
  await lease.replace();
  lease.finish({ type: "not_started" });
  assert.deepEqual(evicted, [location(1)]);
  assert.deepEqual(chats.acquire(grown(["found_tool"])), { ok: false, error: "history_mismatch" });
  assert.equal(await chats.insert(entry(2)), true);
  assert.equal(getValue(chats.acquire(request("reply 2"))).restart, false);
});

test("only the owner can release a busy chat, and another chat can start", async () => {
  const { chats } = setup();
  await chats.insert(entry(1));
  await chats.insert(entry(2));
  const first = getValue(chats.acquire(request("reply 1")));
  const busy = chats.acquire(request("reply 1"));
  assert.deepEqual(busy, { ok: false, error: "busy_chat" });
  assert.equal(CURSOR_ERRORS[busy.error].status, 429);
  assert.equal(CURSOR_ERRORS[busy.error].headers["x-should-retry"], "false");
  assert.equal(chats.acquire(request("reply 2")).ok, true);
  first.finish({ type: "not_started" });
  const second = getValue(chats.acquire(request("reply 1")));
  first.finish({ type: "partial" });
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "busy_chat" });
  second.finish({ type: "not_started" });
  assert.equal(chats.acquire(request("reply 1")).ok, true);
});

test("a partial reply invalidates the chat and keeps its workspace until cleanup", async () => {
  const { chats, evicted } = setup();
  await chats.insert(entry(1));
  getValue(chats.acquire(request("reply 1"))).finish({ type: "partial" });
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "history_unusable" });
  assert.deepEqual(evicted, []);
  await chats.closeAll();
  assert.deepEqual(evicted, [location(1)]);
});

test("a full reply advances history and retains the new pending IDs, late siblings, and token sum", async () => {
  const { chats } = setup();
  await chats.insert(entry(1));
  const next = entry(1, "next reply");
  getValue(chats.acquire(request("reply 1"))).finish({ type: "full", history: next.history,
    pendingIds: ["pending"], lateSiblingNames: ["late_tool"], tokenSum: 45 });
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "history_mismatch" });
  assert.deepEqual(chats.acquire(request("next reply")), { ok: false, error: "tool_results_mismatch" });
  const { entry: updated } = getValue(chats.acquire({ ...request("next reply"), turn: { role: "user", content: [
    { type: "tool_result", tool_use_id: "pending", content: "done" },
  ] } }));
  assert.deepEqual([updated.pendingIds, updated.lateSiblingNames, updated.tokenSum], [["pending"], ["late_tool"], 45]);
});

test("a collision while a chat is busy cannot restore usability on completion", async () => {
  const { chats } = setup();
  await chats.insert(entry(1));
  const lease = getValue(chats.acquire(request("reply 1")));
  await chats.insert(entry(2, "reply 1"));
  lease.finish({ type: "full", history: entry(1, "next reply").history, pendingIds: [], lateSiblingNames: [], tokenSum: 45 });
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "history_unusable" });
  assert.deepEqual(chats.acquire(request("next reply")), { ok: false, error: "history_unusable" });
});

test("a full reply that moves to an equal history disables both chats", async () => {
  const { chats } = setup(2);
  await chats.insert(entry(1));
  await chats.insert(entry(2));
  getValue(chats.acquire(request("reply 1"))).finish({ type: "full", history: entry(2).history,
    pendingIds: [], lateSiblingNames: [], tokenSum: 45 });
  assert.deepEqual(chats.acquire(request("reply 2")), { ok: false, error: "history_unusable" });
});

test("the map evicts the least recently used idle workspace before it grows past its cap", async () => {
  const { chats, evicted, advance } = setup(2);
  await chats.insert(entry(1));
  advance(1);
  await chats.insert(entry(2));
  advance(1);
  getValue(chats.acquire(request("reply 1"))).finish({ type: "not_started" });
  assert.equal(await chats.insert(entry(3)), true);
  assert.equal(chats.size, 2);
  assert.deepEqual(evicted, [location(2)]);
  assert.deepEqual(chats.acquire(request("reply 2")), { ok: false, error: "history_mismatch" });
});

test("idle age evicts through the remover but does not evict a busy chat", async () => {
  const { chats, evicted, advance } = setup(2);
  await chats.insert(entry(1));
  await chats.insert(entry(2));
  const busy = getValue(chats.acquire(request("reply 2")));
  advance(101);
  await chats.sweepIdle();
  assert.deepEqual(evicted, [location(1)]);
  assert.deepEqual(chats.acquire(request("reply 2")), { ok: false, error: "busy_chat" });
  busy.finish({ type: "not_started" });
  assert.equal(chats.acquire(request("reply 2")).ok, true);
});

test("a resume cannot acquire an expired history without a prior sweep", async () => {
  const { chats, evicted, advance } = setup();
  await chats.insert(entry(1));
  advance(101);
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "history_mismatch" });
  await chats.closeAll();
  assert.deepEqual(evicted, [location(1)]);
});

test("a full map does not evict a busy chat or take ownership of a new workspace", async () => {
  const { chats, evicted } = setup(1);
  await chats.insert(entry(1));
  getValue(chats.acquire(request("reply 1")));
  assert.equal(await chats.insert(entry(2, "reply 1")), false);
  assert.equal(chats.size, 1);
  assert.deepEqual(evicted, []);
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "history_unusable" });
});

test("a duplicate chat ID cannot install a second workspace for the same chat", async () => {
  const { chats, evicted } = setup();
  const original = entry(1);
  await chats.insert(original);
  assert.equal(await chats.insert({ ...entry(2), chatId: original.chatId }), false);
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "history_unusable" });
  assert.deepEqual(chats.acquire(request("reply 2")), { ok: false, error: "history_mismatch" });
  await chats.closeAll();
  assert.deepEqual(evicted, [location(1)]);
});

test("overlapping inserts cannot exceed the slot cap while an eviction is pending", async () => {
  let release: (() => void) | undefined;
  const removal = new Promise<void>((resolve) => { release = resolve; });
  const evicted: WorkspaceDir[] = [];
  const chats = new CursorConversations({ maxConversations: 1, conversationIdleMs: 100, now: () => 0,
    onEvict: (workspace) => { evicted.push(workspace); return removal; } });
  await chats.insert(entry(1));
  const first = chats.insert(entry(2));
  const second = chats.insert(entry(3));
  assert.ok(release);
  release();
  assert.deepEqual(await Promise.all([first, second]), [true, false]);
  assert.equal(chats.size, 1);
  assert.deepEqual(evicted, [location(1)]);
});

test("closeAll removes each owned workspace once and refuses late lease updates and inserts", async () => {
  const { chats, evicted } = setup();
  await chats.insert(entry(1));
  await chats.insert(entry(2));
  const lease = getValue(chats.acquire(request("reply 1")));
  await Promise.all([chats.closeAll(), chats.closeAll()]);
  lease.finish({ type: "not_started" });
  assert.equal(await chats.insert(entry(3)), false);
  assert.deepEqual(chats.acquire(request("reply 1")), { ok: false, error: "relay_shutting_down" });
  assert.equal(chats.size, 0);
  assert.deepEqual(evicted, [location(1), location(2)]);
});

test("closeAll attempts the other workspace even if a removal fails", async () => {
  const calls: WorkspaceDir[] = [];
  const chats = new CursorConversations({ maxConversations: 2, conversationIdleMs: 100, now: () => 0,
    onEvict: (workspace) => {
      calls.push(workspace);
      if (calls.length === 1) return Promise.reject(new Error("fixture removal failure"));
    } });
  await chats.insert(entry(1));
  await chats.insert(entry(2));
  await chats.closeAll();
  assert.deepEqual(calls, [location(1), location(2)]);
  assert.equal(chats.size, 0);
});

test("the map enforces positive safe integer limits", () => {
  for (const [maxConversations, conversationIdleMs] of [[0, 100], [1, 0], [Infinity, 100], [1, 0.5]] as const) {
    assert.throws(() => new CursorConversations({ maxConversations, conversationIdleMs, now: () => 0,
      onEvict: () => {} }), { code: "ERR_ASSERTION" });
  }
});
