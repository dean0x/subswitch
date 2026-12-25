import assert from "node:assert/strict";
import { it } from "node:test";
import { parseOllamaTagsReply, parseOllamaVersionReply, projectOllamaShowEvidence } from "../../src/ollama-discovery.js";
import { selectOllamaRuleSet } from "../../src/ollama-models.js";
import type { Result } from "../../src/result.js";
import {
  OLLAMA_DISCOVERY_ADDRESS as address, OLLAMA_DISCOVERY_DIGEST as digest, OLLAMA_DISCOVERY_VERSION as version,
  ollamaShowForbidden, ollamaShowReply as show, ollamaTagsRow as row,
} from "../fixtures/ollama-replies.js";

const json = JSON.stringify;
const refused = <T>(error: T) => ({ ok: false, error });
const blocked = <T>(reason: T) => ({ routable: false, reason });
const tags = (models: readonly unknown[], serverVersion = version) =>
  parseOllamaTagsReply(json({ models }), address, serverVersion);

function valueOf<T, E>(result: Result<T, E>): T {
  assert.ok(result.ok, json(result));
  return result.value;
}

function showWork() {
  const [candidate] = valueOf(tags([row])).rows;
  assert.equal(candidate?.kind, "show");
  return candidate;
}

it("reads an exact version reply and checks the floor", () => {
  assert.equal(valueOf(parseOllamaVersionReply('{"version":"0.40.23"}')), "0.40.23");
  assert.deepEqual(parseOllamaVersionReply('{"version":"0.40.22"}'), refused("too_old"));
  for (const body of ['{"version":40}', '{"version":"0.40.25","extra":true}', '{}', '[]', '{']) {
    assert.deepEqual(parseOllamaVersionReply(body), refused("bad_reply"));
  }
});

it("projects a verdict from the show tools and trained context at every proven tag", () => {
  for (const serverVersion of ["0.40.23", "0.40.24", "0.40.25", "0.40.26"]) {
    const [candidate] = valueOf(tags([row], serverVersion)).rows;
    assert.equal(candidate?.kind, "show");
    const checked = projectOllamaShowEvidence(candidate, 200, json(show));
    assert.deepEqual(checked.evidence, {
      key: { canonicalName: "llama3:latest", address, serverVersion, digest },
      runner: "llamacpp", runnerKind: "llama-shift", trainedContext: 40_001,
      hasTools: true, hasUnverifiedKeys: false, locality: "local",
    });
    assert.deepEqual(checked.verdict, { routable: true, numCtx: 39_936 });
  }
});

it("takes vision and thinking only from a valid show reply, not tags or projector data", () => {
  const [candidate] = valueOf(tags([{ ...row, capabilities: ["tools", "vision", "thinking"] }])).rows;
  assert.equal(candidate?.kind, "show");
  const neither = { vision: false, thinking: false };
  const both = { ...show, capabilities: ["tools", "thinking", "vision"] };
  for (const [body, expected] of [
    [{ ...show, projector_info: {} }, neither],
    [{ ...show, capabilities: ["tools", "vision"] }, { vision: true, thinking: false }],
    [{ ...show, capabilities: ["thinking", "tools"] }, { vision: false, thinking: true }],
    [both, { vision: true, thinking: true }],
    [{ ...both, extra: true }, neither],
    [{ ...both, remote_model: "" }, neither],
  ] as const) {
    assert.deepEqual(projectOllamaShowEvidence(candidate, 200, json(body)).capabilities, expected);
  }
  assert.deepEqual(projectOllamaShowEvidence(candidate, 403, json(both)).capabilities, neither);
});

it("keeps the explicit tags runner in both the show request and evidence", () => {
  const candidate = showWork();
  assert.deepEqual(candidate.request, { model: "llama3:latest", runner: "llamacpp" });
  const checked = projectOllamaShowEvidence(candidate, 200, json(show));
  assert.equal(checked.evidence.runner, candidate.request.runner);
});

it("binds evidence to the validated address and tags digest, not to any show digest", () => {
  const tag = { ...row, digest: "b".repeat(64) };
  const endpoint = "[::1]:12345";
  const [candidate] = valueOf(parseOllamaTagsReply(json({ models: [tag] }), endpoint, version)).rows;
  assert.equal(candidate?.kind, "show");
  const checked = projectOllamaShowEvidence(candidate, 200, json({ ...show, manifests: [{ digest: `sha256:${digest}` }] }));
  assert.deepEqual(checked.evidence.key, {
    canonicalName: "llama3:latest", address: endpoint, serverVersion: version, digest: "b".repeat(64),
  });
  assert.equal(checked.verdict.routable, true);
  assert.deepEqual(parseOllamaTagsReply(json({ models: [tag] }), "localhost:12345", version), refused("invalid_address"));
  for (const badDigest of [`sha256:${digest}`, digest.toUpperCase(), digest.slice(1)]) {
    const reply = valueOf(tags([{ ...row, digest: badDigest }]));
    assert.deepEqual(reply.rows, [{ kind: "skipped", verdict: blocked("model_unverified") }]);
  }
});

