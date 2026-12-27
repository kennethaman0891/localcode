import fs from "node:fs";
import type { PlanTask } from "./protocol.js";

const TASK_HEADER_RE =
  /^(\s*[-*]\s+\[([ xX])\]\s+)(?:\*\*([A-Za-z0-9_-]+)\s*(?:[—–-]|::?)\s*([^*]+?)\*\*|\*\*([A-Za-z0-9_-]+)\*\*\s*(?:[—–-]|::?)\s*(.+)|([A-Za-z0-9_-]+)\s*(?:[—–-]|::?)\s*(.+))$/;

const FILES_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?Files(?:\*\*)?:\s*(.+)$/i;
const VERIFY_LINE_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?Verify(?:\*\*)?:\s*(.+)$/i;

function parseFileList(raw: string): string[] {
  return raw
    .split(/[,;]+/)
    .map((part) => part.trim().replace(/^`+|`+$/g, "").trim())
    .filter((part) => part.length > 0);
}

function stripBackticks(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parsePlanMarkdown(content: string): PlanTask[] {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const tasks: PlanTask[] = [];
  let current: PlanTask | null = null;

  for (const line of lines) {
    const headerMatch = line.match(TASK_HEADER_RE);
    if (headerMatch) {
      const done = headerMatch[2].toLowerCase() === "x";
      const id = (headerMatch[3] || headerMatch[5] || headerMatch[7] || "").trim();
      const title = (headerMatch[4] || headerMatch[6] || headerMatch[8] || "").trim();
      current = {
        id,
        title,
        done,
        files: [],
        rawLine: line,
      };
      tasks.push(current);
      continue;
    }

    if (!current) continue;

    const filesMatch = line.match(FILES_LINE_RE);
    if (filesMatch) {
      current.files.push(...parseFileList(filesMatch[1]));
      continue;
    }

    const verifyMatch = line.match(VERIFY_LINE_RE);
    if (verifyMatch) {
      current.verifyCommand = stripBackticks(verifyMatch[1]);
      continue;
    }

    // A new heading or non-indented non-metadata bullet ends the current task block
    if (/^#{1,6}\s/.test(line) || /^[-*]\s+/.test(line)) {
      current = null;
      continue;
    }
  }

  return tasks;
}

export function markPlanTaskDone(filePath: string, taskId: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  const original = fs.readFileSync(filePath, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const lines = original.split(/\r?\n/);

  let updated = false;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(TASK_HEADER_RE);
    if (!match) continue;
    const id = (match[3] || match[5] || match[7] || "").trim();
    if (id === taskId) {
      if (match[2].toLowerCase() === "x") {
        return false;
      }
      lines[i] = lines[i].replace(/^(\s*[-*]\s+\[)\s(\])/, "$1x$2");
      updated = true;
      break;
    }
  }

  if (updated) {
    fs.writeFileSync(filePath, lines.join(eol), "utf8");
  }
  return updated;
}
