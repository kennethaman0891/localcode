import type { ProposedDiff } from "@localcode/core";
import type { ColorValue, StyledLine, StyledSpan, ThemeTokens, ToolRecord } from "../types.js";
import { stringDisplayWidth, truncateDisplay, wrapText } from "../buffer.js";

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function getStringArg(args: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return "";
}

export function summarizeToolTarget(tool: { name: string; args: Record<string, unknown> }): string {
  const args = tool.args ?? {};
  switch (tool.name) {
    case "read_file": {
      const path = getStringArg(args, ["path", "filePath", "file"]);
      const start = typeof args.startLine === "number" ? args.startLine : typeof args.offset === "number" ? args.offset : undefined;
      const end = typeof args.endLine === "number" ? args.endLine : typeof args.limit === "number" && start !== undefined ? start + args.limit : undefined;
      if (path && start !== undefined && end !== undefined) {
        return `${path}:${start}-${end}`;
      }
      if (path && start !== undefined) {
        return `${path}:${start}`;
      }
      return path || "(file)";
    }
    case "edit_file": {
      return getStringArg(args, ["path", "filePath", "file"]) || "(file)";
    }
    case "search_files": {
      const pattern = getStringArg(args, ["pattern", "query", "regex"]);
      const dir = getStringArg(args, ["path", "dir", "directory"]);
      if (pattern && dir) return `"${pattern}" in ${dir}`;
      if (pattern) return `"${pattern}"`;
      if (dir) return dir;
      return "(search)";
    }
    case "run_command": {
      const cmd = getStringArg(args, ["command", "cmd"]);
      return cmd.replace(/\s+/g, " ") || "(command)";
    }
    default: {
      for (const val of Object.values(args)) {
        if (typeof val === "string" && val.trim().length > 0) {
          return val.trim().replace(/\s+/g, " ");
        }
      }
      return "";
    }
  }
}

interface ParsedDiffRow {
  kind: "hunk" | "context" | "delete" | "insert";
  oldLine?: number;
  newLine?: number;
  text: string;
}

function parseUnifiedDiff(unifiedDiff: string): ParsedDiffRow[] {
  const rows: ParsedDiffRow[] = [];
  const rawLines = unifiedDiff.replace(/\r\n/g, "\n").split("\n");
  let oldNum = 1;
  let newNum = 1;
  let inHunk = false;

  for (const line of rawLines) {
    if (!inHunk && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      const match = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/);
      if (match) {
        oldNum = Number.parseInt(match[1], 10);
        newNum = Number.parseInt(match[2], 10);
      }
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("+")) {
      rows.push({ kind: "insert", newLine: newNum++, text: line.slice(1) });
      continue;
    }
    if (line.startsWith("-")) {
      rows.push({ kind: "delete", oldLine: oldNum++, text: line.slice(1) });
      continue;
    }
    if (line.startsWith(" ")) {
      rows.push({
        kind: "context",
        oldLine: oldNum++,
        newLine: newNum++,
        text: line.slice(1),
      });
      continue;
    }
    if (line.startsWith("\\ No newline")) {
      rows.push({ kind: "context", text: line });
    }
  }

  return rows;
}

function padRightDisplay(text: string, targetWidth: number): string {
  const w = stringDisplayWidth(text);
  if (w >= targetWidth) return truncateDisplay(text, targetWidth, "…");
  return text + " ".repeat(targetWidth - w);
}

function formatLineNum(num: number | undefined, colWidth: number): string {
  if (num === undefined) return " ".repeat(colWidth);
  const str = String(num);
  return str.length >= colWidth ? str.slice(-colWidth) : " ".repeat(colWidth - str.length) + str;
}

function renderSplitHalf(
  lineNum: number | undefined,
  marker: " " | "-" | "+",
  text: string,
  halfWidth: number,
  gutterWidth: number,
  bg: ColorValue,
  markerColor: ColorValue,
  textColor: ColorValue,
  theme: ThemeTokens
): StyledSpan[] {
  const numStr = `${formatLineNum(lineNum, gutterWidth)} `;
  const prefixWidth = gutterWidth + 3; // num + space + marker + space
  const contentWidth = Math.max(1, halfWidth - prefixWidth);
  const cleanText = text.replace(/\t/g, "  ");
  const fitted = padRightDisplay(cleanText, contentWidth);

  return [
    { text: numStr, style: { fg: theme.diffLineNumber, bg } },
    { text: `${marker} `, style: { fg: markerColor, bg } },
    { text: fitted, style: { fg: textColor, bg } },
  ];
}

