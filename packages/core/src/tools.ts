import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { computeUnifiedDiff } from "./diff.js";
import type { PromptMode, ProposedDiff, ToolCallInfo } from "./protocol.js";

export const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  "target",
  ".cache",
  ".venv",
  "__pycache__",
]);

export interface JsonSchemaToolDefinition {
  type: "function";
  function: {
    name: ToolCallInfo["name"];
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required: string[];
    };
  };
}

export const CORE_TOOL_DEFINITIONS: JsonSchemaToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file from the workspace, optionally restricted to a 1-based line range.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path to the file inside the workspace." },
          startLine: { type: "integer", description: "1-based start line (inclusive)." },
          endLine: { type: "integer", description: "1-based end line (inclusive)." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit_file",
      description:
        "Edit an existing file using exact target/replacement text, or create/overwrite a file using content.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path to the file inside the workspace." },
          target: { type: "string", description: "Exact existing text to replace." },
          replacement: { type: "string", description: "Replacement text for target." },
          content: {
            type: "string",
            description: "Full file content when creating a new file or replacing the entire file.",
          },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_files",
      description:
        "Recursively search files in the workspace by text/regex query and optional filename glob (ignores node_modules, .git, dist).",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Text or regex pattern to search for." },
          path: { type: "string", description: "Optional subdirectory relative to workspace." },
          glob: { type: "string", description: "Optional filename glob filter, e.g. '*.ts'." },
          maxResults: { type: "integer", description: "Maximum number of matches to return (default 40)." },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description: "Run a shell command in the workspace root with timeout and output truncation.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute." },
          timeoutMs: {
            type: "integer",
            description: "Timeout in milliseconds (default 30000, max 120000).",
          },
        },
        required: ["command"],
      },
    },
  },
];

export interface ToolExecutionContext {
  cwd: string;
  mode: PromptMode;
  autoApprove?: boolean;
  signal?: AbortSignal;
  requestApproval?: (tool: ToolCallInfo, diff?: ProposedDiff) => Promise<boolean>;
  onBeforeWrite?: (relativePath: string) => void;
}

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  durationMs: number;
  diff?: ProposedDiff;
  changedFile?: string;
}

export function resolveSafePath(cwd: string, targetPath: string): { absPath: string; relPath: string } {
  const root = path.resolve(cwd);
  const absPath = path.resolve(root, targetPath);
  const relPath = path.relative(root, absPath);
  if (relPath.startsWith("..") || path.isAbsolute(relPath)) {
    throw new Error(`Path escapes workspace root: ${targetPath}`);
  }
  return { absPath, relPath: relPath || "." };
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/___GLOBSTAR___/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function isLikelyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 1024);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headSize = Math.floor(maxChars * 0.45);
  const tailSize = Math.floor(maxChars * 0.45);
  const omitted = text.length - headSize - tailSize;
  return `${text.slice(0, headSize)}\n... [truncated ${omitted} chars] ...\n${text.slice(
    text.length - tailSize
  )}`;
}

export function listWorkspaceFiles(cwd: string, query?: string, limit = 200): string[] {
  const root = path.resolve(cwd);
  const results: string[] = [];
  const lowerQuery = query?.trim().toLowerCase();

  function walk(dir: string): void {
    if (results.length >= limit) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= limit) return;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(root, fullPath).split(path.sep).join("/");
        if (!lowerQuery || rel.toLowerCase().includes(lowerQuery)) {
          results.push(rel);
        }
      }
    }
  }

  walk(root);
  return results;
}

