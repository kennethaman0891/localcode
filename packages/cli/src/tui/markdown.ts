import type { CellStyle, StyledLine, StyledSpan, ThemeTokens } from "./types.js";
import { stringDisplayWidth, wrapText } from "./buffer.js";

export interface MarkdownRenderOptions {
  showThinking?: boolean;
  streaming?: boolean;
}

interface ContentSegment {
  kind: "markdown" | "thinking";
  text: string;
  unclosed?: boolean;
}

const CODE_KEYWORDS = new Set([
  "abstract",
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "def",
  "default",
  "defer",
  "del",
  "delete",
  "do",
  "elif",
  "else",
  "enum",
  "except",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "function",
  "go",
  "if",
  "impl",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "is",
  "lambda",
  "let",
  "match",
  "mod",
  "mut",
  "new",
  "nil",
  "none",
  "None",
  "not",
  "null",
  "or",
  "package",
  "pass",
  "private",
  "protected",
  "pub",
  "public",
  "raise",
  "readonly",
  "return",
  "self",
  "static",
  "struct",
  "super",
  "switch",
  "this",
  "throw",
  "trait",
  "true",
  "True",
  "False",
  "try",
  "type",
  "typeof",
  "undefined",
  "use",
  "var",
  "void",
  "where",
  "while",
  "with",
  "yield",
]);

const BUILTIN_TYPES = new Set([
  "any",
  "Array",
  "bigint",
  "boolean",
  "bool",
  "Buffer",
  "byte",
  "char",
  "Date",
  "dict",
  "Error",
  "f32",
  "f64",
  "float",
  "i32",
  "i64",
  "int",
  "list",
  "Map",
  "never",
  "number",
  "object",
  "Object",
  "Option",
  "Promise",
  "Record",
  "RegExp",
  "Result",
  "Set",
  "str",
  "string",
  "String",
  "symbol",
  "tuple",
  "u32",
  "u64",
  "unknown",
  "usize",
  "Vec",
]);

function splitThinkingSegments(content: string): ContentSegment[] {
  const segments: ContentSegment[] = [];
  const openTag = "<think>";
  const closeTag = "</think>";
  let pos = 0;

  while (pos < content.length) {
    const startIdx = content.indexOf(openTag, pos);
    if (startIdx === -1) {
      const rest = content.slice(pos);
      if (rest.length > 0) {
        segments.push({ kind: "markdown", text: rest });
      }
      break;
    }

    if (startIdx > pos) {
      segments.push({ kind: "markdown", text: content.slice(pos, startIdx) });
    }

    const bodyStart = startIdx + openTag.length;
    const endIdx = content.indexOf(closeTag, bodyStart);
    if (endIdx === -1) {
      segments.push({
        kind: "thinking",
        text: content.slice(bodyStart),
        unclosed: true,
      });
      break;
    }

    segments.push({
      kind: "thinking",
      text: content.slice(bodyStart, endIdx),
      unclosed: false,
    });
    pos = endIdx + closeTag.length;
  }

  return segments;
}

/**
 * Wraps styled spans to fit within maxWidth while preserving styles.
 * Uses wrapText for plain-text fallback and display-width accounting for styled runs.
 */
