// Only the native layout is verified. There is no script launcher row.
export const AGY_LAYOUTS = {
  native: [0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca, 0x7f454c46],
} as const;

export const AGY_MODEL_QUALIFIER = "agy:";
export const AGY_HEADER_BYTES = 256;
export const AGY_VERSION_MAX_BYTES = 256;
export const AGY_VERSION_TIMEOUT_MS = 5_000;
export const AGY_MIN_VERSION = [1, 6, 1] as const;

// Fetched 2026-12-21; not verified on agy 1.6.1 until the live check.
// The named hook has a single POSIX shell command and reads toolCall.name from JSON.
export const AGY_HOOK_CONTRACT = {
  source: "https://antigravity.google/docs/hooks",
  name: "subswitch-deny-tools",
  event: "PreToolUse",
  matcher: "*",
  timeoutSeconds: 30,
} as const;
