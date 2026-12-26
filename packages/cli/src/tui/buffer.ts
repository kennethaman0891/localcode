import { hexToRgb, rgbTo256 } from "./theme.js";
import type { CellStyle, ColorValue, Rect, StyledSpan } from "./types.js";

const FLAG_BOLD = 1 << 0;
const FLAG_DIM = 1 << 1;
const FLAG_ITALIC = 1 << 2;
const FLAG_UNDERLINE = 1 << 3;
const FLAG_INVERSE = 1 << 4;

interface Cell {
  char: string;
  fg: ColorValue;
  bg: ColorValue;
  flags: number;
  continuation: boolean;
}

function isZeroWidthCodePoint(cp: number): boolean {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return true;
  if (
    (cp >= 0x0300 && cp <= 0x036f) || // Combining Diacritical Marks
    (cp >= 0x1ab0 && cp <= 0x1aff) || // Combining Diacritical Marks Extended
    (cp >= 0x1dc0 && cp <= 0x1dff) || // Combining Diacritical Marks Supplement
    (cp >= 0x200b && cp <= 0x200f) || // Zero-width spaces / joiners / marks
    (cp >= 0x202a && cp <= 0x202e) || // Bidi controls
    (cp >= 0x2060 && cp <= 0x206f) || // Word joiner / invisible operators
    (cp >= 0x20d0 && cp <= 0x20ff) || // Combining Diacritical Marks for Symbols
    (cp >= 0xfe00 && cp <= 0xfe0f) || // Variation Selectors
    (cp >= 0xfe20 && cp <= 0xfe2f) || // Combining Half Marks
    cp === 0xfeff || // BOM
    (cp >= 0xe0100 && cp <= 0xe01ef) // Variation Selectors Supplement
  ) {
    return true;
  }
  return false;
}

function isWideCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x231a ||
    cp === 0x231b ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    (cp >= 0x23f8 && cp <= 0x23fa) ||
    cp === 0x25fd ||
    cp === 0x25fe ||
    cp === 0x2614 ||
    cp === 0x2615 ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a1 ||
    cp === 0x26aa ||
    cp === 0x26ab ||
    cp === 0x26bd ||
    cp === 0x26be ||
    cp === 0x26c4 ||
    cp === 0x26c5 ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    cp === 0x26f2 ||
    cp === 0x26f3 ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    cp === 0x270a ||
    cp === 0x270b ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    cp === 0x2b1b ||
    cp === 0x2b1c ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

export function charDisplayWidth(ch: string): number {
  if (!ch) return 0;
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  if (isZeroWidthCodePoint(cp)) return 0;
  if (isWideCodePoint(cp)) return 2;
  return 1;
}

export function stringDisplayWidth(str: string): number {
  let width = 0;
  for (const ch of str) {
    width += charDisplayWidth(ch);
  }
  return width;
}

export function truncateDisplay(
  str: string,
  maxWidth: number,
  ellipsis = "…"
): string {
  if (maxWidth <= 0) return "";
  if (stringDisplayWidth(str) <= maxWidth) return str;

  const ellipsisWidth = stringDisplayWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    let out = "";
    let w = 0;
    for (const ch of ellipsis) {
      const cw = charDisplayWidth(ch);
      if (w + cw > maxWidth) break;
      out += ch;
      w += cw;
    }
    return out;
  }

  const budget = maxWidth - ellipsisWidth;
  let out = "";
  let w = 0;
  for (const ch of str) {
    const cw = charDisplayWidth(ch);
    if (w + cw > budget) break;
    out += ch;
    w += cw;
  }
  return out + ellipsis;
}

