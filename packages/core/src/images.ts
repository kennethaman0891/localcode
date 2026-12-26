import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ImageAttachment } from "./protocol.js";
import { isSensitiveFilePath } from "./security.js";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB

export const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
};

export function getAttachmentsDir(): string {
  return path.join(os.homedir(), ".localcode", "attachments");
}

/**
 * Unescapes shell-dragged paths (e.g. macOS Terminal drag-and-drop paths with `\ `),
 * strips surrounding quotes, and expands a leading `~/`.
 */
export function unescapeShellPath(raw: string): string {
  let cleaned = raw.trim();
  if (!cleaned) return "";

  const isSingleQuoted =
    cleaned.length >= 2 && cleaned.startsWith("'") && cleaned.endsWith("'");
  const isDoubleQuoted =
    cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"');

  if (isSingleQuoted) {
    cleaned = cleaned.slice(1, -1);
  } else if (isDoubleQuoted) {
    cleaned = cleaned.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  } else if (process.platform !== "win32") {
    // POSIX / macOS Terminal drag-and-drop escapes spaces and shell metacharacters with `\`
    cleaned = cleaned.replace(/\\(.)/g, "$1");
  }

  if (cleaned === "~") {
    cleaned = os.homedir();
  } else if (cleaned.startsWith("~/")) {
    cleaned = path.join(os.homedir(), cleaned.slice(2));
  }

  return cleaned;
}

export function isImagePath(filePath: string): boolean {
  const cleaned = unescapeShellPath(filePath);
  if (!cleaned) return false;
  const ext = path.extname(cleaned).toLowerCase();
  return Object.prototype.hasOwnProperty.call(IMAGE_MIME_BY_EXT, ext);
}

function detectImageMimeFromMagicBytes(buf: Buffer): string | undefined {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a or GIF89a
  if (buf.length >= 6) {
    const header6 = buf.subarray(0, 6).toString("ascii");
    if (header6 === "GIF87a" || header6 === "GIF89a") {
      return "image/gif";
    }
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  // BMP: BM
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return "image/bmp";
  }

  return undefined;
}

/**
 * Loads and validates an image attachment from either a workspace-relative path
 * or an absolute path (e.g. Desktop screenshots, /tmp, ~/.localcode/attachments/).
 */
