import path from "node:path";
import type {
  ColorValue,
  Rect,
  StyledLine,
  StyledSpan,
  ThemeTokens,
  TranscriptAssistantEntry,
  TranscriptSystemEntry,
  TranscriptUserEntry,
  TuiState,
} from "../types.js";
import { ScreenBuffer, stringDisplayWidth, truncateDisplay, wrapText } from "../buffer.js";
import { resolveModeColor } from "../theme.js";
import { renderMarkdownToLines } from "../markdown.js";
import { SPINNER_FRAMES, formatDuration, renderToolRecordLines } from "./tools.js";
import { renderApprovalCardLines, renderLoopGuardCardLines } from "./cards.js";

function renderUserEntry(
  entry: TranscriptUserEntry,
  contentWidth: number,
  theme: ThemeTokens
): StyledLine[] {
  const out: StyledLine[] = [];
  const accentColor = resolveModeColor(theme, entry.isCloud ? "cloud" : entry.mode);
  const innerWidth = Math.max(8, contentWidth - 4);

  // Top breathing-room row inside panel
  out.push({
    spans: [{ text: "┃", style: { fg: accentColor, bg: theme.backgroundPanel } }],
    bg: theme.backgroundPanel,
  });

  const normalized = entry.text.replace(/\r\n/g, "\n");
  const paragraphs = normalized.split("\n");
  for (const para of paragraphs) {
    const wrapped = wrapText(para, innerWidth);
    for (const line of wrapped) {
      out.push({
        spans: [
          { text: "┃  ", style: { fg: accentColor, bg: theme.backgroundPanel } },
          { text: line, style: { fg: theme.text, bg: theme.backgroundPanel } },
        ],
        bg: theme.backgroundPanel,
      });
    }
  }

  // Inline screenshot chips, @file chips, and missing file badges
  const attachedImages = entry.attachedImages ?? [];
  if (entry.attachedFiles.length > 0 || attachedImages.length > 0 || entry.missingFiles.length > 0) {
    out.push({
      spans: [{ text: "┃", style: { fg: accentColor, bg: theme.backgroundPanel } }],
      bg: theme.backgroundPanel,
    });

    const chips: Array<{ text: string; fg: ColorValue }> = [
      ...attachedImages.map((img, i) => {
        const base = path.basename(img);
        const label = /^clipboard-\d+\.(png|jpe?g|webp|gif|bmp)$/i.test(base)
          ? `Image #${i + 1}`
          : base;
        return {
          text: ` ▣ ${label} `,
          fg: theme.accent,
        };
      }),
      ...entry.attachedFiles.map((file) => ({
        text: ` @${file} `,
        fg: theme.info,
      })),
      ...entry.missingFiles.map((file) => ({
        text: ` ! ${file} `,
        fg: theme.warning,
      })),
    ];

    let rowSpans: StyledSpan[] = [];
    let rowWidth = 0;

    for (const chip of chips) {
      const chipText = truncateDisplay(chip.text, innerWidth, "…]");
      const chipW = stringDisplayWidth(chipText);
      const sepW = rowWidth > 0 ? 1 : 0;

      if (rowWidth > 0 && rowWidth + sepW + chipW > innerWidth) {
        out.push({
          spans: [
            { text: "┃  ", style: { fg: accentColor, bg: theme.backgroundPanel } },
            ...rowSpans,
          ],
          bg: theme.backgroundPanel,
        });
        rowSpans = [];
        rowWidth = 0;
      }

      if (rowWidth > 0) {
        rowSpans.push({ text: " ", style: { bg: theme.backgroundPanel } });
        rowWidth += 1;
      }

      rowSpans.push({
        text: chipText,
        style: { fg: chip.fg, bg: theme.backgroundElement },
      });
      rowWidth += chipW;
    }

    if (rowSpans.length > 0) {
      out.push({
        spans: [
          { text: "┃  ", style: { fg: accentColor, bg: theme.backgroundPanel } },
          ...rowSpans,
        ],
        bg: theme.backgroundPanel,
      });
    }
  }

  // Bottom breathing-room row inside panel
  out.push({
    spans: [{ text: "┃", style: { fg: accentColor, bg: theme.backgroundPanel } }],
    bg: theme.backgroundPanel,
  });

  // OpenCode SplitBorder bottom cap
  out.push({
    spans: [{ text: "╹", style: { fg: accentColor } }],
    bg: theme.background,
  });

  return out;
}

