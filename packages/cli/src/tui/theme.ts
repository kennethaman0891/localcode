import type { ColorValue, ModeAccent, ThemeTokens } from "./types.js";

export const THEMES: readonly ThemeTokens[] = [
  {
    name: "localcode",
    label: "LocalCode Dark",
    isDark: true,
    background: "#0a0a0a",
    backgroundPanel: "#141414",
    backgroundElement: "#1e1e1e",
    backgroundMenu: "#242424",
    text: "#eeeeee",
    textMuted: "#808080",
    border: "#323232",
    borderActive: "#5c9cf5",
    borderSubtle: "#242424",
    primary: "#fab283",
    secondary: "#5c9cf5",
    accent: "#9d7cd8",
    success: "#7fd88f",
    warning: "#f5a742",
    error: "#e06c75",
    info: "#56b6c2",
    diffAdded: "#7fd88f",
    diffAddedBg: "#13261a",
    diffRemoved: "#e06c75",
    diffRemovedBg: "#2c1518",
    diffLineNumber: "#606060",
    markdownHeading: "#fab283",
    markdownCode: "#56b6c2",
    syntaxKeyword: "#9d7cd8",
    syntaxString: "#7fd88f",
    syntaxComment: "#6c7086",
    syntaxNumber: "#f5a742",
    syntaxType: "#5c9cf5",
  },
  {
    name: "localcode-light",
    label: "LocalCode Light",
    isDark: false,
    background: "#ffffff",
    backgroundPanel: "#f5f5f5",
    backgroundElement: "#ebebeb",
    backgroundMenu: "#e4e4e4",
    text: "#1a1a1a",
    textMuted: "#6e6e6e",
    border: "#d4d4d4",
    borderActive: "#2563eb",
    borderSubtle: "#e5e5e5",
    primary: "#c2591a",
    secondary: "#2563eb",
    accent: "#7c3aed",
    success: "#15803d",
    warning: "#b45309",
    error: "#dc2626",
    info: "#0e7490",
    diffAdded: "#15803d",
    diffAddedBg: "#dcfce7",
    diffRemoved: "#dc2626",
    diffRemovedBg: "#fee2e2",
    diffLineNumber: "#8c8c8c",
    markdownHeading: "#c2591a",
    markdownCode: "#0e7490",
    syntaxKeyword: "#7c3aed",
    syntaxString: "#15803d",
    syntaxComment: "#6e7781",
    syntaxNumber: "#b45309",
    syntaxType: "#2563eb",
  },
  {
    name: "system",
    label: "System Transparent",
    isDark: true,
    background: "none",
    backgroundPanel: "#18181b",
    backgroundElement: "#232329",
    backgroundMenu: "#2a2a32",
    text: "#e4e4e7",
    textMuted: "#8b8b96",
    border: "#3f3f46",
    borderActive: "#60a5fa",
    borderSubtle: "#27272a",
    primary: "#f59e0b",
    secondary: "#60a5fa",
    accent: "#a78bfa",
    success: "#4ade80",
    warning: "#fbbf24",
    error: "#f87171",
    info: "#38bdf8",
    diffAdded: "#4ade80",
    diffAddedBg: "#12261b",
    diffRemoved: "#f87171",
    diffRemovedBg: "#2c1619",
    diffLineNumber: "#71717a",
    markdownHeading: "#f59e0b",
    markdownCode: "#38bdf8",
    syntaxKeyword: "#a78bfa",
    syntaxString: "#4ade80",
    syntaxComment: "#71717a",
    syntaxNumber: "#fbbf24",
    syntaxType: "#60a5fa",
  },
  {
    name: "catppuccin",
    label: "Catppuccin Mocha",
    isDark: true,
    background: "#1e1e2e",
    backgroundPanel: "#181825",
    backgroundElement: "#313244",
    backgroundMenu: "#45475a",
    text: "#cdd6f4",
    textMuted: "#a6adc8",
    border: "#45475a",
    borderActive: "#89b4fa",
    borderSubtle: "#313244",
    primary: "#fab387",
    secondary: "#89b4fa",
    accent: "#cba6f7",
    success: "#a6e3a1",
    warning: "#f9e2af",
    error: "#f38ba8",
    info: "#94e2d5",
    diffAdded: "#a6e3a1",
    diffAddedBg: "#1e3226",
    diffRemoved: "#f38ba8",
    diffRemovedBg: "#361e29",
    diffLineNumber: "#6c7086",
    markdownHeading: "#fab387",
    markdownCode: "#94e2d5",
    syntaxKeyword: "#cba6f7",
    syntaxString: "#a6e3a1",
    syntaxComment: "#6c7086",
    syntaxNumber: "#fab387",
    syntaxType: "#89b4fa",
  },
  {
    name: "tokyonight",
    label: "Tokyo Night",
    isDark: true,
    background: "#1a1b26",
    backgroundPanel: "#16161e",
    backgroundElement: "#24283b",
    backgroundMenu: "#292e42",
    text: "#c0caf5",
    textMuted: "#565f89",
    border: "#3b4261",
    borderActive: "#7aa2f7",
    borderSubtle: "#24283b",
    primary: "#ff9e64",
    secondary: "#7aa2f7",
    accent: "#bb9af7",
    success: "#9ece6a",
    warning: "#e0af68",
    error: "#f7768e",
    info: "#7dcfff",
    diffAdded: "#9ece6a",
    diffAddedBg: "#1c2d24",
    diffRemoved: "#f7768e",
    diffRemovedBg: "#321c25",
    diffLineNumber: "#565f89",
    markdownHeading: "#ff9e64",
    markdownCode: "#7dcfff",
    syntaxKeyword: "#bb9af7",
    syntaxString: "#9ece6a",
    syntaxComment: "#565f89",
    syntaxNumber: "#ff9e64",
    syntaxType: "#2ac3de",
  },
  {
    name: "gruvbox",
    label: "Gruvbox Dark Hard",
    isDark: true,
    background: "#1d2021",
    backgroundPanel: "#282828",
    backgroundElement: "#32302f",
    backgroundMenu: "#3c3836",
    text: "#ebdbb2",
    textMuted: "#928374",
    border: "#504945",
    borderActive: "#83a598",
    borderSubtle: "#3c3836",
    primary: "#fe8019",
    secondary: "#83a598",
    accent: "#d3869b",
    success: "#b8bb26",
    warning: "#fabd2f",
    error: "#fb4934",
    info: "#8ec07c",
    diffAdded: "#b8bb26",
    diffAddedBg: "#262b1c",
    diffRemoved: "#fb4934",
    diffRemovedBg: "#331c1a",
    diffLineNumber: "#665c54",
    markdownHeading: "#fe8019",
    markdownCode: "#8ec07c",
    syntaxKeyword: "#fb4934",
    syntaxString: "#b8bb26",
    syntaxComment: "#928374",
    syntaxNumber: "#d3869b",
    syntaxType: "#fabd2f",
  },
  {
    name: "dracula",
    label: "Dracula",
    isDark: true,
    background: "#282a36",
    backgroundPanel: "#21222c",
    backgroundElement: "#343746",
    backgroundMenu: "#44475a",
    text: "#f8f8f2",
    textMuted: "#6272a4",
    border: "#44475a",
    borderActive: "#bd93f9",
    borderSubtle: "#343746",
    primary: "#ffb86c",
    secondary: "#8be9fd",
    accent: "#bd93f9",
    success: "#50fa7b",
    warning: "#f1fa8c",
    error: "#ff5555",
    info: "#8be9fd",
    diffAdded: "#50fa7b",
    diffAddedBg: "#1d3326",
    diffRemoved: "#ff5555",
    diffRemovedBg: "#3b1f26",
    diffLineNumber: "#6272a4",
    markdownHeading: "#ffb86c",
    markdownCode: "#8be9fd",
    syntaxKeyword: "#ff79c6",
    syntaxString: "#f1fa8c",
    syntaxComment: "#6272a4",
    syntaxNumber: "#bd93f9",
    syntaxType: "#8be9fd",
  },
  {
    name: "nord",
    label: "Nord",
    isDark: true,
    background: "#2e3440",
    backgroundPanel: "#3b4252",
    backgroundElement: "#434c5e",
    backgroundMenu: "#4c566a",
    text: "#eceff4",
    textMuted: "#9aa5b8",
    border: "#4c566a",
    borderActive: "#88c0d0",
    borderSubtle: "#434c5e",
    primary: "#d08770",
    secondary: "#81a1c1",
    accent: "#b48ead",
    success: "#a3be8c",
    warning: "#ebcb8b",
    error: "#bf616a",
    info: "#88c0d0",
    diffAdded: "#a3be8c",
    diffAddedBg: "#28362c",
    diffRemoved: "#bf616a",
    diffRemovedBg: "#3b262c",
    diffLineNumber: "#677691",
    markdownHeading: "#d08770",
    markdownCode: "#88c0d0",
    syntaxKeyword: "#81a1c1",
    syntaxString: "#a3be8c",
    syntaxComment: "#677691",
    syntaxNumber: "#b48ead",
    syntaxType: "#8fbcbb",
  },
];

