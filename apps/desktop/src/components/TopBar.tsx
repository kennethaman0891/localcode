import React, { useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  FolderOpen,
  PanelLeft,
  PanelRight,
  Pencil,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { isNativeDialogAvailable } from "../nativeDialog";
import type {
  AgentProfile,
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
  agents?: AgentProfile[];
  selectedAgentId?: string;
  onSelectAgent?: (agentId: string) => void;
  models: ModelConfig[];
  selectedModelId: string;
  onSelectModel: (modelId: string) => void;
  mode: PromptMode;
  onChangeMode: (mode: PromptMode) => void;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  inspectorOpen?: boolean;
  onToggleInspector?: () => void;
}

const TIER_ORDER: { tier: ModelTier; label: string }[] = [
  { tier: "local-fast", label: "Local Fast" },
  { tier: "local-medium", label: "Local Medium" },
  { tier: "local-heavy", label: "Local Heavy" },
  { tier: "local-vision", label: "Local Vision (Images)" },
  { tier: "cloud", label: "Cloud" },
];

function parseWorkspacePath(cwdPath: string): {
  parent: string;
  name: string;
} {
  const trimmed = cwdPath.replace(/[\\/]+$/, "");
  if (!trimmed) {
    return { parent: "", name: cwdPath || "/" };
  }
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0) {
    return { parent: "", name: trimmed };
  }
  const name = parts[parts.length - 1];
  const parent = parts.length >= 2 ? parts[parts.length - 2] : "";
  return { parent, name };
}

