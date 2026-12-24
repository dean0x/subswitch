import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { buildDeps, createProxyServer, listenServer } from "./server.js";
import type { Config } from "./config.js";
import { KEY_PROVIDER_IDS, PROVIDER_KEY_SPECS } from "./api-key-specs.js";
import { readActionControl } from "./routing/action-control.js";
import { RoutingError } from "./routing/routing-types.js";

/** The sign-in names of the Cursor SDK, and the same names for Grok Build. The key table has no row for them. */
const CURSOR_KEY_ENV_NAMES = [
  "CURSOR_API_KEY", "CURSOR_API_KEY_FILE", "CURSOR_SERVICE_ACCOUNT_KEY", "CURSOR_AUTH_TOKEN", "CURSOR_AUTH_TOKEN_FILE",
  "GROK_BUILD_API_KEY", "GROK_BUILD_API_KEY_FILE", "GROK_BUILD_SERVICE_ACCOUNT_KEY", "GROK_BUILD_AUTH_TOKEN", "GROK_BUILD_AUTH_TOKEN_FILE",
] as const;

const providerKeyEnvNames: ReadonlySet<string> = new Set([
  ...KEY_PROVIDER_IDS.map(id => PROVIDER_KEY_SPECS[id].envName.toUpperCase()), ...CURSOR_KEY_ENV_NAMES,
]);

/** Copy the parent env for the native child. Omit all forms of each provider key name. The relay keeps its own env. */
export function childEnvWithoutProviderKeys(
  parent: Readonly<NodeJS.ProcessEnv>,
): NodeJS.ProcessEnv {
  const env = { ...parent };
  for (const name of Object.keys(env)) {
    if (providerKeyEnvNames.has(name.toUpperCase())) Reflect.deleteProperty(env, name);
  }
  return env;
}

/** One process group is one explicit action; interactive prompts share that action. */
export async function runAction(
  config: Config,
  client: "claude-code",
  native: string[],
  conversationId: string = randomUUID(),
  options: {
    readControl?: typeof readActionControl;
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  if (!native[0]) throw new RoutingError("native_command_required");
  const remote = await (options.readControl ?? readActionControl)(config.port);
  let local: ReturnType<typeof createProxyServer> | undefined;
  let router: import("./routing/shared-routing.js").SharedRouting | undefined;
  let port: number, capability: string;
  const control = async (path: string, body: unknown = {}) => {
    const response = await fetch(
      `http://127.0.0.1:${port}/__subswitch/actions${path}`,
      {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-subswitch-capability": capability,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new RoutingError("action_control_rejected", response.status);
    }
    return response.json() as Promise<{ id: string; ingressPrefix: string }>;
  };
  let actionId: string | undefined,
    closed = false,
    cancellationRequested = false,
    finishing: Promise<void> | undefined;
  const finish = (cancel: boolean): Promise<void> => {
    cancellationRequested ||= cancel;
    if (!actionId || closed) return Promise.resolve();
    if (!finishing)
      finishing = (async () => {
        const operation = cancellationRequested ? "cancel" : "complete";
        await control(`/${actionId}/${operation}`);
        // Cancellation can arrive while completion is closing admission. Cancel any
        // remaining attempts; state loss after successful completion means none remain.
        if (operation === "complete" && cancellationRequested) {
          try {
            await control(`/${actionId}/cancel`);
          } catch (error) {
            if (!(error instanceof RoutingError && error.status === 409))
              throw error;
          }
        }
        closed = true;
      })();
    return finishing;
  };
  try {
    if (remote) {
      port = remote.port;
      capability = remote.capability;
    } else {
      const deps = buildDeps(config);
      if (!deps.ok) throw new Error(deps.error);
      router = deps.value.sharedRouting!;
      local = createProxyServer(deps.value);
      const listening = await listenServer(local, 0, "127.0.0.1");
      if (!listening.ok) throw new Error("action_listener_failed");
      const address = local.address();
      if (!address || typeof address === "string")
        throw new Error("action_listener_failed");
      port = address.port;
      capability = router.actions.capability;
    }
    const action = await control("", {
      client,
      conversationId,
      ownerPid: process.pid,
    });
    if (
      !/^[a-f0-9-]{36}$/.test(action.id) ||
      action.ingressPrefix !== `/__subswitch/action/${action.id}/ingress`
    )
      throw new RoutingError("invalid_action_control_reply", 502);
    actionId = action.id;
    if (options.signal?.aborted) {
      await finish(true);
      return 130;
    }
    const base = `http://127.0.0.1:${port}${action.ingressPrefix}`;
    const env = childEnvWithoutProviderKeys(process.env);
    env["ANTHROPIC_BASE_URL"] = base;
    const group = process.platform !== "win32";
    const child = spawn(native[0], native.slice(1), {
      env,
      stdio: "inherit",
      detached: group,
    });
    let cancelled = false;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (group && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        /* Already exited. */
      }
    };
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      void finish(true).catch(() => undefined);
      kill("SIGTERM");
    };
    let force: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (cancelled) return;
      cancel();
      force = setTimeout(() => kill("SIGKILL"), 500).unref();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.once("SIGHUP", stop);
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted) stop();
    try {
      const code = await new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (c) => resolve(c ?? 130));
      });
      // The boundary ends after the native group; clear descendants before closing admission.
      if (group) kill("SIGKILL");
      await finish(cancelled || code !== 0);
      return cancelled ? 130 : code;
    } finally {
      clearTimeout(force);
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      process.off("SIGHUP", stop);
      options.signal?.removeEventListener("abort", stop);
    }
  } finally {
    await finish(true).catch(() => undefined);
    router?.close();
    if (local)
      await new Promise<void>((resolve) => local!.close(() => resolve()));
  }
}