function wrapStyledSpans(spans: StyledSpan[], maxWidth: number): StyledSpan[][] {
  const limit = Math.max(1, maxWidth);
  if (spans.length === 0) return [[]];

  // Fast path: single span
  if (spans.length === 1) {
    const wrapped = wrapText(spans[0].text, limit);
    return wrapped.map((line) => (line.length > 0 ? [{ text: line, style: spans[0].style }] : []));
  }

  const lines: StyledSpan[][] = [];
  let currentLine: StyledSpan[] = [];
  let currentWidth = 0;

  const pushSpan = (text: string, style?: CellStyle): void => {
    if (text.length === 0) return;
    const last = currentLine[currentLine.length - 1];
    if (last && sameStyle(last.style, style)) {
      last.text += text;
    } else {
      currentLine.push({ text, style });
    }
    currentWidth += stringDisplayWidth(text);
  };

  const flushLine = (): void => {
    lines.push(currentLine);
    currentLine = [];
    currentWidth = 0;
  };

  for (const span of spans) {
    // Split into whitespace and non-whitespace tokens so words wrap cleanly
    const tokens = span.text.match(/\s+|\S+/g) ?? [];
    for (const token of tokens) {
      const isSpace = /^\s+$/.test(token);
      const tokenWidth = stringDisplayWidth(token);

      if (currentWidth === 0 && isSpace && lines.length > 0) {
        // Trim leading whitespace on wrapped continuation lines
        continue;
      }

      if (currentWidth + tokenWidth <= limit) {
        pushSpan(token, span.style);
        continue;
      }

      if (!isSpace && tokenWidth <= limit) {
        if (currentWidth > 0) {
          flushLine();
        }
        pushSpan(token, span.style);
        continue;
      }

      // Token is wider than remaining space (or wider than full line) -> break via wrapText
      if (isSpace) {
        flushLine();
        continue;
      }

      if (currentWidth > 0) {
        flushLine();
      }
      const chunks = wrapText(token, limit);
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) flushLine();
        pushSpan(chunks[i], span.style);
      }
    }
  }

  if (currentLine.length > 0 || lines.length === 0) {
    lines.push(currentLine);
  }

  return lines;
}

function sameStyle(a?: CellStyle, b?: CellStyle): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.fg === b.fg &&
    a.bg === b.bg &&
    a.bold === b.bold &&
    a.dim === b.dim &&
    a.italic === b.italic &&
    a.underline === b.underline &&
    a.inverse === b.inverse
  );
}

/**
 * Parses inline markdown: `code`, **bold**, *italic*, [label](url).
 */
