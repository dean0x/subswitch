/**
 * Compare generation tuples by numeric element, with absent elements equal to zero.
 * A positive result means a is newer. On a tie, keep the first declared model.
 */
export const compareGen = (a: readonly number[], b: readonly number[]): number => {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const ai = a[i] ?? 0;
    const bi = b[i] ?? 0;
    if (ai !== bi) return ai - bi;
  }
  return 0;
};
