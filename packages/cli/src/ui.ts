import type {
  AgentEvent,
  Checkpoint,
  LoopPausePayload,
  ModelConfig,
  PlanTask,
  ProposedDiff,
  SessionMetrics,
  SessionState,
  ToolCallInfo,
} from "@localcode/core";
import {
  ansi,
  box,
  formatDuration,
  formatTokens,
  hr,
  progressBar,
  terminalWidth,
  truncate,
} from "./ansi.js";
import { SLASH_COMMANDS_HELP } from "./commands.js";

/**
 * Renders the compact status header:
 * active model, [LEAN]/[FULL] mode, Ollama GPU health, context bar, checkpoint count.
 */
export function renderHeader(session: SessionState, modelLabel?: string): string {
  const { metrics, checkpoints } = session;
  const modelDisplay = modelLabel ?? session.modelId;

  const modeBadge =
    session.mode === "lean"
      ? ansi.bold(ansi.cyan("[LEAN]"))
      : ansi.bold(ansi.magenta("[FULL]"));

  let ollamaText: string;
  if (metrics.ollamaHealth?.reachable) {
    const proc = metrics.ollamaHealth.processor ?? "online";
    const isFullGpu = proc.toLowerCase().includes("100%") && proc.toLowerCase().includes("gpu");
    ollamaText = isFullGpu
      ? ansi.green(`● ${proc}`)
      : ansi.yellow(`● ${proc}`);
  } else {
    ollamaText = ansi.dim("○ offline");
  }

  const ratio =
    metrics.contextLimit > 0
      ? metrics.contextTokensEstimate / metrics.contextLimit
      : 0;
  const ctxBar = progressBar(ratio, 8);
  const ctxLabel = `ctx ${formatTokens(metrics.contextTokensEstimate)} / ${formatTokens(metrics.contextLimit)}`;

  const cpCount = checkpoints.length;
  const cpLabel = ansi.dim(`cp ${cpCount}`);

  const line1 = `${ansi.bold(ansi.brightWhite("localcode"))}  ${ansi.brightCyan(modelDisplay)}  ${modeBadge}  ${ollamaText}`;
  const line2 = `${ctxBar} ${ansi.dim(ctxLabel)}  ${ansi.dim("│")}  ${cpLabel}  ${ansi.dim("│")}  ${ansi.dim(truncate(session.cwd, 42))}`;

  return [hr(), line1, line2, hr()].join("\n");
}

/**
 * Summarizes the primary target argument for a tool call.
 */
export function summarizeToolTarget(tool: ToolCallInfo): string {
  const args = tool.args ?? {};
  switch (tool.name) {
    case "read_file":
    case "edit_file": {
      const p = args.path ?? args.file ?? args.filePath;
      return typeof p === "string" ? p : "";
    }
    case "search_files": {
      const q = args.query ?? args.pattern;
      return typeof q === "string" ? `"${truncate(q, 40)}"` : "";
    }
    case "run_command": {
      const cmd = args.command ?? args.cmd;
      return typeof cmd === "string" ? truncate(cmd, 56) : "";
    }
    default:
      return "";
  }
}

/**
 * Renders a compact tool invocation line, e.g.:
 * `▸ read_file bookmarks.py`
 */
export function renderToolCall(tool: ToolCallInfo): string {
  const target = summarizeToolTarget(tool);
  const suffix = target ? ` ${ansi.white(target)}` : "";
  return `${ansi.cyan("▸")} ${ansi.bold(tool.name)}${suffix}`;
}

/**
 * Renders a compact tool result line, e.g.:
 * `▸ read_file bookmarks.py  0.1s`
 * `▸ edit_file bookmarks.py (+6 / -2)  0.1s`
 */
export function renderToolResult(
  event: Extract<AgentEvent, { type: "tool.result" }>,
  targetHint?: string
): string {
  const icon = event.ok ? ansi.green("✓") : ansi.red("✗");
  const target = event.diff?.path ?? targetHint ?? "";
  const targetPart = target ? ` ${ansi.white(target)}` : "";

  let diffPart = "";
  if (event.diff) {
    const added = ansi.green(`+${event.diff.addedLines}`);
    const removed = ansi.red(`-${event.diff.removedLines}`);
    diffPart = ` (${added} / ${removed})`;
  }

  const durPart = ansi.dim(`  ${formatDuration(event.durationMs)}`);
  return `${icon} ${ansi.dim(event.name)}${targetPart}${diffPart}${durPart}`;
}