function renderSplitDiffRows(
  rows: ParsedDiffRow[],
  width: number,
  theme: ThemeTokens
): StyledLine[] {
  const out: StyledLine[] = [];
  const halfWidth = Math.max(12, Math.floor((width - 1) / 2));
  const rightWidth = Math.max(12, width - 1 - halfWidth);

  let maxLineNo = 99;
  for (const r of rows) {
    if (r.oldLine && r.oldLine > maxLineNo) maxLineNo = r.oldLine;
    if (r.newLine && r.newLine > maxLineNo) maxLineNo = r.newLine;
  }
  const gutterWidth = Math.min(5, Math.max(3, String(maxLineNo).length));

  let i = 0;
  while (i < rows.length) {
    const row = rows[i];

    if (row.kind === "hunk") {
      out.push({
        spans: [
          {
            text: padRightDisplay(row.text, width),
            style: { fg: theme.info, bg: theme.backgroundPanel, dim: true },
          },
        ],
        bg: theme.backgroundPanel,
      });
      i++;
      continue;
    }

    if (row.kind === "context") {
      const leftSpans = renderSplitHalf(
        row.oldLine,
        " ",
        row.text,
        halfWidth,
        gutterWidth,
        theme.backgroundPanel,
        theme.textMuted,
        theme.textMuted,
        theme
      );
      const rightSpans = renderSplitHalf(
        row.newLine,
        " ",
        row.text,
        rightWidth,
        gutterWidth,
        theme.backgroundPanel,
        theme.textMuted,
        theme.textMuted,
        theme
      );
      out.push({
        spans: [
          ...leftSpans,
          { text: "│", style: { fg: theme.borderSubtle, bg: theme.backgroundPanel } },
          ...rightSpans,
        ],
        bg: theme.backgroundPanel,
      });
      i++;
      continue;
    }

    // Group adjacent deletes and inserts so they align side-by-side
    const deletes: ParsedDiffRow[] = [];
    const inserts: ParsedDiffRow[] = [];
    while (i < rows.length && (rows[i].kind === "delete" || rows[i].kind === "insert")) {
      if (rows[i].kind === "delete") deletes.push(rows[i]);
      else inserts.push(rows[i]);
      i++;
    }

    const pairCount = Math.max(deletes.length, inserts.length);
    for (let k = 0; k < pairCount; k++) {
      const del = deletes[k];
      const ins = inserts[k];

      const leftSpans = del
        ? renderSplitHalf(
            del.oldLine,
            "-",
            del.text,
            halfWidth,
            gutterWidth,
            theme.diffRemovedBg,
            theme.diffRemoved,
            theme.text,
            theme
          )
        : [
            {
              text: " ".repeat(halfWidth),
              style: { bg: theme.backgroundPanel },
            },
          ];

      const rightSpans = ins
        ? renderSplitHalf(
            ins.newLine,
            "+",
            ins.text,
            rightWidth,
            gutterWidth,
            theme.diffAddedBg,
            theme.diffAdded,
            theme.text,
            theme
          )
        : [
            {
              text: " ".repeat(rightWidth),
              style: { bg: theme.backgroundPanel },
            },
          ];

      out.push({
        spans: [
          ...leftSpans,
          { text: "│", style: { fg: theme.borderSubtle, bg: theme.backgroundPanel } },
          ...rightSpans,
        ],
        bg: theme.backgroundPanel,
      });
    }
  }

  return out;
}

