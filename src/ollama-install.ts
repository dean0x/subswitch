import { addAbortListener } from "node:events";
import { resolveTrustedAppBundle, resolveTrustedAppCli, resolveTrustedHomebrewCli, type AppBundleTrustFs } from "./binary-trust.js";
import type { OllamaInstallKind } from "./ollama-errors.js";
import type { OllamaHttpFailure } from "./ollama-http.js";
import type { OllamaStartContext, OllamaStartDeps } from "./ollama-start-gate.js";
import { err, ok, type Result } from "./result.js";

const APP = "/Applications/Ollama.app";
const DEFAULT_ADDRESS = "127.0.0.1:11434";
const POLL_MS = 250;
const POLL_PROBE_MS = 3_000;
const MAX_POLLS = 120_000 / POLL_MS;

export type OllamaLaunchPlan =
  | { readonly kind: "app_bundle"; readonly launcher: "app"; readonly command: "/usr/bin/open";
      readonly args: readonly ["-j", "-a", string] }
  | { readonly kind: OllamaInstallKind; readonly launcher: "server"; readonly command: string;
      readonly args: readonly ["serve"] };

export function detectOllamaInstall(address: string, fs: AppBundleTrustFs): Result<OllamaLaunchPlan, "binary_missing"> {
  const options = { allowMacApplications: true };
  const app = fs.platform === "darwin" ? resolveTrustedAppBundle(APP, fs, options) : undefined;
  if (app?.ok === true) {
    const { bundle } = app.value;
    if (address === DEFAULT_ADDRESS) return ok({ kind: "app_bundle", launcher: "app", command: "/usr/bin/open", args: ["-j", "-a", bundle] });
    const cli = resolveTrustedAppCli(`${bundle}/Contents/Resources/ollama`, fs, options);
    if (cli.ok) return ok({ kind: "app_bundle", launcher: "server", command: cli.value, args: ["serve"] });
  }
  for (const prefix of ["/usr/local", "/opt/homebrew"] as const) {
    const plain = resolveTrustedAppCli(`${prefix}/bin/ollama`, fs, options);
    const cli = plain.ok ? plain : resolveTrustedHomebrewCli(prefix, "ollama", fs);
    if (!cli.ok) continue;
    let kind: OllamaInstallKind = "other";
    if (app?.ok === true && cli.value.startsWith(`${app.value.bundle}/`)) kind = "app_bundle";
    else if (prefix === "/opt/homebrew" || cli.value.startsWith("/usr/local/Cellar/")) kind = "homebrew";
    return ok({ kind, launcher: "server", command: cli.value, args: ["serve"] });
  }
  return err("binary_missing");
}

export type OllamaSpawn = (plan: OllamaLaunchPlan, context: OllamaStartContext) =>
  Promise<Result<{ readonly exited: () => boolean } | undefined, "start_failed">>;
export type OllamaStartFailure = "not_installed" | "too_old" | "not_ollama" | "owner_refused" | "owner_unverified" | "listener_exposed";
export type OllamaProbeFault = OllamaHttpFailure | { readonly code: "too_old" };
type StartClock = Pick<OllamaStartDeps<OllamaStartFailure>, "now" | "after">;

export function connectRefused(failure: OllamaProbeFault): boolean {
  return failure.code === "unreachable" && failure.connectCause === "refused";
}

function startFault(failure: OllamaProbeFault): OllamaStartFailure | "start_failed" {
  switch (failure.code) {
    case "owner_refused": case "owner_unverified": case "listener_exposed": case "too_old": return failure.code;
    case "bad_reply": return "not_ollama";
    default: return "start_failed";
  }
}

function waitForPoll(clock: StartClock, { signal, deadline }: OllamaStartContext): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => { cancel(); abort[Symbol.dispose](); resolve(); };
    const abort = addAbortListener(signal, finish);
    const cancel = clock.after(Math.max(0, Math.min(POLL_MS, deadline - clock.now())), finish);
  });
}

export function createOllamaStart(
  clock: StartClock, install: () => ReturnType<typeof detectOllamaInstall>, spawn: OllamaSpawn,
  probe: (context: OllamaStartContext) => Promise<Result<string, OllamaProbeFault>>,
): OllamaStartDeps<OllamaStartFailure | "start_failed" | "aborted" | "start_timeout">["start"] {
  return async (context, reportTimeout) => {
    // A request can wait before it enters the gate. Prove the port still needs a start.
    const before = await probe(context);
    if (before.ok) return ok(undefined);
    if (!connectRefused(before.error)) return err(startFault(before.error));
    const plan = install();
    if (!plan.ok) return err("not_installed");
    if (context.signal.aborted || !context.allowed()) return err("aborted");
    // The injected implementation must repeat this check if it waits before spawn.
    const launched = await spawn(plan.value, context);
    if (!launched.ok) return launched;
    let timeoutCause: "start_timeout" | "not_ollama" | "owner_unverified" = "start_timeout";
    for (let poll = 0; poll < MAX_POLLS && clock.now() < context.deadline; poll++) {
      if (context.signal.aborted || !context.allowed()) return err("aborted");
      await waitForPoll(clock, context);
      if (clock.now() >= context.deadline) break;
      if (context.signal.aborted || !context.allowed()) return err("aborted");
      const exitedBeforeProbe = launched.value?.exited() === true;
      const ready = await probe({ ...context, deadline: Math.min(context.deadline, clock.now() + POLL_PROBE_MS) });
      if (clock.now() >= context.deadline) break;
      if (context.signal.aborted || !context.allowed()) return err("aborted");
      if (ready.ok) return ok(undefined);
      if (exitedBeforeProbe && connectRefused(ready.error)) return err("start_failed");
      switch (ready.error.code) {
        case "bad_reply": timeoutCause = "not_ollama"; break;
        case "owner_unverified": timeoutCause = "owner_unverified"; break;
        case "unreachable": case "timeout": timeoutCause = "start_timeout"; break;
        default: return err(startFault(ready.error));
      }
      reportTimeout?.(timeoutCause);
    }
    return err(timeoutCause);
  };
}
