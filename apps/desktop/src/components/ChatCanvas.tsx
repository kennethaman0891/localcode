import React, { useEffect, useRef, useState } from "react";
import {
  AtSign,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eraser,
  FileCode2,
  FileEdit,
  FileText,
  Loader2,
  Search,
  Send,
  Square,
  Terminal,
  User,
  X,
  XCircle,
} from "lucide-react";
import type {
  ChatMessage,
  LoopPausePayload,
  PendingApproval,
  ToolRunItem,
} from "../types";
import { DiffCard } from "./DiffCard";
import { LoopGuardBanner } from "./LoopGuardBanner";

interface ChatCanvasProps {
  sessionTitle: string;
  messages: ChatMessage[];
  streamingText: string;
  isStreaming: boolean;
  toolRuns: Record<string, ToolRunItem>;
  activeToolOrder: string[];
  pendingApprovals: PendingApproval[];
  loopPause: LoopPausePayload | null;
  loopBusy: boolean;
  composerText: string;
  onComposerTextChange: (text: string) => void;
  attachedFiles: string[];
  onAttachedFilesChange: (files: string[]) => void;
  autoApprove: boolean;
  onAutoApproveChange: (val: boolean) => void;
  onSend: () => void;
  onAbort: () => void;
  onClearSession: () => void;
  onApproveTool: (approvalId: string, approved: boolean) => void;
  onResolveLoop: (
    action: "reset_fresh" | "escalate" | "stop",
    escalateModelId?: string,
  ) => void;
  onListFiles: (query: string) => Promise<string[]>;
  disabled?: boolean;
}

