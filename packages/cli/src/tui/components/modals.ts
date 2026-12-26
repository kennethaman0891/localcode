import os from "node:os";
import path from "node:path";
import type { ModelConfig } from "@localcode/core";
import type { ModalKind, Rect, StyledSpan, ThemeTokens, TuiState } from "../types.js";
import {
  type ScreenBuffer,
  stringDisplayWidth,
  truncateDisplay,
} from "../buffer.js";
import { THEMES } from "../theme.js";
import { COMMAND_PALETTE_ENTRIES } from "../keybinds.js";
import { SLASH_COMMANDS_HELP } from "../../commands.js";
import { formatTokens } from "../../ansi.js";

export interface ModalListItem {
  id: string;
  label: string;
  category?: string;
  meta?: string;
  shortcut?: string;
  badge?: string;
  active?: boolean;
}

const TIER_ORDER: readonly ModelConfig["tier"][] = [
  "local-fast",
  "local-medium",
  "local-heavy",
  "cloud",
];

const TIER_LABELS: Record<ModelConfig["tier"], string> = {
  "local-fast": "Local Fast",
  "local-medium": "Local Medium",
  "local-heavy": "Local Heavy",
  cloud: "Cloud",
};

function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();
  const idx = t.indexOf(q);
  if (idx === 0) return 100;
  if (idx > 0) return 60 - Math.min(idx, 30);

  // Subsequence match
  let qi = 0;
  let gaps = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
    } else if (qi > 0) {
      gaps++;
    }
  }
  if (qi === q.length) {
    return Math.max(1, 30 - gaps);
  }
  return 0;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function shortModelId(id: string): string {
  const slash = id.indexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

function formatGb(bytes: number): string {
  return (bytes / (1024 * 1024 * 1024)).toFixed(1);
}

export function getFilteredModalItems(state: TuiState): ModalListItem[] {
  const modal = state.modal;
  if (!modal) return [];
  const q = modal.query.trim();

  switch (modal.kind) {
    case "command_palette": {
      const scored = COMMAND_PALETTE_ENTRIES.map((entry, idx) => {
        const hay = `${entry.title} ${entry.category} ${entry.description ?? ""} ${entry.shortcut ?? ""}`;
        return { entry, idx, score: fuzzyScore(q, hay) };
      }).filter((x) => x.score > 0);

      if (q) {
        scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
      }

      return scored.map(({ entry }) => ({
        id: entry.id,
        label: entry.title,
        category: entry.category,
        meta: entry.description,
        shortcut: entry.shortcut,
      }));
    }

    case "agent_picker": {
      const activeAgentId = state.session.agentId ?? state.agents[0]?.id;
      const groups: Array<{ role: "primary" | "subagent"; label: string }> = [
        { role: "primary", label: "Primary Agents" },
        { role: "subagent", label: "Subagents" },
      ];
      const items: ModalListItem[] = [];
      for (const group of groups) {
        const matching = state.agents
          .filter((a) => a.role === group.role)
          .filter((a) => {
            if (!q) return true;
            const hay = `${a.name} ${a.id} ${a.role} ${group.label} ${a.description} ${a.defaultModelId}`;
            return fuzzyScore(q, hay) > 0;
          });

        for (const a of matching) {
          const isReadOnly =
            a.permissions.edit_file === "deny" && a.permissions.run_command === "deny";
          items.push({
            id: a.id,
            label: a.name,
            category: group.label,
            badge: isReadOnly ? "[read-only]" : "[rw]",
            meta: a.defaultModelId,
            active: a.id === activeAgentId,
          });
        }
      }
      return items;
    }

    case "model_picker": {
      const items: ModalListItem[] = [];
      for (const tier of TIER_ORDER) {
        const tierModels = state.models
          .filter((m) => m.tier === tier)
          .filter((m) => {
            if (!q) return true;
            const hay = `${m.label} ${m.id} ${m.provider} ${TIER_LABELS[tier]} ${m.notes ?? ""}`;
            return fuzzyScore(q, hay) > 0;
          });

        for (const m of tierModels) {
          const isFav = state.config.favoriteModels.includes(m.id);
          const isRec = state.systemRecommendation?.bestPrimaryId === m.id;
          const badgeParts: string[] = [];
          if (isRec) badgeParts.push("★ REC");
          else if (isFav) badgeParts.push("★");
          if (m.supportsVision) badgeParts.push("[VISION]");
          items.push({
            id: m.id,
            label: m.label,
            category: TIER_LABELS[tier],
            meta: `[${m.defaultMode} · ${formatTokens(m.contextLimit)}]`,
            badge: badgeParts.length > 0 ? badgeParts.join(" ") : undefined,
            active: m.id === state.session.modelId,
          });
        }
      }
      return items;
    }

    case "recommender": {
      const report = state.systemRecommendation;
      if (!report) return [];
      return report.recommendations
        .filter((rec) => {
          if (!q) return true;
          const hay = `${rec.model.label} ${rec.model.id} ${rec.fit} ${rec.reason}`;
          return fuzzyScore(q, hay) > 0;
        })
        .map((rec) => {
          const fitBadge = rec.isBestPrimary
            ? "[★ BEST]"
            : rec.fit === "ideal"
              ? "[IDEAL]"
              : rec.fit === "good"
                ? "[GOOD]"
                : rec.fit === "tight"
                  ? "[TIGHT]"
                  : rec.fit === "too-large"
                    ? "[TOO LARGE]"
                    : "[CLOUD]";
          const badges = [fitBadge];
          if (rec.installed) badges.push("[INSTALLED]");
          if (rec.model.supportsVision) badges.push("[VISION]");
          return {
            id: rec.model.id,
            label: rec.model.label,
            badge: badges.join(" "),
            meta: rec.reason,
            active: rec.model.id === state.session.modelId,
          };
        });
    }

    case "session_list": {
      return state.sessionsList
        .filter((s) => {
          if (!q) return true;
          const hay = `${s.title} ${s.id} ${s.modelId} ${s.cwd}`;
          return fuzzyScore(q, hay) > 0;
        })
        .map((s) => {
          const rel = formatRelativeTime(s.updatedAt);
          const metaParts = [rel, shortModelId(s.modelId), `${s.messageCount} msgs`].filter(Boolean);
          const confirming = modal.confirmDeleteId === s.id;
          return {
            id: s.id,
            label: s.title?.trim() || "Untitled session",
            meta: metaParts.join(" · "),
            badge: confirming ? "confirm delete (ctrl+d)" : undefined,
            active: s.id === state.session.id,
          };
        });
    }

    case "timeline": {
      const newestFirst = [...state.session.checkpoints].reverse();
      return newestFirst
        .filter((cp) => {
          if (!q) return true;
          const hay = `${cp.id} ${cp.label} ${cp.gitRef ?? ""}`;
          return fuzzyScore(q, hay) > 0;
        })
        .map((cp) => {
          const snapCount = cp.filesSnapshot ? Object.keys(cp.filesSnapshot).length : 0;
          const metaParts = [
            cp.gitRef ? cp.gitRef.slice(0, 7) : "",
            formatRelativeTime(cp.createdAt),
            snapCount > 0 ? `${snapCount} files` : "",
          ].filter(Boolean);
          return {
            id: cp.id,
            label: `${cp.id}  ${cp.label}`,
            meta: metaParts.join(" · "),
          };
        });
    }

    case "plan_viewer": {
      return state.planTasks
        .filter((t) => {
          if (!q) return true;
          const hay = `${t.id} ${t.title} ${t.files.join(" ")}`;
          return fuzzyScore(q, hay) > 0;
        })
        .map((t) => {
          const filesSummary =
            t.files.length > 0
              ? t.files.slice(0, 2).join(", ") +
                (t.files.length > 2 ? ` +${t.files.length - 2}` : "")
              : undefined;
          return {
            id: t.id,
            label: `${t.done ? "✓" : "○"} ${t.id}  ${t.title}`,
            meta: filesSummary,
            active: t.done,
          };
        });
    }

    case "theme_picker": {
      const activeThemeName = modal.previewThemeName ?? state.config.theme;
      return THEMES.filter((t) => {
        if (!q) return true;
        return fuzzyScore(q, `${t.name} ${t.label}`) > 0;
      }).map((t) => ({
        id: t.name,
        label: t.label,
        meta: t.isDark ? "dark" : "light",
        active: t.name === activeThemeName,
      }));
    }

    case "status":
    case "help":
    default:
      return [];
  }
}

function modalTitle(kind: ModalKind, state: TuiState): string {
  switch (kind) {
    case "command_palette":
      return "Command Palette";
    case "agent_picker":
      return "Local Agents";
    case "model_picker":
      return "Select Model";
    case "recommender":
      return "System & Model Recommender";
    case "session_list":
      return "Sessions";
    case "timeline":
      return `Checkpoints (${state.session.checkpoints.length})`;
    case "plan_viewer": {
      const done = state.planTasks.filter((t) => t.done).length;
      return `Plan (${done}/${state.planTasks.length})`;
    }
    case "theme_picker":
      return "Themes";
    case "status":
      return "Status & Diagnostics";
    case "help":
      return "Keyboard Shortcuts & Commands";
  }
}

function modalFooterHint(kind: ModalKind): string {
  switch (kind) {
    case "command_palette":
      return "↑/↓ navigate · Enter run · Esc close";
    case "agent_picker":
      return "Enter switch agent · Tab cycle primary · Esc close";
    case "model_picker":
      return "Enter switch · f favorite · F2 cycle";
    case "recommender":
      return "Enter switch model · r refresh · Esc close";
    case "session_list":
      return "Enter resume · n new · ctrl+d delete";
    case "timeline":
      return "Enter / u undo to checkpoint · Esc close";
    case "plan_viewer":
      return "Enter insert task prompt · Esc close";
    case "theme_picker":
      return "↑/↓ live preview · Enter save · Esc revert";
    case "status":
      return "r refresh health · Esc close";
    case "help":
      return "↑/↓ scroll · Esc close";
  }
}

interface DisplayRow {
  kind: "category" | "item";
  category?: string;
  item?: ModalListItem;
  itemIndex?: number;
}

function buildDisplayRows(
  items: ModalListItem[],
  showCategories: boolean
): DisplayRow[] {
  const rows: DisplayRow[] = [];
  let lastCategory: string | undefined;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (showCategories && item.category && item.category !== lastCategory) {
      rows.push({ kind: "category", category: item.category });
      lastCategory = item.category;
    }
    rows.push({ kind: "item", item, itemIndex: i });
  }
  return rows;
}

