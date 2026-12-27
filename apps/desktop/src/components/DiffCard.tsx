import React, { useMemo } from "react";
import { Check, FileDiff, Terminal, X } from "lucide-react";
import type { ProposedDiff, ToolCallInfo } from "../types";

export interface DiffCardProps {
  diff?: ProposedDiff;
  tool?: ToolCallInfo;
  approvalId?: string;
  submitting?: boolean;
  onApprove?: (approvalId: string, approved: boolean) => void;
}

interface ParsedDiffRow {
  kind: "add" | "del" | "hunk" | "ctx";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseDiffLines(unifiedDiff: string): ParsedDiffRow[] {
  const rawLines = unifiedDiff.split("\n");
  const rows: ParsedDiffRow[] = [];
  let oldNum: number | null = null;
  let newNum: number | null = null;

  for (const line of rawLines) {
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      oldNum = Number(hunkMatch[1]);
      newNum = Number(hunkMatch[2]);
      rows.push({ kind: "hunk", oldLine: null, newLine: null, text: line });
      continue;
    }

    if (
      (oldNum === null &&
        newNum === null &&
        (line.startsWith("+++") || line.startsWith("---"))) ||
      line.startsWith("\\ No newline")
    ) {
      rows.push({ kind: "hunk", oldLine: null, newLine: null, text: line });
      continue;
    }

    if (line.startsWith("+")) {
      rows.push({
        kind: "add",
        oldLine: null,
        newLine: newNum,
        text: line,
      });
      if (newNum !== null) newNum += 1;
      continue;
    }

    if (line.startsWith("-")) {
      rows.push({
        kind: "del",
        oldLine: oldNum,
        newLine: null,
        text: line,
      });
      if (oldNum !== null) oldNum += 1;
      continue;
    }

    rows.push({
      kind: "ctx",
      oldLine: oldNum,
      newLine: newNum,
      text: line,
    });
    if (oldNum !== null) oldNum += 1;
    if (newNum !== null) newNum += 1;
  }

  return rows;
}

export const DiffCard: React.FC<DiffCardProps> = ({
  diff,
  tool,
  approvalId,
  submitting,
  onApprove,
}) => {
  const isInteractive = Boolean(approvalId && onApprove);
  const rows = useMemo(
    () => (diff ? parseDiffLines(diff.unifiedDiff) : []),
    [diff],
  );

  const headerTitle =
    diff?.path ??
    (tool?.name === "run_command"
      ? "Run Shell Command"
      : tool?.name ?? "Proposed Change");

  const isCommandApproval = !diff && tool?.name === "run_command";

  return (
    <div
      className={`diff-card${approvalId ? " diff-card-pending" : ""}${
        isInteractive ? "" : " readonly"
      }`}
    >
      <div className="diff-card-header">
        <div className="diff-header-left">
          {diff ? (
            <FileDiff size={14} style={{ color: "var(--accent-blue-text)" }} />
          ) : (
            <Terminal size={14} style={{ color: "var(--accent-amber-text)" }} />
          )}
          <span className="diff-path" title={headerTitle}>
            {headerTitle}
          </span>
          {isInteractive && (
            <span className="pill pill-amber">Approval Required</span>
          )}
        </div>

        {diff && (
          <div className="diff-stats tabular-nums">
            <span className="diff-stat-add">+{diff.addedLines}</span>
            <span className="diff-stat-del">-{diff.removedLines}</span>
          </div>
        )}
      </div>

      {diff ? (
        <div className="diff-body" role="region" aria-label={`Diff for ${diff.path}`}>
          {rows.map((row, idx) => (
            <div key={idx} className={`diff-line ${row.kind}`}>
              <span className="diff-ln tabular-nums" aria-hidden="true">
                {row.oldLine ?? ""}
              </span>
              <span className="diff-ln tabular-nums" aria-hidden="true">
                {row.newLine ?? ""}
              </span>
              <span className="diff-code">{row.text || " "}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="diff-command-preview">
          {tool?.name === "run_command" && typeof tool.args.command === "string"
            ? `$ ${tool.args.command}`
            : JSON.stringify(tool?.args ?? {}, null, 2)}
        </div>
      )}

      {isInteractive && approvalId && onApprove && (
        <div className="diff-card-footer">
          <span className="diff-footer-hint">
            {isCommandApproval
              ? "Review command before executing"
              : "Review before applying to workspace"}
          </span>
          <div className="diff-actions">
            <button
              type="button"
              className="btn-reject"
              disabled={submitting}
              aria-busy={submitting || undefined}
              onClick={() => onApprove(approvalId, false)}
            >
              <X size={13} />
              <span>Reject</span>
            </button>
            <button
              type="button"
              className="btn-accept"
              disabled={submitting}
              aria-busy={submitting || undefined}
              onClick={() => onApprove(approvalId, true)}
            >
              <Check size={13} />
              <span>{isCommandApproval ? "Run" : "Apply"}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
