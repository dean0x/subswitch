import type { ProviderConfigs, providerState } from "./config.js";
import { checkDevinState } from "./devin-workspace.js";
import { GROK_GUARD_PROGRAMS } from "./grok-contract.js";
import type { GrokErrorCode } from "./grok-errors.js";
import type { GrokInstall, GrokRunner } from "./grok-runner.js";
import { withGrokCommandFolders } from "./grok-workspace.js";
import { err, type Result } from "./result.js";

export interface GrokCommandDeps {
  readonly stateDir: string;
  /** The type gives no way to start a chat. */
  readonly runner: (binaryPath: string | undefined) => Pick<GrokRunner, "checkLayout" | "checkVersion">;
  /** True when the path is a file that this user can run. */
  readonly executable: (path: string) => boolean;
}

type Layout = Result<GrokInstall, GrokErrorCode>;
type Version = Result<GrokInstall & { readonly version: string }, GrokErrorCode>;

export type GrokInspection =
  | { readonly kind: "grok-off" }
  | { readonly kind: "grok-auto"; readonly layout: Layout; readonly missing: readonly string[] }
  | { readonly kind: "grok"; readonly binaryPath: string | undefined; readonly version: Version; readonly missing: readonly string[] };

const unwired = err("controls_unavailable" as const);

/**
 * The local checks of the route for one state. No check reads a sign-in. An auto route starts no program, and
 * a configured route starts it only for its version.
 */
export const inspectGrok = async (
  state: ReturnType<typeof providerState>["kind"], slice: ProviderConfigs["grok"], deps: GrokCommandDeps | undefined,
): Promise<GrokInspection> => {
  if (state === "off" || state === "removed") return { kind: "grok-off" };
  const missing = GROK_GUARD_PROGRAMS.filter(path => deps !== undefined && !deps.executable(path));
  // Auto mode is not a choice of the user. Look at the install only.
  if (state === "auto") return { kind: "grok-auto", layout: deps?.runner(slice.binaryPath).checkLayout() ?? unwired, missing };
  const configured = (version: Version, binaryPath?: string) => ({ kind: "grok", binaryPath, version, missing } as const);
  if (deps === undefined) return configured(unwired);
  const outside = checkDevinState(deps.stateDir);
  if (!outside.ok) return configured(err(outside.error.code));
  const runner = deps.runner(slice.binaryPath);
  const layout = runner.checkLayout();
  if (!layout.ok) return configured(layout);
  const { binaryPath } = layout.value;
  const version = await withGrokCommandFolders(deps.stateDir, folders => runner.checkVersion(folders));
  if (version.ok) return configured(version, version.value.binaryPath);
  return configured(err(typeof version.error === "string" ? version.error : version.error.code), binaryPath);
};
