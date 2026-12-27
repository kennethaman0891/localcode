import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_AGENT_ID,
  extractLeadingAgentMention,
  findAgentProfile,
  getAgentProfile,
  listAgents,
} from "./agents.js";
import { CheckpointManager } from "./checkpoints.js";
import {
  getSystemRecommendationReport,
  isModelInstalledInOllama,
  listInstalledOllamaModels,
} from "./hardware.js";
import { loadImageAttachment } from "./images.js";
import { LoopBreaker } from "./loopBreaker.js";
import { DEFAULT_MODEL_ID, ESCALATION_MODEL_ID, getModelConfig, listModels } from "./models.js";
import { parsePlanMarkdown } from "./plan.js";
import { buildSystemPrompt } from "./prompts.js";
import type {
  AgentEvent,
  ChatMessage,
  ClientRequest,
  ImageAttachment,
  LoopPausePayload,
  ModelConfig,
  OllamaHealth,
  PromptMode,
  ProposedDiff,
  SecurityAuditEvent,
  SecurityLayerNumber,
  SecuritySeverity,
  SecurityStatusSnapshot,
  ServerResponse,
  SessionState,
  ToolCallInfo,
} from "./protocol.js";
import { checkOllamaHealth, streamChat, type ProviderStreamFn } from "./providers.js";
import {
  MAX_READ_FILE_BYTES,
  SecurityAuditLog,
  guardUntrustedContent,
  redactSecrets,
  resolveSafePathStrict,
} from "./security.js";
import { SessionStore } from "./store.js";
import {
  CORE_TOOL_DEFINITIONS,
  executeTool,
  listWorkspaceFiles,
  resolveSafePath,
  truncateHeadTail,
} from "./tools.js";

export interface LocalCodeEngineOptions {
  dataDir?: string;
  models?: ModelConfig[];
  provider?: ProviderStreamFn;
  healthChecker?: (baseUrl?: string) => Promise<OllamaHealth>;
  maxTurns?: number;
}

interface PendingApproval {
  sessionId: string;
  resolve: (approved: boolean) => void;
}

interface LoopResolution {
  action: "reset_fresh" | "escalate" | "stop";
  escalateModelId?: string;
}

interface PendingLoopPause {
  resolve: (resolution: LoopResolution) => void;
}

function estimateContextTokens(systemPrompt: string, messages: ChatMessage[]): number {
  let chars = systemPrompt.length;
  for (const msg of messages) {
    chars += msg.content.length;
    if (msg.toolCalls) {
      chars += JSON.stringify(msg.toolCalls).length;
    }
  }
  return Math.ceil(chars / 4);
}

function readCompactPlanSummary(cwd: string): string | undefined {
  try {
    const { absPath } = resolveSafePath(cwd, "PLAN.md");
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return undefined;
    const content = fs.readFileSync(absPath, "utf8");
    const tasks = parsePlanMarkdown(content);
    if (tasks.length === 0) return undefined;
    const doneCount = tasks.filter((t) => t.done).length;
    const pending = tasks.filter((t) => !t.done).slice(0, 8);
    const lines = [`Progress: ${doneCount}/${tasks.length} tasks done.`];
    for (const task of pending) {
      lines.push(`- [ ] ${task.id}: ${task.title}`);
    }
    const remaining = tasks.length - doneCount - pending.length;
    if (remaining > 0) {
      lines.push(`... (+${remaining} more pending)`);
    }
    return lines.join("\n");
  } catch {
    return undefined;
  }
}

function sanitizeSessionForEvent(session: SessionState): SessionState {
  return {
    ...session,
    messages: session.messages.map((msg) =>
      msg.images
        ? {
            ...msg,
            images: msg.images.map((img) => ({ ...img, base64: "" })),
          }
        : msg
    ),
  };
}

