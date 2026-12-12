import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_PORT, loadConfig } from "../../src/config.js";
import { err, ok, type Result } from "../../src/result.js";
import { buildDeps, createProxyServer, listenServer, type ServerDeps } from "../../src/server.js";
import { CredentialUnavailable, probeHeaders } from "./credentials.js";
import { askLine, close, freePort, gatedMain, prepareClientFolder, privateFolder, readRequestBody,
  type GateIO, type LiveArguments } from "./live-check-shared.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
// The loopback relay receives the fixed transcript, not the Anthropic sign-in.
const HOST = "127.0.0.1";
const PATH = "/v1/messages";
const SOURCE = "terra";
const TARGET = "claude-haiku-5-5";
const MAX_TOKENS = 32;
const DEADLINE_MS = 10_000;
const PROOF = "x-subswitch-probe-proof";
const CONFIRM = `start the sign-in fallback live check: 1 Anthropic request, ${MAX_TOKENS} output tokens, no retries`;
const origin = (port: number) => `http://${HOST}:${port}`;

const transcript = {
  max_tokens: MAX_TOKENS,
  stream: false,
  tools: [{ name: "lookup", input_schema: { type: "object" } }],
  messages: [
    { role: "user", content: "Look up the value." },
    { role: "assistant", content: [{ type: "tool_use", name: "lookup", id: "toolu_probe", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_probe", content: "One. Reply with the value." }] },
  ],
} as const;
const requestBody = JSON.stringify({ model: SOURCE, ...transcript });
const forwardedBody = Buffer.from(JSON.stringify({ model: TARGET, ...transcript }));

type ProbeHeaders = Readonly<Record<string, string>>;
interface GateDeps extends GateIO {
  readonly out: (line: string) => void;
  readonly subscription: () => Promise<Result<ProbeHeaders, string>>;
  readonly run: (args: LiveArguments, headers: ProbeHeaders | undefined) => Promise<boolean>;
}

export function main(args: readonly string[], io: GateDeps): Promise<number> {
  let headers: ProbeHeaders | undefined;
  return gatedMain(args, { ...io, out: line => io.out(`not run: ${line}`), run: parsed => io.run(parsed, headers) }, CONFIRM,
    async () => {
      const result = await io.subscription();
      if (!result.ok) return result;
      headers = result.value;
      return ok(undefined);
    });
}

async function subscription(): Promise<Result<ProbeHeaders, string>> {
  try {
    const headers = await probeHeaders({ provider: "claude", auth: "subscription" });
    return /^Bearer [A-Za-z0-9._-]{1,4096}$/.test(headers["authorization"] ?? "") ? ok(headers) : err("claude_subscription_unusable");
  } catch (cause) {
    return err(cause instanceof CredentialUnavailable ? cause.code : "claude_subscription_unavailable");
  }
}

function fakeAnthropic(authorization: string): Server {
  let used = false;
  return createServer((req, res) => {
    if (used || req.method !== "POST" || req.url !== PATH || req.headers.authorization !== authorization || req.headers[PROOF] !== undefined) {
      res.writeHead(400).end();
      return;
    }
    used = true;
    void readRequestBody(req, forwardedBody.length).then(bytes => {
      res.writeHead(bytes?.equals(forwardedBody) === true ? 200 : 400).end();
    }).catch(() => res.destroy());
  });
}

/** Admit only the one request from this probe. Do not expose the proxy's upgrade path. */
function relayListener(proxy: Server, proof: string): Server {
  let admitted = false;
  return createServer({ requestTimeout: DEADLINE_MS }, (req, res) => {
    if (admitted || req.method !== "POST" || req.url !== PATH || req.headers[PROOF] !== proof) {
      res.writeHead(403, { connection: "close" }).end();
      return;
    }
    admitted = true;
    proxy.emit("request", req, res);
  });
}

/** Keep the sign-in off loopback. Send the fixed body once, with no reply hook. */
function boundForward(upstream: ServerDeps["forwardAnthropic"], headers: ProbeHeaders): ServerDeps["forwardAnthropic"] {
  const outboundHeaders = [...Object.entries(headers).flat(), "content-length", String(forwardedBody.length)];
  let sent = false;
  const forward: ServerDeps["forwardAnthropic"] = (req, res, body, _onReply, rawHeaders) => {
    if (sent || rawHeaders === undefined || body?.kind !== "complete" || !body.bytes.equals(forwardedBody)) {
      res.writeHead(502).end();
      return;
    }
    sent = true;
    upstream(req, res, body, undefined, outboundHeaders);
  };
  forward.close = () => upstream.close?.();
  return forward;
}

function requestStatus(port: number, proof: string): Promise<string> {
  return new Promise(resolve => {
    const req = request({ hostname: HOST, port, path: PATH, method: "POST", agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(requestBody), [PROOF]: proof },
      signal: AbortSignal.timeout(DEADLINE_MS) }, res => {
      resolve(res.statusCode === undefined ? "no_response" : `${Math.floor(res.statusCode / 100)}xx`);
      res.destroy();
    });
    req.once("error", () => resolve("no_response"));
    req.end(requestBody);
  });
}

async function exercise(scratch: string, headers: ProbeHeaders, fakePort?: number) {
  const client = await prepareClientFolder(scratch, REPO);
  if (!client.ok) return client;
  const home = join(scratch, "home");
  await mkdir(home, { mode: 0o700 });
  const port = await freePort();
  if (port === DEFAULT_PORT || port === fakePort) return err("port_unavailable");
  const authFile = join(home, "fixture-auth.json");
  await writeFile(authFile, JSON.stringify({ tokens: {
    access_token: randomUUID(), refresh_token: randomUUID(), account_id: "fixture",
  } }), { mode: 0o600, flag: "wx" });
  const configPath = join(scratch, "relay.json");
  await writeFile(configPath, JSON.stringify({ port,
    anthropic: { connectTimeoutMs: DEADLINE_MS, maxUpstreamSockets: 1,
      ...(fakePort === undefined ? {} : { baseUrl: origin(fakePort) }) },
    providers: { codex: { authFile } },
    authFallbacks: { [SOURCE]: { claudeModel: TARGET } },
  }), { mode: 0o600, flag: "wx" });
  const config = loadConfig({ configPath, env: { HOME: home }, homeDir: home, cwd: client.value, globalConfigPath: false });
  if (!config.ok) return err("config_failed");

  // Both modes simulate Codex. Only the Anthropic request can reach a live provider.
  const { baseUrl, oauthTokenUrl } = config.value.config.providers.codex;
  const responsesUrl = `${baseUrl}/responses`;
  const expected = [responsesUrl, oauthTokenUrl, responsesUrl];
  let calls = 0;
  const fakeCodex: typeof fetch = async (url, init) => {
    if (url !== expected[calls] || init?.method !== "POST") return new Response(null, { status: 503 });
    calls += 1;
    return url === oauthTokenUrl ? Response.json({ access_token: randomUUID() }) : new Response(null, { status: 401 });
  };
  let fallbackLines = 0;
  const deps = buildDeps(config.value.config, { log: (_level, event) => { if (event === "auth_fallback") fallbackLines += 1; } },
    { providerDeps: { codex: { fetch: fakeCodex } } });
  if (!deps.ok) return err("relay_setup_failed");
  const proxy = createProxyServer({ ...deps.value, forwardAnthropic: boundForward(deps.value.forwardAnthropic, headers) });
  const proof = randomUUID();
  const relay = relayListener(proxy, proof);
  try {
    if (!(await listenServer(relay, port, HOST)).ok) return err("relay_listen_failed");
    const statusClass = await requestStatus(port, proof);
    if (calls !== expected.length) return err("codex_sequence_failed");
    return ok({ statusClass, authFallback: fallbackLines === 1 });
  } finally {
    await Promise.all([close(relay), close(proxy), deps.value.shutdownProviders()]);
  }
}

async function dryRun(scratch: string) {
  const authorization = `Bearer ${randomUUID()}`;
  const fake = fakeAnthropic(authorization);
  try {
    const port = await freePort();
    if (port === DEFAULT_PORT || !(await listenServer(fake, port, HOST)).ok) return err("fake_listen_failed");
    return await exercise(scratch, { "content-type": "application/json", "anthropic-version": "2023-06-01", authorization }, port);
  } finally {
    await close(fake);
  }
}

async function collect(args: LiveArguments, headers: ProbeHeaders | undefined) {
  if (args.mode === "live" && headers === undefined) return err("claude_subscription_missing");
  if (!(await privateFolder(args.evidenceRoot))) return err("evidence_root");
  try {
    const scratch = await mkdtemp(join(args.evidenceRoot, "auth-fallback-"));
    try {
      return await (headers === undefined ? dryRun(scratch) : exercise(scratch, headers));
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  } catch {
    return err("check_failed");
  }
}

async function runCheck(args: LiveArguments, headers: ProbeHeaders | undefined, out: GateDeps["out"]): Promise<boolean> {
  const result = await collect(args, headers);
  if (!result.ok) {
    out(`not run: ${JSON.stringify({ success: false, code: result.error })}`);
    return false;
  }
  out(JSON.stringify(result.value));
  return result.value.statusClass === "2xx" && result.value.authFallback;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out = (line: string) => { process.stdout.write(`${line}\n`); };
  process.exitCode = await main(process.argv.slice(2), { env: process.env,
    stdinIsTTY: process.stdin.isTTY === true, stdoutIsTTY: process.stdout.isTTY === true,
    ask: askLine, out, subscription, run: (args, headers) => runCheck(args, headers, out),
  });
}