function parseInlineSpans(text: string, theme: ThemeTokens, baseStyle: CellStyle): StyledSpan[] {
  const spans: StyledSpan[] = [];
  let i = 0;

  const pushText = (chunk: string, style: CellStyle): void => {
    if (!chunk) return;
    const last = spans[spans.length - 1];
    if (last && sameStyle(last.style, style)) {
      last.text += chunk;
    } else {
      spans.push({ text: chunk, style });
    }
  };

  while (i < text.length) {
    // Inline code: `...`
    if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end !== -1 && end > i + 1) {
        const codeText = text.slice(i + 1, end);
        pushText(` ${codeText} `, {
          fg: theme.markdownCode,
          bg: theme.backgroundElement,
        });
        i = end + 1;
        continue;
      }
    }

    // Bold: **...**
    if (text[i] === "*" && text[i + 1] === "*") {
      const end = text.indexOf("**", i + 2);
      if (end !== -1 && end > i + 2) {
        const inner = text.slice(i + 2, end);
        const nested = parseInlineSpans(inner, theme, { ...baseStyle, bold: true });
        for (const s of nested) pushText(s.text, s.style ?? baseStyle);
        i = end + 2;
        continue;
      }
    }

    // Bold: __...__
    if (text[i] === "_" && text[i + 1] === "_") {
      const end = text.indexOf("__", i + 2);
      if (end !== -1 && end > i + 2) {
        const inner = text.slice(i + 2, end);
        const nested = parseInlineSpans(inner, theme, { ...baseStyle, bold: true });
        for (const s of nested) pushText(s.text, s.style ?? baseStyle);
        i = end + 2;
        continue;
      }
    }

    // Italic: *...*
    if (text[i] === "*" && text[i + 1] !== "*") {
      const end = text.indexOf("*", i + 1);
      if (end !== -1 && end > i + 1 && text[i + 1] !== " ") {
        const inner = text.slice(i + 1, end);
        const nested = parseInlineSpans(inner, theme, { ...baseStyle, italic: true });
        for (const s of nested) pushText(s.text, s.style ?? baseStyle);
        i = end + 1;
        continue;
      }
    }

    // Markdown link: [label](url)
    if (text[i] === "[") {
      const closeBracket = text.indexOf("]", i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = text.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          const label = text.slice(i + 1, closeBracket);
          const url = text.slice(closeBracket + 2, closeParen);
          pushText(label, { ...baseStyle, fg: theme.info, underline: true });
          if (url && url !== label) {
            pushText(` (${url})`, { ...baseStyle, fg: theme.textMuted });
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Plain character
    pushText(text[i], baseStyle);
    i++;
  }

  return spans;
}

/**
 * Lightweight syntax highlighter for fenced code blocks.
 */
function highlightCodeLine(line: string, lang: string, theme: ThemeTokens): StyledSpan[] {
  const spans: StyledSpan[] = [];
  const bg = theme.backgroundPanel;
  const normLang = lang.toLowerCase();
  const hashCommentLang =
    normLang === "py" ||
    normLang === "python" ||
    normLang === "sh" ||
    normLang === "bash" ||
    normLang === "zsh" ||
    normLang === "shell" ||
    normLang === "yaml" ||
    normLang === "yml" ||
    normLang === "toml" ||
    normLang === "ruby" ||
    normLang === "rb";

  const push = (text: string, fg: ThemeTokens[keyof ThemeTokens], extra?: Partial<CellStyle>): void => {
    if (!text) return;
    const style: CellStyle = { fg: fg as string, bg, ...extra };
    const last = spans[spans.length - 1];
    if (last && sameStyle(last.style, style)) {
      last.text += text;
    } else {
      spans.push({ text, style });
    }
  };

  let i = 0;
  while (i < line.length) {
    const ch = line[i];

    // Single-line comments: // or #
    if ((ch === "/" && line[i + 1] === "/") || (hashCommentLang && ch === "#")) {
      push(line.slice(i), theme.syntaxComment, { italic: true });
      break;
    }

    // Inline block comment /* ... */
    if (ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end !== -1) {
        push(line.slice(i, end + 2), theme.syntaxComment, { italic: true });
        i = end + 2;
        continue;
      }
      push(line.slice(i), theme.syntaxComment, { italic: true });
      break;
    }

    // Strings: "...", '...', `...`
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\" && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      push(line.slice(i, j), theme.syntaxString);
      i = j;
      continue;
    }

    // Numbers (hex, float, int)
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      const match = line.slice(i).match(/^(?:0x[0-9a-fA-F_]+|[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?)/);
      if (match) {
        push(match[0], theme.syntaxNumber);
        i += match[0].length;
        continue;
      }
    }

    // Identifiers, keywords, types
    if (/[A-Za-z_$]/.test(ch)) {
      const match = line.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      if (match) {
        const word = match[0];
        if (CODE_KEYWORDS.has(word)) {
          push(word, theme.syntaxKeyword);
        } else if (BUILTIN_TYPES.has(word) || /^[A-Z][A-Za-z0-9_]*$/.test(word)) {
          push(word, theme.syntaxType);
        } else {
          push(word, theme.text);
        }
        i += word.length;
        continue;
      }
    }

    push(ch, theme.text);
    i++;
  }

  return spans;
}

function renderThinkingSegment(
  segment: ContentSegment,
  width: number,
  theme: ThemeTokens,
  opts: MarkdownRenderOptions
): StyledLine[] {
  const showThinking = opts.showThinking ?? true;
  const isStreamingUnclosed = Boolean(segment.unclosed && opts.streaming);

  if (!showThinking) {
    const label = isStreamingUnclosed
      ? "▸ Thinking… (ctrl+t to show)"
      : "▸ Thinking hidden (ctrl+t to show)";
    return [
      {
        spans: [{ text: label, style: { fg: theme.textMuted, italic: true } }],
        bg: theme.background,
      },
    ];
  }

  const out: StyledLine[] = [];
  out.push({
    spans: [
      { text: "│ ", style: { fg: theme.borderSubtle } },
      {
        text: isStreamingUnclosed ? "Thinking…" : "Thinking",
        style: { fg: theme.textMuted, italic: true, bold: true },
      },
      {
        text: "  (ctrl+t to hide)",
        style: { fg: theme.textMuted },
      },
    ],
    bg: theme.background,
  });

  const body = segment.text.replace(/^\n+/, "").replace(/\n+$/, "");
  const innerWidth = Math.max(4, width - 2);
  if (body.length > 0) {
    for (const rawLine of body.split("\n")) {
      const wrapped = wrapText(rawLine, innerWidth);
      for (const line of wrapped) {
        out.push({
          spans: [
            { text: "│ ", style: { fg: theme.borderSubtle } },
            { text: line, style: { fg: theme.textMuted, italic: true } },
          ],
          bg: theme.background,
        });
      }
    }
  }

  return out;
}