function expandAttachedFiles(
  cwd: string,
  attachedFiles?: string[],
  onSecurityEvent?: (ev: {
    layer: SecurityLayerNumber;
    severity: SecuritySeverity;
    action: string;
    detail: string;
  }) => void
): string {
  if (!attachedFiles || attachedFiles.length === 0) return "";
  const sections: string[] = [];
  for (const rawPath of attachedFiles) {
    try {
      const { absPath, relPath } = resolveSafePathStrict(cwd, rawPath);
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
        sections.push(`<attached_file path="${rawPath}">[File not found]</attached_file>`);
        continue;
      }
      const stat = fs.statSync(absPath);
      if (stat.size > MAX_READ_FILE_BYTES) {
        const detail = `Attached file exceeds maximum size (${stat.size} > ${MAX_READ_FILE_BYTES} bytes): ${relPath}`;
        onSecurityEvent?.({ layer: 1, severity: "blocked", action: "attach_file", detail });
        sections.push(`<attached_file path="${rawPath}">[Blocked: ${detail}]</attached_file>`);
        continue;
      }
      const rawContent = truncateHeadTail(fs.readFileSync(absPath, "utf8"), 16_000);
      const redacted = redactSecrets(rawContent);
      if (redacted.redactions > 0) {
        onSecurityEvent?.({
          layer: 4,
          severity: "warning",
          action: "attach_file:redact",
          detail: `Redacted ${redacted.redactions} secret(s) in ${relPath} (${redacted.categories.join(", ")})`,
        });
      }
      const normalizedRel = relPath.split(path.sep).join("/");
      const guarded = guardUntrustedContent(`attached_file:${normalizedRel}`, redacted.text);
      if (guarded.injection.detected) {
        onSecurityEvent?.({
          layer: 5,
          severity: "warning",
          action: "attach_file:injection_guard",
          detail: `Detected prompt-injection pattern(s) in ${normalizedRel}: ${guarded.injection.matches.join(", ")}`,
        });
      }
      sections.push(`<attached_file path="${normalizedRel}">\n${guarded.text}\n</attached_file>`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        msg.includes("Security Layer 1") ||
        msg.includes("Symlink escapes workspace root") ||
        msg.includes("Path escapes workspace root")
      ) {
        onSecurityEvent?.({ layer: 1, severity: "blocked", action: "attach_file", detail: msg });
      }
      sections.push(`<attached_file path="${rawPath}">[Error reading file: ${msg}]</attached_file>`);
    }
  }
  return sections.length > 0 ? `\n\n${sections.join("\n\n")}` : "";
}

export class LocalCodeEngine {
  private readonly emitter = new EventEmitter();
  private readonly store: SessionStore;
  private readonly auditLog: SecurityAuditLog;
  private readonly models?: ModelConfig[];
  private readonly provider: ProviderStreamFn;
  private readonly healthChecker: (baseUrl?: string) => Promise<OllamaHealth>;
  private readonly maxTurns: number;
  private readonly loopBreaker = new LoopBreaker();
  private readonly checkpoints = new CheckpointManager();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly pendingLoopPauses = new Map<string, PendingLoopPause>();
  private readonly sessionGenerations = new Map<string, number>();
  private readonly sessionClearedGen = new Map<string, number>();

  constructor(options?: LocalCodeEngineOptions) {
    this.store = new SessionStore(options?.dataDir);
    this.auditLog = new SecurityAuditLog(
      options?.dataDir
        ? path.join(path.dirname(this.store.dataDir), "security-audit.jsonl")
        : undefined
    );
    this.models = options?.models;
    this.provider = options?.provider ?? streamChat;
    this.healthChecker = options?.healthChecker ?? checkOllamaHealth;
    this.maxTurns = options?.maxTurns ?? 12;
  }

  recordSecurityEvent(input: {
    layer: SecurityLayerNumber;
    severity: SecuritySeverity;
    action: string;
    detail: string;
    sessionId?: string;
  }): SecurityAuditEvent {
    const event = this.auditLog.record(input);
    this.emit({
      type: "security.alert",
      sessionId: input.sessionId,
      event,
    });
    return event;
  }

  getSecurityStatus(): SecurityStatusSnapshot {
    return this.auditLog.getStatus();
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.emitter.on("agent_event", listener);
    return () => {
      this.emitter.off("agent_event", listener);
    };
  }

  private emit(event: AgentEvent): void {
    this.emitter.emit("agent_event", event);
  }

  private resolveModel(modelId?: string): ModelConfig {
    const requested = modelId ? getModelConfig(modelId, this.models) : undefined;
    if (requested) return requested;
    const fallback = getModelConfig(DEFAULT_MODEL_ID, this.models) ?? listModels(this.models)[0];
    if (!fallback) {
      throw new Error("No models configured.");
    }
    return fallback;
  }

