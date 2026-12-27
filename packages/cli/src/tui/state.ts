import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_AGENTS,
  type AgentEvent,
  type AgentProfile,
  type ModelConfig,
  type PlanTask,
  type SecurityStatusSnapshot,
  type SessionState,
  type SessionSummary,
} from "@localcode/core";
import { matchSlashCommands } from "../commands.js";
import { loadTuiConfig, saveTuiConfig } from "./config.js";
import { HOME_TIPS } from "./layout/home.js";
import type {
  ModalKind,
  PopoverItem,
  PopoverState,
  ToastVariant,
  TranscriptAssistantEntry,
  TranscriptEntry,
  TuiState,
} from "./types.js";

export function detectGitBranch(cwd: string): string | undefined {
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 600,
      encoding: "utf8",
    }).trim();
    return out && out !== "HEAD" ? out : undefined;
  } catch {
    return undefined;
  }
}

export function createInitialTuiState(opts: {
  cwd: string;
  connectUrl?: string;
  version: string;
  session: SessionState;
  models: ModelConfig[];
  agents?: AgentProfile[];
  sessionsList?: SessionSummary[];
  planTasks?: PlanTask[];
  planPath?: string;
  workspaceFiles?: string[];
  securityStatus?: SecurityStatusSnapshot;
}): TuiState {
  const config = loadTuiConfig();
  const entries = hydrateTranscriptFromSession(opts.session, opts.models);
  const hasMessages = entries.length > 0;

  return {
    screen: hasMessages ? "session" : "home",
    cwd: opts.cwd,
    gitBranch: detectGitBranch(opts.cwd),
    connectUrl: opts.connectUrl,
    version: opts.version,
    session: opts.session,
    sessionsList: opts.sessionsList ?? [],
    agents: opts.agents ?? [...DEFAULT_AGENTS],
    models: opts.models,
    planTasks: opts.planTasks ?? [],
    planPath: opts.planPath ?? "PLAN.md",
    workspaceFiles: opts.workspaceFiles ?? [],
    changedFileStats: {},
    entries,
    pendingApproval: null,
    pendingLoopPause: null,
    autoApproveSession: false,
    turnInFlight: false,
    spinnerFrame: 0,
    scrollOffset: 0,
    stickyBottom: true,
    totalTranscriptLines: 0,
    viewportTranscriptHeight: 20,
    composer: {
      text: "",
      cursor: 0,
      history: [],
      historyIndex: -1,
      draftBeforeHistory: "",
      shellMode: false,
      attachedImages: [],
    },
    popover: null,
    modal: null,
    toasts: [],
    leaderPending: false,
    sidebarDrawerOpen: false,
    tipIndex: Math.floor(Math.random() * HOME_TIPS.length),
    ctrlCPressedAt: 0,
    config,
    ollamaHealth: opts.session.metrics.ollamaHealth,
    securityStatus: opts.securityStatus,
  };
}

export function hydrateTranscriptFromSession(
  session: SessionState,
  models: ModelConfig[]
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const model = models.find((m) => m.id === session.modelId);
  const modelLabel = model?.label ?? session.modelId;
  const isCloud = model?.tier === "cloud";

  for (const msg of session.messages) {
    if (msg.role === "user") {
      entries.push({
        kind: "user",
        id: msg.id,
        text: msg.content,
        attachedFiles: [],
        attachedImages:
          msg.images && msg.images.length > 0
            ? msg.images.map((img) => img.path || img.name)
            : undefined,
        missingFiles: [],
        mode: session.mode,
        isCloud,
        createdAt: msg.createdAt,
      });
    } else if (msg.role === "assistant") {
      entries.push({
        kind: "assistant",
        id: msg.id,
        turnId: msg.id,
        content: msg.content,
        tools: (msg.toolCalls ?? []).map((tc) => ({
          id: tc.id,
          name: tc.name,
          args: tc.args,
          status: "done",
          startedAt: Date.now(),
        })),
        modelId: session.modelId,
        modelLabel,
        mode: session.mode,
        isCloud,
        streaming: false,
        createdAt: msg.createdAt,
      });
    } else if (msg.role === "tool" && msg.toolCallId) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry && entry.kind === "assistant") {
          const rec = entry.tools.find((t) => t.id === msg.toolCallId);
          if (rec) {
            rec.output = msg.content;
            if (
              /^(?:Error|Failed|Blocked|Security Layer|Exit code \d+|Command (?:timed out|aborted|failed|rejected)|(?:Read|Edit|Search) rejected|Approval required|Agent .+ (?:is read-only|is not permitted)|\[Skipped:)/i.test(
                msg.content.trim()
              )
            ) {
              rec.status = "error";
            }
            break;
          }
        }
      }
    }
  }
  return entries;
}

