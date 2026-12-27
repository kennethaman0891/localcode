import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  type LucideIcon,
  AtSign,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Compass,
  Copy,
  Eraser,
  FileCode2,
  FileEdit,
  FileText,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  Search,
  ShieldAlert,
  Sparkles,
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

export interface ChatCanvasProps {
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
  attachedImages?: string[];
  onAttachedImagesChange?: (images: string[]) => void;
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

interface StarterCard {
  id: string;
  icon: LucideIcon;
  title: string;
  description: string;
  prompt: string;
}

const STARTER_CARDS: readonly StarterCard[] = [
  {
    id: "architecture",
    icon: Compass,
    title: "Map architecture",
    description: "Trace modules, entry points, and data flow across this repo",
    prompt: "Explain the architecture of this workspace",
  },
  {
    id: "audit",
    icon: ShieldAlert,
    title: "Audit recent code",
    description: "Review recent changes for edge cases, regressions, and bugs",
    prompt: "Review recent changes for bugs",
  },
  {
    id: "todos",
    icon: ListChecks,
    title: "Find & plan TODOs",
    description: "Scan open TODOs and organize concrete next steps",
    prompt: "Find TODOs and summarize next steps",
  },
];

function formatClock(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function getToolVerb(name: string, status: ToolRunItem["status"]): string {
  const running = status === "running";
  switch (name) {
    case "read_file":
      return running ? "Reading" : "Read";
    case "edit_file":
      return running ? "Editing" : "Edited";
    case "search_files":
      return running ? "Searching" : "Searched";
    case "run_command":
      return running ? "Running" : "Ran";
    default:
      return name;
  }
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

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;

function inferToolStatusFromOutput(output?: string): "success" | "error" {
  if (!output) return "success";
  const trimmed = output.trimStart();
  const firstLine = trimmed.split(/\r?\n/, 1)[0] ?? "";
  if (
    /^(Error:|Edit rejected|Command blocked|Read-only agent|Command denied|Tool denied|Permission denied|Security Layer \d+|Rejected)/i.test(
      trimmed,
    ) ||
    /\bdenied\b/i.test(firstLine)
  ) {
    return "error";
  }
  return "success";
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

/* -------------------------------------------------------------------------- */
/* Lightweight Syntax Highlighting & Markdown + <think> Renderer              */
/* -------------------------------------------------------------------------- */

const HASH_COMMENT_LANGS = new Set([
  "py",
  "python",
  "sh",
  "bash",
  "zsh",
  "shell",
  "yaml",
  "yml",
  "toml",
  "rb",
  "ruby",
  "dockerfile",
  "makefile",
]);

const CODE_TOKEN_SLASH_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b(const|let|var|function|return|import|export|from|default|type|interface|class|extends|implements|async|await|if|else|for|while|switch|case|break|continue|try|catch|finally|throw|new|typeof|keyof|readonly|as|in|of|true|false|null|undefined|fn|pub|struct|enum|impl|match|use|mod|mut|crate|package|func|defer|go|chan|select|void|public|private|protected)\b|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b/g;

const CODE_TOKEN_HASH_RE =
  /(#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\b(def|class|return|import|from|as|if|elif|else|for|while|in|not|and|or|try|except|finally|raise|with|yield|lambda|async|await|pass|break|continue|None|True|False|echo|export|local|fi|then|do|done|esac|case)\b|\b(0x[0-9a-fA-F]+|\d+(?:\.\d+)?)\b/g;

function highlightCode(code: string, lang: string): React.ReactNode[] {
  const norm = lang.toLowerCase().trim();
  const baseRe = HASH_COMMENT_LANGS.has(norm)
    ? CODE_TOKEN_HASH_RE
    : CODE_TOKEN_SLASH_RE;
  const re = new RegExp(baseRe.source, "g");

  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = re.exec(code)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(code.slice(lastIdx, match.index));
    }
    const [full, cmt, str, kw, num] = match;
    if (cmt) {
      nodes.push(
        <span key={key++} className="tok-cmt">
          {full}
        </span>,
      );
    } else if (str) {
      nodes.push(
        <span key={key++} className="tok-str">
          {full}
        </span>,
      );
    } else if (kw) {
      nodes.push(
        <span key={key++} className="tok-kw">
          {full}
        </span>,
      );
    } else if (num) {
      nodes.push(
        <span key={key++} className="tok-num">
          {full}
        </span>,
      );
    } else {
      nodes.push(full);
    }
    lastIdx = match.index + full.length;
  }

  if (lastIdx < code.length) {
    nodes.push(code.slice(lastIdx));
  }
  return nodes;
}

const CodeBlock: React.FC<{ lang: string; value: string }> = ({
  lang,
  value,
}) => {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    const markCopied = () => {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1500);
    };

    const fallbackCopy = () => {
      try {
        const ta = document.createElement("textarea");
        ta.value = value;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        ta.style.pointerEvents = "none";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        if (ok) markCopied();
      } catch {
        // Ignore clipboard errors in restricted environments
      }
    };

    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(value).then(markCopied).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }
  };

