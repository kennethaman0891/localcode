import fs from "node:fs";
import path from "node:path";

export interface FileMentionResult {
  /** Existing files resolved relative to cwd (or absolute if outside cwd). */
  attachedFiles: string[];
  /** Existing image files (via @mention or pasted/dragged absolute paths). */
  attachedImages: string[];
  /** Mentioned paths that did not resolve to an existing file. */
  missingFiles: string[];
  /** Input text preserved for the model prompt. */
  cleanedText: string;
}

const TRAILING_PUNCT = /[,;:!?)}\]]+$/;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);

function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/**
 * Extracts `@path/to/file` mentions and standalone pasted/dragged absolute image paths
 * from user input and resolves existing files relative to `cwd`.
 * Ignores email-like tokens such as `user@example.com`.
 */
export function extractFileMentions(input: string, cwd: string): FileMentionResult {
  const attachedSet = new Set<string>();
  const attachedImagesSet = new Set<string>();
  const seenResolvedImages = new Set<string>();
  const missingSet = new Set<string>();

  // 1. Match @ preceded by start-of-string or whitespace/opening delimiter (not word/email chars).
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
      if (isImageFilePath(resolved)) {
        if (!seenResolvedImages.has(resolved)) {
          seenResolvedImages.add(resolved);
          attachedImagesSet.add(normalized);
        }
      } else {
        attachedSet.add(normalized);
      }
    } else {
      missingSet.add(raw);
    }
  }

  // 2. Detect standalone pasted/dragged absolute image paths:
  //    e.g. '/Users/me/Screenshot 2026.png', "/Users/me/foo.png", or /Users/me/Screenshot\ 2026.png
  const quotedImagePattern =
    /(?:^|[\s([{])(["'])(\/[^"'`\r\n]+?\.(?:png|jpe?g|webp|gif|bmp))\1/gi;
  while ((match = quotedImagePattern.exec(input)) !== null) {
    const rawPath = match[2];
    if (!rawPath) continue;
    const resolved = path.resolve(rawPath);
    if (isExistingFile(resolved) && isImageFilePath(resolved) && !seenResolvedImages.has(resolved)) {
      seenResolvedImages.add(resolved);
      attachedImagesSet.add(resolved);
    }
  }

  const unquotedImagePattern =
    /(?:^|[\s([{])(\/(?:\\.|[^\s"'`,;:!?)}\]])+\.(?:png|jpe?g|webp|gif|bmp))(?=$|[\s,;:!?)}\]"'`])/gi;
  while ((match = unquotedImagePattern.exec(input)) !== null) {
    const rawPath = match[1];
    if (!rawPath) continue;
    const unescaped = rawPath.replace(/\\(.)/g, "$1");
    const resolved = path.resolve(unescaped);
    if (isExistingFile(resolved) && isImageFilePath(resolved) && !seenResolvedImages.has(resolved)) {
      seenResolvedImages.add(resolved);
      attachedImagesSet.add(resolved);
    }
  }

  return {
    attachedFiles: [...attachedSet],
    attachedImages: [...attachedImagesSet],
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
