import type {
  ColorValue,
  PendingApproval,
  PendingLoopPause,
  StyledLine,
  StyledSpan,
  ThemeTokens,
} from "../types.js";
import { stringDisplayWidth, truncateDisplay, wrapText } from "../buffer.js";
import { renderDiffLines, summarizeToolTarget } from "./tools.js";

function cardLine(
  barColor: ColorValue,
  theme: ThemeTokens,
  spans: StyledSpan[],
  rowBg: ColorValue = theme.backgroundPanel
): StyledLine {
  if (spans.length === 0) {
    return {
      spans: [{ text: "┃", style: { fg: barColor, bg: theme.backgroundPanel } }],
      bg: rowBg,
    };
  }
  return {
    spans: [{ text: "┃  ", style: { fg: barColor, bg: theme.backgroundPanel } }, ...spans],
    bg: rowBg,
  };
}

function renderButtonRows(
  labels: string[],
  selectedIndex: number,
  activeBg: ColorValue,
  barColor: ColorValue,
  innerWidth: number,
  theme: ThemeTokens
): StyledLine[] {
  const rows: StyledLine[] = [];
  let currentSpans: StyledSpan[] = [];
  let currentWidth = 0;

  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    const btnWidth = stringDisplayWidth(label);
    const sepWidth = currentWidth > 0 ? 2 : 0;

    if (currentWidth > 0 && currentWidth + sepWidth + btnWidth > innerWidth) {
      rows.push(cardLine(barColor, theme, currentSpans));
      currentSpans = [];
      currentWidth = 0;
    }

    if (currentWidth > 0) {
      currentSpans.push({ text: "  ", style: { bg: theme.backgroundPanel } });
      currentWidth += 2;
    }

    const isSelected = i === selectedIndex;
    currentSpans.push({
      text: label,
      style: isSelected
        ? { fg: theme.background, bg: activeBg, bold: true }
        : { fg: theme.text, bg: theme.backgroundElement },
    });
    currentWidth += btnWidth;
  }

  if (currentSpans.length > 0) {
    rows.push(cardLine(barColor, theme, currentSpans));
  }

  return rows;
}

export function renderApprovalCardLines(
  approval: PendingApproval,
  width: number,
  theme: ThemeTokens,
  diffStyle: "auto" | "unified" | "split"
): StyledLine[] {
  const safeWidth = Math.max(24, width);
  const innerWidth = Math.max(16, safeWidth - 4);
  const barColor = theme.warning;
  const out: StyledLine[] = [];

  // Top tinted padding row
  out.push(cardLine(barColor, theme, []));

  const target = summarizeToolTarget(approval.tool);
  const prefixTitle = "⚠ Approval Required";
  const sep = " · ";
  const toolPart = target ? `${approval.tool.name} ${target}` : approval.tool.name;
  const maxToolWidth = Math.max(
    8,
    innerWidth - stringDisplayWidth(prefixTitle) - stringDisplayWidth(sep)
  );
  const fittedTool = truncateDisplay(toolPart, maxToolWidth, "…");

  out.push(
    cardLine(barColor, theme, [
      { text: prefixTitle, style: { fg: theme.warning, bg: theme.backgroundPanel, bold: true } },
      { text: sep, style: { fg: theme.textMuted, bg: theme.backgroundPanel } },
      { text: fittedTool, style: { fg: theme.text, bg: theme.backgroundPanel, bold: true } },
    ])
  );

  // Preview section: diff or command
  if (approval.diff) {
    const diffLines = renderDiffLines(approval.diff, innerWidth, theme, diffStyle, 18);
    for (const dl of diffLines) {
      out.push(cardLine(barColor, theme, dl.spans, dl.bg ?? theme.backgroundPanel));
    }
  } else if (approval.tool.name === "run_command") {
    const cmd =
      typeof approval.tool.args.command === "string"
        ? approval.tool.args.command
        : target;
    const wrapped = wrapText(`$ ${cmd}`, innerWidth);
    for (let i = 0; i < Math.min(wrapped.length, 6); i++) {
      const line = wrapped[i];
      if (i === 0 && line.startsWith("$ ")) {
        out.push(
          cardLine(barColor, theme, [
            { text: "$ ", style: { fg: theme.accent, bg: theme.backgroundElement, bold: true } },
            { text: line.slice(2), style: { fg: theme.text, bg: theme.backgroundElement } },
          ])
        );
      } else {
        out.push(
          cardLine(barColor, theme, [
            { text: line, style: { fg: theme.text, bg: theme.backgroundElement } },
          ])
        );
      }
    }
  }

  // Subtle spacer inside card
  out.push(cardLine(barColor, theme, []));

  // 3 horizontal interactive buttons
  const buttons = [
    "[ Allow once (y) ]",
    "[ Always allow session (a) ]",
    "[ Reject (n) ]",
  ];
  const activeBg = approval.selectedOption === 2 ? theme.error : theme.warning;
  out.push(
    ...renderButtonRows(
      buttons,
      approval.selectedOption,
      activeBg,
      barColor,
      innerWidth,
      theme
    )
  );

  // Hint row
  const hint = truncateDisplay("←/→ select · Enter confirm · y/a/n quick", innerWidth, "…");
  out.push(
    cardLine(barColor, theme, [
      { text: hint, style: { fg: theme.textMuted, bg: theme.backgroundPanel } },
    ])
  );

  // Bottom SplitBorder cap
  out.push({
    spans: [{ text: "╹", style: { fg: barColor } }],
    bg: theme.background,
  });

  return out;
}

