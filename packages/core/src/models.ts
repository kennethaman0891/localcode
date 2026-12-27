import type { ModelConfig } from "./protocol.js";

export const DEFAULT_MODEL_ID = "ollama/qwen3.5:9b-mlx";
export const ESCALATION_MODEL_ID = "9router/auto-coding";

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const DEFAULT_LMSTUDIO_BASE_URL = "http://127.0.0.1:1234";
const DEFAULT_NINE_ROUTER_BASE_URL = "http://127.0.0.1:20128";
const DEFAULT_ORCHESTRATOR_BASE_URL = "http://127.0.0.1:8400";
export const ORCHESTRATOR_BASE_URL = process.env.ORCHESTRATOR_BASE_URL || DEFAULT_ORCHESTRATOR_BASE_URL;

export const DEFAULT_MODELS: ModelConfig[] = [
  {
    id: "ollama/qwen3.5:9b-mlx",
    label: "Qwen 3.5 9B MLX (Default)",
    provider: "ollama",
    model: "qwen3.5:9b-mlx",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-fast",
    notes: "Default Apple Silicon MLX local model — fast & low latency",
    estimatedMemoryGb: 6.5,
    supportsVision: false,
  },
  {
    id: "ollama/qwen3.5:9b",
    label: "Qwen 3.5 9B",
    provider: "ollama",
    model: "qwen3.5:9b",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-fast",
    notes: "Fast local general + coding model",
    estimatedMemoryGb: 6.5,
    supportsVision: false,
  },
  {
    id: "ollama/qwen2.5-coder:7b",
    label: "Qwen 2.5 Coder 7B",
    provider: "ollama",
    model: "qwen2.5-coder:7b",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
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
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-medium",
    notes: "Tuned for multi-step local tool calling",
    estimatedMemoryGb: 8.5,
    supportsVision: false,
  },
  {
    id: "ollama/devstral-small-2",
    label: "Devstral Small 2",
    provider: "ollama",
    model: "devstral-small-2",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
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
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-medium",
    notes: "Fast local reasoning and coding model",
    estimatedMemoryGb: 10,
    supportsVision: false,
  },
  {
    id: "ollama/qwen3-coder:30b",
    label: "Qwen 3 Coder 30B",
    provider: "ollama",
    model: "qwen3-coder:30b",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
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
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 65536,
    tier: "local-heavy",
    notes: "Extended 64K context local coding model",
    estimatedMemoryGb: 24,
    supportsVision: false,
  },
  {
    id: "ollama/llama3.2-vision:latest",
    label: "Llama 3.2 Vision 11B",
    provider: "ollama",
    model: "llama3.2-vision:latest",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-vision",
    notes: "Local multimodal vision model for screenshots & UI inspection",
    estimatedMemoryGb: 7.8,
    supportsVision: true,
  },
  {
    id: "ollama/gemma4:latest",
    label: "Gemma 4 Multimodal",
    provider: "ollama",
    model: "gemma4:latest",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-vision",
    notes: "Google Gemma 4 local vision + reasoning model for screenshots",
    estimatedMemoryGb: 9.6,
    supportsVision: true,
  },
  {
    id: "ollama/qwen2.5vl:7b",
    label: "Qwen 2.5 VL 7B",
    provider: "ollama",
    model: "qwen2.5vl:7b",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-vision",
    notes: "Top local OCR & UI screenshot vision model (ollama pull qwen2.5vl:7b)",
    estimatedMemoryGb: 6.0,
    supportsVision: true,
  },
  {
    id: "ollama/gemma3:12b",
    label: "Gemma 3 12B Vision",
    provider: "ollama",
    model: "gemma3:12b",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-vision",
    notes: "High-accuracy local multimodal vision model (ollama pull gemma3:12b)",
    estimatedMemoryGb: 8.5,
    supportsVision: true,
  },
  {
    id: "ollama/minicpm-v:8b",
    label: "MiniCPM-V 8B",
    provider: "ollama",
    model: "minicpm-v:8b",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-vision",
    notes: "Fast high-res screenshot & OCR specialist (ollama pull minicpm-v:8b)",
    estimatedMemoryGb: 5.5,
    supportsVision: true,
  },
  {
    id: "orchestrator/qwen3.5-9b-mlx",
    label: "Orchestrator Qwen 3.5 9B MLX",
    provider: "openai-compat",
    model: "qwen3.5-9b-mlx",
    baseUrl: DEFAULT_ORCHESTRATOR_BASE_URL,
    defaultMode: "lean",
    contextLimit: 16384,
    tier: "local-fast",
    notes: "Primary coding & chat tier via local LLM orchestrator (vllm-mlx)",
    estimatedMemoryGb: 7.2,
    supportsVision: false,
  },
  {
    id: "orchestrator/qwen2.5-3b-fast",
    label: "Orchestrator Qwen 2.5 3B Fast",
    provider: "openai-compat",
    model: "qwen2.5-3b-fast",
    baseUrl: DEFAULT_ORCHESTRATOR_BASE_URL,
    defaultMode: "lean",
    contextLimit: 8192,
    tier: "local-fast",
    notes: "Lightweight co-resident tier via local LLM orchestrator for quick edits & triage",
    estimatedMemoryGb: 2.5,
    supportsVision: false,
  },
  {
    id: "orchestrator/qwen2.5-coder-14b-gguf",
    label: "Orchestrator Qwen 2.5 Coder 14B GGUF",
    provider: "openai-compat",
    model: "qwen2.5-coder-14b-gguf",
    baseUrl: DEFAULT_ORCHESTRATOR_BASE_URL,
    defaultMode: "full",
    contextLimit: 16384,
    tier: "local-heavy",
    notes: "Heavy 14B reasoning/coding tier via local LLM orchestrator (llama-server)",
    estimatedMemoryGb: 11.8,
    supportsVision: false,
  },
  {
    id: "lmstudio/local",
    label: "LM Studio Local",
    provider: "lmstudio",
    model: "local-model",
    baseUrl: DEFAULT_LMSTUDIO_BASE_URL,
    defaultMode: "lean",
    contextLimit: 32768,
    tier: "local-medium",
    notes: "Active model served by LM Studio OpenAI-compatible server",
    estimatedMemoryGb: 8,
    supportsVision: false,
  },
  {
    id: "9router/auto-coding",
    label: "9Router Auto Coding (Cloud)",
    provider: "openai-compat",
    model: "auto-coding",
    baseUrl: DEFAULT_NINE_ROUTER_BASE_URL,
    defaultMode: "full",
    contextLimit: 128000,
    tier: "cloud",
    notes: "Cloud escalation route via 9Router when local models stall",
    estimatedMemoryGb: 0,
    supportsVision: true,
  },
];