export function getTheme(name: string): ThemeTokens {
  const found = THEMES.find((t) => t.name === name);
  return found ?? THEMES[0];
}

export function resolveModeColor(
  theme: ThemeTokens,
  accent: ModeAccent
): ColorValue {
  switch (accent) {
    case "lean":
      return theme.secondary;
    case "full":
      return theme.primary;
    case "cloud":
      return theme.accent;
    case "shell":
      return theme.warning;
    case "info":
      return theme.info;
    case "warning":
      return theme.warning;
  }
}

export function detectColorCapability(): "none" | "256" | "truecolor" {
  const env = process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return "none";
  }
  if (env.FORCE_COLOR === "0") {
    return "none";
  }
  const colorterm = (env.COLORTERM ?? "").toLowerCase();
  if (colorterm.includes("truecolor") || colorterm.includes("24bit")) {
    return "truecolor";
  }
  const term = (env.TERM ?? "").toLowerCase();
  if (term === "dumb") {
    return "none";
  }
  if (
    term.includes("direct") ||
    term.includes("truecolor") ||
    term.includes("kitty") ||
    term.includes("wezterm") ||
    term.includes("ghostty") ||
    env.TERM_PROGRAM === "iTerm.app" ||
    env.TERM_PROGRAM === "WezTerm" ||
    env.TERM_PROGRAM === "vscode"
  ) {
    return "truecolor";
  }
  if (term.includes("256color") || term.includes("xterm")) {
    return "256";
  }
  return "256";
}

