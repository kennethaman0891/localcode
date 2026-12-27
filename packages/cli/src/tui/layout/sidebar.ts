import os from "node:os";
import path from "node:path";
import {
  getActiveModeAccent,
  type ColorValue,
  type Rect,
  type StyledSpan,
  type ThemeTokens,
  type TuiState,
} from "../types.js";
import {
  type ScreenBuffer,
  stringDisplayWidth,
  truncateDisplay,
  wrapText,
} from "../buffer.js";
import { resolveModeColor } from "../theme.js";
import {
  classifyThermalState,
  getHighUsageWarnings,
  hasHighUsageWarning,
  renderSparkline,
} from "../telemetry.js";
import { formatTokens } from "../../ansi.js";
import { addSidebarToggleHitbox } from "./header.js";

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

function spansWidth(spans: StyledSpan[]): number {
  return spans.reduce((sum, s) => sum + stringDisplayWidth(s.text), 0);
}

function drawSectionHeader(
  buf: ScreenBuffer,
  x: number,
  y: number,
  width: number,
  title: string,
  bg: ColorValue,
  theme: ThemeTokens,
  rightSpans?: StyledSpan[]
): void {
  if (width <= 0) return;

  const leftText = `${title} `;
  const leftW = stringDisplayWidth(leftText);
  const rightW = rightSpans && rightSpans.length > 0 ? spansWidth(rightSpans) : 0;

  if (rightSpans && rightW > 0 && leftW + 1 + rightW <= width) {
    const fillLen = Math.max(0, width - leftW - 1 - rightW);
    const spans: StyledSpan[] = [
      { text: leftText, style: { fg: theme.text, bold: true } },
    ];
    if (fillLen > 0) {
      spans.push({ text: "─".repeat(fillLen), style: { fg: theme.borderSubtle } });
    }
    spans.push({ text: " ", style: { fg: theme.textMuted } });
    spans.push(...rightSpans);
    buf.writeSpans(x, y, spans, width, bg);
    return;
  }

  if (rightSpans && rightW > 0 && rightW + 2 <= width) {
    const titleBudget = Math.max(1, width - rightW - 1);
    buf.writeText(
      x,
      y,
      truncateDisplay(title, titleBudget),
      { fg: theme.text, bold: true, bg },
      titleBudget
    );
    buf.writeSpans(x + width - rightW, y, rightSpans, rightW, bg);
    return;
  }

  const fillLen = Math.max(0, width - leftW);
  if (fillLen > 0) {
    buf.writeSpans(
      x,
      y,
      [
        { text: leftText, style: { fg: theme.text, bold: true } },
        { text: "─".repeat(fillLen), style: { fg: theme.borderSubtle } },
      ],
      width,
      bg
    );
  } else {
    buf.writeText(
      x,
      y,
      truncateDisplay(title, width),
      { fg: theme.text, bold: true, bg },
      width
    );
  }
}

function buildThinBarSpans(
  width: number,
  pct: number,
  fillColor: ColorValue,
  theme: ThemeTokens
): StyledSpan[] {
  if (width <= 0) return [];
  const clamped = Math.min(100, Math.max(0, pct));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  const spans: StyledSpan[] = [];
  if (filled > 0) {
    spans.push({ text: "━".repeat(filled), style: { fg: fillColor } });
  }
  if (empty > 0) {
    spans.push({ text: "─".repeat(empty), style: { fg: theme.textMuted } });
  }
  return spans;
}

function drawThinBar(
  buf: ScreenBuffer,
  x: number,
  y: number,
  width: number,
  pct: number,
  fillColor: ColorValue,
  bg: ColorValue,
  theme: ThemeTokens
): void {
  if (width <= 0) return;
  buf.writeSpans(x, y, buildThinBarSpans(width, pct, fillColor, theme), width, bg);
}

function writeLeftRight(
  buf: ScreenBuffer,
  x: number,
  y: number,
  width: number,
  leftSpans: StyledSpan[],
  rightSpans: StyledSpan[],
  bg: ColorValue
): void {
  if (width <= 0) return;
  const rightW = spansWidth(rightSpans);
  if (rightW <= 0) {
    buf.writeSpans(x, y, leftSpans, width, bg);
    return;
  }
  const leftBudget = Math.max(0, width - rightW - 1);
  if (leftBudget > 0) {
    buf.writeSpans(x, y, leftSpans, leftBudget, bg);
  }
  const rightX = x + Math.max(0, width - rightW);
  buf.writeSpans(rightX, y, rightSpans, Math.min(width, rightW), bg);
}