  private bumpSessionGeneration(sessionId: string, clearedOrDeleted = false): number {
    const next = (this.sessionGenerations.get(sessionId) ?? 0) + 1;
    this.sessionGenerations.set(sessionId, next);
    if (clearedOrDeleted) {
      this.sessionClearedGen.set(sessionId, (this.sessionClearedGen.get(sessionId) ?? 0) + 1);
    }
    return next;
  }

  private clearPendingForSession(sessionId: string): void {
    for (const [approvalId, pending] of this.pendingApprovals.entries()) {
      if (pending.sessionId === sessionId) {
        pending.resolve(false);
        this.pendingApprovals.delete(approvalId);
      }
    }
    const pendingLoop = this.pendingLoopPauses.get(sessionId);
    if (pendingLoop) {
      pendingLoop.resolve({ action: "stop" });
      this.pendingLoopPauses.delete(sessionId);
    }
  }

  /**
   * Picks the best available local vision model for single-turn screenshot analysis
   * without changing the user's primary coding model.
   */
  private async resolveBestVisionModel(): Promise<ModelConfig | undefined> {
    const catalog = listModels(this.models);
    const localVision = catalog.filter((m) => m.supportsVision && m.tier !== "cloud");
    if (localVision.length === 0) {
      return catalog.find((m) => m.supportsVision);
    }

    const ollamaBaseUrl =
      localVision.find((m) => m.provider === "ollama")?.baseUrl ?? localVision[0].baseUrl;
    const installed = await listInstalledOllamaModels(ollamaBaseUrl);
    if (installed.length > 0) {
      const installedMatch = localVision.find((m) => isModelInstalledInOllama(m, installed));
      if (installedMatch) return installedMatch;
    }

    return localVision[0];
  }

  private saveAndEmitSession(session: SessionState): void {
    session.messageCount = session.messages.length;
    session.updatedAt = new Date().toISOString();
    this.store.save(session);
    this.emit({ type: "session.state", session: sanitizeSessionForEvent(session) });
  }

  private waitForApproval(
    sessionId: string,
    tool: ToolCallInfo,
    diff: ProposedDiff | undefined,
    signal: AbortSignal
  ): Promise<boolean> {
    const approvalId = randomUUID();
    return new Promise<boolean>((resolve) => {
      const onAbort = (): void => {
        this.pendingApprovals.delete(approvalId);
        resolve(false);
      };

      if (signal.aborted) {
        resolve(false);
        return;
      }

      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingApprovals.set(approvalId, {
        sessionId,
        resolve: (approved: boolean) => {
          signal.removeEventListener("abort", onAbort);
          this.pendingApprovals.delete(approvalId);
          resolve(approved);
        },
      });

      this.emit({
        type: "tool.approval_required",
        sessionId,
        approvalId,
        tool,
        diff,
      });
    });
  }

  private waitForLoopResolution(
    sessionId: string,
    payload: LoopPausePayload,
    signal: AbortSignal
  ): Promise<LoopResolution> {
    return new Promise<LoopResolution>((resolve) => {
      const onAbort = (): void => {
        this.pendingLoopPauses.delete(sessionId);
        resolve({ action: "stop" });
      };

      if (signal.aborted) {
        resolve({ action: "stop" });
        return;
      }

      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingLoopPauses.set(sessionId, {
        resolve: (resolution: LoopResolution) => {
          signal.removeEventListener("abort", onAbort);
          this.pendingLoopPauses.delete(sessionId);
          resolve(resolution);
        },
      });

      this.emit({
        type: "loop.paused",
        sessionId,
        payload,
      });
    });
  }

