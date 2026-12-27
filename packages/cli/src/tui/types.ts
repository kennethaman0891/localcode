import type {
  AgentProfile,
  Checkpoint,
  LoopPausePayload,
  ModelConfig,
  OllamaHealth,
  PlanTask,
  PromptMode,
  ProposedDiff,
  SecurityStatusSnapshot,
  SessionMetrics,
  SessionState,
  SessionSummary,
  SystemRecommendationReport,
  ToolCallInfo,
} from "@localcode/core";

/** RGB triple or "none" for native terminal background transparency */
export type ColorValue = string | "none";

export interface ThemeTokens {
  name: string;
  label: string;
  isDark: boolean;
  // Surfaces
  background: ColorValue;
  backgroundPanel: ColorValue;
  backgroundElement: ColorValue;
  backgroundMenu: ColorValue;
  // Text
  text: ColorValue;
  textMuted: ColorValue;
  // Borders
  border: ColorValue;
  borderActive: ColorValue;
  borderSubtle: ColorValue;
  // Brand & Semantic
  primary: ColorValue;
  secondary: ColorValue;
  accent: ColorValue;
  success: ColorValue;
  warning: ColorValue;
  error: ColorValue;
  info: ColorValue;
  // Diffs
  diffAdded: ColorValue;
  diffAddedBg: ColorValue;
  diffRemoved: ColorValue;
  diffRemovedBg: ColorValue;
  diffLineNumber: ColorValue;
  // Markdown & Syntax
  markdownHeading: ColorValue;
  markdownCode: ColorValue;
  syntaxKeyword: ColorValue;
  syntaxString: ColorValue;
  syntaxComment: ColorValue;
  syntaxNumber: ColorValue;
  syntaxType: ColorValue;
}