function renderUnifiedDiffRows(
  rows: ParsedDiffRow[],
  width: number,
  theme: ThemeTokens
): StyledLine[] {
  const out: StyledLine[] = [];

  let maxLineNo = 99;
  for (const r of rows) {
    if (r.oldLine && r.oldLine > maxLineNo) maxLineNo = r.oldLine;
    if (r.newLine && r.newLine > maxLineNo) maxLineNo = r.newLine;
  }
  const gutterWidth = Math.min(5, Math.max(3, String(maxLineNo).length));
  const prefixWidth = gutterWidth * 2 + 4; // old + ' ' + new + ' ' + marker + ' '
  const contentWidth = Math.max(4, width - prefixWidth);

  for (const row of rows) {
    if (row.kind === "hunk") {
      out.push({
        spans: [
          {
            text: padRightDisplay(row.text, width),
            style: { fg: theme.info, bg: theme.backgroundPanel, dim: true },
          },
        ],
        bg: theme.backgroundPanel,
      });
      continue;
    }

    const oldStr = formatLineNum(row.oldLine, gutterWidth);
    const newStr = formatLineNum(row.newLine, gutterWidth);
    const cleanText = row.text.replace(/\t/g, "  ");
    const fitted = padRightDisplay(cleanText, contentWidth);

    if (row.kind === "insert") {
      out.push({
        spans: [
          { text: `${oldStr} ${newStr} `, style: { fg: theme.diffLineNumber, bg: theme.diffAddedBg } },
          { text: "+ ", style: { fg: theme.diffAdded, bg: theme.diffAddedBg } },
          { text: fitted, style: { fg: theme.text, bg: theme.diffAddedBg } },
        ],
        bg: theme.diffAddedBg,
      });
    } else if (row.kind === "delete") {
      out.push({
        spans: [
          { text: `${oldStr} ${newStr} `, style: { fg: theme.diffLineNumber, bg: theme.diffRemovedBg } },
          { text: "- ", style: { fg: theme.diffRemoved, bg: theme.diffRemovedBg } },
          { text: fitted, style: { fg: theme.text, bg: theme.diffRemovedBg } },
        ],
        bg: theme.diffRemovedBg,
      });
    } else {
      out.push({
        spans: [
          { text: `${oldStr} ${newStr} `, style: { fg: theme.diffLineNumber, bg: theme.backgroundPanel } },
          { text: "  ", style: { fg: theme.textMuted, bg: theme.backgroundPanel } },
          { text: fitted, style: { fg: theme.textMuted, bg: theme.backgroundPanel } },
        ],
        bg: theme.backgroundPanel,
      });
    }
  }

  return out;
}

export function renderDiffLines(
  diff: ProposedDiff,
  width: number,
  theme: ThemeTokens,
  diffStyle: "auto" | "unified" | "split",
  maxLines?: number
): StyledLine[] {
  const safeWidth = Math.max(20, width);
  if (!diff.unifiedDiff || diff.unifiedDiff.trim().length === 0) {
    return [
      {
        spans: [{ text: "(no diff changes)", style: { fg: theme.textMuted, bg: theme.backgroundPanel, italic: true } }],
        bg: theme.backgroundPanel,
      },
    ];
  }

  const rows = parseUnifiedDiff(diff.unifiedDiff);
  if (rows.length === 0) {
    return [
      {
        spans: [{ text: "(no diff hunks)", style: { fg: theme.textMuted, bg: theme.backgroundPanel, italic: true } }],
        bg: theme.backgroundPanel,
      },
    ];
  }

  const useSplit = diffStyle === "split" || (diffStyle === "auto" && safeWidth >= 96);
  const rendered = useSplit
    ? renderSplitDiffRows(rows, safeWidth, theme)
    : renderUnifiedDiffRows(rows, safeWidth, theme);

  if (maxLines !== undefined && maxLines > 1 && rendered.length > maxLines) {
    const visible = rendered.slice(0, maxLines - 1);
    const remaining = rendered.length - visible.length;
    visible.push({
      spans: [
        {
          text: `… ${remaining} more diff lines`,
          style: { fg: theme.textMuted, bg: theme.backgroundPanel, italic: true },
        },
      ],
      bg: theme.backgroundPanel,
    });
    return visible;
  }

  return rendered;
}

function getStatusIndicator(
  status: ToolRecord["status"],
  spinnerFrame: number,
  theme: ThemeTokens
): { icon: string; color: ColorValue } {
  if (status === "running") {
    return {
      icon: SPINNER_FRAMES[Math.abs(spinnerFrame) % SPINNER_FRAMES.length],
      color: theme.info,
    };
  }
  if (status === "error") {
    return { icon: "✗", color: theme.error };
  }
  return { icon: "✓", color: theme.success };
}