it("checks optional Go fields and excludes names that lack a verified explicit runner", () => {
  const { runner: _runner, ...details } = row.details;
  for (const tag of [{ ...row, details }, { ...row, details: { ...details, runner: "unknown" } }]) {
    const [candidate] = valueOf(tags([tag])).rows;
    assert.equal(candidate?.kind, "checked");
    assert.deepEqual(candidate.verdict, blocked("runner_unproven"));
  }
  const [candidate] = valueOf(tags([{ ...row, details: { ...row.details, families: "llama" } }])).rows;
  assert.equal(candidate?.kind, "checked");
  assert.deepEqual(candidate.verdict, blocked("model_unverified"));
});

it("keeps remote, cloud-form, or unknown tags rows out of the show work list", () => {
  const cloudName = "ns/model:8b-Cloudy";
  const candidates = [
    { ...row, remote_host: "" }, { ...row, remote_model: null },
    { ...row, name: cloudName, model: cloudName }, { ...row, new_key: false },
    { ...row, details: { ...row.details, new_key: false } },
  ];
  const reply = valueOf(tags(candidates.map((tag, index) => index === 2 ? tag : {
    ...tag, name: `test-${index}`, model: `test-${index}`,
  })));
  assert.deepEqual(reply.rows.map(({ kind, verdict }) => [kind, verdict]), [
    ["checked", blocked("cloud_refused")], ["checked", blocked("cloud_refused")],
    ["checked", blocked("cloud_refused")], ["checked", blocked("model_unverified")],
    ["checked", blocked("model_unverified")],
  ]);
});

it("counts unreadable and digest-reference names without retaining them", () => {
  const names = ["bad!\nname", "a".repeat(129), "A0123456789F", digest,
    "sha256:A0123456789F", "sha256-A0123456789F", "llamacpp:A0123456789F"];
  const reply = valueOf(tags(names.map((name) => ({ ...row, name, model: name }))));
  assert.deepEqual(reply, {
    skippedNames: names.length,
    rows: names.map(() => ({ kind: "skipped", verdict: blocked("invalid_id") })),
  });
});

it("refuses duplicate canonical names even when the duplicate has no valid digest", () => {
  const reply = valueOf(tags([row, { ...row, name: "llama3", model: "llama3", digest: false }]));
  assert.deepEqual(reply.rows.map(({ verdict }) => verdict), [blocked("ambiguous_name"), blocked("ambiguous_name")]);
});

it("does not schedule a show when Ollama can resolve a second row to the same name", () => {
  for (const name of ["LLaMa3:LATEST", "library/llama3", "registry.ollama.ai/Library/llama3:latest"]) {
    const reply = valueOf(tags([row, { ...row, name, model: name, remote_host: "" }]));
    assert.deepEqual(reply.rows.map(({ verdict }) => verdict), [blocked("ambiguous_name"), blocked("ambiguous_name")]);
  }
  const name = "team/llama3";
  assert.deepEqual(valueOf(tags([row, { ...row, name, model: name }])).rows.map(({ kind }) => kind), ["show", "show"]);
});

it("refuses conflicting name fields and any other row that shares either name", () => {
  const reply = valueOf(tags([row, { ...row, name: "second" }, { ...row, name: "second", model: "second" }]));
  assert.deepEqual(reply.rows.map(({ verdict }) => verdict), Array(3).fill(blocked("ambiguous_name")));
});

it("distinguishes a checked empty list from a discovery failure", () => {
  assert.deepEqual(valueOf(tags([])), { skippedNames: 0, rows: [] });
  for (const body of ['{}', '{', '{"models":{},"extra":true}', '{"models":[],"extra":true}']) {
    assert.deepEqual(parseOllamaTagsReply(body, address, version), refused("bad_reply"));
  }
});

