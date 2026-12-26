import React, { useState } from "react";
import {
  ChevronDown,
  FolderOpen,
  Pencil,
  RefreshCw,
  Terminal,
  Check,
  X,
} from "lucide-react";
import { isNativeDialogAvailable } from "../nativeDialog";
import type {
  ConnectionStatus,
  ModelConfig,
  ModelTier,
  PromptMode,
} from "../types";

interface TopBarProps {
  wsUrl: string;
  connectionStatus: ConnectionStatus;
  onReconnect: () => void;
  cwd: string;
  onChangeCwd: (nextCwd: string) => void;
  onPickCwd: () => void | Promise<void>;
  pickingCwd?: boolean;
  models: ModelConfig[];
  selectedModelId: string;
  onSelectModel: (modelId: string) => void;
  mode: PromptMode;
  onChangeMode: (mode: PromptMode) => void;
}

const TIER_ORDER: { tier: ModelTier; label: string }[] = [
  { tier: "local-fast", label: "Local Fast" },
  { tier: "local-medium", label: "Local Medium" },
  { tier: "local-heavy", label: "Local Heavy" },
  { tier: "cloud", label: "Cloud" },
];

export const TopBar: React.FC<TopBarProps> = ({
  wsUrl,
  connectionStatus,
  onReconnect,
  cwd,
  onChangeCwd,
  onPickCwd,
  pickingCwd = false,
  models,
  selectedModelId,
  onSelectModel,
  mode,
  onChangeMode,
}) => {
  const [editingCwd, setEditingCwd] = useState(false);
  const [cwdDraft, setCwdDraft] = useState(cwd);

  const startEditCwd = () => {
    setCwdDraft(cwd);
    setEditingCwd(true);
  };

  const handleCwdPillClick = () => {
    if (pickingCwd) return;
    if (isNativeDialogAvailable()) {
      void onPickCwd();
    } else {
      startEditCwd();
    }
  };

  const commitCwd = () => {
    const trimmed = cwdDraft.trim();
    setEditingCwd(false);
    if (trimmed && trimmed !== cwd) {
      onChangeCwd(trimmed);
    }
  };

  const groupedModels = TIER_ORDER.map(({ tier, label }) => ({
    tier,
    label,
    items: models.filter((m) => m.tier === tier),
  })).filter((g) => g.items.length > 0);

  return (
    <header className="topbar">
      <div className="topbar-left">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <Terminal size={14} strokeWidth={2.3} />
          </span>
          <span>LocalCode</span>
        </div>

        <span className="topbar-divider" />

        {editingCwd ? (
          <div className="cwd-editor">
            <input
              className="cwd-input mono"
              value={cwdDraft}
              onChange={(e) => setCwdDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitCwd();
                if (e.key === "Escape") setEditingCwd(false);
              }}
              placeholder="/path/to/workspace"
              autoFocus
            />
            <button
              type="button"
              className="btn-ghost-xs"
              onClick={commitCwd}
              title="Apply workspace path"
            >
              <Check size={12} />
            </button>
            <button
              type="button"
              className="btn-ghost-xs"
              onClick={() => setEditingCwd(false)}
              title="Cancel"
            >
              <X size={12} />
            </button>
          </div>
        ) : (
          <div className="cwd-group">
            <button
              type="button"
              className="cwd-pill mono"
              onClick={handleCwdPillClick}
              disabled={pickingCwd}
              title={`Project folder for this session: ${cwd} (click to open folder)`}
            >
              <FolderOpen size={13} />
              <span>{cwd}</span>
            </button>
            <button
              type="button"
              className="btn-ghost-xs cwd-edit-btn"
              onClick={startEditCwd}
              disabled={pickingCwd}
              title="Edit project folder path manually"
              aria-label="Edit project folder path manually"
            >
              <Pencil size={11} />
            </button>
          </div>
        )}

        <div className={`conn-badge ${connectionStatus}`}>
          <span
            className={`status-dot ${connectionStatus === "connected" ? "pulse" : ""}`}
          />
          {connectionStatus === "connected" && (
            <span className="mono">Connected {wsUrl}</span>
          )}
          {connectionStatus === "connecting" && <span>Connecting...</span>}
          {connectionStatus === "disconnected" && <span>Disconnected</span>}
        </div>

        {connectionStatus !== "connected" && (
          <button
            type="button"
            className="btn-ghost-xs"
            onClick={onReconnect}
            title="Reconnect to daemon"
          >
            <RefreshCw size={11} />
            <span>Reconnect</span>
          </button>
        )}
      </div>

      <div className="topbar-right">
        <div className="model-select-wrap">
          <select
            className="model-select"
            value={selectedModelId}
            onChange={(e) => onSelectModel(e.target.value)}
            disabled={models.length === 0}
            aria-label="Select Model"
          >
            {models.length === 0 ? (
              <option value="">No models loaded</option>
            ) : (
              groupedModels.map((group) => (
                <optgroup key={group.tier} label={group.label}>
                  {group.items.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} ({Math.round(m.contextLimit / 1000)}k)
                    </option>
                  ))}
                </optgroup>
              ))
            )}
          </select>
          <ChevronDown size={13} className="model-select-chevron" />
        </div>

        <div
          className="mode-toggle"
          role="group"
          aria-label="Prompt mode"
          title="LEAN: concise prompt optimized for local models. FULL: verbose instructions for heavy/cloud models."
        >
          <button
            type="button"
            className={`mode-pill ${mode === "lean" ? "active-lean" : ""}`}
            onClick={() => onChangeMode("lean")}
          >
            LEAN
          </button>
          <button
            type="button"
            className={`mode-pill ${mode === "full" ? "active-full" : ""}`}
            onClick={() => onChangeMode("full")}
          >
            FULL
          </button>
        </div>
      </div>
    </header>
  );
};