function renderInlineTool(
  tool: ToolRecord,
  width: number,
  theme: ThemeTokens,
  opts: { showDetails: boolean; spinnerFrame: number }
): StyledLine[] {
  const out: StyledLine[] = [];
  const { icon, color } = getStatusIndicator(tool.status, opts.spinnerFrame, theme);
  const verb = tool.name === "read_file" ? "Read" : "Search";
  const target = summarizeToolTarget(tool);
  const duration = formatDuration(tool.durationMs);
  const durationSuffix = duration ? `  ${duration}` : "";

  const fixedWidth = 2 + stringDisplayWidth(verb) + 1 + stringDisplayWidth(durationSuffix);
  const maxTargetWidth = Math.max(8, width - fixedWidth);
  const fittedTarget = truncateDisplay(target, maxTargetWidth, "…");

  const headerSpans: StyledSpan[] = [
    { text: `${icon} `, style: { fg: color } },
    { text: `${verb} `, style: { fg: theme.textMuted } },
    { text: fittedTarget, style: { fg: theme.text } },
  ];
  if (durationSuffix) {
    headerSpans.push({ text: durationSuffix, style: { fg: theme.textMuted } });
  }
  out.push({ spans: headerSpans, bg: theme.background });

  const shouldExpand = opts.showDetails || tool.status === "error";
  if (shouldExpand && tool.output && tool.output.trim().length > 0) {
    const maxExcerptLines = 14;
    const rawLines = tool.output.replace(/\r\n/g, "\n").split("\n");
    const barColor = tool.status === "error" ? theme.error : theme.borderSubtle;
    const textColor = tool.status === "error" ? theme.error : theme.textMuted;
    const innerWidth = Math.max(8, width - 4);

    const wrappedAll: string[] = [];
    for (const raw of rawLines) {
      const wrapped = wrapText(raw, innerWidth);
      for (const w of wrapped) wrappedAll.push(w);
      if (wrappedAll.length > maxExcerptLines + 20) break;
    }

    const limit = Math.min(wrappedAll.length, maxExcerptLines);
    for (let i = 0; i < limit; i++) {
      out.push({
        spans: [
          { text: "  ", style: { bg: theme.background } },
          { text: "│ ", style: { fg: barColor, bg: theme.backgroundPanel } },
          { text: wrappedAll[i], style: { fg: textColor, bg: theme.backgroundPanel } },
        ],
        bg: theme.backgroundPanel,
      });
    }

    if (rawLines.length > maxExcerptLines || wrappedAll.length > maxExcerptLines) {
      const moreCount = Math.max(rawLines.length - maxExcerptLines, wrappedAll.length - maxExcerptLines);
      out.push({
        spans: [
          { text: "  ", style: { bg: theme.background } },
          { text: "│ ", style: { fg: barColor, bg: theme.backgroundPanel } },
          {
            text: `… ${moreCount} more lines`,
            style: { fg: theme.textMuted, bg: theme.backgroundPanel, italic: true },
          },
        ],
        bg: theme.backgroundPanel,
      });
    }
  }

  return out;
}