it("enforces the body caps in UTF-8 bytes and the tags row cap", () => {
  const max = 1_048_576;
  assert.equal(valueOf(tags(Array.from({ length: 256 }, (_, i) => ({ ...row, name: `m${i}`, model: `m${i}` })))).rows.length, 256);
  assert.deepEqual(tags(Array(257).fill(row)), refused("too_many_models"));
  const versionBody = '{"version":"0.40.25"}';
  assert.equal(valueOf(parseOllamaVersionReply(versionBody.padEnd(1024))), version);
  assert.deepEqual(parseOllamaVersionReply(versionBody.padEnd(1025)), refused("reply_too_large"));
  assert.equal(valueOf(parseOllamaTagsReply('{"models":[]}'.padEnd(max), address, version)).rows.length, 0);
  assert.deepEqual(tags([{ ...row, extra: "é".repeat(max / 2) }]), refused("reply_too_large"));
  const candidate = showWork();
  assert.equal(projectOllamaShowEvidence(candidate, 200, json(show).padEnd(max)).verdict.routable, true);
  assert.deepEqual(projectOllamaShowEvidence(candidate, 200, json({ ...show, system: "é".repeat(max / 2) })).verdict,
    blocked("model_unverified"));
});

it("limits families and capabilities in each tags row without losing its verdict", () => {
  const makeTag = [(list: unknown[]) => ({ ...row, details: { ...row.details, families: list } }),
    (list: unknown[]) => ({ ...row, capabilities: list })];
  for (const withList of makeTag) {
    const atLimit: unknown[] = Array(1024).fill("llama");
    assert.equal(valueOf(tags([withList(atLimit)])).rows[0]?.kind, "show");
    const valid = withList([...atLimit, "llama"]);
    const malformed = withList([...atLimit, null]);
    for (const tag of [valid, malformed]) {
      const body = json({ models: [tag] });
      assert.ok(Buffer.byteLength(body) < 1_048_576);
      const [candidate] = valueOf(parseOllamaTagsReply(body, address, version)).rows;
      assert.equal(candidate?.kind, "checked");
      assert.deepEqual(candidate.verdict, blocked("model_unverified"));
    }
  }
});

it("limits nested tensor dimensions before it validates the show list items", () => {
  const work = showWork();
  const atLimit: unknown[] = Array(1024).fill(1);
  const withShape = (shape: unknown[]) => json({ ...show, tensors: [{ name: "tensor", type: "F32", shape }] });
  assert.equal(projectOllamaShowEvidence(work, 200, withShape(atLimit)).verdict.routable, true);
  for (const last of [1, null]) {
    const body = withShape([...atLimit, last]);
    assert.ok(Buffer.byteLength(body) < 1_048_576);
    assert.deepEqual(projectOllamaShowEvidence(work, 200, body).verdict, blocked("model_unverified"));
  }
});

it("keeps unknown show keys when a different array item is invalid", () => {
  const work = showWork();
  const body = json({ ...show, manifests: [{ digest: 1 }, { new_key: true }] });
  const checked = projectOllamaShowEvidence(work, 200, body);
  assert.deepEqual(checked.verdict, blocked("model_unverified"));
  assert.equal(checked.evidence.hasUnverifiedKeys, true);
});

it("refuses remote, unknown, or malformed show replies without raw text", () => {
  const candidate = showWork();
  for (const body of [json({ ...show, remote_host: "" }), json({ ...show, remote_model: null })]) {
    const checked = projectOllamaShowEvidence(candidate, 200, body);
    assert.deepEqual(checked.verdict, blocked("cloud_refused"));
    assert.equal(checked.evidence.locality, "remote");
  }
  for (const body of ['{', json({ ...show, digest }), json({ ...show, new_key: "private text" }),
    json({ ...show, capabilities: ["tools", 7] }), json({ ...show, serving_context_length: "2048" }),
    json({ ...show, model_info: [] }), json({ ...show, model_info: { "general.architecture": 42 } }),
    json({ ...show, model_info: { "general.architecture": "llama", "llama.context_length": "65536" } }),
    json({ ...show, model_info: { "general.architecture": "gemma4", "gemma4.vision.block_count": true } }),
    json({ ...show, manifests: [{ digest: `sha256:${digest}`, new_key: true }] }),
  ]) {
    const checked = projectOllamaShowEvidence(candidate, 200, body);
    assert.deepEqual(checked.verdict, blocked("model_unverified"), body);
    assert.equal(checked.evidence.locality, "unverified");
    assert.doesNotMatch(json(checked), /private text/);
  }
});

it("preserves checked no-tools, short-context, and unknown context evidence", () => {
  const candidate = showWork();
  for (const [context, capabilities, reason] of [
    [65_536, undefined, "no_tools"], [32_767, ["tools"], "context_too_short"],
    [undefined, ["tools"], "context_unverified"],
  ] as const) {
    const checked = projectOllamaShowEvidence(candidate, 200, json({ ...show, capabilities,
      model_info: { "general.architecture": "llama", "llama.context_length": context },
    }));
    assert.equal(checked.evidence.locality, "local");
    assert.equal(checked.evidence.trainedContext, context);
    assert.deepEqual(checked.verdict, blocked(reason));
  }
});