export interface CellStyle {
  fg?: ColorValue;
  bg?: ColorValue;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

export interface StyledSpan {
  text: string;
  style?: CellStyle;
}

export interface StyledLine {
  spans: StyledSpan[];
  bg?: ColorValue;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type KeyName =
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pageup"
  | "pagedown"
  | "enter"
  | "tab"
  | "backspace"
  | "delete"
  | "escape"
  | "space"
  | "f1"
  | "f2"
  | "f3"
  | "f4"
  | "f5"
  | "f6"
  | "f7"
  | "f8"
  | "f9"
  | "f10"
  | "f11"
  | "f12"
  | "char";

export interface KeyEvent {
  type: "key";
  name: KeyName;
  char?: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  raw: string;
}

export interface PasteEvent {
  type: "paste";
  text: string;
}

export interface MouseEvent {
  type: "mouse";
  action: "press" | "release" | "wheel_up" | "wheel_down" | "move";
  button: number;
  x: number;
  y: number;
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
}

export type InputEvent = KeyEvent | PasteEvent | MouseEvent;

export type TuiAction =
  | "command_palette"
  | "new_session"
  | "session_list"
  | "agent_list"
  | "model_list"
  | "paste_screenshot"
  | "recommend_models"
  | "timeline"
  | "undo"
  | "escalate"
  | "plan_view"
  | "toggle_details"
  | "toggle_thinking"
  | "toggle_sidebar"
  | "toggle_diff_style"
  | "toggle_auto_approve"
  | "theme_list"
  | "status_view"
  | "clear_session"
  | "help_view"
  | "cycle_agent"
  | "cycle_mode"
  | "cycle_recent_model"
  | "cycle_recent_model_prev"
  | "scroll_up"
  | "scroll_down"
  | "scroll_page_up"
  | "scroll_page_down"
  | "scroll_bottom"
  | "abort_or_close"
  | "interrupt"
  | "exit";

export type ModalKind =
  | "command_palette"
  | "agent_picker"
  | "model_picker"
  | "recommender"
  | "session_list"
  | "timeline"
  | "plan_viewer"
  | "theme_picker"
  | "status"
  | "help";

export interface ModalState {
  kind: ModalKind;
  query: string;
  selectedIndex: number;
  scrollOffset: number;
  confirmDeleteId?: string;
  previewThemeName?: string;
}

export type ToastVariant = "info" | "success" | "warning" | "error";

export interface ToastItem {
  id: string;
  message: string;
  title?: string;
  variant: ToastVariant;
  createdAt: number;
  durationMs: number;
}

export interface PopoverItem {
  id: string;
  label: string;
  description?: string;
  shortcut?: string;
  value: string;
}

export interface PopoverState {
  kind: "command" | "file";
  triggerStart: number; // character index of '/' or '@' in composer text
  query: string;
  items: PopoverItem[];
  selectedIndex: number;
}

export interface ComposerState {
  text: string;
  cursor: number; // character offset in `text`
  history: string[];
  historyIndex: number; // -1 when editing fresh input
  draftBeforeHistory: string;
  shellMode: boolean; // true when leading '!' mode active
  attachedImages: string[];
}

export interface ToolRecord {
  id: string;
  name: ToolCallInfo["name"];
  args: Record<string, unknown>;
  status: "running" | "done" | "error";
  output?: string;
  durationMs?: number;
  diff?: ProposedDiff;
  startedAt: number;
}

export interface PendingApproval {
  approvalId: string;
  tool: ToolCallInfo;
  diff?: ProposedDiff;
  selectedOption: 0 | 1 | 2; // 0 = Allow once, 1 = Always allow session, 2 = Reject
}

export interface PendingLoopPause {
  payload: LoopPausePayload;
  selectedOption: 0 | 1 | 2; // 0 = Reset Fresh, 1 = Escalate, 2 = Stop
}

export interface TranscriptUserEntry {
  kind: "user";
  id: string;
  text: string;
  attachedFiles: string[];
  attachedImages?: string[];
  missingFiles: string[];
  mode: PromptMode;
  isCloud: boolean;
  createdAt: string;
}

export interface TranscriptAssistantEntry {
  kind: "assistant";
  id: string;
  turnId: string;
  content: string;
  tools: ToolRecord[];
  modelId: string;
  modelLabel: string;
  mode: PromptMode;
  isCloud: boolean;
  streaming: boolean;
  durationMs?: number;
  tokensPerSec?: number;
  createdAt: string;
}

export interface TranscriptSystemEntry {
  kind: "system";
  id: string;
  text: string;
  variant: "info" | "warning" | "error" | "success";
  createdAt: string;
}

export type TranscriptEntry =
  | TranscriptUserEntry
  | TranscriptAssistantEntry
  | TranscriptSystemEntry;

export interface FileChangeStat {
  path: string;
  added: number;
  removed: number;
}

export interface SystemVitals {
  cpuUsagePct: number;
  gpuUsagePct: number | null;
  temperatureC: number | null;
  thermalState?: "Nominal" | "Warm" | "Hot" | "Critical";
  cpuHistory: number[];
  gpuHistory: number[];
  sampledAt: number;
}

export interface TuiConfig {
  theme: string;
  sidebar: "auto" | "hide";
  diffStyle: "auto" | "unified" | "split";
  showThinking: boolean;
  showDetails: boolean;
  favoriteModels: string[];
  recentModels: string[];
}

export interface TuiState {
  screen: "home" | "session";
  cwd: string;
  gitBranch?: string;
  connectUrl?: string;
  version: string;
  session: SessionState;
  sessionsList: SessionSummary[];
  agents: AgentProfile[];
  models: ModelConfig[];
  planTasks: PlanTask[];
  planPath: string;
  workspaceFiles: string[];
  changedFileStats: Record<string, FileChangeStat>;
  entries: TranscriptEntry[];
  pendingApproval: PendingApproval | null;
  pendingLoopPause: PendingLoopPause | null;
  autoApproveSession: boolean;
  turnInFlight: boolean;
  turnStartedAt?: number;
  spinnerFrame: number;
  // Scroll state
  scrollOffset: number; // lines from top
  stickyBottom: boolean;
  totalTranscriptLines: number;
  viewportTranscriptHeight: number;
  // Interactive UI
  composer: ComposerState;
  popover: PopoverState | null;
  modal: ModalState | null;
  toasts: ToastItem[];
  leaderPending: boolean;
  sidebarDrawerOpen: boolean; // used on < 120 cols when toggled
  tipIndex: number;
  ctrlCPressedAt: number;
  // User config / view toggles
  config: TuiConfig;
  // Derived metrics convenience
  ollamaHealth?: OllamaHealth;
  securityStatus?: SecurityStatusSnapshot;
  systemRecommendation?: SystemRecommendationReport;
  systemVitals?: SystemVitals;
}

export type ModeAccent = "lean" | "full" | "cloud" | "shell" | "info" | "warning";

export function getActiveModeAccent(
  mode: PromptMode,
  model?: ModelConfig,
  shellMode = false
): ModeAccent {
  if (shellMode) return "shell";
  if (model?.tier === "cloud") return "cloud";
  return mode === "full" ? "full" : "lean";
}

export interface CommandPaletteEntry {
  id: string;
  title: string;
  category: "Session" | "Model" | "View" | "Tools" | "System";
  shortcut?: string;
  description?: string;
  action: TuiAction;
}

export type CheckpointList = Checkpoint[];
export type MetricsSnapshot = SessionMetrics;