  async handleRequest(req: ClientRequest): Promise<ServerResponse> {
    try {
      const result = await this.dispatch(req);
      return { id: req.id, ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { id: req.id, ok: false, error: message };
    }
  }

  private async dispatch(req: ClientRequest): Promise<unknown> {
    switch (req.method) {
      case "models.list":
        return listModels(this.models);

      case "agents.list":
        return listAgents();

      case "health.ollama":
        return this.healthChecker();

      case "sessions.list":
        return this.store.list(req.params?.cwd);

      case "sessions.create": {
        const cwd = path.resolve(req.params.cwd);
        let agent = getAgentProfile(DEFAULT_AGENT_ID);
        if (req.params.agentId) {
          const foundAgent = findAgentProfile(req.params.agentId);
          if (!foundAgent) throw new Error(`Unknown agent: ${req.params.agentId}`);
          agent = foundAgent;
        }
        const model = this.resolveModel(req.params.modelId ?? agent.defaultModelId);
        const mode: PromptMode =
          req.params.mode ?? (req.params.modelId ? model.defaultMode : agent.defaultMode);
        const now = new Date().toISOString();
        const session: SessionState = {
          id: randomUUID(),
          title: req.params.title?.trim() || "New Session",
          cwd,
          modelId: model.id,
          mode,
          agentId: agent.id,
          createdAt: now,
          updatedAt: now,
          messageCount: 0,
          messages: [],
          checkpoints: [],
          changedFiles: [],
          metrics: {
            modelId: model.id,
            mode,
            contextTokensEstimate: 0,
            contextLimit: model.contextLimit,
          },
        };
        this.checkpoints.registerSession(session.id, session.cwd, session.checkpoints);
        this.saveAndEmitSession(session);
        return session;
      }

      case "sessions.get": {
        const session = this.store.get(req.params.sessionId);
        if (!session) throw new Error(`Session not found: ${req.params.sessionId}`);
        this.checkpoints.registerSession(session.id, session.cwd, session.checkpoints);
        return session;
      }

      case "sessions.clear": {
        const session = this.store.get(req.params.sessionId);
        if (!session) throw new Error(`Session not found: ${req.params.sessionId}`);
        this.bumpSessionGeneration(session.id, true);
        this.abortSession(session.id);
        this.clearPendingForSession(session.id);
        this.loopBreaker.reset(session.id);
        session.messages = [];
        session.changedFiles = [];
        session.metrics.contextTokensEstimate = 0;
        this.saveAndEmitSession(session);
        return session;
      }

      case "sessions.delete": {
        const sessionId = req.params.sessionId;
        this.bumpSessionGeneration(sessionId, true);
        this.abortSession(sessionId);
        this.clearPendingForSession(sessionId);
        this.loopBreaker.reset(sessionId);
        this.checkpoints.clearSession(sessionId);
        const deleted = this.store.delete(sessionId);
        return { deleted, sessionId };
      }

      case "sessions.configure": {
        const session = this.store.get(req.params.sessionId);
        if (!session) throw new Error(`Session not found: ${req.params.sessionId}`);
        if (req.params.modelId) {
          const model = getModelConfig(req.params.modelId, this.models);
          if (!model) throw new Error(`Unknown model: ${req.params.modelId}`);
          session.modelId = model.id;
          session.metrics.modelId = model.id;
          session.metrics.contextLimit = model.contextLimit;
          if (!req.params.mode && !req.params.agentId) {
            session.mode = model.defaultMode;
            session.metrics.mode = model.defaultMode;
          }
        }
        if (req.params.agentId) {
          const agent = findAgentProfile(req.params.agentId);
          if (!agent) throw new Error(`Unknown agent: ${req.params.agentId}`);
          session.agentId = agent.id;
          if (req.params.syncAgentModel !== false && !req.params.modelId) {
            const agentModel = getModelConfig(agent.defaultModelId, this.models);
            if (agentModel) {
              session.modelId = agentModel.id;
              session.metrics.modelId = agentModel.id;
              session.metrics.contextLimit = agentModel.contextLimit;
            }
          }
          if (!req.params.mode) {
            session.mode = agent.defaultMode;
            session.metrics.mode = agent.defaultMode;
          }
        }
        if (req.params.mode) {
          session.mode = req.params.mode;
          session.metrics.mode = req.params.mode;
        }
        const trimmedCwd = req.params.cwd?.trim();
        if (trimmedCwd) {
          const nextCwd = path.resolve(trimmedCwd);
          if (!fs.existsSync(nextCwd)) {
            throw new Error(`Project directory does not exist: ${nextCwd}`);
          }
          if (!fs.statSync(nextCwd).isDirectory()) {
            throw new Error(`Path is not a directory: ${nextCwd}`);
          }
          session.cwd = nextCwd;
          this.checkpoints.registerSession(session.id, session.cwd, session.checkpoints);
        }
        this.bumpSessionGeneration(session.id, false);
        this.saveAndEmitSession(session);
        return session;
      }

      case "chat.send":
        return this.handleChatSend(req.params);

      case "chat.abort": {
        const aborted = this.abortSession(req.params.sessionId);
        return { aborted };
      }

      case "tool.approve": {
        const pending = this.pendingApprovals.get(req.params.approvalId);
        if (!pending || pending.sessionId !== req.params.sessionId) {
          return { resolved: false };
        }
        pending.resolve(req.params.approved);
        return { resolved: true };
      }

      case "loop.resolve": {
        const pending = this.pendingLoopPauses.get(req.params.sessionId);
        if (!pending) {
          return { resolved: false };
        }
        pending.resolve({
          action: req.params.action,
          escalateModelId: req.params.escalateModelId,
        });
        return { resolved: true };
      }

      case "checkpoint.undo": {
        const session = this.store.get(req.params.sessionId);
        if (!session) throw new Error(`Session not found: ${req.params.sessionId}`);
        const undone = this.checkpoints.undoCheckpoint(
          session.id,
          req.params.checkpointId,
          session.cwd,
          session.checkpoints
        );
        if (!undone) {
          throw new Error("No checkpoint available to undo.");
        }
        session.checkpoints = undone.remainingCheckpoints;
        const restoredNormalized = new Set(
          undone.restoredFiles.map((f) => f.split(path.sep).join("/"))
        );
        session.changedFiles = session.changedFiles.filter(
          (f) => !restoredNormalized.has(f.split(path.sep).join("/"))
        );
        this.saveAndEmitSession(session);
        return {
          checkpoint: undone.checkpoint,
          restoredFiles: undone.restoredFiles,
          session,
        };
      }

      case "plan.read": {
        const cwd = path.resolve(req.params.cwd);
        const candidates = req.params.path
          ? [req.params.path]
          : ["PLAN.md", "plan.md", "docs/PLAN.md", "TASKS.md"];
        for (const candidate of candidates) {
          const { absPath, relPath } = resolveSafePath(cwd, candidate);
          if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
            const content = fs.readFileSync(absPath, "utf8");
            return {
              path: relPath.split(path.sep).join("/"),
              tasks: parsePlanMarkdown(content),
            };
          }
        }
        return { path: null, tasks: [] };
      }

      case "files.list": {
        const cwd = path.resolve(req.params.cwd);
        return listWorkspaceFiles(cwd, req.params.query);
      }

      case "security.status":
        return this.auditLog.getStatus();

      case "system.recommend":
        return getSystemRecommendationReport(this.models);

      default: {
        const exhaustive: never = req;
        throw new Error(`Unsupported method: ${String((exhaustive as { method?: string }).method)}`);
      }
    }
  }

