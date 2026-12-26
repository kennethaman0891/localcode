import React from "react";
import { AlertTriangle, RotateCcw, Sparkles, Square } from "lucide-react";
import type { LoopPausePayload } from "../types";

interface LoopGuardBannerProps {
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
  return (
    <div className="loop-guard-banner" role="alert">
      <div className="loop-guard-top">
        <div>
          <div className="loop-guard-title-row">
            <AlertTriangle size={15} />
            <span>Loop Guard Paused Execution</span>
            <span className="pill pill-red">
              Strike {payload.strikeCount}
            </span>
          </div>
          <p className="loop-guard-reason">{payload.reason}</p>
        </div>
      </div>

      {payload.errorSignature && (
        <div className="loop-guard-sig">{payload.errorSignature}</div>
      )}

      <div className="loop-guard-actions">
        <button
          type="button"
          className="btn-loop-reset"
          disabled={busy}
          onClick={() => onResolve("reset_fresh")}
        >
          <RotateCcw size={13} />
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
          <Sparkles size={13} />
          <span>
            Escalate to 9Router
            {payload.suggestedEscalationModelId
              ? ` (${payload.suggestedEscalationModelId.split("/").pop()})`
              : ""}
          </span>
        </button>

        <button
          type="button"
          className="btn-loop-stop"
          disabled={busy}
          onClick={() => onResolve("stop")}
        >
          <Square size={12} fill="currentColor" />
          <span>Stop</span>
        </button>
      </div>
    </div>
  );
};