function renderListModal(
  buf: ScreenBuffer,
  frame: Rect,
  state: TuiState,
  theme: ThemeTokens
): void {
  const modal = state.modal!;
  const bg = theme.backgroundElement;
  const innerX = frame.x + 3;
  const innerWidth = Math.max(8, frame.width - 6);

  // Search input row
  const searchY = frame.y + 1;
  const queryText = modal.query;
  buf.writeSpans(
    innerX,
    searchY,
    [
      { text: "> ", style: { fg: theme.primary, bold: true } },
      queryText.length > 0
        ? { text: truncateDisplay(queryText, innerWidth - 2), style: { fg: theme.text } }
        : { text: "Type to filter...", style: { fg: theme.textMuted } },
    ],
    innerWidth,
    bg
  );

  // Subtle horizontal divider + 1 blank row before list items
  buf.drawHLine(frame.x + 1, searchY + 1, frame.width - 2, theme.borderSubtle, bg, "─");

  const listTopY = searchY + 3;
  const footerY = frame.y + frame.height - 2;
  const listHeight = Math.max(1, footerY - listTopY - 1);

  const items = getFilteredModalItems(state);
  if (items.length === 0) {
    const emptyMsg =
      modal.kind === "timeline"
        ? "No checkpoints created yet."
        : modal.kind === "plan_viewer"
          ? `No tasks found in ${state.planPath || "PLAN.md"}.`
          : modal.kind === "session_list"
            ? "No saved sessions found."
            : "No matching items.";
    buf.writeText(innerX, listTopY, truncateDisplay(emptyMsg, innerWidth), { fg: theme.textMuted, bg }, innerWidth);
  } else {
    const showCategories =
      modal.kind === "command_palette" ||
      modal.kind === "agent_picker" ||
      modal.kind === "model_picker";
    const rows = buildDisplayRows(items, showCategories);
    const selectedItemIdx = Math.max(0, Math.min(modal.selectedIndex, items.length - 1));
    const selectedRowIdx = rows.findIndex(
      (r) => r.kind === "item" && r.itemIndex === selectedItemIdx
    );

    let scrollTop = 0;
    if (rows.length > listHeight && selectedRowIdx >= 0) {
      scrollTop = Math.max(
        0,
        Math.min(
          selectedRowIdx - Math.floor(listHeight / 2),
          rows.length - listHeight
        )
      );
      // Include category header directly above selected item if it's at the top edge
      if (scrollTop > 0 && rows[scrollTop - 1]?.kind === "category" && selectedRowIdx === scrollTop) {
        scrollTop -= 1;
      }
    }

    for (let r = 0; r < listHeight; r++) {
      const row = rows[scrollTop + r];
      if (!row) break;
      const y = listTopY + r;

      if (row.kind === "category" && row.category) {
        buf.writeText(
          innerX,
          y,
          truncateDisplay(row.category.toUpperCase(), innerWidth),
          { fg: theme.textMuted, bold: true, bg },
          innerWidth
        );
        continue;
      }

      const item = row.item!;
      const isSelected = row.itemIndex === selectedItemIdx;
      const rowBg = isSelected ? theme.backgroundMenu : bg;

      if (isSelected) {
        buf.fillRect({ x: frame.x + 1, y, width: frame.width - 2, height: 1 }, rowBg);
      }

      // Build right-aligned metadata/shortcut/swatches
      const rightSpans: StyledSpan[] = [];
      if (modal.kind === "theme_picker") {
        const t = THEMES.find((th) => th.name === item.id);
        if (t) {
          rightSpans.push({ text: "● ", style: { fg: t.primary } });
          rightSpans.push({ text: "● ", style: { fg: t.secondary } });
          rightSpans.push({ text: "●", style: { fg: t.accent } });
          if (item.meta) {
            rightSpans.push({ text: `  ${item.meta}`, style: { fg: theme.textMuted } });
          }
        }
      } else {
        if (item.badge) {
          const badgeColor =
            modal.kind === "session_list"
              ? theme.error
              : modal.kind === "agent_picker"
                ? item.badge === "[read-only]"
                  ? theme.info
                  : theme.success
                : theme.warning;
          rightSpans.push({ text: item.badge, style: { fg: badgeColor, bold: true } });
        }
        if (item.meta) {
          if (rightSpans.length > 0) {
            rightSpans.push({ text: "  ", style: { fg: theme.textMuted } });
          }
          rightSpans.push({ text: item.meta, style: { fg: theme.textMuted } });
        }
        if (item.shortcut) {
          if (rightSpans.length > 0) {
            rightSpans.push({ text: "  ", style: { fg: theme.textMuted } });
          }
          rightSpans.push({
            text: item.shortcut,
            style: { fg: isSelected ? theme.primary : theme.textMuted },
          });
        }
      }

      const rightWidth = rightSpans.reduce((acc, s) => acc + stringDisplayWidth(s.text), 0);
      const drawRight = rightWidth > 0 && rightWidth + 12 <= innerWidth;
      const leftBudget = drawRight ? Math.max(6, innerWidth - rightWidth - 2) : innerWidth;

      const leftSpans: StyledSpan[] = [];
      if (
        modal.kind === "agent_picker" ||
        modal.kind === "model_picker" ||
        modal.kind === "session_list" ||
        modal.kind === "theme_picker"
      ) {
        leftSpans.push({
          text: item.active ? "● " : "  ",
          style: { fg: item.active ? theme.success : theme.textMuted },
        });
      } else {
        leftSpans.push({
          text: isSelected ? "▸ " : "  ",
          style: { fg: isSelected ? theme.primary : theme.textMuted, bold: isSelected },
        });
      }

      const labelBudget = Math.max(4, leftBudget - 2);
      leftSpans.push({
        text: truncateDisplay(item.label, labelBudget),
        style: {
          fg: isSelected ? theme.primary : theme.text,
          bold: isSelected,
        },
      });

      buf.writeSpans(innerX, y, leftSpans, leftBudget, rowBg);
      if (drawRight) {
        buf.writeSpans(innerX + innerWidth - rightWidth, y, rightSpans, rightWidth, rowBg);
      }
    }
  }

  // Footer divider + hint
  buf.drawHLine(frame.x + 1, footerY - 1, frame.width - 2, theme.borderSubtle, bg, "─");
  buf.writeText(
    innerX,
    footerY,
    truncateDisplay(modalFooterHint(modal.kind), innerWidth),
    { fg: theme.textMuted, bg },
    innerWidth
  );
}

