import type { AppBundleTrustFs } from "./binary-trust.js";
import { parseOllamaAddress } from "./ollama-address.js";
import {
  parseOllamaTagsReply, parseOllamaVersionReply, projectOllamaShowEvidence,
  type OllamaShowWork,
} from "./ollama-discovery.js";
import { withOllamaConnection, type OllamaConnection, type OllamaHttpBudget } from "./ollama-http.js";
import { connectRefused, createOllamaStart, detectOllamaInstall, type OllamaProbeFault, type OllamaSpawn } from "./ollama-install.js";
import { createOllamaEvidence, type OllamaEvidenceIdentity } from "./ollama-runtime-evidence.js";
import { isOllamaCloudName, type OllamaEvidenceKey, type OllamaModelEvidence } from "./ollama-models.js";
import type { ProveOllamaOwner } from "./ollama-owner.js";
import { ollamaSnapshotState, readOllamaSnapshot, stageOllamaSnapshot } from "./ollama-snapshot.js";
import { createOllamaStartGate, type OllamaStartDeps, type OllamaWorkScope } from "./ollama-start-gate.js";
import { err, ok, type Result } from "./result.js";
import { SUBSWITCH_VERSION } from "./version.js";

export { detectOllamaInstall } from "./ollama-install.js";
export type { OllamaLaunchPlan, OllamaSpawn } from "./ollama-install.js";
export type { OllamaEvidenceIdentity } from "./ollama-runtime-evidence.js";

const MAX_ROWS = 256;
const SHOW_POOL = 4;
const SHOWS_PER_PASS = 16;
export const OLLAMA_CHECKS_MS = 10_000;
const badReply = err<OllamaProbeFault>({ code: "bad_reply" });
const pending = err("model_pending" as const);
const aborted = err("aborted" as const);

type CheckedTags = Extract<ReturnType<typeof parseOllamaTagsReply>, { ok: true }>["value"];
type TagsRow = CheckedTags["rows"][number];
type SnapshotFault = Extract<Awaited<ReturnType<typeof stageOllamaSnapshot>>, { ok: false }>["error"];
type RefreshResult = Result<void, OllamaProbeFault | SnapshotFault | "aborted">;

export interface OllamaRuntimeDeps extends Pick<OllamaStartDeps<never>, "now" | "after"> {
  readonly binaryFs: AppBundleTrustFs;
  readonly spawn: OllamaSpawn;
  readonly proveOwner: ProveOllamaOwner;
  readonly snapshotDirectory: string;
  readonly connectTimeoutMs?: number;
  readonly withConnection?: typeof withOllamaConnection;
  readonly readSnapshot?: typeof readOllamaSnapshot;
  readonly stageSnapshot?: typeof stageOllamaSnapshot;
}

async function readVersion(connection: OllamaConnection): Promise<Result<string, OllamaProbeFault>> {
  const reply = await connection.readVersion();
  if (!reply.ok) return reply;
  if (reply.value.status !== 200) return badReply;
  const version = parseOllamaVersionReply(reply.value.text);
  return version.ok ? version : version.error === "too_old" ? err({ code: "too_old" }) : badReply;
}

async function readShow(connection: OllamaConnection, work: OllamaShowWork) {
  if (isOllamaCloudName(work.key.canonicalName)) return err("cloud_refused" as const);
  const reply = await connection.readShow(work.key.canonicalName, work.request.runner);
  if (!reply.ok || (reply.value.status !== 200 && reply.value.status !== 403)) return pending;
  const checked = projectOllamaShowEvidence(work, reply.value.status, reply.value.text);
  if (checked.showDigestMismatch) return err("model_changed" as const);
  return ok({ checked, retry: checked.evidence.locality === "unverified" });
}

function usable(scope: OllamaWorkScope, budget: OllamaHttpBudget, now: () => number): boolean {
  return scope.allowed() && !budget.signal.aborted && Number.isSafeInteger(budget.deadline) && now() < budget.deadline;
}

