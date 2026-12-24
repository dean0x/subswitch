import { nativeCredential } from "../fixtures/native-profile.js";
/** Synthetic upstreams and credentials exercise scoped native admission in production wiring. */
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { describe, it } from "node:test";
import { loadConfig } from "../../src/config.js";
import {
  createProxyServer,
  listenServer,
} from "../../src/server.js";
import { buildTestDeps } from "../helpers/server-deps.js";
import { noopLogger } from "../../src/logger.js";
const FIXTURE_DEADLINE_MS = 3000;
async function withinFixtureDeadline<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("native lifecycle fixture timed out")),
          FIXTURE_DEADLINE_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + FIXTURE_DEADLINE_MS;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "native lifecycle fixture timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
async function fixture(
  options: {
    http?: (req: http.IncomingMessage, res: http.ServerResponse) => void;
    routed?: boolean;
    routedPaused?: boolean;
  } = {},
) {
  let httpCalls = 0,
    uploads = 0,
    routedCalls = 0;
  const routedStreams: {
    id: string;
    controller: ReadableStreamDefaultController<Uint8Array>;
  }[] = [];
  const backend = http.createServer((req, res) => {
    httpCalls++;
    req.resume();
    if (options.http) options.http(req, res);
    else res.end('{"synthetic":true}');
  });
  backend.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const address = backend.address();
  if (!address || typeof address === "string") throw new Error();
  const upstream = `http://127.0.0.1:${address.port}`;
  const loaded = loadConfig({
    configPath: "/synthetic/config.json",
    env: {},
    readFile: () =>
      JSON.stringify({
        configVersion: 2,
        // Lifecycle checks use normal connect budgets; passthrough tests cover short connect deadlines.
        anthropic: { baseUrl: upstream },
        ...(options.routed
          ? {
              accessProfiles: {
                code: {
                  provider: "codex",
                  product: "chatgpt-codex",

                  billing: "subscription",
                  account: "synthetic",
                  credential: nativeCredential("codex", "synthetic-code"),
                },
              },
              routes: {
                work: {
                  clients: ["claude-code"],
                  primary: { profile: "code", model: "gpt-6-sol", effort: "high" },
                },
              },
            }
          : {}),
      }),
  });
  if (!loaded.ok) throw new Error(loaded.error.message);
  const built = buildTestDeps(
    loaded.value.config,
    noopLogger,
    options.routed
      ? {
          fetchImpl: async () => {
            routedCalls++;
            if (options.routedPaused) {
              const id = `synthetic_${routedCalls}`;
              return new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    routedStreams.push({ id, controller });
                    controller.enqueue(
                      Buffer.from(
                        `data: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress", output: [] } })}\n\n`,
                      ),
                    );
                  },
                }),
                { headers: { "content-type": "text/event-stream" } },
              );
            }
            return new Response(
              [
                {
                  type: "response.created",
                  response: {
                    id: "synthetic",
                    status: "in_progress",
                    output: [],
                  },
                },
                {
                  type: "response.completed",
                  response: {
                    id: "synthetic",
                    status: "completed",
                    output: [],
                  },
                },
              ]
                .map((event) => `data: ${JSON.stringify(event)}\n\n`)
                .join(""),
              { headers: { "content-type": "text/event-stream" } },
            );
          },
        }
      : {},
  );
  if (!built.ok) throw new Error(built.error);
  const proxy = createProxyServer(built.value);
  proxy.on("request", (req) => {
    if (req.headers["x-synthetic-paused-upload"] === "yes")
      req.once("data", () => {
        uploads++;
      });
  });
  await listenServer(proxy, 0, "127.0.0.1");
  const local = proxy.address();
  if (!local || typeof local === "string") throw new Error();
  const base = `http://127.0.0.1:${local.port}`,
    routing = built.value.sharedRouting!;
  const control = async (path: string, body: unknown = {}) =>
    fetch(`${base}/__subswitch/actions${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-subswitch-capability": routing.actions.capability,
      },
      body: JSON.stringify(body),
    });
  const action = async () => {
    const response = await control("", { client: "claude-code", conversationId: "synthetic" });
    assert.equal(response.status, 201);
    return (await response.json()) as { id: string; ingressPrefix: string };
  };
  return {
    base,
    action,
    control,
    routing,
    get httpCalls() {
      return httpCalls;
    },
    get uploads() {
      return uploads;
    },
    get routedCalls() {
      return routedCalls;
    },
    routedStreams,
    async close() {
      routing.close();
      proxy.closeAllConnections();
      backend.closeAllConnections();
      await Promise.all(
        [proxy, backend].map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      );
    },
  };
}
const post = (
  rig: Awaited<ReturnType<typeof fixture>>,
  prefix: string,
) =>
  fetch(
    `${rig.base}${prefix}/v1/messages`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(
        {
              model: "claude-sonnet-5",
              messages: [{ role: "user", content: "synthetic" }],
            },
      ),
    },
  );
const translatedBody = {
  model: "work",
  messages: [{ role: "user", content: "synthetic" }],
  stream: false,
};
const completed = {
  type: "response.completed",
  response: { id: "resp_native", status: "completed", output: [] },
};

describe("Wave 1 native action lifecycle", () => {
  for (const operation of ["complete", "cancel"] as const) {
    it(`rejects native HTTP on a ${operation}d prefix before authentication or inference`, async () => {
      const rig = await fixture();
      try {
        const action = await rig.action();
        assert.equal(
          (await rig.control(`/${action.id}/${operation}`)).status,
          200,
        );
        const response = await post(rig, action.ingressPrefix);
        assert.equal(response.status, 409);
        await response.body?.cancel();
        assert.equal(rig.httpCalls, 0);
      } finally {
        await rig.close();
      }
    });
  }
  it(`cancels active native HTTP IO`, async () => {
    let upstreamClosed = false;
    const rig = await fixture({
      http: (_req, res) => {
        res.once("close", () => {
          upstreamClosed = true;
        });
        res.writeHead(200);
        res.write("first");
      },
    });
    try {
      const action = await withinFixtureDeadline(rig.action()),
        response = await withinFixtureDeadline(
          post(rig, action.ingressPrefix),
        ),
        reader = response.body!.getReader();
      assert.equal(response.status, 200);
      assert.equal(rig.httpCalls, 1);
      assert.equal(
        Buffer.from(
          (await withinFixtureDeadline(reader.read())).value!,
        ).toString(),
        "first",
      );
      assert.equal(
        (await withinFixtureDeadline(rig.control(`/${action.id}/cancel`)))
          .status,
        200,
      );
      await withinFixtureDeadline(
        assert.rejects(
          reader.read(),
          (error: unknown) =>
            error instanceof TypeError &&
            error.message === "terminated" &&
            error.cause instanceof Error &&
            "code" in error.cause &&
            error.cause.code === "UND_ERR_SOCKET",
        ),
      );
      await until(() => upstreamClosed);
    } finally {
      await rig.close();
    }
  });
  it(`closes native HTTP admission while draining its already admitted response`, async () => {
    let upstream: http.ServerResponse | undefined;
    const rig = await fixture({
      http: (_req, res) => {
        upstream = res;
        res.writeHead(200);
        res.write("first");
      },
    });
    try {
      const action = await rig.action(),
        response = await post(rig, action.ingressPrefix),
        reader = response.body!.getReader();
      await reader.read();
      assert.equal((await rig.control(`/${action.id}/complete`)).status, 200);
      const rejected = await post(rig, action.ingressPrefix);
      assert.equal(rejected.status, 409);
      await rejected.body?.cancel();
      assert.equal(rig.httpCalls, 1);
      await new Promise((resolve) => setTimeout(resolve, 40));
      upstream!.end("last");
      assert.equal(
        Buffer.from((await reader.read()).value!).toString(),
        "last",
      );
      assert.equal((await reader.read()).done, true);
    } finally {
      await rig.close();
    }
  });

  it("lets an already admitted translated upload finish after completion closes admission", async () => {
    const rig = await fixture({ routed: true });
    let request: http.ClientRequest | undefined;
    try {
      const action = await rig.action(),
        body = JSON.stringify(translatedBody);
      const received = new Promise<{
        status: number | undefined;
        body: string;
      }>((resolve, reject) => {
        request = http.request(
          `${rig.base}${action.ingressPrefix}/v1/messages`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": String(Buffer.byteLength(body)),
              "x-synthetic-paused-upload": "yes",
            },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.once("end", () =>
              resolve({
                status: response.statusCode,
                body: Buffer.concat(chunks).toString(),
              }),
            );
            response.once("error", reject);
          },
        );
        request.once("error", reject);
        request.write(body.slice(0, 10));
      });
      await until(() => rig.uploads === 1);
      assert.equal((await rig.control(`/${action.id}/complete`)).status, 200);
      const late = await post(rig, action.ingressPrefix);
      assert.equal(late.status, 409);
      await late.body?.cancel();
      request!.end(body.slice(10));
      const response = await received;
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(response.body).stop_reason, "end_turn");
      assert.equal(rig.routedCalls, 1);
      assert.equal(rig.httpCalls, 0);
    } finally {
      request?.destroy();
      await rig.close();
    }
  });

  for (const moment of ["auth", "usage"] as const)
    for (const operation of ["complete", "cancel"] as const)
      it(`${operation} during ${moment} preserves the admitted translated HTTP lifetime`, async () => {
        const rig = await fixture({ routed: true });
        let unblock!: () => void, entered!: () => void;
        const gate = new Promise<void>(resolve => { unblock = resolve; }),
          started = new Promise<void>(resolve => { entered = resolve; });
        if (moment === "auth") {
          const get = rig.routing.attempts.auth.get.bind(rig.routing.attempts.auth);
          rig.routing.attempts.auth.get = async (...args) => {
            const credential = await get(...args); entered(); await gate; return credential;
          };
        } else rig.routing.usage.refresh = async () => { entered(); await gate; return false; };
        try {
          const action = await rig.action();
          const httpResult = fetch(`${rig.base}${action.ingressPrefix}/v1/messages`, {
            method: "POST", headers: { "content-type": "application/json", "thread-id": "owned-child" },
            body: JSON.stringify(translatedBody),
          }).then(async response => ({ status: response.status, body: await response.text(), error: undefined }))
            .catch(error => ({ status: undefined, body: undefined, error }));
          await started;
          assert.equal((await rig.control(`/${action.id}/${operation}`)).status, 200);
          if (operation === "complete") {
            const late = await post(rig, action.ingressPrefix); assert.equal(late.status, 409); await late.body?.cancel();
          }
          unblock();
            const result = await httpResult;
            if (operation === "complete") { assert.equal(result.status, 200); assert.equal(JSON.parse(result.body!).stop_reason, "end_turn"); }
            else assert.ok(result.error);
          assert.equal(rig.routedCalls, operation === "complete" ? 1 : 0);
          assert.equal(rig.httpCalls, 0);
        } finally { unblock(); await rig.close(); }
      });

  it("drains sixteen distinct admitted Messages branches after completion", async () => {
    const rig = await fixture({ routed: true, routedPaused: true });
    try {
      const action = await rig.action();
      const responses = await withinFixtureDeadline(Promise.all(Array.from({ length: 16 }, (_, index) =>
        fetch(`${rig.base}${action.ingressPrefix}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "thread-id": `branch-${index}` },
          body: JSON.stringify({ ...translatedBody, stream: true }),
        }),
      )));
      assert.deepEqual(responses.map(response => response.status), Array(16).fill(200));
      assert.equal(rig.routedCalls, 16);
      assert.equal((await rig.control(`/${action.id}/complete`)).status, 200);
      for (const { id, controller } of rig.routedStreams) {
        controller.enqueue(Buffer.from(`data: ${JSON.stringify({ ...completed,
          response: { ...completed.response, id },
        })}\n\n`));
        controller.close();
      }
      const streams = await withinFixtureDeadline(Promise.all(responses.map(response => response.text())));
      for (const wire of streams) {
        assert.doesNotMatch(wire, /^event: error$/m);
        assert.equal(wire.match(/^event: message_stop$/gm)?.length, 1);
      }
    } finally {
      await rig.close();
    }
  });
});