function prefixBlockLine(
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

function renderBlockTool(
  tool: ToolRecord,
  width: number,
  theme: ThemeTokens,
  opts: { showDetails: boolean; diffStyle: "auto" | "unified" | "split"; spinnerFrame: number }
): StyledLine[] {
  const out: StyledLine[] = [];
  const { icon, color } = getStatusIndicator(tool.status, opts.spinnerFrame, theme);
  const innerWidth = Math.max(12, width - 4);
  const duration = formatDuration(tool.durationMs);
  const target = summarizeToolTarget(tool);

  // Top tinted padding row inside backgroundPanel
  out.push(prefixBlockLine(color, theme, []));

  if (tool.name === "edit_file") {
    const added = tool.diff?.addedLines ?? 0;
    const removed = tool.diff?.removedLines ?? 0;
    const statText = tool.diff ? `  +${added} -${removed}` : "";
    const durText = duration ? `  ${duration}` : "";
    const fixed = 2 + 5 + stringDisplayWidth(statText) + stringDisplayWidth(durText);
    const fittedPath = truncateDisplay(target, Math.max(8, innerWidth - fixed), "…");

    const headerSpans: StyledSpan[] = [
      { text: `${icon} `, style: { fg: color, bg: theme.backgroundPanel } },
      { text: "Edit ", style: { fg: theme.textMuted, bg: theme.backgroundPanel, bold: true } },
      { text: fittedPath, style: { fg: theme.text, bg: theme.backgroundPanel, bold: true } },
    ];
    if (tool.diff) {
      headerSpans.push({ text: "  ", style: { bg: theme.backgroundPanel } });
      headerSpans.push({ text: `+${added}`, style: { fg: theme.diffAdded, bg: theme.backgroundPanel } });
      headerSpans.push({ text: " ", style: { bg: theme.backgroundPanel } });
      headerSpans.push({ text: `-${removed}`, style: { fg: theme.diffRemoved, bg: theme.backgroundPanel } });
    }
    if (durText) {
      headerSpans.push({ text: durText, style: { fg: theme.textMuted, bg: theme.backgroundPanel } });
    }
    out.push(prefixBlockLine(color, theme, headerSpans));

    if (tool.diff) {
      const diffMax = opts.showDetails ? 200 : 28;
      const diffLines = renderDiffLines(tool.diff, innerWidth, theme, opts.diffStyle, diffMax);
      for (const dl of diffLines) {
        out.push(prefixBlockLine(color, theme, dl.spans, dl.bg ?? theme.backgroundPanel));
      }
    } else if (tool.output && tool.output.trim().length > 0) {
      const textColor = tool.status === "error" ? theme.error : theme.textMuted;
      for (const raw of tool.output.replace(/\r\n/g, "\n").split("\n").slice(0, 12)) {
        for (const wrapped of wrapText(raw, innerWidth)) {
          out.push(
            prefixBlockLine(color, theme, [
              { text: wrapped, style: { fg: textColor, bg: theme.backgroundPanel } },
            ])
          );
        }
      }
    }
  } else {
    // run_command
    const durText = duration ? `  ${duration}` : "";
    const statusLabel = tool.status === "running" ? "  running" : tool.status === "error" ? "  failed" : "";
    const fixed = 2 + 2 + stringDisplayWidth(statusLabel) + stringDisplayWidth(durText);
    const fittedCmd = truncateDisplay(target, Math.max(8, innerWidth - fixed), "…");

    const headerSpans: StyledSpan[] = [
      { text: `${icon} `, style: { fg: color, bg: theme.backgroundPanel } },
      { text: "$ ", style: { fg: theme.accent, bg: theme.backgroundPanel, bold: true } },
      { text: fittedCmd, style: { fg: theme.text, bg: theme.backgroundPanel, bold: true } },
    ];
    if (statusLabel) {
      headerSpans.push({ text: statusLabel, style: { fg: color, bg: theme.backgroundPanel } });
    }
    if (durText) {
      headerSpans.push({ text: durText, style: { fg: theme.textMuted, bg: theme.backgroundPanel } });
    }
    out.push(prefixBlockLine(color, theme, headerSpans));

    if (tool.output && tool.output.trim().length > 0) {
      const maxOutputLines = opts.showDetails ? 40 : 12;
      const rawLines = tool.output.replace(/\r\n/g, "\n").split("\n");
      // Trim trailing empty line
      while (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
        rawLines.pop();
      }
      const wrappedAll: string[] = [];
      for (const raw of rawLines) {
        const wrapped = wrapText(raw, innerWidth);
        for (const w of wrapped) wrappedAll.push(w);
        if (wrappedAll.length > maxOutputLines + 20) break;
      }

      const textColor = tool.status === "error" ? theme.error : theme.textMuted;
      const limit = Math.min(wrappedAll.length, maxOutputLines);
      for (let i = 0; i < limit; i++) {
        out.push(
          prefixBlockLine(color, theme, [
            { text: wrappedAll[i], style: { fg: textColor, bg: theme.backgroundPanel } },
          ])
        );
      }

      if (rawLines.length > maxOutputLines || wrappedAll.length > maxOutputLines) {
        const more = Math.max(rawLines.length - maxOutputLines, wrappedAll.length - maxOutputLines);
        const hint = opts.showDetails ? "" : " (ctrl+x d to expand)";
        out.push(
          prefixBlockLine(color, theme, [
            {
              text: `… ${more} more lines${hint}`,
              style: { fg: theme.textMuted, bg: theme.backgroundPanel, italic: true },
            },
          ])
        );
      }
    }
  }

  // OpenCode SplitBorder bottom cap
  out.push({
    spans: [{ text: "╹", style: { fg: color } }],
    bg: theme.background,
  });

  return out;
}

export function renderToolRecordLines(
  tool: ToolRecord,
  width: number,
  theme: ThemeTokens,
  opts: {
    showDetails: boolean;
    diffStyle: "auto" | "unified" | "split";
    spinnerFrame: number;
  }
): StyledLine[] {
  const safeWidth = Math.max(20, width);
  if (tool.name === "read_file" || tool.name === "search_files") {
    return renderInlineTool(tool, safeWidth, theme, {
      showDetails: opts.showDetails,
      spinnerFrame: opts.spinnerFrame,
    });
  }
  return renderBlockTool(tool, safeWidth, theme, opts);
}
