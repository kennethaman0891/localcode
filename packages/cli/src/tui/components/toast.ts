import type { ColorValue, ThemeTokens, ToastVariant, TuiState } from "../types.js";
import { type ScreenBuffer, truncateDisplay, wrapText } from "../buffer.js";

function variantColor(variant: ToastVariant, theme: ThemeTokens): ColorValue {
  switch (variant) {
    case "success":
      return theme.success;
    case "warning":
      return theme.warning;
    case "error":
      return theme.error;
    case "info":
    default:
      return theme.info;
  }
}

export function renderToasts(
  buf: ScreenBuffer,
  state: TuiState,
  theme: ThemeTokens
): void {
  if (state.toasts.length === 0) return;
  if (buf.width < 20 || buf.height < 6) return;

  const visible = state.toasts.slice(-3);
  const width = Math.min(44, Math.max(20, buf.width - 4));
  const x = Math.max(0, buf.width - 2 - width);
  const innerWidth = Math.max(1, width - 4);
  let y = 2;

  for (const toast of visible) {
    const msgLines = wrapText(toast.message, innerWidth).slice(0, 3);
    const hasTitle = Boolean(toast.title && toast.title.trim().length > 0);
    const bodyHeight = (hasTitle ? 1 : 0) + Math.max(1, msgLines.length);
    const cardHeight = bodyHeight;

    if (y + cardHeight > buf.height - 2) break;

    const rect = { x, y, width, height: cardHeight };
    const bg = theme.backgroundMenu;
    const accent = variantColor(toast.variant, theme);

    buf.fillRect(rect, bg);
    buf.drawSplitBorderLeft(rect, accent, bg, false);

    let rowY = y;
    if (hasTitle && toast.title) {
      buf.writeText(
        x + 2,
        rowY,
        truncateDisplay(toast.title, innerWidth),
        { fg: accent, bold: true, bg },
        innerWidth
      );
      rowY++;
    }

    for (const line of msgLines) {
      if (rowY >= y + cardHeight) break;
      buf.writeText(
        x + 2,
        rowY,
        truncateDisplay(line, innerWidth),
        { fg: hasTitle ? theme.textMuted : theme.text, bg },
        innerWidth
      );
      rowY++;
    }

    y += cardHeight + 1;
  }
}
