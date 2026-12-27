import React from "react";
import {
  CheckSquare,
  FileCode2,
  FileText,
  ListTodo,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Square,
  Trash2,
} from "lucide-react";
import type { PlanTask, SessionSummary } from "../types";

interface SidebarProps {
  sessions: SessionSummary[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onDeleteSession?: (sessionId: string) => void;
  tasks: PlanTask[];
  onRefreshPlan: () => void;
  onRunTask: (task: PlanTask) => void;
  disabled?: boolean;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

function shortModelName(modelId: string): string {
  const idx = modelId.indexOf("/");
  return idx >= 0 ? modelId.slice(idx + 1) : modelId;
}

function shortFolderName(cwdPath: string): string {
  const trimmed = cwdPath.replace(/[\\/]+$/, "");
  if (!trimmed) return cwdPath || "/";
  const parts = trimmed.split(/[\\/]/);
  return parts[parts.length - 1] || trimmed;
}

export const Sidebar: React.FC<SidebarProps> = ({
  sessions,
  activeSessionId,
  onSelectSession,
  onNewSession,
  onDeleteSession,
  tasks,
  onRefreshPlan,
  onRunTask,
  disabled,
}) => {
  const doneCount = tasks.filter((t) => t.done).length;
  const progressPct =
    tasks.length > 0 ? Math.round((doneCount / tasks.length) * 100) : 0;

  return (
    <aside className="sidebar">
      {/* Sessions List */}
      <section className="sidebar-section sessions-section">
        <div className="section-header">
          <span className="section-title">
            <MessageSquare size={12} />
            <span>Sessions</span>
          </span>
          <button
            type="button"
            className="btn-new-session"
            onClick={onNewSession}
            disabled={disabled}
          >
            <Plus size={12} />
            <span>New</span>
          </button>
        </div>

        <div className="section-scroll">
          {sessions.length === 0 ? (
            <div className="quiet-empty">
              <MessageSquare
                size={14}
                className="quiet-empty-icon"
                aria-hidden="true"
              />
              <span>No sessions yet</span>
            </div>
          ) : (
            sessions.map((s) => {
              const isActive = s.id === activeSessionId;
              const folderName = shortFolderName(s.cwd);
              const modelName = shortModelName(s.modelId);
              return (
                <div
                  key={s.id}
                  role="button"
                  tabIndex={disabled ? -1 : 0}
                  aria-disabled={disabled || undefined}
                  className={`session-row ${isActive ? "active" : ""}`}
                  onClick={() => {
                    if (disabled) return;
                    onSelectSession(s.id);
                  }}
                  onKeyDown={(e) => {
                    if (disabled || e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectSession(s.id);
                    }
                  }}
                  aria-current={isActive ? "true" : undefined}
                >
                  <div className="session-row-top">
                    <span className="session-title">
                      {s.title || "Untitled Session"}
                    </span>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <span className="session-time tabular-nums">
                        {formatRelativeTime(s.updatedAt)}
                      </span>
                      {onDeleteSession && (
                        <button
                          type="button"
                          className="btn-ghost-xs"
                          disabled={disabled}
                          title="Delete session"
                          aria-label={`Delete session ${s.title || "Untitled Session"}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteSession(s.id);
                          }}
                          onKeyDown={(e) => e.stopPropagation()}
                        >
                          <Trash2 size={11} />
                        </button>
                      )}
                    </span>
                  </div>
                  <div className="session-row-sub">
                    <span
                      className="session-sub-meta"
                      title={`${s.cwd} · ${s.modelId}`}
                    >
                      <span className="session-folder-name">{folderName}</span>
                      <span className="session-sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="session-model-name mono">
                        {modelName}
                      </span>
                    </span>
                    {s.messageCount > 0 && (
                      <span
                        className="session-msg-count tabular-nums"
                        title={`${s.messageCount} messages`}
                      >
                        {s.messageCount}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>

      {/* PLAN.md Task Board */}
      <section className="sidebar-section plan-section">
        <div className="section-header">
          <span className="section-title">
            <ListTodo size={12} />
            <span>Task Board (PLAN.md)</span>
          </span>
          <div className="section-header-actions">
            {tasks.length > 0 && (
              <span className="plan-progress tabular-nums">
                {doneCount}/{tasks.length}
              </span>
            )}
            <button
              type="button"
              className="btn-ghost-xs"
              onClick={onRefreshPlan}
              disabled={disabled}
              title="Reload PLAN.md"
              aria-label="Reload PLAN.md"
            >
              <RefreshCw size={11} />
            </button>
          </div>
        </div>

        {tasks.length > 0 && (
          <div
            className="plan-progress-track"
            role="progressbar"
            aria-valuenow={progressPct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={`Task completion: ${doneCount} of ${tasks.length}`}
          >
            <div
              className="plan-progress-fill"
              style={{ width: `${progressPct}%` }}
            />
          </div>
        )}

        <div className="section-scroll">
          {tasks.length === 0 ? (
            <div className="quiet-empty">
              <FileText
                size={14}
                className="quiet-empty-icon"
                aria-hidden="true"
              />
              <span>No PLAN.md found in workspace</span>
            </div>
          ) : (
            tasks.map((task) => (
              <div
                key={task.id}
                className={`plan-task-card task-card ${task.done ? "done" : ""}`}
              >
                <div className="plan-task-row">
                  <span
                    className={`plan-checkbox ${task.done ? "checked" : ""}`}
                    aria-label={task.done ? "Completed" : "Pending"}
                  >
                    {task.done ? (
                      <CheckSquare size={13} />
                    ) : (
                      <Square size={13} />
                    )}
                  </span>
                  <span className="plan-task-id">{task.id}</span>
                  <span className="plan-task-title">{task.title}</span>
                </div>

                {task.files.length > 0 && (
                  <div className="plan-files">
                    {task.files.map((f) => (
                      <span key={f} className="file-chip-xs" title={f}>
                        <FileCode2 size={10} />
                        <span>{f}</span>
                      </span>
                    ))}
                  </div>
                )}

                {!task.done && (
                  <div className="plan-task-actions">
                    <button
                      type="button"
                      className="btn-run-task"
                      onClick={() => onRunTask(task)}
                      disabled={disabled}
                      title="Load task into composer"
                    >
                      <Play size={10} fill="currentColor" />
                      <span>Load Task</span>
                    </button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </section>
    </aside>
  );
};
