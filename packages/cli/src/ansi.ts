/**
 * Clean zero-dependency ANSI terminal styling & layout helpers.
 */

const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

export function isColorEnabled(): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") {
    return false;
  }
  if (process.env.FORCE_COLOR === "0") {
    return false;
  }
  return true;
}

function wrap(open: string, close: string): (text: string) => string {
  return (text: string) => {
    if (!isColorEnabled() || text.length === 0) return text;
    return `\x1b[${open}m${text}\x1b[${close}m`;
  };
}

export const ansi = {
  bold: wrap("1", "22"),
  dim: wrap("2", "22"),
  italic: wrap("3", "23"),
  underline: wrap("4", "24"),
  inverse: wrap("7", "27"),

  red: wrap("31", "39"),
  green: wrap("32", "39"),
  yellow: wrap("33", "39"),
  blue: wrap("34", "39"),
  magenta: wrap("35", "39"),
  cyan: wrap("36", "39"),
  white: wrap("37", "39"),
  gray: wrap("90", "39"),

  brightRed: wrap("91", "39"),
  brightGreen: wrap("92", "39"),
  brightYellow: wrap("93", "39"),
  brightCyan: wrap("96", "39"),
  brightWhite: wrap("97", "39"),

  bgRed: wrap("41", "49"),
  bgGreen: wrap("42", "49"),
  bgYellow: wrap("43", "49"),
  bgBlue: wrap("44", "49"),
  bgCyan: wrap("46", "49"),
  bgGray: wrap("100", "49"),
};

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

export function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

export function terminalWidth(fallback = 88): number {
  const cols = process.stdout?.columns;
  if (typeof cols === "number" && cols >= 40) {
    return Math.min(cols, 120);
  }
  return fallback;
}

export function hr(width = terminalWidth(), char = "─"): string {
  return ansi.dim(char.repeat(Math.max(10, width)));
}

export function truncate(text: string, maxLen: number): string {
  if (maxLen <= 1) return text.slice(0, maxLen);
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

export function formatTokens(count: number): string {
  if (count < 1000) return `${Math.round(count)}`;
  const k = count / 1000;
  if (k >= 10) return `${Math.round(k)}k`;
  const rounded = Math.round(k * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}k` : `${rounded.toFixed(1)}k`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) {
    const secs = Math.max(0.1, Math.round(ms / 100) / 10);
    return `${secs.toFixed(1)}s`;
  }
  if (ms < 60_000) {
    return `${(ms / 1000).toFixed(1)}s`;
  }
  const totalSecs = Math.round(ms / 1000);
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins}m ${secs}s`;
}

export function progressBar(ratio: number, width = 10): string {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  const empty = Math.max(0, width - filled);
  const bar = `${"█".repeat(filled)}${"░".repeat(empty)}`;
  if (clamped >= 0.85) return ansi.red(bar);
  if (clamped >= 0.6) return ansi.yellow(bar);
  return ansi.green(bar);
}

export interface BoxOptions {
  title?: string;
  width?: number;
  borderColor?: (s: string) => string;
}

export function box(lines: string[], opts: BoxOptions = {}): string {
  const color = opts.borderColor ?? ansi.dim;
  const contentMax = lines.reduce((acc, l) => Math.max(acc, visibleLength(l)), 0);
  const titleLen = opts.title ? visibleLength(opts.title) + 2 : 0;
  const innerWidth = Math.max(
    opts.width ? opts.width - 4 : 0,
    contentMax,
    titleLen,
    24
  );

  let top: string;
  if (opts.title) {
    const titlePart = ` ${opts.title} `;
    const remaining = Math.max(0, innerWidth + 2 - visibleLength(titlePart) - 1);
    top = color(`╭─`) + titlePart + color(`${"─".repeat(remaining)}╮`);
  } else {
    top = color(`╭${"─".repeat(innerWidth + 2)}╮`);
  }

  const body = lines.map((line) => {
    const pad = Math.max(0, innerWidth - visibleLength(line));
    return `${color("│")} ${line}${" ".repeat(pad)} ${color("│")}`;
  });

  const bottom = color(`╰${"─".repeat(innerWidth + 2)}╯`);
  return [top, ...body, bottom].join("\n");
}