export function renderSidebar(
  buf: ScreenBuffer,
  rect: Rect,
  state: TuiState,
  theme: ThemeTokens,
  isDrawer = false
): void {
  if (rect.width <= 6 || rect.height <= 6) return;

  const bg = theme.backgroundPanel;
  buf.fillRect(rect, bg);

  const dividerColor = isDrawer ? theme.borderActive : theme.borderSubtle;
  buf.drawVLine(rect.x, rect.y, rect.height, dividerColor, bg, "│");

  const x = rect.x + 3;
  const innerWidth = Math.max(1, rect.width - 6);
  const footerY = rect.y + rect.height - 2;
  const maxContentY = rect.y + rect.height - 4; // leaves 1 blank row above the footer hairline
  let y = rect.y + 1;

  const hasRoom = (rows = 1): boolean => y + rows <= maxContentY;

  // Top Inspector Bar
  if (rect.height >= 8) {
    const showSidebarHamburger = innerWidth >= 14;
    const labelBudget = showSidebarHamburger ? Math.max(4, innerWidth - 3) : innerWidth;
    buf.writeSpans(
      x,
      y,
      [
        { text: "◆ ", style: { fg: theme.primary } },
        { text: "WORKSPACE", style: { fg: theme.textMuted, bold: true } },
      ],
      labelBudget,
      bg
    );
    if (showSidebarHamburger) {
      const btnX = x + innerWidth - 1;
      buf.writeText(
        btnX,
        y,
        "☰",
        { fg: isDrawer ? theme.primary : theme.textMuted, bg, bold: isDrawer },
        1
      );
      addSidebarToggleHitbox({
        x: btnX - 1,
        y: rect.y,
        width: 3,
        height: 2,
      });
    }
    y++;

    buf.drawHLine(rect.x + 1, y, rect.width - 1, theme.borderSubtle, bg, "─");
    y++;

    if (rect.height >= 30) {
      y++; // breathing row below top inspector bar
    }
  }

  // 1. Session Block (mode-colored left accent bar)
  if (hasRoom(2)) {
    const activeModel = state.models.find((m) => m.id === state.session.modelId);
    const accent = getActiveModeAccent(
      state.session.mode,
      activeModel,
      state.composer.shellMode
    );
    const modeColor = resolveModeColor(theme, accent);

    const title = state.session.title?.trim() || "New Session";
    const titleBudget = Math.max(4, innerWidth - 2);
    const titleLines = wrapText(title, titleBudget).slice(0, 2);
    for (const line of titleLines) {
      if (!hasRoom(1)) break;
      buf.writeSpans(
        x,
        y,
        [
          { text: "┃ ", style: { fg: modeColor } },
          { text: truncateDisplay(line, titleBudget), style: { fg: theme.text, bold: true } },
        ],
        innerWidth,
        bg
      );
      y++;
    }

    if (hasRoom(1)) {
      const shortId = state.session.id.slice(0, 8);
      const engineLabel = state.connectUrl ? "daemon" : "local";
      const activeAgent =
        state.agents.find((a) => a.id === state.session.agentId) ?? state.agents[0];
      const rightSpans: StyledSpan[] = [];
      if (activeAgent) {
        const isReadOnly =
          activeAgent.permissions.edit_file === "deny" &&
          activeAgent.permissions.run_command === "deny";
        const permLabel = isReadOnly ? "ro" : "rw";
        rightSpans.push({
          text: `${activeAgent.name} · ${permLabel}`,
          style: { fg: isReadOnly ? theme.info : theme.success },
        });
      }
      const rightW = spansWidth(rightSpans);
      const metaBudget = rightW > 0 ? Math.max(4, innerWidth - 2 - rightW - 1) : innerWidth - 2;
      writeLeftRight(
        buf,
        x,
        y,
        innerWidth,
        [
          { text: "┃ ", style: { fg: modeColor } },
          {
            text: truncateDisplay(`${shortId} · ${engineLabel}`, metaBudget),
            style: { fg: theme.textMuted },
          },
        ],
        rightSpans,
        bg
      );
      y++;
    }
    y++; // section gap
  }

  // 2. Context
  if (hasRoom(3)) {
    drawSectionHeader(buf, x, y, innerWidth, "Context", bg, theme);
    y++;

    const { contextTokensEstimate, contextLimit, lastTokensPerSec } = state.session.metrics;
    const pct =
      contextLimit > 0
        ? Math.min(100, Math.max(0, Math.round((contextTokensEstimate / contextLimit) * 100)))
        : 0;
    const barColor = pct >= 85 ? theme.error : pct >= 60 ? theme.warning : theme.success;

    const rightMetrics: StyledSpan[] = [
      { text: `${pct}%`, style: { fg: barColor, bold: true } },
    ];
    if (typeof lastTokensPerSec === "number" && lastTokensPerSec > 0) {
      rightMetrics.push({
        text: ` · ${lastTokensPerSec.toFixed(1)} tok/s`,
        style: { fg: theme.textMuted },
      });
    }

    const leftText = `${formatTokens(contextTokensEstimate)} / ${formatTokens(contextLimit)}`;
    const rightW = spansWidth(rightMetrics);
    writeLeftRight(
      buf,
      x,
      y,
      innerWidth,
      [
        {
          text: truncateDisplay(leftText, Math.max(4, innerWidth - rightW - 1)),
          style: { fg: theme.text },
        },
      ],
      rightMetrics,
      bg
    );
    y++;

    if (hasRoom(1)) {
      drawThinBar(buf, x, y, innerWidth, pct, barColor, bg, theme);
      y++;
    }
    y++; // section gap
  }

  // 3. System Vitals
  if (hasRoom(2)) {
    const vitals = state.systemVitals;
    const highAlert = vitals ? hasHighUsageWarning(vitals) : false;
    const statusText = !vitals ? "○ INIT" : highAlert ? "⚠ ALERT" : "● LIVE";
    const statusColor = !vitals ? theme.textMuted : highAlert ? theme.error : theme.success;

    drawSectionHeader(buf, x, y, innerWidth, "System Vitals", bg, theme, [
      { text: statusText, style: { fg: statusColor, bold: highAlert } },
    ]);
    y++;

    if (!vitals) {
      if (hasRoom(1)) {
        buf.writeText(
          x,
          y,
          truncateDisplay("Sampling system vitals...", innerWidth),
          { fg: theme.textMuted, bg },
          innerWidth
        );
        y++;
      }
    } else {
      const renderUsageRow = (label: string, pct: number | null, history: number[]) => {
        if (!hasRoom(1)) return;
        const prefix = `${label.padEnd(4, " ")} `;
        const prefixW = stringDisplayWidth(prefix);

        if (pct === null) {
          const naText = "  N/A";
          const naW = stringDisplayWidth(naText);
          const barW = Math.min(14, Math.max(0, innerWidth - prefixW - naW));
          const spans: StyledSpan[] = [{ text: prefix, style: { fg: theme.textMuted } }];
          if (barW > 0) {
            spans.push({ text: "─".repeat(barW), style: { fg: theme.textMuted } });
          }
          spans.push({ text: naText, style: { fg: theme.textMuted } });
          buf.writeSpans(x, y, spans, innerWidth, bg);
          y++;
          return;
        }

        const clamped = Math.round(Math.min(100, Math.max(0, pct)));
        const usageColor =
          clamped >= 90 ? theme.error : clamped >= 70 ? theme.warning : theme.success;
        const sparkColor =
          clamped >= 90 ? theme.error : clamped >= 70 ? theme.warning : theme.info;
        const pctLabel = ` ${String(clamped).padStart(3, " ")}%`;
        const remaining = innerWidth - prefixW - stringDisplayWidth(pctLabel);
        const spans: StyledSpan[] = [{ text: prefix, style: { fg: theme.textMuted } }];

        if (remaining >= 18) {
          const barWidth = 14;
          const sparkWidth = Math.min(11, remaining - barWidth - 1);
          spans.push(...buildThinBarSpans(barWidth, clamped, usageColor, theme));
          spans.push({ text: pctLabel, style: { fg: usageColor, bold: true } });
          spans.push({ text: " ", style: { fg: theme.textMuted } });
          spans.push({
            text: renderSparkline(history.length > 0 ? history : [clamped], sparkWidth),
            style: { fg: sparkColor },
          });
        } else if (remaining >= 6) {
          const barWidth = Math.min(14, remaining);
          spans.push(...buildThinBarSpans(barWidth, clamped, usageColor, theme));
          spans.push({ text: pctLabel, style: { fg: usageColor, bold: true } });
        } else {
          spans.push({ text: `${clamped}%`, style: { fg: usageColor, bold: true } });
        }

        buf.writeSpans(x, y, spans, innerWidth, bg);
        y++;
      };

      renderUsageRow("CPU", vitals.cpuUsagePct, vitals.cpuHistory);
      renderUsageRow("GPU", vitals.gpuUsagePct, vitals.gpuHistory);

      if (hasRoom(1)) {
        if (vitals.temperatureC !== null) {
          const temp = vitals.temperatureC;
          const tempColor =
            temp >= 82 ? theme.error : temp >= 65 ? theme.warning : theme.success;
          const thermal = vitals.thermalState ?? classifyThermalState(temp);
          const thermalColor =
            thermal === "Critical"
              ? theme.error
              : thermal === "Hot"
                ? theme.warning
                : theme.textMuted;

          writeLeftRight(
            buf,
            x,
            y,
            innerWidth,
            [
              { text: "TEMP ", style: { fg: theme.textMuted } },
              { text: `${temp.toFixed(1)}°C`, style: { fg: tempColor, bold: true } },
            ],
            thermal
              ? [
                  { text: "· ", style: { fg: theme.textMuted } },
                  { text: thermal, style: { fg: thermalColor, bold: thermal === "Critical" } },
                ]
              : [],
            bg
          );
        } else {
          writeLeftRight(
            buf,
            x,
            y,
            innerWidth,
            [
              { text: "TEMP ", style: { fg: theme.textMuted } },
              { text: "—", style: { fg: theme.textMuted } },
            ],
            [{ text: "· unavailable", style: { fg: theme.textMuted } }],
            bg
          );
        }
        y++;
      }

      if (highAlert && hasRoom(1)) {
        const warnings = getHighUsageWarnings(vitals);
        const alertBg = theme.backgroundMenu;
        buf.fillRect({ x, y, width: innerWidth, height: 1 }, alertBg);
        buf.writeSpans(
          x,
          y,
          [
            { text: "┃ ", style: { fg: theme.error, bg: alertBg } },
            {
              text: truncateDisplay(
                `⚠ HIGH USAGE: ${warnings.join(" · ")}`,
                Math.max(4, innerWidth - 2)
              ),
              style: { fg: theme.error, bold: true, bg: alertBg },
            },
          ],
          innerWidth,
          alertBg
        );
        y++;
      }
    }
    y++; // section gap
  }

  // 4. Runtime
  if (hasRoom(2)) {
    drawSectionHeader(buf, x, y, innerWidth, "Runtime", bg, theme);
    y++;

    const health = state.ollamaHealth ?? state.session.metrics.ollamaHealth;
    if (health?.reachable) {
      const proc = health.processor?.trim();
      const isFullGpu = proc ? /100%\s*gpu/i.test(proc) : true;
      const statusColor = isFullGpu ? theme.success : theme.warning;

      writeLeftRight(
        buf,
        x,
        y,
        innerWidth,
        [
          { text: "● ", style: { fg: statusColor } },
          { text: "Ollama", style: { fg: theme.text } },
        ],
        [{ text: proc || "online", style: { fg: statusColor } }],
        bg
      );
      y++;

      const hasVram =
        typeof health.sizeVramBytes === "number" &&
        typeof health.sizeTotalBytes === "number" &&
        health.sizeTotalBytes > 0;
      const vramCompact = hasVram
        ? `${formatGb(health.sizeVramBytes!)} / ${formatGb(health.sizeTotalBytes!)} GB`
        : "";

      if (health.loadedModel && hasVram && hasRoom(1)) {
        const modelText = `  ${health.loadedModel}`;
        const combinedWidth =
          stringDisplayWidth(modelText) + 2 + stringDisplayWidth(vramCompact);
        if (combinedWidth <= innerWidth) {
          writeLeftRight(
            buf,
            x,
            y,
            innerWidth,
            [{ text: modelText, style: { fg: theme.textMuted } }],
            [{ text: vramCompact, style: { fg: theme.textMuted } }],
            bg
          );
          y++;
        } else {
          buf.writeText(
            x,
            y,
            truncateDisplay(modelText, innerWidth),
            { fg: theme.textMuted, bg },
            innerWidth
          );
          y++;
          if (hasRoom(1)) {
            buf.writeText(
              x,
              y,
              truncateDisplay(`  ${vramCompact} VRAM`, innerWidth),
              { fg: theme.textMuted, bg },
              innerWidth
            );
            y++;
          }
        }
      } else if (health.loadedModel && hasRoom(1)) {
        buf.writeText(
          x,
          y,
          truncateDisplay(`  ${health.loadedModel}`, innerWidth),
          { fg: theme.textMuted, bg },
          innerWidth
        );
        y++;
      } else if (hasVram && hasRoom(1)) {
        buf.writeText(
          x,
          y,
          truncateDisplay(`  ${vramCompact} VRAM`, innerWidth),
          { fg: theme.textMuted, bg },
          innerWidth
        );
        y++;
      }
    } else {
      writeLeftRight(
        buf,
        x,
        y,
        innerWidth,
        [
          { text: "○ ", style: { fg: theme.error } },
          { text: "Ollama", style: { fg: theme.textMuted } },
        ],
        [{ text: "offline", style: { fg: theme.error } }],
        bg
      );
      y++;
    }
    y++; // section gap
  }

  // 5. Checkpoints
  if (hasRoom(2)) {
    const checkpoints = state.session.checkpoints;
    drawSectionHeader(buf, x, y, innerWidth, "Checkpoints", bg, theme, [
      { text: `(${checkpoints.length})`, style: { fg: theme.textMuted } },
    ]);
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
        const labelBudget = Math.max(
          4,
          innerWidth - stringDisplayWidth(`● ${cp.id} `) - stringDisplayWidth(gitSuffix)
        );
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

  // 6. Plan (only if tasks exist)
  if (state.planTasks.length > 0 && hasRoom(2)) {
    const doneCount = state.planTasks.filter((t) => t.done).length;
    drawSectionHeader(buf, x, y, innerWidth, "Plan", bg, theme, [
      {
        text: `(${doneCount}/${state.planTasks.length})`,
        style: {
          fg: doneCount === state.planTasks.length ? theme.success : theme.textMuted,
        },
      },
    ]);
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

  // 7. Modified Files (only if changedFiles exist)
  if (state.session.changedFiles.length > 0 && hasRoom(2)) {
    const files = state.session.changedFiles;
    drawSectionHeader(buf, x, y, innerWidth, "Modified Files", bg, theme, [
      { text: `(${files.length})`, style: { fg: theme.textMuted } },
    ]);
    y++;

    for (const filePath of files.slice(0, 6)) {
      if (!hasRoom(1)) break;
      const stat = state.changedFileStats[filePath];
      const addedText = stat ? `+${stat.added}` : "";
      const removedText = stat ? `-${stat.removed}` : "";
      const rightSpans: StyledSpan[] = stat
        ? [
            { text: addedText, style: { fg: theme.diffAdded } },
            { text: " ", style: { fg: theme.textMuted } },
            { text: removedText, style: { fg: theme.diffRemoved } },
          ]
        : [];
      const rightW = spansWidth(rightSpans);
      const pathBudget = Math.max(6, innerWidth - 2 - (rightW > 0 ? rightW + 1 : 0));
      const shortPath = shortenFilePath(filePath, pathBudget);

      writeLeftRight(
        buf,
        x,
        y,
        innerWidth,
        [
          { text: "M ", style: { fg: theme.warning, bold: true } },
          { text: shortPath, style: { fg: theme.text } },
        ],
        rightSpans,
        bg
      );
      y++;
    }
  }

  // Pinned Bottom Footer (hairline + 2 lines)
  buf.drawHLine(rect.x + 1, footerY - 1, rect.width - 1, theme.borderSubtle, bg, "─");

  const cwdShort = shortenPath(state.cwd);
  const branchSpans: StyledSpan[] = state.gitBranch
    ? [{ text: `(${state.gitBranch})`, style: { fg: theme.secondary } }]
    : [];
  const branchW = spansWidth(branchSpans);
  const cwdBudget = Math.max(4, innerWidth - (branchW > 0 ? branchW + 1 : 0));
  writeLeftRight(
    buf,
    x,
    footerY,
    innerWidth,
    [{ text: truncateDisplay(cwdShort, cwdBudget), style: { fg: theme.textMuted } }],
    branchSpans,
    bg
  );

  const hideSpans: StyledSpan[] =
    innerWidth >= 22 ? [{ text: "^X B hide", style: { fg: theme.textMuted } }] : [];
  writeLeftRight(
    buf,
    x,
    footerY + 1,
    innerWidth,
    [
      { text: "localcode ", style: { fg: theme.text, bold: true } },
      { text: `v${state.version}`, style: { fg: theme.textMuted } },
    ],
    hideSpans,
    bg
  );
}
