/**
 * Mirrored typed contract from @localcode/core/src/protocol.ts
 * plus desktop UI view-model types.
 */

export type ProviderKind = "ollama" | "lmstudio" | "openai-compat" | "anthropic";

export type PromptMode = "lean" | "full";

export type ModelTier = "local-fast" | "local-medium" | "local-heavy" | "cloud";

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
}

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string;
  modelId: string;
  mode: PromptMode;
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
  | { id: string; method: "health.ollama" }
  | { id: string; method: "sessions.list"; params?: { cwd?: string } }
  | {
      id: string;
      method: "sessions.create";
      params: { cwd: string; modelId?: string; mode?: PromptMode; title?: string };
    }
  | { id: string; method: "sessions.get"; params: { sessionId: string } }
  | { id: string; method: "sessions.clear"; params: { sessionId: string } }
  | {
      id: string;
      method: "sessions.configure";
      params: { sessionId: string; modelId?: string; mode?: PromptMode };
    }
  | {
      id: string;
      method: "chat.send";
      params: { sessionId: string; text: string; attachedFiles?: string[]; autoApprove?: boolean };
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
  | { id: string; method: "security.status" };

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
