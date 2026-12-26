import React from "react";
import {
  Activity,
  Cpu,
  FileDiff,
  Gauge,
  History,
  RefreshCw,
  Undo2,
} from "lucide-react";
import type { Checkpoint, OllamaHealth, SessionMetrics } from "../types";

interface InspectorProps {
  metrics?: SessionMetrics;
  ollamaHealth?: OllamaHealth;
  changedFiles: string[];
  checkpoints: Checkpoint[];
  onRefreshHealth: () => void;
  onUndoCheckpoint: (checkpointId: string) => void;
  disabled?: boolean;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "—";
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(0)} MB`;
}

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function getOllamaStatusBadge(health?: OllamaHealth): {
  label: string;
  pillClass: string;
} {
  if (!health || !health.reachable) {
    return { label: "Offline", pillClass: "pill-red" };
  }
  const proc = (health.processor ?? "").toUpperCase();
  if (proc.includes("100% GPU")) {
    return { label: "100% GPU", pillClass: "pill-green" };
  }
  if (proc.includes("CPU")) {
    return { label: health.processor || "CPU/GPU", pillClass: "pill-amber" };
  }
  return {
    label: health.processor || (health.loadedModel ? "Ready" : "Idle"),
    pillClass: "pill-green",
  };
}

export const Inspector: React.FC<InspectorProps> = ({
  metrics,
  ollamaHealth,
  changedFiles,
  checkpoints,
  onRefreshHealth,
  onUndoCheckpoint,
  disabled,
}) => {
  const used = metrics?.contextTokensEstimate ?? 0;
  const limit = metrics?.contextLimit ?? 32_768;
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0;
  const meterClass = pct > 75 ? "crit" : pct >= 60 ? "warn" : "ok";

  const health = metrics?.ollamaHealth ?? ollamaHealth;
  const healthBadge = getOllamaStatusBadge(health);

  return (
    <aside className="inspector">
      {/* Context Meter */}
      <section className="inspector-card">
        <div className="inspector-card-head">
          <span className="inspector-card-title">
            <Gauge size={12} />
            <span>Context Meter</span>
          </span>
          <span
            className="meter-pct mono"
            style={{
              color:
                meterClass === "crit"
                  ? "var(--accent-red-text)"
                  : meterClass === "warn"
                    ? "var(--accent-amber-text)"
                    : "var(--accent-green-text)",
            }}
          >
            {pct}%
          </span>
        </div>

        <div className="meter-track">
          <div
            className={`meter-fill ${meterClass}`}
            style={{ width: `${pct}%` }}
          />
        </div>

        <div className="meter-numbers">
          <span style={{ color: "var(--text-secondary)" }}>
            {formatTokens(used)} / {formatTokens(limit)} tok
          </span>
          {metrics?.mode && (
            <span className="pill pill-blue">{metrics.mode.toUpperCase()}</span>
          )}
        </div>
      </section>

      {/* Local Health Card */}
      <section className="inspector-card">
        <div className="inspector-card-head">
          <span className="inspector-card-title">
            <Cpu size={12} />
            <span>Local Health</span>
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className={`pill ${healthBadge.pillClass}`}>
              {healthBadge.label}
            </span>
            <button
              type="button"
              className="btn-ghost-xs"
              onClick={onRefreshHealth}
              disabled={disabled}
              title="Refresh Ollama health"
            >
              <RefreshCw size={11} />
            </button>
          </div>
        </div>

        <div className="kv-grid">
          <span className="kv-label">Model</span>
          <span className="kv-val" title={health?.loadedModel ?? "None loaded"}>
            {health?.loadedModel ?? "—"}
          </span>

          <span className="kv-label">VRAM</span>
          <span className="kv-val">
            {health?.sizeVramBytes
              ? `${formatBytes(health.sizeVramBytes)}${
                  health.sizeTotalBytes
                    ? ` / ${formatBytes(health.sizeTotalBytes)}`
                    : ""
                }`
              : "—"}
          </span>

          <span className="kv-label">Speed</span>
          <span className="kv-val">
            {typeof metrics?.lastTokensPerSec === "number"
              ? `${metrics.lastTokensPerSec.toFixed(1)} tok/s`
              : "—"}
          </span>

          <span className="kv-label">Latency</span>
          <span className="kv-val">
            {typeof metrics?.lastTurnDurationMs === "number"
              ? `${(metrics.lastTurnDurationMs / 1000).toFixed(2)}s`
              : "—"}
          </span>
        </div>
      </section>

      {/* Changed Files */}
      <section className="inspector-card">
        <div className="inspector-card-head">
          <span className="inspector-card-title">
            <FileDiff size={12} />
            <span>Changed Files</span>
          </span>
          <span className="session-count">{changedFiles.length}</span>
        </div>

        {changedFiles.length === 0 ? (
          <div className="empty-hint" style={{ padding: "8px 6px" }}>
            No modified files in this session.
          </div>
        ) : (
          <div className="inspector-list">
            {changedFiles.map((filePath) => (
              <div key={filePath} className="changed-file-row" title={filePath}>
                <Activity
                  size={11}
                  style={{ color: "var(--accent-green-text)", flexShrink: 0 }}
                />
                <span>{filePath}</span>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Checkpoints */}
      <section className="inspector-card">
        <div className="inspector-card-head">
          <span className="inspector-card-title">
            <History size={12} />
            <span>Checkpoints</span>
          </span>
          <span className="session-count">{checkpoints.length}</span>
        </div>

        {checkpoints.length === 0 ? (
          <div className="empty-hint" style={{ padding: "8px 6px" }}>
            Checkpoints appear automatically before edits.
          </div>
        ) : (
          <div className="inspector-list">
            {[...checkpoints].reverse().map((cp) => (
              <div key={cp.id} className="checkpoint-row">
                <div className="checkpoint-info">
                  <span className="checkpoint-label" title={cp.label}>
                    {cp.label}
                  </span>
                  <span className="checkpoint-time">
                    {formatTime(cp.createdAt)}
                    {cp.gitRef ? ` · ${cp.gitRef.slice(0, 7)}` : ""}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn-undo"
                  disabled={disabled}
                  onClick={() => onUndoCheckpoint(cp.id)}
                  title={`Restore workspace to "${cp.label}"`}
                >
                  <Undo2 size={11} />
                  <span>Undo</span>
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </aside>
  );
};
