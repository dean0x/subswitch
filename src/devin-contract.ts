export const DEVIN_DEFAULT_MESSAGE_MS = 1_800_000;
export const DEVIN_DEFAULT_HOLD_MS = 90_000;
export const DEVIN_MAX_MESSAGE_CALLS = 256;
export const DEVIN_MIN_VERSION = [3000, 17, 27] as const;
export const DEVIN_VERSION_MAX_BYTES = 4_096;
export const DEVIN_VERSION_TIMEOUT_MS = 5_000;
export const DEVIN_STATUS_MAX_BYTES = 4_096;
export const DEVIN_STATUS_TIMEOUT_MS = 5_000;
export const DEVIN_CONFIG_PATH = "devin/config.json";
export const DEVIN_TELEMETRY_PATH = "../libexec/devin-telemetry";
export const DEVIN_TERMS_NOTICE_ID = "2026-12-22";
export const DEVIN_TERMS_NOTICE = "Cognition can suspend your Devin account without notice. Run subswitch login devin to read the terms.";
export const DEVIN_START_MODE = "accept-edits";
// The CLI prints one release number and its commit id. Extra output and pre-release builds are unverified.
export const DEVIN_VERSION_LINE =
  /^(?:devin )?((0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8}))(?: \([0-9a-f]{7,40}\))?(?:\r?\n)?$/;