function executeReadFile(cwd: string, args: Record<string, unknown>, mode: PromptMode): { ok: boolean; output: string } {
  const rawPath = typeof args.path === "string" ? args.path : "";
  if (!rawPath) return { ok: false, output: "Error: 'path' is required." };

  const { absPath, relPath } = resolveSafePath(cwd, rawPath);
  if (!fs.existsSync(absPath)) {
    return { ok: false, output: `Error: File not found: ${relPath}` };
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    return { ok: false, output: `Error: Not a regular file: ${relPath}` };
  }

  const rawBuf = fs.readFileSync(absPath);
  if (isLikelyBinary(rawBuf)) {
    return { ok: false, output: `Error: Cannot read binary file: ${relPath}` };
  }

  const lines = rawBuf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  const startLine = typeof args.startLine === "number" && args.startLine > 0 ? Math.floor(args.startLine) : 1;
  const maxLines = mode === "lean" ? 250 : 600;
  const requestedEnd =
    typeof args.endLine === "number" && args.endLine >= startLine
      ? Math.floor(args.endLine)
      : Math.min(lines.length, startLine + maxLines - 1);
  const endLine = Math.min(lines.length, requestedEnd);

  const numbered = lines
    .slice(startLine - 1, endLine)
    .map((line, i) => `${startLine + i}: ${line}`)
    .join("\n");

  const header = `File: ${relPath} (lines ${startLine}-${endLine} of ${lines.length})`;
  const maxChars = mode === "lean" ? 12_000 : 32_000;
  return { ok: true, output: truncateHeadTail(`${header}\n${numbered}`, maxChars) };
}

async function executeEditFile(
  tool: ToolCallInfo,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; output: string; diff?: ProposedDiff; changedFile?: string }> {
  const rawPath = typeof tool.args.path === "string" ? tool.args.path : "";
  if (!rawPath) return { ok: false, output: "Error: 'path' is required." };

  const { absPath, relPath } = resolveSafePath(ctx.cwd, rawPath);
  const exists = fs.existsSync(absPath);
  const before = exists ? fs.readFileSync(absPath, "utf8") : "";

  const hasContent = typeof tool.args.content === "string";
  const hasTarget = typeof tool.args.target === "string";
  const hasReplacement = typeof tool.args.replacement === "string";

  let after: string;

  if (hasTarget && hasReplacement) {
    if (!exists) {
      return {
        ok: false,
        output: `Error: Cannot apply target/replacement because file does not exist: ${relPath}. Use 'content' to create a new file.`,
      };
    }
    const target = tool.args.target as string;
    const replacement = tool.args.replacement as string;
    if (target.length === 0) {
      return { ok: false, output: "Error: 'target' cannot be empty." };
    }
    const firstIdx = before.indexOf(target);
    if (firstIdx === -1) {
      return {
        ok: false,
        output: `Error: Target snippet not found in ${relPath}. Re-read the file to get exact text.`,
      };
    }
    const secondIdx = before.indexOf(target, firstIdx + target.length);
    if (secondIdx !== -1) {
      return {
        ok: false,
        output: `Error: Target snippet matched multiple locations in ${relPath}. Include more surrounding context.`,
      };
    }
    after = before.slice(0, firstIdx) + replacement + before.slice(firstIdx + target.length);
  } else if (hasContent) {
    after = tool.args.content as string;
  } else {
    return {
      ok: false,
      output: "Error: Provide either ('target' and 'replacement') or 'content'.",
    };
  }

  const normalizedRel = relPath.split(path.sep).join("/");
  const diff = computeUnifiedDiff(normalizedRel, before, after);

  if (!ctx.autoApprove && ctx.requestApproval) {
    const approved = await ctx.requestApproval(tool, diff);
    if (!approved) {
      return {
        ok: false,
        output: `Edit rejected by user for ${normalizedRel}.`,
        diff,
      };
    }
  }

  ctx.onBeforeWrite?.(normalizedRel);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, after, "utf8");

  return {
    ok: true,
    output: `Applied edit to ${normalizedRel} (+${diff.addedLines}/-${diff.removedLines} lines).`,
    diff,
    changedFile: normalizedRel,
  };
}

