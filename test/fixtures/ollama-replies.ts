export const OLLAMA_DISCOVERY_ADDRESS = "127.0.0.1:11434";
export const OLLAMA_DISCOVERY_DIGEST = "0123456789abcdef".repeat(4);
export const OLLAMA_DISCOVERY_VERSION = "0.40.25";

const modified_at = "2026-12-21T14:23:56.012345678-05:00";
// Ollama v0.40.25 api/types.go:1190-1203. A nil Go slice gives null for families.
const details = {
  parent_model: "", format: "gguf", family: "llama", families: null,
  parameter_size: "8B", quantization_level: "Q4_K_M", runner: "llamacpp",
} as const;

// Ollama v0.40.25 api/types.go:1078-1088; server/model_list.go:182-210.
export const ollamaTagsRow = {
  name: "llama3:latest", model: "llama3:latest", modified_at, size: 4_500_000_000,
  digest: OLLAMA_DISCOVERY_DIGEST,
  details: { ...details, context_length: 131_072, embedding_length: 4096 },
  capabilities: ["completion"],
} as const;

// Ollama v0.40.25 api/types.go:946-982; server/routes.go:1910-2180.
export const ollamaShowReply = {
  modified_at,
  details: { ...details, runner: "" },
  model_info: {
    "general.architecture": "llama",
    "llama.context_length": 40_001,
    "other.context_length": "not a field used for llama",
    "general.basename": { any: [1, null, true] },
  },
  serving_context_length: 2048,
  capabilities: ["completion", "tools", "new-capability"],
} as const;

// Ollama v0.40.25 server/routes.go:1934-1941; server/show_manifest.go:28-29.
export const ollamaShowForbidden = '{"error":"ollama cloud is disabled: remote model details are unavailable"}';

// S0 runner reply record. The four supported tags have the same body forms.
const chatErrors = [
  { kind: "llama-shift", status: 400, code: "prompt_too_long",
    body: '{"error":"the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length"}' },
  { kind: "llama-no-shift", status: 400, code: "prompt_too_long",
    body: '{"error":"request (65536 tokens) exceeds the available context size (65536 tokens), try increasing it"}' },
  { kind: "mlx", status: 400, code: "prompt_too_long",
    body: '{"error":"input length (65537 tokens) exceeds the model\'s maximum context length (65536 tokens)"}' },
  { kind: "llama-shift", status: 500, code: "model_too_large",
    body: '{"error":"llama-server reported out-of-memory during startup: sample stderr\\nmore stderr"}' },
  { kind: "llama-no-shift", status: 500, code: "model_too_large",
    body: '{"error":"llama-server process has terminated: exit status 1: sample stderr"}' },
  { kind: "llama-no-shift", status: 500, code: "model_too_large",
    body: '{"error":"llama-server startup failed after projector CPU offload retry: sample stderr"}' },
  { kind: "llama-shift", status: 500, code: "model_too_large",
    body: '{"error":"timed out waiting for llama-server to start - sample stderr"}' },
  { kind: "mlx", status: 500, code: "model_too_large",
    body: '{"error":"model requires 80.1 GiB but only 64 GiB are available (after 1 MiB overhead)"}' },
] as const;

export const ollamaChatErrorReplies = {
  "0.40.23": chatErrors,
  "0.40.24": chatErrors,
  "0.40.25": chatErrors,
  "0.40.26": chatErrors,
} as const;

// Ollama v0.40.23-v0.40.26 api/types.go:206-245,655-710. Exercise the local keys.
export const ollamaChatChunk = {
  model: "llama3:latest", created_at: "2026-12-21T12:00:00.123456789Z",
  message: { role: "assistant", content: "" }, done: false,
} as const;

export const ollamaChatChunkWithOptionalKeys = {
  ...ollamaChatChunk,
  message: {
    ...ollamaChatChunk.message, thinking: "private", images: ["YQ=="], tool_name: "weather", tool_call_id: "call_example",
    tool_calls: [{ id: "call_sample12", function: { name: "weather", index: 17, arguments: { City: "Paris" } } }],
  },
  done: true, done_reason: "stop", _debug_info: { rendered_template: "private", image_count: 1 },
  logprobs: [{ token: "a", logprob: -1, bytes: [97], top_logprobs: [{ token: "b", logprob: -2, bytes: [98] }] }],
  total_duration: 100, load_duration: 30, prompt_eval_count: 20, prompt_eval_cached_count: 0,
  prompt_eval_duration: 10, eval_count: 2, eval_duration: 60,
} as const;
