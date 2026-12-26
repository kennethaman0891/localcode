import type { Rect, StyledSpan, ThemeTokens, TuiState } from "../types.js";
import {
  type ScreenBuffer,
  stringDisplayWidth,
  truncateDisplay,
} from "../buffer.js";

const MAX_POPOVER_ITEMS = 8;

export function renderPopover(
  buf: ScreenBuffer,
  composerRect: Rect,
  state: TuiState,
  theme: ThemeTokens
): void {
  const popover = state.popover;
  if (!popover || popover.items.length === 0) return;
  if (composerRect.y < 3 || composerRect.width < 16) return;

  const maxVisible = Math.min(MAX_POPOVER_ITEMS, Math.max(1, composerRect.y - 2));
  const visibleCount = Math.min(popover.items.length, maxVisible);
  const height = visibleCount + 2;
  const width = Math.min(composerRect.width, 76);
  const x = composerRect.x;
  const y = Math.max(0, composerRect.y - height);

  const title = popover.kind === "command" ? "Commands" : "Attach File (@)";
  const selected = Math.max(0, Math.min(popover.selectedIndex, popover.items.length - 1));
  const titleRight = `${selected + 1}/${popover.items.length}`;

  const bg = theme.backgroundMenu;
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

  const innerX = x + 3;
  const innerWidth = Math.max(4, width - 6);

  for (let i = 0; i < visibleCount; i++) {
    const itemIdx = windowStart + i;
    const item = popover.items[itemIdx];
    if (!item) break;

    const rowY = y + 1 + i;
    const isSelected = itemIdx === selected;
    const rowBg = isSelected ? theme.backgroundElement : bg;

    if (isSelected) {
      buf.fillRect({ x: x + 1, y: rowY, width: width - 2, height: 1 }, rowBg);
    }

    const rightText = item.shortcut ?? "";
    const rightWidth = rightText ? stringDisplayWidth(rightText) : 0;
    const labelText = item.label;
    const labelWidth = stringDisplayWidth(labelText);

    const spans: StyledSpan[] = [];

    if (isSelected) {
      spans.push({ text: "▸ ", style: { fg: theme.primary, bold: true } });
    } else {
      spans.push({ text: "  ", style: { fg: theme.textMuted } });
    }

    const prefixWidth = 2;
    const rightReserve = rightWidth > 0 ? rightWidth + 2 : 0;
    const availForLabelAndDesc = Math.max(4, innerWidth - prefixWidth - rightReserve);

    if (item.description && labelWidth + 3 < availForLabelAndDesc) {
      const descBudget = availForLabelAndDesc - labelWidth - 2;
      spans.push({
        text: labelText,
        style: { fg: isSelected ? theme.primary : theme.text, bold: isSelected },
      });
      spans.push({ text: "  ", style: { fg: theme.textMuted } });
      spans.push({
        text: truncateDisplay(item.description, descBudget),
        style: { fg: theme.textMuted },
      });
    } else {
      spans.push({
        text: truncateDisplay(labelText, availForLabelAndDesc),
        style: { fg: isSelected ? theme.primary : theme.text, bold: isSelected },
      });
    }

    buf.writeSpans(innerX, rowY, spans, innerWidth - rightReserve, rowBg);

    if (rightWidth > 0 && rightWidth < innerWidth - 6) {
      buf.writeText(
        innerX + innerWidth - rightWidth,
        rowY,
        rightText,
        { fg: isSelected ? theme.text : theme.textMuted, bg: rowBg },
        rightWidth
      );
    }
  }
}
