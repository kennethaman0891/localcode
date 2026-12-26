import { randomUUID } from "node:crypto";
import type { ProposedDiff } from "./protocol.js";

type EditOp = { type: "equal" | "delete" | "insert"; line: string };

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

/**
 * Pure-TypeScript LCS line diff with prefix/suffix trimming.
 * Falls back to a simple replace diff if the trimmed matrix would be too large.
 */
function diffLines(beforeLines: string[], afterLines: string[]): EditOp[] {
  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midAfter = afterLines.slice(prefix, afterLines.length - suffix);

  const ops: EditOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "equal", line: beforeLines[i] });
  }

  const m = midBefore.length;
  const n = midAfter.length;

  if (m === 0) {
    for (const line of midAfter) ops.push({ type: "insert", line });
  } else if (n === 0) {
    for (const line of midBefore) ops.push({ type: "delete", line });
  } else if (m * n > 2_000_000) {
    // Safeguard for very large files
    for (const line of midBefore) ops.push({ type: "delete", line });
    for (const line of midAfter) ops.push({ type: "insert", line });
  } else {
    // Standard DP LCS table
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midBefore[i] === midAfter[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ type: "equal", line: midBefore[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ type: "delete", line: midBefore[i] });
        i++;
      } else {
        ops.push({ type: "insert", line: midAfter[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: "delete", line: midBefore[i++] });
    }
    while (j < n) {
      ops.push({ type: "insert", line: midAfter[j++] });
    }
  }

  for (let k = beforeLines.length - suffix; k < beforeLines.length; k++) {
    ops.push({ type: "equal", line: beforeLines[k] });
  }

  return ops;
}

export function computeUnifiedDiff(
  filePath: string,
  before: string,
  after: string,
  contextLines = 3
): ProposedDiff {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const ops = diffLines(beforeLines, afterLines);

  let addedLines = 0;
  let removedLines = 0;
  for (const op of ops) {
    if (op.type === "insert") addedLines++;
    else if (op.type === "delete") removedLines++;
  }

  if (addedLines === 0 && removedLines === 0) {
    return {
      id: randomUUID(),
      path: filePath,
      before,
      after,
      unifiedDiff: "",
      addedLines: 0,
      removedLines: 0,
    };
  }

  // Assign 1-based line numbers to each op
  interface IndexedOp extends EditOp {
    oldLine: number;
    newLine: number;
  }
  const indexed: IndexedOp[] = [];
  let oldNum = 1;
  let newNum = 1;
  for (const op of ops) {
    indexed.push({ ...op, oldLine: oldNum, newLine: newNum });
    if (op.type === "equal") {
      oldNum++;
      newNum++;
    } else if (op.type === "delete") {
      oldNum++;
    } else {
      newNum++;
    }
  }

  // Group changes into hunks separated by > 2 * contextLines equal lines
  const hunks: Array<{ start: number; end: number }> = [];
  let idx = 0;
  while (idx < indexed.length) {
    if (indexed[idx].type === "equal") {
      idx++;
      continue;
    }
    const start = Math.max(0, idx - contextLines);
    let end = idx;
    while (end < indexed.length) {
      if (indexed[end].type !== "equal") {
        end++;
        continue;
      }
      // Look ahead to see if another change is within 2 * contextLines
      let eqRun = 0;
      while (end + eqRun < indexed.length && indexed[end + eqRun].type === "equal") {
        eqRun++;
      }
      if (end + eqRun < indexed.length && eqRun <= contextLines * 2) {
        end += eqRun;
      } else {
        end = Math.min(indexed.length, end + contextLines);
        break;
      }
    }
    hunks.push({ start, end });
    idx = end;
  }

  const out: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];

  for (const hunk of hunks) {
    const slice = indexed.slice(hunk.start, hunk.end);
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.type === "equal") {
        oldCount++;
        newCount++;
      } else if (op.type === "delete") {
        oldCount++;
      } else {
        newCount++;
      }
    }
    const first = slice[0];
    const oldStart = oldCount === 0 ? Math.max(0, first.oldLine - 1) : first.oldLine;
    const newStart = newCount === 0 ? Math.max(0, first.newLine - 1) : first.newLine;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);

    for (const op of slice) {
      if (op.type === "equal") out.push(` ${op.line}`);
      else if (op.type === "delete") out.push(`-${op.line}`);
      else out.push(`+${op.line}`);
    }
  }

  return {
    id: randomUUID(),
    path: filePath,
    before,
    after,
    unifiedDiff: out.join("\n"),
    addedLines,
    removedLines,
  };
}