export function hexToRgb(hex: string): [number, number, number] | null {
  const cleaned = hex.trim().replace(/^#/, "");
  if (cleaned.length === 3) {
    const r = parseInt(cleaned[0] + cleaned[0], 16);
    const g = parseInt(cleaned[1] + cleaned[1], 16);
    const b = parseInt(cleaned[2] + cleaned[2], 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  if (cleaned.length === 6) {
    const r = parseInt(cleaned.slice(0, 2), 16);
    const g = parseInt(cleaned.slice(2, 4), 16);
    const b = parseInt(cleaned.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  return null;
}

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function nearestCubeIndex(v: number): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < CUBE_LEVELS.length; i++) {
    const d = Math.abs(v - CUBE_LEVELS[i]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function rgbTo256(r: number, g: number, b: number): number {
  const cr = nearestCubeIndex(r);
  const cg = nearestCubeIndex(g);
  const cb = nearestCubeIndex(b);
  const cubeR = CUBE_LEVELS[cr];
  const cubeG = CUBE_LEVELS[cg];
  const cubeB = CUBE_LEVELS[cb];
  const cubeDist =
    (r - cubeR) * (r - cubeR) +
    (g - cubeG) * (g - cubeG) +
    (b - cubeB) * (b - cubeB);
  const cubeCode = 16 + 36 * cr + 6 * cg + cb;

  // Grayscale ramp: 232..255 represent 8, 18, ..., 238
  const avg = Math.round((r + g + b) / 3);
  let grayIdx = Math.round((avg - 8) / 10);
  if (grayIdx < 0) grayIdx = 0;
  if (grayIdx > 23) grayIdx = 23;
  const grayVal = 8 + grayIdx * 10;
  const grayDist =
    (r - grayVal) * (r - grayVal) +
    (g - grayVal) * (g - grayVal) +
    (b - grayVal) * (b - grayVal);

  return grayDist < cubeDist ? 232 + grayIdx : cubeCode;
}
