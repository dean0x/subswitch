import { extendAcpHistory, prepareAcpRequest, readAcpHistory, type AcpEnvelope, type AcpHistoryKey, type AcpRequest } from "./acp-history.js";
import type { Result } from "./result.js";

const REPEAT_MS = 60_000;
type RequestDigests = Pick<AcpRequest, "toolDigest" | "systemDigest">;
const requestKey = (key: AcpHistoryKey, { toolDigest, systemDigest }: RequestDigests): string =>
  `${key} ${toolDigest} ${systemDigest}`;

/** Keep the errors that went out in an open stream. The oldest is first. */
export const createAcpFailures = <E extends string>(max: number, now: () => number) => {
  const failures = new Map<string, { readonly until: number; readonly error: E }>();
  const record = (history: AcpHistoryKey, digests: RequestDigests, error: E): void => {
    const key = requestKey(history, digests);
    failures.delete(key);
    failures.set(key, { until: now() + REPEAT_MS, error });
    if (failures.size <= max) return;
    const oldest = failures.keys().next().value;
    if (oldest !== undefined) failures.delete(oldest);
  };
  const find = (data: AcpEnvelope, prior: Result<AcpHistoryKey, E>, suffix: Parameters<typeof readAcpHistory>[0]): E | undefined => {
    if (failures.size === 0 || !prior.ok) return undefined;
    const body = prepareAcpRequest(data);
    const tail = readAcpHistory(suffix);
    const key = tail.ok ? extendAcpHistory(prior.value, tail.value) : tail;
    if (!body.ok || !key.ok) return undefined;
    const id = requestKey(key.value, body.value);
    if (data.stream === true) { failures.delete(id); return undefined; }
    const late = failures.get(id);
    return late !== undefined && now() < late.until ? late.error : undefined;
  };
  return { record, find };
};