function executeSearchFiles(
  cwd: string,
  args: Record<string, unknown>,
  mode: PromptMode
): { ok: boolean; output: string } {
  const query = typeof args.query === "string" ? args.query : "";
  if (!query) return { ok: false, output: "Error: 'query' is required." };

  const subPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
  const { absPath: searchRoot } = resolveSafePath(cwd, subPath);
  if (!fs.existsSync(searchRoot)) {
    return { ok: false, output: `Error: Search path not found: ${subPath}` };
  }

  const globPattern = typeof args.glob === "string" && args.glob.trim() ? globToRegExp(args.glob.trim()) : null;
  const maxResults =
    typeof args.maxResults === "number" && args.maxResults > 0
      ? Math.min(200, Math.floor(args.maxResults))
      : mode === "lean"
      ? 30
      : 60;

  let matcher: RegExp;
  try {
    matcher = new RegExp(query, "i");
  } catch {
    matcher = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }

  const matches: string[] = [];
  const root = path.resolve(cwd);

  function searchFile(filePath: string): void {
    if (matches.length >= maxResults) return;
    const rel = path.relative(root, filePath).split(path.sep).join("/");
    const base = path.basename(filePath);
    if (globPattern && !globPattern.test(base) && !globPattern.test(rel)) {
      return;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return;
    }
    if (stat.size > 1_000_000) return;

    let buf: Buffer;
    try {
      buf = fs.readFileSync(filePath);
    } catch {
      return;
    }
    if (isLikelyBinary(buf)) return;

    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (matches.length >= maxResults) break;
      if (matcher.test(lines[i])) {
        const preview = lines[i].trim().slice(0, 180);
        matches.push(`${rel}:${i + 1}: ${preview}`);
      }
    }
  }

  function walk(dir: string): void {
    if (matches.length >= maxResults) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (matches.length >= maxResults) return;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        searchFile(fullPath);
      }
    }
  }

  const rootStat = fs.statSync(searchRoot);
  if (rootStat.isFile()) {
    searchFile(searchRoot);
  } else {
    walk(searchRoot);
  }

  if (matches.length === 0) {
    return { ok: true, output: `No matches found for "${query}".` };
  }

  return {
    ok: true,
    output: matches.join("\n"),
  };
}

async function executeRunCommand(
  tool: ToolCallInfo,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; output: string }> {
  const command = typeof tool.args.command === "string" ? tool.args.command.trim() : "";
  if (!command) return { ok: false, output: "Error: 'command' is required." };

  if (!ctx.autoApprove && ctx.requestApproval) {
    const approved = await ctx.requestApproval(tool);
    if (!approved) {
      return { ok: false, output: `Command rejected by user: ${command}` };
    }
  }

  const requestedTimeout =
    typeof tool.args.timeoutMs === "number" && tool.args.timeoutMs > 0
      ? Math.floor(tool.args.timeoutMs)
      : 30_000;
  const timeoutMs = Math.min(120_000, Math.max(500, requestedTimeout));

  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: ctx.cwd,
      shell: true,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: string[] = [];
    let timedOut = false;
    let aborted = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const onAbort = (): void => {
      aborted = true;
      child.kill("SIGKILL");
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (data: Buffer) => {
      chunks.push(data.toString("utf8"));
    });
    child.stderr?.on("data", (data: Buffer) => {
      chunks.push(data.toString("utf8"));
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      resolve({ ok: false, output: `Command failed to start: ${err.message}` });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      const rawOutput = chunks.join("").trim();
      const maxChars = ctx.mode === "lean" ? 4_000 : 12_000;
      const truncated = truncateHeadTail(rawOutput, maxChars);

      if (aborted) {
        resolve({ ok: false, output: `Command aborted.\n${truncated}`.trim() });
        return;
      }
      if (timedOut) {
        resolve({
          ok: false,
          output: `Command timed out after ${timeoutMs}ms.\n${truncated}`.trim(),
        });
        return;
      }

      const exitCode = code ?? 1;
      if (exitCode === 0) {
        resolve({ ok: true, output: truncated || "(command exited with code 0, no output)" });
      } else {
        resolve({
          ok: false,
          output: `Exit code ${exitCode}\n${truncated}`.trim(),
        });
      }
    });
  });
}

export async function executeTool(
  tool: ToolCallInfo,
  ctx: ToolExecutionContext
): Promise<ToolExecutionResult> {
  const start = Date.now();
  try {
    let res: { ok: boolean; output: string; diff?: ProposedDiff; changedFile?: string };
    switch (tool.name) {
      case "read_file":
        res = executeReadFile(ctx.cwd, tool.args, ctx.mode);
        break;
      case "edit_file":
        res = await executeEditFile(tool, ctx);
        break;
      case "search_files":
        res = executeSearchFiles(ctx.cwd, tool.args, ctx.mode);
        break;
      case "run_command":
        res = await executeRunCommand(tool, ctx);
        break;
      default:
        res = { ok: false, output: `Error: Unknown tool "${String(tool.name)}"` };
    }
    return {
      ...res,
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      output: `Error executing ${tool.name}: ${message}`,
      durationMs: Date.now() - start,
    };
  }
}
