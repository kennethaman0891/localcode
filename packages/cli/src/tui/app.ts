import { exec } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  captureClipboardImage,
  classifyCommand,
  DEFAULT_AGENTS,
  extractLeadingAgentMention,
  isImagePath,
  readClipboardText,
  redactSecrets,
  sanitizeChildEnv,
  unescapeShellPath,
  type AgentProfile,
  type ModelConfig,
  type OllamaHealth,
  type PlanTask,
  type PromptMode,
  type SecurityStatusSnapshot,
  type SessionState,
  type SessionSummary,
  type SystemRecommendationReport,
} from "@localcode/core";
import { createLocalCodeClient, type LocalCodeClient } from "../client.js";
import { parseSlashCommand } from "../commands.js";
import { extractFileMentions } from "../mentions.js";
import { ScreenBuffer } from "./buffer.js";
import { formatImageLabel, getComposerImageHitboxes } from "./components/composer.js";
import { getFilteredModalItems, getModalHitboxes } from "./components/modals.js";
import { getPopoverHitboxes } from "./components/popover.js";
import { getJumpToBottomHitbox } from "./components/transcript.js";
import { saveTuiConfig } from "./config.js";
import { InputParser } from "./input.js";
import { COMMAND_PALETTE_ENTRIES, resolveKeyAction } from "./keybinds.js";
import { getSidebarToggleHitboxes } from "./layout/header.js";
import { renderFrame, WIDE_BREAKPOINT } from "./layout/session.js";
import {
  applyAgentEvent,
  applyPopoverSelection,
  closeModal,
  composerBackspace,
  composerDelete,
  composerDeleteWordBack,
  composerInsertText,
  createInitialTuiState,
  hydrateTranscriptFromSession,
  openModal,
  pruneExpiredToasts,
  pushSystemEntry,
  pushToast,
  recordRecentModel,
  toggleFavoriteModel,
  updatePopoverFromComposer,
} from "./state.js";
import {
  createSystemVitalsSampler,
  getHighUsageWarnings,
  hasHighUsageWarning,
} from "./telemetry.js";
import { detectColorCapability, getTheme, THEMES } from "./theme.js";
import type {
  InputEvent,
  KeyEvent,
  ModalKind,
  MouseEvent,
  TuiAction,
  TuiState,
} from "./types.js";

export interface RunTuiOptions {
  cwd: string;
  modelId?: string;
  mode?: PromptMode;
  connectUrl?: string;
  version?: string;
}

const ENTER_TUI_SEQ =
  "\x1b[?1049h" + // Alternate screen buffer
  "\x1b[?2004h" + // Bracketed paste
  "\x1b[?1000h" + // Basic mouse reporting
  "\x1b[?1006h" + // SGR extended mouse coordinates
  "\x1b[?25l"; // Hide cursor until positioned

const EXIT_TUI_SEQ =
  "\x1b[?25h" + // Show cursor
  "\x1b[?1006l" + // Disable SGR mouse
  "\x1b[?1000l" + // Disable mouse reporting
  "\x1b[?2004l" + // Disable bracketed paste
  "\x1b[?1049l" + // Leave alternate screen
  "\x1b[0m"; // Reset SGR

function isSearchableModal(kind: ModalKind): boolean {
  return (
    kind === "command_palette" ||
    kind === "agent_picker" ||
    kind === "model_picker" ||
    kind === "session_list" ||
    kind === "timeline" ||
    kind === "plan_viewer" ||
    kind === "theme_picker"
  );
}