export function pushToast(
  state: TuiState,
  message: string,
  variant: ToastVariant = "info",
  opts?: { title?: string; durationMs?: number }
): void {
  state.toasts.push({
    id: randomUUID(),
    message,
    title: opts?.title,
    variant,
    createdAt: Date.now(),
    durationMs: opts?.durationMs ?? 3500,
  });
  if (state.toasts.length > 6) {
    state.toasts = state.toasts.slice(-6);
  }
}

export function pruneExpiredToasts(state: TuiState, now = Date.now()): boolean {
  const before = state.toasts.length;
  state.toasts = state.toasts.filter((t) => now - t.createdAt < t.durationMs);
  return state.toasts.length !== before;
}

export function pushSystemEntry(
  state: TuiState,
  text: string,
  variant: "info" | "warning" | "error" | "success" = "info"
): void {
  state.entries.push({
    kind: "system",
    id: randomUUID(),
    text,
    variant,
    createdAt: new Date().toISOString(),
  });
}

export function findActiveAssistantEntry(
  state: TuiState,
  turnId?: string
): TranscriptAssistantEntry | undefined {
  for (let i = state.entries.length - 1; i >= 0; i--) {
    const entry = state.entries[i];
    if (entry.kind === "assistant" && (!turnId || entry.turnId === turnId)) {
      return entry;
    }
  }
  return undefined;
}

/**
 * Applies an incoming AgentEvent from LocalCodeClient to TuiState.
 * Returns true if the UI should re-render.
 */
