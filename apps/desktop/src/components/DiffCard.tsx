import React from "react";
import { Check, FileDiff, Terminal, X } from "lucide-react";
import type { ProposedDiff, ToolCallInfo } from "../types";

interface DiffCardProps {
  diff?: ProposedDiff;
  tool?: ToolCallInfo;
  approvalId?: string;
  submitting?: boolean;
  onApprove?: (approvalId: string, approved: boolean) => void;
}

function classifyDiffLine(line: string): "add" | "del" | "hunk" | "ctx" {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+++") || line.startsWith("---")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

export const DiffCard: React.FC<DiffCardProps> = ({
  diff,
  tool,
  approvalId,
  submitting,
  onApprove,
}) => {
  const isInteractive = Boolean(approvalId && onApprove);
  const lines = diff ? diff.unifiedDiff.split("\n") : [];

  const headerTitle =
    diff?.path ??
    (tool?.name === "run_command"
      ? "Run Shell Command"
      : tool?.name ?? "Proposed Change");

  return (
    <div className={`diff-card ${isInteractive ? "" : "readonly"}`}>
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
          <div className="diff-stats">
            <span className="diff-stat-add">+{diff.addedLines}</span>
            <span className="diff-stat-del">-{diff.removedLines}</span>
          </div>
        )}
      </div>

      {diff ? (
        <div className="diff-body">
          {lines.map((line, idx) => {
            const cls = classifyDiffLine(line);
            return (
              <div key={idx} className={`diff-line ${cls}`}>
                {line || " "}
              </div>
            );
          })}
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
            Review before applying to workspace
          </span>
          <div className="diff-actions">
            <button
              type="button"
              className="btn-reject"
              disabled={submitting}
              onClick={() => onApprove(approvalId, false)}
            >
              <X size={13} />
              <span>Reject</span>
            </button>
            <button
              type="button"
              className="btn-accept"
              disabled={submitting}
              onClick={() => onApprove(approvalId, true)}
            >
              <Check size={13} />
              <span>Accept</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