export function renderLoopGuardCardLines(
  loop: PendingLoopPause,
  width: number,
  theme: ThemeTokens
): StyledLine[] {
  const safeWidth = Math.max(24, width);
  const innerWidth = Math.max(16, safeWidth - 4);
  const barColor = theme.error;
  const out: StyledLine[] = [];

  // Top tinted padding row
  out.push(cardLine(barColor, theme, []));

  const strikes = loop.payload.strikeCount;
  const strikeLabel = `${strikes} ${strikes === 1 ? "strike" : "strikes"}`;
  out.push(
    cardLine(barColor, theme, [
      { text: "⚠ Loop Guard Paused", style: { fg: theme.error, bg: theme.backgroundPanel, bold: true } },
      { text: " · ", style: { fg: theme.textMuted, bg: theme.backgroundPanel } },
      { text: strikeLabel, style: { fg: theme.warning, bg: theme.backgroundPanel, bold: true } },
    ])
  );

  // Reason
  if (loop.payload.reason) {
    for (const line of wrapText(loop.payload.reason, innerWidth)) {
      out.push(
        cardLine(barColor, theme, [
          { text: line, style: { fg: theme.text, bg: theme.backgroundPanel } },
        ])
      );
    }
  }

  // Error signature
  if (loop.payload.errorSignature) {
    const sigLines = wrapText(`Signature: ${loop.payload.errorSignature}`, innerWidth);
    for (const line of sigLines.slice(0, 3)) {
      out.push(
        cardLine(barColor, theme, [
          { text: line, style: { fg: theme.textMuted, bg: theme.backgroundPanel } },
        ])
      );
    }
  }

  // Subtle spacer inside card
  out.push(cardLine(barColor, theme, []));

  // 3 horizontal interactive buttons
  const buttons = [
    "[ 1 Reset Fresh ]",
    "[ 2 Escalate to Cloud ]",
    "[ 3 Stop ]",
  ];
  const activeBg = loop.selectedOption === 1 ? theme.primary : theme.error;
  out.push(
    ...renderButtonRows(
      buttons,
      loop.selectedOption,
      activeBg,
      barColor,
      innerWidth,
      theme
    )
  );

  // Hint row
  const hint = truncateDisplay("←/→ select · Enter confirm · 1/2/3 quick", innerWidth, "…");
  out.push(
    cardLine(barColor, theme, [
      { text: hint, style: { fg: theme.textMuted, bg: theme.backgroundPanel } },
    ])
  );

  // Bottom SplitBorder cap
  out.push({
    spans: [{ text: "╹", style: { fg: barColor } }],
    bg: theme.background,
  });

  return out;
}