export function applyAgentEvent(state: TuiState, event: AgentEvent): boolean {
  switch (event.type) {
    case "session.state": {
      if (event.session.id !== state.session.id) return false;
      state.session = event.session;
      if (event.session.metrics.ollamaHealth) {
        state.ollamaHealth = event.session.metrics.ollamaHealth;
      }
      return true;
    }

    case "metrics.update": {
      if (event.sessionId !== state.session.id) return false;
      state.session = { ...state.session, metrics: event.metrics };
      if (event.metrics.ollamaHealth) {
        state.ollamaHealth = event.metrics.ollamaHealth;
      }
      return true;
    }

    case "turn.start": {
      if (event.sessionId !== state.session.id) return false;
      state.screen = "session";
      state.turnInFlight = true;
      state.turnStartedAt = Date.now();
      const model = state.models.find((m) => m.id === event.modelId);
      state.entries.push({
        kind: "assistant",
        id: randomUUID(),
        turnId: event.turnId,
        content: "",
        tools: [],
        modelId: event.modelId,
        modelLabel: model?.label ?? event.modelId,
        mode: event.mode,
        isCloud: model?.tier === "cloud",
        streaming: true,
        createdAt: new Date().toISOString(),
      });
      return true;
    }

    case "token.delta": {
      if (event.sessionId !== state.session.id) return false;
      let assistant = findActiveAssistantEntry(state, event.turnId);
      if (!assistant) {
        const model = state.models.find((m) => m.id === state.session.modelId);
        assistant = {
          kind: "assistant",
          id: randomUUID(),
          turnId: event.turnId,
          content: "",
          tools: [],
          modelId: state.session.modelId,
          modelLabel: model?.label ?? state.session.modelId,
          mode: state.session.mode,
          isCloud: model?.tier === "cloud",
          streaming: true,
          createdAt: new Date().toISOString(),
        };
        state.entries.push(assistant);
      }
      assistant.content += event.delta;
      return true;
    }

    case "tool.call": {
      if (event.sessionId !== state.session.id) return false;
      const assistant = findActiveAssistantEntry(state, event.turnId) ?? findActiveAssistantEntry(state);
      if (assistant) {
        assistant.tools.push({
          id: event.tool.id,
          name: event.tool.name,
          args: event.tool.args,
          status: "running",
          startedAt: Date.now(),
        });
      }
      return true;
    }

    case "tool.approval_required": {
      if (event.sessionId !== state.session.id) return false;
      state.pendingApproval = {
        approvalId: event.approvalId,
        tool: event.tool,
        diff: event.diff,
        selectedOption: 0,
      };
      state.stickyBottom = true;
      return true;
    }

    case "tool.result": {
      if (event.sessionId !== state.session.id) return false;
      const assistant = findActiveAssistantEntry(state, event.turnId) ?? findActiveAssistantEntry(state);
      if (assistant) {
        const rec = assistant.tools.find((t) => t.id === event.toolCallId);
        if (rec) {
          rec.status = event.ok ? "done" : "error";
          rec.output = event.output;
          rec.durationMs = event.durationMs;
          rec.diff = event.diff;
        }
      }
      if (event.ok && event.diff) {
        const prev = state.changedFileStats[event.diff.path];
        state.changedFileStats[event.diff.path] = {
          path: event.diff.path,
          added: (prev?.added ?? 0) + event.diff.addedLines,
          removed: (prev?.removed ?? 0) + event.diff.removedLines,
        };
      }
      return true;
    }

    case "checkpoint.created": {
      if (event.sessionId !== state.session.id) return false;
      const exists = state.session.checkpoints.some((c) => c.id === event.checkpoint.id);
      if (!exists) {
        state.session = {
          ...state.session,
          checkpoints: [...state.session.checkpoints, event.checkpoint],
        };
      }
      pushToast(state, `Checkpoint ${event.checkpoint.id} saved`, "info");
      return true;
    }

    case "loop.paused": {
      if (event.sessionId !== state.session.id) return false;
      state.pendingLoopPause = {
        payload: event.payload,
        selectedOption: 0,
      };
      state.stickyBottom = true;
      pushToast(state, `Loop Guard paused (${event.payload.strikeCount} strikes)`, "warning");
      return true;
    }

    case "turn.end": {
      if (event.sessionId !== state.session.id) return false;
      state.turnInFlight = false;
      state.pendingApproval = null;
      state.pendingLoopPause = null;
      const assistant = findActiveAssistantEntry(state, event.turnId) ?? findActiveAssistantEntry(state);
      if (assistant) {
        assistant.streaming = false;
        assistant.durationMs = event.durationMs;
        assistant.tokensPerSec = event.tokensPerSec;
      }
      return true;
    }

    case "security.alert": {
      if (event.sessionId && event.sessionId !== state.session.id) return false;
      const alert = event.event;
      pushToast(
        state,
        alert.detail,
        alert.severity === "blocked" ? "error" : "warning",
        { title: `Security Layer ${alert.layer}` }
      );
      if (state.securityStatus) {
        state.securityStatus = {
          ...state.securityStatus,
          totalEvents: state.securityStatus.totalEvents + 1,
          blockedCount:
            state.securityStatus.blockedCount + (alert.severity === "blocked" ? 1 : 0),
          redactionCount:
            state.securityStatus.redactionCount + (alert.layer === 4 ? 1 : 0),
          recentEvents: [alert, ...state.securityStatus.recentEvents].slice(0, 20),
        };
      }
      return true;
    }

    case "error": {
      if (event.sessionId && event.sessionId !== state.session.id) return false;
      state.turnInFlight = false;
      state.pendingApproval = null;
      state.pendingLoopPause = null;
      const assistant = findActiveAssistantEntry(state);
      if (assistant && assistant.streaming) {
        assistant.streaming = false;
      }
      pushSystemEntry(state, `Error: ${event.message}`, "error");
      pushToast(state, event.message, "error", { title: "Error" });
      return true;
    }
  }
}

export function openModal(state: TuiState, kind: ModalKind): void {
  state.popover = null;
  state.leaderPending = false;
  state.modal = {
    kind,
    query: "",
    selectedIndex: 0,
    scrollOffset: 0,
    previewThemeName: kind === "theme_picker" ? state.config.theme : undefined,
  };
}