export async function runTui(opts: RunTuiOptions): Promise<void> {
  const client = await createLocalCodeClient({ connectUrl: opts.connectUrl });

  // Bootstrap models, agents, session, health, plan, sessions list, workspace files, security status
  let models: ModelConfig[];
  let agents: AgentProfile[];
  let session: SessionState;
  let sessionsList: SessionSummary[];
  let planData: { tasks: PlanTask[]; path: string };
  let workspaceFiles: string[];
  let securityStatus: SecurityStatusSnapshot | undefined;
  try {
    [models, agents, session, sessionsList, planData, workspaceFiles, securityStatus] =
      await Promise.all([
        fetchModels(client),
        fetchAgents(client),
        client.request<SessionState>({
          method: "sessions.create",
          params: {
            cwd: opts.cwd,
            modelId: opts.modelId,
            mode: opts.mode,
          },
        }),
        fetchSessionsList(client, opts.cwd),
        fetchPlan(client, opts.cwd),
        fetchWorkspaceFiles(client, opts.cwd),
        fetchSecurityStatus(client),
      ]);

    if (!session.metrics.ollamaHealth) {
      const health = await fetchOllamaHealth(client);
      if (health) {
        session.metrics = { ...session.metrics, ollamaHealth: health };
      }
    }
  } catch (err) {
    await client.close();
    throw err;
  }

  const state = createInitialTuiState({
    cwd: opts.cwd,
    connectUrl: opts.connectUrl,
    version: opts.version ?? "0.1.0",
    session,
    models,
    agents,
    sessionsList,
    planTasks: planData.tasks,
    planPath: planData.path,
    workspaceFiles,
    securityStatus,
  });

  const colorCap = detectColorCapability();
  const parser = new InputParser();

  let prevBuffer: ScreenBuffer | null = null;
  let dirty = true;
  let renderTimer: NodeJS.Timeout | null = null;
  let leaderTimer: NodeJS.Timeout | null = null;
  let cleanedUp = false;
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const scheduleRender = () => {
    dirty = true;
    if (renderTimer || cleanedUp) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      if (!dirty || cleanedUp) return;
      dirty = false;
      paint();
    }, 16);
  };

  // Non-blocking hardware & model recommendation probe on startup
  void fetchSystemRecommendation(client).then((report) => {
    if (report) {
      state.systemRecommendation = report;
      scheduleRender();
    }
  });

  // Live system vitals sampler (CPU, GPU, temperature)
  const vitalsSampler = createSystemVitalsSampler();
  let lastHighUsageToastAt = 0;
  let vitalsInFlight = false;

  const sampleSystemVitals = async (): Promise<boolean> => {
    if (vitalsInFlight || cleanedUp) return false;
    vitalsInFlight = true;
    try {
      const vitals = await vitalsSampler.sample();
      if (cleanedUp) return false;
      state.systemVitals = vitals;
      if (hasHighUsageWarning(vitals)) {
        const now = Date.now();
        if (now - lastHighUsageToastAt >= 30_000) {
          lastHighUsageToastAt = now;
          const warnings = getHighUsageWarnings(vitals);
          pushToast(
            state,
            `High system usage: ${warnings.join(" · ")} (≥90%)`,
            "warning",
            { title: "System Vitals", durationMs: 5000 }
          );
        }
      }
      scheduleRender();
      return true;
    } catch {
      return false;
    } finally {
      vitalsInFlight = false;
    }
  };

  void sampleSystemVitals();
  const vitalsTimer = setInterval(() => {
    void sampleSystemVitals();
  }, 2_000);
  vitalsTimer.unref?.();

  const paint = () => {
    const cols = Math.max(40, process.stdout.columns || 100);
    const rows = Math.max(12, process.stdout.rows || 30);
    const activeThemeName =
      state.modal?.kind === "theme_picker" && state.modal.previewThemeName
        ? state.modal.previewThemeName
        : state.config.theme;
    const theme = getTheme(activeThemeName);

    const nextBuffer = new ScreenBuffer(cols, rows, theme.background, theme.text);
    const frameInfo = renderFrame(nextBuffer, state, theme);

    state.totalTranscriptLines = frameInfo.totalTranscriptLines;
    state.viewportTranscriptHeight = frameInfo.viewportTranscriptHeight;
    state.scrollOffset = frameInfo.effectiveScrollOffset;

    const ansiOut = nextBuffer.diffToAnsi(prevBuffer, colorCap, frameInfo.cursorPos);
    if (ansiOut) {
      process.stdout.write(ansiOut);
    }
    prevBuffer = nextBuffer;
  };

  const requestExit = () => {
    if (cleanedUp) return;
    resolveExit();
  };

  const clearLeaderTimer = () => {
    if (leaderTimer) {
      clearTimeout(leaderTimer);
      leaderTimer = null;
    }
  };

  const startLeader = () => {
    state.leaderPending = true;
    clearLeaderTimer();
    leaderTimer = setTimeout(() => {
      state.leaderPending = false;
      scheduleRender();
    }, 1500);
    scheduleRender();
  };

  const cancelLeader = () => {
    state.leaderPending = false;
    clearLeaderTimer();
    scheduleRender();
  };

  // Subscribe to engine events
  const unsubscribe = client.onEvent((event) => {
    // Auto-approve fast path before storing pendingApproval
    if (
      event.type === "tool.approval_required" &&
      event.sessionId === state.session.id &&
      state.autoApproveSession
    ) {
      void client
        .request({
          method: "tool.approve",
          params: {
            sessionId: state.session.id,
            approvalId: event.approvalId,
            approved: true,
          },
        })
        .catch((err) => {
          pushToast(state, errorMessage(err), "error", { title: "Auto-approve failed" });
          scheduleRender();
        });
      pushToast(state, `Auto-approved ${event.tool.name}`, "info", { durationMs: 2000 });
      scheduleRender();
      return;
    }

    if (applyAgentEvent(state, event)) {
      if (event.type === "turn.end") {
        void refreshSessionSnapshot(client, state).then(() => scheduleRender());
      }
      scheduleRender();
    }
  });

  // Periodic spinner & toast prune timer (100ms, only paints when active)
  const tickTimer = setInterval(() => {
    let changed = false;
    if (state.turnInFlight) {
      state.spinnerFrame = (state.spinnerFrame + 1) % 10;
      changed = true;
    }
    if (pruneExpiredToasts(state)) {
      changed = true;
    }
    if (changed) {
      scheduleRender();
    }
  }, 100);
  tickTimer.unref?.();

  // Periodic Ollama health poll (10s)
  const healthTimer = setInterval(() => {
    void fetchOllamaHealth(client).then((health) => {
      if (!health) return;
      const prevReachable = state.ollamaHealth?.reachable;
      const prevProc = state.ollamaHealth?.processor;
      state.ollamaHealth = health;
      state.session.metrics = { ...state.session.metrics, ollamaHealth: health };
      if (prevReachable === false && health.reachable) {
        pushToast(state, `Ollama connected (${health.processor ?? "online"})`, "success");
      } else if (prevReachable === true && !health.reachable) {
        pushToast(state, "Ollama went offline", "warning");
      }
      if (prevReachable !== health.reachable || prevProc !== health.processor) {
        scheduleRender();
      }
    });
  }, 10_000);
  healthTimer.unref?.();

  const runAction = async (action: TuiAction): Promise<void> => {
    switch (action) {
      case "command_palette":
        if (state.modal?.kind === "command_palette") {
          closeModal(state);
        } else {
          openModal(state, "command_palette");
        }
        scheduleRender();
        return;

      case "new_session": {
        if (state.turnInFlight) {
          pushToast(state, "Wait for or stop the current turn first", "warning");
          scheduleRender();
          return;
        }
        try {
          const fresh = await client.request<SessionState>({
            method: "sessions.create",
            params: {
              cwd: state.cwd,
              modelId: state.session.modelId,
              mode: state.session.mode,
              agentId: state.session.agentId,
            },
          });
          if (state.ollamaHealth && !fresh.metrics.ollamaHealth) {
            fresh.metrics = { ...fresh.metrics, ollamaHealth: state.ollamaHealth };
          }
          state.session = fresh;
          state.entries = [];
          state.changedFileStats = {};
          state.pendingApproval = null;
          state.pendingLoopPause = null;
          state.screen = "home";
          state.scrollOffset = 0;
          state.stickyBottom = true;
          state.sessionsList = await fetchSessionsList(client, state.cwd);
          pushToast(state, "Started new session", "success");
        } catch (err) {
          pushToast(state, errorMessage(err), "error");
        }
        scheduleRender();
        return;
      }

      case "session_list":
        state.sessionsList = await fetchSessionsList(client, state.cwd);
        openModal(state, "session_list");
        scheduleRender();
        return;

      case "agent_list":
        openModal(state, "agent_picker");
        scheduleRender();
        return;

      case "model_list":
        openModal(state, "model_picker");
        scheduleRender();
        return;

      case "paste_screenshot": {
        const res = captureClipboardImage();
        if (res.ok && res.path) {
          if (!state.composer.attachedImages.includes(res.path)) {
            state.composer.attachedImages.push(res.path);
          }
          const idx = state.composer.attachedImages.indexOf(res.path);
          pushToast(
            state,
            `Attached ${formatImageLabel(res.path, Math.max(0, idx))} (Backspace or click × to remove)`,
            "success"
          );
        } else {
          const clipText = readClipboardText();
          if (clipText) {
            const candidate = unescapeShellPath(clipText.trim());
            if (candidate && isImagePath(candidate) && fs.existsSync(candidate)) {
              if (!state.composer.attachedImages.includes(candidate)) {
                state.composer.attachedImages.push(candidate);
              }
              pushToast(state, `Attached screenshot: ${path.basename(candidate)}`, "success");
            } else {
              composerInsertText(state, clipText.replace(/\r\n/g, "\n").replace(/\r/g, "\n"));
            }
          } else {
            pushToast(state, res.error || "No image found in clipboard", "warning");
          }
        }
        scheduleRender();
        return;
      }

      case "recommend_models": {
        openModal(state, "recommender");
        scheduleRender();
        if (!state.systemRecommendation) {
          const report = await fetchSystemRecommendation(client);
          if (report) {
            state.systemRecommendation = report;
            scheduleRender();
          }
        }
        return;
      }

      case "timeline":
        await refreshSessionSnapshot(client, state);
        openModal(state, "timeline");
        scheduleRender();
        return;

      case "undo":
        await performUndo(client, state);
        scheduleRender();
        return;

      case "escalate":
        await switchModel(client, state, "9router/auto-coding");
        scheduleRender();
        return;

      case "plan_view": {
        const plan = await fetchPlan(client, state.cwd);
        state.planTasks = plan.tasks;
        state.planPath = plan.path;
        openModal(state, "plan_viewer");
        scheduleRender();
        return;
      }

      case "toggle_details":
        state.config.showDetails = !state.config.showDetails;
        saveTuiConfig(state.config);
        pushToast(
          state,
          state.config.showDetails ? "Tool details expanded" : "Tool details compact",
          "info"
        );
        scheduleRender();
        return;

      case "toggle_thinking":
        state.config.showThinking = !state.config.showThinking;
        saveTuiConfig(state.config);
        pushToast(
          state,
          state.config.showThinking
            ? "Reasoning blocks visible (ctrl+t to hide)"
            : "Reasoning blocks hidden (ctrl+t to show)",
          "info"
        );
        scheduleRender();
        return;

      case "toggle_sidebar": {
        const cols = process.stdout.columns || 100;
        if (cols >= WIDE_BREAKPOINT) {
          state.config.sidebar = state.config.sidebar === "hide" ? "auto" : "hide";
          saveTuiConfig(state.config);
          pushToast(
            state,
            state.config.sidebar === "hide" ? "Sidebar hidden" : "Sidebar docked",
            "info"
          );
        } else {
          state.sidebarDrawerOpen = !state.sidebarDrawerOpen;
        }
        scheduleRender();
        return;
      }

      case "toggle_diff_style": {
        const order: Array<"auto" | "unified" | "split"> = ["auto", "unified", "split"];
        const next = order[(order.indexOf(state.config.diffStyle) + 1) % order.length]!;
        state.config.diffStyle = next;
        saveTuiConfig(state.config);
        pushToast(state, `Diff layout: ${next}`, "info");
        scheduleRender();
        return;
      }

      case "toggle_auto_approve":
        state.autoApproveSession = !state.autoApproveSession;
        pushToast(
          state,
          state.autoApproveSession
            ? "Auto-approve enabled for session"
            : "Auto-approve disabled",
          state.autoApproveSession ? "warning" : "info"
        );
        scheduleRender();
        return;

      case "theme_list":
        openModal(state, "theme_picker");
        scheduleRender();
        return;

      case "status_view": {
        const [health, secStatus] = await Promise.all([
          fetchOllamaHealth(client),
          fetchSecurityStatus(client),
        ]);
        if (health) {
          state.ollamaHealth = health;
          state.session.metrics = { ...state.session.metrics, ollamaHealth: health };
        }
        if (secStatus) {
          state.securityStatus = secStatus;
        }
        openModal(state, "status");
        scheduleRender();
        return;
      }

      case "clear_session": {
        if (state.turnInFlight) {
          pushToast(state, "Stop active turn before clearing", "warning");
          scheduleRender();
          return;
        }
        try {
          const cleared = await client.request<SessionState | void>({
            method: "sessions.clear",
            params: { sessionId: state.session.id },
          });
          if (cleared && typeof cleared === "object" && "id" in cleared) {
            state.session = cleared;
          } else {
            await refreshSessionSnapshot(client, state);
          }
          state.entries = [];
          state.changedFileStats = {};
          state.scrollOffset = 0;
          state.stickyBottom = true;
          pushToast(state, "Session cleared", "success");
        } catch (err) {
          pushToast(state, errorMessage(err), "error");
        }
        scheduleRender();
        return;
      }

      case "help_view":
        openModal(state, "help");
        scheduleRender();
        return;

      case "cycle_agent": {
        const primaries = state.agents.filter((a) => a.role === "primary");
        if (primaries.length === 0) return;
        const curIdx = primaries.findIndex((a) => a.id === state.session.agentId);
        const next = primaries[(curIdx + 1 + primaries.length) % primaries.length]!;
        await switchAgent(client, state, next.id, true);
        scheduleRender();
        return;
      }

      case "cycle_mode": {
        const nextMode: PromptMode = state.session.mode === "lean" ? "full" : "lean";
        try {
          const updated = await client.request<SessionState>({
            method: "sessions.configure",
            params: { sessionId: state.session.id, mode: nextMode },
          });
          if (state.ollamaHealth && !updated.metrics.ollamaHealth) {
            updated.metrics = { ...updated.metrics, ollamaHealth: state.ollamaHealth };
          }
          state.session = updated;
          pushToast(state, `Switched mode to [${nextMode.toUpperCase()}]`, "info");
        } catch (err) {
          pushToast(state, errorMessage(err), "error");
        }
        scheduleRender();
        return;
      }

      case "cycle_recent_model":
      case "cycle_recent_model_prev": {
        const pool =
          state.config.recentModels.length > 1
            ? state.config.recentModels
            : state.models.map((m) => m.id);
        if (pool.length <= 1) return;
        const curIdx = Math.max(0, pool.indexOf(state.session.modelId));
        const delta = action === "cycle_recent_model" ? 1 : -1;
        const nextId = pool[(curIdx + delta + pool.length) % pool.length]!;
        await switchModel(client, state, nextId);
        scheduleRender();
        return;
      }

      case "scroll_up":
        state.stickyBottom = false;
        state.scrollOffset = Math.max(0, state.scrollOffset - 3);
        scheduleRender();
        return;

      case "scroll_down": {
        const maxScroll = Math.max(0, state.totalTranscriptLines - state.viewportTranscriptHeight);
        state.scrollOffset = Math.min(maxScroll, state.scrollOffset + 3);
        if (state.scrollOffset >= maxScroll) state.stickyBottom = true;
        scheduleRender();
        return;
      }

      case "scroll_page_up": {
        const step = Math.max(4, Math.floor(state.viewportTranscriptHeight / 2));
        state.stickyBottom = false;
        state.scrollOffset = Math.max(0, state.scrollOffset - step);
        scheduleRender();
        return;
      }

      case "scroll_page_down": {
        const step = Math.max(4, Math.floor(state.viewportTranscriptHeight / 2));
        const maxScroll = Math.max(0, state.totalTranscriptLines - state.viewportTranscriptHeight);
        state.scrollOffset = Math.min(maxScroll, state.scrollOffset + step);
        if (state.scrollOffset >= maxScroll) state.stickyBottom = true;
        scheduleRender();
        return;
      }

      case "scroll_bottom":
        state.stickyBottom = true;
        scheduleRender();
        return;

      case "abort_or_close":
        if (state.popover) {
          state.popover = null;
          scheduleRender();
          return;
        }
        if (state.modal) {
          closeModal(state);
          scheduleRender();
          return;
        }
        if (state.sidebarDrawerOpen) {
          state.sidebarDrawerOpen = false;
          scheduleRender();
          return;
        }
        if (state.composer.shellMode) {
          state.composer.shellMode = false;
          scheduleRender();
          return;
        }
        if (state.pendingApproval) {
          await resolveApproval(client, state, false, false);
          scheduleRender();
          return;
        }
        if (state.pendingLoopPause) {
          await resolveLoopPause(client, state, "stop");
          scheduleRender();
          return;
        }
        if (state.turnInFlight) {
          pushToast(state, "Aborting active turn…", "warning");
          void client
            .request({
              method: "chat.abort",
              params: { sessionId: state.session.id },
            })
            .catch((err) => {
              pushToast(state, errorMessage(err), "error", { title: "Abort failed" });
              scheduleRender();
            });
          scheduleRender();
          return;
        }
        if (state.composer.attachedImages.length > 0) {
          const idx = state.composer.attachedImages.length - 1;
          const removed = state.composer.attachedImages.pop()!;
          pushToast(state, `Removed ${formatImageLabel(removed, idx)}`, "info", {
            durationMs: 1800,
          });
          scheduleRender();
          return;
        }
        if (state.composer.text.length > 0) {
          state.composer.text = "";
          state.composer.cursor = 0;
          state.popover = null;
          pushToast(state, "Input cleared", "info", { durationMs: 1500 });
          scheduleRender();
          return;
        }
        return;

      case "interrupt": {
        if (state.turnInFlight) {
          pushToast(state, "Aborting active turn…", "warning");
          void client
            .request({
              method: "chat.abort",
              params: { sessionId: state.session.id },
            })
            .catch((err) => {
              pushToast(state, errorMessage(err), "error", { title: "Abort failed" });
              scheduleRender();
            });
          scheduleRender();
          return;
        }
        if (state.modal) {
          closeModal(state);
          scheduleRender();
          return;
        }
        if (
          state.composer.text.length > 0 ||
          state.composer.shellMode ||
          state.composer.attachedImages.length > 0
        ) {
          state.composer.text = "";
          state.composer.cursor = 0;
          state.composer.shellMode = false;
          state.composer.attachedImages = [];
          state.popover = null;
          pushToast(state, "Input cleared (press Ctrl+C again to exit)", "info", {
            durationMs: 2000,
          });
          scheduleRender();
          return;
        }
        const now = Date.now();
        if (now - state.ctrlCPressedAt < 1800) {
          requestExit();
        } else {
          state.ctrlCPressedAt = now;
          pushToast(state, "Press Ctrl+C again to exit", "info", { durationMs: 1800 });
          scheduleRender();
        }
        return;
      }

      case "exit":
        requestExit();
        return;
    }
  };

  const handleModalKey = async (ev: KeyEvent): Promise<void> => {
    const modal = state.modal;
    if (!modal) return;

    if (modal.kind === "help") {
      if (ev.name === "up") modal.scrollOffset = Math.max(0, modal.scrollOffset - 1);
      else if (ev.name === "down") modal.scrollOffset = Math.min(modal.scrollOffset + 1, 500);
      else if (ev.name === "pageup") modal.scrollOffset = Math.max(0, modal.scrollOffset - 8);
      else if (ev.name === "pagedown") modal.scrollOffset = Math.min(modal.scrollOffset + 8, 500);
      scheduleRender();
      return;
    }

    if (modal.kind === "status") {
      if (ev.name === "char" && ev.char?.toLowerCase() === "r") {
        const [health, secStatus, vitals] = await Promise.all([
          fetchOllamaHealth(client),
          fetchSecurityStatus(client),
          vitalsSampler.sample().catch(() => undefined),
        ]);
        if (health) {
          state.ollamaHealth = health;
          state.session.metrics = { ...state.session.metrics, ollamaHealth: health };
        }
        if (secStatus) {
          state.securityStatus = secStatus;
        }
        if (vitals) {
          state.systemVitals = vitals;
        }
        if (health || secStatus || vitals) {
          pushToast(state, "Diagnostics refreshed", "success", { durationMs: 1800 });
        }
        scheduleRender();
      }
      return;
    }

    const items = getFilteredModalItems(state);
    const searchable = isSearchableModal(modal.kind);

    if (ev.name === "up") {
      if (items.length > 0) {
        modal.selectedIndex = (modal.selectedIndex - 1 + items.length) % items.length;
        modal.confirmDeleteId = undefined;
        if (modal.kind === "theme_picker") {
          modal.previewThemeName = items[modal.selectedIndex]?.id;
        }
      }
      scheduleRender();
      return;
    }

    if (ev.name === "down") {
      if (items.length > 0) {
        modal.selectedIndex = (modal.selectedIndex + 1) % items.length;
        modal.confirmDeleteId = undefined;
        if (modal.kind === "theme_picker") {
          modal.previewThemeName = items[modal.selectedIndex]?.id;
        }
      }
      scheduleRender();
      return;
    }

    if (ev.name === "enter") {
      const selected = items[modal.selectedIndex];
      if (!selected) {
        closeModal(state);
        scheduleRender();
        return;
      }

      if (modal.kind === "command_palette") {
        const entry = COMMAND_PALETTE_ENTRIES.find((c) => c.id === selected.id);
        closeModal(state);
        if (entry) await runAction(entry.action);
        return;
      }

      if (modal.kind === "agent_picker") {
        closeModal(state);
        await switchAgent(client, state, selected.id, true);
        scheduleRender();
        return;
      }

      if (modal.kind === "model_picker") {
        closeModal(state);
        await switchModel(client, state, selected.id);
        scheduleRender();
        return;
      }

      if (modal.kind === "recommender") {
        closeModal(state);
        await switchModel(client, state, selected.id);
        scheduleRender();
        return;
      }

      if (modal.kind === "session_list") {
        closeModal(state);
        await resumeSession(client, state, selected.id);
        scheduleRender();
        return;
      }

      if (modal.kind === "timeline") {
        closeModal(state);
        await performUndo(client, state, selected.id);
        scheduleRender();
        return;
      }

      if (modal.kind === "plan_viewer") {
        const task = state.planTasks.find((t) => t.id === selected.id);
        closeModal(state);
        if (task) {
          const filesHint = task.files.length > 0 ? ` ${task.files.map((f) => `@${f}`).join(" ")}` : "";
          state.composer.text = `Work on task ${task.id}: ${task.title}${filesHint}`;
          state.composer.cursor = state.composer.text.length;
          pushToast(state, `Inserted task ${task.id} into prompt`, "info");
        }
        scheduleRender();
        return;
      }

      if (modal.kind === "theme_picker") {
        state.config.theme = selected.id;
        saveTuiConfig(state.config);
        closeModal(state);
        pushToast(state, `Theme set to ${selected.label}`, "success");
        scheduleRender();
        return;
      }
      return;
    }

    // Modal-specific hotkeys
    if (modal.kind === "agent_picker" && ev.name === "tab" && !ev.ctrl && !ev.alt) {
      await runAction("cycle_agent");
      const updatedItems = getFilteredModalItems(state);
      const activeIdx = updatedItems.findIndex((item) => item.id === state.session.agentId);
      if (activeIdx >= 0) {
        modal.selectedIndex = activeIdx;
      }
      scheduleRender();
      return;
    }

    if (modal.kind === "recommender" && !ev.ctrl && !ev.alt && ev.name === "char" && ev.char?.toLowerCase() === "r") {
      const report = await fetchSystemRecommendation(client);
      if (report) {
        state.systemRecommendation = report;
        modal.selectedIndex = 0;
        pushToast(state, "Hardware recommendations refreshed", "success", { durationMs: 1800 });
      }
      scheduleRender();
      return;
    }

    if (modal.kind === "model_picker" && ev.name === "f2" && !ev.ctrl && !ev.alt) {
      await runAction(ev.shift ? "cycle_recent_model_prev" : "cycle_recent_model");
      const updatedItems = getFilteredModalItems(state);
      const activeIdx = updatedItems.findIndex((item) => item.id === state.session.modelId);
      if (activeIdx >= 0) {
        modal.selectedIndex = activeIdx;
      }
      scheduleRender();
      return;
    }

    if (modal.kind === "model_picker" && !ev.ctrl && ev.name === "char" && ev.char === "f" && modal.query === "") {
      const selected = items[modal.selectedIndex];
      if (selected) {
        const fav = toggleFavoriteModel(state, selected.id);
        pushToast(state, fav ? `Favorited ${selected.label}` : `Unfavorited ${selected.label}`, "info", {
          durationMs: 2000,
        });
        scheduleRender();
      }
      return;
    }

    if (modal.kind === "session_list" && ev.ctrl && !ev.alt && ev.name === "char" && ev.char?.toLowerCase() === "d") {
      const selected = items[modal.selectedIndex];
      if (!selected) return;
      if (modal.confirmDeleteId !== selected.id) {
        modal.confirmDeleteId = selected.id;
        pushToast(
          state,
          `Press Ctrl+D again to delete "${selected.label}"`,
          "warning",
          { durationMs: 3000 }
        );
        scheduleRender();
        return;
      }

      modal.confirmDeleteId = undefined;
      try {
        await client.request({
          method: "sessions.delete",
          params: { sessionId: selected.id },
        });
        state.sessionsList = await fetchSessionsList(client, state.cwd);
        if (selected.id === state.session.id) {
          if (state.sessionsList.length > 0) {
            await resumeSession(client, state, state.sessionsList[0]!.id);
          } else {
            const fresh = await client.request<SessionState>({
              method: "sessions.create",
              params: {
                cwd: state.cwd,
                modelId: state.session.modelId,
                mode: state.session.mode,
                agentId: state.session.agentId,
              },
            });
            if (state.ollamaHealth && !fresh.metrics.ollamaHealth) {
              fresh.metrics = { ...fresh.metrics, ollamaHealth: state.ollamaHealth };
            }
            state.session = fresh;
            state.turnInFlight = false;
            state.entries = [];
            state.changedFileStats = {};
            state.pendingApproval = null;
            state.pendingLoopPause = null;
            state.screen = "home";
            state.scrollOffset = 0;
            state.stickyBottom = true;
            state.sessionsList = await fetchSessionsList(client, state.cwd);
          }
        }
        const remaining = getFilteredModalItems(state);
        modal.selectedIndex = Math.max(0, Math.min(modal.selectedIndex, Math.max(0, remaining.length - 1)));
        pushToast(state, `Deleted session "${selected.label}"`, "success");
      } catch (err) {
        pushToast(state, errorMessage(err), "error");
      }
      scheduleRender();
      return;
    }

    if (modal.kind === "session_list" && !ev.ctrl && ev.name === "char" && ev.char === "n" && modal.query === "") {
      closeModal(state);
      await runAction("new_session");
      return;
    }

    if (modal.kind === "timeline" && !ev.ctrl && ev.name === "char" && ev.char === "u" && modal.query === "") {
      const selected = items[modal.selectedIndex];
      if (selected) {
        closeModal(state);
        await performUndo(client, state, selected.id);
        scheduleRender();
      }
      return;
    }

    // Fuzzy search editing
    if (searchable) {
      const syncPreview = () => {
        modal.confirmDeleteId = undefined;
        if (modal.kind === "theme_picker") {
          const filtered = getFilteredModalItems(state);
          modal.previewThemeName = filtered[0]?.id ?? state.config.theme;
        }
      };
      if (ev.name === "backspace") {
        modal.query = modal.query.slice(0, -1);
        modal.selectedIndex = 0;
        syncPreview();
        scheduleRender();
        return;
      }
      if (ev.name === "char" && ev.char && !ev.ctrl && !ev.alt) {
        modal.query += ev.char;
        modal.selectedIndex = 0;
        syncPreview();
        scheduleRender();
        return;
      }
      if (ev.name === "space") {
        modal.query += " ";
        modal.selectedIndex = 0;
        syncPreview();
        scheduleRender();
        return;
      }
    }
  };

  const handlePendingCardKey = async (ev: KeyEvent): Promise<boolean> => {
    if (state.pendingApproval) {
      const app = state.pendingApproval;
      if (ev.name === "left" || (ev.name === "char" && ev.char === "h")) {
        app.selectedOption = ((app.selectedOption + 2) % 3) as 0 | 1 | 2;
        scheduleRender();
        return true;
      }
      if (ev.name === "right" || (ev.name === "char" && ev.char === "l")) {
        app.selectedOption = ((app.selectedOption + 1) % 3) as 0 | 1 | 2;
        scheduleRender();
        return true;
      }
      if (ev.name === "char" && ev.char?.toLowerCase() === "y") {
        await resolveApproval(client, state, true, false);
        scheduleRender();
        return true;
      }
      if (ev.name === "char" && ev.char?.toLowerCase() === "a") {
        await resolveApproval(client, state, true, true);
        scheduleRender();
        return true;
      }
      if (ev.name === "char" && ev.char?.toLowerCase() === "n") {
        await resolveApproval(client, state, false, false);
        scheduleRender();
        return true;
      }
      if (ev.name === "enter") {
        if (app.selectedOption === 0) await resolveApproval(client, state, true, false);
        else if (app.selectedOption === 1) await resolveApproval(client, state, true, true);
        else await resolveApproval(client, state, false, false);
        scheduleRender();
        return true;
      }
      return true; // swallow other keys while approval card is focused
    }

    if (state.pendingLoopPause) {
      const lp = state.pendingLoopPause;
      if (ev.name === "left" || (ev.name === "char" && ev.char === "h")) {
        lp.selectedOption = ((lp.selectedOption + 2) % 3) as 0 | 1 | 2;
        scheduleRender();
        return true;
      }
      if (ev.name === "right" || (ev.name === "char" && ev.char === "l")) {
        lp.selectedOption = ((lp.selectedOption + 1) % 3) as 0 | 1 | 2;
        scheduleRender();
        return true;
      }
      if (ev.name === "char" && ev.char === "1") {
        await resolveLoopPause(client, state, "reset_fresh");
        scheduleRender();
        return true;
      }
      if (ev.name === "char" && ev.char === "2") {
        await resolveLoopPause(client, state, "escalate");
        scheduleRender();
        return true;
      }
      if (ev.name === "char" && ev.char === "3") {
        await resolveLoopPause(client, state, "stop");
        scheduleRender();
        return true;
      }
      if (ev.name === "enter") {
        const actions: Array<"reset_fresh" | "escalate" | "stop"> = [
          "reset_fresh",
          "escalate",
          "stop",
        ];
        await resolveLoopPause(client, state, actions[lp.selectedOption]!);
        scheduleRender();
        return true;
      }
      return true;
    }

    return false;
  };

  const handleSubmitPrompt = async (): Promise<void> => {
    const rawInput = state.composer.text.trim();
    const isShell = state.composer.shellMode || rawInput.startsWith("!");
    const raw =
      !state.composer.shellMode && rawInput.startsWith("!")
        ? rawInput.slice(1).trim()
        : rawInput;
    const hasPendingImages = state.composer.attachedImages.length > 0;
    if (!raw && !hasPendingImages) return;

    // Record in history
    if (raw) {
      state.composer.history.push(isShell ? `!${raw}` : raw);
      if (state.composer.history.length > 100) {
        state.composer.history = state.composer.history.slice(-100);
      }
    }
    state.composer.historyIndex = -1;
    state.composer.draftBeforeHistory = "";
    state.composer.text = "";
    state.composer.cursor = 0;
    state.composer.shellMode = false;
    state.popover = null;

    if (isShell) {
      if (!raw) return;
      state.screen = "session";
      state.stickyBottom = true;
      pushSystemEntry(state, `$ ${raw}`, "info");
      scheduleRender();
      runInlineShellCommand(raw, state.cwd).then(({ ok, output, blocked, blockedReason }) => {
        if (blocked) {
          pushToast(state, blockedReason ?? output, "error", { title: "Security Layer 2" });
        }
        const clipped = output.trim().split("\n").slice(0, 24).join("\n");
        pushSystemEntry(state, clipped || (ok ? "(no output)" : "(command failed)"), ok ? "success" : "error");
        scheduleRender();
      });
      return;
    }

    const slash = raw ? parseSlashCommand(raw) : null;
    if (slash) {
      await handleSlashCommandInTui(slash, client, state, runAction);
      scheduleRender();
      return;
    }

    if (state.turnInFlight) {
      pushToast(state, "A turn is already running (press Esc to stop)", "warning");
      scheduleRender();
      return;
    }

    const pendingImages = [...state.composer.attachedImages];
    state.composer.attachedImages = [];

    const { agent: mentionedAgent, remainingText } = extractLeadingAgentMention(raw, state.agents);
    const mentions = extractFileMentions(remainingText, state.cwd);
    const seenImgPaths = new Set<string>();
    const combinedImages: string[] = [];
    for (const imgPath of [...pendingImages, ...mentions.attachedImages]) {
      const resolved = path.resolve(state.cwd, imgPath);
      if (!seenImgPaths.has(resolved)) {
        seenImgPaths.add(resolved);
        combinedImages.push(imgPath);
      }
    }
    const effectiveText =
      mentions.cleanedText || (combinedImages.length > 0 ? "Analyze the attached screenshot(s)." : "");

    const activeModel = state.models.find((m) => m.id === state.session.modelId);
    const displayUserText = mentionedAgent
      ? `@${mentionedAgent.id} ${effectiveText}`
      : effectiveText;
    state.screen = "session";
    state.stickyBottom = true;
    state.entries.push({
      kind: "user",
      id: randomUUID(),
      text: displayUserText,
      attachedFiles: mentions.attachedFiles,
      attachedImages: combinedImages.length > 0 ? combinedImages : undefined,
      missingFiles: mentions.missingFiles,
      mode: state.session.mode,
      isCloud: activeModel?.tier === "cloud",
      createdAt: new Date().toISOString(),
    });
    if (state.session.title === "New Session" || !state.session.title) {
      state.session.title = displayUserText.slice(0, 64);
    }
    if (mentions.missingFiles.length > 0) {
      pushToast(state, `Missing file(s): ${mentions.missingFiles.join(", ")}`, "warning");
    }

    state.turnInFlight = true;
    scheduleRender();

    // Send asynchronously so UI stays 100% responsive for approvals, scrolling, Esc abort
    const targetSessionId = state.session.id;
    void client
      .request({
        method: "chat.send",
        params: {
          sessionId: targetSessionId,
          text: effectiveText,
          attachedFiles: mentions.attachedFiles.length > 0 ? mentions.attachedFiles : undefined,
          attachedImages: combinedImages.length > 0 ? combinedImages : undefined,
          autoApprove: state.autoApproveSession,
          agentId: mentionedAgent?.id,
        },
      })
      .then(async () => {
        if (state.session.id !== targetSessionId) return;
        state.turnInFlight = false;
        await refreshSessionSnapshot(client, state);
        scheduleRender();
      })
      .catch((err) => {
        if (state.session.id !== targetSessionId) return;
        state.turnInFlight = false;
        const msg = errorMessage(err);
        pushSystemEntry(state, `Request failed: ${msg}`, "error");
        pushToast(state, msg, "error", { title: "Request Failed" });
        scheduleRender();
      });
  };

  const handleComposerKey = async (ev: KeyEvent): Promise<void> => {
    // 1. Popover navigation takes precedence
    if (state.popover) {
      const pop = state.popover;
      if (ev.name === "up") {
        pop.selectedIndex = (pop.selectedIndex - 1 + pop.items.length) % pop.items.length;
        scheduleRender();
        return;
      }
      if (ev.name === "down") {
        pop.selectedIndex = (pop.selectedIndex + 1) % pop.items.length;
        scheduleRender();
        return;
      }
      if (ev.name === "tab") {
        applyPopoverSelection(state);
        scheduleRender();
        return;
      }
      if (ev.name === "enter" && !ev.shift && !ev.alt) {
        const picked = applyPopoverSelection(state);
        if (picked && pop.kind === "command") {
          state.composer.text = state.composer.text.trimEnd();
          state.composer.cursor = state.composer.text.length;
          await handleSubmitPrompt();
          return;
        }
        scheduleRender();
        return;
      }
    }

    // 2. Newline shortcuts (Shift+Enter, Alt+Enter, Ctrl+J)
    if (
      (ev.name === "enter" && (ev.shift || ev.alt)) ||
      (ev.ctrl && ev.name === "char" && ev.char === "j")
    ) {
      composerInsertText(state, "\n");
      scheduleRender();
      return;
    }

    // 3. Submit
    if (ev.name === "enter") {
      await handleSubmitPrompt();
      return;
    }

    // 4. Cursor & editing
    const c = state.composer;
    if (ev.name === "left") {
      c.cursor = Math.max(0, c.cursor - 1);
      updatePopoverFromComposer(state);
      scheduleRender();
      return;
    }
    if (ev.name === "right") {
      c.cursor = Math.min(c.text.length, c.cursor + 1);
      updatePopoverFromComposer(state);
      scheduleRender();
      return;
    }
    if (ev.name === "home" || (ev.ctrl && ev.name === "char" && ev.char === "a")) {
      const lineStart = c.cursor === 0 ? -1 : c.text.lastIndexOf("\n", c.cursor - 1);
      c.cursor = lineStart === -1 ? 0 : lineStart + 1;
      updatePopoverFromComposer(state);
      scheduleRender();
      return;
    }
    if (ev.name === "end" || (ev.ctrl && ev.name === "char" && ev.char === "e")) {
      const lineEnd = c.text.indexOf("\n", c.cursor);
      c.cursor = lineEnd === -1 ? c.text.length : lineEnd;
      updatePopoverFromComposer(state);
      scheduleRender();
      return;
    }
    if (ev.name === "backspace" && ev.alt) {
      composerDeleteWordBack(state);
      scheduleRender();
      return;
    }
    if (ev.name === "backspace") {
      const removedImg = composerBackspace(state);
      if (removedImg) {
        pushToast(
          state,
          `Removed ${formatImageLabel(removedImg, state.composer.attachedImages.length)}`,
          "info",
          { durationMs: 1800 }
        );
      }
      scheduleRender();
      return;
    }
    if (ev.name === "delete") {
      composerDelete(state);
      scheduleRender();
      return;
    }
    if (ev.ctrl && ev.name === "char" && ev.char === "w") {
      composerDeleteWordBack(state);
      scheduleRender();
      return;
    }
    if (ev.ctrl && ev.name === "char" && ev.char === "u") {
      c.text = c.text.slice(c.cursor);
      c.cursor = 0;
      updatePopoverFromComposer(state);
      scheduleRender();
      return;
    }
    if (ev.ctrl && ev.name === "char" && ev.char === "k") {
      c.text = c.text.slice(0, c.cursor);
      updatePopoverFromComposer(state);
      scheduleRender();
      return;
    }

    // 5. Multiline navigation & History Up/Down
    const applyHistoryEntry = (entryText: string) => {
      if (entryText.startsWith("!")) {
        c.shellMode = true;
        c.text = entryText.slice(1);
      } else {
        c.shellMode = false;
        c.text = entryText;
      }
      c.cursor = c.text.length;
      updatePopoverFromComposer(state);
      scheduleRender();
    };

    if (ev.name === "up") {
      if (c.text.includes("\n")) {
        const curLineStart = c.cursor === 0 ? -1 : c.text.lastIndexOf("\n", c.cursor - 1);
        if (curLineStart !== -1) {
          const col = c.cursor - (curLineStart + 1);
          const prevLineStart = curLineStart <= 0 ? -1 : c.text.lastIndexOf("\n", curLineStart - 1);
          const prevLineLen = curLineStart - (prevLineStart + 1);
          c.cursor = prevLineStart + 1 + Math.min(col, prevLineLen);
          updatePopoverFromComposer(state);
          scheduleRender();
          return;
        }
      }
      if (c.history.length > 0) {
        if (c.historyIndex === -1) {
          c.draftBeforeHistory = c.shellMode ? `!${c.text}` : c.text;
          c.historyIndex = c.history.length - 1;
        } else if (c.historyIndex > 0) {
          c.historyIndex--;
        }
        applyHistoryEntry(c.history[c.historyIndex] ?? "");
      }
      return;
    }
    if (ev.name === "down") {
      if (c.text.includes("\n")) {
        const curLineEnd = c.text.indexOf("\n", c.cursor);
        if (curLineEnd !== -1) {
          const curLineStart = c.cursor === 0 ? -1 : c.text.lastIndexOf("\n", c.cursor - 1);
          const col = c.cursor - (curLineStart + 1);
          const nextLineStart = curLineEnd + 1;
          const nextLineEnd = c.text.indexOf("\n", nextLineStart);
          const nextLineLen = (nextLineEnd === -1 ? c.text.length : nextLineEnd) - nextLineStart;
          c.cursor = nextLineStart + Math.min(col, nextLineLen);
          updatePopoverFromComposer(state);
          scheduleRender();
          return;
        }
      }
      if (c.historyIndex !== -1) {
        if (c.historyIndex < c.history.length - 1) {
          c.historyIndex++;
          applyHistoryEntry(c.history[c.historyIndex] ?? "");
        } else {
          c.historyIndex = -1;
          applyHistoryEntry(c.draftBeforeHistory);
        }
      }
      return;
    }

    // 6. Regular characters
    if (ev.name === "space") {
      composerInsertText(state, " ");
      scheduleRender();
      return;
    }
    if (ev.name === "char" && ev.char && !ev.ctrl && !ev.alt) {
      composerInsertText(state, ev.char);
      scheduleRender();
    }
  };

  const handleMouse = (ev: MouseEvent) => {
    if (state.modal) {
      const modalBoxes = getModalHitboxes();
      if (ev.action === "press" && ev.button === 0 && modalBoxes) {
        const { frame, escButton } = modalBoxes;
        const hitEsc =
          ev.x >= escButton.x &&
          ev.x < escButton.x + escButton.width &&
          ev.y >= escButton.y &&
          ev.y < escButton.y + escButton.height;
        const outsideFrame =
          ev.x < frame.x ||
          ev.x >= frame.x + frame.width ||
          ev.y < frame.y ||
          ev.y >= frame.y + frame.height;
        if (hitEsc || outsideFrame) {
          closeModal(state);
          scheduleRender();
          return;
        }
      }
      if (ev.action === "wheel_up" || ev.action === "wheel_down") {
        if (state.modal.kind === "help") {
          const delta = ev.action === "wheel_up" ? -3 : 3;
          state.modal.scrollOffset = Math.max(0, Math.min(state.modal.scrollOffset + delta, 500));
          scheduleRender();
        } else {
          const items = getFilteredModalItems(state);
          if (items.length > 0) {
            const step = ev.action === "wheel_up" ? -1 : 1;
            state.modal.selectedIndex =
              (state.modal.selectedIndex + step + items.length) % items.length;
            state.modal.confirmDeleteId = undefined;
            if (state.modal.kind === "theme_picker") {
              state.modal.previewThemeName = items[state.modal.selectedIndex]?.id;
            }
            scheduleRender();
          }
        }
      }
      return;
    }
    if (ev.action === "press" && ev.button === 0) {
      if (state.popover) {
        const popBoxes = getPopoverHitboxes();
        if (popBoxes?.escHint) {
          const esc = popBoxes.escHint;
          if (
            ev.x >= esc.x &&
            ev.x < esc.x + esc.width &&
            ev.y >= esc.y &&
            ev.y < esc.y + esc.height
          ) {
            state.popover = null;
            scheduleRender();
            return;
          }
        }
      }
      const jumpBox = getJumpToBottomHitbox();
      if (
        jumpBox &&
        ev.x >= jumpBox.x &&
        ev.x < jumpBox.x + jumpBox.width &&
        ev.y >= jumpBox.y &&
        ev.y < jumpBox.y + jumpBox.height
      ) {
        void runAction("scroll_bottom");
        return;
      }
      for (const box of getSidebarToggleHitboxes()) {
        if (
          ev.x >= box.x &&
          ev.x < box.x + box.width &&
          ev.y >= box.y &&
          ev.y < box.y + box.height
        ) {
          void runAction("toggle_sidebar");
          return;
        }
      }
      const hitboxes = getComposerImageHitboxes();
      for (const box of hitboxes) {
        if (ev.y === box.y && ev.x >= box.x && ev.x < box.x + box.width) {
          const removed = state.composer.attachedImages.splice(box.index, 1)[0];
          if (removed) {
            pushToast(state, `Removed ${formatImageLabel(removed, box.index)}`, "info", {
              durationMs: 1800,
            });
            scheduleRender();
          }
          return;
        }
      }
    }
    if (ev.action === "wheel_up") {
      state.stickyBottom = false;
      state.scrollOffset = Math.max(0, state.scrollOffset - 3);
      scheduleRender();
    } else if (ev.action === "wheel_down") {
      const maxScroll = Math.max(0, state.totalTranscriptLines - state.viewportTranscriptHeight);
      state.scrollOffset = Math.min(maxScroll, state.scrollOffset + 3);
      if (state.scrollOffset >= maxScroll) state.stickyBottom = true;
      scheduleRender();
    }
  };

  const handleInputEvent = async (ev: InputEvent): Promise<void> => {
    if (ev.type === "paste") {
      const normalized = ev.text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      if (state.modal) {
        if (!isSearchableModal(state.modal.kind)) {
          return;
        }
        state.modal.query += normalized.replace(/\n/g, " ");
        state.modal.selectedIndex = 0;
        state.modal.confirmDeleteId = undefined;
        if (state.modal.kind === "theme_picker") {
          const filtered = getFilteredModalItems(state);
          state.modal.previewThemeName = filtered[0]?.id ?? state.config.theme;
        }
      } else if (state.pendingApproval || state.pendingLoopPause) {
        return;
      } else if (normalized.trim().length === 0) {
        // macOS terminals send an empty bracketed paste (\x1b[200~\x1b[201~) when Cmd+V is pressed with an image in the clipboard!
        const res = captureClipboardImage();
        if (res.ok && res.path) {
          if (!state.composer.attachedImages.includes(res.path)) {
            state.composer.attachedImages.push(res.path);
          }
          const idx = state.composer.attachedImages.indexOf(res.path);
          pushToast(
            state,
            `Attached ${formatImageLabel(res.path, Math.max(0, idx))} (Backspace or click × to remove)`,
            "success"
          );
        }
      } else {
        const candidate = unescapeShellPath(normalized.trim());
        if (candidate && isImagePath(candidate) && fs.existsSync(candidate)) {
          if (!state.composer.attachedImages.includes(candidate)) {
            state.composer.attachedImages.push(candidate);
          }
          pushToast(state, `Attached screenshot: ${path.basename(candidate)}`, "success");
        } else {
          composerInsertText(state, normalized);
        }
      }
      scheduleRender();
      return;
    }

    if (ev.type === "mouse") {
      handleMouse(ev);
      return;
    }

    // KeyEvent
    const resolved = resolveKeyAction(ev, {
      leaderPending: state.leaderPending,
      hasModal: state.modal !== null,
      hasPopover: state.popover !== null,
      hasPendingCard: state.pendingApproval !== null || state.pendingLoopPause !== null,
      composerEmpty: state.composer.text.length === 0,
      turnInFlight: state.turnInFlight,
    });

    if (resolved.cancelLeader) {
      cancelLeader();
    }
    if (resolved.startLeader) {
      startLeader();
      return;
    }
    if (resolved.action) {
      await runAction(resolved.action);
      return;
    }
    if (resolved.consumed) {
      return;
    }

    if (state.modal) {
      await handleModalKey(ev);
      return;
    }

    if (await handlePendingCardKey(ev)) {
      return;
    }

    await handleComposerKey(ev);
  };

  let inputQueue: Promise<void> = Promise.resolve();
  const isImmediateControlKey = (ev: InputEvent): boolean => {
    if (ev.type !== "key") return false;
    if (ev.name === "escape") return true;
    const ch = ev.char?.toLowerCase();
    if (ev.ctrl && !ev.alt && ch === "c") return true;
    if (state.leaderPending && !ev.ctrl && !ev.alt && ch === "q") return true;
    return false;
  };
  const onStdinData = (chunk: Buffer) => {
    const events = parser.feed(chunk);
    for (const ev of events) {
      if (isImmediateControlKey(ev)) {
        void handleInputEvent(ev).catch((err) => {
          pushToast(state, errorMessage(err), "error", { title: "Input Error" });
          scheduleRender();
        });
        continue;
      }
      inputQueue = inputQueue
        .then(() => handleInputEvent(ev))
        .catch((err) => {
          pushToast(state, errorMessage(err), "error", { title: "Input Error" });
          scheduleRender();
        });
    }
  };

  const onResize = () => {
    prevBuffer = null; // Force full repaint on terminal resize
    scheduleRender();
  };

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearLeaderTimer();
    if (renderTimer) clearTimeout(renderTimer);
    clearInterval(tickTimer);
    clearInterval(healthTimer);
    clearInterval(vitalsTimer);
    process.stdin.off("data", onStdinData);
    process.stdout.off("resize", onResize);
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore
      }
    }
    process.stdin.pause();
    if (typeof (process.stdin as { unref?: () => void }).unref === "function") {
      (process.stdin as { unref: () => void }).unref();
    }
    process.stdout.write(EXIT_TUI_SEQ);
    unsubscribe();
    if (state.turnInFlight) {
      void client
        .request({
          method: "chat.abort",
          params: { sessionId: state.session.id },
        })
        .catch(() => {
          // Best effort on exit
        });
    }
    await Promise.race([
      client.close().catch(() => {
        // Ignore close errors on exit
      }),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 400);
        t.unref?.();
      }),
    ]);
  };

  const onSignalExit = () => {
    requestExit();
  };
  process.on("SIGTERM", onSignalExit);
  process.on("SIGINT", onSignalExit);

  try {
    process.stdout.write(ENTER_TUI_SEQ);
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();
    process.stdin.on("data", onStdinData);
    process.stdout.on("resize", onResize);

    // Initial paint immediately
    paint();

    await exitPromise;
  } finally {
    process.off("SIGTERM", onSignalExit);
    process.off("SIGINT", onSignalExit);
    await cleanup();
  }
}

