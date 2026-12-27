/**
 * Mirrored typed contract from @localcode/core/src/protocol.ts
 * plus desktop UI view-model types.
 */

export type ProviderKind = "ollama" | "lmstudio" | "openai-compat" | "anthropic";

export type PromptMode = "lean" | "full";

export type AgentRoleKind = "primary" | "subagent";

export type ToolPermissionEffect = "allow" | "ask" | "deny";

export interface AgentPermissions {
  read_file: ToolPermissionEffect;
  search_files: ToolPermissionEffect;
  edit_file: ToolPermissionEffect;
  run_command: ToolPermissionEffect;
  /** Optional allowlist of glob/suffixes for edit_file when edit_file is "deny" (e.g. PLAN.md) */
  allowEditPlanMarkdown?: boolean;
}

export interface AgentProfile {
  id: string; // e.g. "local-fast", "build", "plan", "local-heavy", "explore", "general", "reviewer"
  name: string;
  role: AgentRoleKind;
  description: string;
  defaultModelId: string;
  defaultMode: PromptMode;
  accent: "lean" | "full" | "cloud" | "info" | "warning";
  permissions: AgentPermissions;
  systemInstructions: string;
}

export type ModelTier = "local-fast" | "local-medium" | "local-heavy" | "local-vision" | "cloud";

export interface ModelConfig {
  id: string; // e.g. "ollama/qwen3.5:9b-mlx" or "9router/auto-coding"
  label: string;
  provider: ProviderKind;
  model: string;
  baseUrl: string;
  apiKey?: string;
  defaultMode: PromptMode;
  contextLimit: number;
  tier: ModelTier;
  notes?: string;
  supportsVision?: boolean;
  estimatedMemoryGb?: number;
}

export interface ImageAttachment {
  path: string;
  name: string;
  mimeType: string;
  base64: string;
  sizeBytes: number;
}

export interface SystemHardwareProfile {
  platform: string;
  arch: string;
  cpuModel: string;
  cpuCores: number;
  totalMemoryGb: number;
  freeMemoryGb: number;
  isAppleSilicon: boolean;
  gpuName?: string;
  gpuMemoryGb?: number;
  usableGpuBudgetGb: number;
}

export type HardwareProfile = SystemHardwareProfile;

export type ModelFitTier = "ideal" | "good" | "tight" | "too-large" | "cloud";

export interface ModelRecommendation {
  model: ModelConfig;
  fit: ModelFitTier;
  score: number;
  installed: boolean;
  isBestPrimary?: boolean;
  isBestFast?: boolean;
  isBestHeavy?: boolean;
  isBestVision?: boolean;
  reason: string;
}

export interface SystemRecommendationReport {
  hardware: SystemHardwareProfile;
  installedOllamaModels: string[];
  recommendations: ModelRecommendation[];
  bestPrimaryId: string;
  bestFastId: string;
  bestHeavyId: string;
  bestVisionId: string;
  summary: string;
}

export interface PlanTask {
  id: string; // e.g. "T1"
  title: string;
  done: boolean;
  files: string[];
  verifyCommand?: string;
  rawLine: string;
}

export interface Checkpoint {
  id: string;
  label: string;
  createdAt: string;
  gitRef?: string;
  filesSnapshot?: Record<string, string | null>;
}

export interface ToolCallInfo {
  id: string;
  name: "read_file" | "edit_file" | "search_files" | "run_command";
  args: Record<string, unknown>;
}

export interface ProposedDiff {
  id: string;
  path: string;
  before: string;
  after: string;
  unifiedDiff: string;
  addedLines: number;
  removedLines: number;
}

export interface OllamaHealth {
  reachable: boolean;
  loadedModel?: string;
  processor?: string; // e.g. "100% GPU" or "CPU/GPU"
  sizeVramBytes?: number;
  sizeTotalBytes?: number;
}

export interface SessionMetrics {
  modelId: string;
  mode: PromptMode;
  contextTokensEstimate: number;
  contextLimit: number;
  lastTurnDurationMs?: number;
  lastTokensPerSec?: number;
  ollamaHealth?: OllamaHealth;
}

export interface ChatMessage {
  id: string;
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  createdAt: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: ToolCallInfo[];
  images?: ImageAttachment[];
}

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string;
  modelId: string;
  mode: PromptMode;
  agentId?: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export interface SessionState extends SessionSummary {
  messages: ChatMessage[];
  checkpoints: Checkpoint[];
  changedFiles: string[];
  metrics: SessionMetrics;
}

