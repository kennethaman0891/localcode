import type { CommandPaletteEntry, KeyEvent, TuiAction } from "./types.js";

export const COMMAND_PALETTE_ENTRIES: readonly CommandPaletteEntry[] = [
  {
    id: "new_session",
    title: "New session",
    category: "Session",
    shortcut: "Ctrl+X N",
    description: "Start a fresh conversation session",
    action: "new_session",
  },
  {
    id: "session_list",
    title: "Switch session",
    category: "Session",
    shortcut: "Ctrl+X L",
    description: "Browse and resume previous sessions",
    action: "session_list",
  },
  {
    id: "timeline",
    title: "Session timeline",
    category: "Session",
    shortcut: "Ctrl+X G",
    description: "Jump to or fork from a checkpoint",
    action: "timeline",
  },
  {
    id: "undo",
    title: "Undo last turn",
    category: "Session",
    shortcut: "Ctrl+X U",
    description: "Revert workspace to previous checkpoint",
    action: "undo",
  },
  {
    id: "clear_session",
    title: "Clear session",
    category: "Session",
    shortcut: "Ctrl+X C",
    description: "Clear transcript and reset context",
    action: "clear_session",
  },
  {
    id: "agent_list",
    title: "Switch Local Agent",
    category: "Model",
    shortcut: "Ctrl+X A",
    description: "Pick active local agent (primary & subagents)",
    action: "agent_list",
  },
  {
    id: "cycle_agent",
    title: "Cycle Primary Agent",
    category: "Model",
    shortcut: "Tab",
    description: "Cycle between primary local agents",
    action: "cycle_agent",
  },
  {
    id: "model_list",
    title: "Select model",
    category: "Model",
    shortcut: "Ctrl+X M",
    description: "Choose active local or cloud model",
    action: "model_list",
  },
  {
    id: "recommend_models",
    title: "Recommend Models for Hardware",
    category: "Model",
    shortcut: "Ctrl+X R",
    description: "Probe hardware and recommend optimal local & vision models",
    action: "recommend_models",
  },
  {
    id: "cycle_mode",
    title: "Cycle prompt mode",
    category: "Model",
    description: "Switch between lean and full prompt modes",
    action: "cycle_mode",
  },
  {
    id: "escalate",
    title: "Escalate model",
    category: "Model",
    shortcut: "Ctrl+X E",
    description: "Escalate to a larger or cloud model tier",
    action: "escalate",
  },
  {
    id: "plan_view",
    title: "View plan",
    category: "Tools",
    shortcut: "Ctrl+X P",
    description: "Inspect current task plan and progress",
    action: "plan_view",
  },
  {
    id: "paste_screenshot",
    title: "Attach Clipboard Screenshot",
    category: "Tools",
    shortcut: "Ctrl+X V",
    description: "Capture screenshot from clipboard and attach to prompt",
    action: "paste_screenshot",
  },
  {
    id: "toggle_auto_approve",
    title: "Toggle auto-approve",
    category: "Tools",
    description: "Auto-approve tool calls for this session",
    action: "toggle_auto_approve",
  },
  {
    id: "toggle_details",
    title: "Toggle tool details",
    category: "View",
    shortcut: "Ctrl+X D",
    description: "Expand or collapse tool call outputs",
    action: "toggle_details",
  },
  {
    id: "toggle_thinking",
    title: "Toggle thinking blocks",
    category: "View",
    shortcut: "Ctrl+T",
    description: "Show or hide model reasoning blocks",
    action: "toggle_thinking",
  },
  {
    id: "toggle_sidebar",
    title: "Toggle sidebar",
    category: "View",
    shortcut: "Ctrl+X B",
    description: "Show or hide the context sidebar",
    action: "toggle_sidebar",
  },
  {
    id: "toggle_diff_style",
    title: "Cycle diff style",
    category: "View",
    description: "Switch between auto, unified, and split diffs",
    action: "toggle_diff_style",
  },
  {
    id: "theme_list",
    title: "Select theme",
    category: "View",
    shortcut: "Ctrl+X T",
    description: "Preview and switch color themes",
    action: "theme_list",
  },
  {
    id: "status_view",
    title: "System status",
    category: "System",
    shortcut: "Ctrl+X S",
    description: "Inspect Ollama health, session metrics, and config",
    action: "status_view",
  },
  {
    id: "help_view",
    title: "Keyboard shortcuts & help",
    category: "System",
    shortcut: "Ctrl+X H",
    description: "Show keybinds and slash commands",
    action: "help_view",
  },
  {
    id: "exit",
    title: "Quit LocalCode",
    category: "System",
    shortcut: "Ctrl+X Q",
    description: "Exit the terminal interface",
    action: "exit",
  },
];