function hydrateModel(model: ModelConfig, includeSecrets = false): ModelConfig {
  const hydrated: ModelConfig = { ...model };
  if (model.provider === "ollama" && model.baseUrl === DEFAULT_OLLAMA_BASE_URL) {
    hydrated.baseUrl = process.env.OLLAMA_BASE_URL || DEFAULT_OLLAMA_BASE_URL;
  } else if (model.provider === "lmstudio" && model.baseUrl === DEFAULT_LMSTUDIO_BASE_URL) {
    hydrated.baseUrl = process.env.LMSTUDIO_BASE_URL || DEFAULT_LMSTUDIO_BASE_URL;
  } else if (model.id.startsWith("orchestrator/") && model.baseUrl === DEFAULT_ORCHESTRATOR_BASE_URL) {
    hydrated.baseUrl = process.env.ORCHESTRATOR_BASE_URL || DEFAULT_ORCHESTRATOR_BASE_URL;
  } else if (model.id === ESCALATION_MODEL_ID && model.baseUrl === DEFAULT_NINE_ROUTER_BASE_URL) {
    hydrated.baseUrl = process.env.NINE_ROUTER_BASE_URL || DEFAULT_NINE_ROUTER_BASE_URL;
  }

  if (includeSecrets) {
    if (model.id === ESCALATION_MODEL_ID) {
      hydrated.apiKey =
        model.apiKey ?? (process.env.ANTHROPIC_API_KEY || process.env.OMNIROUTE_API_KEY || undefined);
    }
  } else {
    delete hydrated.apiKey;
  }

  return hydrated;
}

export function listModels(customModels?: ModelConfig[]): ModelConfig[] {
  const source = customModels ?? DEFAULT_MODELS;
  return source.map((m) => hydrateModel(m, false));
}

export function getModelConfig(id: string, customModels?: ModelConfig[]): ModelConfig | undefined {
  const source = customModels ?? DEFAULT_MODELS;
  const found = source.find((m) => m.id === id);
  return found ? hydrateModel(found, true) : undefined;
}