const COMPACT_SECURITY_LAYERS: ReadonlyArray<{ layer: 1 | 2 | 3 | 4 | 5 | 6 | 7; label: string }> = [
  { layer: 1, label: "L1 Workspace & Symlink" },
  { layer: 2, label: "L2 Command Firewall" },
  { layer: 3, label: "L3 Child Env Isolation" },
  { layer: 4, label: "L4 Secret Redaction (DLP)" },
  { layer: 5, label: "L5 Prompt Injection Shield" },
  { layer: 6, label: "L6 Daemon & Origin Guard" },
  { layer: 7, label: "L7 Hash-Chained Audit" },
];

function renderStatusModal(
  buf: ScreenBuffer,
  frame: Rect,
  state: TuiState,
  theme: ThemeTokens
): void {
  const bg = theme.backgroundElement;
  const innerX = frame.x + 3;
  const innerWidth = Math.max(8, frame.width - 6);
  const footerY = frame.y + frame.height - 2;
  const maxY = footerY - 1;
  let y = frame.y + 1;

  const writeKV = (label: string, valueSpans: StyledSpan[]) => {
    if (y >= maxY) return;
    const labelCol = 16;
    const padded = label.padEnd(labelCol, " ");
    buf.writeSpans(
      innerX,
      y,
      [{ text: padded, style: { fg: theme.textMuted } }, ...valueSpans],
      innerWidth,
      bg
    );
    y++;
  };

  const health = state.ollamaHealth ?? state.session.metrics.ollamaHealth;

  if (y < maxY) {
    buf.writeText(innerX, y, "OLLAMA RUNTIME", { fg: theme.primary, bold: true, bg }, innerWidth);
    y++;
  }

  if (health?.reachable) {
    const proc = health.processor?.trim() || "online";
    const isFullGpu = /100%\s*gpu/i.test(proc) || proc === "online";
    writeKV("Status", [
      { text: "● Reachable", style: { fg: theme.success, bold: true } },
      { text: " · ", style: { fg: theme.textMuted } },
      { text: proc, style: { fg: isFullGpu ? theme.success : theme.warning } },
    ]);
    const modelSpans: StyledSpan[] = [
      { text: health.loadedModel || "(none loaded)", style: { fg: theme.text } },
    ];
    if (
      typeof health.sizeVramBytes === "number" &&
      typeof health.sizeTotalBytes === "number" &&
      health.sizeTotalBytes > 0
    ) {
      modelSpans.push({ text: " · ", style: { fg: theme.textMuted } });
      modelSpans.push({
        text: `${formatGb(health.sizeVramBytes)} / ${formatGb(health.sizeTotalBytes)} GB VRAM`,
        style: { fg: theme.info },
      });
    }
    writeKV("Loaded Model", modelSpans);
  } else {
    writeKV("Status", [{ text: "○ Offline / Unreachable", style: { fg: theme.error, bold: true } }]);
  }

  if (y < maxY) y++; // blank line

  // 7-Layer Security Shield section
  if (y < maxY) {
    buf.writeText(
      innerX,
      y,
      "7-LAYER SECURITY SHIELD",
      { fg: theme.primary, bold: true, bg },
      innerWidth
    );
    y++;
  }

  const sec = state.securityStatus;
  const layerMap = new Map((sec?.layers ?? []).map((l) => [l.layer, l]));
  const totalLayers = COMPACT_SECURITY_LAYERS.length;
  const activeCount = sec
    ? sec.layers.filter((l) => l.active).length
    : totalLayers;
  const chainValid = sec ? sec.auditChainValid : true;
  const blockedCount = sec?.blockedCount ?? 0;
  const redactionCount = sec?.redactionCount ?? 0;

  if (y < maxY) {
    buf.writeSpans(
      innerX,
      y,
      [
        { text: "Security Shield: ", style: { fg: theme.textMuted } },
        {
          text: `${activeCount}/${totalLayers} Layers Active`,
          style: { fg: activeCount === totalLayers ? theme.success : theme.warning, bold: true },
        },
        { text: " · Audit Chain: ", style: { fg: theme.textMuted } },
        chainValid
          ? { text: "✓ Verified", style: { fg: theme.success, bold: true } }
          : { text: "✗ Tampered", style: { fg: theme.error, bold: true } },
      ],
      innerWidth,
      bg
    );
    y++;
  }

  if (y < maxY) {
    buf.writeSpans(
      innerX,
      y,
      [
        { text: "Blocked: ", style: { fg: theme.textMuted } },
        {
          text: String(blockedCount),
          style: { fg: blockedCount > 0 ? theme.error : theme.text, bold: blockedCount > 0 },
        },
        { text: " · Redacted: ", style: { fg: theme.textMuted } },
        {
          text: String(redactionCount),
          style: { fg: redactionCount > 0 ? theme.warning : theme.text, bold: redactionCount > 0 },
        },
        ...(sec
          ? [
              { text: " · Audit Events: ", style: { fg: theme.textMuted } },
              { text: String(sec.totalEvents), style: { fg: theme.text } },
            ]
          : []),
      ],
      innerWidth,
      bg
    );
    y++;
  }

  const twoCols = innerWidth >= 56;
  if (twoCols) {
    const gap = 2;
    const colW = Math.floor((innerWidth - gap) / 2);
    const rightX = innerX + colW + gap;
    for (let i = 0; i < COMPACT_SECURITY_LAYERS.length && y < maxY; i += 2) {
      const leftDef = COMPACT_SECURITY_LAYERS[i]!;
      const leftActive = layerMap.get(leftDef.layer)?.active ?? true;
      buf.writeSpans(
        innerX,
        y,
        [
          {
            text: leftActive ? "✓ " : "○ ",
            style: { fg: leftActive ? theme.success : theme.warning, bold: true },
          },
          { text: truncateDisplay(leftDef.label, colW - 2), style: { fg: theme.text } },
        ],
        colW,
        bg
      );

      const rightDef = COMPACT_SECURITY_LAYERS[i + 1];
      if (rightDef) {
        const rightActive = layerMap.get(rightDef.layer)?.active ?? true;
        buf.writeSpans(
          rightX,
          y,
          [
            {
              text: rightActive ? "✓ " : "○ ",
              style: { fg: rightActive ? theme.success : theme.warning, bold: true },
            },
            { text: truncateDisplay(rightDef.label, colW - 2), style: { fg: theme.text } },
          ],
          colW,
          bg
        );
      }
      y++;
    }
  } else {
    for (const def of COMPACT_SECURITY_LAYERS) {
      if (y >= maxY) break;
      const isActive = layerMap.get(def.layer)?.active ?? true;
      buf.writeSpans(
        innerX,
        y,
        [
          {
            text: isActive ? "✓ " : "○ ",
            style: { fg: isActive ? theme.success : theme.warning, bold: true },
          },
          { text: truncateDisplay(def.label, innerWidth - 2), style: { fg: theme.text } },
        ],
        innerWidth,
        bg
      );
      y++;
    }
  }

  if (y < maxY) y++; // blank line

  if (y < maxY) {
    buf.writeText(innerX, y, "SESSION & ENGINE", { fg: theme.primary, bold: true, bg }, innerWidth);
    y++;
  }
  writeKV("Session", [
    { text: state.session.id, style: { fg: theme.text } },
    { text: " · ", style: { fg: theme.textMuted } },
    { text: state.session.modelId, style: { fg: theme.info } },
  ]);
  const hw = state.systemRecommendation?.hardware;
  if (hw) {
    const chip = hw.gpuName || hw.cpuModel;
    writeKV("Hardware", [
      {
        text: truncateDisplay(
          `${chip} · ${hw.totalMemoryGb} GB RAM · ~${hw.usableGpuBudgetGb} GB GPU`,
          Math.max(8, innerWidth - 16)
        ),
        style: { fg: theme.text },
      },
    ]);
  }
  writeKV("Daemon URL", [
    {
      text: state.connectUrl ?? "in-process local engine",
      style: { fg: state.connectUrl ? theme.info : theme.textMuted },
    },
  ]);
  const configPath = path.join(os.homedir(), ".localcode", "config.json");
  writeKV("Config File", [{ text: configPath, style: { fg: theme.textMuted } }]);

  if (y + 2 < maxY) {
    y++;
    buf.writeText(innerX, y, "PROVIDER ENDPOINTS", { fg: theme.primary, bold: true, bg }, innerWidth);
    y++;
    const seenEndpoints = new Set<string>();
    for (const m of state.models) {
      if (y >= maxY) break;
      const key = `${m.provider}|${m.baseUrl}`;
      if (seenEndpoints.has(key)) continue;
      seenEndpoints.add(key);
      writeKV(m.provider, [{ text: m.baseUrl, style: { fg: theme.text } }]);
    }
  }

  buf.drawHLine(frame.x + 1, footerY - 1, frame.width - 2, theme.borderSubtle, bg, "─");
  buf.writeText(
    innerX,
    footerY,
    truncateDisplay(modalFooterHint("status"), innerWidth),
    { fg: theme.textMuted, bg },
    innerWidth
  );
}