export function loadImageAttachment(cwd: string, rawPath: string): ImageAttachment {
  if (!rawPath || rawPath.includes("\0")) {
    throw new Error("Invalid image path: empty or contains null byte.");
  }

  const cleaned = unescapeShellPath(rawPath);
  if (!cleaned || cleaned.includes("\0")) {
    throw new Error("Invalid image path: empty or contains null byte.");
  }

  const candidateAbs = path.isAbsolute(cleaned)
    ? path.resolve(cleaned)
    : path.resolve(cwd, cleaned);

  const preSensitive = isSensitiveFilePath(candidateAbs);
  if (preSensitive.sensitive) {
    throw new Error(`Security Layer 1 blocked image path: ${preSensitive.reason}`);
  }

  if (!fs.existsSync(candidateAbs)) {
    throw new Error(`Image file not found: ${rawPath}`);
  }

  const absPath = fs.realpathSync(candidateAbs);
  const postSensitive = isSensitiveFilePath(absPath);
  if (postSensitive.sensitive) {
    throw new Error(`Security Layer 1 blocked image path: ${postSensitive.reason}`);
  }

  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    throw new Error(`Image path is not a regular file: ${rawPath}`);
  }

  if (stat.size === 0) {
    throw new Error(`Image file is empty: ${rawPath}`);
  }

  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image exceeds maximum size (${stat.size} > ${MAX_IMAGE_BYTES} bytes): ${path.basename(absPath)}`
    );
  }

  const buf = fs.readFileSync(absPath);
  const ext = path.extname(absPath).toLowerCase();
  const extMime = IMAGE_MIME_BY_EXT[ext];
  const magicMime = detectImageMimeFromMagicBytes(buf);

  const mimeType = magicMime ?? extMime;
  if (!mimeType) {
    throw new Error(
      `Unsupported image format: ${path.basename(absPath)} (expected PNG, JPEG, WebP, GIF, or BMP)`
    );
  }

  return {
    path: absPath,
    name: path.basename(absPath),
    mimeType,
    base64: buf.toString("base64"),
    sizeBytes: stat.size,
  };
}

/**
 * Captures an image from the system clipboard (macOS) into ~/.localcode/attachments/.
 * Uses native AppKit NSPasteboard + NSImage via JXA so PNG, TIFF, JPEG, WebP,
 * Cmd+Ctrl+Shift+4 screenshots, browser "Copy Image", and Finder-copied image files all work.
 */
export function captureClipboardImage(): { ok: boolean; path?: string; error?: string } {
  if (process.platform !== "darwin") {
    return {
      ok: false,
      error:
        "Clipboard image capture is only supported on macOS. Drag-and-drop an image or attach it with @path/to/image.png.",
    };
  }

  let dir = getAttachmentsDir();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    dir = path.join(os.tmpdir(), "localcode-attachments");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const outPath = path.join(dir, `clipboard-${Date.now()}.png`);

  // Primary path: macOS AppKit NSPasteboard -> NSImage -> PNG (handles PNG, TIFF, JPEG, WebP, Finder image files)
  const jxaScript = [
    'ObjC.import("AppKit");',
    'ObjC.import("Foundation");',
    "function run(argv) {",
    "  var outPath = argv[0];",
    "  var pb = $.NSPasteboard.generalPasteboard;",
    "  var img = $.NSImage.alloc.initWithPasteboard(pb);",
    "  if (!img || img.isNil()) {",
    "    var fileUrl = pb.stringForType($.NSPasteboardTypeFileURL);",
    "    if (fileUrl && !fileUrl.isNil()) {",
    "      var url = $.NSURL.URLWithString(fileUrl);",
    "      if (url && !url.isNil()) {",
    "        img = $.NSImage.alloc.initWithContentsOfURL(url);",
    "      }",
    "    }",
    "  }",
    '  if (!img || img.isNil()) return "NO_IMAGE";',
    "  var tiff = img.TIFFRepresentation;",
    '  if (!tiff || tiff.isNil()) return "NO_IMAGE";',
    "  var rep = $.NSBitmapImageRep.imageRepWithData(tiff);",
    '  if (!rep || rep.isNil()) return "NO_IMAGE";',
    "  var png = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary);",
    '  if (!png || png.isNil()) return "NO_IMAGE";',
    "  var ok = png.writeToFileAtomically(outPath, true);",
    '  return ok ? "OK" : "WRITE_FAILED";',
    "}",
  ].join("\n");

  try {
    const result = execFileSync("osascript", ["-l", "JavaScript", "-e", jxaScript, outPath], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      timeout: 5000,
    }).trim();

    if (result === "OK" && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
      try {
        fs.chmodSync(outPath, 0o600);
      } catch {
        // Best-effort permission tightening
      }
      return { ok: true, path: outPath };
    }
  } catch {
    // Fall through to AppleScript PNGf fallback
  }

  // Fallback path: classic AppleScript «class PNGf»
  const appleScript = [
    "on run argv",
    "  set outPath to item 1 of argv",
    "  set pngData to the clipboard as «class PNGf»",
    "  set fileRef to open for access (POSIX file outPath) with write permission",
    "  try",
    "    set eof fileRef to 0",
    "    write pngData to fileRef",
    "  on error errMsg",
    "    close access fileRef",
    "    error errMsg",
    "  end try",
    "  close access fileRef",
    "end run",
  ].join("\n");

  try {
    execFileSync("osascript", ["-e", appleScript, outPath], {
      stdio: "pipe",
      timeout: 5000,
    });

    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
      try {
        fs.chmodSync(outPath, 0o600);
      } catch {
        // Best-effort permission tightening
      }
      return { ok: true, path: outPath };
    }
  } catch {
    // Fall through to cleanup and error message
  }

  try {
    if (fs.existsSync(outPath)) {
      fs.unlinkSync(outPath);
    }
  } catch {
    // Best-effort cleanup
  }

  return {
    ok: false,
    error: "No image found in clipboard. Copy a screenshot (Cmd+Ctrl+Shift+4) then press Ctrl+V or Cmd+V.",
  };
}

/**
 * Reads plain text from the macOS clipboard as a fallback when Ctrl+V is pressed
 * with text instead of an image.
 */
export function readClipboardText(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const out = execFileSync("pbpaste", [], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
      timeout: 1500,
      maxBuffer: 256 * 1024,
    });
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}
