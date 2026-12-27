import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { computeUnifiedDiff } from "./diff.js";
import type {
  AgentProfile,
  PromptMode,
  ProposedDiff,
  SecurityLayerNumber,
  SecuritySeverity,
  ToolCallInfo,
} from "./protocol.js";
import {
  MAX_COMMAND_BUFFER_BYTES,
  MAX_EDIT_FILE_BYTES,
  MAX_READ_FILE_BYTES,
  classifyCommand,
  guardUntrustedContent,
  isSensitiveFilePath,
  redactSecrets,
  resolveSafePathStrict,
  sanitizeChildEnv,
} from "./security.js";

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
          maxResults: {
            type: "integer",
            description: "Maximum number of matches to return (default 30 in lean mode, 60 in full mode, max 200).",
          },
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
  agent?: AgentProfile;
  autoApprove?: boolean;
  signal?: AbortSignal;
  requestApproval?: (tool: ToolCallInfo, diff?: ProposedDiff) => Promise<boolean>;
  onBeforeWrite?: (relativePath: string) => void;
  onSecurityEvent?: (ev: {
    layer: SecurityLayerNumber;
    severity: SecuritySeverity;
    action: string;
    detail: string;
  }) => void;
}

export interface ToolExecutionResult {
  ok: boolean;
  output: string;
  durationMs: number;
  diff?: ProposedDiff;
  changedFile?: string;
}

export function resolveSafePath(cwd: string, targetPath: string): { absPath: string; relPath: string } {
  return resolveSafePathStrict(cwd, targetPath);
}

function sanitizeToolOutput(
  toolName: string,
  rawOutput: string,
  ctx: ToolExecutionContext
): string {
  const redacted = redactSecrets(rawOutput);
  if (redacted.redactions > 0) {
    ctx.onSecurityEvent?.({
      layer: 4,
      severity: "warning",
      action: `${toolName}:redact`,
      detail: `Redacted ${redacted.redactions} secret(s) (${redacted.categories.join(", ")})`,
    });
  }
  const guarded = guardUntrustedContent(toolName, redacted.text);
  if (guarded.injection.detected) {
    ctx.onSecurityEvent?.({
      layer: 5,
      severity: "warning",
      action: `${toolName}:injection_guard`,
      detail: `Detected prompt-injection pattern(s): ${guarded.injection.matches.join(", ")}`,
    });
  }
  return guarded.text;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "___GLOBSTAR_SLASH___")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/___GLOBSTAR_SLASH___/g, "(?:.*/)?")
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
        if (isSensitiveFilePath(rel).sensitive) continue;
        if (!lowerQuery || rel.toLowerCase().includes(lowerQuery)) {
          results.push(rel);
        }
      }
    }
  }

  walk(root);
  return results;
}