function renderAssistantEntry(
  entry: TranscriptAssistantEntry,
  contentWidth: number,
  state: TuiState,
  theme: ThemeTokens
): StyledLine[] {
  const out: StyledLine[] = [];

  if (entry.content.trim().length > 0) {
    const mdLines = renderMarkdownToLines(entry.content, contentWidth, theme, {
      showThinking: state.config.showThinking,
      streaming: entry.streaming,
    });
    out.push(...mdLines);
  }

  for (const tool of entry.tools) {
    if (out.length > 0) {
      out.push({ spans: [], bg: theme.background });
    }
    const toolLines = renderToolRecordLines(tool, contentWidth, theme, {
      showDetails: state.config.showDetails,
      diffStyle: state.config.diffStyle,
      spinnerFrame: state.spinnerFrame,
    });
    out.push(...toolLines);
  }

  if (entry.streaming) {
    if (out.length > 0) {
      out.push({ spans: [], bg: theme.background });
    }
    const spinner = SPINNER_FRAMES[Math.abs(state.spinnerFrame) % SPINNER_FRAMES.length];
    out.push({
      spans: [
        { text: `${spinner} `, style: { fg: theme.info } },
        { text: "Generating...", style: { fg: theme.textMuted, italic: true } },
      ],
      bg: theme.background,
    });
  } else {
    const modeColor = resolveModeColor(theme, entry.isCloud ? "cloud" : entry.mode);
    const modeLabel = entry.isCloud ? "CLOUD" : entry.mode.toUpperCase();
    const metaParts: string[] = [];
    if (entry.modelLabel) metaParts.push(entry.modelLabel);
    const dur = formatDuration(entry.durationMs);
    if (dur) metaParts.push(dur);
    if (entry.tokensPerSec !== undefined && Number.isFinite(entry.tokensPerSec) && entry.tokensPerSec > 0) {
      metaParts.push(`${entry.tokensPerSec.toFixed(1)} tok/s`);
    }

    const prefix = `▣ ${modeLabel}`;
    const rest = metaParts.length > 0 ? ` · ${metaParts.join(" · ")}` : "";
    const fittedRest = truncateDisplay(
      rest,
      Math.max(0, contentWidth - stringDisplayWidth(prefix)),
      "…"
    );

    if (out.length > 0) {
      out.push({ spans: [], bg: theme.background });
    }
    out.push({
      spans: [
        { text: prefix, style: { fg: modeColor } },
        { text: fittedRest, style: { fg: theme.textMuted } },
      ],
      bg: theme.background,
    });
  }

  return out;
}

function renderSystemEntry(
  entry: TranscriptSystemEntry,
  contentWidth: number,
  theme: ThemeTokens
): StyledLine[] {
  const variantColor: ColorValue =
    entry.variant === "error"
      ? theme.error
      : entry.variant === "warning"
        ? theme.warning
        : entry.variant === "success"
          ? theme.success
          : theme.info;

  const textColor: ColorValue =
    entry.variant === "error"
      ? theme.error
      : entry.variant === "warning"
        ? theme.warning
        : theme.textMuted;

  const innerWidth = Math.max(8, contentWidth - 2);
  const out: StyledLine[] = [];

  for (const para of entry.text.replace(/\r\n/g, "\n").split("\n")) {
    for (const line of wrapText(para, innerWidth)) {
      out.push({
        spans: [
          { text: "│ ", style: { fg: variantColor } },
          { text: line, style: { fg: textColor } },
        ],
        bg: theme.background,
      });
    }
  }

  return out;
}

export function buildTranscriptLines(
  state: TuiState,
  contentWidth: number,
  theme: ThemeTokens
): StyledLine[] {
  const safeWidth = Math.max(16, contentWidth);
  const lines: StyledLine[] = [];

  for (const entry of state.entries) {
    let entryLines: StyledLine[];
    if (entry.kind === "user") {
      entryLines = renderUserEntry(entry, safeWidth, theme);
    } else if (entry.kind === "assistant") {
      entryLines = renderAssistantEntry(entry, safeWidth, state, theme);
    } else {
      entryLines = renderSystemEntry(entry, safeWidth, theme);
    }

    if (entryLines.length === 0) continue;
    if (lines.length > 0) {
      lines.push({ spans: [], bg: theme.background });
    }
    lines.push(...entryLines);
  }

  if (state.pendingApproval) {
    if (lines.length > 0) {
      lines.push({ spans: [], bg: theme.background });
    }
    lines.push(
      ...renderApprovalCardLines(
        state.pendingApproval,
        safeWidth,
        theme,
        state.config.diffStyle
      )
    );
  }

  if (state.pendingLoopPause) {
    if (lines.length > 0) {
      lines.push({ spans: [], bg: theme.background });
    }
    lines.push(...renderLoopGuardCardLines(state.pendingLoopPause, safeWidth, theme));
  }

  // 1 blank row at the very top of the transcript so the first message never touches the header
  if (lines.length > 0) {
    lines.unshift({ spans: [], bg: theme.background });
  }

  return lines;
}