/* ─────────────────────────── Helpers & RPC Wrappers ─────────────────────────── */

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function fetchModels(client: LocalCodeClient): Promise<ModelConfig[]> {
  try {
    const res = await client.request<ModelConfig[] | { models: ModelConfig[] }>({
      method: "models.list",
    });
    return Array.isArray(res) ? res : (res?.models ?? []);
  } catch {
    return [];
  }
}

async function fetchAgents(client: LocalCodeClient): Promise<AgentProfile[]> {
  try {
    const res = await client.request<AgentProfile[] | { agents: AgentProfile[] }>({
      method: "agents.list",
    });
    const list = Array.isArray(res) ? res : (res?.agents ?? []);
    return list.length > 0 ? list : [...DEFAULT_AGENTS];
  } catch {
    return [...DEFAULT_AGENTS];
  }
}

async function fetchSessionsList(
  client: LocalCodeClient,
  cwd: string
): Promise<SessionSummary[]> {
  try {
    const res = await client.request<SessionSummary[] | { sessions: SessionSummary[] }>({
      method: "sessions.list",
      params: { cwd },
    });
    return Array.isArray(res) ? res : (res?.sessions ?? []);
  } catch {
    return [];
  }
}

async function fetchOllamaHealth(client: LocalCodeClient): Promise<OllamaHealth | undefined> {
  try {
    return await client.request<OllamaHealth>({ method: "health.ollama" });
  } catch {
    return undefined;
  }
}