  const highlighted = useMemo(() => highlightCode(value, lang), [value, lang]);

  return (
    <div className="msg-code-block">
      <div className="msg-code-header">
        <span className="msg-code-lang">{lang || "code"}</span>
        <button
          type="button"
          className={`code-copy-btn${copied ? " copied" : ""}`}
          onClick={handleCopy}
          aria-label={copied ? "Copied code to clipboard" : "Copy code"}
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? "Copied ✓" : "Copy"}</span>
        </button>
      </div>
      <pre>
        <code>{highlighted}</code>
      </pre>
    </div>
  );
};

const ThinkingBlock: React.FC<{
  content: string;
  activeStreaming?: boolean;
}> = ({ content, activeStreaming }) => {
  const [expanded, setExpanded] = useState(true);
  const trimmed = content.trim();

  return (
    <div className={`thinking-block${expanded ? " expanded" : ""}`}>
      <button
        type="button"
        className="thinking-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((e) => !e)}
      >
        {expanded ? (
          <ChevronDown size={12} className="thinking-chevron" />
        ) : (
          <ChevronRight size={12} className="thinking-chevron" />
        )}
        {activeStreaming ? (
          <Loader2 size={12} className="spin thinking-icon" />
        ) : (
          <Sparkles size={12} className="thinking-icon" />
        )}
        <span>{activeStreaming ? "Thinking…" : "Thought process"}</span>
      </button>
      {expanded && trimmed && (
        <div className="thinking-body">{trimmed}</div>
      )}
    </div>
  );
};

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  const nodes: React.ReactNode[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      nodes.push(
        <code key={key++} className="inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (
      token.startsWith("**") &&
      token.endsWith("**") &&
      token.length > 4
    ) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (
      token.startsWith("*") &&
      token.endsWith("*") &&
      token.length > 2
    ) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else {
      nodes.push(token);
    }
    lastIdx = match.index + token.length;
  }

  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

