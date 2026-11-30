import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { it } from "node:test";
import { CursorRegistry, registeredRunner } from "../../src/cursor-registry.js";
import type { CursorArgv, CursorProcess, CursorRunner, WorkspaceDir } from "../../src/cursor-runner.js";
import { err, ok } from "../../src/result.js";

const uuid = "12345678-1234-1234-1234-123456789abc";
const workspace = (id = uuid) => ({ cwd: `/state/cursor/3210/${id}`,
  configDir: `/state/cursor-config/3210/${id}` }) as WorkspaceDir;
const forms = [
  { kind: "run", model: "composer-2.5", workspace: workspace() },
  { kind: "run", model: "composer-2.5", workspace: workspace(), resume: uuid },
  { kind: "mcp-enable", workspace: workspace() },
  { kind: "mcp-list" }, { kind: "models" }, { kind: "status" }, { kind: "version" },
] as const satisfies readonly CursorArgv[];

const shuttingDown = err("relay_shutting_down");
const exited = ok({ code: 0, signal: null });
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const fixture = (overrides: Partial<ConstructorParameters<typeof CursorRegistry>[0]> = {}) => {
  const events: string[] = [];
  const registry = new CursorRegistry({ maxConcurrentRuns: 8,
    removeWorkspace: ({ cwd, configDir }) => { events.push(cwd, configDir); },
    conversations: { closeAll: () => { events.push("chat map"); } },
    usage: { flush: () => { events.push("flush"); } }, ...overrides });
  return { registry, events };
};

const fakeRunner = (registry: CursorRegistry, kill: (form: CursorArgv) => void = () => {}) => {
  const starts: CursorArgv[] = [];
  const exits: Array<() => void> = [];
  const runner = registeredRunner({ start: (form) => {
    starts.push(form);
    return ok({ stdin: new PassThrough(), stdout: new PassThrough(), stderr: Promise.resolve(ok(Buffer.alloc(0))),
      exited: new Promise((resolve) => { exits.push(() => resolve(exited)); }), killGroup: () => kill(form) });
  } }, registry);
  return { runner, starts, exits };
};

it("refuses every command form with a fixed failure as soon as shutdown starts", async () => {
  const { registry } = fixture();
  const { runner, starts } = fakeRunner(registry);
  const closed = registry.closeAll(3000);
  assert.deepEqual(forms.map(runner.start), forms.map(() => shuttingDown));
  assert.deepEqual(starts, []);
  await closed;
});

it("stops every live form and waits for their exits before workspace cleanup", async () => {
  const { registry, events } = fixture();
  const { runner, starts, exits } = fakeRunner(registry, ({ kind }) => { events.push(kind); });
  assert.deepEqual(forms.map((form) => runner.start(form).ok), forms.map(() => true));
  assert.deepEqual(starts, forms);
  const closed = registry.closeAll(3000);
  await nextTurn();
  assert.deepEqual(events, ["run", "run", "mcp-enable", "mcp-list", "models", "status", "version"]);
  for (const exit of exits.slice(0, -1)) exit();
  await nextTurn();
  assert.equal(events.includes("chat map"), false);
  exits.at(-1)?.();
  await closed;
  assert.deepEqual(events.slice(-2), ["chat map", "flush"]);
});

it("does not stop a group which exited or track a start that failed", async () => {
  const { registry, events } = fixture();
  const { runner, exits } = fakeRunner(registry, () => { events.push("stop"); });
  assert.equal(runner.start({ kind: "status" }).ok, true);
  exits[0]?.();
  await nextTurn();
  const failed: CursorRunner = { start: () => err("binary_missing") };
  assert.deepEqual(registeredRunner(failed, registry).start({ kind: "version" }), err("binary_missing"));
  await registry.closeAll(3000);
  assert.deepEqual(events, ["chat map", "flush"]);
});

it("caps live groups at the run limit plus one shared preflight slot and reuses an exited slot", async () => {
  const { registry } = fixture({ maxConcurrentRuns: 1 });
  const { runner, starts, exits } = fakeRunner(registry);
  assert.equal(runner.start(forms[0]).ok, true);
  assert.equal(runner.start({ kind: "mcp-list" }).ok, true);
  assert.deepEqual(runner.start({ kind: "status" }), err("concurrent_runs_exceeded"));
  assert.equal(starts.length, 2);
  exits[0]?.();
  await nextTurn();
  assert.equal(runner.start({ kind: "status" }).ok, true);
});

it("removes both unadopted folders once from request cleanup and skips adopted workspaces", async () => {
  const { registry, events } = fixture();
  const dropped = workspace();
  const adopted = workspace("22345678-1234-1234-1234-123456789abc");
  assert.equal(registry.registerWorkspace(dropped).ok, true);
  assert.equal(registry.registerWorkspace(adopted).ok, true);
  registry.adoptWorkspace(adopted);
  await Promise.all([registry.removeWorkspace(dropped), registry.removeWorkspace(dropped)]);
  assert.deepEqual(events, [dropped.cwd, dropped.configDir]);
  await registry.closeAll(3000);
  assert.deepEqual(events, [dropped.cwd, dropped.configDir, "chat map", "flush"]);
});