async function executeReadFile(
  tool: ToolCallInfo,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; output: string }> {
  const args = tool.args;
  const rawPath = typeof args.path === "string" ? args.path : "";
  if (!rawPath) return { ok: false, output: "Error: 'path' is required." };

  const readPerm = ctx.agent?.permissions.read_file;
  if (readPerm === "deny") {
    ctx.onSecurityEvent?.({
      layer: 2,
      severity: "blocked",
      action: "agent.read_denied",
      detail: `Agent '${ctx.agent!.name}' (${ctx.agent!.id}) denied read_file on '${rawPath}'`,
    });
    return {
      ok: false,
      output: `Agent '${ctx.agent!.name}' is not permitted to read files (denied by agent).`,
    };
  }
  const { absPath, relPath } = resolveSafePath(ctx.cwd, rawPath);
  if (!fs.existsSync(absPath)) {
    return { ok: false, output: `Error: File not found: ${relPath}` };
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    return { ok: false, output: `Error: Not a regular file: ${relPath}` };
  }
  if (stat.size > MAX_READ_FILE_BYTES) {
    const detail = `File exceeds maximum read size (${stat.size} > ${MAX_READ_FILE_BYTES} bytes): ${relPath}`;
    ctx.onSecurityEvent?.({
      layer: 1,
      severity: "blocked",
      action: "read_file",
      detail,
    });
    return { ok: false, output: `Security Layer 1 blocked read_file: ${detail}` };
  }

  if (readPerm === "ask" && !ctx.autoApprove) {
    if (!ctx.requestApproval) {
      return { ok: false, output: "Approval required but no approval handler is configured." };
    }
    const approved = await ctx.requestApproval(tool);
    if (!approved) {
      return { ok: false, output: `Read rejected by user for ${rawPath}.` };
    }
  }

  const rawBuf = fs.readFileSync(absPath);
  if (isLikelyBinary(rawBuf)) {
    return { ok: false, output: `Error: Cannot read binary file: ${relPath}` };
  }

  const lines = rawBuf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
  const startLine =
    typeof args.startLine === "number" &&
    Number.isFinite(args.startLine) &&
    Math.floor(args.startLine) >= 1
      ? Math.floor(args.startLine)
      : 1;
  if (lines.length > 0 && startLine > lines.length) {
    return {
      ok: true,
      output: `File: ${relPath} has only ${lines.length} line(s) (requested startLine ${startLine} is past EOF).`,
    };
  }
  const maxLines = ctx.mode === "lean" ? 250 : 600;
  const requestedEnd =
    typeof args.endLine === "number" &&
    Number.isFinite(args.endLine) &&
    Math.floor(args.endLine) >= startLine
      ? Math.floor(args.endLine)
      : Math.min(lines.length, startLine + maxLines - 1);
  const endLine = Math.min(lines.length, requestedEnd);

  const numbered = lines
    .slice(startLine - 1, endLine)
    .map((line, i) => `${startLine + i}: ${line}`)
    .join("\n");

  const header = `File: ${relPath} (lines ${startLine}-${endLine} of ${lines.length})`;
  const maxChars = ctx.mode === "lean" ? 12_000 : 32_000;
  const truncated = truncateHeadTail(`${header}\n${numbered}`, maxChars);
  return { ok: true, output: sanitizeToolOutput("read_file", truncated, ctx) };
}