function renderMarkdownSegment(
  text: string,
  width: number,
  theme: ThemeTokens,
  streaming: boolean
): StyledLine[] {
  const out: StyledLine[] = [];
  const rawLines = text.split("\n");
  let inCodeFence = false;
  let codeLang = "";
  let codeBuffer: string[] = [];

  const flushCodeBlock = (unclosed: boolean): void => {
    const headerLabel = codeLang ? codeLang : "code";
    const suffix = unclosed && streaming ? " …" : "";
    out.push({
      spans: [
        { text: "  ", style: { bg: theme.backgroundPanel } },
        {
          text: `${headerLabel}${suffix}`,
          style: { fg: theme.textMuted, bg: theme.backgroundPanel, dim: true },
        },
      ],
      bg: theme.backgroundPanel,
    });

    const codeWidth = Math.max(4, width - 2);
    for (const codeLine of codeBuffer) {
      if (codeLine.length === 0) {
        out.push({
          spans: [{ text: "  ", style: { bg: theme.backgroundPanel } }],
          bg: theme.backgroundPanel,
        });
        continue;
      }
      const highlighted = highlightCodeLine(codeLine, codeLang, theme);
      const wrapped = wrapStyledSpans(highlighted, codeWidth);
      for (const spans of wrapped) {
        out.push({
          spans: [{ text: "  ", style: { bg: theme.backgroundPanel } }, ...spans],
          bg: theme.backgroundPanel,
        });
      }
    }

    codeBuffer = [];
    codeLang = "";
  };

  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx];

    // Fenced code block delimiter
    const fenceMatch = line.match(/^\s*```([A-Za-z0-9_+#.-]*)\s*$/);
    if (fenceMatch) {
      if (!inCodeFence) {
        inCodeFence = true;
        codeLang = fenceMatch[1] ?? "";
        codeBuffer = [];
      } else {
        inCodeFence = false;
        flushCodeBlock(false);
      }
      continue;
    }

    if (inCodeFence) {
      codeBuffer.push(line);
      continue;
    }

    // Blank line (collapse consecutive blank lines)
    if (line.trim().length === 0) {
      const prev = out[out.length - 1];
      if (prev && prev.spans.length > 0) {
        out.push({ spans: [], bg: theme.background });
      }
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push({
        spans: [
          {
            text: "─".repeat(Math.max(4, Math.min(width, 64))),
            style: { fg: theme.borderSubtle },
          },
        ],
        bg: theme.background,
      });
      continue;
    }

    // Headings (#, ##, ###, ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      const baseStyle: CellStyle = {
        fg: theme.markdownHeading,
        bold: true,
      };
      const prefix = level === 1 ? "" : level === 2 ? "" : "▸ ";
      const prefixWidth = stringDisplayWidth(prefix);
      const inlineSpans = parseInlineSpans(headingText, theme, baseStyle);
      const wrapped = wrapStyledSpans(inlineSpans, Math.max(4, width - prefixWidth));
      for (let i = 0; i < wrapped.length; i++) {
        const lineSpans: StyledSpan[] = [];
        if (prefix) {
          lineSpans.push({
            text: i === 0 ? prefix : " ".repeat(prefixWidth),
            style: { fg: theme.textMuted },
          });
        }
        lineSpans.push(...wrapped[i]);
        out.push({ spans: lineSpans, bg: theme.background });
      }
      continue;
    }

    // Blockquote (> ...)
    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      const quoteText = quoteMatch[1];
      const baseStyle: CellStyle = { fg: theme.textMuted, italic: true };
      const inlineSpans = parseInlineSpans(quoteText, theme, baseStyle);
      const wrapped = wrapStyledSpans(inlineSpans, Math.max(4, width - 2));
      for (const spans of wrapped) {
        out.push({
          spans: [{ text: "│ ", style: { fg: theme.border } }, ...spans],
          bg: theme.background,
        });
      }
      continue;
    }

    // Unordered list (- , * , + )
    const bulletMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (bulletMatch) {
      const indentSpaces = Math.min(bulletMatch[1].length, 8);
      const indent = " ".repeat(indentSpaces);
      const bullet = indentSpaces >= 2 ? "◦ " : "• ";
      const itemText = bulletMatch[2];
      const prefixWidth = indentSpaces + 2;
      const inlineSpans = parseInlineSpans(itemText, theme, { fg: theme.text });
      const wrapped = wrapStyledSpans(inlineSpans, Math.max(4, width - prefixWidth));
      for (let i = 0; i < wrapped.length; i++) {
        const prefixSpans: StyledSpan[] =
          i === 0
            ? [
                { text: indent, style: { fg: theme.text } },
                { text: bullet, style: { fg: theme.accent } },
              ]
            : [{ text: " ".repeat(prefixWidth), style: { fg: theme.text } }];
        out.push({
          spans: [...prefixSpans, ...wrapped[i]],
          bg: theme.background,
        });
      }
      continue;
    }

    // Ordered list (1. , 2) )
    const orderedMatch = line.match(/^(\s*)(\d+[.)])\s+(.*)$/);
    if (orderedMatch) {
      const indentSpaces = Math.min(orderedMatch[1].length, 8);
      const indent = " ".repeat(indentSpaces);
      const numMarker = `${orderedMatch[2]} `;
      const itemText = orderedMatch[3];
      const prefixWidth = indentSpaces + stringDisplayWidth(numMarker);
      const inlineSpans = parseInlineSpans(itemText, theme, { fg: theme.text });
      const wrapped = wrapStyledSpans(inlineSpans, Math.max(4, width - prefixWidth));
      for (let i = 0; i < wrapped.length; i++) {
        const prefixSpans: StyledSpan[] =
          i === 0
            ? [
                { text: indent, style: { fg: theme.text } },
                { text: numMarker, style: { fg: theme.accent } },
              ]
            : [{ text: " ".repeat(prefixWidth), style: { fg: theme.text } }];
        out.push({
          spans: [...prefixSpans, ...wrapped[i]],
          bg: theme.background,
        });
      }
      continue;
    }

    // Regular paragraph line
    const inlineSpans = parseInlineSpans(line, theme, { fg: theme.text });
    const wrapped = wrapStyledSpans(inlineSpans, width);
    for (const spans of wrapped) {
      out.push({ spans, bg: theme.background });
    }
  }

  // Handle unclosed fenced code block (common during streaming)
  if (inCodeFence) {
    flushCodeBlock(true);
  }

  // Trim leading/trailing empty lines
  while (out.length > 0 && out[0].spans.length === 0) out.shift();
  while (out.length > 0 && out[out.length - 1].spans.length === 0) out.pop();

  return out;
}

export function renderMarkdownToLines(
  content: string,
  width: number,
  theme: ThemeTokens,
  opts?: MarkdownRenderOptions
): StyledLine[] {
  const safeWidth = Math.max(8, width);
  const normalized = content.replace(/\r\n/g, "\n");
  if (normalized.trim().length === 0) return [];

  const options: MarkdownRenderOptions = {
    showThinking: opts?.showThinking ?? true,
    streaming: opts?.streaming ?? false,
  };

  const segments = splitThinkingSegments(normalized);
  const lines: StyledLine[] = [];

  for (const segment of segments) {
    const rendered =
      segment.kind === "thinking"
        ? renderThinkingSegment(segment, safeWidth, theme, options)
        : renderMarkdownSegment(segment.text, safeWidth, theme, Boolean(options.streaming));

    if (rendered.length === 0) continue;
    if (lines.length > 0) {
      lines.push({ spans: [], bg: theme.background });
    }
    lines.push(...rendered);
  }

  return lines;
}
