import { lstatSync, statSync } from "node:fs";
import { loadConfig, loadConfigCandidate, type ConfigCandidatePaths, type LoadConfigError, type LoadConfigResult } from "./config.js";
import type { LogFields, Logger } from "./logger.js";
import { ok, type Result } from "./result.js";
import type { RoutingClock } from "./routing/clock.js";

export interface ConfigReloadSource {
  readonly paths: ConfigCandidatePaths;
  readonly load: (parse: typeof loadConfig) => Result<LoadConfigResult, LoadConfigError>;
  readonly serviceParentsTrusted?: (path: string) => boolean;
}

export interface ConfigReloadOptions<Snapshot> {
  readonly initialSnapshot: Snapshot;
  readonly build: (candidate: LoadConfigResult, previousFile: LoadConfigResult, current: Snapshot) => Result<Snapshot, "host" | "schema">;
  readonly clock: Pick<RoutingClock, "monotonic">;
  readonly logger: Logger;
}

export interface PreparedConfigReload {
  readonly initial: LoadConfigResult;
  watch<Snapshot>(options: ConfigReloadOptions<Snapshot>): () => Snapshot;
}

const CHECK_INTERVAL_MS = 1000;
const STAT_OPTIONS = { bigint: true } as const;

function changeKey(path: string, serviceParentsTrusted: ConfigReloadSource["serviceParentsTrusted"]): string {
  try {
    // Do not look up the file through an untrusted service folder.
    if (serviceParentsTrusted?.(path) === false) return "untrusted";
    const stat = serviceParentsTrusted === undefined ? statSync(path, STAT_OPTIONS) : lstatSync(path, STAT_OPTIONS);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (cause) {
    return cause instanceof Error && "code" in cause && cause.code === "ENOENT" ? "absent" : "read";
  }
}

/** Save the change key before the start loader reads any file. */
export function prepareConfigReload(source: ConfigReloadSource): Result<PreparedConfigReload, LoadConfigError> {
  const { paths: candidates, load, serviceParentsTrusted } = source;
  const paths = [...candidates];
  const readKeys = () => paths.map(path => changeKey(path, serviceParentsTrusted));
  const initialKeys = readKeys();
  const initial = load(loadConfig);
  if (!initial.ok) return initial;

  return ok({
    initial: initial.value,
    watch<Snapshot>({ initialSnapshot, build, clock, logger }: ConfigReloadOptions<Snapshot>) {
      let current = initialSnapshot;
      let accepted = initial.value;
      let observedKeys = initialKeys;
      let nextCheck = clock.monotonic() + CHECK_INTERVAL_MS;
      const reject = (reason: NonNullable<LogFields["reason"]>) => {
        logger.log("warn", "config_reload_rejected", { reason });
        return current;
      };

      return () => {
        const now = clock.monotonic();
        if (now < nextCheck) return current;
        nextCheck = now + CHECK_INTERVAL_MS;

        const keys = readKeys();
        if (keys.every((key, i) => key === observedKeys[i])) return current;
        observedKeys = keys;
        const sourceUnavailable = paths.some((path, i) => {
          const key = keys[i];
          return key === "read" || key === "untrusted" || (key === "absent" && accepted.configPaths.includes(path));
        });
        if (sourceUnavailable) return reject("read");

        const candidate = load(loadConfigCandidate);
        if (!candidate.ok) return reject(candidate.error.reason);
        const nextPaths = candidate.value.configPaths;
        if (nextPaths.length > paths.length || nextPaths.some(path => !paths.includes(path)) ||
          accepted.configPaths.some(path => !nextPaths.includes(path))) return reject("read");

        const built = build(candidate.value, accepted, current);
        if (!built.ok) return reject(built.error);
        current = built.value;
        accepted = candidate.value;
        logger.log("info", "config_reloaded");
        return current;
      };
    },
  });
}