async function executeEditFile(
  tool: ToolCallInfo,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; output: string; diff?: ProposedDiff; changedFile?: string }> {
  const rawPath = typeof tool.args.path === "string" ? tool.args.path : "";
  if (!rawPath) return { ok: false, output: "Error: 'path' is required." };

  const { absPath, relPath } = resolveSafePath(ctx.cwd, rawPath);
  const normalizedRel = relPath.split(path.sep).join("/");

  if (ctx.agent?.permissions.edit_file === "deny") {
    const baseName = path.posix.basename(normalizedRel).toLowerCase();
    const allowPlanEdit =
      ctx.agent.permissions.allowEditPlanMarkdown === true && baseName === "plan.md";
    if (!allowPlanEdit) {
      ctx.onSecurityEvent?.({
        layer: 2,
        severity: "blocked",
        action: "agent.edit_denied",
        detail: `Agent '${ctx.agent.name}' (${ctx.agent.id}) denied edit_file on '${normalizedRel}'`,
      });
      return {
        ok: false,
        output: `Agent '${ctx.agent.name}' is read-only and cannot edit '${normalizedRel}'.`,
      };
    }
  }

  const exists = fs.existsSync(absPath);
  let before = "";
  if (exists) {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      return { ok: false, output: `Error: Not a regular file: ${relPath}` };
    }
    if (stat.size > MAX_READ_FILE_BYTES) {
      const detail = `File exceeds maximum read size (${stat.size} > ${MAX_READ_FILE_BYTES} bytes): ${relPath}`;
      ctx.onSecurityEvent?.({
        layer: 1,
        severity: "blocked",
        action: "edit_file",
        detail,
      });
      return { ok: false, output: `Security Layer 1 blocked edit_file: ${detail}` };
    }
    const rawBuf = fs.readFileSync(absPath);
    if (isLikelyBinary(rawBuf)) {
      return { ok: false, output: `Error: Cannot edit binary file: ${relPath}` };
    }
    before = rawBuf.toString("utf8");
  }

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
    let effectiveTarget = target;
    let effectiveReplacement = replacement;
    let firstIdx = before.indexOf(effectiveTarget);
    if (
      firstIdx === -1 &&
      before.includes("\r\n") &&
      target.includes("\n") &&
      !target.includes("\r\n")
    ) {
      effectiveTarget = target.replace(/\n/g, "\r\n");
      effectiveReplacement = replacement.replace(/\r?\n/g, "\r\n");
      firstIdx = before.indexOf(effectiveTarget);
    }
    if (firstIdx === -1) {
      return {
        ok: false,
        output: `Error: Target snippet not found in ${relPath}. Re-read the file to get exact text.`,
      };
    }
    const secondIdx = before.indexOf(effectiveTarget, firstIdx + effectiveTarget.length);
    if (secondIdx !== -1) {
      return {
        ok: false,
        output: `Error: Target snippet matched multiple locations in ${relPath}. Include more surrounding context.`,
      };
    }
    after =
      before.slice(0, firstIdx) +
      effectiveReplacement +
      before.slice(firstIdx + effectiveTarget.length);
  } else if (hasContent) {
    after = tool.args.content as string;
  } else {
    return {
      ok: false,
      output: "Error: Provide either ('target' and 'replacement') or 'content'.",
    };
  }

  const afterBytes = Buffer.byteLength(after, "utf8");
  if (afterBytes > MAX_EDIT_FILE_BYTES) {
    const detail = `Edit content exceeds maximum size (${afterBytes} > ${MAX_EDIT_FILE_BYTES} bytes): ${relPath}`;
    ctx.onSecurityEvent?.({
      layer: 1,
      severity: "blocked",
      action: "edit_file",
      detail,
    });
    return { ok: false, output: `Security Layer 1 blocked edit_file: ${detail}` };
  }

  if (exists && before === after) {
    return {
      ok: true,
      output: `No changes made to ${normalizedRel} (file content unchanged).`,
    };
  }

  const diff = computeUnifiedDiff(normalizedRel, before, after);

  const editPerm = ctx.agent?.permissions.edit_file;
  const needsApproval = editPerm === "allow" ? false : !ctx.autoApprove;
  if (needsApproval) {
    if (!ctx.requestApproval) {
      return {
        ok: false,
        output: "Approval required but no approval handler is configured.",
        diff,
      };
    }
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

async function executeSearchFiles(
  tool: ToolCallInfo,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; output: string }> {
  const args = tool.args;
  const query = typeof args.query === "string" ? args.query : "";
  if (!query) return { ok: false, output: "Error: 'query' is required." };

  const searchPerm = ctx.agent?.permissions.search_files;
  if (searchPerm === "deny") {
    ctx.onSecurityEvent?.({
      layer: 2,
      severity: "blocked",
      action: "agent.search_denied",
      detail: `Agent '${ctx.agent!.name}' (${ctx.agent!.id}) denied search_files`,
    });
    return {
      ok: false,
      output: `Agent '${ctx.agent!.name}' is not permitted to search files (denied by agent).`,
    };
  }
  if (searchPerm === "ask" && !ctx.autoApprove) {
    if (!ctx.requestApproval) {
      return { ok: false, output: "Approval required but no approval handler is configured." };
    }
    const approved = await ctx.requestApproval(tool);
    if (!approved) {
      return { ok: false, output: "Search rejected by user." };
    }
  }

  const subPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : ".";
  const { absPath: searchRoot } = resolveSafePath(ctx.cwd, subPath);
  if (!fs.existsSync(searchRoot)) {
    return { ok: false, output: `Error: Search path not found: ${subPath}` };
  }

  const globPattern = typeof args.glob === "string" && args.glob.trim() ? globToRegExp(args.glob.trim()) : null;
  const maxResults =
    typeof args.maxResults === "number" && args.maxResults > 0
      ? Math.min(200, Math.floor(args.maxResults))
      : ctx.mode === "lean"
      ? 30
      : 60;

  let matcher: RegExp;
  try {
    matcher = new RegExp(query, "i");
  } catch {
    matcher = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }

  const matches: string[] = [];
  const rootResolved = path.resolve(ctx.cwd);
  const root = fs.existsSync(rootResolved) ? fs.realpathSync(rootResolved) : rootResolved;

  function searchFile(filePath: string): void {
    if (matches.length >= maxResults) return;
    const rel = path.relative(root, filePath).split(path.sep).join("/");
    if (isSensitiveFilePath(rel).sensitive) {
      return;
    }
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
    output: sanitizeToolOutput("search_files", matches.join("\n"), ctx),
  };
}

async function executeRunCommand(
  tool: ToolCallInfo,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; output: string }> {
  const command = typeof tool.args.command === "string" ? tool.args.command.trim() : "";
  if (!command) return { ok: false, output: "Error: 'command' is required." };

  if (ctx.agent?.permissions.run_command === "deny") {
    ctx.onSecurityEvent?.({
      layer: 2,
      severity: "blocked",
      action: "agent.shell_denied",
      detail: `Agent '${ctx.agent.name}' (${ctx.agent.id}) denied run_command: ${command}`,
    });
    return {
      ok: false,
      output: `Agent '${ctx.agent.name}' is read-only and cannot run shell commands.`,
    };
  }

  // Layer 2: Command Policy & Risk Firewall
  const policy = classifyCommand(command);
  if (policy.level === "blocked") {
    const reason = policy.reason ?? "Command disallowed by security policy";
    ctx.onSecurityEvent?.({
      layer: 2,
      severity: "blocked",
      action: "run_command",
      detail: `Blocked command (${policy.matchedRule ?? "policy"}): ${reason}`,
    });
    return {
      ok: false,
      output: `Security Layer 2 blocked command: ${reason}`,
    };
  }

  if (policy.level === "elevated") {
    ctx.onSecurityEvent?.({
      layer: 2,
      severity: "warning",
      action: "run_command",
      detail: `Elevated command (${policy.matchedRule ?? "policy"}): ${policy.reason ?? command}`,
    });
  }

  const runPerm = ctx.agent?.permissions.run_command;
  const needsApproval =
    policy.level === "elevated" ? true : runPerm === "allow" ? false : !ctx.autoApprove;
  if (needsApproval) {
    if (!ctx.requestApproval) {
      return { ok: false, output: "Approval required but no approval handler is configured." };
    }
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

  if (ctx.signal?.aborted) {
    return { ok: false, output: "Command aborted." };
  }

  // Layer 3: Child Process Environment Isolation
  const { env: sanitizedEnv } = sanitizeChildEnv(process.env);
  const isPosix = process.platform !== "win32";

  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd: ctx.cwd,
      shell: true,
      detached: isPosix,
      env: sanitizedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const killChild = (): void => {
      if (isPosix && typeof child.pid === "number") {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // Fallback to killing direct child
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already-exited process
      }
    };

    const chunks: string[] = [];
    let bufferedBytes = 0;
    let bufferCapped = false;
    let timedOut = false;
    let aborted = false;

    const appendChunk = (data: Buffer): void => {
      if (bufferCapped) return;
      if (bufferedBytes + data.length > MAX_COMMAND_BUFFER_BYTES) {
        const remaining = MAX_COMMAND_BUFFER_BYTES - bufferedBytes;
        if (remaining > 0) {
          chunks.push(data.subarray(0, remaining).toString("utf8"));
          bufferedBytes += remaining;
        }
        bufferCapped = true;
        chunks.push(`\n... [output capped at ${MAX_COMMAND_BUFFER_BYTES} bytes by Security Layer 3] ...`);
        return;
      }
      bufferedBytes += data.length;
      chunks.push(data.toString("utf8"));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const onAbort = (): void => {
      aborted = true;
      killChild();
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);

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
        const out = sanitizeToolOutput("run_command", `Command aborted.\n${truncated}`.trim(), ctx);
        resolve({ ok: false, output: out });
        return;
      }
      if (timedOut) {
        const out = sanitizeToolOutput(
          "run_command",
          `Command timed out after ${timeoutMs}ms.\n${truncated}`.trim(),
          ctx
        );
        resolve({ ok: false, output: out });
        return;
      }

      const exitCode = code ?? 1;
      if (exitCode === 0) {
        const out = truncated
          ? sanitizeToolOutput("run_command", truncated, ctx)
          : "(command exited with code 0, no output)";
        resolve({ ok: true, output: out });
      } else {
        const out = sanitizeToolOutput(
          "run_command",
          `Exit code ${exitCode}\n${truncated}`.trim(),
          ctx
        );
        resolve({ ok: false, output: out });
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
        res = await executeReadFile(tool, ctx);
        break;
      case "edit_file":
        res = await executeEditFile(tool, ctx);
        break;
      case "search_files":
        res = await executeSearchFiles(tool, ctx);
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
    if (
      message.includes("Security Layer 1") ||
      message.includes("Symlink escapes workspace root") ||
      message.includes("Path escapes workspace root")
    ) {
      ctx.onSecurityEvent?.({
        layer: 1,
        severity: "blocked",
        action: tool.name,
        detail: message,
      });
    }
    return {
      ok: false,
      output: `Error executing ${tool.name}: ${message}`,
      durationMs: Date.now() - start,
    };
  }
}