function formatClock(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function getToolIcon(name: string) {
  switch (name) {
    case "read_file":
      return <FileText size={13} style={{ color: "var(--accent-blue-text)" }} />;
    case "edit_file":
      return <FileEdit size={13} style={{ color: "var(--accent-green-text)" }} />;
    case "search_files":
      return <Search size={13} style={{ color: "var(--accent-violet-text)" }} />;
    case "run_command":
      return <Terminal size={13} style={{ color: "var(--accent-amber-text)" }} />;
    default:
      return <FileCode2 size={13} style={{ color: "var(--text-secondary)" }} />;
  }
}

function summarizeToolArgs(args?: Record<string, unknown>): string {
  if (!args) return "";
  if (typeof args.path === "string") return args.path;
  if (typeof args.filePath === "string") return args.filePath;
  if (typeof args.command === "string") return args.command;
  if (typeof args.query === "string") return `"${args.query}"`;
  if (typeof args.pattern === "string") return `"${args.pattern}"`;
  const keys = Object.keys(args);
  if (keys.length === 0) return "";
  const first = args[keys[0]];
  return typeof first === "string" ? first : JSON.stringify(first);
}

/** Lightweight fenced code block + inline code renderer */
const RichMessageContent: React.FC<{ content: string; streaming?: boolean }> = ({
  content,
  streaming,
}) => {
  const segments: Array<
    { kind: "text"; value: string } | { kind: "code"; lang: string; value: string }
  > = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: "text", value: content.slice(lastIndex, match.index) });
    }
    segments.push({
      kind: "code",
      lang: match[1] || "code",
      value: match[2].replace(/\n$/, ""),
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < content.length) {
    segments.push({ kind: "text", value: content.slice(lastIndex) });
  }

  const renderInline = (text: string) => {
    const parts = text.split(/(`[^`\n]+`)/g);
    return parts.map((part, i) => {
      if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
        return (
          <code key={i} className="inline-code">
            {part.slice(1, -1)}
          </code>
        );
      }
      return <React.Fragment key={i}>{part}</React.Fragment>;
    });
  };

  return (
    <div className="msg-body">
      {segments.map((seg, idx) =>
        seg.kind === "code" ? (
          <div key={idx} className="msg-code-block">
            <div className="msg-code-lang">{seg.lang}</div>
            <pre>{seg.value}</pre>
          </div>
        ) : (
          <React.Fragment key={idx}>{renderInline(seg.value)}</React.Fragment>
        ),
      )}
      {streaming && <span className="streaming-cursor" />}
    </div>
  );
};

const ToolAccordion: React.FC<{ item: ToolRunItem }> = ({ item }) => {
  const [open, setOpen] = useState(Boolean(item.diff));
  const argPreview = summarizeToolArgs(item.args);

  return (
    <div className="tool-accordion">
      <button
        type="button"
        className="tool-accordion-header"
        onClick={() => setOpen((o) => !o)}
      >
        <div className="tool-header-left">
          {open ? (
            <ChevronDown size={13} style={{ color: "var(--text-muted)" }} />
          ) : (
            <ChevronRight size={13} style={{ color: "var(--text-muted)" }} />
          )}
          {getToolIcon(item.name)}
          <span className="tool-name">{item.name}</span>
          {argPreview && <span className="tool-arg-preview">{argPreview}</span>}
        </div>

        <div className="tool-header-right">
          {typeof item.durationMs === "number" && (
            <span className="tool-duration">{item.durationMs}ms</span>
          )}
          {item.status === "running" && (
            <span className="pill pill-blue">
              <Loader2 size={10} className="spin" />
              <span>Running</span>
            </span>
          )}
          {item.status === "success" && (
            <span className="pill pill-green">
              <CheckCircle2 size={10} />
              <span>Pass</span>
            </span>
          )}
          {item.status === "error" && (
            <span className="pill pill-red">
              <XCircle size={10} />
              <span>Fail</span>
            </span>
          )}
        </div>
      </button>

      {open && (
        <div className="tool-accordion-body">
          {item.diff && <DiffCard diff={item.diff} />}
          {item.output && <pre className="tool-output-pre">{item.output}</pre>}
          {!item.output && !item.diff && item.args && (
            <pre className="tool-output-pre">
              {JSON.stringify(item.args, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};

export const ChatCanvas: React.FC<ChatCanvasProps> = ({
  sessionTitle,
  messages,
  streamingText,
  isStreaming,
  toolRuns,
  activeToolOrder,
  pendingApprovals,
  loopPause,
  loopBusy,
  composerText,
  onComposerTextChange,
  attachedFiles,
  onAttachedFilesChange,
  autoApprove,
  onAutoApproveChange,
  onSend,
  onAbort,
  onClearSession,
  onApproveTool,
  onResolveLoop,
  onListFiles,
  disabled,
}) => {
  const streamEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [fileResults, setFileResults] = useState<string[]>([]);
  const [loadingFiles, setLoadingFiles] = useState(false);

  // Auto-scroll to bottom on new messages, streaming tokens, or approvals
  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, streamingText, pendingApprovals.length, activeToolOrder.length, loopPause]);

  // Fetch workspace files when picker is open
  useEffect(() => {
    if (!pickerOpen) return;
    let cancelled = false;
    setLoadingFiles(true);
    onListFiles(fileQuery)
      .then((files) => {
        if (!cancelled) setFileResults(files.slice(0, 60));
      })
      .catch(() => {
        if (!cancelled) setFileResults([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingFiles(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pickerOpen, fileQuery, onListFiles]);

  const toggleAttachFile = (filePath: string) => {
    if (attachedFiles.includes(filePath)) {
      onAttachedFilesChange(attachedFiles.filter((f) => f !== filePath));
    } else {
      onAttachedFilesChange([...attachedFiles, filePath]);
    }
    setPickerOpen(false);
    setFileQuery("");
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      if (!isStreaming && !disabled && composerText.trim().length > 0) {
        onSend();
      }
    }
  };

  // Build map of tool messages by toolCallId so assistant toolCalls can link to results
  const toolResultMsgById = new Map<string, ChatMessage>();
  for (const m of messages) {
    if (m.role === "tool" && m.toolCallId) {
      toolResultMsgById.set(m.toolCallId, m);
    }
  }

  const visibleMessages = messages.filter((m) => m.role !== "system");

  return (
    <main className="chat-canvas">
      <div className="chat-subbar">
        <div className="chat-subbar-title">
          <h2>{sessionTitle || "New Session"}</h2>
          {isStreaming && (
            <span className="pill pill-blue">
              <Loader2 size={10} className="spin" />
              <span>Streaming</span>
            </span>
          )}
        </div>

        <button
          type="button"
          className="btn-ghost-xs"
          onClick={onClearSession}
          disabled={disabled || isStreaming || visibleMessages.length === 0}
          title="Clear conversation messages"
        >
          <Eraser size={11} />
          <span>Clear</span>
        </button>
      </div>

      {/* Conversation Stream */}
      <div className="chat-stream">
        {visibleMessages.length === 0 &&
          !streamingText &&
          activeToolOrder.length === 0 &&
          pendingApprovals.length === 0 && (
            <div className="chat-empty">
              <div className="chat-empty-icon">
                <Bot size={20} />
              </div>
              <h3>Local-first Coding Agent</h3>
              <p>
                Ask LocalCode to inspect files, apply surgical edits with inline
                diff review, or execute tasks directly from{" "}
                <code className="inline-code">PLAN.md</code>.
              </p>
              <div className="chat-empty-hints">
                <span className="hint-chip">Use @file to attach context</span>
                <span className="hint-chip">Enter / ⌘↵ to send</span>
                <span className="hint-chip">1-click Undo checkpoints</span>
              </div>
            </div>
          )}

        {visibleMessages.map((msg) => {
          // Tool result message: render as accordion if not already attached to an assistant toolCall
          if (msg.role === "tool") {
            const liveRun = msg.toolCallId ? toolRuns[msg.toolCallId] : undefined;
            const item: ToolRunItem = liveRun ?? {
              toolCallId: msg.toolCallId ?? msg.id,
              name: msg.toolName ?? "tool",
              status: "success",
              output: msg.content,
            };
            return <ToolAccordion key={msg.id} item={item} />;
          }

          return (
            <div key={msg.id} className={`msg-card role-${msg.role}`}>
              <div className="msg-header">
                <span className={`role-badge ${msg.role}`}>
                  {msg.role === "user" ? (
                    <>
                      <User size={11} />
                      <span>You</span>
                    </>
                  ) : (
                    <>
                      <Bot size={11} />
                      <span>LocalCode</span>
                    </>
                  )}
                </span>
                <span className="msg-time">{formatClock(msg.createdAt)}</span>
              </div>

              {msg.content && <RichMessageContent content={msg.content} />}

              {msg.toolCalls && msg.toolCalls.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                  {msg.toolCalls.map((tc) => {
                    const live = toolRuns[tc.id];
                    const resultMsg = toolResultMsgById.get(tc.id);
                    const item: ToolRunItem = live ?? {
                      toolCallId: tc.id,
                      name: tc.name,
                      args: tc.args,
                      status: resultMsg ? "success" : "running",
                      output: resultMsg?.content,
                    };
                    return <ToolAccordion key={tc.id} item={item} />;
                  })}
                </div>
              )}
            </div>
          );
        })}

        {/* Active Turn Live Tool Calls not yet persisted into messages */}
        {activeToolOrder.map((toolCallId) => {
          const run = toolRuns[toolCallId];
          if (!run) return null;
          const alreadyRendered = visibleMessages.some(
            (m) =>
              m.toolCallId === toolCallId ||
              m.toolCalls?.some((tc) => tc.id === toolCallId),
          );
          if (alreadyRendered) return null;
          return <ToolAccordion key={toolCallId} item={run} />;
        })}

        {/* Live Streaming Assistant Response */}
        {isStreaming && (
          <div className="msg-card role-assistant">
            <div className="msg-header">
              <span className="role-badge assistant">
                <Bot size={11} />
                <span>LocalCode</span>
              </span>
              <span className="msg-time">streaming</span>
            </div>
            <RichMessageContent content={streamingText || " "} streaming />
          </div>
        )}

        {/* Inline Diff Approval Cards */}
        {pendingApprovals.map((pa) => (
          <DiffCard
            key={pa.approvalId}
            approvalId={pa.approvalId}
            diff={pa.diff}
            tool={pa.tool}
            submitting={pa.submitting}
            onApprove={onApproveTool}
          />
        ))}

        <div ref={streamEndRef} />
      </div>

      {/* Loop Guard Banner */}
      {loopPause && (
        <LoopGuardBanner
          payload={loopPause}
          busy={loopBusy}
          onResolve={onResolveLoop}
        />
      )}

      {/* Prompt Composer */}
      <div className="composer-wrap">
        {pickerOpen && (
          <div className="file-picker-popover">
            <div className="file-picker-search">
              <Search size={13} style={{ color: "var(--text-muted)" }} />
              <input
                value={fileQuery}
                onChange={(e) => setFileQuery(e.target.value)}
                placeholder="Filter workspace files..."
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "Escape") setPickerOpen(false);
                }}
              />
              <button
                type="button"
                className="btn-ghost-xs"
                onClick={() => setPickerOpen(false)}
              >
                <X size={11} />
              </button>
            </div>
            <div className="file-picker-list">
              {loadingFiles ? (
                <div className="empty-hint">Loading files...</div>
              ) : fileResults.length === 0 ? (
                <div className="empty-hint">No matching files</div>
              ) : (
                fileResults.map((filePath) => (
                  <button
                    key={filePath}
                    type="button"
                    className="file-picker-item"
                    onClick={() => toggleAttachFile(filePath)}
                  >
                    <FileCode2 size={12} style={{ flexShrink: 0 }} />
                    <span
                      style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {filePath}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        <div className="composer-box">
          {attachedFiles.length > 0 && (
            <div className="attached-chips">
              {attachedFiles.map((f) => (
                <span key={f} className="attached-chip">
                  <FileCode2 size={11} />
                  <span>{f}</span>
                  <button
                    type="button"
                    onClick={() =>
                      onAttachedFilesChange(attachedFiles.filter((x) => x !== f))
                    }
                    aria-label={`Remove ${f}`}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            value={composerText}
            onChange={(e) => onComposerTextChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Describe a change, ask about the codebase, or attach @files..."
            disabled={disabled}
            rows={2}
          />

          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              <button
                type="button"
                className="btn-ghost-xs"
                onClick={() => setPickerOpen((o) => !o)}
                disabled={disabled}
                title="Attach files from workspace"
              >
                <AtSign size={12} />
                <span>Attach @file</span>
              </button>

              <label className="auto-approve-label">
                <input
                  type="checkbox"
                  checked={autoApprove}
                  onChange={(e) => onAutoApproveChange(e.target.checked)}
                />
                <span>Auto-approve</span>
              </label>
            </div>

            <div className="composer-toolbar-right">
              <span className="composer-hint">Enter / ⌘↵</span>
              {isStreaming ? (
                <button
                  type="button"
                  className="btn-abort"
                  onClick={onAbort}
                >
                  <Square size={11} fill="currentColor" />
                  <span>Abort</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn-send"
                  onClick={onSend}
                  disabled={disabled || composerText.trim().length === 0}
                >
                  <Send size={12} />
                  <span>Send</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
};
