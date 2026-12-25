import assert from "node:assert/strict";
import { it } from "node:test";
import {
  isTogetherModelId, OFFERED_TOGETHER_MODELS, TOGETHER_DEFAULT_CAPABILITIES, TOGETHER_MODELS, togetherRemovalText,
} from "../../src/together-models.js";

// No live check has confirmed price or image support yet, so every row is UNCONFIRMED.
const UNCONFIRMED = { price: false, images: false };
const row = { maxOutputTokens: 16_384, reasoningReplay: "tool-turns", reasoningField: "reasoning_content", confirmed: UNCONFIRMED };

it("holds the six Together catalog rows with their exact data", () => {
  assert.deepEqual(TOGETHER_MODELS, [
    { ...row, name: "Qwen3.8 Flash", id: "Qwen/Qwen3.8-Flash", family: "qwen3.8-flash",
      contextWindow: 1_000_000, images: true, priceInPerMTokens: 0.15, priceOutPerMTokens: 0.47, removedOn: "2027-01-04" },
    { ...row, name: "DeepSeek V4 Pro", id: "deepseek-ai/DeepSeek-V4-Pro-0813", family: "deepseek-v4-pro",
      contextWindow: 1_048_576, images: false, reasoningField: "reasoning", priceInPerMTokens: 1.32, priceOutPerMTokens: 3.96,
      removedOn: "2026-12-09" },
    { ...row, name: "DeepSeek V4.1 Flash", id: "deepseek-ai/DeepSeek-V4.1-Flash-1017", family: "deepseek-v4.1-flash",
      contextWindow: 1_000_000, images: true, priceInPerMTokens: 0.30, priceOutPerMTokens: 1.20 },
    { ...row, name: "GLM-5.3", id: "zai-org/GLM-5.3", family: "glm-5.3",
      contextWindow: 1_048_575, images: false, priceInPerMTokens: 1.26, priceOutPerMTokens: 3.96 },
    { ...row, name: "GLM-5.3 Flash", id: "zai-org/GLM-5.3-Flash", family: "glm-5.3-flash",
      contextWindow: 1_048_575, images: true, priceInPerMTokens: 0.15, priceOutPerMTokens: 0.50 },
    { ...row, name: "Kimi K3.1 Pro", id: "moonshotai/Kimi-K3.1-Pro",
      contextWindow: 1_048_576, images: true, reasoningReplay: "every-turn", priceInPerMTokens: 2.00, priceOutPerMTokens: 10.00 },
  ]);
});

it("offers only the rows with no removal date", () => {
  assert.deepEqual(OFFERED_TOGETHER_MODELS.map(({ id }) => id), [
    "deepseek-ai/DeepSeek-V4.1-Flash-1017", "zai-org/GLM-5.3", "zai-org/GLM-5.3-Flash", "moonshotai/Kimi-K3.1-Pro",
  ]);
});

it("names the working models from the removal day on, and gives no text before that day or for other models", () => {
  const named = (name: string) => TOGETHER_MODELS.find((model) => model.name === name);
  const names = "together:deepseek-v4.1-flash, together:glm-5.3, together:glm-5.3-flash, together:moonshotai/Kimi-K3.1-Pro";
  const day = Date.parse("2027-01-04T00:00:00Z");
  assert.equal(togetherRemovalText(named("Qwen3.8 Flash"), day - 1), undefined);
  assert.equal(togetherRemovalText(named("Qwen3.8 Flash"), day),
    `Together removed Qwen3.8 Flash on 2027-01-04. Use one of these model names: ${names}.`);
  assert.equal(togetherRemovalText(named("DeepSeek V4 Pro"), Date.parse("2026-12-25")),
    `Together removed DeepSeek V4 Pro on 2026-12-09. Use one of these model names: ${names}.`);
  assert.equal(togetherRemovalText(named("GLM-5.3"), day), undefined);
  assert.equal(togetherRemovalText(undefined, day), undefined);
});

it("replays reasoning in the reasoning field only for DeepSeek V4 Pro and on text turns only for Kimi K3.1 Pro", () => {
  assert.deepEqual(
    TOGETHER_MODELS.filter((model) => model.reasoningField !== "reasoning_content").map((model) => [model.id, model.reasoningField]),
    [["deepseek-ai/DeepSeek-V4-Pro-0813", "reasoning"]],
  );
  assert.deepEqual(
    TOGETHER_MODELS.filter((model) => model.reasoningReplay !== "tool-turns").map((model) => [model.id, model.reasoningReplay]),
    [["moonshotai/Kimi-K3.1-Pro", "every-turn"]],
  );
});

it("turns off inline images only for GLM-5.3 and DeepSeek V4 Pro", () => {
  assert.deepEqual(
    TOGETHER_MODELS.filter((model) => !model.images).map((model) => model.id),
    ["deepseek-ai/DeepSeek-V4-Pro-0813", "zai-org/GLM-5.3"],
  );
});

it("declares five distinct families and uses ids that pass the Together id grammar", () => {
  const families = TOGETHER_MODELS.map((model) => model.family).filter((family) => family !== undefined);
  assert.equal(families.length, 5);
  assert.equal(new Set(families).size, families.length);
  assert.deepEqual(TOGETHER_MODELS.filter((model) => !isTogetherModelId(model.id)), []);
});

it("accepts Together model IDs that match the grammar and length limit", () => {
  for (const id of ["A", "a0", "org/Model_1.0:variant-2", "a".repeat(200)]) {
    assert.equal(isTogetherModelId(id), true, JSON.stringify(id));
  }
});

it("rejects Together model IDs outside the grammar or length limit", () => {
  for (const id of ["", "/org/model", "model name", "model\r\n", "model|suffix", "é-model", "a".repeat(201)]) {
    assert.equal(isTogetherModelId(id), false, JSON.stringify(id));
  }
});

it("leaves unknown model limits unset and replays tool-turn reasoning in reasoning_content", () => {
  assert.deepEqual(TOGETHER_DEFAULT_CAPABILITIES, {
    contextWindow: undefined,
    maxOutputTokens: undefined,
    images: true,
    reasoningReplay: "tool-turns",
    reasoningField: "reasoning_content",
  });
});
