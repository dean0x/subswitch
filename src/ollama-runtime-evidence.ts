import type { OllamaCheckedModel } from "./ollama-discovery.js";
import { ollamaTagsDigestSchema, parseOllamaModelId, parseOllamaVersion, type OllamaEvidenceKey, type OllamaModelEvidence } from "./ollama-models.js";

export type OllamaEvidenceIdentity = Omit<OllamaEvidenceKey, "digest"> & { readonly digest?: string };
type Check = { readonly checked: OllamaCheckedModel; readonly retry: boolean };
type Entry = { readonly key: OllamaEvidenceKey; readonly fence: object | undefined } & (
  | { readonly kind: "cold" }
  | { readonly kind: "checked" | "blocked"; readonly check: Check }
);
type Tagged = { readonly kind: "show"; readonly key: OllamaEvidenceKey }
  | { readonly kind: "checked"; readonly evidence: OllamaModelEvidence }
  | { readonly kind: "skipped" };

function matches(key: OllamaEvidenceKey, query: OllamaEvidenceIdentity): boolean {
  return key.address === query.address && key.serverVersion === query.serverVersion && key.canonicalName === query.canonicalName &&
    (query.digest === undefined || key.digest === query.digest);
}

export function createOllamaEvidence(address: string, limit: number) {
  // One current key per name. Never reuse a show's facts for a different name.
  const entries = new Map<string, Entry>();
  function valid(key: OllamaEvidenceKey): boolean {
    const name = parseOllamaModelId(key.canonicalName);
    return name.ok && name.value === key.canonicalName && key.address === address && parseOllamaVersion(key.serverVersion).ok &&
      key.digest.length === 64 && ollamaTagsDigestSchema.safeParse(key.digest).success;
  }
  function find(key: OllamaEvidenceIdentity): Entry | undefined {
    const entry = entries.get(key.canonicalName);
    return entry !== undefined && matches(entry.key, key) ? entry : undefined;
  }
  function write(entry: Entry): void {
    const { canonicalName } = entry.key;
    if (!entries.has(canonicalName) && entries.size >= limit) {
      const oldest = entries.keys().next();
      if (!oldest.done) entries.delete(oldest.value);
    }
    entries.set(canonicalName, entry);
  }
  function checked(key: OllamaEvidenceIdentity): OllamaCheckedModel | undefined {
    const entry = find(key);
    return entry?.kind === "checked" || entry?.kind === "blocked" ? entry.check.checked : undefined;
  }
  return {
    valid, checked,
    clearDiscovery(): void {
      for (const [name, entry] of entries) if (entry.kind === "checked") entries.delete(name);
    },
    read(key: OllamaEvidenceIdentity) { return checked(key)?.evidence; },
    needsShow(key: OllamaEvidenceKey): boolean {
      const entry = find(key);
      return entry === undefined || entry.kind === "cold" || entry.check.retry;
    },
    reconcile(tagged: readonly Tagged[]): void {
      const keys = new Map(tagged.flatMap((row) => row.kind === "show" ? [[row.key.canonicalName, row.key] as const] : []));
      for (const [name, entry] of entries) {
        const key = keys.get(name);
        if (key === undefined || !matches(entry.key, key)) entries.delete(name);
      }
    },
    begin(key: OllamaEvidenceKey) {
      const fence = find(key)?.fence;
      const original = entries.get(key.canonicalName);
      return (check: Check, source: "background" | "request"): OllamaCheckedModel | undefined => {
        const current = entries.get(key.canonicalName);
        if (current !== undefined && !matches(current.key, key) && current !== original) return undefined;
        const own = find(key);
        if (own?.kind === "blocked") return own.check.checked;
        if (own?.fence !== fence || (own?.kind === "cold" && source === "background")) return undefined;
        write({ kind: "checked", key: { ...key }, check, fence });
        return check.checked;
      };
    },
    drop(key: OllamaEvidenceKey): boolean {
      if (!valid(key)) return false;
      const current = entries.get(key.canonicalName);
      if (current !== undefined && (!matches(current.key, key) || current.kind === "blocked")) return false;
      write({ kind: "cold", key: { ...key }, fence: {} });
      return true;
    },
    markUnverified(evidence: OllamaModelEvidence): boolean {
      const { key } = evidence;
      if (!valid(key)) return false;
      const current = entries.get(key.canonicalName);
      if (current !== undefined && !matches(current.key, key)) return false;
      const facts = { ...evidence, key: { ...key }, locality: "unverified", hasUnverifiedKeys: true } as const;
      const checked: OllamaCheckedModel = { kind: "checked", evidence: facts,
        capabilities: { vision: false, thinking: false }, verdict: { routable: false, reason: "model_unverified" } };
      write({ kind: "blocked", key: facts.key, fence: {}, check: { checked, retry: false } });
      return true;
    },
  };
}
