import React from "react";
import { AlertTriangle, RotateCcw, Sparkles, Square } from "lucide-react";
import type { LoopPausePayload } from "../types";

export interface LoopGuardBannerProps {
  payload: LoopPausePayload;
  busy?: boolean;
  onResolve: (
    action: "reset_fresh" | "escalate" | "stop",
    escalateModelId?: string,
  ) => void;
}

export const LoopGuardBanner: React.FC<LoopGuardBannerProps> = ({
  payload,
  busy,
  onResolve,
}) => {
  const escalateLabel = payload.suggestedEscalationModelId
    ? `Escalate (${payload.suggestedEscalationModelId.split("/").pop()})`
    : "Escalate";

  return (
    <div className="loop-guard-banner" role="alert" aria-live="assertive">
      <div className="loop-guard-top">
        <div className="loop-guard-title-row">
          <AlertTriangle size={14} className="loop-guard-icon" />
          <span className="loop-guard-heading">Loop Guard Paused</span>
          <span className="pill pill-red tabular-nums">
            Strike {payload.strikeCount}
          </span>
        </div>
        <p className="loop-guard-reason">{payload.reason}</p>
      </div>

      {payload.errorSignature && (
        <div className="loop-guard-sig" title={payload.errorSignature}>
          {payload.errorSignature}
        </div>
      )}

      <div className="loop-guard-actions">
        <button
          type="button"
          className="btn-loop-reset"
          disabled={busy}
          onClick={() => onResolve("reset_fresh")}
        >
          <RotateCcw size={12} />
          <span>Reset Fresh</span>
        </button>

        <button
          type="button"
          className="btn-loop-escalate"
          disabled={busy}
          onClick={() =>
            onResolve("escalate", payload.suggestedEscalationModelId)
          }
          title={
            payload.suggestedEscalationModelId
              ? `Escalate to ${payload.suggestedEscalationModelId}`
              : "Escalate to 9Router cloud model"
          }
        >
          <Sparkles size={12} />
          <span>{escalateLabel}</span>
        </button>

        <button
          type="button"
          className="btn-loop-stop"
          disabled={busy}
          onClick={() => onResolve("stop")}
        >
          <Square size={11} fill="currentColor" />
          <span>Stop</span>
        </button>
      </div>
    </div>
  );
};