it("takes no workspace or usage record after close and removes both folders of each unadopted workspace", async () => {
  const { registry, events } = fixture();
  const work = workspace();
  assert.equal(registry.registerWorkspace(work).ok, true);
  const closed = registry.closeAll(3000);
  assert.deepEqual(registry.registerWorkspace(workspace("22345678-1234-1234-1234-123456789abc")), shuttingDown);
  assert.deepEqual(registry.registerLeg(), shuttingDown);
  assert.equal(registry.closeAll(3000), closed);
  await closed;
  assert.deepEqual(events, [work.cwd, work.configDir, "chat map", "flush"]);
});

it("caps unadopted workspaces and outstanding usage records at the configured run limit", async () => {
  const { registry } = fixture({ maxConcurrentRuns: 1 });
  const first = workspace();
  const second = workspace("22345678-1234-1234-1234-123456789abc");
  assert.equal(registry.registerWorkspace(first).ok, true);
  assert.deepEqual(registry.registerWorkspace(second), err("concurrent_runs_exceeded"));
  const leg = registry.registerLeg();
  assert.ok(leg.ok);
  assert.deepEqual(registry.registerLeg(), err("concurrent_runs_exceeded"));
  leg.value();
  leg.value();
  await registry.removeWorkspace(first);
  assert.equal(registry.registerLeg().ok, true);
  assert.equal(registry.registerWorkspace(second).ok, true);
});

it("waits for every usage record after group exit and flushes only after cleanup", async () => {
  let removed = (): void => {};
  const removal = new Promise<void>((resolve) => { removed = resolve; });
  const { registry, events } = fixture({ removeWorkspace: ({ cwd, configDir }) => {
    events.push(cwd, configDir);
    return removal;
  } });
  const work = workspace();
  registry.registerWorkspace(work);
  const { runner, exits } = fakeRunner(registry, () => { events.push("stop"); });
  runner.start(forms[0]);
  const legs = [registry.registerLeg(), registry.registerLeg()];
  const closed = registry.closeAll(3000);
  await nextTurn();
  assert.deepEqual(events, ["stop"]);
  exits[0]?.();
  await nextTurn();
  assert.deepEqual(events, ["stop"]);
  for (const leg of legs) {
    assert.ok(leg.ok);
    assert.deepEqual(events, ["stop"]);
    leg.value();
    await nextTurn();
  }
  assert.deepEqual(events, ["stop", work.cwd, work.configDir, "chat map"]);
  removed();
  await closed;
  assert.deepEqual(events, ["stop", work.cwd, work.configDir, "chat map", "flush"]);
});

for (const [bound, wait] of [[3000, 500], [2100, 100]] as const) {
  it(`waits at most ${wait} ms for usage when the total bound is ${bound} ms`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { registry, events } = fixture();
    const { runner, exits } = fakeRunner(registry);
    runner.start(forms[0]);
    registry.registerLeg();
    const closed = registry.closeAll(bound);
    await nextTurn();
    t.mock.timers.tick(2000);
    exits[0]?.();
    await nextTurn();
    t.mock.timers.tick(wait - 1);
    await nextTurn();
    assert.deepEqual(events, []);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.deepEqual(events, ["chat map", "flush"]);
    await closed;
  });
}

it("starts all cleanup stages within the shutdown bound even if process exit, removal and flush do not settle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: string[] = [];
  const pending = new Promise<void>(() => {});
  const { registry } = fixture({ removeWorkspace: () => { events.push("remove"); return pending; },
    conversations: { closeAll: () => { events.push("chat map"); return pending; } },
    usage: { flush: () => { events.push("flush"); return pending; } } });
  registry.registerWorkspace(workspace());
  const { runner } = fakeRunner(registry, () => { events.push("stop"); });
  runner.start(forms[0]);
  let done = false;
  const closed = registry.closeAll(3000).then(() => { done = true; });
  await nextTurn();
  t.mock.timers.tick(2999);
  await nextTurn();
  assert.equal(done, false);
  assert.deepEqual(events, ["stop"]);
  t.mock.timers.tick(1);
  await nextTurn();
  assert.equal(done, true);
  assert.deepEqual(events, ["stop", "remove", "chat map", "flush"]);
  await closed;
});

it("continues shutdown after exceptions and rejections at its injected boundaries", async () => {
  const events: string[] = [];
  const failure = new Error("injected failure");
  const { registry } = fixture({
    removeWorkspace: async () => { events.push("remove"); throw failure; },
    conversations: { closeAll: () => { events.push("chat map"); throw failure; } },
    usage: { flush: async () => { events.push("flush"); throw failure; } },
  });
  registry.registerWorkspace(workspace());
  let reject: (cause: unknown) => void = () => {};
  const promise = new Promise<Awaited<CursorProcess["exited"]>>((_, fail) => { reject = fail; });
  const { runner } = fakeRunner(registry, () => { events.push("second group"); });
  const started = runner.start({ kind: "version" });
  assert.ok(started.ok);
  const failing = registeredRunner({ start: () => ok({ ...started.value, exited: promise,
    killGroup: () => { events.push("first group"); reject(failure); throw failure; } }) }, registry);
  failing.start({ kind: "status" });
  const closed = registry.closeAll(0);
  await closed;
  assert.deepEqual(events, ["second group", "first group", "remove", "chat map", "flush"]);
});
