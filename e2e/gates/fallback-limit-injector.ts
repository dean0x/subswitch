import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { objectFromJson, readRequestBody } from "./live-check-shared.js";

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

export type SyntheticStatus = 429 | 529 | 500;
const transientErrors = { 529: "overloaded_error", 500: "api_error" } as const;

/** Each synthetic reply stays local. Only admitted origin requests use the upstream budget. */
export function limitInjector(options: {
  readonly authorized: (req: IncomingMessage) => boolean;
  readonly status?: SyntheticStatus | readonly (SyntheticStatus | undefined)[];
  readonly rewrite?: { readonly model: string; readonly maxBytes: number };
  readonly retryAfter: number;
  readonly signal: AbortSignal;
  readonly take: ReturnType<typeof upstreamBudget>;
  readonly admit: (leg: Leg) => boolean;
  readonly forward: (req: IncomingMessage, res: ServerResponse, bytes?: Buffer) => void;
  readonly refuse: () => void;
}) {
  const plan = options.status === undefined || typeof options.status === "number" ? [options.status ?? 429] : options.status;
  let next = 0;
  return createServer({ requestTimeout: 10_000, maxHeaderSize: 16 * 1024 }, (req, res) => {
    const deny = () => {
      options.refuse();
      res.writeHead(400, { connection: "close" }).end();
    };
    if (options.signal.aborted || req.method !== "POST" || req.url?.split("?", 1)[0] !== "/v1/messages" ||
        !options.authorized(req)) { deny(); return; }
    const status = plan[next];
    if (next < plan.length) next += 1;
    const send = (bytes?: Buffer) => {
      if (options.signal.aborted || res.destroyed) { deny(); return; }
      if (status === 429) {
        req.resume();
        res.writeHead(429, { "content-type": "application/json", "anthropic-ratelimit-unified-status": "rejected",
          "retry-after": String(options.retryAfter) });
        res.end('{"type":"error","error":{"type":"rate_limit_error","message":"Synthetic limit for the fallback probe."}}');
      } else if (status !== undefined) {
        req.resume();
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({
          type: "error", error: { type: transientErrors[status], message: "Synthetic reply for the fallback probe." },
        }));
      } else {
        if (!options.admit("anthropic") || !options.take("anthropic")) { deny(); return; }
        options.forward(req, res, bytes);
      }
    };
    const rewrite = options.rewrite;
    if (rewrite === undefined) { send(); return; }
    void readRequestBody(req, rewrite.maxBytes).then(bytes => {
      if (bytes === undefined || req.headers["content-length"] !== String(bytes.byteLength) ||
          objectFromJson(bytes.toString(), rewrite.maxBytes)?.["model"] !== rewrite.model) { deny(); return; }
      send(bytes);
    }).catch(deny);
  });
}