/**
 * Colorizes a unified diff (green `+`, red `-`, cyan `@@`, dim context).
 */
export function renderDiff(
  diff: ProposedDiff,
  opts: { maxLines?: number } = {}
): string {
  const maxLines = opts.maxLines ?? 120;
  const header = `${ansi.bold(ansi.white(diff.path))} ${ansi.dim("(")}${ansi.green(`+${diff.addedLines}`)} ${ansi.dim("/")} ${ansi.red(`-${diff.removedLines}`)}${ansi.dim(")")}`;

  const rawLines = diff.unifiedDiff.split("\n");
  const visibleLines = rawLines.slice(0, maxLines);

  const styledLines = visibleLines.map((line) => {
    if (line.startsWith("+++") || line.startsWith("---")) {
      return ansi.bold(ansi.dim(line));
    }
    if (line.startsWith("@@")) {
      return ansi.cyan(line);
    }
    if (line.startsWith("+")) {
      return ansi.green(line);
    }
    if (line.startsWith("-")) {
      return ansi.red(line);
    }
    return ansi.dim(line);
  });

  if (rawLines.length > maxLines) {
    styledLines.push(ansi.dim(`… (${rawLines.length - maxLines} more lines truncated)`));
  }

  return [header, ...styledLines].join("\n");
}

/**
 * Renders the interactive approval prompt for a tool call / proposed diff.
 */
export function renderApprovalPrompt(tool: ToolCallInfo, diff?: ProposedDiff): string {
  const sections: string[] = [];
  if (diff) {
    sections.push(renderDiff(diff));
  } else {
    const target = summarizeToolTarget(tool);
    sections.push(
      box(
        [
          `${ansi.bold("Tool:")} ${ansi.cyan(tool.name)}`,
          ...(target ? [`${ansi.bold("Target:")} ${target}`] : []),
        ],
        { title: ansi.yellow("Approval Required"), borderColor: ansi.yellow }
      )
    );
  }

  const choices = [
    `${ansi.bold(ansi.green("[y]"))} apply`,
    `${ansi.bold(ansi.red("[n]"))} reject`,
    `${ansi.bold(ansi.cyan("[a]"))} auto-approve session`,
  ].join("  ");

  sections.push(choices);
  return sections.join("\n");
}

/**
 * Renders the Loop Guard interactive pause prompt.
 */
export function renderLoopPausePrompt(payload: LoopPausePayload): string {
  const escalateTarget = payload.suggestedEscalationModelId ?? "9router/auto-coding";
  const lines = [
    `${ansi.bold("Reason:")} ${payload.reason}`,
    `${ansi.bold("Strikes:")} ${payload.strikeCount}  ${ansi.dim("│")}  ${ansi.dim(truncate(payload.errorSignature, 54))}`,
    "",
    `${ansi.bold(ansi.yellow("[1]"))} Reset Fresh (undo & clear)  ${ansi.bold(ansi.cyan("[2]"))} Escalate to ${escalateTarget}  ${ansi.bold(ansi.red("[3]"))} Stop`,
  ];

  return box(lines, {
    title: ansi.bold(ansi.yellow("Loop Guard Paused")),
    borderColor: ansi.yellow,
    width: Math.min(terminalWidth(), 86),
  });
}

/**
 * Renders PLAN.md tasks as a status checklist.
 */
