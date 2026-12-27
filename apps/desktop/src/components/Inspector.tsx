import React from "react";
import {
  Activity,
  Cpu,
  FileDiff,
  Gauge,
  History,
  RefreshCw,
  ShieldCheck,
  Undo2,
} from "lucide-react";
import type {
  Checkpoint,
  OllamaHealth,
  SecurityStatusSnapshot,
  SessionMetrics,
} from "../types";

interface InspectorProps {
  metrics?: SessionMetrics;
  ollamaHealth?: OllamaHealth;
  securityStatus?: SecurityStatusSnapshot | null;
  changedFiles: string[];
  checkpoints: Checkpoint[];
  onRefreshHealth: () => void;
  onUndoCheckpoint: (checkpointId: string) => void;
  disabled?: boolean;
}

function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes === 0) return "0 MB";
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
  securityStatus,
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

  const health = ollamaHealth ?? metrics?.ollamaHealth;
  const healthBadge = getOllamaStatusBadge(health);

  const totalSecurityLayers = securityStatus?.layers.length ?? 0;
  const activeSecurityLayers =
    securityStatus?.layers.filter((l) => l.active).length ?? 0;
  const allLayersActive =
    totalSecurityLayers > 0 && activeSecurityLayers === totalSecurityLayers;

  return (
    <aside className="inspector">
      {/* Context Meter */}
      <section className="inspector-section">
        <div className="inspector-section-head">
          <span className="inspector-section-title">
            <Gauge size={12} />
            <span>Context</span>
          </span>
          <span
            className="meter-pct mono tabular-nums"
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
          <span
            className="tabular-nums"
            style={{ color: "var(--text-secondary)" }}
          >
            {formatTokens(used)} / {formatTokens(limit)} tok
          </span>
          {metrics?.mode && (
            <span className="pill pill-blue">{metrics.mode.toUpperCase()}</span>
          )}
        </div>
      </section>

      {/* Local Health */}
      <section className="inspector-section">
        <div className="inspector-section-head">
          <span className="inspector-section-title">
            <Cpu size={12} />
            <span>Local Health</span>
          </span>
          <div className="inspector-section-actions">
            <span className={`pill ${healthBadge.pillClass}`}>
              {healthBadge.label}
            </span>
            <button
              type="button"
              className="btn-ghost-xs"
              onClick={onRefreshHealth}
              disabled={disabled}
              title="Refresh Ollama health"
              aria-label="Refresh Ollama health"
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
          <span className="kv-val tabular-nums">
            {typeof health?.sizeVramBytes === "number"
              ? `${formatBytes(health.sizeVramBytes)}${
                  typeof health.sizeTotalBytes === "number" &&
                  health.sizeTotalBytes > 0
                    ? ` / ${formatBytes(health.sizeTotalBytes)}`
                    : ""
                }`
              : "—"}
          </span>

          <span className="kv-label">Speed</span>
          <span className="kv-val tabular-nums">
            {typeof metrics?.lastTokensPerSec === "number"
              ? `${metrics.lastTokensPerSec.toFixed(1)} tok/s`
              : "—"}
          </span>

          <span className="kv-label">Latency</span>
          <span className="kv-val tabular-nums">
            {typeof metrics?.lastTurnDurationMs === "number"
              ? `${(metrics.lastTurnDurationMs / 1000).toFixed(2)}s`
              : "—"}
          </span>
        </div>
      </section>

      {/* Security Shield */}
      <section className="inspector-section security-section">
        <div className="inspector-section-head">
          <span className="inspector-section-title">
            <ShieldCheck size={12} />
            <span>Security Shield</span>
          </span>
          {securityStatus ? (
            <span
              className={`pill tabular-nums ${allLayersActive ? "pill-green" : "pill-amber"}`}
            >
              {activeSecurityLayers}/{totalSecurityLayers} Active
            </span>
          ) : (
            <span className="security-posture-pill">
              7 Layers · Local Sandbox
            </span>
          )}
        </div>

        {securityStatus ? (
          <div className="kv-grid">
            <span className="kv-label">Audit Chain</span>
            <span
              className={`kv-val ${securityStatus.auditChainValid ? "security-chain-valid" : "security-chain-tampered"}`}
            >
              {securityStatus.auditChainValid ? "Audit Verified" : "Tampered"}
            </span>

            <span className="kv-label">Blocked</span>
            <span className="kv-val tabular-nums">
              {securityStatus.blockedCount}
            </span>

            <span className="kv-label">Redacted</span>
            <span className="kv-val tabular-nums">
              {securityStatus.redactionCount}
            </span>
          </div>
        ) : (
          <div className="quiet-empty quiet-empty-inline">
            <span>Local sandbox enforcement active</span>
          </div>
        )}
      </section>

      {/* Changed Files */}
      <section className="inspector-section">
        <div className="inspector-section-head">
          <span className="inspector-section-title">
            <FileDiff size={12} />
            <span>Changed Files</span>
          </span>
          {changedFiles.length > 0 && (
            <span className="inspector-count tabular-nums">
              {changedFiles.length}
            </span>
          )}
        </div>

        {changedFiles.length === 0 ? (
          <div className="quiet-empty quiet-empty-inline">
            <span>No modified files in this session</span>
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
      <section className="inspector-section">
        <div className="inspector-section-head">
          <span className="inspector-section-title">
            <History size={12} />
            <span>Checkpoints</span>
          </span>
          {checkpoints.length > 0 && (
            <span className="inspector-count tabular-nums">
              {checkpoints.length}
            </span>
          )}
        </div>

        {checkpoints.length === 0 ? (
          <div className="quiet-empty quiet-empty-inline">
            <span>Checkpoints appear automatically before edits</span>
          </div>
        ) : (
          <div className="inspector-list checkpoint-timeline">
            {[...checkpoints].reverse().map((cp) => (
              <div
                key={cp.id}
                className="checkpoint-row checkpoint-timeline-item"
              >
                <span className="checkpoint-timeline-dot" aria-hidden="true" />
                <div className="checkpoint-info">
                  <span className="checkpoint-label" title={cp.label}>
                    {cp.label}
                  </span>
                  <span className="checkpoint-time tabular-nums">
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
