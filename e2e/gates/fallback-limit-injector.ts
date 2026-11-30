import { createServer, type RequestListener } from "node:http";

export const UPSTREAM_CAP = 4;
const LEG_CAP = 2;
type Leg = "codex" | "anthropic";

export function upstreamBudget(): (upstream: Leg) => boolean {
  const sends = { codex: 0, anthropic: 0 };
  return (upstream) => {
    if (sends[upstream] >= LEG_CAP || sends.codex + sends.anthropic >= UPSTREAM_CAP) return false;
    sends[upstream] += 1;
    return true;
  };
}

/** The first reply stays local. All later admitted traffic uses the normal transport. */
export function limitInjector(options: {
  readonly authorized: (req: Parameters<RequestListener>[0]) => boolean;
  readonly retryAfter: number;
  readonly signal: AbortSignal;
  readonly take: ReturnType<typeof upstreamBudget>;
  readonly admit: (leg: Leg) => boolean;
  readonly forward: RequestListener;
  readonly refuse: () => void;
}) {
  let injected = false;
  return createServer({ requestTimeout: 10_000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    const deny = () => {
      options.refuse();
      res.writeHead(400, { connection: "close" }).end();
    };
    if (options.signal.aborted || req.method !== "POST" || req.url?.split("?", 1)[0] !== "/v1/messages" ||
        !options.authorized(req)) { deny(); return; }
    if (!injected) {
      injected = true;
      req.resume();
      res.writeHead(429, { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected",
        "retry-after": String(options.retryAfter) });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"Synthetic limit for the fallback probe."}}');
      return;
    }
    if (!options.admit("anthropic") || !options.take("anthropic")) { deny(); return; }
    options.forward(req, res);
  });
}
