// Only the native layout is verified. There is no script launcher row.
export const AGY_LAYOUTS = {
  native: [0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca, 0x7f454c46],
} as const;

export const AGY_HEADER_BYTES = 256;
export const AGY_VERSION_MAX_BYTES = 256;
export const AGY_VERSION_TIMEOUT_MS = 5_000;
export const AGY_MIN_VERSION = [1, 6, 1] as const;

export type AgyHookFormat = "argv" | "shell";
export const AGY_HOOK_CONTRACT: { readonly source: string; readonly format: AgyHookFormat | undefined } = {
  source: "https://antigravity.google/docs/hooks",
  // Refuse startup until the versioned command and stdin shapes are verified.
  format: undefined,
};