async function fetchSecurityStatus(
  client: LocalCodeClient
): Promise<SecurityStatusSnapshot | undefined> {
  try {
    return await client.request<SecurityStatusSnapshot>({ method: "security.status" });
  } catch {
    return undefined;
  }
}

async function fetchSystemRecommendation(
  client: LocalCodeClient
): Promise<SystemRecommendationReport | undefined> {
  try {
    return await client.request<SystemRecommendationReport>({ method: "system.recommend" });
  } catch {
    return undefined;
  }
}

async function fetchPlan(
  client: LocalCodeClient,
  cwd: string,
  planPath?: string
): Promise<{ tasks: PlanTask[]; path: string }> {
  try {
    const res = await client.request<PlanTask[] | { tasks: PlanTask[]; path?: string }>({
      method: "plan.read",
      params: { cwd, path: planPath },
    });
    if (Array.isArray(res)) {
      return { tasks: res, path: planPath ?? "PLAN.md" };
    }
    return { tasks: res?.tasks ?? [], path: res?.path ?? planPath ?? "PLAN.md" };
  } catch {
    return { tasks: [], path: planPath ?? "PLAN.md" };
  }
}

async function fetchWorkspaceFiles(client: LocalCodeClient, cwd: string): Promise<string[]> {
  try {
    const res = await client.request<string[] | { files: string[] }>({
      method: "files.list",
      params: { cwd },
    });
    return Array.isArray(res) ? res : (res?.files ?? []);
  } catch {
    return [];
  }
}

