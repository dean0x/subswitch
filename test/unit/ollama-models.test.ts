import assert from "node:assert/strict";
import { it } from "node:test";
import {
  fixedOllamaContext,
  isOllamaCloudName,
  OLLAMA_VERSION_FLOOR,
  ollamaModelRoutability,
  parseOllamaModelId,
  parseOllamaVersion,
  selectOllamaRuleSet,
} from "../../src/ollama-models.js";
import type { OllamaModelEvidence, OllamaRunnerRules } from "../../src/ollama-models.js";
import vectors from "../fixtures/ollama-id-vectors.json" with { type: "json" };

const evidence: OllamaModelEvidence = {
  key: {
    canonicalName: "gemma4:latest",
    address: "127.0.0.1:11434",
    serverVersion: "0.40.23",
    digest: "a".repeat(64),
  },
  locality: "local",
  hasTools: true,
  trainedContext: 40_001,
  runner: "llamacpp",
  runnerKind: "llama-shift",
  hasUnverifiedKeys: false,
};

it("keeps explicit tags and adds latest to valid short IDs", () => {
  for (const { input, canonical } of vectors.accept) {
    assert.deepEqual(parseOllamaModelId(input), { ok: true, value: canonical }, input);
  }
});

it("refuses malformed IDs and IDs that exceed the limit after canonicalization", () => {
  for (const input of [...vectors.refuse, null, 42]) {
    assert.deepEqual(parseOllamaModelId(input), { ok: false, error: "invalid_id" }, JSON.stringify(input));
  }
});

it("applies the 80-byte part limit to the namespace, model and tag, not the host", () => {
  const part = "m".repeat(80);
  for (const input of [part, `${part}/x`, `x:${part}`, `${part}a/ns/x`]) {
    assert.ok(parseOllamaModelId(input).ok, input);
  }
  for (const input of [`${part}a`, `${part}a/x`, `x:${part}a`]) {
    assert.deepEqual(parseOllamaModelId(input), { ok: false, error: "invalid_id" }, input);
  }
});

it("checks only the trimmed tag for cloud forms and the local selector", () => {
  for (const name of [...vectors.cloud.refuse, "ns/x: LoCaL \t", "x: CLOUD "]) {
    assert.equal(isOllamaCloudName(name), true, name);
  }
  for (const name of vectors.cloud.accept) {
    assert.equal(isOllamaCloudName(name), false, name);
  }
});

it("checks the version syntax and the 0.40.23 floor", () => {
  assert.equal(OLLAMA_VERSION_FLOOR, "0.40.23");
  for (const version of ["0.40.23", "0.40.25-rc1", "0.40.26", "1000.9999.9999-rc999"]) {
    assert.deepEqual(parseOllamaVersion(version), { ok: true, value: version });
  }
  for (const version of ["0.22.1", "0.40.9", "0.40.22", "0.40.23-rc1"]) {
    assert.deepEqual(parseOllamaVersion(version), { ok: false, error: "too_old" }, version);
  }
  for (const version of [undefined, 40, "v0.40.23", "0.40", " 0.40.23", "0.40.23\n", "0.40.23+local", "0.40.23-rc", "0.40.23-rc9999", "10000.0.0"]) {
    assert.deepEqual(parseOllamaVersion(version), { ok: false, error: "invalid_version" }, String(version));
  }
});

it("selects the rule set for each finished 0.40 release from 0.40.23 and for no other version", () => {
  const rules = selectOllamaRuleSet("0.40.23");
  assert.ok(rules);
  for (const version of ["0.40.24", "0.40.25", "0.40.26", "0.40.27", "0.40.100", "0.40.9999"]) {
    assert.equal(selectOllamaRuleSet(version), rules, version);
  }
  for (const version of ["0.22.1", "0.40.0", "0.40.9", "0.40.22", "0.40.25-rc1", "0.40.26-rc1", "0.40.27-rc1", "0.40.025", "0.40.027",
    "00.40.27", "0.040.27", "0.4.27", "0.4.0.27", "0.400.27", "0.39.27", "0.41.0", "0.41.27", "1.0.0", "1.40.27", "0.40", "0.40.", "0.40.10000",
    "v0.40.27", " 0.40.27", "0.40.27\n", "0.40.27+local", "0.40.2e3", "", "__proto__", "constructor", "__proto__.27"]) {
    assert.equal(selectOllamaRuleSet(version), undefined, version);
  }
});

const runnerReplies = [
  {
    kind: "llama-shift",
    numCtxBoundsPrompt: true,
    overflow: "the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length",
    load: [
      "llama-server reported out-of-memory during startup: allocation failed",
      "llama-server process has terminated: exit status 1: allocation failed",
      "timed out waiting for llama-server to start - allocation failed",
    ],
  },
  {
    kind: "llama-no-shift",
    numCtxBoundsPrompt: true,
    overflow: "request (65536 tokens) exceeds the available context size (65536 tokens), try increasing it",
    load: ["llama-server startup failed after projector CPU offload retry: allocation failed"],
  },
  {
    kind: "mlx",
    numCtxBoundsPrompt: false,
    overflow: "input length (65537 tokens) exceeds the model's maximum context length (65536 tokens)",
    load: ["model requires 80.1 GiB but only 64 GiB are available (after 1 MiB overhead)"],
  },
] as const;

