import {
  getActiveModeAccent,
  type Rect,
  type StyledSpan,
  type ThemeTokens,
  type TuiState,
} from "../types.js";
import {
  type ScreenBuffer,
  stringDisplayWidth,
  truncateDisplay,
} from "../buffer.js";
import { resolveModeColor } from "../theme.js";

function computeContextPct(state: TuiState): number {
  const { contextTokensEstimate, contextLimit } = state.session.metrics;
  if (!contextLimit || contextLimit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((contextTokensEstimate / contextLimit) * 100)));
}

function getContextColor(pct: number, theme: ThemeTokens) {
  if (pct >= 85) return theme.error;
  if (pct >= 60) return theme.warning;
  return theme.success;
}

function getHealthBadge(state: TuiState, theme: ThemeTokens): StyledSpan[] {
  const health = state.ollamaHealth ?? state.session.metrics.ollamaHealth;
  if (!health || !health.reachable) {
    return [{ text: "○ offline", style: { fg: theme.error } }];
  }
  const proc = health.processor?.trim();
  const isFullGpu = proc ? /100%\s*gpu/i.test(proc) : true;
  const dotColor = isFullGpu ? theme.success : theme.warning;
  const label = proc || "online";
  return [
    { text: "● ", style: { fg: dotColor } },
    { text: label, style: { fg: dotColor } },
  ];
}

export function renderHeader(
  buf: ScreenBuffer,
  rect: Rect,
  state: TuiState,
  theme: ThemeTokens,
  showCompactMetrics: boolean
): void {
  if (rect.width <= 0 || rect.height <= 0) return;

  const bg = theme.backgroundPanel;
  buf.fillRect(rect, bg);

  const activeModel = state.models.find((m) => m.id === state.session.modelId);
  const accent = getActiveModeAccent(
    state.session.mode,
    activeModel,
    state.composer.shellMode
  );
  const modeColor = resolveModeColor(theme, accent);

  buf.drawSplitBorderLeft(rect, modeColor, bg, false);

  const y = rect.height >= 3 ? rect.y + Math.floor(rect.height / 2) : rect.y;

  // Build right-side spans
  const rightSpans: StyledSpan[] = [];
  const pushSep = () => {
    if (rightSpans.length > 0) {
      rightSpans.push({ text: " · ", style: { fg: theme.textMuted } });
    }
  };

  if (state.autoApproveSession) {
    rightSpans.push({ text: "[auto-approve]", style: { fg: theme.warning, bold: true } });
  }
  if (state.connectUrl) {
    if (rightSpans.length > 0) {
      rightSpans.push({ text: " ", style: { fg: theme.textMuted } });
    }
    rightSpans.push({ text: "[daemon]", style: { fg: theme.info, bold: true } });
  }

  if (showCompactMetrics) {
    const pct = computeContextPct(state);
    const cpCount = state.session.checkpoints.length;

    if (rightSpans.length > 0) {
      rightSpans.push({ text: "  ", style: { fg: theme.textMuted } });
    }
    rightSpans.push({ text: `ctx ${pct}%`, style: { fg: getContextColor(pct, theme) } });
    pushSep();
    rightSpans.push({ text: `cp ${cpCount}`, style: { fg: theme.textMuted } });
    pushSep();
    rightSpans.push(...getHealthBadge(state, theme));
  }

  const rightWidth = rightSpans.reduce((sum, s) => sum + stringDisplayWidth(s.text), 0);
  const leftX = rect.x + 3;
  const rightPad = 3;

  // Ensure right side fits inside available header width
  const maxRightWidth = Math.max(0, rect.width - 12);
  const drawRight = rightWidth > 0 && rightWidth <= maxRightWidth;

  if (drawRight) {
    const rightX = Math.max(leftX + 4, rect.x + rect.width - rightPad - rightWidth);
    buf.writeSpans(rightX, y, rightSpans, rect.x + rect.width - rightX, bg);
  }

  const reservedRight = drawRight ? rightWidth + rightPad + 2 : rightPad;
  const maxTitleWidth = Math.max(0, rect.width - 3 - reservedRight);
  if (maxTitleWidth <= 0) return;

  const rawTitle = state.session.title?.trim() || "New Session";
  const prefix = "# ";
  const titleBudget = Math.max(0, maxTitleWidth - stringDisplayWidth(prefix));
  const truncatedTitle = truncateDisplay(rawTitle, titleBudget);

  buf.writeSpans(
    leftX,
    y,
    [
      { text: prefix, style: { fg: theme.textMuted, bold: true } },
      { text: truncatedTitle, style: { fg: theme.text, bold: true } },
    ],
    maxTitleWidth,
    bg
  );
}
