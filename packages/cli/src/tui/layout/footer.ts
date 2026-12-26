import os from "node:os";
import path from "node:path";
import type { Rect, StyledSpan, ThemeTokens, TuiState } from "../types.js";
import {
  type ScreenBuffer,
  stringDisplayWidth,
  truncateDisplay,
} from "../buffer.js";

function shortenCwd(dir: string): string {
  const home = os.homedir();
  if (home && (dir === home || dir.startsWith(home + path.sep))) {
    return `~${dir.slice(home.length)}`;
  }
  return dir;
}

export function renderFooter(
  buf: ScreenBuffer,
  rect: Rect,
  state: TuiState,
  theme: ThemeTokens
): void {
  if (rect.width <= 0 || rect.height <= 0) return;

  const bg = theme.background;
  buf.fillRect(rect, bg);

  const y = rect.y;
  const leftX = rect.x + 2;
  const rightPad = 2;
  const innerWidth = Math.max(0, rect.width - 4);
  if (innerWidth <= 0) return;

  // Build right segments progressively based on available width
  const health = state.ollamaHealth ?? state.session.metrics.ollamaHealth;
  const healthSpans: StyledSpan[] = health?.reachable
    ? (() => {
        const proc = health.processor?.trim();
        const isFullGpu = proc ? /100%\s*gpu/i.test(proc) : true;
        const color = isFullGpu ? theme.success : theme.warning;
        return [
          { text: "● ", style: { fg: color } },
          { text: proc || "online", style: { fg: color } },
        ];
      })()
    : [{ text: "○ offline", style: { fg: theme.error } }];

  const { contextTokensEstimate, contextLimit } = state.session.metrics;
  const pct =
    contextLimit > 0
      ? Math.min(100, Math.max(0, Math.round((contextTokensEstimate / contextLimit) * 100)))
      : 0;
  const ctxColor = pct >= 85 ? theme.error : pct >= 60 ? theme.warning : theme.success;
  const ctxSpans: StyledSpan[] = [{ text: `ctx ${pct}%`, style: { fg: ctxColor } }];
  const cpSpans: StyledSpan[] = [
    { text: `cp ${state.session.checkpoints.length}`, style: { fg: theme.textMuted } },
  ];
  const cmdSpans: StyledSpan[] = [
    { text: "ctrl+p", style: { fg: theme.text } },
    { text: " commands", style: { fg: theme.textMuted } },
  ];

  const sep: StyledSpan = { text: "  ", style: { fg: theme.textMuted } };
  const measure = (spans: StyledSpan[]) =>
    spans.reduce((acc, s) => acc + stringDisplayWidth(s.text), 0);

  let rightSpans: StyledSpan[];
  if (rect.width >= 80) {
    rightSpans = [...healthSpans, sep, ...ctxSpans, sep, ...cpSpans, sep, ...cmdSpans];
  } else if (rect.width >= 60) {
    rightSpans = [...healthSpans, sep, ...ctxSpans, sep, ...cpSpans];
  } else if (rect.width >= 44) {
    rightSpans = [...healthSpans, sep, ...ctxSpans];
  } else {
    rightSpans = [...healthSpans];
  }

  let rightWidth = measure(rightSpans);
  if (rightWidth > innerWidth - 10) {
    rightSpans = [...healthSpans];
    rightWidth = measure(rightSpans);
  }

  const drawRight = rightWidth > 0 && rightWidth < innerWidth;
  if (drawRight) {
    const rightX = rect.x + rect.width - rightPad - rightWidth;
    buf.writeSpans(rightX, y, rightSpans, rightWidth, bg);
  }

  const leftBudget = drawRight ? Math.max(0, innerWidth - rightWidth - 2) : innerWidth;
  if (leftBudget <= 0) return;

  const cwdText = shortenCwd(state.cwd);
  const branchText = state.gitBranch ? ` (${state.gitBranch})` : "";
  const branchWidth = stringDisplayWidth(branchText);

  if (branchText && branchWidth + 6 <= leftBudget) {
    const cwdBudget = leftBudget - branchWidth;
    buf.writeSpans(
      leftX,
      y,
      [
        { text: truncateDisplay(cwdText, cwdBudget), style: { fg: theme.textMuted } },
        { text: branchText, style: { fg: theme.secondary } },
      ],
      leftBudget,
      bg
    );
  } else {
    buf.writeText(
      leftX,
      y,
      truncateDisplay(cwdText, leftBudget),
      { fg: theme.textMuted, bg },
      leftBudget
    );
  }
}