it("records each runner's overflow and load reply at each proven tag", () => {
  for (const version of ["0.40.23", "0.40.24", "0.40.25", "0.40.26"]) {
    const ruleSet = selectOllamaRuleSet(version);
    assert.ok(ruleSet, version);
    for (const reply of runnerReplies) {
      const runner = ruleSet.runners.get(reply.kind);
      assert.ok(runner, `${version} ${reply.kind}`);
      const { overflow, loadOutOfMemory }: OllamaRunnerRules = runner;
      const matchesOverflow = (text: string) =>
        typeof overflow.text === "string" ? text === overflow.text : overflow.text.test(text);
      assert.equal(runner.numCtxBoundsPrompt, reply.numCtxBoundsPrompt);
      assert.equal(overflow.status, 400);
      assert.equal(matchesOverflow(reply.overflow), true);
      assert.equal(matchesOverflow(`${reply.overflow}\n`), false);
      if (reply.kind !== "llama-shift") {
        assert.equal(matchesOverflow(reply.overflow.replace(/[0-9]+/, "N")), false);
        assert.equal(matchesOverflow(reply.overflow.replace(/[0-9]+(?= tokens\)[^0-9]*$)/, "M")), false);
      }
      assert.equal(loadOutOfMemory.status, 500);
      for (const text of reply.load) {
        assert.equal(loadOutOfMemory.patterns.some((pattern) => pattern.test(text)), true, text);
        assert.equal(loadOutOfMemory.patterns.some((pattern) => pattern.test(`error: ${text}`)), false, text);
      }
      assert.equal(loadOutOfMemory.patterns.some((pattern) => pattern.test("model load failed")), false);
    }
  }
});

it("bounds and rounds the fixed context without rounding up", () => {
  for (const [trained, numCtx] of [[32_768, 32_768], [33_023, 32_768], [33_024, 33_024], [40_001, 39_936], [65_535, 65_280], [65_536, 65_536], [131_072, 65_536]]) {
    assert.deepEqual(fixedOllamaContext(trained), { ok: true, value: numCtx }, String(trained));
  }
  assert.deepEqual(fixedOllamaContext(32_767), { ok: false, error: "context_too_short" });
  for (const trained of [undefined, NaN, Infinity, 32_768.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(fixedOllamaContext(trained), { ok: false, error: "context_unverified" }, String(trained));
  }
});

it("accepts checked canonical evidence for each proven runner", () => {
  for (const { kind, numCtxBoundsPrompt } of runnerReplies) {
    const result = ollamaModelRoutability({ ...evidence, runnerKind: kind, runner: kind === "mlx" ? "mlx" : "llamacpp" });
    assert.ok(result.ok, kind);
    assert.equal(result.value.numCtx, 39_936);
    assert.equal(result.value.runnerRules.numCtxBoundsPrompt, numCtxBoundsPrompt);
  }
});

it("refuses evidence without a canonical ID, locality, verified keys, tools or context", () => {
  const cases = [
    [{ ...evidence, key: { ...evidence.key, canonicalName: "gemma4" } }, "invalid_id"],
    [{ ...evidence, key: { ...evidence.key, canonicalName: "gemma4..x:latest" } }, "invalid_id"],
    [{ ...evidence, key: { ...evidence.key, canonicalName: "gemma4:LoCaL" } }, "cloud_refused"],
    [{ ...evidence, locality: "remote" }, "cloud_refused"],
    [{ ...evidence, locality: "unverified" }, "model_unverified"],
    [{ ...evidence, hasUnverifiedKeys: true }, "model_unverified"],
    [{ ...evidence, hasTools: false }, "no_tools"],
    [{ ...evidence, trainedContext: 32_767 }, "context_too_short"],
    [{ ...evidence, trainedContext: undefined }, "context_unverified"],
  ] as const;
  for (const [candidate, reason] of cases) {
    assert.deepEqual(ollamaModelRoutability(candidate), { ok: false, error: reason });
  }
});

it("refuses an undecidable runner or a runner proven only at another tag", () => {
  for (const runnerKind of [undefined, "go"] as const) {
    assert.deepEqual(ollamaModelRoutability({ ...evidence, runnerKind }), { ok: false, error: "runner_unproven" });
  }
});

it("refuses an absent explicit runner or one that disagrees with the runner kind", () => {
  for (const runner of [undefined, "mlx"] as const) {
    assert.deepEqual(ollamaModelRoutability({ ...evidence, runner }), { ok: false, error: "runner_unproven" });
  }
});

it("refuses otherwise identical evidence from a gap or a newer version", () => {
  for (const { kind } of runnerReplies) {
    const candidate: OllamaModelEvidence = {
      ...evidence,
      runner: kind === "mlx" ? "mlx" : "llamacpp",
      runnerKind: kind,
      key: { ...evidence.key, serverVersion: "0.40.25" },
    };
    assert.ok(ollamaModelRoutability(candidate).ok, `${kind} ${candidate.key.serverVersion}`);
    for (const serverVersion of ["0.40.26-rc1", "0.41.0"]) {
      assert.deepEqual(
        ollamaModelRoutability({ ...candidate, key: { ...candidate.key, serverVersion } }),
        { ok: false, error: "runner_unproven" },
        `${kind} ${serverVersion}`,
      );
    }
  }
});