async function refreshSessionSnapshot(client: LocalCodeClient, state: TuiState): Promise<void> {
  const targetId = state.session.id;
  try {
    const refreshed = await client.request<SessionState>({
      method: "sessions.get",
      params: { sessionId: targetId },
    });
    if (state.session.id !== targetId) return;
    if (state.ollamaHealth && !refreshed.metrics.ollamaHealth) {
      refreshed.metrics = { ...refreshed.metrics, ollamaHealth: state.ollamaHealth };
    }
    state.session = refreshed;
  } catch {
    // Ignore transient refresh failure
  }
}

async function switchAgent(
  client: LocalCodeClient,
  state: TuiState,
  agentId: string,
  syncAgentModel = true
): Promise<void> {
  try {
    const updated = await client.request<SessionState>({
      method: "sessions.configure",
      params: { sessionId: state.session.id, agentId, syncAgentModel },
    });
    if (state.ollamaHealth && !updated.metrics.ollamaHealth) {
      updated.metrics = { ...updated.metrics, ollamaHealth: state.ollamaHealth };
    }
    state.session = updated;
    recordRecentModel(state, updated.modelId);
    const agent = state.agents.find((a) => a.id === (updated.agentId ?? agentId));
    const agentLabel = agent?.name ?? updated.agentId ?? agentId;
    const modelLabel = state.models.find((m) => m.id === updated.modelId)?.label ?? updated.modelId;
    pushToast(state, `Switched agent to ${agentLabel} (${modelLabel})`, "success");
  } catch (err) {
    pushToast(state, errorMessage(err), "error");
  }
}