function renderMarkdownBlocks(markdown: string, keyPrefix: string): React.ReactNode[] {
  const lines = markdown.split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank lines
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // Headings (#, ##, ###)
    const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const body = renderInlineMarkdown(headingMatch[2]);
      if (level === 1) {
        blocks.push(
          <h1 key={`${keyPrefix}-h-${blockIdx++}`} className="md-h1">
            {body}
          </h1>,
        );
      } else if (level === 2) {
        blocks.push(
          <h2 key={`${keyPrefix}-h-${blockIdx++}`} className="md-h2">
            {body}
          </h2>,
        );
      } else {
        blocks.push(
          <h3 key={`${keyPrefix}-h-${blockIdx++}`} className="md-h3">
            {body}
          </h3>,
        );
      }
      i += 1;
      continue;
    }

    // Blockquote (> ...)
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push(
        <blockquote key={`${keyPrefix}-q-${blockIdx++}`} className="md-blockquote">
          {quoteLines.map((ql, qIdx) => (
            <React.Fragment key={qIdx}>
              {qIdx > 0 && <br />}
              {renderInlineMarkdown(ql)}
            </React.Fragment>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list (- or *)
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul key={`${keyPrefix}-ul-${blockIdx++}`} className="md-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list (1. 2. ...)
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ol
          key={`${keyPrefix}-ol-${blockIdx++}`}
          className="md-list md-list-ordered"
        >
          {items.map((item, idx) => (
            <li key={idx}>{renderInlineMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph (consume until blank line or next block construct)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^(#{1,3})\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`${keyPrefix}-p-${blockIdx++}`} className="md-p">
        {paraLines.map((pl, pIdx) => (
          <React.Fragment key={pIdx}>
            {pIdx > 0 && <br />}
            {renderInlineMarkdown(pl)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return blocks;
}

type TopSegment =
  | { kind: "think"; value: string; unclosed: boolean }
  | { kind: "code"; lang: string; value: string }
  | { kind: "markdown"; value: string };

function splitThinkAndMarkdown(raw: string): TopSegment[] {
  const out: TopSegment[] = [];
  let cursor = 0;

  while (cursor < raw.length) {
    const openIdx = raw.indexOf("<think>", cursor);
    if (openIdx === -1) {
      out.push({ kind: "markdown", value: raw.slice(cursor) });
      break;
    }
    if (openIdx > cursor) {
      out.push({ kind: "markdown", value: raw.slice(cursor, openIdx) });
    }
    const afterOpen = openIdx + "<think>".length;
    const closeIdx = raw.indexOf("</think>", afterOpen);
    if (closeIdx === -1) {
      out.push({
        kind: "think",
        value: raw.slice(afterOpen),
        unclosed: true,
      });
      break;
    }
    out.push({
      kind: "think",
      value: raw.slice(afterOpen, closeIdx),
      unclosed: false,
    });
    cursor = closeIdx + "</think>".length;
  }

  return out;
}

function normalizeFenceLang(info: string): string {
  const trimmed = info.trim();
  if (!trimmed) return "code";
  const firstToken = trimmed.split(/\s+/)[0];
  return firstToken || "code";
}

function parseMessageSegments(content: string): TopSegment[] {
  // Parse fenced code blocks BEFORE <think> splitting so literal <think> tags
  // inside code blocks do not break rendering.
  const segments: TopSegment[] = [];
  const fenceRegex = /```([^\r\n]*)\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      segments.push(...splitThinkAndMarkdown(content.slice(lastIndex, match.index)));
    }
    segments.push({
      kind: "code",
      lang: normalizeFenceLang(match[1]),
      value: match[2].replace(/\r?\n$/, ""),
    });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < content.length) {
    const tail = content.slice(lastIndex);
    // Handle an unclosed fenced code block while streaming
    const unclosedFence = /^([\s\S]*?)```([^\r\n]*)\r?\n([\s\S]*)$/.exec(tail);
    if (unclosedFence) {
      if (unclosedFence[1]) {
        segments.push(...splitThinkAndMarkdown(unclosedFence[1]));
      }
      segments.push({
        kind: "code",
        lang: normalizeFenceLang(unclosedFence[2]),
        value: unclosedFence[3],
      });
    } else {
      segments.push(...splitThinkAndMarkdown(tail));
    }
  }

  return segments;
}

const RichMessageContent: React.FC<{ content: string; streaming?: boolean }> = ({
  content,
  streaming,
}) => {
  const segments = useMemo(() => parseMessageSegments(content), [content]);

  return (
    <div className="msg-body">
      {segments.map((seg, idx) => {
        if (seg.kind === "think") {
          return (
            <ThinkingBlock
              key={`think-${idx}`}
              content={seg.value}
              activeStreaming={Boolean(streaming && seg.unclosed)}
            />
          );
        }
        if (seg.kind === "code") {
          return (
            <CodeBlock
              key={`code-${idx}`}
              lang={seg.lang}
              value={seg.value}
            />
          );
        }
        return (
          <React.Fragment key={`md-${idx}`}>
            {renderMarkdownBlocks(seg.value, `seg-${idx}`)}
          </React.Fragment>
        );
      })}
      {streaming && <span className="streaming-cursor" />}
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* Sleek Tool Step Pill (ToolAccordion)                                       */
/* -------------------------------------------------------------------------- */

const ToolAccordion: React.FC<{ item: ToolRunItem }> = ({ item }) => {
  const [open, setOpen] = useState(Boolean(item.diff));
  const argPreview = summarizeToolArgs(item.args);
  const verb = getToolVerb(item.name, item.status);

  return (
    <div className="tool-accordion">
      <button
        type="button"
        className="tool-accordion-header"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <div className="tool-header-left">
          {open ? (
            <ChevronDown size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
          ) : (
            <ChevronRight size={13} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
          )}
          {getToolIcon(item.name)}
          <span className="tool-name">{verb}</span>
          {argPreview && (
            <span className="tool-arg-preview" title={argPreview}>
              {argPreview}
            </span>
          )}
        </div>

        <div className="tool-header-right">
          {typeof item.durationMs === "number" && (
            <span className="tool-duration tabular-nums">
              {formatDuration(item.durationMs)}
            </span>
          )}
          <span
            className={`tool-status-icon status-${item.status}`}
            aria-label={
              item.status === "running"
                ? "Running"
                : item.status === "success"
                  ? "Succeeded"
                  : "Failed"
            }
          >
            {item.status === "running" && <Loader2 size={12} className="spin" />}
            {item.status === "success" && <CheckCircle2 size={12} />}
            {item.status === "error" && <XCircle size={12} />}
          </span>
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

/* -------------------------------------------------------------------------- */
/* Main ChatCanvas Component                                                  */
/* -------------------------------------------------------------------------- */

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
  attachedImages = [],
  onAttachedImagesChange,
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
  const streamRef = useRef<HTMLDivElement | null>(null);
  const streamEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const attachBtnRef = useRef<HTMLButtonElement | null>(null);

  const [isAtBottom, setIsAtBottom] = useState(true);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [fileResults, setFileResults] = useState<string[]>([]);
  const [activeFileIdx, setActiveFileIdx] = useState(0);
  const [loadingFiles, setLoadingFiles] = useState(false);

  const handleStreamScroll = useCallback(() => {
    const el = streamRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsAtBottom(distanceFromBottom < 80);
  }, []);

  const scrollToBottom = useCallback(() => {
    setIsAtBottom(true);
    streamEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, []);

  // Sticky-bottom auto-scroll on new messages, streaming tokens, or approvals
  useEffect(() => {
    if (!isAtBottom) return;
    const el = streamRef.current;
    if (!el) return;
    if (isStreaming) {
      el.scrollTop = el.scrollHeight;
    } else {
      streamEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [
    isAtBottom,
    isStreaming,
    messages.length,
    streamingText,
    pendingApprovals.length,
    activeToolOrder.length,
    loopPause,
  ]);

  // Auto-resize composer textarea cleanly from 1 row up to 160px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [composerText]);

  // Fetch workspace files when picker is open
  useEffect(() => {
    if (!pickerOpen) return;
    let cancelled = false;
    setLoadingFiles(true);
    onListFiles(fileQuery)
      .then((files) => {
        if (!cancelled) {
          setFileResults(files.slice(0, 60));
          setActiveFileIdx(0);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFileResults([]);
          setActiveFileIdx(0);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingFiles(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pickerOpen, fileQuery, onListFiles]);

  // Dismiss file picker on outside click
  useEffect(() => {
    if (!pickerOpen) return;
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        pickerRef.current &&
        !pickerRef.current.contains(target) &&
        !(attachBtnRef.current && attachBtnRef.current.contains(target))
      ) {
        setPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
    };
  }, [pickerOpen]);

  const toggleAttachFile = (filePath: string) => {
    if (onAttachedImagesChange && IMAGE_EXT_RE.test(filePath)) {
      if (attachedImages.includes(filePath)) {
        onAttachedImagesChange(attachedImages.filter((f) => f !== filePath));
      } else {
        onAttachedImagesChange([...attachedImages, filePath]);
      }
    } else if (attachedFiles.includes(filePath)) {
      onAttachedFilesChange(attachedFiles.filter((f) => f !== filePath));
    } else {
      onAttachedFilesChange([...attachedFiles, filePath]);
    }
    setPickerOpen(false);
    setFileQuery("");
    textareaRef.current?.focus();
  };

  const handleStarterPrompt = (prompt: string) => {
    onComposerTextChange(prompt);
    textareaRef.current?.focus();
  };

  const sendBlocked =
    Boolean(disabled) ||
    isStreaming ||
    Boolean(loopPause) ||
    pendingApprovals.length > 0;

  const handleComposerChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextVal = e.target.value;
    const caret = e.target.selectionStart ?? nextVal.length;
    onComposerTextChange(nextVal);

    if (
      !disabled &&
      nextVal.length > composerText.length &&
      caret > 0 &&
      nextVal[caret - 1] === "@" &&
      (caret === 1 || /\s/.test(nextVal[caret - 2]))
    ) {
      setFileQuery("");
      setPickerOpen(true);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      if (pickerOpen) {
        e.preventDefault();
        setPickerOpen(false);
        return;
      }
      if (isStreaming) {
        e.preventDefault();
        onAbort();
        return;
      }
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      if (
        !sendBlocked &&
        (composerText.trim().length > 0 || attachedImages.length > 0)
      ) {
        onSend();
      }
    }
  };

  const handlePickerKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setPickerOpen(false);
      textareaRef.current?.focus();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveFileIdx((idx) =>
        fileResults.length > 0 ? Math.min(idx + 1, fileResults.length - 1) : 0,
      );
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveFileIdx((idx) => Math.max(idx - 1, 0));
      return;
    }
    if (e.key === "Enter" && !loadingFiles && fileResults.length > 0) {
      e.preventDefault();
      const chosen = fileResults[activeFileIdx];
      if (chosen) toggleAttachFile(chosen);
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

  // Precompute all toolCall IDs attached to assistant messages so we don't render
  // duplicate standalone tool accordions for their corresponding role==="tool" messages.
  const attachedToolCallIds = new Set<string>();
  for (const m of visibleMessages) {
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        attachedToolCallIds.add(tc.id);
      }
    }
  }

  const hasStreamContent =
    visibleMessages.length > 0 ||
    Boolean(streamingText) ||
    isStreaming ||
    activeToolOrder.length > 0 ||
    pendingApprovals.length > 0;

  const hasComposerPayload =
    composerText.trim().length > 0 || attachedImages.length > 0;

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

        {messages.length > 0 && (
          <button
            type="button"
            className="btn-ghost-xs chat-clear-btn"
            onClick={onClearSession}
            disabled={disabled || isStreaming}
            title="Clear conversation messages"
          >
            <Eraser size={11} />
            <span>Clear</span>
          </button>
        )}
      </div>

      {/* Conversation Stream */}
      <div
        ref={streamRef}
        className="chat-stream"
        onScroll={handleStreamScroll}
      >
        <div className="chat-column">
          {!hasStreamContent && (
            <section className="hero-stage" aria-label="Get started">
              <div className="hero-emblem" aria-hidden="true">
                <Sparkles size={22} />
              </div>
              <h1 className="hero-title">What would you like to build?</h1>
              <p className="hero-subtitle">
                Inspect code, apply surgical diffs with review, or run tasks
                from <code className="inline-code">PLAN.md</code>
              </p>
              <div className="starter-grid">
                {STARTER_CARDS.map((card) => {
                  const Icon = card.icon;
                  return (
                    <button
                      key={card.id}
                      type="button"
                      className="starter-card"
                      onClick={() => handleStarterPrompt(card.prompt)}
                      disabled={disabled}
                    >
                      <span className="starter-card-icon" aria-hidden="true">
                        <Icon size={16} />
                      </span>
                      <span className="starter-card-title">{card.title}</span>
                      <span className="starter-card-desc">
                        {card.description}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {visibleMessages.map((msg) => {
            // Tool result message: skip if already rendered under its assistant toolCall
            if (msg.role === "tool") {
              if (msg.toolCallId && attachedToolCallIds.has(msg.toolCallId)) {
                return null;
              }
              const liveRun = msg.toolCallId
                ? toolRuns[msg.toolCallId]
                : undefined;
              const item: ToolRunItem = liveRun ?? {
                toolCallId: msg.toolCallId ?? msg.id,
                name: msg.toolName ?? "tool",
                status: inferToolStatusFromOutput(msg.content),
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
                  <span className="msg-time tabular-nums">
                    {formatClock(msg.createdAt)}
                  </span>
                </div>

                {msg.role === "user" && msg.images && msg.images.length > 0 && (
                  <div className="attached-chips" style={{ marginBottom: 6 }}>
                    {msg.images.map((img) => (
                      <span
                        key={`${msg.id}-img-${img.path}`}
                        className="attached-chip"
                        title={`${img.path} (${Math.max(1, Math.round(img.sizeBytes / 1024))} KB)`}
                      >
                        <ImageIcon size={11} />
                        <span>{img.name}</span>
                      </span>
                    ))}
                  </div>
                )}

                {msg.content && <RichMessageContent content={msg.content} />}

                {msg.toolCalls && msg.toolCalls.length > 0 && (
                  <div className="msg-tool-list">
                    {msg.toolCalls.map((tc) => {
                      const live = toolRuns[tc.id];
                      const resultMsg = toolResultMsgById.get(tc.id);
                      const item: ToolRunItem = live ?? {
                        toolCallId: tc.id,
                        name: tc.name,
                        args: tc.args,
                        status: resultMsg
                          ? inferToolStatusFromOutput(resultMsg.content)
                          : isStreaming
                            ? "running"
                            : "error",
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
                <span className="msg-time tabular-nums">streaming</span>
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
      </div>

      {/* Floating Jump-to-Bottom Button when user scrolls up */}
      {!isAtBottom && hasStreamContent && (
        <div className="jump-bottom-anchor">
          <button
            type="button"
            className="jump-bottom-btn"
            onClick={scrollToBottom}
            aria-label="Jump to bottom of conversation"
          >
            <ArrowDown size={12} />
            <span>Jump to bottom</span>
          </button>
        </div>
      )}

      {/* Loop Guard Banner */}
      {loopPause && (
        <LoopGuardBanner
          payload={loopPause}
          busy={loopBusy}
          onResolve={onResolveLoop}
        />
      )}

      {/* Floating Elevated Prompt Composer */}
      <div className="composer-wrap">
        {pickerOpen && (
          <div className="file-picker-popover" ref={pickerRef}>
            <div className="file-picker-search">
              <Search size={13} style={{ color: "var(--text-muted)" }} />
              <input
                value={fileQuery}
                onChange={(e) => setFileQuery(e.target.value)}
                placeholder="Filter workspace files..."
                autoFocus
                onKeyDown={handlePickerKeyDown}
                aria-label="Filter workspace files"
              />
              <button
                type="button"
                className="btn-ghost-xs"
                onClick={() => setPickerOpen(false)}
                aria-label="Close file picker"
              >
                <X size={11} />
              </button>
            </div>
            <div className="file-picker-list" role="listbox" aria-label="Workspace files">
              {loadingFiles ? (
                <div className="empty-hint">Loading files...</div>
              ) : fileResults.length === 0 ? (
                <div className="empty-hint">No matching files</div>
              ) : (
                fileResults.map((filePath, idx) => (
                  <button
                    key={filePath}
                    type="button"
                    role="option"
                    aria-selected={idx === activeFileIdx}
                    className={`file-picker-item${
                      idx === activeFileIdx ? " active" : ""
                    }`}
                    onMouseEnter={() => setActiveFileIdx(idx)}
                    onClick={() => toggleAttachFile(filePath)}
                  >
                    <FileCode2 size={12} style={{ flexShrink: 0 }} />
                    <span className="file-picker-path">{filePath}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        <div className="composer-box">
          {(attachedFiles.length > 0 || attachedImages.length > 0) && (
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
              {attachedImages.map((imgPath) => (
                <span key={`img-${imgPath}`} className="attached-chip">
                  <ImageIcon size={11} />
                  <span>{imgPath}</span>
                  {onAttachedImagesChange && (
                    <button
                      type="button"
                      onClick={() =>
                        onAttachedImagesChange(
                          attachedImages.filter((x) => x !== imgPath),
                        )
                      }
                      aria-label={`Remove image ${imgPath}`}
                    >
                      <X size={11} />
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}

          <div className="composer-input-area">
            <textarea
              ref={textareaRef}
              className="composer-textarea"
              value={composerText}
              onChange={handleComposerChange}
              onKeyDown={handleKeyDown}
              placeholder="Ask anything, describe a change, or attach @files..."
              disabled={disabled}
              rows={1}
            />
          </div>

          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              <button
                ref={attachBtnRef}
                type="button"
                className={`composer-attach-pill${pickerOpen ? " active" : ""}`}
                onClick={() => setPickerOpen((o) => !o)}
                disabled={disabled}
                aria-expanded={pickerOpen}
                title="Attach files or images from workspace"
              >
                <AtSign size={12} />
                <span>Attach</span>
              </button>

              <button
                type="button"
                role="switch"
                aria-checked={autoApprove}
                className={`auto-approve-pill${autoApprove ? " active" : ""}`}
                onClick={() => onAutoApproveChange(!autoApprove)}
                disabled={disabled}
                title="Automatically approve tool edits and commands"
              >
                <span className="auto-approve-dot" aria-hidden="true" />
                <span>Auto-approve</span>
              </button>
            </div>

            <div className="composer-toolbar-right">
              {isStreaming ? (
                <button
                  type="button"
                  className="send-circle-btn stop"
                  onClick={onAbort}
                  aria-label="Stop generating"
                  title="Stop generating"
                >
                  <Square size={12} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="button"
                  className={`send-circle-btn${hasComposerPayload && !sendBlocked ? " ready" : ""}`}
                  onClick={onSend}
                  disabled={sendBlocked || !hasComposerPayload}
                  aria-label="Send message"
                  title="Send message (Enter)"
                >
                  <ArrowUp size={15} strokeWidth={2.25} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
};
