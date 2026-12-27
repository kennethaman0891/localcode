import type { Rect, ThemeTokens, TuiState } from "../types.js";
import {
  type ScreenBuffer,
  stringDisplayWidth,
  truncateDisplay,
} from "../buffer.js";
import { measureComposerHeight, renderComposer } from "../components/composer.js";
import { renderPopover } from "../components/popover.js";
import { renderFooter } from "./footer.js";

export const HOME_TIPS: readonly string[] = [
  "Type @file to attach workspace files to your prompt.",
  "Press tab to cycle between primary local agents.",
  "Press ctrl+p for commands or ctrl+x m for models.",
  "Start a prompt with ! to run a quick shell command.",
  "Press ctrl+x u to undo or ctrl+x g for checkpoints.",
  "Press ctrl+x l to resume any previous session.",
];

const WORDMARK_LEFT = [
  "█   ▄▀▀▄ ▄▀▀▀ ▄▀▀▄ █   ",
  "█   █  █ █    █▀▀█ █   ",
  "▀▀▀  ▀▀   ▀▀▀ ▀  ▀ ▀▀▀ ",
] as const;

const WORDMARK_RIGHT = [
  "▄▀▀▀ ▄▀▀▄ █▀▀▄ █▀▀▀",
  "█    █  █ █  █ █▀▀ ",
  " ▀▀▀  ▀▀  ▀▀▀  ▀▀▀▀",
] as const;

const WORDMARK_WIDTH =
  stringDisplayWidth(WORDMARK_LEFT[0]) + stringDisplayWidth(WORDMARK_RIGHT[0]);

export function renderHomeScreen(
  buf: ScreenBuffer,
  state: TuiState,
  theme: ThemeTokens
): { cursorPos: { x: number; y: number } | null; composerRect: Rect } {
  const bg = theme.background;
  buf.fillRect({ x: 0, y: 0, width: buf.width, height: buf.height }, bg);

  const footerHeight = 1;
  const availHeight = Math.max(6, buf.height - footerHeight);
  const maxWidth = Math.min(buf.width, Math.max(30, Math.min(80, buf.width - 8)));
  const startX = Math.max(0, Math.floor((buf.width - maxWidth) / 2));

  const useBlockLogo = maxWidth >= WORDMARK_WIDTH && availHeight >= 13;
  const logoHeight = useBlockLogo ? 3 : 1;
  const logoGap = availHeight >= 18 ? 3 : availHeight >= 13 ? 2 : 1;
  const composerHeight = Math.min(
    measureComposerHeight(state, maxWidth),
    Math.max(1, availHeight - (logoHeight + 2))
  );
  const tipGap = availHeight >= 16 ? 2 : 1;
  const tipHeight = 1;

  const totalStackHeight = logoHeight + logoGap + composerHeight + tipGap + tipHeight;
  const stackTop = Math.max(1, Math.floor((availHeight - totalStackHeight) / 2));

  // 1. Wordmark
  if (useBlockLogo) {
    const logoX = Math.max(0, Math.floor((buf.width - WORDMARK_WIDTH) / 2));
    for (let i = 0; i < 3; i++) {
      buf.writeSpans(
        logoX,
        stackTop + i,
        [
          { text: WORDMARK_LEFT[i]!, style: { fg: theme.text, bold: true } },
          { text: WORDMARK_RIGHT[i]!, style: { fg: theme.secondary, bold: true } },
        ],
        WORDMARK_WIDTH,
        bg
      );
    }
  } else {
    const compactTitle = "localcode";
    const titleX = Math.max(0, Math.floor((buf.width - compactTitle.length) / 2));
    buf.writeSpans(
      titleX,
      stackTop,
      [
        { text: "local", style: { fg: theme.text, bold: true } },
        { text: "code", style: { fg: theme.secondary, bold: true } },
      ],
      compactTitle.length,
      bg
    );
  }

  // 2. Centered Prompt Composer
  const minComposerY = stackTop + logoHeight + 1;
  const maxComposerY = Math.max(minComposerY, availHeight - composerHeight - 1);
  const composerY = Math.min(
    Math.max(minComposerY, stackTop + logoHeight + logoGap),
    maxComposerY
  );
  const composerRect: Rect = {
    x: startX,
    y: composerY,
    width: maxWidth,
    height: Math.max(1, Math.min(composerHeight, availHeight - composerY)),
  };
  const { cursorPos } = renderComposer(buf, composerRect, state, theme);

  // 3. Single muted rotating tip line centered below composer hints
  const tipY = composerRect.y + composerRect.height + tipGap;
  if (tipY < availHeight) {
    const tip = HOME_TIPS[Math.abs(state.tipIndex) % HOME_TIPS.length] ?? HOME_TIPS[0]!;
    const prefix = "● Tip: ";
    const tipBudget = Math.max(0, maxWidth - 4 - stringDisplayWidth(prefix));
    const truncatedTip = truncateDisplay(tip, tipBudget);
    const totalTipWidth = stringDisplayWidth(prefix) + stringDisplayWidth(truncatedTip);
    const tipX = startX + Math.max(2, Math.floor((maxWidth - totalTipWidth) / 2));
    buf.writeSpans(
      tipX,
      tipY,
      [
        { text: "● ", style: { fg: theme.primary } },
        { text: "Tip: ", style: { fg: theme.textMuted, bold: true } },
        { text: truncatedTip, style: { fg: theme.textMuted } },
      ],
      Math.max(0, startX + maxWidth - tipX),
      bg
    );
  }

  // 4. Upward popover if open
  if (state.popover) {
    renderPopover(buf, composerRect, state, theme);
  }

  // 5. Full-width footer on bottom row
  renderFooter(
    buf,
    { x: 0, y: buf.height - 1, width: buf.width, height: 1 },
    state,
    theme
  );

  return { cursorPos, composerRect };
}