it("projects family, separate projector, embedded projector, and MLX runner kinds", () => {
  const cases = [
    [{ ...show, details: { ...show.details, family: "deepseek2" } }, "llama-no-shift", "llamacpp"],
    [{ ...show, details: { ...show.details, families: ["deepseek2"] } }, "llama-no-shift", "llamacpp"],
    [{ ...show, projector_info: {} }, "llama-no-shift", "llamacpp"],
    ...["vision", "audio"].map((cap) => [{ ...show, capabilities: ["tools", cap],
      model_info: { "general.architecture": "gemma4", "gemma4.context_length": 65_536 },
    }, "llama-no-shift", "llamacpp"] as const),
    [{ ...show, model_info: { "general.architecture": "qwen3vl", "qwen3vl.context_length": 65_536,
      "qwen3vl.vision.block_count": 28 } }, "llama-no-shift", "llamacpp"],
    [{ ...show, details: { ...show.details, format: "safetensors" } }, "mlx", "mlx"],
  ] as const;
  for (const [body, kind, runner] of cases) {
    const [candidate] = valueOf(tags([{ ...row, details: { ...row.details, runner } }])).rows;
    assert.equal(candidate?.kind, "show");
    const checked = projectOllamaShowEvidence(candidate, 200, json(body));
    assert.equal(checked.evidence.runnerKind, kind);
    assert.equal(checked.verdict.routable, true);
  }
});

it("does not guess a kind when the non-verbose show fields cannot prove it", () => {
  const candidate = showWork();
  for (const body of [
    { ...show, model_info: { "general.architecture": "gemma4", "gemma4.context_length": 65_536 } },
    { ...show, model_info: {} },
    { ...show, details: { ...show.details, format: "unknown" } },
    { ...show, details: { ...show.details, format: "safetensors" } },
  ]) {
    const checked = projectOllamaShowEvidence(candidate, 200, json(body));
    assert.equal(checked.evidence.runnerKind, undefined);
    assert.deepEqual(checked.verdict, blocked("runner_unproven"));
  }
});

it("keeps a show 403 as row evidence and leaves another row routable", () => {
  const { rows } = valueOf(tags([row, { ...row, model: "second", name: "second" }]));
  const [first, second] = rows;
  assert.equal(first?.kind, "show");
  assert.equal(second?.kind, "show");
  const checked = projectOllamaShowEvidence(first, 403, ollamaShowForbidden);
  assert.deepEqual(checked.verdict, blocked("model_unverified"));
  assert.equal(checked.evidence.key.canonicalName, "llama3:latest");
  assert.doesNotMatch(json(checked), /ollama cloud is disabled/);
  assert.deepEqual(projectOllamaShowEvidence(first, 403, json(show)).verdict, blocked("model_unverified"));
  assert.equal(projectOllamaShowEvidence(second, 200, json(show)).verdict.routable, true);
});

it("records the chat chunk shape in the same selected rule set", () => {
  const chunk = {
    model: "llama3:latest", created_at: show.modified_at, done: true, done_reason: "stop",
    message: { role: "assistant", content: "", tool_calls: [{ function: { index: 0, name: "run", arguments: { FreeKey: 9 } } }] },
    prompt_eval_cached_count: 0, eval_count: 5,
    logprobs: [{ token: "a", logprob: -0.1, top_logprobs: [{ token: "b", logprob: -0.2 }] }],
  };
  for (const tag of ["0.40.23", "0.40.24", "0.40.25", "0.40.26"]) {
    const rules = selectOllamaRuleSet(tag);
    assert.ok(rules?.replies?.chat?.safeParse(chunk).success);
    assert.equal(rules.replies.chat.safeParse({ ...chunk, unknown: 1 }).success, false);
    assert.equal(rules.replies.chat.safeParse({ ...chunk, prompt_eval_cached_count: "0" }).success, false);
    assert.equal(rules.replies.chat.safeParse({ ...chunk, message: { ...chunk.message, unknown: 1 } }).success, false);
  }
});

it("does not use a nearby rule set for a newer release or a gap version", () => {
  for (const serverVersion of ["0.40.27", "0.40.26-rc1"]) {
    assert.equal(valueOf(parseOllamaVersionReply(json({ version: serverVersion }))), serverVersion);
    const [candidate] = valueOf(tags([row], serverVersion)).rows;
    assert.equal(candidate?.kind, "checked");
    assert.equal(candidate.evidence.key.serverVersion, serverVersion);
    assert.deepEqual(candidate.verdict, blocked("runner_unproven"));
  }
});