  private abortSession(sessionId: string): boolean {
    const controller = this.abortControllers.get(sessionId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  private async handleChatSend(params: {
    sessionId: string;
    text: string;
    attachedFiles?: string[];
    attachedImages?: string[];
    autoApprove?: boolean;
    agentId?: string;
  }): Promise<SessionState> {
    const session = this.store.get(params.sessionId);
    if (!session) throw new Error(`Session not found: ${params.sessionId}`);

    if (this.abortControllers.has(session.id)) {
      throw new Error(`Session ${session.id} already has an active turn.`);
    }

    this.checkpoints.registerSession(session.id, session.cwd, session.checkpoints);

    const controller = new AbortController();
    this.abortControllers.set(session.id, controller);

    let lastSyncedGen = this.sessionGenerations.get(session.id) ?? 0;
    const startClearedGen = this.sessionClearedGen.get(session.id) ?? 0;

    const persistTurnSession = (): boolean => {
      if ((this.sessionClearedGen.get(session.id) ?? 0) !== startClearedGen) {
        return false;
      }
      const latest = this.store.get(session.id);
      if (!latest) {
        return false;
      }
      const currentGen = this.sessionGenerations.get(session.id) ?? 0;
      if (currentGen !== lastSyncedGen) {
        session.modelId = latest.modelId;
        session.mode = latest.mode;
        session.agentId = latest.agentId;
        session.cwd = latest.cwd;
        session.metrics.modelId = latest.modelId;
        session.metrics.mode = latest.mode;
        session.metrics.contextLimit = latest.metrics.contextLimit;
        lastSyncedGen = currentGen;
      }
      this.saveAndEmitSession(session);
      return true;
    };

    const appendSyntheticToolResults = (
      remainingCalls: ToolCallInfo[],
      reason: string
    ): void => {
      for (const tc of remainingCalls) {
        session.messages.push({
          id: randomUUID(),
          role: "tool",
          content: reason,
          createdAt: new Date().toISOString(),
          toolCallId: tc.id,
          toolName: tc.name,
        });
      }
    };

    try {
      let explicitAgent = undefined;
      if (params.agentId) {
        explicitAgent = findAgentProfile(params.agentId);
        if (!explicitAgent) throw new Error(`Unknown agent: ${params.agentId}`);
      }
      const mention = explicitAgent
        ? { agent: undefined, remainingText: params.text }
        : extractLeadingAgentMention(params.text);
      const isOneOffAgentOverride = Boolean(explicitAgent || mention.agent);
      const turnAgent =
        explicitAgent ?? mention.agent ?? getAgentProfile(session.agentId ?? DEFAULT_AGENT_ID);
      const rawEffectiveText = mention.agent ? mention.remainingText : params.text;

      const loadedImages: ImageAttachment[] = [];
      const imageNotes: string[] = [];
      if (params.attachedImages && params.attachedImages.length > 0) {
        for (const imgPath of params.attachedImages) {
          try {
            loadedImages.push(loadImageAttachment(session.cwd, imgPath));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes("Security Layer 1")) {
              this.recordSecurityEvent({
                layer: 1,
                severity: "blocked",
                action: "attach_image",
                detail: msg,
                sessionId: session.id,
              });
            }
            imageNotes.push(`<attached_image path="${imgPath}">[Error loading image: ${msg}]</attached_image>`);
          }
        }
      }

      const effectiveText =
        rawEffectiveText.trim().length === 0 && loadedImages.length > 0
          ? "Analyze the attached screenshot(s)."
          : rawEffectiveText;

      const attachedBlock = expandAttachedFiles(session.cwd, params.attachedFiles, (ev) => {
        this.recordSecurityEvent({ ...ev, sessionId: session.id });
      });
      const imageNotesBlock = imageNotes.length > 0 ? `\n\n${imageNotes.join("\n\n")}` : "";
      const userContent = `${effectiveText}${attachedBlock}${imageNotesBlock}`;

      if (session.title === "New Session" && effectiveText.trim().length > 0) {
        session.title = effectiveText.trim().replace(/\s+/g, " ").slice(0, 60);
      }

      session.messages.push({
        id: randomUUID(),
        role: "user",
        content: userContent,
        createdAt: new Date().toISOString(),
        images: loadedImages.length > 0 ? loadedImages : undefined,
      });
      persistTurnSession();

      let stopped = false;
      let completedWithFinalAnswer = false;
      let turnModelOverride = isOneOffAgentOverride
        ? getModelConfig(turnAgent.defaultModelId, this.models) ?? this.resolveModel(session.modelId)
        : undefined;
      let turnModeOverride: PromptMode | undefined = isOneOffAgentOverride
        ? turnAgent.defaultMode
        : undefined;

      // Auto-route screenshot turns to a local vision model when the active coding model is text-only
      if (loadedImages.length > 0) {
        const activeCandidate = turnModelOverride ?? this.resolveModel(session.modelId);
        if (!activeCandidate.supportsVision) {
          const visionModel = await this.resolveBestVisionModel();
          if (visionModel) {
            turnModelOverride = visionModel;
          }
        }
      }

      for (let turn = 0; turn < this.maxTurns; turn++) {
        if (controller.signal.aborted || stopped) break;

        const activeAgent = isOneOffAgentOverride
          ? turnAgent
          : getAgentProfile(session.agentId ?? DEFAULT_AGENT_ID);
        const model = turnModelOverride ?? this.resolveModel(session.modelId);
        const turnMode = turnModeOverride ?? session.mode;
        const planSummary = readCompactPlanSummary(session.cwd);
        const systemPrompt = buildSystemPrompt(turnMode, session.cwd, planSummary, activeAgent);
        const turnId = randomUUID();
        const turnStartMs = Date.now();
        const hasModelOverride = Boolean(turnModelOverride);
        const hasModeOverride = Boolean(turnModeOverride);

        session.metrics = {
          ...session.metrics,
          modelId: hasModelOverride ? session.modelId : model.id,
          mode: hasModeOverride ? session.mode : turnMode,
          contextTokensEstimate: estimateContextTokens(systemPrompt, session.messages),
          contextLimit: hasModelOverride
            ? this.resolveModel(session.modelId).contextLimit
            : model.contextLimit,
        };

        this.emit({
          type: "turn.start",
          sessionId: session.id,
          turnId,
          modelId: model.id,
          mode: turnMode,
        });

        let response: Awaited<ReturnType<ProviderStreamFn>>;
        try {
          response = await this.provider({
            model,
            systemPrompt,
            messages: session.messages,
            tools: CORE_TOOL_DEFINITIONS,
            signal: controller.signal,
            onToken: (delta) => {
              this.emit({
                type: "token.delta",
                sessionId: session.id,
                turnId,
                delta,
              });
            },
          });
        } catch (err) {
          const durationMs = Date.now() - turnStartMs;
          const isAbort =
            controller.signal.aborted ||
            (err instanceof Error && err.name === "AbortError");
          if (isAbort) {
            this.emit({
              type: "turn.end",
              sessionId: session.id,
              turnId,
              durationMs,
            });
            stopped = true;
            break;
          }
          const message = err instanceof Error ? err.message : String(err);
          this.emit({
            type: "error",
            sessionId: session.id,
            message,
          });
          this.emit({
            type: "turn.end",
            sessionId: session.id,
            turnId,
            durationMs,
          });
          throw err;
        }

        const assistantMsg: ChatMessage = {
          id: randomUUID(),
          role: "assistant",
          content: response.content,
          createdAt: new Date().toISOString(),
          toolCalls: response.toolCalls.length > 0 ? response.toolCalls : undefined,
        };
        session.messages.push(assistantMsg);

        const turnDurationMs = Date.now() - turnStartMs;
        session.metrics = {
          ...session.metrics,
          modelId: hasModelOverride ? session.modelId : model.id,
          mode: hasModeOverride ? session.mode : turnMode,
          contextTokensEstimate: estimateContextTokens(systemPrompt, session.messages),
          contextLimit: hasModelOverride
            ? this.resolveModel(session.modelId).contextLimit
            : model.contextLimit,
          lastTurnDurationMs: turnDurationMs,
          lastTokensPerSec: response.tokensPerSec,
        };
        this.emit({
          type: "metrics.update",
          sessionId: session.id,
          metrics: session.metrics,
        });

        if (response.toolCalls.length === 0) {
          completedWithFinalAnswer = true;
          persistTurnSession();
          this.emit({
            type: "turn.end",
            sessionId: session.id,
            turnId,
            durationMs: turnDurationMs,
            tokensPerSec: response.tokensPerSec,
          });
          break;
        }

        let restartTurn = false;

        for (let tcIdx = 0; tcIdx < response.toolCalls.length; tcIdx++) {
          const toolCall = response.toolCalls[tcIdx]!;
          if (controller.signal.aborted || stopped) {
            appendSyntheticToolResults(
              response.toolCalls.slice(tcIdx),
              "[Skipped: turn aborted or stopped]"
            );
            break;
          }

          this.emit({
            type: "tool.call",
            sessionId: session.id,
            turnId,
            tool: toolCall,
          });

          const toolResult = await executeTool(toolCall, {
            cwd: session.cwd,
            mode: turnMode,
            agent: activeAgent,
            autoApprove: params.autoApprove,
            signal: controller.signal,
            requestApproval: (tool, diff) =>
              this.waitForApproval(session.id, tool, diff, controller.signal),
            onBeforeWrite: (relPath) => {
              const cp = this.checkpoints.createCheckpoint(
                session.id,
                session.cwd,
                `Before edit ${relPath}`,
                [relPath]
              );
              session.checkpoints.push(cp);
              this.emit({
                type: "checkpoint.created",
                sessionId: session.id,
                checkpoint: cp,
              });
            },
            onSecurityEvent: (ev) => {
              this.recordSecurityEvent({
                ...ev,
                sessionId: session.id,
              });
            },
          });

          if (toolResult.changedFile && !session.changedFiles.includes(toolResult.changedFile)) {
            session.changedFiles.push(toolResult.changedFile);
          }

          this.emit({
            type: "tool.result",
            sessionId: session.id,
            turnId,
            toolCallId: toolCall.id,
            name: toolCall.name,
            ok: toolResult.ok,
            output: toolResult.output,
            durationMs: toolResult.durationMs,
            diff: toolResult.diff,
          });

          session.messages.push({
            id: randomUUID(),
            role: "tool",
            content: toolResult.output,
            createdAt: new Date().toISOString(),
            toolCallId: toolCall.id,
            toolName: toolCall.name,
          });

          const lastCheckpointId =
            session.checkpoints.length > 0
              ? session.checkpoints[session.checkpoints.length - 1].id
              : undefined;

          const isUserOrPolicyDenial =
            !toolResult.ok &&
            (/rejected by user/i.test(toolResult.output) ||
              /read-only|denied by agent/i.test(toolResult.output));

          const pausePayload = isUserOrPolicyDenial
            ? null
            : this.loopBreaker.recordToolResult(
                session.id,
                toolCall.name,
                toolResult.ok,
                toolResult.output,
                lastCheckpointId
              );

          if (pausePayload) {
            const resolution = await this.waitForLoopResolution(
              session.id,
              pausePayload,
              controller.signal
            );
            this.loopBreaker.reset(session.id);

            if (resolution.action === "stop") {
              appendSyntheticToolResults(
                response.toolCalls.slice(tcIdx + 1),
                "[Skipped: turn stopped after loop pause]"
              );
              stopped = true;
              break;
            }

            if (resolution.action === "reset_fresh") {
              // Keep the latest user prompt cleanly and clear noisy failure turns
              const lastUserMsg = [...session.messages].reverse().find((m) => m.role === "user");
              session.messages = lastUserMsg ? [lastUserMsg] : [];
              persistTurnSession();
              restartTurn = true;
              break;
            }

            if (resolution.action === "escalate") {
              appendSyntheticToolResults(
                response.toolCalls.slice(tcIdx + 1),
                "[Skipped: escalated to another model]"
              );
              const targetId = resolution.escalateModelId || ESCALATION_MODEL_ID;
              const escalatedModel = this.resolveModel(targetId);
              session.modelId = escalatedModel.id;
              session.mode = escalatedModel.defaultMode;
              session.metrics.modelId = escalatedModel.id;
              session.metrics.mode = escalatedModel.defaultMode;
              session.metrics.contextLimit = escalatedModel.contextLimit;
              turnModelOverride = undefined;
              turnModeOverride = undefined;
              persistTurnSession();
              restartTurn = true;
              break;
            }
          }
        }

        const totalTurnMs = Date.now() - turnStartMs;
        session.metrics.lastTurnDurationMs = totalTurnMs;
        session.metrics.contextTokensEstimate = estimateContextTokens(systemPrompt, session.messages);
        this.emit({
          type: "metrics.update",
          sessionId: session.id,
          metrics: session.metrics,
        });
        persistTurnSession();
        this.emit({
          type: "turn.end",
          sessionId: session.id,
          turnId,
          durationMs: totalTurnMs,
          tokensPerSec: response.tokensPerSec,
        });

        if (stopped) break;
        if (restartTurn) continue;
      }

      if (!completedWithFinalAnswer && !stopped && !controller.signal.aborted) {
        const warningText = `Reached maximum turn limit (${this.maxTurns}) without a final answer. Send a follow-up message to continue.`;
        session.messages.push({
          id: randomUUID(),
          role: "assistant",
          content: warningText,
          createdAt: new Date().toISOString(),
        });
        persistTurnSession();
      }

      return this.store.get(session.id) ?? session;
    } finally {
      this.abortControllers.delete(session.id);
      this.clearPendingForSession(session.id);
    }
  }
}
