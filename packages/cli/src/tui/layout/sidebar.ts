import os from "node:os";
import path from "node:path";
import type { Rect, StyledSpan, ThemeTokens, TuiState } from "../types.js";
import {
  type ScreenBuffer,
  stringDisplayWidth,
  truncateDisplay,
  wrapText,
} from "../buffer.js";
import { formatTokens } from "../../ansi.js";

export const SIDEBAR_WIDTH = 42;

function shortenPath(dir: string): string {
  const home = os.homedir();
  if (home && (dir === home || dir.startsWith(home + path.sep))) {
    return `~${dir.slice(home.length)}`;
  }
  return dir;
}

function shortenFilePath(filePath: string, maxWidth: number): string {
  if (stringDisplayWidth(filePath) <= maxWidth) return filePath;
  const parts = filePath.split(/[\\/]/);
  if (parts.length <= 2) return truncateDisplay(filePath, maxWidth);
  const tail = parts.slice(-2).join("/");
  if (stringDisplayWidth(`…/${tail}`) <= maxWidth) return `…/${tail}`;
  return truncateDisplay(parts[parts.length - 1] ?? filePath, maxWidth);
}

function formatGb(bytes: number): string {
  return (bytes / (1024 * 1024 * 1024)).toFixed(1);
}

export function renderSidebar(
  buf: ScreenBuffer,
  rect: Rect,
  state: TuiState,
  theme: ThemeTokens,
  isDrawer = false
): void {
  if (rect.width <= 6 || rect.height <= 5) return;

  const bg = theme.backgroundPanel;
  buf.fillRect(rect, bg);

  const dividerColor = isDrawer ? theme.borderActive : theme.borderSubtle;
  buf.drawVLine(rect.x, rect.y, rect.height, dividerColor, bg, "│");

  const x = rect.x + 3;
  const innerWidth = Math.max(1, rect.width - 6);
  const maxContentY = rect.y + rect.height - 3; // leaves 1 blank row above the 2-line pinned footer
  let y = rect.y + 1;

  const hasRoom = (rows = 1): boolean => y + rows <= maxContentY;

  // 1. Session
  if (hasRoom(2)) {
    const title = state.session.title?.trim() || "New Session";
    const titleLines = wrapText(title, innerWidth).slice(0, 2);
    for (const line of titleLines) {
      if (!hasRoom(1)) break;
      buf.writeText(x, y, truncateDisplay(line, innerWidth), { fg: theme.text, bold: true, bg }, innerWidth);
      y++;
    }
    if (hasRoom(1)) {
      const shortId = state.session.id.slice(0, 8);
      const engineLabel = state.connectUrl ? "daemon" : "local engine";
      buf.writeText(
        x,
        y,
        truncateDisplay(`id: ${shortId} · ${engineLabel}`, innerWidth),
        { fg: theme.textMuted, bg },
        innerWidth
      );
      y++;
    }
    if (hasRoom(1)) {
      const activeAgent =
        state.agents.find((a) => a.id === state.session.agentId) ?? state.agents[0];
      if (activeAgent) {
        const isReadOnly =
          activeAgent.permissions.edit_file === "deny" &&
          activeAgent.permissions.run_command === "deny";
        const permLabel = isReadOnly ? "read-only" : "rw";
        buf.writeSpans(
          x,
          y,
          [
            { text: "Agent: ", style: { fg: theme.textMuted } },
            { text: activeAgent.name, style: { fg: theme.text, bold: true } },
            {
              text: ` (${permLabel})`,
              style: { fg: isReadOnly ? theme.info : theme.textMuted },
            },
          ],
          innerWidth,
          bg
        );
        y++;
      }
    }
    y++; // section gap
  }

  // 2. Context
  if (hasRoom(3)) {
    buf.writeText(x, y, "Context", { fg: theme.text, bold: true, bg }, innerWidth);
    y++;

    const { contextTokensEstimate, contextLimit, lastTokensPerSec } = state.session.metrics;
    const pct =
      contextLimit > 0
        ? Math.min(100, Math.max(0, Math.round((contextTokensEstimate / contextLimit) * 100)))
        : 0;
    const barColor = pct >= 85 ? theme.error : pct >= 60 ? theme.warning : theme.success;

    const metricsSpans: StyledSpan[] = [
      { text: `${formatTokens(contextTokensEstimate)} / ${formatTokens(contextLimit)}`, style: { fg: theme.text } },
      { text: ` (${pct}%)`, style: { fg: barColor, bold: true } },
    ];
    if (typeof lastTokensPerSec === "number" && lastTokensPerSec > 0) {
      metricsSpans.push({
        text: ` · ${lastTokensPerSec.toFixed(1)} tok/s`,
        style: { fg: theme.textMuted },
      });
    }
    buf.writeSpans(x, y, metricsSpans, innerWidth, bg);
    y++;

    if (hasRoom(1)) {
      const barWidth = Math.min(20, innerWidth);
      const filled = Math.round((pct / 100) * barWidth);
      const empty = Math.max(0, barWidth - filled);
      buf.writeSpans(
        x,
        y,
        [
          { text: "█".repeat(filled), style: { fg: barColor } },
          { text: "░".repeat(empty), style: { fg: theme.borderSubtle } },
        ],
        innerWidth,
        bg
      );
      y++;
    }
    y++; // section gap
  }

  // 3. Runtime
  if (hasRoom(2)) {
    buf.writeText(x, y, "Runtime", { fg: theme.text, bold: true, bg }, innerWidth);
    y++;

    const health = state.ollamaHealth ?? state.session.metrics.ollamaHealth;
    if (health?.reachable) {
      const proc = health.processor?.trim();
      const isFullGpu = proc ? /100%\s*gpu/i.test(proc) : true;
      const statusColor = isFullGpu ? theme.success : theme.warning;
      buf.writeSpans(
        x,
        y,
        [
          { text: "● ", style: { fg: statusColor } },
          { text: "Ollama", style: { fg: theme.text } },
          { text: `  ${proc || "online"}`, style: { fg: statusColor } },
        ],
        innerWidth,
        bg
      );
      y++;

      if (health.loadedModel && hasRoom(1)) {
        buf.writeText(
          x,
          y,
          truncateDisplay(`  ${health.loadedModel}`, innerWidth),
          { fg: theme.textMuted, bg },
          innerWidth
        );
        y++;
      }

      if (
        typeof health.sizeVramBytes === "number" &&
        typeof health.sizeTotalBytes === "number" &&
        health.sizeTotalBytes > 0 &&
        hasRoom(1)
      ) {
        const vramStr = `  ${formatGb(health.sizeVramBytes)} / ${formatGb(health.sizeTotalBytes)} GB VRAM`;
        buf.writeText(
          x,
          y,
          truncateDisplay(vramStr, innerWidth),
          { fg: theme.textMuted, bg },
          innerWidth
        );
        y++;
      }
    } else {
      buf.writeSpans(
        x,
        y,
        [
          { text: "○ ", style: { fg: theme.error } },
          { text: "Ollama", style: { fg: theme.textMuted } },
          { text: "  offline", style: { fg: theme.error } },
        ],
        innerWidth,
        bg
      );
      y++;
    }
    y++; // section gap
  }

  // 4. Checkpoints (N)
  if (hasRoom(2)) {
    const checkpoints = state.session.checkpoints;
    buf.writeText(
      x,
      y,
      `Checkpoints (${checkpoints.length})`,
      { fg: theme.text, bold: true, bg },
      innerWidth
    );
    y++;

    const recent = checkpoints.slice(-3).reverse();
    if (recent.length === 0) {
      if (hasRoom(1)) {
        buf.writeText(x, y, "No checkpoints yet", { fg: theme.textMuted, bg }, innerWidth);
        y++;
      }
    } else {
      for (const cp of recent) {
        if (!hasRoom(1)) break;
        const gitSuffix = cp.gitRef ? ` (${cp.gitRef.slice(0, 7)})` : "";
        const labelBudget = Math.max(4, innerWidth - stringDisplayWidth(`● ${cp.id} `) - stringDisplayWidth(gitSuffix));
        buf.writeSpans(
          x,
          y,
          [
            { text: "● ", style: { fg: theme.info } },
            { text: `${cp.id} `, style: { fg: theme.text, bold: true } },
            { text: truncateDisplay(cp.label, labelBudget), style: { fg: theme.text } },
            ...(gitSuffix ? [{ text: gitSuffix, style: { fg: theme.textMuted } }] : []),
          ],
          innerWidth,
          bg
        );
        y++;
      }
    }

    if (hasRoom(1)) {
      buf.writeText(
        x,
        y,
        truncateDisplay("ctrl+x u undo · ctrl+x g timeline", innerWidth),
        { fg: theme.textMuted, bg },
        innerWidth
      );
      y++;
    }
    y++; // section gap
  }

  // 5. Plan (only if tasks exist)
  if (state.planTasks.length > 0 && hasRoom(2)) {
    const doneCount = state.planTasks.filter((t) => t.done).length;
    buf.writeText(
      x,
      y,
      `Plan (${doneCount}/${state.planTasks.length})`,
      { fg: theme.text, bold: true, bg },
      innerWidth
    );
    y++;

    for (const task of state.planTasks.slice(0, 4)) {
      if (!hasRoom(1)) break;
      const mark = task.done ? "✓" : "○";
      const markColor = task.done ? theme.success : theme.textMuted;
      const prefix = `${mark} ${task.id} `;
      const titleBudget = Math.max(4, innerWidth - stringDisplayWidth(prefix));
      buf.writeSpans(
        x,
        y,
        [
          { text: `${mark} `, style: { fg: markColor } },
          { text: `${task.id} `, style: { fg: theme.textMuted } },
          {
            text: truncateDisplay(task.title, titleBudget),
            style: { fg: task.done ? theme.textMuted : theme.text },
          },
        ],
        innerWidth,
        bg
      );
      y++;
    }
    y++; // section gap
  }

  // 6. Modified Files (only if changedFiles exist)
  if (state.session.changedFiles.length > 0 && hasRoom(2)) {
    const files = state.session.changedFiles;
    buf.writeText(
      x,
      y,
      `Modified Files (${files.length})`,
      { fg: theme.text, bold: true, bg },
      innerWidth
    );
    y++;

    for (const filePath of files.slice(0, 6)) {
      if (!hasRoom(1)) break;
      const stat = state.changedFileStats[filePath];
      const addedText = stat ? `+${stat.added}` : "";
      const removedText = stat ? `-${stat.removed}` : "";
      const statsWidth = stat
        ? stringDisplayWidth(` ${addedText} ${removedText}`)
        : 0;
      const pathBudget = Math.max(6, innerWidth - 2 - statsWidth);
      const shortPath = shortenFilePath(filePath, pathBudget);

      const spans: StyledSpan[] = [
        { text: "M ", style: { fg: theme.warning, bold: true } },
        { text: shortPath, style: { fg: theme.text } },
      ];
      if (stat) {
        const padCount = Math.max(
          1,
          innerWidth - 2 - stringDisplayWidth(shortPath) - statsWidth + 1
        );
        spans.push({ text: " ".repeat(padCount), style: { fg: theme.textMuted } });
        spans.push({ text: addedText, style: { fg: theme.diffAdded } });
        spans.push({ text: " ", style: { fg: theme.textMuted } });
        spans.push({ text: removedText, style: { fg: theme.diffRemoved } });
      }
      buf.writeSpans(x, y, spans, innerWidth, bg);
      y++;
    }
  }

  // Pinned bottom 2 lines
  const footerY = rect.y + rect.height - 2;
  const cwdShort = shortenPath(state.cwd);
  const branchText = state.gitBranch ? ` (${state.gitBranch})` : "";
  const cwdBudget = Math.max(4, innerWidth - stringDisplayWidth(branchText));
  buf.writeSpans(
    x,
    footerY,
    [
      { text: truncateDisplay(cwdShort, cwdBudget), style: { fg: theme.textMuted } },
      ...(branchText ? [{ text: branchText, style: { fg: theme.secondary } }] : []),
    ],
    innerWidth,
    bg
  );

  buf.writeSpans(
    x,
    footerY + 1,
    [
      { text: "localcode ", style: { fg: theme.text, bold: true } },
      { text: `v${state.version}`, style: { fg: theme.textMuted } },
    ],
    innerWidth,
    bg
  );
}
