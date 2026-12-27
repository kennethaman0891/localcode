import type { Rect, StyledSpan, ThemeTokens, TuiState } from "../types.js";
import {
  type ScreenBuffer,
  stringDisplayWidth,
  truncateDisplay,
} from "../buffer.js";

const MAX_POPOVER_ITEMS = 10;

export interface PopoverHitboxes {
  frame: Rect;
  escHint?: Rect;
}

let lastPopoverHitboxes: PopoverHitboxes | null = null;

export function clearPopoverHitboxes(): void {
  lastPopoverHitboxes = null;
}

export function getPopoverHitboxes(): PopoverHitboxes | null {
  return lastPopoverHitboxes;
}

function splitCommandLabel(label: string): { cmd: string; args: string } {
  const spaceIdx = label.indexOf(" ");
  if (spaceIdx === -1) {
    return { cmd: label, args: "" };
  }
  return {
    cmd: label.slice(0, spaceIdx),
    args: label.slice(spaceIdx),
  };
}

export function renderPopover(
  buf: ScreenBuffer,
  composerRect: Rect,
  state: TuiState,
  theme: ThemeTokens
): void {
  const popover = state.popover;
  lastPopoverHitboxes = null;
  if (!popover || popover.items.length === 0) return;
  if (composerRect.y < 3 || composerRect.width < 16) return;

  const isCommand = popover.kind === "command";

  // Spacious width: match composer up to 104 cols on Session; on Home expand generously when terminal allows
  let width: number;
  let x: number;
  if (state.screen === "home") {
    const desired = Math.max(composerRect.width, 96);
    width = Math.min(Math.max(16, buf.width - 4), desired, 104);
    const center = composerRect.x + Math.floor(composerRect.width / 2);
    x = Math.max(1, Math.min(buf.width - width - 1, center - Math.floor(width / 2)));
  } else {
    width = Math.min(composerRect.width, 104);
    x = composerRect.x;
  }

  // Responsive vertical breathing room (degrades gracefully on short terminals)
  const outerGap = composerRect.y >= 8 ? 1 : 0;
  const availHeight = Math.max(3, composerRect.y - outerGap);

  const showFooter = availHeight >= 9 && width >= 48;
  const padTop = availHeight >= 8 ? 1 : 0;
  const padBottom = showFooter ? 0 : availHeight >= 10 ? 1 : 0;
  const footerRows = showFooter ? 2 : 0; // 1 spacer row + 1 hint row

  const chromeRows = 2 + padTop + padBottom + footerRows; // top/bottom border + inner padding + footer
  const maxVisible = Math.min(
    MAX_POPOVER_ITEMS,
    Math.max(1, availHeight - chromeRows)
  );
  const visibleCount = Math.min(popover.items.length, maxVisible);
  const height = visibleCount + chromeRows;
  const y = Math.max(0, composerRect.y - outerGap - height);

  const selected = Math.max(0, Math.min(popover.selectedIndex, popover.items.length - 1));
  const title = isCommand
    ? popover.query
      ? `Commands · /${popover.query}`
      : "Commands"
    : popover.query
      ? `Attach File · @${popover.query}`
      : "Attach File (@)";
  const titleRight = `${selected + 1}/${popover.items.length}`;

  // Elevated panel surface with higher-contrast menu highlight for selected row
  const bg = theme.backgroundPanel;
  const selectedBg = theme.backgroundMenu;
  buf.drawBox({ x, y, width, height }, theme.borderActive, bg, title, titleRight, theme.primary);

  let windowStart = 0;
  if (popover.items.length > visibleCount) {
    windowStart = Math.max(
      0,
      Math.min(
        selected - Math.floor(visibleCount / 2),
        popover.items.length - visibleCount
      )
    );
  }

  const padX = width >= 56 ? 3 : 2;
  const innerX = x + padX;
  const innerWidth = Math.max(4, width - padX * 2);
  const prefixWidth = 2;
  const colGap = width >= 72 ? 3 : 2;

  // Compute aligned column widths across visible items
  let maxRightWidth = 0;
  let maxLabelWidth = 0;
  for (let i = 0; i < visibleCount; i++) {
    const item = popover.items[windowStart + i];
    if (!item) break;
    if (item.shortcut) {
      maxRightWidth = Math.max(maxRightWidth, stringDisplayWidth(item.shortcut));
    }
    maxLabelWidth = Math.max(maxLabelWidth, stringDisplayWidth(item.label));
  }

  const showShortcuts = maxRightWidth > 0 && maxRightWidth < innerWidth - 14;
  const rightReserve = showShortcuts ? maxRightWidth + colGap : 0;
  const contentWidth = Math.max(4, innerWidth - prefixWidth - rightReserve);

  // Aligned command column width so every description lines up on the same X column
  const showDescriptions = isCommand ? contentWidth >= 32 : contentWidth >= 36;
  const cmdColWidth = showDescriptions
    ? Math.min(Math.max(maxLabelWidth, 16), Math.max(14, Math.floor(contentWidth * 0.36)))
    : contentWidth;
  const descColX = innerX + prefixWidth + cmdColWidth + colGap;
  const descBudget = showDescriptions
    ? Math.max(0, contentWidth - cmdColWidth - colGap)
    : 0;

  const listStartY = y + 1 + padTop;

  for (let i = 0; i < visibleCount; i++) {
    const itemIdx = windowStart + i;
    const item = popover.items[itemIdx];
    if (!item) break;

    const rowY = listStartY + i;
    const isSelected = itemIdx === selected;
    const rowBg = isSelected ? selectedBg : bg;

    if (isSelected) {
      const hlX = width >= 24 ? x + 2 : x + 1;
      const hlW = width >= 24 ? width - 4 : width - 2;
      buf.fillRect({ x: hlX, y: rowY, width: hlW, height: 1 }, rowBg);
    }

    // 1. Prefix + Label (command name highlighted, optional args muted)
    const labelSpans: StyledSpan[] = [
      isSelected
        ? { text: "▸ ", style: { fg: theme.primary, bold: true } }
        : { text: "  ", style: { fg: theme.textMuted } },
    ];

    if (isCommand) {
      const truncatedLabel = truncateDisplay(item.label, cmdColWidth);
      const { cmd, args } = splitCommandLabel(truncatedLabel);
      labelSpans.push({
        text: cmd,
        style: { fg: isSelected ? theme.primary : theme.text, bold: isSelected },
      });
      if (args) {
        labelSpans.push({
          text: args,
          style: { fg: theme.textMuted },
        });
      }
    } else {
      const labelBudget = showDescriptions && item.description ? cmdColWidth : contentWidth;
      labelSpans.push({
        text: truncateDisplay(item.label, labelBudget),
        style: { fg: isSelected ? theme.primary : theme.text, bold: isSelected },
      });
    }

    buf.writeSpans(
      innerX,
      rowY,
      labelSpans,
      prefixWidth + (showDescriptions && item.description ? cmdColWidth : contentWidth),
      rowBg
    );

    // 2. Aligned Description Column
    if (showDescriptions && item.description && descBudget >= 4) {
      buf.writeText(
        descColX,
        rowY,
        truncateDisplay(item.description, descBudget),
        { fg: isSelected ? theme.text : theme.textMuted, bg: rowBg },
        descBudget
      );
    }

    // 3. Right-Aligned Shortcut Column
    if (showShortcuts && item.shortcut) {
      const rightText = item.shortcut;
      const rightWidth = stringDisplayWidth(rightText);
      buf.writeText(
        innerX + innerWidth - rightWidth,
        rowY,
        rightText,
        {
          fg: isSelected ? theme.primary : theme.textMuted,
          bg: rowBg,
          bold: isSelected,
        },
        rightWidth
      );
    }
  }

  // 4. Subtle Footer Hint & Scroll Indicator
  lastPopoverHitboxes = {
    frame: { x, y, width, height },
  };
  if (showFooter) {
    const footerY = y + height - 2;
    const hasMoreAbove = windowStart > 0;
    const hasMoreBelow = windowStart + visibleCount < popover.items.length;
    const scrollHint =
      hasMoreAbove && hasMoreBelow
        ? "↑↓ more"
        : hasMoreBelow
          ? "↓ more"
          : hasMoreAbove
            ? "↑ more"
            : "";

    const hintSpans: StyledSpan[] = isCommand
      ? [
          { text: "↑↓", style: { fg: theme.text } },
          { text: " navigate   ", style: { fg: theme.textMuted } },
          { text: "enter", style: { fg: theme.primary, bold: true } },
          { text: " run   ", style: { fg: theme.textMuted } },
          { text: "tab", style: { fg: theme.text } },
          { text: " complete   ", style: { fg: theme.textMuted } },
          { text: "esc", style: { fg: theme.text } },
          { text: " close", style: { fg: theme.textMuted } },
        ]
      : [
          { text: "↑↓", style: { fg: theme.text } },
          { text: " navigate   ", style: { fg: theme.textMuted } },
          { text: "tab/enter", style: { fg: theme.primary, bold: true } },
          { text: " insert   ", style: { fg: theme.textMuted } },
          { text: "esc", style: { fg: theme.text } },
          { text: " close", style: { fg: theme.textMuted } },
        ];

    const scrollReserve = scrollHint ? stringDisplayWidth(scrollHint) + 2 : 0;
    const drawnHints = buf.writeSpans(innerX, footerY, hintSpans, Math.max(0, innerWidth - scrollReserve), bg);
    const prefixBeforeEsc = hintSpans
      .slice(0, -2)
      .reduce((acc, s) => acc + stringDisplayWidth(s.text), 0);
    const escWidth = Math.min(9, Math.max(0, drawnHints - prefixBeforeEsc));
    if (escWidth >= 3) {
      lastPopoverHitboxes.escHint = {
        x: innerX + prefixBeforeEsc,
        y: footerY,
        width: escWidth,
        height: 1,
      };
    }

    if (scrollHint) {
      const sw = stringDisplayWidth(scrollHint);
      buf.writeText(
        innerX + innerWidth - sw,
        footerY,
        scrollHint,
        { fg: theme.textMuted, bg },
        sw
      );
    }
  }
}