export function renderPlan(tasks: PlanTask[], planPath = "PLAN.md"): string {
  if (tasks.length === 0) {
    return ansi.dim(`No tasks found in ${planPath}.`);
  }

  const doneCount = tasks.filter((t) => t.done).length;
  const header = `${ansi.bold(planPath)} ${ansi.dim(`(${doneCount}/${tasks.length} done)`)}`;
  const rows = tasks.map((t) => {
    const check = t.done ? ansi.green("[x]") : ansi.dim("[ ]");
    const id = ansi.bold(ansi.cyan(t.id));
    const title = t.done ? ansi.dim(t.title) : ansi.white(t.title);
    const files = t.files.length > 0 ? ansi.dim(` (${t.files.join(", ")})`) : "";
    return `  ${check} ${id} ${title}${files}`;
  });

  return [header, ...rows].join("\n");
}

const TIER_ORDER: Array<{ tier: ModelConfig["tier"]; label: string }> = [
  { tier: "local-fast", label: "Local Fast" },
  { tier: "local-medium", label: "Local Medium" },
  { tier: "local-heavy", label: "Local Heavy" },
  { tier: "local-vision", label: "Local Vision (Images)" },
  { tier: "cloud", label: "Cloud" },
];

/**
 * Renders a numbered model picker grouped by tier.
 */
export function renderModelPicker(
  models: ModelConfig[],
  currentModelId: string
): { text: string; orderedModels: ModelConfig[] } {
  const orderedModels: ModelConfig[] = [];
  const lines: string[] = [ansi.bold("Select Model")];

  for (const group of TIER_ORDER) {
    const inTier = models.filter((m) => m.tier === group.tier);
    if (inTier.length === 0) continue;

    lines.push("");
    lines.push(ansi.bold(ansi.cyan(`  ${group.label}`)));

    for (const m of inTier) {
      orderedModels.push(m);
      const idx = orderedModels.length;
      const active = m.id === currentModelId;
      const marker = active ? ansi.green("●") : " ";
      const num = ansi.bold(`${idx}.`.padStart(3));
      const label = active ? ansi.bold(ansi.green(m.label)) : ansi.white(m.label);
      const meta = ansi.dim(`[${m.defaultMode} · ${formatTokens(m.contextLimit)}]`);
      const idStr = ansi.dim(m.id);
      lines.push(`  ${marker} ${num} ${label} ${meta}  ${idStr}`);
    }
  }

  return { text: lines.join("\n"), orderedModels };
}

/**
 * Renders saved checkpoints.
 */
export function renderCheckpoints(checkpoints: Checkpoint[]): string {
  if (checkpoints.length === 0) {
    return ansi.dim("No checkpoints saved in this session yet.");
  }

  const lines = [ansi.bold(`Checkpoints (${checkpoints.length})`)];
  checkpoints.forEach((cp, idx) => {
    const num = ansi.dim(`${idx + 1}.`);
    const id = ansi.cyan(cp.id);
    const label = ansi.white(cp.label);
    const time = ansi.dim(cp.createdAt);
    const git = cp.gitRef ? ansi.dim(` [${cp.gitRef.slice(0, 7)}]`) : "";
    lines.push(`  ${num} ${id}  ${label}${git}  ${time}`);
  });
  return lines.join("\n");
}

/**
 * Renders a compact turn completion footer.
 */
export function renderTurnFooter(
  durationMs: number,
  tokensPerSec?: number,
  metrics?: SessionMetrics
): string {
  const parts: string[] = [formatDuration(durationMs)];
  if (typeof tokensPerSec === "number" && tokensPerSec > 0) {
    parts.push(`${tokensPerSec.toFixed(1)} tok/s`);
  }
  if (metrics) {
    parts.push(
      `ctx ${formatTokens(metrics.contextTokensEstimate)}/${formatTokens(metrics.contextLimit)}`
    );
  }
  return ansi.dim(`─── ${parts.join(" · ")}`);
}

/**
 * Renders slash command and @file mention help.
 */
export function renderHelp(): string {
  const lines: string[] = [
    ansi.bold("Slash Commands"),
    ...SLASH_COMMANDS_HELP.map(
      (c) => `  ${ansi.cyan(c.usage.padEnd(22))} ${ansi.dim(c.description)}`
    ),
    "",
    ansi.bold("File Mentions"),
    `  Use ${ansi.cyan("@path/to/file")} in any prompt to attach file contents (e.g. ${ansi.dim("fix bug in @src/app.ts")}).`,
  ];
  return lines.join("\n");
}