async function switchModel(
  client: LocalCodeClient,
  state: TuiState,
  modelId: string
): Promise<void> {
  try {
    const updated = await client.request<SessionState>({
      method: "sessions.configure",
      params: { sessionId: state.session.id, modelId },
    });
    if (state.ollamaHealth && !updated.metrics.ollamaHealth) {
      updated.metrics = { ...updated.metrics, ollamaHealth: state.ollamaHealth };
    }
    state.session = updated;
    recordRecentModel(state, updated.modelId);
    const label = state.models.find((m) => m.id === updated.modelId)?.label ?? updated.modelId;
    pushToast(state, `Switched to ${label} [${updated.mode.toUpperCase()}]`, "success");
  } catch (err) {
    pushToast(state, errorMessage(err), "error");
  }
}

async function resumeSession(
  client: LocalCodeClient,
  state: TuiState,
  sessionId: string
): Promise<void> {
  try {
    const loaded = await client.request<SessionState>({
      method: "sessions.get",
      params: { sessionId },
    });
    if (state.ollamaHealth && !loaded.metrics.ollamaHealth) {
      loaded.metrics = { ...loaded.metrics, ollamaHealth: state.ollamaHealth };
    }
    state.session = loaded;
    state.turnInFlight = false;
    state.entries = hydrateTranscriptFromSession(loaded, state.models);
    state.changedFileStats = {};
    state.pendingApproval = null;
    state.pendingLoopPause = null;
    state.screen = state.entries.length > 0 ? "session" : "home";
    state.stickyBottom = true;
    pushToast(state, `Resumed "${loaded.title}"`, "success");
  } catch (err) {
    pushToast(state, errorMessage(err), "error");
  }
}