export interface LoopPausePayload {
  reason: string;
  errorSignature: string;
  strikeCount: number;
  suggestedEscalationModelId?: string;
  lastCheckpointId?: string;
}

export type SecurityLayerNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type SecuritySeverity = "info" | "warning" | "blocked";

export interface SecurityAuditEvent {
  id: string;
  timestamp: string;
  layer: SecurityLayerNumber;
  layerName: string;
  severity: SecuritySeverity;
  action: string;
  detail: string;
  sessionId?: string;
  prevHash: string;
  hash: string;
}

export interface SecurityLayerStatus {
  layer: SecurityLayerNumber;
  name: string;
  active: boolean;
  summary: string;
}

export interface SecurityStatusSnapshot {
  layers: SecurityLayerStatus[];
  auditLogPath: string;
  auditChainValid: boolean;
  totalEvents: number;
  blockedCount: number;
  redactionCount: number;
  recentEvents: SecurityAuditEvent[];
}

/** Server -> Client events */
export type AgentEvent =
  | { type: "session.state"; session: SessionState }
  | { type: "turn.start"; sessionId: string; turnId: string; modelId: string; mode: PromptMode }
  | { type: "token.delta"; sessionId: string; turnId: string; delta: string }
  | { type: "tool.call"; sessionId: string; turnId: string; tool: ToolCallInfo }
  | {
      type: "tool.approval_required";
      sessionId: string;
      approvalId: string;
      tool: ToolCallInfo;
      diff?: ProposedDiff;
    }
  | {
      type: "tool.result";
      sessionId: string;
      turnId: string;
      toolCallId: string;
      name: string;
      ok: boolean;
      output: string;
      durationMs: number;
      diff?: ProposedDiff;
    }
  | { type: "loop.paused"; sessionId: string; payload: LoopPausePayload }
  | { type: "checkpoint.created"; sessionId: string; checkpoint: Checkpoint }
  | { type: "metrics.update"; sessionId: string; metrics: SessionMetrics }
  | { type: "turn.end"; sessionId: string; turnId: string; durationMs: number; tokensPerSec?: number }
  | { type: "security.alert"; sessionId?: string; event: SecurityAuditEvent }
  | { type: "error"; sessionId?: string; message: string };

/** Client -> Server JSON-RPC requests */
export type ClientRequest =
  | { id: string; method: "models.list" }
  | { id: string; method: "agents.list" }
  | { id: string; method: "health.ollama" }
  | { id: string; method: "sessions.list"; params?: { cwd?: string } }
  | {
      id: string;
      method: "sessions.create";
      params: { cwd: string; modelId?: string; mode?: PromptMode; agentId?: string; title?: string };
    }
  | { id: string; method: "sessions.get"; params: { sessionId: string } }
  | { id: string; method: "sessions.clear"; params: { sessionId: string } }
  | { id: string; method: "sessions.delete"; params: { sessionId: string } }
  | {
      id: string;
      method: "sessions.configure";
      params: {
        sessionId: string;
        modelId?: string;
        mode?: PromptMode;
        agentId?: string;
        syncAgentModel?: boolean;
        cwd?: string;
      };
    }
  | {
      id: string;
      method: "chat.send";
      params: {
        sessionId: string;
        text: string;
        attachedFiles?: string[];
        attachedImages?: string[];
        autoApprove?: boolean;
        agentId?: string;
      };
    }
  | { id: string; method: "chat.abort"; params: { sessionId: string } }
  | {
      id: string;
      method: "tool.approve";
      params: { sessionId: string; approvalId: string; approved: boolean };
    }
  | {
      id: string;
      method: "loop.resolve";
      params: {
        sessionId: string;
        action: "reset_fresh" | "escalate" | "stop";
        escalateModelId?: string;
      };
    }
  | { id: string; method: "checkpoint.undo"; params: { sessionId: string; checkpointId?: string } }
  | { id: string; method: "plan.read"; params: { cwd: string; path?: string } }
  | { id: string; method: "files.list"; params: { cwd: string; query?: string } }
  | { id: string; method: "security.status" }
  | { id: string; method: "system.recommend" };

export interface ServerResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** Desktop UI helper types */
export type ConnectionStatus = "connecting" | "connected" | "disconnected";

export interface PendingApproval {
  approvalId: string;
  sessionId: string;
  tool: ToolCallInfo;
  diff?: ProposedDiff;
  submitting?: boolean;
}

export interface ToolRunItem {
  toolCallId: string;
  name: ToolCallInfo["name"] | string;
  args?: Record<string, unknown>;
  status: "running" | "success" | "error";
  output?: string;
  durationMs?: number;
  diff?: ProposedDiff;
}
