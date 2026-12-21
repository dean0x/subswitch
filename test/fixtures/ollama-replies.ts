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
