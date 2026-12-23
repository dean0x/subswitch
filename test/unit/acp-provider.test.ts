import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { it } from "node:test";
import type { ProviderHandler } from "../../src/provider-handler.js";
import { err, ok } from "../../src/result.js";
import { createAcpProvider } from "../../src/server.js";

const request = () => {
  const req = new IncomingMessage(new Socket());
  return { req, res: new ServerResponse(req), raw: Buffer.from("{}") };
};

const send = async (view: ProviderHandler) => {
  const { req, res, raw } = request();
  await view.handleMessages(req, res, raw, {}, "sample");
  return res.statusCode;
};

const count = (view: ProviderHandler) => {
  const { req, res, raw } = request();
  view.handleCountTokens(req, res, raw);
  return res.statusCode;
};

interface Settings { readonly binaryPath: string }

const fixture = (close = async () => {}, ownedPort: () => number | undefined = () => 3142) => {
  const events: string[] = [];
  const starts: Array<() => void> = [];
  let exit = (): void => {};
  const exited = new Promise<ReturnType<typeof err<string>>>((resolve) => { exit = () => resolve(err("fixture exit")); });
  const provider = createAcpProvider(ownedPort, () => false, {
    createLeg: (settings: Settings, _ping, { prepare, onStart }) => ({
      async handleMessages(_req, res) {
        events.push(`message ${settings.binaryPath}`);
        const ready = await prepare();
        if (ready.ok) starts.push(onStart);
        else if (ready.error === "controls_unavailable") res.statusCode = 409;
      },
      handleCountTokens() { events.push(`count ${settings.binaryPath}`); },
      close,
    }),
    prepareLive: async (_port, settings, _sweep, groups) => {
      events.push(`prepare ${settings.binaryPath}`);
      groups.track(0x7fffffff, exited);
      return ok({});
    },
    restartSettings: (settings) => settings.binaryPath,
    replyShuttingDown: (res) => { res.statusCode = 503; },
  });
  return { provider, events, starts, exit, view: (binaryPath: string) => provider.viewFor({ binaryPath }, 100) };
};

it("keeps the first started settings and message leg but counts with the current view", async (t) => {
  const { provider, view, events, starts, exit } = fixture();
  t.after(exit);
  const first = view("first");
  const other = view("other");
  assert.equal(provider.restartOnly, undefined);
  await send(first);
  await send(other);
  assert.deepEqual(events, ["message first", "prepare first", "message other", "prepare other"]);
  assert.equal(starts.length, 2);
  starts[0]?.();
  starts[1]?.();
  assert.equal(provider.restartOnly, "first");

  events.length = 0;
  await send(other);
  count(other);
  assert.deepEqual(events, ["message first", "prepare first", "count other"]);
  await provider.close();
});

it("refuses messages and token counts as soon as close starts", async (t) => {
  let finish = (): void => {};
  const closing = new Promise<void>((resolve) => { finish = resolve; });
  const { provider, view, events, starts, exit } = fixture(() => closing);
  t.after(() => { finish(); exit(); });
  const active = view("active");
  await send(active);
  starts[0]?.();
  const stopped = provider.close();
  events.length = 0;
  assert.equal(await send(active), 503);
  assert.equal(count(active), 503);
  assert.deepEqual(events, []);
  finish();
  await stopped;
});

it("closes the groups after a rejected leg close and does not close the leg twice", async (t) => {
  const listeners = process.listenerCount("exit");
  const atClose: number[] = [];
  const fault = new Error("fixture leg close");
  const { provider, view, starts, exit } = fixture(async () => {
    atClose.push(process.listenerCount("exit"));
    throw fault;
  });
  t.after(exit);
  await send(view("active"));
  assert.equal(process.listenerCount("exit"), listeners + 1);
  starts[0]?.();
  const stopped = provider.close();
  assert.equal(provider.close(), stopped);
  await assert.rejects(stopped, (error: unknown) => error === fault);
  assert.deepEqual(atClose, [listeners + 1]);
  assert.equal(process.listenerCount("exit"), listeners);
});

it("does not prepare a leg without an owned port", async (t) => {
  const { provider, view, events, exit } = fixture(undefined, () => undefined);
  t.after(exit);
  assert.equal(await send(view("active")), 409);
  assert.deepEqual(events, ["message active"]);
  await provider.close();
});