interface HelpRow {
  section?: string;
  key?: string;
  desc?: string;
}

function renderHelpModal(
  buf: ScreenBuffer,
  frame: Rect,
  state: TuiState,
  theme: ThemeTokens
): void {
  const modal = state.modal!;
  const bg = theme.backgroundElement;
  const innerX = frame.x + 3;
  const innerWidth = Math.max(8, frame.width - 6);
  const contentTopY = frame.height >= 14 ? frame.y + 2 : frame.y + 1;
  const footerY = frame.y + frame.height - 2;
  const visibleRows = Math.max(1, footerY - contentTopY - 1);

  const leftCol: HelpRow[] = [
    { section: "LEADER CHORDS (ctrl+x)" },
    { key: "ctrl+x a", desc: "Local agent picker" },
    { key: "ctrl+x n", desc: "New session" },
    { key: "ctrl+x l", desc: "Switch session" },
    { key: "ctrl+x m", desc: "Model picker" },
    { key: "ctrl+x r", desc: "Recommend models" },
    { key: "ctrl+x v", desc: "Attach screenshot" },
    { key: "ctrl+x g", desc: "Checkpoint timeline" },
    { key: "ctrl+x u", desc: "Undo last checkpoint" },
    { key: "ctrl+x e", desc: "Escalate to cloud" },
    { key: "ctrl+x p", desc: "View PLAN.md tasks" },
    { key: "ctrl+x d", desc: "Toggle tool details" },
    { key: "ctrl+x b", desc: "Toggle sidebar" },
    { key: "ctrl+x t", desc: "Theme picker" },
    { key: "ctrl+x s", desc: "Status diagnostics" },
    { key: "ctrl+x c", desc: "Clear session" },
    { key: "ctrl+x h", desc: "This help view" },
    { key: "ctrl+x q", desc: "Quit LocalCode" },
    { section: "DIRECT SHORTCUTS" },
    { key: "ctrl+p", desc: "Command palette" },
    { key: "tab", desc: "Cycle primary agent" },
    { key: "F2", desc: "Cycle recent model" },
    { key: "ctrl+t", desc: "Toggle thinking blocks" },
    { key: "PgUp/PgDn", desc: "Scroll transcript" },
    { key: "esc", desc: "Abort / close modal" },
    { key: "ctrl+c ×2", desc: "Exit LocalCode" },
  ];

  const rightCol: HelpRow[] = [
    { section: "COMPOSER KEYS" },
    { key: "Enter", desc: "Send message" },
    { key: "Shift+Enter", desc: "Insert newline" },
    { key: "/", desc: "Slash commands" },
    { key: "@", desc: "Attach workspace file" },
    { key: "!", desc: "Toggle shell mode" },
    { key: "↑ / ↓", desc: "Prompt history" },
    { section: "SLASH COMMANDS" },
    ...SLASH_COMMANDS_HELP.map((cmd) => ({
      key: cmd.usage.split(" ")[0] ?? cmd.usage,
      desc: cmd.description,
    })),
  ];

  const twoCols = innerWidth >= 56;
  const totalLines = twoCols
    ? Math.max(leftCol.length, rightCol.length)
    : leftCol.length + rightCol.length;
  const maxScroll = Math.max(0, totalLines - visibleRows);
  const scroll = Math.max(0, Math.min(modal.scrollOffset, maxScroll));

  const renderRow = (x: number, y: number, colWidth: number, row: HelpRow | undefined) => {
    if (!row) return;
    if (row.section) {
      buf.writeText(
        x,
        y,
        truncateDisplay(row.section, colWidth),
        { fg: theme.primary, bold: true, bg },
        colWidth
      );
      return;
    }
    const keyWidth = Math.min(13, Math.floor(colWidth * 0.4));
    const keyText = (row.key ?? "").padEnd(keyWidth, " ");
    const descBudget = Math.max(4, colWidth - keyWidth);
    buf.writeSpans(
      x,
      y,
      [
        { text: truncateDisplay(keyText, keyWidth), style: { fg: theme.secondary, bold: true } },
        { text: truncateDisplay(row.desc ?? "", descBudget), style: { fg: theme.text } },
      ],
      colWidth,
      bg
    );
  };

  if (twoCols) {
    const gap = 2;
    const colW = Math.floor((innerWidth - gap) / 2);
    const rightX = innerX + colW + gap;
    for (let i = 0; i < visibleRows; i++) {
      const idx = scroll + i;
      const y = contentTopY + i;
      renderRow(innerX, y, colW, leftCol[idx]);
      renderRow(rightX, y, colW, rightCol[idx]);
    }
  } else {
    const combined = [...leftCol, ...rightCol];
    for (let i = 0; i < visibleRows; i++) {
      renderRow(innerX, contentTopY + i, innerWidth, combined[scroll + i]);
    }
  }

  buf.drawHLine(frame.x + 1, footerY - 1, frame.width - 2, theme.borderSubtle, bg, "─");
  buf.writeText(
    innerX,
    footerY,
    truncateDisplay(modalFooterHint("help"), innerWidth),
    { fg: theme.textMuted, bg },
    innerWidth
  );
}