export const TopBar: React.FC<TopBarProps> = ({
  wsUrl,
  connectionStatus,
  onReconnect,
  cwd,
  onChangeCwd,
  onPickCwd,
  pickingCwd = false,
  agents = [],
  selectedAgentId = "",
  onSelectAgent,
  models,
  selectedModelId,
  onSelectModel,
  mode,
  onChangeMode,
  sidebarOpen = true,
  onToggleSidebar,
  inspectorOpen = true,
  onToggleInspector,
}) => {
  const [editingCwd, setEditingCwd] = useState(false);
  const [cwdDraft, setCwdDraft] = useState(cwd);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [agentMenuOpen, setAgentMenuOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const agentDropdownRef = useRef<HTMLDivElement | null>(null);

  const isDisconnected = connectionStatus !== "connected";

  // Reset inline cwd editor when cwd changes (e.g. session switch)
  useEffect(() => {
    setEditingCwd(false);
    setCwdDraft(cwd);
  }, [cwd]);

  // Close menus if disconnected
  useEffect(() => {
    if (isDisconnected) {
      setModelMenuOpen(false);
      setAgentMenuOpen(false);
    }
  }, [isDisconnected]);

  useEffect(() => {
    if (!modelMenuOpen && !agentMenuOpen) return;

    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        modelMenuOpen &&
        dropdownRef.current &&
        !dropdownRef.current.contains(target)
      ) {
        setModelMenuOpen(false);
      }
      if (
        agentMenuOpen &&
        agentDropdownRef.current &&
        !agentDropdownRef.current.contains(target)
      ) {
        setAgentMenuOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setModelMenuOpen(false);
        setAgentMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleMouseDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [modelMenuOpen, agentMenuOpen]);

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

  const activeModel = models.find((m) => m.id === selectedModelId);
  const activeAgent = agents.find((a) => a.id === selectedAgentId);
  const workspace = parseWorkspacePath(cwd);

  const connectionLabel =
    connectionStatus === "connected"
      ? "Live"
      : connectionStatus === "connecting"
        ? "Connecting"
        : "Offline";

  return (
    <header className="topbar">
      <div className="topbar-left">
        {onToggleSidebar && (
          <button
            type="button"
            className={`rail-toggle ${sidebarOpen ? "active" : ""}`}
            onClick={onToggleSidebar}
            aria-label={sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
            aria-pressed={sidebarOpen}
            title={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
          >
            <PanelLeft size={15} />
          </button>
        )}

        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <Sparkles size={13} strokeWidth={2} />
          </span>
          <span className="brand-name">LocalCode</span>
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
              aria-label="Workspace folder path"
              autoFocus
            />
            <button
              type="button"
              className="btn-ghost-xs"
              onClick={commitCwd}
              title="Apply workspace path"
              aria-label="Apply workspace path"
            >
              <Check size={12} />
            </button>
            <button
              type="button"
              className="btn-ghost-xs"
              onClick={() => setEditingCwd(false)}
              title="Cancel"
              aria-label="Cancel editing workspace path"
            >
              <X size={12} />
            </button>
          </div>
        ) : (
          <div className="cwd-group">
            <button
              type="button"
              className="cwd-pill"
              onClick={handleCwdPillClick}
              disabled={pickingCwd}
              title={cwd}
            >
              <FolderOpen size={13} />
              <span className="cwd-breadcrumb">
                {workspace.parent && (
                  <span className="cwd-parent">{workspace.parent}/</span>
                )}
                <span className="cwd-name">{workspace.name}</span>
              </span>
            </button>
            <button
              type="button"
              className="btn-ghost-xs cwd-edit-btn"
              onClick={startEditCwd}
              disabled={pickingCwd}
              title="Edit workspace path"
              aria-label="Edit workspace path"
            >
              <Pencil size={11} />
            </button>
          </div>
        )}

        <div
          className={`conn-indicator ${connectionStatus}`}
          title={`${connectionLabel} · ${wsUrl}`}
          role="status"
          aria-live="polite"
        >
          <span
            className={`conn-dot ${connectionStatus === "connected" ? "pulse" : ""}`}
            aria-hidden="true"
          />
          <span className="conn-label">{connectionLabel}</span>
        </div>

        {connectionStatus === "disconnected" && (
          <button
            type="button"
            className="btn-ghost-xs conn-reconnect-btn"
            onClick={onReconnect}
            title={`Reconnect to daemon (${wsUrl})`}
          >
            <RefreshCw size={11} />
            <span>Reconnect</span>
          </button>
        )}
      </div>

      <div className="topbar-right">
        {agents.length > 0 && onSelectAgent && (
          <div className="model-dropdown" ref={agentDropdownRef}>
            <button
              type="button"
              className={`model-trigger ${agentMenuOpen ? "open" : ""}`}
              onClick={() => setAgentMenuOpen((prev) => !prev)}
              disabled={isDisconnected}
              aria-haspopup="listbox"
              aria-expanded={agentMenuOpen}
              aria-label="Select Agent"
              title={activeAgent?.description ?? "Select agent profile"}
            >
              <Bot size={12} style={{ flexShrink: 0, opacity: 0.8 }} />
              <span className="model-trigger-label">
                {activeAgent ? activeAgent.name : "Agent"}
              </span>
              <ChevronDown
                size={13}
                className={`model-trigger-chevron ${agentMenuOpen ? "open" : ""}`}
                aria-hidden="true"
              />
            </button>

            {agentMenuOpen && (
              <div
                className="model-menu"
                role="listbox"
                aria-label="Available agents"
              >
                {(["primary", "subagent"] as const).map((role) => {
                  const groupItems = agents.filter((a) => a.role === role);
                  if (groupItems.length === 0) return null;
                  return (
                    <div key={role} className="model-group">
                      <div className="model-group-label">
                        {role === "primary" ? "Primary Agents" : "Subagents"}
                      </div>
                      {groupItems.map((agent) => {
                        const isSelected = agent.id === selectedAgentId;
                        return (
                          <button
                            key={agent.id}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            className={`model-option ${isSelected ? "active" : ""}`}
                            onClick={() => {
                              onSelectAgent(agent.id);
                              setAgentMenuOpen(false);
                            }}
                          >
                            <div className="model-option-main">
                              <span
                                className="model-option-check"
                                aria-hidden="true"
                              >
                                {isSelected && <Check size={13} />}
                              </span>
                              <span className="model-option-label">
                                {agent.name}
                              </span>
                              <span className="model-ctx-pill mono">
                                {agent.defaultMode.toUpperCase()}
                              </span>
                            </div>
                            {agent.description && (
                              <span className="model-option-notes">
                                {agent.description}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        <div className="model-dropdown" ref={dropdownRef}>
          <button
            type="button"
            className={`model-trigger ${modelMenuOpen ? "open" : ""}`}
            onClick={() => setModelMenuOpen((prev) => !prev)}
            disabled={isDisconnected || models.length === 0}
            aria-haspopup="listbox"
            aria-expanded={modelMenuOpen}
            aria-label="Select Model"
          >
            <span className="model-trigger-label">
              {activeModel ? activeModel.label : "No models loaded"}
            </span>
            <ChevronDown
              size={13}
              className={`model-trigger-chevron ${modelMenuOpen ? "open" : ""}`}
              aria-hidden="true"
            />
          </button>

          {modelMenuOpen && groupedModels.length > 0 && (
            <div
              className="model-menu"
              role="listbox"
              aria-label="Available models"
            >
              {groupedModels.map((group) => (
                <div key={group.tier} className="model-group">
                  <div className="model-group-label">{group.label}</div>
                  {group.items.map((m) => {
                    const isSelected = m.id === selectedModelId;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`model-option ${isSelected ? "active" : ""}`}
                        onClick={() => {
                          onSelectModel(m.id);
                          setModelMenuOpen(false);
                        }}
                      >
                        <div className="model-option-main">
                          <span
                            className="model-option-check"
                            aria-hidden="true"
                          >
                            {isSelected && <Check size={13} />}
                          </span>
                          <span className="model-option-label">{m.label}</span>
                          <span className="model-ctx-pill mono tabular-nums">
                            {Math.round(m.contextLimit / 1000)}k
                          </span>
                        </div>
                        {m.notes && (
                          <span className="model-option-notes">{m.notes}</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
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
            disabled={isDisconnected}
            aria-pressed={mode === "lean"}
          >
            LEAN
          </button>
          <button
            type="button"
            className={`mode-pill ${mode === "full" ? "active-full" : ""}`}
            onClick={() => onChangeMode("full")}
            disabled={isDisconnected}
            aria-pressed={mode === "full"}
          >
            FULL
          </button>
        </div>

        {onToggleInspector && (
          <button
            type="button"
            className={`rail-toggle ${inspectorOpen ? "active" : ""}`}
            onClick={onToggleInspector}
            aria-label={
              inspectorOpen ? "Collapse inspector" : "Expand inspector"
            }
            aria-pressed={inspectorOpen}
            title={inspectorOpen ? "Hide inspector" : "Show inspector"}
          >
            <PanelRight size={15} />
          </button>
        )}
      </div>
    </header>
  );
};