async function performUndo(
  client: LocalCodeClient,
  state: TuiState,
  checkpointId?: string
): Promise<void> {
  try {
    await client.request({
      method: "checkpoint.undo",
      params: { sessionId: state.session.id, checkpointId },
    });
    await refreshSessionSnapshot(client, state);
    pushToast(
      state,
      checkpointId ? `Reverted to ${checkpointId}` : "Reverted last checkpoint",
      "success"
    );
  } catch (err) {
    pushToast(state, errorMessage(err), "error");
  }
}

async function resolveApproval(
  client: LocalCodeClient,
  state: TuiState,
  approved: boolean,
  enableAuto: boolean
): Promise<void> {
  const pending = state.pendingApproval;
  if (!pending) return;
  state.pendingApproval = null;
  if (enableAuto) {
    state.autoApproveSession = true;
    pushToast(state, "Auto-approve enabled for this session", "warning");
  }
  try {
    await client.request({
      method: "tool.approve",
      params: {
        sessionId: state.session.id,
        approvalId: pending.approvalId,
        approved,
      },
    });
  } catch (err) {
    pushToast(state, errorMessage(err), "error");
  }
}

async function resolveLoopPause(
  client: LocalCodeClient,
  state: TuiState,
  action: "reset_fresh" | "escalate" | "stop"
): Promise<void> {
  const pending = state.pendingLoopPause;
  if (!pending) return;
  state.pendingLoopPause = null;
  const escalateModelId =
    pending.payload.suggestedEscalationModelId ?? "9router/auto-coding";
  try {
    await client.request({
      method: "loop.resolve",
      params: {
        sessionId: state.session.id,
        action,
        escalateModelId: action === "escalate" ? escalateModelId : undefined,
      },
    });
    if (action === "reset_fresh") {
      pushToast(state, "Session reset fresh", "warning");
    } else if (action === "escalate") {
      pushToast(state, `Escalated to ${escalateModelId}`, "success");
    } else {
      pushToast(state, "Stopped loop", "info");
    }
  } catch (err) {
    pushToast(state, errorMessage(err), "error");
  }
}