function setupRuntime(address: string, parsed: Extract<ReturnType<typeof parseOllamaAddress>, { ok: true }>["value"], deps: OllamaRuntimeDeps) {
  const { now, after, snapshotDirectory } = deps;
  const cache = createOllamaEvidence(address, MAX_ROWS);
  const readSnapshot = () => (deps.readSnapshot ?? readOllamaSnapshot)(snapshotDirectory, address);
  const readInstall = () => detectOllamaInstall(address, deps.binaryFs);
  const withConnection: typeof withOllamaConnection = (host, budget, use) => {
    const connectTimeoutMs = deps.connectTimeoutMs ?? budget.connectTimeoutMs;
    const limits = connectTimeoutMs === undefined ? budget : { ...budget, connectTimeoutMs };
    return (deps.withConnection ?? withOllamaConnection)(host, limits, use, { proveOwner: deps.proveOwner });
  };
  const gate = createOllamaStartGate(parsed, {
    now, after, start: createOllamaStart(deps, readInstall, deps.spawn, (context) => withConnection(address, context, readVersion)),
  });
  let seeded = false;
  function restoreBlocks(): void {
    if (seeded) return;
    seeded = true;
    const snapshot = readSnapshot();
    if (!snapshot.ok || snapshot.value.subswitchVersion !== SUBSWITCH_VERSION) return;
    // Negative evidence can refuse a chat. Never seed permission from disk.
    for (const row of snapshot.value.rows) {
      if (row.evidence.hasUnverifiedKeys) cache.markUnverified(row.evidence);
    }
  }
  let revision = 0;
  let invalidate = {};
  let bootstrap = true;
  let rows: readonly TagsRow[] = [];
  let lastRefresh: RefreshResult | undefined;
  let refreshOwner: (() => Promise<RefreshResult>) | undefined;

  // The current owner has one queued cadence. Misses share it, including after a partial failure.
  function queueRefresh(): void { void refreshOwner?.(); }

  const readRows = (): readonly TagsRow[] => rows.map((row) => row.kind === "show" ? cache.checked(row.key) ?? row : row);

  async function withPass<T>(scope: OllamaWorkScope, run: (budget: OllamaHttpBudget) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const stop = after(OLLAMA_CHECKS_MS, () => controller.abort());
    const budget = { deadline: now() + OLLAMA_CHECKS_MS, signal: AbortSignal.any([scope.signal, controller.signal]) };
    try { return await run(budget); } finally { stop(); }
  }

  function readTags(scope: OllamaWorkScope) {
    return withPass(scope, (budget) => withConnection(address, budget, async (connection) => {
      const version = await readVersion(connection);
      if (!version.ok) return version;
      if (!usable(scope, budget, now)) return err<OllamaProbeFault>({ code: "cancelled" });
      const tags = await connection.readTags();
      if (!tags.ok) return tags;
      if (!usable(scope, budget, now) || tags.value.status !== 200) return badReply;
      const result = parseOllamaTagsReply(tags.value.text, address, version.value);
      return result.ok ? ok({ version: version.value, ...result.value }) : badReply;
    }));
  }

  async function checkModels(scope: OllamaWorkScope, tagged: readonly TagsRow[]): Promise<void> {
    const work = tagged.filter((row): row is OllamaShowWork => row.kind === "show" && cache.needsShow(row.key));
    // Each wave owns up to four sockets. S10 allows one outstanding read on each socket.
    for (let pass = 0; pass < MAX_ROWS && pass < work.length && scope.allowed(); pass += SHOWS_PER_PASS) {
      const batch = work.slice(pass, pass + SHOWS_PER_PASS);
      await withPass(scope, async (budget) => {
        for (let wave = 0; wave < batch.length && usable(scope, budget, now); wave += SHOW_POOL) {
          await Promise.all(batch.slice(wave, wave + SHOW_POOL).map(async (item) => {
            const versioned = async (connection: OllamaConnection) => {
              const version = await readVersion(connection);
              if (!version.ok || version.value !== item.key.serverVersion || !usable(scope, budget, now)) return pending;
              return readShow(connection, item);
            };
            const put = cache.begin(item.key);
            const result = await withConnection(address, budget, versioned);
            if (usable(scope, budget, now) && result.ok) put(result.value, "background");
          }));
        }
      });
    }
  }

  async function publish(scope: OllamaWorkScope, serverVersion: string, tagged: readonly TagsRow[]): Promise<RefreshResult> {
    if (!scope.allowed()) return aborted;
    const evidence = tagged.flatMap((row) => {
      const checked = row.kind === "show" ? cache.checked(row.key) : row;
      return checked?.kind === "checked" ? [checked.evidence] : [];
    });
    const next = Math.max(revision, persistedRevision()) + 1;
    if (!Number.isSafeInteger(next)) return err("invalid");
    revision = next;
    if (!scope.allowed()) return aborted;
    const identity = invalidate;
    const allowed = () => scope.allowed() && identity === invalidate;
    const staged = await (deps.stageSnapshot ?? stageOllamaSnapshot)(snapshotDirectory, address,
      { serverVersion, revision: next, evidence }, allowed);
    if (!staged.ok) return scope.allowed() ? staged : aborted;
    const published = await staged.value.publish(allowed);
    if (!published.ok) await staged.value.discard();
    return scope.allowed() ? published : aborted;
  }

  function persistedRevision(): number {
    const snapshot = readSnapshot();
    return snapshot.ok ? snapshot.value.revision : 0;
  }

  function apply(enabled: boolean, startTimeoutMs?: number) {
    const accepted = gate.apply(enabled, startTimeoutMs);
    if (!accepted.ok) return accepted;
    const { background, request } = accepted.value;
    if (!enabled) {
      cache.clearDiscovery();
      rows = [];
      lastRefresh = undefined;
      bootstrap = true;
    }

    async function runRefresh(): Promise<RefreshResult> {
      let discovered = await readTags(background);
      if (!background.allowed()) return aborted;
      if (bootstrap) {
        bootstrap = false;
        if (!discovered.ok && connectRefused(discovered.error)) {
          const snapshot = readSnapshot();
          if (!snapshot.ok && snapshot.error === "absent") {
            const started = await background.start({ deadline: now() + 120_000 });
            if (started.ok && background.allowed()) discovered = await readTags(background);
          }
        }
      }
      if (!background.allowed()) return aborted;
      if (!discovered.ok) return discovered;
      const { version, rows: tagged } = discovered.value;
      cache.reconcile(tagged);
      rows = tagged;
      await checkModels(background, tagged);
      return publish(background, version, tagged);
    }

    let flight: Promise<RefreshResult> | undefined;
    let running = false;
    function refresh(): Promise<RefreshResult> {
      if (!background.allowed()) return Promise.resolve(aborted);
      if (flight !== undefined) return flight;
      running = true;
      background.scheduleRefresh(onCadence);
      flight = runRefresh().then((result) => {
        running = false;
        if (background.allowed()) lastRefresh = result;
        return result;
      });
      return flight;
    }

    function onCadence(): void {
      if (running) { background.scheduleRefresh(onCadence); return; }
      flight = undefined;
      void refresh();
    }

    refreshOwner = refresh;
    if (background.allowed()) {
      restoreBlocks();
      queueRefresh();
    }
    return ok({
      request, refresh,
      retire: accepted.value.retire,
      async finishDiscovery(connection: OllamaConnection, work: OllamaShowWork, budget: OllamaHttpBudget)
      : Promise<Result<OllamaModelEvidence, "model_pending" | "model_changed" | "cloud_refused">> {
        if (!usable(request, budget, now) || !cache.valid(work.key)) return pending;
        const put = cache.begin(work.key);
        const result = await readShow(connection, work);
        if (!usable(request, budget, now)) return pending;
        if (!result.ok) { queueRefresh(); return result; }
        const checked = put(result.value, "request");
        return checked === undefined ? pending : ok(checked.evidence);
      },
      dropEvidence(key: OllamaEvidenceKey): void {
        if (!request.allowed() || !cache.drop(key)) return;
        invalidate = {};
        queueRefresh();
      },
      markUnverified(evidence: OllamaModelEvidence): void {
        if (!request.allowed() || !cache.markUnverified(evidence)) return;
        invalidate = {};
        queueRefresh();
      },
    });
  }

  return {
    get enabled() { return gate.enabled; },
    apply, readRows, readInstall, readSnapshot,
    clock: { now, after },
    snapshotState: () => ollamaSnapshotState(address, gate.enabled ? readSnapshot() : err("absent")),
    withConnection: <T, E>(budget: OllamaHttpBudget, use: (connection: OllamaConnection) => Promise<Result<T, E>>) =>
      withConnection(address, budget, use),
    readEvidence: (key: OllamaEvidenceIdentity) => cache.read(key),
    lastRefresh: () => lastRefresh,
    activate(recordAvailable = true) {
      const activated = gate.activate(recordAvailable);
      if (activated.ok && recordAvailable && gate.enabled) {
        restoreBlocks();
        queueRefresh();
      }
      return activated;
    },
    close() { gate.close(); refreshOwner = undefined; },
  };
}

export function createOllamaRuntime(address: string, deps: OllamaRuntimeDeps): Result<ReturnType<typeof setupRuntime>, "invalid_address"> {
  const parsed = parseOllamaAddress(address);
  return parsed.ok ? ok(setupRuntime(address, parsed.value, deps)) : parsed;
}

export type OllamaRuntime = ReturnType<typeof setupRuntime>;
export type OllamaRuntimeGeneration = Extract<ReturnType<OllamaRuntime["apply"]>, { ok: true }>["value"];
