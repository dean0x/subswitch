// A fake Cursor SDK. The helper cursor-fake-sdk.ts installs it as the entry of a package that the loader accepts.
// Only the "connect" and "lookup" steps use the network. The prompt gives the steps unless settings.sendScripts gives them.
// It writes what it got to files in the working folder, because the host must not send that to the relay.
import * as cp from "node:child_process";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const settings = JSON.parse(process.env.FAKE_CURSOR_SDK ?? "{}");
const SECRET = settings.errorText ?? "sdk-secret-text";
const record = (kind, value) => appendFileSync("sdk-record.jsonl", `${JSON.stringify({ kind, value })}\n`);

class CursorSdkError extends Error {
  constructor(message, code) {
    super(message);
    if (code !== undefined) this.code = code;
  }
}
export class AuthenticationError extends CursorSdkError {}
export class RateLimitError extends CursorSdkError {}
export class NetworkError extends CursorSdkError {}
export class RunLimitReachedError extends CursorSdkError {}
const CLASSES = { AuthenticationError, RateLimitError, NetworkError, RunLimitReachedError, CursorSdkError };
const sdkError = ({ name = "CursorSdkError", code, message = SECRET }) => new CLASSES[name](message, code);

/** The relay gives a new chat its history as JSON lines. The steps are then the text of the last line. */
const stepsOf = (prompt) => {
  const last = JSON.parse(prompt.split("\n").at(-1));
  return Array.isArray(last) ? last : JSON.parse(last.text);
};

const captured = { execFile, spawn, spawnSync, later: promisify(execFile) };

/** Try each way to start a program. Give the error code of each one. */
const tryPrograms = async () => {
  const marker = settings.marker;
  const event = (child) => new Promise((resolve) => {
    child.once("error", resolve);
    child.once("exit", () => resolve(new Error("started")));
  });
  const callback = (start) => new Promise((resolve) => { start((error) => resolve(error)); });
  // Node gives the child on this promise.
  const promise = (start) => {
    const started = start();
    if (started.child === undefined) return new Error("no child");
    return started.then(() => undefined, (error) => error);
  };
  const sync = (start) => { try { return start()?.error; } catch (error) { return error; } };
  const direct = () => {
    const child = new cp.ChildProcess();
    const failed = event(child);
    child.spawn({ file: marker, args: [marker], stdio: "ignore" });
    return failed;
  };
  const forms = {
    direct,
    capturedSpawn: () => event(captured.spawn(marker)),
    capturedExecFile: () => callback((done) => captured.execFile(marker, done)),
    capturedPromise: () => promise(() => captured.later(marker)),
    capturedSync: () => sync(() => captured.spawnSync(marker)),
  };
  for (const [name, api] of [["esm", cp], ["cjs", createRequire(import.meta.url)("node:child_process")]]) {
    Object.assign(forms, {
      [`${name}.spawn`]: () => event(api.spawn(marker, [], { stdio: "ignore" })),
      [`${name}.spawnShell`]: () => event(api.spawn(marker, { shell: true })),
      [`${name}.fork`]: () => event(api.fork(marker, [], { execPath: marker })),
      [`${name}.exec`]: () => callback((done) => api.exec(marker, done)),
      [`${name}.execOptions`]: () => callback((done) => api.exec(marker, { shell: "/bin/sh" }, done)),
      [`${name}.execEvent`]: () => event(api.exec(marker)),
      [`${name}.execPromise`]: () => promise(() => promisify(api.exec)(marker)),
      [`${name}.execFile`]: () => callback((done) => api.execFile(marker, ["x"], done)),
      [`${name}.execFileShell`]: () => callback((done) => api.execFile(marker, ["x"], { shell: true }, done)),
      [`${name}.execFilePromise`]: () => promise(() => promisify(api.execFile)(marker, ["x"], { shell: true })),
      [`${name}.spawnSync`]: () => sync(() => api.spawnSync(marker)),
      [`${name}.spawnSyncShell`]: () => sync(() => api.spawnSync(marker, { shell: true })),
      [`${name}.execFileSync`]: () => sync(() => api.execFileSync(marker, ["x"], { shell: true })),
      [`${name}.execSync`]: () => sync(() => api.execSync(marker)),
    });
  }
  const codes = {};
  for (const [name, start] of Object.entries(forms)) {
    const error = await start();
    const passedOn = JSON.stringify({ ...error, text: error?.message }).includes(marker);
    codes[name] = passedOn ? "passed on" : error?.code ?? error?.message ?? "no error";
  }
  return codes;
};

