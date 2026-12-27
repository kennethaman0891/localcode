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

export interface SidebarToggleHitbox {
  x: number;
  y: number;
  width: number;
  height: number;
}

let lastSidebarToggleHitboxes: SidebarToggleHitbox[] = [];

export function clearSidebarToggleHitboxes(): void {
  lastSidebarToggleHitboxes = [];
}

export function addSidebarToggleHitbox(box: SidebarToggleHitbox): void {
  lastSidebarToggleHitboxes.push(box);
}

export function getSidebarToggleHitboxes(): readonly SidebarToggleHitbox[] {
  return lastSidebarToggleHitboxes;
}

export function renderHeader(
  buf: ScreenBuffer,
  rect: Rect,
  state: TuiState,
  theme: ThemeTokens,
  showCompactMetrics: boolean,
  sidebarOpen = !showCompactMetrics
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

  // Clickable borderless toolbar divider + hamburger icon (shown when sidebar is closed to reopen it)
  const rightPad = 2;
  const showHamburger = !sidebarOpen && rect.width >= 20;
  let hamburgerReserved = 0;

  if (showHamburger) {
    const iconX = rect.x + rect.width - rightPad - 1;
    const divX = iconX - 3;
    const btnFg = sidebarOpen ? theme.primary : theme.textMuted;
    buf.writeSpans(
      divX,
      y,
      [
        { text: "│", style: { fg: theme.borderSubtle } },
        { text: "  ", style: { fg: theme.textMuted } },
        { text: "☰", style: { fg: btnFg, bold: sidebarOpen } },
      ],
      4,
      bg
    );
    addSidebarToggleHitbox({
      x: iconX - 1,
      y: rect.y,
      width: 3,
      height: rect.height,
    });
    hamburgerReserved = 6;
  }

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

  // Ensure right side fits inside available header width
  const maxRightWidth = Math.max(0, rect.width - 12 - hamburgerReserved);
  const drawRight = rightWidth > 0 && rightWidth <= maxRightWidth;

  if (drawRight) {
    const rightX = Math.max(
      leftX + 4,
      rect.x + rect.width - rightPad - hamburgerReserved - rightWidth
    );
    buf.writeSpans(
      rightX,
      y,
      rightSpans,
      Math.max(0, rect.x + rect.width - rightPad - hamburgerReserved - rightX),
      bg
    );
  }

  const reservedRight =
    (drawRight ? rightWidth + 2 : 0) + hamburgerReserved + rightPad;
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