export function closeModal(state: TuiState): void {
  state.modal = null;
}

export function recordRecentModel(state: TuiState, modelId: string): void {
  const filtered = state.config.recentModels.filter((id) => id !== modelId);
  state.config.recentModels = [modelId, ...filtered].slice(0, 8);
  saveTuiConfig(state.config);
}

export function toggleFavoriteModel(state: TuiState, modelId: string): boolean {
  const idx = state.config.favoriteModels.indexOf(modelId);
  let favorited: boolean;
  if (idx >= 0) {
    state.config.favoriteModels.splice(idx, 1);
    favorited = false;
  } else {
    state.config.favoriteModels.push(modelId);
    favorited = true;
  }
  saveTuiConfig(state.config);
  return favorited;
}

/**
 * Recomputes the active `/` or `@` autocomplete popover from composer text & cursor.
 */
export function updatePopoverFromComposer(state: TuiState): void {
  const { text, cursor, shellMode } = state.composer;
  if (shellMode) {
    state.popover = null;
    return;
  }

  const beforeCursor = text.slice(0, cursor);

  // 1. Slash command at start of prompt (single line, optional leading whitespace, no spaces after `/`)
  const trimmedBefore = beforeCursor.trimStart();
  if (
    trimmedBefore.startsWith("/") &&
    !beforeCursor.includes("\n") &&
    !trimmedBefore.includes(" ")
  ) {
    const triggerStart = beforeCursor.length - trimmedBefore.length;
    const query = trimmedBefore.slice(1).toLowerCase();
    const matched = matchSlashCommands(query);
    const items: PopoverItem[] = matched.map((spec) => {
      const cmdToken = `/${spec.name}`;
      return {
        id: cmdToken,
        label: spec.usage,
        description: spec.description,
        shortcut: spec.shortcut,
        value: cmdToken + (spec.usage.includes(" ") ? " " : ""),
      };
    });

    if (items.length === 0) {
      state.popover = null;
      return;
    }

    const sameQuery =
      state.popover?.kind === "command" && state.popover.query === query;
    const prevIndex = sameQuery
      ? Math.min(state.popover!.selectedIndex, items.length - 1)
      : 0;
    state.popover = {
      kind: "command",
      triggerStart,
      query,
      items,
      selectedIndex: Math.max(0, prevIndex),
    };
    return;
  }

  // 2. `@agent` or `@file` mention anywhere before cursor (preceded by start or whitespace)
  const atMatch = /(^|[\s([{"'`])@([^\s"'`]*)$/.exec(beforeCursor);
  if (atMatch) {
    const query = atMatch[2] ?? "";
    const qLower = query.trim().toLowerCase();
    const triggerStart = beforeCursor.length - query.length - 1;

    const agentItems: PopoverItem[] = state.agents
      .filter((agent) => {
        if (!qLower) return true;
        return (
          agent.id.toLowerCase().includes(qLower) ||
          agent.name.toLowerCase().includes(qLower) ||
          agent.description.toLowerCase().includes(qLower)
        );
      })
      .map((agent) => ({
        id: `agent:${agent.id}`,
        label: `@${agent.id} (${agent.name})`,
        description: agent.description,
        shortcut: agent.role,
        value: `@${agent.id} `,
      }));

    const ranked = fuzzyRankStrings(state.workspaceFiles, query, 30);
    const fileItems: PopoverItem[] = ranked.map((filePath) => ({
      id: filePath,
      label: filePath,
      value: filePath.includes(" ") ? `@"${filePath}" ` : `@${filePath} `,
    }));

    const items: PopoverItem[] = [...agentItems, ...fileItems];

    if (items.length === 0) {
      state.popover = null;
      return;
    }

    const sameQuery =
      state.popover?.kind === "file" && state.popover.query === query;
    const prevIndex = sameQuery
      ? Math.min(state.popover!.selectedIndex, items.length - 1)
      : 0;
    state.popover = {
      kind: "file",
      triggerStart,
      query,
      items,
      selectedIndex: Math.max(0, prevIndex),
    };
    return;
  }

  state.popover = null;
}

export function fuzzyRankStrings(candidates: string[], query: string, limit = 30): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return candidates.slice(0, limit);

  const scored: Array<{ item: string; score: number }> = [];
  for (const item of candidates) {
    const lower = item.toLowerCase();
    const exactIdx = lower.indexOf(q);
    if (exactIdx !== -1) {
      // Bonus for filename match or prefix match
      const baseIdx = lower.lastIndexOf("/");
      const inBase = exactIdx > baseIdx ? 50 : 0;
      const prefixBonus = exactIdx === 0 || exactIdx === baseIdx + 1 ? 30 : 0;
      scored.push({ item, score: 1000 + inBase + prefixBonus - exactIdx - lower.length * 0.1 });
      continue;
    }
    // Subsequence fuzzy match
    let qi = 0;
    let consecutive = 0;
    let bonus = 0;
    for (let i = 0; i < lower.length && qi < q.length; i++) {
      if (lower[i] === q[qi]) {
        qi++;
        consecutive++;
        bonus += consecutive * 3;
      } else {
        consecutive = 0;
      }
    }
    if (qi === q.length) {
      scored.push({ item, score: 100 + bonus - lower.length * 0.2 });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.item);
}

/**
 * Composer text manipulation helpers
 */
export function composerInsertText(state: TuiState, text: string): void {
  const c = state.composer;
  // Detect entering shell mode if typing '!' on an empty prompt
  if (c.text.length === 0 && !c.shellMode && text === "!") {
    c.shellMode = true;
    state.popover = null;
    return;
  }
  c.text = c.text.slice(0, c.cursor) + text + c.text.slice(c.cursor);
  c.cursor += text.length;
  updatePopoverFromComposer(state);
}

export function composerBackspace(state: TuiState): string | undefined {
  const c = state.composer;
  if (c.cursor === 0) {
    if (c.attachedImages.length > 0) {
      return c.attachedImages.pop();
    }
    if (c.shellMode && c.text.length === 0) {
      c.shellMode = false;
    }
    return undefined;
  }
  let deleteCount = 1;
  if (c.cursor >= 2) {
    const prev = c.text.charCodeAt(c.cursor - 1);
    const beforePrev = c.text.charCodeAt(c.cursor - 2);
    if (prev >= 0xdc00 && prev <= 0xdfff && beforePrev >= 0xd800 && beforePrev <= 0xdbff) {
      deleteCount = 2;
    }
  }
  c.text = c.text.slice(0, c.cursor - deleteCount) + c.text.slice(c.cursor);
  c.cursor -= deleteCount;
  updatePopoverFromComposer(state);
  return undefined;
}

export function composerDelete(state: TuiState): void {
  const c = state.composer;
  if (c.cursor >= c.text.length) return;
  let deleteCount = 1;
  if (c.cursor + 1 < c.text.length) {
    const curr = c.text.charCodeAt(c.cursor);
    const next = c.text.charCodeAt(c.cursor + 1);
    if (curr >= 0xd800 && curr <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      deleteCount = 2;
    }
  }
  c.text = c.text.slice(0, c.cursor) + c.text.slice(c.cursor + deleteCount);
  updatePopoverFromComposer(state);
}

export function composerDeleteWordBack(state: TuiState): void {
  const c = state.composer;
  if (c.cursor === 0) return;
  let i = c.cursor;
  while (i > 0 && /\s/.test(c.text[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(c.text[i - 1]!)) i--;
  c.text = c.text.slice(0, i) + c.text.slice(c.cursor);
  c.cursor = i;
  updatePopoverFromComposer(state);
}

export function applyPopoverSelection(state: TuiState): PopoverItem | null {
  const pop = state.popover;
  if (!pop || pop.items.length === 0) return null;
  const item = pop.items[pop.selectedIndex] ?? pop.items[0];
  if (!item) return null;

  const c = state.composer;
  const before = c.text.slice(0, pop.triggerStart);
  const after = c.text.slice(c.cursor);
  c.text = before + item.value + after;
  c.cursor = before.length + item.value.length;
  state.popover = null;
  return item;
}