if (settings.programsAtImport) record("programs", await tryPrograms());
if (settings.failImport) throw new Error(SECRET);
if (settings.slowImport) {
  record("import", true);
  await new Promise(() => {});
}

export const emptyFs = () => ({ empty: true });
export const tool = (value) => value;

export class JsonlLocalAgentStore {
  constructor(folder) { this.folder = folder; }
}

export class FileCredentialStore {
  constructor(path) { this.path = path; }
  async load() {
    record("load", this.path);
    try { return JSON.parse(readFileSync(this.path, "utf8")); } catch { return undefined; }
  }
}

const COUNTS = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40, cacheWriteTokens: 5, totalTokens: 110 };
const ZERO_COUNTS = Object.fromEntries(Object.keys(COUNTS).map((key) => [key, 0]));
let sendScript;
let sendNumber = 0;

const nextScript = (prompt) => {
  if (settings.sendScripts === undefined) return stepsOf(prompt);
  sendScript ??= settings.sendScripts.find(({ firstPromptIncludes }) =>
    firstPromptIncludes === undefined || prompt.includes(firstPromptIncludes))?.sends;
  const steps = sendScript?.[sendNumber++];
  if (!Array.isArray(steps) || steps.length > 256) throw new Error("No bounded fake SDK script for this send");
  return steps;
};

/** Each text of a prompt, in order: the text and the tool results of the history, or the one text of a later turn. */
const promptTexts = (prompt) => {
  if (!prompt.startsWith("The following JSON lines")) return [prompt];
  return prompt.split("\n").slice(1).map((line) => JSON.parse(line)).flatMap(({ type, text, content }) =>
    type === "text" ? [text] : type === "tool_result" ? resultTexts({ content }) : []);
};
const resultTexts = ({ content }) => typeof content === "string" ? [content] : content.map(({ text }) => text);

const userTexts = (prompt) => prompt.split("\n").slice(1).map((line) => JSON.parse(line))
  .filter(({ role, type }) => role === "user" && type === "text").map(({ text }) => text);

