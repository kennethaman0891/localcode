import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TuiConfig } from "./types.js";

export const DEFAULT_TUI_CONFIG: TuiConfig = {
  theme: "localcode",
  sidebar: "auto",
  diffStyle: "auto",
  showThinking: true,
  showDetails: false,
  favoriteModels: [],
  recentModels: [],
};

export function getConfigPath(): string {
  return path.join(os.homedir(), ".localcode", "config.json");
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

export function loadTuiConfig(): TuiConfig {
  const defaults: TuiConfig = {
    ...DEFAULT_TUI_CONFIG,
    favoriteModels: [...DEFAULT_TUI_CONFIG.favoriteModels],
    recentModels: [...DEFAULT_TUI_CONFIG.recentModels],
  };

  try {
    const configPath = getConfigPath();
    if (!fs.existsSync(configPath)) {
      return defaults;
    }
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaults;
    }
    const obj = parsed as Record<string, unknown>;

    const theme =
      typeof obj.theme === "string" && obj.theme.trim().length > 0
        ? obj.theme.trim()
        : defaults.theme;

    const sidebar: TuiConfig["sidebar"] =
      obj.sidebar === "auto" || obj.sidebar === "hide"
        ? obj.sidebar
        : defaults.sidebar;

    const diffStyle: TuiConfig["diffStyle"] =
      obj.diffStyle === "auto" ||
      obj.diffStyle === "unified" ||
      obj.diffStyle === "split"
        ? obj.diffStyle
        : defaults.diffStyle;

    const showThinking =
      typeof obj.showThinking === "boolean"
        ? obj.showThinking
        : defaults.showThinking;

    const showDetails =
      typeof obj.showDetails === "boolean"
        ? obj.showDetails
        : defaults.showDetails;

    const favoriteModels =
      obj.favoriteModels !== undefined
        ? toStringArray(obj.favoriteModels)
        : defaults.favoriteModels;

    const recentModels =
      obj.recentModels !== undefined
        ? toStringArray(obj.recentModels)
        : defaults.recentModels;

    return {
      theme,
      sidebar,
      diffStyle,
      showThinking,
      showDetails,
      favoriteModels,
      recentModels,
    };
  } catch {
    return defaults;
  }
}

export function saveTuiConfig(config: TuiConfig): void {
  try {
    const configPath = getConfigPath();
    const dir = path.dirname(configPath);
    fs.mkdirSync(dir, { recursive: true });

    const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
    const serialized = `${JSON.stringify(config, null, 2)}\n`;
    fs.writeFileSync(tmpPath, serialized, "utf8");
    fs.renameSync(tmpPath, configPath);
  } catch {
    // Swallow filesystem errors gracefully so TUI never crashes on read-only FS
  }
}