export async function handleSlashCommandInTui(
  cmd: NonNullable<ReturnType<typeof parseSlashCommand>>,
  client: LocalCodeClient,
  state: TuiState,
  runAction: (action: TuiAction) => Promise<void>
): Promise<void> {
  if (!cmd.known) {
    pushToast(state, `Unknown command: /${cmd.command} (try /help)`, "warning");
    return;
  }

  switch (cmd.command) {
    case "exit":
      await runAction("exit");
      return;
    case "help":
      await runAction("help_view");
      return;
    case "new":
      await runAction("new_session");
      return;
    case "sessions":
      await runAction("session_list");
      return;
    case "status":
    case "security":
      await runAction("status_view");
      return;
    case "details":
      await runAction("toggle_details");
      return;
    case "thinking": {
      const arg = cmd.args[0]?.toLowerCase();
      if (!arg) {
        await runAction("toggle_thinking");
      } else if (arg === "on" || arg === "show" || arg === "add" || arg === "true") {
        state.config.showThinking = true;
        saveTuiConfig(state.config);
        pushToast(state, "Reasoning blocks visible (ctrl+t to hide)", "info");
      } else if (arg === "off" || arg === "hide" || arg === "remove" || arg === "false") {
        state.config.showThinking = false;
        saveTuiConfig(state.config);
        pushToast(state, "Reasoning blocks hidden (ctrl+t to show)", "info");
      } else {
        pushToast(state, `Unknown /thinking argument "${cmd.args[0]}". Usage: /thinking [on|off]`, "warning");
      }
      return;
    }
    case "sidebar":
      await runAction("toggle_sidebar");
      return;
    case "clear":
      await runAction("clear_session");
      return;
    case "checkpoints":
      await runAction("timeline");
      return;
    case "paste":
      await runAction("paste_screenshot");
      return;
    case "recommend":
      await runAction("recommend_models");
      return;
    case "themes": {
      const target = cmd.args[0];
      if (target) {
        const lower = target.toLowerCase();
        const matched = THEMES.find(
          (t) => t.name.toLowerCase() === lower || t.label.toLowerCase() === lower
        );
        if (!matched) {
          pushToast(
            state,
            `Unknown theme "${target}". Valid: ${THEMES.map((t) => t.name).join(", ")}`,
            "warning"
          );
          return;
        }
        state.config.theme = matched.name;
        saveTuiConfig(state.config);
        pushToast(state, `Theme set to ${matched.label}`, "success");
      } else {
        await runAction("theme_list");
      }
      return;
    }
    case "diff": {
      const style = cmd.args[0]?.toLowerCase();
      if (!style) {
        await runAction("toggle_diff_style");
      } else if (style === "auto" || style === "unified" || style === "split") {
        state.config.diffStyle = style;
        saveTuiConfig(state.config);
        pushToast(state, `Diff layout: ${style}`, "info");
      } else {
        pushToast(state, `Unknown /diff layout "${cmd.args[0]}". Usage: /diff [auto|unified|split]`, "warning");
      }
      return;
    }
    case "agents": {
      const target = cmd.args[0];
      if (target) {
        const matched = state.agents.find(
          (a) => a.id.toLowerCase() === target.toLowerCase()
        );
        if (!matched) {
          pushToast(
            state,
            `Unknown agent "${target}". Valid: ${state.agents.map((a) => a.id).join(", ")}`,
            "warning"
          );
          return;
        }
        await switchAgent(client, state, matched.id, true);
      } else {
        await runAction("agent_list");
      }
      return;
    }
    case "model": {
      const target = cmd.args[0];
      if (target) {
        await switchModel(client, state, target);
      } else {
        await runAction("model_list");
      }
      return;
    }
    case "mode": {
      const arg = cmd.args[0]?.toLowerCase();
      if (!arg) {
        await runAction("cycle_mode");
      } else if (arg === "lean" || arg === "full") {
        try {
          const updated = await client.request<SessionState>({
            method: "sessions.configure",
            params: { sessionId: state.session.id, mode: arg },
          });
          if (state.ollamaHealth && !updated.metrics.ollamaHealth) {
            updated.metrics = { ...updated.metrics, ollamaHealth: state.ollamaHealth };
          }
          state.session = updated;
          pushToast(state, `Switched mode to [${arg.toUpperCase()}]`, "info");
        } catch (err) {
          pushToast(state, errorMessage(err), "error");
        }
      } else {
        pushToast(state, `Unknown /mode "${cmd.args[0]}". Usage: /mode lean|full`, "warning");
      }
      return;
    }
    case "plan": {
      const planPath = cmd.args[0];
      const plan = await fetchPlan(client, state.cwd, planPath);
      state.planTasks = plan.tasks;
      state.planPath = plan.path;
      openModal(state, "plan_viewer");
      return;
    }
    case "undo":
      await performUndo(client, state, cmd.args[0]);
      return;
    case "escalate":
      await switchModel(client, state, cmd.args[0] ?? "9router/auto-coding");
      return;
  }
}

function runInlineShellCommand(
  command: string,
  cwd: string
): Promise<{ ok: boolean; output: string; blocked?: boolean; blockedReason?: string }> {
  const policy = classifyCommand(command);
  if (policy.level === "blocked") {
    const reason = policy.reason ?? "Blocked by Security Layer 2 Command Firewall";
    return Promise.resolve({
      ok: false,
      blocked: true,
      blockedReason: reason,
      output: `Security Layer 2 blocked command: ${reason}`,
    });
  }

  const { env } = sanitizeChildEnv(process.env);
  return new Promise((resolve) => {
    exec(
      command,
      { cwd, env, timeout: 30_000, maxBuffer: 256 * 1024 },
      (err, stdout, stderr) => {
        const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
        const rawOutput = combined || (err ? err.message : "");
        const redacted = redactSecrets(rawOutput).text;
        resolve({
          ok: !err,
          output: redacted,
        });
      }
    );
  });
}
