import fs from "node:fs";
import path from "node:path";
import {
  getActiveModeAccent,
  type ModeAccent,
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
import { LEADER_HINTS_LINE } from "../keybinds.js";
import { formatDuration } from "../../ansi.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const MAX_EDITOR_LINES = 8;

interface VisualLine {
  text: string;
  start: number;
  end: number; // exclusive character offset in original text
}

const DEFAULT_AGENT_MENTION_IDS = new Set([
  "explore",
  "plan",
  "general",
  "vision",
  "local-fast",
  "local-medium",
  "local-heavy",
  "cloud-9router",
]);

export function extractAttachedFiles(
  text: string,
  agentIds?: readonly string[]
): string[] {
  const chips: string[] = [];
  const seen = new Set<string>();
  const skipAgents = new Set(DEFAULT_AGENT_MENTION_IDS);
  if (agentIds) {
    for (const id of agentIds) {
      skipAgents.add(id.toLowerCase());
    }
  }

  const re = /(^|[\s([{"'`])@(?:(?:"([^"]+)")|(?:'([^']+)')|([^\s@"'`]+))/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const token = (match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (!token) continue;
    if (skipAgents.has(token.toLowerCase())) continue;
    if (!seen.has(token)) {
      seen.add(token);
      chips.push(token);
    }
  }
  return chips;
}

/**
 * Wraps composer text into visual lines while preserving exact character offsets
 * so cursor placement is 100% accurate across newlines and wrapped lines.
 */
function layoutComposerLines(text: string, maxWidth: number): VisualLine[] {
  const width = Math.max(4, maxWidth);
  const lines: VisualLine[] = [];

  let paraStart = 0;
  while (paraStart <= text.length) {
    const nlIdx = text.indexOf("\n", paraStart);
    const paraEnd = nlIdx === -1 ? text.length : nlIdx;
    const para = text.slice(paraStart, paraEnd);

    if (para.length === 0) {
      lines.push({ text: "", start: paraStart, end: paraStart });
    } else {
      let lineStartRel = 0;
      let colWidth = 0;
      let i = 0;
      while (i < para.length) {
        const cp = para.codePointAt(i)!;
        const chLen = cp > 0xffff ? 2 : 1;
        const ch = para.slice(i, i + chLen);
        const chW = Math.max(1, stringDisplayWidth(ch));

        if (colWidth + chW > width && i > lineStartRel) {
          lines.push({
            text: para.slice(lineStartRel, i),
            start: paraStart + lineStartRel,
            end: paraStart + i,
          });
          lineStartRel = i;
          colWidth = 0;
        }
        colWidth += chW;
        i += chLen;
      }
      lines.push({
        text: para.slice(lineStartRel),
        start: paraStart + lineStartRel,
        end: paraEnd,
      });
    }

    if (nlIdx === -1) break;
    paraStart = nlIdx + 1;
  }

  return lines.length > 0 ? lines : [{ text: "", start: 0, end: 0 }];
}

function findCursorInLines(
  lines: VisualLine[],
  cursor: number
): { lineIndex: number; colOffset: number } {
  const clamped = Math.max(0, cursor);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (clamped >= line.start && clamped <= line.end) {
      // If cursor is exactly at the end of a soft-wrapped line (not newline),
      // prefer start of next visual line if next line starts at the same offset.
      if (clamped === line.end && i + 1 < lines.length && lines[i + 1]!.start === clamped) {
        return { lineIndex: i + 1, colOffset: 0 };
      }
      return { lineIndex: i, colOffset: clamped - line.start };
    }
  }
  const last = lines[lines.length - 1]!;
  return { lineIndex: lines.length - 1, colOffset: last.text.length };
}

function modeLabel(accent: ModeAccent): string {
  switch (accent) {
    case "lean":
      return "LEAN";
    case "full":
      return "FULL";
    case "cloud":
      return "CLOUD";
    case "shell":
      return "SHELL";
    case "info":
      return "INFO";
    case "warning":
      return "WARN";
  }
}

export interface ComposerImageHitbox {
  index: number;
  x: number;
  y: number;
  width: number;
}

let lastImageHitboxes: ComposerImageHitbox[] = [];

export function getComposerImageHitboxes(): readonly ComposerImageHitbox[] {
  return lastImageHitboxes;
}

export function formatImageLabel(imgPath: string, index: number): string {
  const base = path.basename(imgPath);
  if (/^clipboard-\d+\.(png|jpe?g|webp|gif|bmp)$/i.test(base)) {
    return `Image #${index + 1}`;
  }
  return truncateDisplay(base, 22);
}

function formatImageSize(imgPath: string): string | undefined {
  try {
    const bytes = fs.statSync(imgPath).size;
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${bytes} B`;
  } catch {
    return undefined;
  }
}

export function measureComposerHeight(state: TuiState, width: number): number {
  const textWidth = Math.max(8, width - 6);
  const topPad = 1;
  const agentIds = state.agents.map((a) => a.id);
  const chips = extractAttachedFiles(state.composer.text, agentIds);
  const imageChips = state.composer.attachedImages;
  // 1 row for attachment pills + 1 blank spacer row above input text
  const chipsRows = chips.length > 0 || imageChips.length > 0 ? 2 : 0;
  const visualLines = layoutComposerLines(state.composer.text, textWidth);
  const editorLines = Math.max(1, Math.min(MAX_EDITOR_LINES, visualLines.length));
  const midSpacer = 1;
  const metaRows = 1; // inside-box bottom metadata row
  const bottomGap = 1; // 1-row visual gap with ╹ cap on theme.background
  const hintRows = 1; // below-box hint row
  return topPad + chipsRows + editorLines + midSpacer + metaRows + bottomGap + hintRows;
}

export function renderComposer(
  buf: ScreenBuffer,
  rect: Rect,
  state: TuiState,
  theme: ThemeTokens
): { cursorPos: { x: number; y: number } | null } {
  lastImageHitboxes = [];
  if (rect.width <= 6 || rect.height < 3) {
    return { cursorPos: null };
  }

  const activeModel = state.models.find((m) => m.id === state.session.modelId);
  const activeAgent =
    state.agents.find((a) => a.id === state.session.agentId) ?? state.agents[0];
  const accent: ModeAccent = state.composer.shellMode
    ? "shell"
    : activeModel?.tier === "cloud"
      ? "cloud"
      : activeAgent
        ? activeAgent.accent
        : getActiveModeAccent(state.session.mode, activeModel, false);
  const modeColor = resolveModeColor(theme, accent);

  // Gracefully degrade internal padding when rect.height < 6
  const hasBottomGap = rect.height >= 5;
  const boxHeight = Math.max(2, rect.height - 1 - (hasBottomGap ? 1 : 0));
  const hasTopPad = boxHeight >= 4;
  const hasMidSpacer = boxHeight >= 3;

  const boxRect: Rect = {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: boxHeight,
  };
  const bg = theme.backgroundElement;

  buf.fillRect(boxRect, bg);
  buf.drawSplitBorderLeft(boxRect, modeColor, bg, !hasBottomGap);

  const textX = rect.x + 3;
  const textWidth = Math.max(8, rect.width - 6);
  const agentIds = state.agents.map((a) => a.id);
  const chips = extractAttachedFiles(state.composer.text, agentIds);
  const imageChips = state.composer.attachedImages;
  const minBoxForChips = (hasTopPad ? 1 : 0) + (hasMidSpacer ? 1 : 0) + 3;
  const hasChips = (chips.length > 0 || imageChips.length > 0) && boxHeight >= minBoxForChips;

  let editorStartY = boxRect.y + (hasTopPad ? 1 : 0);

  // Optional top screenshot & @file chips row (with 1-row spacer below)
  if (hasChips) {
    const pillBg = theme.backgroundMenu;
    const hintText = imageChips.length > 0 ? "⌫ remove" : "";
    const hintWidth = hintText ? stringDisplayWidth(hintText) : 0;
    const chipsBudget =
      hintWidth > 0 && textWidth > hintWidth + 18 ? textWidth - hintWidth - 2 : textWidth;

    let cursorX = textX;
    for (let i = 0; i < imageChips.length; i++) {
      if (cursorX > textX) cursorX += 1;
      const imgPath = imageChips[i]!;
      const label = formatImageLabel(imgPath, i);
      const sizeText = formatImageSize(imgPath);
      const pillSpans: StyledSpan[] = [
        { text: " ▣ ", style: { fg: theme.accent, bg: pillBg, bold: true } },
        { text: label, style: { fg: theme.text, bg: pillBg } },
        ...(sizeText
          ? [{ text: ` · ${sizeText}`, style: { fg: theme.textMuted, bg: pillBg } }]
          : []),
        { text: "  × ", style: { fg: theme.textMuted, bg: pillBg } },
      ];
      const pillW = pillSpans.reduce((acc, s) => acc + stringDisplayWidth(s.text), 0);
      const remaining = textX + chipsBudget - cursorX;
      if (remaining < 8) break;
      const drawn = buf.writeSpans(cursorX, editorStartY, pillSpans, remaining, pillBg);
      lastImageHitboxes.push({ index: i, x: cursorX, y: editorStartY, width: drawn });
      cursorX += drawn;
    }

    for (let i = 0; i < chips.length; i++) {
      if (cursorX > textX) cursorX += 1;
      const fileSpans: StyledSpan[] = [
        { text: ` @${chips[i]} `, style: { fg: theme.info, bg: pillBg } },
      ];
      const remaining = textX + chipsBudget - cursorX;
      if (remaining < 4) break;
      const drawn = buf.writeSpans(cursorX, editorStartY, fileSpans, remaining, pillBg);
      cursorX += drawn;
    }

    if (hintWidth > 0 && textWidth > hintWidth + 18) {
      const hintX = rect.x + rect.width - 3 - hintWidth;
      buf.writeText(hintX, editorStartY, hintText, { fg: theme.textMuted, bg }, hintWidth);
    }

    const hasChipSpacer = boxHeight >= minBoxForChips + 1;
    editorStartY += hasChipSpacer ? 2 : 1;
  }

  const metaY = boxRect.y + boxHeight - 1;
  const editorRows = Math.max(1, metaY - (hasMidSpacer ? 1 : 0) - editorStartY);

  let cursorPos: { x: number; y: number } | null = null;

  if (state.composer.text.length === 0) {
    const placeholder = state.composer.shellMode
      ? "Run shell command... (Esc to exit)"
      : "Ask anything... (@file, /commands, !shell)";
    buf.writeText(
      textX,
      editorStartY,
      truncateDisplay(placeholder, textWidth),
      { fg: theme.textMuted, bg },
      textWidth
    );
    if (state.modal === null) {
      cursorPos = { x: textX, y: editorStartY };
    }
  } else {
    const visualLines = layoutComposerLines(state.composer.text, textWidth);
    const { lineIndex, colOffset } = findCursorInLines(visualLines, state.composer.cursor);

    let viewStart = 0;
    if (visualLines.length > editorRows) {
      viewStart = Math.max(0, lineIndex - editorRows + 1);
      if (viewStart + editorRows > visualLines.length) {
        viewStart = Math.max(0, visualLines.length - editorRows);
      }
    }

    for (let row = 0; row < editorRows; row++) {
      const lineIdx = viewStart + row;
      const line = visualLines[lineIdx];
      if (!line) break;
      buf.writeText(
        textX,
        editorStartY + row,
        line.text,
        { fg: theme.text, bg },
        textWidth
      );
    }

    if (state.modal === null && lineIndex >= viewStart && lineIndex < viewStart + editorRows) {
      const activeLine = visualLines[lineIndex]!;
      const beforeCursor = activeLine.text.slice(0, colOffset);
      const displayCol = Math.min(textWidth - 1, stringDisplayWidth(beforeCursor));
      cursorPos = {
        x: textX + displayCol,
        y: editorStartY + (lineIndex - viewStart),
      };
    }
  }

  // Inside-box bottom metadata row
  const leftMetaSpans: StyledSpan[] = state.composer.shellMode
    ? [
        { text: modeLabel("shell"), style: { fg: modeColor, bold: true } },
        { text: "  ", style: { fg: theme.textMuted } },
        {
          text: activeModel?.label ?? state.session.modelId,
          style: { fg: theme.text },
        },
      ]
    : activeAgent
      ? [
          { text: activeAgent.name.toUpperCase(), style: { fg: modeColor, bold: true } },
          { text: ` [${state.session.mode.toUpperCase()}]`, style: { fg: theme.textMuted } },
          { text: "  ", style: { fg: theme.textMuted } },
          {
            text: activeModel?.label ?? state.session.modelId,
            style: { fg: theme.text },
          },
        ]
      : [
          { text: modeLabel(accent), style: { fg: modeColor, bold: true } },
          { text: "  ", style: { fg: theme.textMuted } },
          {
            text: activeModel?.label ?? state.session.modelId,
            style: { fg: theme.text },
          },
        ];
  if (activeModel?.provider) {
    leftMetaSpans.push({
      text: `  ${activeModel.provider}`,
      style: { fg: theme.textMuted },
    });
  }

  let rightMetaSpans: StyledSpan[];
  if (state.turnInFlight) {
    const frame = SPINNER_FRAMES[state.spinnerFrame % SPINNER_FRAMES.length]!;
    const elapsed =
      state.turnStartedAt !== undefined
        ? ` ${formatDuration(Math.max(0, Date.now() - state.turnStartedAt))}`
        : "";
    rightMetaSpans = [
      { text: `${frame} Generating...`, style: { fg: theme.primary, bold: true } },
      ...(elapsed ? [{ text: elapsed, style: { fg: theme.textMuted } }] : []),
    ];
  } else {
    const health = state.ollamaHealth ?? state.session.metrics.ollamaHealth;
    if (health?.reachable) {
      const proc = health.processor?.trim();
      const isFullGpu = proc ? /100%\s*gpu/i.test(proc) : true;
      const color = isFullGpu ? theme.success : theme.warning;
      rightMetaSpans = [
        { text: "● ", style: { fg: color } },
        { text: proc || "online", style: { fg: color } },
      ];
    } else {
      rightMetaSpans = [{ text: "○ offline", style: { fg: theme.error } }];
    }
  }

  const rightMetaWidth = rightMetaSpans.reduce(
    (sum, s) => sum + stringDisplayWidth(s.text),
    0
  );
  const drawRightMeta = rightMetaWidth + 12 <= textWidth;
  if (drawRightMeta) {
    const rightX = rect.x + rect.width - 3 - rightMetaWidth;
    buf.writeSpans(rightX, metaY, rightMetaSpans, rightMetaWidth, bg);
  }
  const leftMetaBudget = drawRightMeta
    ? Math.max(4, textWidth - rightMetaWidth - 2)
    : textWidth;
  buf.writeSpans(textX, metaY, leftMetaSpans, leftMetaBudget, bg);

  // Bottom padding/cap row on theme.background (1-row visual gap between card and hints)
  const hintBg = theme.background;
  if (hasBottomGap) {
    const gapY = boxRect.y + boxHeight;
    buf.fillRect({ x: rect.x, y: gapY, width: rect.width, height: 1 }, hintBg);
    buf.setCell(rect.x, gapY, "╹", { fg: modeColor, bg: hintBg });
  }

  // Below-box 1-row hint line on theme.background
  const hintY = rect.y + rect.height - 1;
  buf.fillRect({ x: rect.x, y: hintY, width: rect.width, height: 1 }, hintBg);

  let hintSpans: StyledSpan[];
  let rightAlignHints = false;
  if (state.leaderPending) {
    hintSpans = [
      { text: "LEADER: ", style: { fg: theme.primary, bold: true } },
      { text: LEADER_HINTS_LINE, style: { fg: theme.primary } },
    ];
  } else if (state.turnInFlight) {
    rightAlignHints = true;
    hintSpans = [
      { text: "esc", style: { fg: theme.text } },
      { text: " stop    ", style: { fg: theme.textMuted } },
      { text: "ctrl+x d", style: { fg: theme.text } },
      { text: " details    ", style: { fg: theme.textMuted } },
      { text: "ctrl+p", style: { fg: theme.text } },
      { text: " commands", style: { fg: theme.textMuted } },
    ];
  } else {
    rightAlignHints = true;
    hintSpans = [
      { text: "tab", style: { fg: theme.text } },
      { text: " agent    ", style: { fg: theme.textMuted } },
      { text: "ctrl+p", style: { fg: theme.text } },
      { text: " commands    ", style: { fg: theme.textMuted } },
      { text: "ctrl+x a", style: { fg: theme.text } },
      { text: " agents", style: { fg: theme.textMuted } },
    ];
  }

  const hintWidth = hintSpans.reduce((sum, s) => sum + stringDisplayWidth(s.text), 0);
  const maxHintWidth = Math.max(0, rect.width - 4);
  const hintX =
    rightAlignHints && hintWidth <= maxHintWidth
      ? Math.max(rect.x + 2, rect.x + rect.width - 3 - hintWidth)
      : rect.x + 2;
  buf.writeSpans(hintX, hintY, hintSpans, Math.max(0, rect.x + rect.width - 2 - hintX), hintBg);

  return { cursorPos };
}