export const LEADER_CHORDS: Record<
  string,
  { action: TuiAction; label: string }
> = {
  a: { action: "agent_list", label: "agents" },
  n: { action: "new_session", label: "new" },
  l: { action: "session_list", label: "sessions" },
  m: { action: "model_list", label: "models" },
  r: { action: "recommend_models", label: "recommend" },
  v: { action: "paste_screenshot", label: "screenshot" },
  g: { action: "timeline", label: "timeline" },
  u: { action: "undo", label: "undo" },
  e: { action: "escalate", label: "escalate" },
  p: { action: "plan_view", label: "plan" },
  d: { action: "toggle_details", label: "details" },
  b: { action: "toggle_sidebar", label: "sidebar" },
  t: { action: "theme_list", label: "theme" },
  s: { action: "status_view", label: "status" },
  c: { action: "clear_session", label: "clear" },
  h: { action: "help_view", label: "help" },
  q: { action: "exit", label: "quit" },
};

export const LEADER_HINTS_LINE: string =
  "Ctrl+X › " +
  Object.entries(LEADER_CHORDS)
    .map(([key, entry]) => `${key}:${entry.label}`)
    .join("  ");

export interface KeyActionContext {
  leaderPending: boolean;
  hasModal: boolean;
  hasPopover: boolean;
  hasPendingCard: boolean;
  composerEmpty: boolean;
  turnInFlight: boolean;
}

export interface KeyActionResult {
  action?: TuiAction;
  startLeader?: boolean;
  cancelLeader?: boolean;
  consumed: boolean;
}

export function resolveKeyAction(
  ev: KeyEvent,
  ctx: KeyActionContext
): KeyActionResult {
  const ch = ev.char?.toLowerCase();

  // Ctrl+C always interrupts
  if (ev.ctrl && !ev.alt && ch === "c") {
    return ctx.leaderPending
      ? { action: "interrupt", cancelLeader: true, consumed: true }
      : { action: "interrupt", consumed: true };
  }

  // Leader chord mode
  if (ctx.leaderPending) {
    if (ev.name === "escape") {
      return { cancelLeader: true, consumed: true };
    }
    if (!ev.ctrl && !ev.alt && ch && Object.prototype.hasOwnProperty.call(LEADER_CHORDS, ch)) {
      return {
        action: LEADER_CHORDS[ch].action,
        cancelLeader: true,
        consumed: true,
      };
    }
    return { cancelLeader: true, consumed: true };
  }

  // Modal open: only Escape and Ctrl+P are intercepted globally
  if (ctx.hasModal) {
    if (ev.name === "escape") {
      return { action: "abort_or_close", consumed: true };
    }
    if (ev.ctrl && !ev.alt && ch === "p") {
      return { action: "abort_or_close", consumed: true };
    }
    return { consumed: false };
  }

  // Global shortcuts
  if (ev.ctrl && !ev.alt && ch === "p") {
    return { action: "command_palette", consumed: true };
  }

  if (ev.ctrl && !ev.alt && ch === "x") {
    return { startLeader: true, consumed: true };
  }

  if (ev.ctrl && !ev.alt && ch === "t") {
    return { action: "toggle_thinking", consumed: true };
  }

  // Direct screenshot / clipboard paste (Ctrl+V or Alt+V)
  if ((ev.ctrl || ev.alt) && ch === "v") {
    return { action: "paste_screenshot", consumed: true };
  }

  if (ev.name === "f2" && !ev.ctrl && !ev.alt) {
    return {
      action: ev.shift ? "cycle_recent_model_prev" : "cycle_recent_model",
      consumed: true,
    };
  }

  if (ev.name === "pageup") {
    return { action: "scroll_page_up", consumed: true };
  }

  if (ev.name === "pagedown") {
    return { action: "scroll_page_down", consumed: true };
  }

  if (ev.name === "end" && (ev.ctrl || ctx.composerEmpty)) {
    return { action: "scroll_bottom", consumed: true };
  }

  if (ev.ctrl && ev.name === "up") {
    return { action: "scroll_up", consumed: true };
  }

  if (ev.ctrl && ev.name === "down") {
    return { action: "scroll_down", consumed: true };
  }

  if (
    ev.name === "tab" &&
    !ev.ctrl &&
    !ev.alt &&
    !ctx.hasPopover &&
    !ctx.hasPendingCard
  ) {
    return { action: "cycle_agent", consumed: true };
  }

  if (ev.name === "escape") {
    return { action: "abort_or_close", consumed: true };
  }

  return { consumed: false };
}