export interface JumpToBottomHitbox {
  x: number;
  y: number;
  width: number;
  height: number;
}

let lastJumpToBottomHitbox: JumpToBottomHitbox | null = null;

export function getJumpToBottomHitbox(): JumpToBottomHitbox | null {
  return lastJumpToBottomHitbox;
}

export function renderTranscriptViewport(
  buf: ScreenBuffer,
  rect: Rect,
  state: TuiState,
  theme: ThemeTokens
): { totalLines: number; effectiveScrollOffset: number } {
  lastJumpToBottomHitbox = null;
  if (rect.width <= 0 || rect.height <= 0) {
    return { totalLines: 0, effectiveScrollOffset: 0 };
  }

  buf.fillRect(rect, theme.background, " ", { fg: theme.text, bg: theme.background });

  // Reserve 1 right column for slim scrollbar when needed
  const hasRoomForScrollbar = rect.width >= 10;
  let contentWidth = hasRoomForScrollbar ? rect.width - 1 : rect.width;
  let lines = buildTranscriptLines(state, contentWidth, theme);

  // If everything fits without scrolling and we reserved a column, we can keep the clean 1-col margin
  const totalLines = lines.length;
  const needsScrollbar = hasRoomForScrollbar && totalLines > rect.height;
  if (!needsScrollbar && hasRoomForScrollbar && rect.width !== contentWidth) {
    // Keep layout crisp; no scrollbar needed
    contentWidth = rect.width;
    lines = buildTranscriptLines(state, contentWidth, theme);
  }

  const finalTotal = lines.length;
  const maxScroll = Math.max(0, finalTotal - rect.height);
  const effectiveScrollOffset = state.stickyBottom
    ? maxScroll
    : Math.min(Math.max(0, state.scrollOffset), maxScroll);

  // Virtualized draw: only visible slice
  for (let row = 0; row < rect.height; row++) {
    const lineIdx = effectiveScrollOffset + row;
    if (lineIdx >= finalTotal) break;
    const line = lines[lineIdx];
    const y = rect.y + row;
    const lineBg = line.bg ?? theme.background;

    if (lineBg !== theme.background) {
      buf.fillRect(
        { x: rect.x, y, width: contentWidth, height: 1 },
        lineBg,
        " ",
        { fg: theme.text, bg: lineBg }
      );
    }

    if (line.spans.length > 0) {
      buf.writeSpans(rect.x, y, line.spans, contentWidth, lineBg);
    }
  }

  // Slim scrollbar on rightmost column
  if (needsScrollbar) {
    const sbX = rect.x + rect.width - 1;
    const thumbHeight = Math.max(1, Math.round((rect.height / finalTotal) * rect.height));
    const trackRange = Math.max(0, rect.height - thumbHeight);
    const thumbTop = maxScroll > 0 ? Math.round((effectiveScrollOffset / maxScroll) * trackRange) : 0;

    for (let row = 0; row < rect.height; row++) {
      const isThumb = row >= thumbTop && row < thumbTop + thumbHeight;
      buf.setCell(sbX, rect.y + row, isThumb ? "┃" : "│", {
        fg: isThumb ? theme.borderActive : theme.borderSubtle,
        bg: theme.background,
      });
    }
  }

  // Floating "↓ Jump to bottom" pill when scrolled up
  if (!state.stickyBottom && effectiveScrollOffset < maxScroll && rect.height >= 2) {
    const pillText = " ↓ Jump to bottom ";
    const pillWidth = stringDisplayWidth(pillText);
    if (contentWidth >= pillWidth + 2) {
      const pillX = rect.x + contentWidth - pillWidth - 1;
      const pillY = rect.y + rect.height - 1;
      buf.writeText(
        pillX,
        pillY,
        pillText,
        {
          fg: theme.primary,
          bg: theme.backgroundElement,
          bold: true,
        },
        pillWidth
      );
      lastJumpToBottomHitbox = {
        x: pillX,
        y: pillY,
        width: pillWidth,
        height: 1,
      };
    }
  }

  return { totalLines: finalTotal, effectiveScrollOffset };
}
