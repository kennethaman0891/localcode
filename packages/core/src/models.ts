import type { ModelConfig } from "./protocol.js";

export const DEFAULT_MODEL_ID = "ollama/qwen3.5:9b-mlx";
export const ESCALATION_MODEL_ID = "9router/auto-coding";

const OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
const LMSTUDIO_BASE_URL = process.env.LMSTUDIO_BASE_URL || "http://127.0.0.1:1234";
const NINE_ROUTER_BASE_URL = process.env.NINE_ROUTER_BASE_URL || "http://127.0.0.1:20128";

export const DEFAULT_MODELS: ModelConfig[] = [
  {
    id: "ollama/qwen3.5:9b-mlx",
    label: "Qwen 3.5 9B MLX (Default)",
    provider: "ollama",
    model: "qwen3.5:9b-mlx",
    baseUrl: OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-fast",
    notes: "Default Apple Silicon MLX local model — fast & low latency",
    estimatedMemoryGb: 6.5,
    supportsVision: true,
  },
  {
    id: "ollama/qwen3.5:9b",
    label: "Qwen 3.5 9B",
    provider: "ollama",
    model: "qwen3.5:9b",
    baseUrl: OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-fast",
    notes: "Fast local general + coding model",
    estimatedMemoryGb: 6.5,
    supportsVision: true,
  },
  {
    id: "ollama/qwen2.5-coder:7b",
    label: "Qwen 2.5 Coder 7B",
    provider: "ollama",
    model: "qwen2.5-coder:7b",
    baseUrl: OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-fast",
    notes: "Lightweight local coding specialist",
    estimatedMemoryGb: 5.2,
    supportsVision: false,
  },
  {
    id: "ollama/qwen3.5-agentic",
    label: "Qwen 3.5 Agentic",
    provider: "ollama",
    model: "qwen3.5-agentic",
    baseUrl: OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-medium",
    notes: "Tuned for multi-step local tool calling",
    estimatedMemoryGb: 8.5,
    supportsVision: true,
  },
  {
    id: "ollama/devstral-small-2",
    label: "Devstral Small 2",
    provider: "ollama",
    model: "devstral-small-2",
    baseUrl: OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-medium",
    notes: "Mistral software engineering agent model",
    estimatedMemoryGb: 15,
    supportsVision: false,
  },
  {
    id: "ollama/glm-4.7-flash",
    label: "GLM 4.7 Flash",
    provider: "ollama",
    model: "glm-4.7-flash",
    baseUrl: OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-medium",
    notes: "Fast local reasoning and coding model",
    estimatedMemoryGb: 10,
    supportsVision: true,
  },
  {
    id: "ollama/qwen3-coder:30b",
    label: "Qwen 3 Coder 30B",
    provider: "ollama",
    model: "qwen3-coder:30b",
    baseUrl: OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-heavy",
    notes: "Heavy local coding model for harder refactors",
    estimatedMemoryGb: 20,
    supportsVision: false,
  },
  {
    id: "ollama/qwen3-coder-64k",
    label: "Qwen 3 Coder 64K",
    provider: "ollama",
    model: "qwen3-coder-64k",
    baseUrl: OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 65536,
    tier: "local-heavy",
    notes: "Extended 64K context local coding model",
    estimatedMemoryGb: 24,
    supportsVision: false,
  },
  {
    id: "lmstudio/local",
    label: "LM Studio Local",
    provider: "lmstudio",
    model: "local-model",
    baseUrl: LMSTUDIO_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-medium",
    notes: "Active model served by LM Studio OpenAI-compatible server",
    estimatedMemoryGb: 8,
    supportsVision: true,
  },
  {
    id: "9router/auto-coding",
    label: "9Router Auto Coding (Cloud)",
    provider: "openai-compat",
    model: "auto-coding",
    baseUrl: NINE_ROUTER_BASE_URL,
    apiKey: process.env.ANTHROPIC_API_KEY || process.env.OMNIROUTE_API_KEY || undefined,
    defaultMode: "full",
    contextLimit: 128000,
    tier: "cloud",
    notes: "Cloud escalation route via 9Router when local models stall",
    estimatedMemoryGb: 0,
    supportsVision: true,
  },
];

function hydrateModel(model: ModelConfig): ModelConfig {
  if (model.id === ESCALATION_MODEL_ID) {
    return {
      ...model,
      apiKey: model.apiKey ?? (process.env.ANTHROPIC_API_KEY || process.env.OMNIROUTE_API_KEY || undefined),
    };
  }
  return { ...model };
}

export function listModels(customModels?: ModelConfig[]): ModelConfig[] {
  const source = customModels ?? DEFAULT_MODELS;
  return source.map(hydrateModel);
}

export function getModelConfig(id: string, customModels?: ModelConfig[]): ModelConfig | undefined {
  const source = customModels ?? DEFAULT_MODELS;
  const found = source.find((m) => m.id === id);
  return found ? hydrateModel(found) : undefined;
}
