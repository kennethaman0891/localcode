import fs from "node:fs";
import path from "node:path";

export interface FileMentionResult {
  /** Existing files resolved relative to cwd (or absolute if outside cwd). */
  attachedFiles: string[];
  /** Mentioned paths that did not resolve to an existing file. */
  missingFiles: string[];
  /** Input text preserved for the model prompt. */
  cleanedText: string;
}

const TRAILING_PUNCT = /[,;:!?)}\]]+$/;

/**
 * Extracts `@path/to/file` mentions from user input and resolves existing files
 * relative to `cwd`. Ignores email-like tokens such as `user@example.com`.
 */
export function extractFileMentions(input: string, cwd: string): FileMentionResult {
  const attachedSet = new Set<string>();
  const missingSet = new Set<string>();

  // Match @ preceded by start-of-string or whitespace/opening delimiter (not word/email chars).
  // Supports @"path with spaces", @'path with spaces', or @unquoted/path.ext
  const pattern = /(^|[\s([{"'`])@(?:(?:"([^"]+)")|(?:'([^']+)')|([^\s"'`]+))/g;

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    const quotedDouble = match[2];
    const quotedSingle = match[3];
    const unquoted = match[4];

    let raw = quotedDouble ?? quotedSingle ?? unquoted ?? "";
    if (!quotedDouble && !quotedSingle) {
      raw = raw.replace(TRAILING_PUNCT, "");
      // Strip trailing period at end of sentence (e.g. "check @README.md.")
      if (raw.endsWith(".") && !raw.endsWith("..")) {
        const candidateWithoutDot = raw.slice(0, -1);
        const withDotPath = path.resolve(cwd, raw);
        const withoutDotPath = path.resolve(cwd, candidateWithoutDot);
        if (!isExistingFile(withDotPath) && isExistingFile(withoutDotPath)) {
          raw = candidateWithoutDot;
        } else if (!isExistingFile(withDotPath)) {
          raw = candidateWithoutDot;
        }
      }
    }

    if (!raw || raw === "." || raw === "..") {
      continue;
    }

    const resolved = path.resolve(cwd, raw);
    if (isExistingFile(resolved)) {
      const rel = path.relative(cwd, resolved);
      const normalized =
        rel && !rel.startsWith("..") && !path.isAbsolute(rel)
          ? rel.split(path.sep).join("/")
          : resolved;
      attachedSet.add(normalized);
    } else {
      missingSet.add(raw);
    }
  }

  return {
    attachedFiles: [...attachedSet],
    missingFiles: [...missingSet],
    cleanedText: input.trim(),
  };
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}