function renderRecommenderModal(
  buf: ScreenBuffer,
  frame: Rect,
  state: TuiState,
  theme: ThemeTokens
): void {
  const modal = state.modal!;
  const bg = theme.backgroundElement;
  const innerX = frame.x + 3;
  const innerWidth = Math.max(8, frame.width - 6);
  const footerY = frame.y + frame.height - 2;
  let y = frame.y + 1;

  const report = state.systemRecommendation;
  if (!report) {
    buf.writeText(
      innerX,
      y,
      truncateDisplay("Probing system hardware & installed models...", innerWidth),
      { fg: theme.textMuted, bg },
      innerWidth
    );
    buf.drawHLine(frame.x + 1, footerY - 1, frame.width - 2, theme.borderSubtle, bg, "─");
    buf.writeText(
      innerX,
      footerY,
      truncateDisplay(modalFooterHint("recommender"), innerWidth),
      { fg: theme.textMuted, bg },
      innerWidth
    );
    return;
  }

  const hw = report.hardware;
  const chip = hw.gpuName || hw.cpuModel;
  const resolveLabel = (id: string): string => {
    const found =
      report.recommendations.find((r) => r.model.id === id)?.model.label ??
      state.models.find((m) => m.id === id)?.label;
    return found ?? shortModelId(id);
  };

  // Top hardware summary block
  buf.writeSpans(
    innerX,
    y,
    [
      { text: chip, style: { fg: theme.primary, bold: true } },
      { text: `  ·  ${hw.totalMemoryGb} GB RAM`, style: { fg: theme.text } },
      { text: ` · ~${hw.usableGpuBudgetGb} GB GPU budget`, style: { fg: theme.info } },
    ],
    innerWidth,
    bg
  );
  y++;

  buf.writeSpans(
    innerX,
    y,
    [
      { text: "Best: ", style: { fg: theme.textMuted } },
      { text: resolveLabel(report.bestPrimaryId), style: { fg: theme.success, bold: true } },
      { text: "  ·  Vision: ", style: { fg: theme.textMuted } },
      { text: resolveLabel(report.bestVisionId), style: { fg: theme.accent, bold: true } },
    ],
    innerWidth,
    bg
  );
  y++;

  buf.drawHLine(frame.x + 1, y, frame.width - 2, theme.borderSubtle, bg, "─");
  y++;

  const listTopY = y;
  const listHeight = Math.max(1, footerY - listTopY - 1);
  const recs = report.recommendations;

  if (recs.length === 0) {
    buf.writeText(
      innerX,
      listTopY,
      truncateDisplay("No model recommendations available.", innerWidth),
      { fg: theme.textMuted, bg },
      innerWidth
    );
  } else {
    const rowsPerItem = listHeight >= 6 ? 2 : 1;
    const visibleItems = Math.max(1, Math.floor(listHeight / rowsPerItem));
    const selectedIdx = Math.max(0, Math.min(modal.selectedIndex, recs.length - 1));
    let scrollTop = 0;
    if (recs.length > visibleItems) {
      scrollTop = Math.max(
        0,
        Math.min(selectedIdx - Math.floor(visibleItems / 2), recs.length - visibleItems)
      );
    }

    for (let i = 0; i < visibleItems; i++) {
      const recIdx = scrollTop + i;
      const rec = recs[recIdx];
      if (!rec) break;

      const rowY = listTopY + i * rowsPerItem;
      const isSelected = recIdx === selectedIdx;
      const isActive = rec.model.id === state.session.modelId;
      const rowBg = isSelected ? theme.backgroundMenu : bg;

      if (isSelected) {
        buf.fillRect(
          { x: frame.x + 1, y: rowY, width: frame.width - 2, height: rowsPerItem },
          rowBg
        );
      }

      const fitBadge = rec.isBestPrimary
        ? { text: "[★ BEST]", fg: theme.success }
        : rec.fit === "ideal"
          ? { text: "[IDEAL]", fg: theme.success }
          : rec.fit === "good"
            ? { text: "[GOOD]", fg: theme.info }
            : rec.fit === "tight"
              ? { text: "[TIGHT]", fg: theme.warning }
              : rec.fit === "too-large"
                ? { text: "[TOO LARGE]", fg: theme.error }
                : { text: "[CLOUD]", fg: theme.accent };

      const rightSpans: StyledSpan[] = [
        { text: fitBadge.text, style: { fg: fitBadge.fg, bold: true } },
      ];
      if (rec.installed) {
        rightSpans.push({ text: " [INSTALLED]", style: { fg: theme.success } });
      }
      if (rec.model.supportsVision) {
        rightSpans.push({ text: " [VISION]", style: { fg: theme.secondary } });
      }

      const rightWidth = rightSpans.reduce((acc, s) => acc + stringDisplayWidth(s.text), 0);
      const drawRight = rightWidth > 0 && rightWidth + 10 <= innerWidth;
      const leftBudget = drawRight ? Math.max(6, innerWidth - rightWidth - 2) : innerWidth;

      const leftSpans: StyledSpan[] = [
        {
          text: isActive ? "● " : isSelected ? "▸ " : "  ",
          style: { fg: isActive ? theme.success : isSelected ? theme.primary : theme.textMuted },
        },
        {
          text: truncateDisplay(rec.model.label, Math.max(4, leftBudget - 2)),
          style: { fg: isSelected ? theme.primary : theme.text, bold: isSelected || !!rec.isBestPrimary },
        },
      ];

      buf.writeSpans(innerX, rowY, leftSpans, leftBudget, rowBg);
      if (drawRight) {
        buf.writeSpans(innerX + innerWidth - rightWidth, rowY, rightSpans, rightWidth, rowBg);
      }

      if (rowsPerItem === 2 && rowY + 1 < footerY - 1) {
        buf.writeText(
          innerX + 2,
          rowY + 1,
          truncateDisplay(rec.reason, Math.max(4, innerWidth - 2)),
          { fg: theme.textMuted, bg: rowBg },
          Math.max(4, innerWidth - 2)
        );
      }
    }
  }

  buf.drawHLine(frame.x + 1, footerY - 1, frame.width - 2, theme.borderSubtle, bg, "─");
  buf.writeText(
    innerX,
    footerY,
    truncateDisplay(modalFooterHint("recommender"), innerWidth),
    { fg: theme.textMuted, bg },
    innerWidth
  );
}

export function renderModal(
  buf: ScreenBuffer,
  state: TuiState,
  theme: ThemeTokens
): void {
  const modal = state.modal;
  if (!modal) return;
  if (buf.width < 24 || buf.height < 10) return;

  const width = Math.min(78, Math.max(32, buf.width - 4));
  const maxHeight = modal.kind === "status" || modal.kind === "recommender" ? 26 : 24;
  const height = Math.min(maxHeight, Math.max(12, buf.height - 4));
  const x = Math.max(0, Math.floor((buf.width - width) / 2));
  const y = Math.max(0, Math.floor((buf.height - height) / 2));
  const frame: Rect = { x, y, width, height };

  const title = modalTitle(modal.kind, state);
  buf.drawBox(frame, theme.borderActive, theme.backgroundElement, title, "esc", theme.primary);

  if (modal.kind === "status") {
    renderStatusModal(buf, frame, state, theme);
  } else if (modal.kind === "help") {
    renderHelpModal(buf, frame, state, theme);
  } else if (modal.kind === "recommender") {
    renderRecommenderModal(buf, frame, state, theme);
  } else {
    renderListModal(buf, frame, state, theme);
  }
}