function hardBreakToken(token: string, maxWidth: number): string[] {
  const parts: string[] = [];
  let current = "";
  let currentW = 0;
  for (const ch of token) {
    const cw = charDisplayWidth(ch);
    if (cw === 0) {
      current += ch;
      continue;
    }
    if (currentW + cw > maxWidth && current.length > 0) {
      parts.push(current);
      current = ch;
      currentW = cw;
    } else {
      current += ch;
      currentW += cw;
    }
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts.length > 0 ? parts : [""];
}

export function wrapText(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [""];
  const paragraphs = text.replace(/\r\n/g, "\n").split("\n");
  const lines: string[] = [];

  for (const paragraph of paragraphs) {
    if (paragraph.length === 0) {
      lines.push("");
      continue;
    }

    // Split into alternating non-whitespace and whitespace tokens
    const tokens = paragraph.match(/\S+|\s+/g) ?? [];
    let line = "";
    let lineWidth = 0;

    for (const token of tokens) {
      const isSpace = /^\s+$/.test(token);
      const tokenWidth = stringDisplayWidth(token);

      if (isSpace) {
        if (lineWidth === 0) {
          // Preserve leading spaces up to maxWidth
          if (tokenWidth <= maxWidth) {
            line += token;
            lineWidth += tokenWidth;
          } else {
            const clipped = truncateDisplay(token, maxWidth, "");
            line += clipped;
            lineWidth += stringDisplayWidth(clipped);
          }
        } else if (lineWidth + tokenWidth <= maxWidth) {
          line += token;
          lineWidth += tokenWidth;
        } else {
          // Trailing whitespace wraps to next line (drop trailing space)
          lines.push(line.trimEnd());
          line = "";
          lineWidth = 0;
        }
        continue;
      }

      if (lineWidth + tokenWidth <= maxWidth) {
        line += token;
        lineWidth += tokenWidth;
      } else if (tokenWidth <= maxWidth) {
        if (line.length > 0) {
          lines.push(line.trimEnd());
        }
        line = token;
        lineWidth = tokenWidth;
      } else {
        // Token itself is wider than maxWidth: flush current line if non-empty, then hard-break
        if (line.trim().length > 0) {
          lines.push(line.trimEnd());
          line = "";
          lineWidth = 0;
        }
        const chunks = hardBreakToken(token, maxWidth);
        for (let i = 0; i < chunks.length - 1; i++) {
          lines.push(chunks[i]);
        }
        const last = chunks[chunks.length - 1];
        line = last;
        lineWidth = stringDisplayWidth(last);
      }
    }

    if (line.length > 0 || tokens.length === 0) {
      lines.push(line);
    }
  }

  return lines.length > 0 ? lines : [""];
}

function styleToFlags(style?: CellStyle): number {
  if (!style) return 0;
  let flags = 0;
  if (style.bold) flags |= FLAG_BOLD;
  if (style.dim) flags |= FLAG_DIM;
  if (style.italic) flags |= FLAG_ITALIC;
  if (style.underline) flags |= FLAG_UNDERLINE;
  if (style.inverse) flags |= FLAG_INVERSE;
  return flags;
}

const fgTruecolorCache = new Map<string, string>();
const bgTruecolorCache = new Map<string, string>();
const fg256Cache = new Map<string, string>();
const bg256Cache = new Map<string, string>();

function colorToSgrParam(
  color: ColorValue,
  isBg: boolean,
  cap: "none" | "256" | "truecolor"
): string | null {
  if (cap === "none" || color === "none" || !color) return null;

  const cache =
    cap === "truecolor"
      ? isBg
        ? bgTruecolorCache
        : fgTruecolorCache
      : isBg
        ? bg256Cache
        : fg256Cache;

  const cached = cache.get(color);
  if (cached !== undefined) return cached;

  const rgb = hexToRgb(color);
  if (!rgb) return null;
  const [r, g, b] = rgb;
  const prefix = isBg ? "48" : "38";
  const result =
    cap === "truecolor"
      ? `${prefix};2;${r};${g};${b}`
      : `${prefix};5;${rgbTo256(r, g, b)}`;
  cache.set(color, result);
  return result;
}

function buildSgrSequence(
  fg: ColorValue,
  bg: ColorValue,
  flags: number,
  cap: "none" | "256" | "truecolor"
): string {
  const params: string[] = ["0"];
  if (flags & FLAG_BOLD) params.push("1");
  if (flags & FLAG_DIM) params.push("2");
  if (flags & FLAG_ITALIC) params.push("3");
  if (flags & FLAG_UNDERLINE) params.push("4");
  if (flags & FLAG_INVERSE) params.push("7");

  const fgParam = colorToSgrParam(fg, false, cap);
  if (fgParam) params.push(fgParam);

  const bgParam = colorToSgrParam(bg, true, cap);
  if (bgParam) params.push(bgParam);

  return `\x1b[${params.join(";")}m`;
}

export class ScreenBuffer {
  readonly width: number;
  readonly height: number;
  private defaultBg: ColorValue;
  private defaultFg: ColorValue;
  private cells: Cell[];

  constructor(
    width: number,
    height: number,
    defaultBg: ColorValue = "none",
    defaultFg: ColorValue = "none"
  ) {
    this.width = Math.max(0, Math.floor(width));
    this.height = Math.max(0, Math.floor(height));
    this.defaultBg = defaultBg;
    this.defaultFg = defaultFg;
    const total = this.width * this.height;
    this.cells = new Array<Cell>(total);
    for (let i = 0; i < total; i++) {
      this.cells[i] = {
        char: " ",
        fg: defaultFg,
        bg: defaultBg,
        flags: 0,
        continuation: false,
      };
    }
  }

  clear(bg?: ColorValue, fg?: ColorValue): void {
    const fillBg = bg ?? this.defaultBg;
    const fillFg = fg ?? this.defaultFg;
    const total = this.cells.length;
    for (let i = 0; i < total; i++) {
      const cell = this.cells[i];
      cell.char = " ";
      cell.fg = fillFg;
      cell.bg = fillBg;
      cell.flags = 0;
      cell.continuation = false;
    }
  }

  setCell(x: number, y: number, char: string, style?: CellStyle): void {
    if (x < 0 || x >= this.width || y < 0 || y >= this.height) return;
    const idx = y * this.width + x;
    const cell = this.cells[idx];

    const fg = style?.fg ?? this.defaultFg;
    const bg = style?.bg ?? this.defaultBg;
    const flags = styleToFlags(style);

    // If overwriting the second half of an existing wide char, clear its lead cell
    if (cell.continuation && x > 0) {
      const prevCell = this.cells[idx - 1];
      prevCell.char = " ";
      prevCell.continuation = false;
    }

    // If overwriting the lead cell of an existing wide char, clear its trailing continuation
    if (x + 1 < this.width && this.cells[idx + 1].continuation) {
      const nextCell = this.cells[idx + 1];
      nextCell.char = " ";
      nextCell.continuation = false;
    }

    const w = charDisplayWidth(char);
    if (w === 0) {
      return;
    }

    if (w === 2) {
      if (x + 1 >= this.width) {
        // Wide char cannot fit at rightmost column
        cell.char = " ";
        cell.fg = fg;
        cell.bg = bg;
        cell.flags = flags;
        cell.continuation = false;
        return;
      }

      // If x+1 was itself the lead of a wide char, clear x+2
      if (x + 2 < this.width && this.cells[idx + 2].continuation) {
        const afterNext = this.cells[idx + 2];
        afterNext.char = " ";
        afterNext.continuation = false;
      }

      cell.char = char;
      cell.fg = fg;
      cell.bg = bg;
      cell.flags = flags;
      cell.continuation = false;

      const cont = this.cells[idx + 1];
      cont.char = "";
      cont.fg = fg;
      cont.bg = bg;
      cont.flags = flags;
      cont.continuation = true;
      return;
    }

    cell.char = char;
    cell.fg = fg;
    cell.bg = bg;
    cell.flags = flags;
    cell.continuation = false;
  }

  fillRect(
    rect: Rect,
    bg?: ColorValue,
    char = " ",
    style?: CellStyle
  ): void {
    const startX = Math.max(0, rect.x);
    const startY = Math.max(0, rect.y);
    const endX = Math.min(this.width, rect.x + rect.width);
    const endY = Math.min(this.height, rect.y + rect.height);
    if (startX >= endX || startY >= endY) return;

    const mergedStyle: CellStyle = {
      ...style,
      bg: bg ?? style?.bg ?? this.defaultBg,
    };

    for (let y = startY; y < endY; y++) {
      for (let x = startX; x < endX; x++) {
        this.setCell(x, y, char, mergedStyle);
      }
    }
  }

  writeText(
    x: number,
    y: number,
    text: string,
    style?: CellStyle,
    maxWidth?: number
  ): number {
    if (y < 0 || y >= this.height || x >= this.width) return 0;
    const avail = this.width - Math.max(0, x);
    const limit =
      maxWidth !== undefined ? Math.min(avail, Math.max(0, maxWidth)) : avail;
    if (limit <= 0) return 0;

    let col = 0;
    for (const ch of text) {
      const cw = charDisplayWidth(ch);
      if (cw === 0) continue;
      if (col + cw > limit) break;
      const targetX = x + col;
      if (targetX >= 0 && targetX < this.width) {
        this.setCell(targetX, y, ch, style);
      }
      col += cw;
    }
    return col;
  }

  writeSpans(
    x: number,
    y: number,
    spans: StyledSpan[],
    maxWidth?: number,
    fallbackBg?: ColorValue
  ): number {
    if (y < 0 || y >= this.height || x >= this.width) return 0;
    const avail = this.width - Math.max(0, x);
    const limit =
      maxWidth !== undefined ? Math.min(avail, Math.max(0, maxWidth)) : avail;
    if (limit <= 0) return 0;

    let written = 0;
    for (const span of spans) {
      if (written >= limit) break;
      const remaining = limit - written;
      const style: CellStyle | undefined =
        fallbackBg !== undefined && span.style?.bg === undefined
          ? { ...span.style, bg: fallbackBg }
          : span.style;
      const delta = this.writeText(
        x + written,
        y,
        span.text,
        style,
        remaining
      );
      written += delta;
    }
    return written;
  }

  drawSplitBorderLeft(
    rect: Rect,
    color: ColorValue,
    bg?: ColorValue,
    bottomCap = true
  ): void {
    if (rect.height <= 0 || rect.width <= 0) return;
    const style: CellStyle = { fg: color, bg: bg ?? this.defaultBg };
    for (let row = 0; row < rect.height; row++) {
      const isLast = row === rect.height - 1;
      const ch = bottomCap && rect.height >= 2 && isLast ? "╹" : "┃";
      this.setCell(rect.x, rect.y + row, ch, style);
    }
  }

  drawHLine(
    x: number,
    y: number,
    length: number,
    color: ColorValue,
    bg?: ColorValue,
    ch = "─"
  ): void {
    if (length <= 0 || y < 0 || y >= this.height) return;
    const style: CellStyle = { fg: color, bg: bg ?? this.defaultBg };
    const end = Math.min(this.width, x + length);
    for (let cx = Math.max(0, x); cx < end; cx++) {
      this.setCell(cx, y, ch, style);
    }
  }

  drawVLine(
    x: number,
    y: number,
    length: number,
    color: ColorValue,
    bg?: ColorValue,
    ch = "│"
  ): void {
    if (length <= 0 || x < 0 || x >= this.width) return;
    const style: CellStyle = { fg: color, bg: bg ?? this.defaultBg };
    const end = Math.min(this.height, y + length);
    for (let cy = Math.max(0, y); cy < end; cy++) {
      this.setCell(x, cy, ch, style);
    }
  }

  drawBox(
    rect: Rect,
    borderColor: ColorValue,
    bg?: ColorValue,
    title?: string,
    titleRight?: string,
    titleColor?: ColorValue
  ): void {
    if (rect.width < 2 || rect.height < 2) return;
    const fillBg = bg ?? this.defaultBg;
    this.fillRect(rect, fillBg);

    const borderStyle: CellStyle = { fg: borderColor, bg: fillBg };
    const x1 = rect.x;
    const y1 = rect.y;
    const x2 = rect.x + rect.width - 1;
    const y2 = rect.y + rect.height - 1;

    this.setCell(x1, y1, "╭", borderStyle);
    this.setCell(x2, y1, "╮", borderStyle);
    this.setCell(x1, y2, "╰", borderStyle);
    this.setCell(x2, y2, "╯", borderStyle);

    if (rect.width > 2) {
      this.drawHLine(x1 + 1, y1, rect.width - 2, borderColor, fillBg, "─");
      this.drawHLine(x1 + 1, y2, rect.width - 2, borderColor, fillBg, "─");
    }

    if (rect.height > 2) {
      this.drawVLine(x1, y1 + 1, rect.height - 2, borderColor, fillBg, "│");
      this.drawVLine(x2, y1 + 1, rect.height - 2, borderColor, fillBg, "│");
    }

    const innerWidth = rect.width - 4;
    if (innerWidth > 0) {
      let leftEnd = x1 + 2;
      if (title) {
        const label = ` ${truncateDisplay(title, Math.max(1, innerWidth - 2))} `;
        const tStyle: CellStyle = {
          fg: titleColor ?? borderColor,
          bg: fillBg,
          bold: true,
        };
        const written = this.writeText(x1 + 2, y1, label, tStyle, innerWidth);
        leftEnd = x1 + 2 + written;
      }

      if (titleRight) {
        const rightBudget = x2 - 1 - leftEnd;
        if (rightBudget >= 3) {
          const rightLabel = ` ${truncateDisplay(titleRight, rightBudget - 2)} `;
          const rightW = stringDisplayWidth(rightLabel);
          const rightX = x2 - 1 - rightW;
          if (rightX >= leftEnd) {
            this.writeText(
              rightX,
              y1,
              rightLabel,
              { fg: borderColor, bg: fillBg },
              rightW
            );
          }
        }
      }
    }
  }

  diffToAnsi(
    prev: ScreenBuffer | null,
    colorCap: "none" | "256" | "truecolor" = "truecolor",
    cursorPos?: { x: number; y: number } | null
  ): string {
    const fullRedraw =
      prev === null ||
      prev.width !== this.width ||
      prev.height !== this.height;

    const chunks: string[] = ["\x1b[?2026h\x1b[?25l"];

    let curX = -1;
    let curY = -1;
    let activeFg: ColorValue | null = null;
    let activeBg: ColorValue | null = null;
    let activeFlags = -1;

    for (let y = 0; y < this.height; y++) {
      const rowOffset = y * this.width;
      for (let x = 0; x < this.width; x++) {
        const idx = rowOffset + x;
        const cell = this.cells[idx];

        if (cell.continuation) {
          continue;
        }

        if (!fullRedraw && prev) {
          const prevCell = prev.cells[idx];
          if (
            prevCell.char === cell.char &&
            prevCell.fg === cell.fg &&
            prevCell.bg === cell.bg &&
            prevCell.flags === cell.flags &&
            prevCell.continuation === cell.continuation
          ) {
            continue;
          }
        }

        if (curY !== y || curX !== x) {
          chunks.push(`\x1b[${y + 1};${x + 1}H`);
          curX = x;
          curY = y;
        }

        if (
          activeFg !== cell.fg ||
          activeBg !== cell.bg ||
          activeFlags !== cell.flags
        ) {
          chunks.push(buildSgrSequence(cell.fg, cell.bg, cell.flags, colorCap));
          activeFg = cell.fg;
          activeBg = cell.bg;
          activeFlags = cell.flags;
        }

        chunks.push(cell.char);
        const isWide =
          x + 1 < this.width && this.cells[idx + 1].continuation;
        curX += isWide ? 2 : 1;
      }
    }

    chunks.push("\x1b[0m");

    if (
      cursorPos &&
      cursorPos.x >= 0 &&
      cursorPos.x < this.width &&
      cursorPos.y >= 0 &&
      cursorPos.y < this.height
    ) {
      chunks.push(`\x1b[${cursorPos.y + 1};${cursorPos.x + 1}H\x1b[?25h`);
    } else {
      chunks.push("\x1b[?25l");
    }

    chunks.push("\x1b[?2026l");
    return chunks.join("");
  }

  clone(): ScreenBuffer {
    const copy = new ScreenBuffer(
      this.width,
      this.height,
      this.defaultBg,
      this.defaultFg
    );
    for (let i = 0; i < this.cells.length; i++) {
      const src = this.cells[i];
      const dst = copy.cells[i];
      dst.char = src.char;
      dst.fg = src.fg;
      dst.bg = src.bg;
      dst.flags = src.flags;
      dst.continuation = src.continuation;
    }
    return copy;
  }

  toPlainLines(): string[] {
    const lines: string[] = [];
    for (let y = 0; y < this.height; y++) {
      const rowOffset = y * this.width;
      let line = "";
      for (let x = 0; x < this.width; x++) {
        const cell = this.cells[rowOffset + x];
        if (!cell.continuation) {
          line += cell.char;
        }
      }
      lines.push(line);
    }
    return lines;
  }
}
