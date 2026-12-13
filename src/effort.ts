/** Efforts Codex accepts when a model does not declare a narrower set. */
export const DEFAULT_REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export type Effort = Exclude<(typeof DEFAULT_REASONING_EFFORTS)[number], "none" | "minimal">;

/** Shared effort axis, without the two Codex-only values. */
export const EFFORTS: readonly Effort[] = DEFAULT_REASONING_EFFORTS.filter(
  (effort) => effort !== "none" && effort !== "minimal",
);

export const parseEffort = (requested: unknown): Effort | undefined =>
  EFFORTS.find((effort) => effort === requested);

/** Select a declared wire ID. A drop contains only an effort label safe to log. */
export const selectEffortId = (
  map: Readonly<Partial<Record<Effort, string>>>,
  defaultId: string,
  requested: unknown,
): { readonly id: string; readonly dropped: Effort | "other" | undefined } => {
  if (requested === undefined) return { id: defaultId, dropped: undefined };
  const effort = parseEffort(requested);
  if (effort === undefined) return { id: defaultId, dropped: "other" };
  const id = map[effort];
  if (id === undefined) return { id: defaultId, dropped: effort };
  return { id, dropped: undefined };
};
