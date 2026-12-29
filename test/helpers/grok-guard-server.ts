import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { TestContext } from "node:test";
import { GROK_GUARD_PATH } from "../../src/grok-contract.js";
import { createGrokGuard, GROK_GUARD_HEADER, GROK_EVENT_HEADER, type GrokGuard } from "../../src/grok-guard.js";
import type { LogFields, Logger } from "../../src/logger.js";
import { cleanUp } from "./clean-up.js";

export const listen = async (t: TestContext, server: Server, port = 0): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  cleanUp(t, () => closeServer(server));
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null, "The test server must have a port");
  return address.port;
};

export const closeServer = async (server: Server): Promise<void> => {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
};

export interface LogRow { readonly event: string; readonly fields: LogFields | undefined }

/** A guard behind a real server on this machine. */
export const serveGuard = async (t: TestContext) => {
  const rows: LogRow[] = [];
  const logger: Logger = { log: (_level, event, fields) => { rows.push({ event, fields }); } };
  const guard: GrokGuard = createGrokGuard({ logger });
  const server = createServer((req, res) => { void guard.handle(req, res); });
  const port = await listen(t, server);
  return { guard, server, port, rows };
};

export interface Post {
  readonly secret?: string | undefined;
  readonly event?: string | undefined;
  readonly method?: string;
  readonly path?: string;
  readonly body?: string;
}

export const post = async (port: number, { secret, event, method = "POST", path = GROK_GUARD_PATH, body }: Post) => {
  const reply = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, signal: AbortSignal.timeout(5_000),
    headers: {
      ...(secret === undefined ? {} : { [GROK_GUARD_HEADER]: secret }),
      ...(event === undefined ? {} : { [GROK_EVENT_HEADER]: event }),
    },
    ...(method === "GET" || method === "HEAD" ? {} : { body: body ?? "{}" }),
  });
  return { status: reply.status, text: await reply.text() };
};