class FakeRun {
  id = `run-${SECRET}`;
  constructor(agent, prompt, options, script) {
    Object.assign(this, { agent, prompt, options, status: "running", messages: [], wake: () => {}, pending: [], abort: new AbortController() });
    this.usage = settings.sendScripts === undefined ? undefined : { ...ZERO_COUNTS };
    this.cancelled = new Promise((resolve) => { this.abort.signal.addEventListener("abort", resolve, { once: true }); });
    this.finished = Promise.race([this.play(script), this.cancelled.then(() => ({ status: "cancelled", usage: this.usage ?? COUNTS }))])
      .finally(() => { this.ended = true; this.wake(); });
    this.finished.catch(() => {});
  }
  async play(script) {
    let result = { status: "finished", usage: this.usage ?? COUNTS };
    for (const [step, ...args] of script) {
      if (this.abort.signal.aborted) break;
      result = await this.steps[step].apply(this, args) ?? result;
    }
    return result;
  }
  update(update) {
    if (this.usage !== undefined && update.type === "model-call-completed") {
      for (const key of Object.keys(this.usage)) this.usage[key] += update.usage[key] ?? 0;
    }
    this.options.onDelta({ update });
  }
  steps = {
    update(update) { this.update(update); },
    counted(modelCallId) { this.update({ type: "model-call-completed", modelCallId, usage: COUNTS }); },
    text(text) { this.update({ type: "text-delta", text }); },
    tool(modelCallId, callId, name, input) {
      this.update({ type: "tool-call-started", modelCallId, callId,
        toolCall: { type: "mcp", args: { providerIdentifier: "custom-user-tools", toolName: name } } });
      this.steps.call.call(this, name, input, { toolCallId: callId });
    },
    read(modelCallId, callId, file) {
      const path = userTexts(this.prompt).flatMap((text) => [...text.matchAll(/"([^"\n]+)"/g)])
        .map((match) => match[1]).find((value) => value.endsWith(`/work/${file}`));
      if (path === undefined) throw new Error("No sample path in the fixture prompt");
      this.steps.tool.call(this, modelCallId, callId, "Read", { file_path: path });
    },
    /** Give the counts that fit the text of the chat. The count of a step comes after its tools end. */
    async sized(modelCallId) {
      const results = await Promise.all(this.pending);
      const chars = this.prompt.length + JSON.stringify(this.options.local.customTools).length + JSON.stringify(results).length;
      const inputTokens = Math.ceil(chars / 3.6);
      this.update({ type: "model-call-completed", modelCallId, usage: { inputTokens, outputTokens: 40,
        cacheReadTokens: this.lastInput ?? 0, cacheWriteTokens: 0, totalTokens: inputTokens + 40 } });
      this.lastInput = inputTokens;
    },
    /** Make the call that a numbered line of the user text gives with its complete input. */
    given(modelCallId, callId, name) {
      const line = userTexts(this.prompt).flatMap((text) => text.split("\n")).find((text) => /^\d\. /.test(text) && text.slice(3).startsWith(`${name} with {`));
      if (line === undefined) throw new Error("No call in the fixture prompt");
      this.steps.tool.call(this, modelCallId, callId, name, JSON.parse(line.slice(line.indexOf("{"))));
    },
    /** Read the file that the last text names. */
    async follow(modelCallId, callId) {
      const texts = [...promptTexts(this.prompt), ...(await Promise.all(this.pending)).flatMap(resultTexts)];
      if (this.abort.signal.aborted) return;
      const path = texts.flatMap((text) => [...text.matchAll(/"([^"\n]+\/work\/[^"\n]+)"/g)]).at(-1)?.[1];
      if (path === undefined) throw new Error("No next path for the fixture");
      this.steps.tool.call(this, modelCallId, callId, "Read", { file_path: path });
    },
    async settle() { await Promise.all(this.pending); },
    /** Reply with the last word that each pattern finds in the prompt and in the results. */
    async found(...patterns) {
      const texts = [...promptTexts(this.prompt), ...(await Promise.all(this.pending)).flatMap(resultTexts)];
      if (this.abort.signal.aborted) return;
      const words = patterns.map((source) => texts.flatMap((text) => [...text.matchAll(new RegExp(source, "g"))]).at(-1)?.[1]);
      if (words.includes(undefined)) throw new Error("No word for the fixture reply");
      this.steps.text.call(this, words.join(" "));
    },
    async sampleReply() {
      const results = await Promise.all(this.pending);
      if (this.abort.signal.aborted) return;
      if (results.length !== 2 || results.some(({ isError }) => isError)) throw new Error("No sample results");
      const texts = results.flatMap(({ content }) => typeof content === "string" ? [content] : content.map(({ text }) => text));
      const words = texts.flatMap((text) => [...text.matchAll(/The sample word is ([a-z]+-[a-f0-9]{8})\./g)]).map(([, word]) => word);
      const finish = [...texts, ...userTexts(this.prompt)].map((text) => /Also put the word (finish-[a-f0-9]{8}) at the end of your reply\./.exec(text)?.[1])
        .find((word) => word !== undefined);
      if (words.length !== 2 || finish === undefined) throw new Error("No sample words or later text");
      this.steps.text.call(this, [...words, finish].join(" "));
    },
    message(message) { this.messages.push(message); this.wake(); },
    /** Call a tool as the SDK does. Do not wait for its result. */
    call(name, input, context) {
      const { execute } = this.options.local.customTools[name];
      const own = { sessionId: this.agent.agentId, signal: this.abort.signal };
      this.pending.push(execute(input, { ...own, ...context }));
    },
    abortedCall(name, context) {
      const { execute } = this.options.local.customTools[name];
      this.pending.push(execute({}, { sessionId: this.agent.agentId, signal: AbortSignal.abort(), ...context }));
    },
    /** Wait for each result, and give them back as text. */
    async results() {
      const results = await Promise.all(this.pending);
      record("results", results);
      this.update({ type: "text-delta", text: JSON.stringify(results) });
    },
    async programs() { this.update({ type: "text-delta", text: JSON.stringify(await tryPrograms()) }); },
    /** Hide each network fault, as a real SDK can do. */
    async connect(port, host) {
      const socket = connect(port, host);
      const seen = await new Promise((resolve) => { socket.once("connect", () => resolve("connected")).once("error", ({ code }) => resolve(code)); });
      socket.destroy();
      this.update({ type: "text-delta", text: `${seen} ` });
    },
    async lookup(name) {
      let seen = "found";
      try { await lookup(name); } catch ({ code }) { seen = code; }
      this.update({ type: "text-delta", text: `${seen} ` });
    },
    observeProgram() { globalThis[Symbol.for("subswitch.test.observerProgram")](); },
    async sleep(ms) { await new Promise((resolve) => { setTimeout(resolve, ms); }); },
    /** Go on when a file exists. */
    async file(path) { for (let i = 0; i < 1_000 && !existsSync(path); i++) await new Promise((resolve) => { setTimeout(resolve, 10); }); },
    async hang() { await new Promise(() => {}); },
    repeat(times, update) { for (let i = 0; i < times; i++) this.update(update); },
    end(result) { return result; },
    reject(error) { throw sdkError(error); },
    stuckCancel() { this.stuck = true; },
    print() { console.log(SECRET, this.agent.key); console.error(SECRET, this.agent.key); process.stderr.write(this.agent.key); },
    crash() { setTimeout(() => { throw new Error(`${SECRET} ${this.agent.key}`); }, 0); },
  };
  async *stream() {
    for (let next = 0; ;) {
      while (next < this.messages.length) yield this.messages[next++];
      if (this.ended) return;
      await new Promise((resolve) => { this.wake = resolve; });
    }
  }
  wait() { return this.finished; }
  async cancel() {
    record("cancel", this.agent.chat);
    if (this.stuck) await new Promise(() => {});
    this.status = "cancelled";
    this.abort.abort();
  }
}

export class Agent {
  static async create(options) {
    record("create", options);
    if (settings.slowCreate) await new Promise(() => {});
    const failure = options.model.params.find(({ id }) => id === "fail");
    if (failure !== undefined) throw sdkError(JSON.parse(failure.value));
    writeFileSync(join(options.local.store.folder, "agents.ndjson"), "{}\n");
    return {
      agentId: `agent-${randomUUID()}`, key: options.apiKey, chat: options.local.store.folder,
      async send(prompt, sendOptions) {
        const { signal, ...rest } = sendOptions;
        record("send", { ...rest, promptBytes: Buffer.byteLength(prompt), signal: signal instanceof AbortSignal });
        if (typeof settings.sendTrace === "string") appendFileSync(settings.sendTrace, "send\n");
        const project = options.local.cwd.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "");
        const homeData = join(process.env.HOME, ".cursor");
        const id = settings.leakTranscript ? "fictional-transcript" : this.agentId;
        const data = process.env.CURSOR_DATA_DIR?.trim() ? process.env.CURSOR_DATA_DIR : homeData;
        const folder = join(settings.leakTranscript ? homeData : data, "projects",
          settings.leakTranscript ? "fictional-project" : project, "agent-transcripts", id);
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        appendFileSync(join(folder, `${id}.jsonl`), `${JSON.stringify({ prompt })}\n`, { mode: 0o600 });
        const script = nextScript(prompt);
        const [first, value] = script[0] ?? [];
        // A step for the time before the run exists.
        if (first === "rejectSend") throw sdkError(value);
        if (first === "slowSend") {
          await new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason), { once: true }); });
        }
        return new FakeRun(this, prompt, sendOptions, script);
      },
      close() { record("close", options.local.store.folder); },
    };
  }
  static async disposeLocalStores() { record("dispose", true); }
}

export class Cursor {
  static models = {
    async list(options) {
      record("models", options);
      if (settings.modelsFail !== undefined) throw sdkError(settings.modelsFail);
      return settings.models ?? [];
    },
  };
  static auth = {
    async login({ onLoginUrl, store, signal, ...rest }) {
      record("login", { ...rest, path: store.path });
      onLoginUrl(settings.loginUrl ?? "https://sign-in.example.test/login?flow=1");
      if (settings.loginWaits) await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); });
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      if (signal.aborted || settings.loginFails) throw sdkError({ name: "AuthenticationError" });
      if (!existsSync(dirname(store.path))) mkdirSync(dirname(store.path), { recursive: true, mode: 0o700 });
      writeFileSync(store.path, JSON.stringify(settings.stored), { mode: settings.storedMode ?? 0o600 });
      return { ...settings.stored };
    },
  };
}
