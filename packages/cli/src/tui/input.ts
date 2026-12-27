import { StringDecoder } from "node:string_decoder";
import type { InputEvent, KeyEvent, KeyName, MouseEvent } from "./types.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MAX_PENDING_ESC_LEN = 64;

function makeKey(
  name: KeyName,
  raw: string,
  opts?: { char?: string; ctrl?: boolean; alt?: boolean; shift?: boolean }
): KeyEvent {
  return {
    type: "key",
    name,
    char: opts?.char,
    ctrl: opts?.ctrl ?? false,
    alt: opts?.alt ?? false,
    shift: opts?.shift ?? false,
    raw,
  };
}

function decodeCsiModifiers(modCode: number): {
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
} {
  const bits = Math.max(0, modCode - 1);
  return {
    shift: (bits & 1) !== 0,
    alt: (bits & 2) !== 0,
    ctrl: (bits & 4) !== 0,
  };
}

function parseSgrMouse(body: string, finalChar: string): MouseEvent | null {
  const parts = body.slice(1).split(";");
  if (parts.length !== 3) return null;
  const btn = Number.parseInt(parts[0], 10);
  const x = Number.parseInt(parts[1], 10);
  const y = Number.parseInt(parts[2], 10);
  if (Number.isNaN(btn) || Number.isNaN(x) || Number.isNaN(y)) return null;

  const shift = (btn & 4) !== 0;
  const alt = (btn & 8) !== 0;
  const ctrl = (btn & 16) !== 0;
  const isMove = (btn & 32) !== 0;
  const isWheel = (btn & 64) !== 0;

  let action: MouseEvent["action"];
  let button: number;

  if (isWheel) {
    const down = (btn & 1) !== 0;
    action = down ? "wheel_down" : "wheel_up";
    button = down ? 65 : 64;
  } else if (isMove) {
    action = "move";
    button = btn & 3;
  } else if (finalChar === "M") {
    action = "press";
    button = btn & 3;
  } else {
    action = "release";
    button = btn & 3;
  }

  return {
    type: "mouse",
    action,
    button,
    x: Math.max(0, x - 1),
    y: Math.max(0, y - 1),
    shift,
    ctrl,
    alt,
  };
}

function parseCsiKey(body: string, finalChar: string, raw: string): KeyEvent | null {
  // Shift+Tab
  if (finalChar === "Z" && body === "") {
    return makeKey("tab", raw, { shift: true });
  }

  // Kitty / CSI-u protocol: \x1b[<codepoint>;<mod>u or \x1b[<codepoint>u
  if (finalChar === "u") {
    const parts = body.split(";");
    const cp = Number.parseInt(parts[0], 10);
    const modCode = parts[1] ? Number.parseInt(parts[1], 10) : 1;
    if (Number.isNaN(cp)) return null;
    const mods = decodeCsiModifiers(Number.isNaN(modCode) ? 1 : modCode);
    if (cp === 13) return makeKey("enter", raw, mods);
    if (cp === 9) return makeKey("tab", raw, mods);
    if (cp === 27) return makeKey("escape", raw, mods);
    if (cp === 127 || cp === 8) return makeKey("backspace", raw, mods);
    if (cp === 32) return makeKey("space", raw, { ...mods, char: " " });
    if (cp >= 32 && cp <= 0x10ffff) {
      return makeKey("char", raw, { ...mods, char: String.fromCodePoint(cp) });
    }
    return null;
  }

  // xterm modifyOtherKeys: \x1b[27;<mod>;<codepoint>~
  if (finalChar === "~" && body.startsWith("27;")) {
    const parts = body.split(";");
    if (parts.length === 3) {
      const modCode = Number.parseInt(parts[1], 10);
      const cp = Number.parseInt(parts[2], 10);
      if (!Number.isNaN(modCode) && !Number.isNaN(cp)) {
        const mods = decodeCsiModifiers(modCode);
        if (cp === 13) return makeKey("enter", raw, mods);
        if (cp === 9) return makeKey("tab", raw, mods);
        if (cp === 27) return makeKey("escape", raw, mods);
        if (cp === 127 || cp === 8) return makeKey("backspace", raw, mods);
        if (cp === 32) return makeKey("space", raw, { ...mods, char: " " });
        if (cp >= 32 && cp <= 0x10ffff) {
          return makeKey("char", raw, { ...mods, char: String.fromCodePoint(cp) });
        }
      }
    }
  }

  const parts = body.length > 0 ? body.split(";") : [];
  const p0 = parts[0] ? Number.parseInt(parts[0], 10) : NaN;
  const p1 = parts[1] ? Number.parseInt(parts[1], 10) : NaN;
  const mods = !Number.isNaN(p1)
    ? decodeCsiModifiers(p1)
    : { shift: false, alt: false, ctrl: false };

  // Tilde-terminated keys: \x1b[<num>(;<mod>)?~
  if (finalChar === "~") {
    switch (p0) {
      case 1:
      case 7:
        return makeKey("home", raw, mods);
      case 3:
        return makeKey("delete", raw, mods);
      case 4:
      case 8:
        return makeKey("end", raw, mods);
      case 5:
        return makeKey("pageup", raw, mods);
      case 6:
        return makeKey("pagedown", raw, mods);
      case 11:
        return makeKey("f1", raw, mods);
      case 12:
        return makeKey("f2", raw, mods);
      case 13:
        return makeKey("f3", raw, mods);
      case 14:
        return makeKey("f4", raw, mods);
      case 15:
        return makeKey("f5", raw, mods);
      case 17:
        return makeKey("f6", raw, mods);
      case 18:
        return makeKey("f7", raw, mods);
      case 19:
        return makeKey("f8", raw, mods);
      case 20:
        return makeKey("f9", raw, mods);
      case 21:
        return makeKey("f10", raw, mods);
      case 23:
        return makeKey("f11", raw, mods);
      case 24:
        return makeKey("f12", raw, mods);
      default:
        return null;
    }
  }

  // Letter-terminated CSI keys (arrows, home/end, F1-F4 with modifiers)
  switch (finalChar) {
    case "A":
      return makeKey("up", raw, mods);
    case "B":
      return makeKey("down", raw, mods);
    case "C":
      return makeKey("right", raw, mods);
    case "D":
      return makeKey("left", raw, mods);
    case "H":
      return makeKey("home", raw, mods);
    case "F":
      return makeKey("end", raw, mods);
    case "P":
      return makeKey("f1", raw, mods);
    case "Q":
      return makeKey("f2", raw, mods);
    case "R":
      return makeKey("f3", raw, mods);
    case "S":
      return makeKey("f4", raw, mods);
    default:
      return null;
  }
}

function parseSs3Key(ch: string, raw: string): KeyEvent | null {
  switch (ch) {
    case "P":
      return makeKey("f1", raw);
    case "Q":
      return makeKey("f2", raw);
    case "R":
      return makeKey("f3", raw);
    case "S":
      return makeKey("f4", raw);
    case "A":
      return makeKey("up", raw);
    case "B":
      return makeKey("down", raw);
    case "C":
      return makeKey("right", raw);
    case "D":
      return makeKey("left", raw);
    case "H":
      return makeKey("home", raw);
    case "F":
      return makeKey("end", raw);
    default:
      return null;
  }
}

function findTrailingPrefixLen(str: string, target: string): number {
  const maxLen = Math.min(str.length, target.length - 1);
  for (let len = maxLen; len > 0; len--) {
    if (str.endsWith(target.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

export class InputParser {
  private decoder = new StringDecoder("utf8");
  private pending = "";
  private inPaste = false;
  private pasteBuffer = "";

  feed(chunk: Buffer | string): InputEvent[] {
    const decoded =
      typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const input = this.pending + decoded;
    this.pending = "";

    const events: InputEvent[] = [];
    let i = 0;

    while (i < input.length) {
      if (this.inPaste) {
        const endIdx = input.indexOf(PASTE_END, i);
        if (endIdx !== -1) {
          this.pasteBuffer += input.slice(i, endIdx);
          events.push({ type: "paste", text: this.pasteBuffer });
          this.inPaste = false;
          this.pasteBuffer = "";
          i = endIdx + PASTE_END.length;
          continue;
        }
        const remaining = input.slice(i);
        const partialLen = findTrailingPrefixLen(remaining, PASTE_END);
        if (partialLen > 0) {
          this.pasteBuffer += remaining.slice(0, remaining.length - partialLen);
          this.pending = remaining.slice(remaining.length - partialLen);
        } else {
          this.pasteBuffer += remaining;
        }
        break;
      }

      const code = input.charCodeAt(i);

      // Escape sequence
      if (code === 0x1b) {
        // Standalone ESC at end of chunk
        if (i + 1 >= input.length) {
          events.push(makeKey("escape", "\x1b"));
          i += 1;
          continue;
        }

        const next = input[i + 1];

        // CSI sequence: \x1b[...
        if (next === "[") {
          let j = i + 2;
          while (j < input.length) {
            const c = input.charCodeAt(j);
            // Final byte in CSI is 0x40..0x7E
            if (c >= 0x40 && c <= 0x7e) {
              break;
            }
            j++;
          }

          if (j >= input.length) {
            // Incomplete CSI sequence — buffer if reasonable length
            const tail = input.slice(i);
            if (tail.length <= MAX_PENDING_ESC_LEN) {
              this.pending = tail;
            }
            break;
          }

          const raw = input.slice(i, j + 1);
          const body = input.slice(i + 2, j);
          const finalChar = input[j];
          i = j + 1;

          // Bracketed paste markers
          if (raw === PASTE_START) {
            this.inPaste = true;
            this.pasteBuffer = "";
            continue;
          }
          if (raw === PASTE_END) {
            continue;
          }

          // SGR mouse: \x1b[<btn;x;yM or \x1b[<btn;x;ym
          if (body.startsWith("<") && (finalChar === "M" || finalChar === "m")) {
            const mouse = parseSgrMouse(body, finalChar);
            if (mouse) events.push(mouse);
            continue;
          }

          const key = parseCsiKey(body, finalChar, raw);
          if (key) events.push(key);
          continue;
        }

        // SS3 sequence: \x1bO<ch>
        if (next === "O") {
          if (i + 2 >= input.length) {
            this.pending = input.slice(i);
            break;
          }
          const ch = input[i + 2];
          const raw = input.slice(i, i + 3);
          const key = parseSs3Key(ch, raw);
          if (key) events.push(key);
          i += 3;
          continue;
        }

        // Alt + Enter / Backspace / Control / Printable char
        if (next === "\r") {
          events.push(makeKey("enter", "\x1b\r", { alt: true }));
          i += 2;
          continue;
        }
        if (next === "\x7f" || next === "\x08") {
          events.push(makeKey("backspace", input.slice(i, i + 2), { alt: true }));
          i += 2;
          continue;
        }
        if (next === "\x1b") {
          events.push(makeKey("escape", "\x1b"));
          i += 1;
          continue;
        }

        const nextCp = input.codePointAt(i + 1);
        if (nextCp !== undefined) {
          const charLen = nextCp > 0xffff ? 2 : 1;
          const nextChar = input.slice(i + 1, i + 1 + charLen);
          const raw = input.slice(i, i + 1 + charLen);

          if (nextCp >= 0x01 && nextCp <= 0x1a) {
            const letter = String.fromCharCode(nextCp + 96);
            events.push(
              makeKey("char", raw, { char: letter, ctrl: true, alt: true })
            );
          } else if (nextCp === 0x20) {
            events.push(makeKey("space", raw, { char: " ", alt: true }));
          } else if (nextCp >= 0x21) {
            events.push(makeKey("char", raw, { char: nextChar, alt: true }));
          }
          i += 1 + charLen;
          continue;
        }

        i += 1;
        continue;
      }

      // Control characters
      if (code === 0x0d) {
        // \r
        events.push(makeKey("enter", "\r"));
        i += 1;
        continue;
      }
      if (code === 0x0a) {
        // \n -> ctrl+j
        events.push(makeKey("char", "\n", { char: "j", ctrl: true }));
        i += 1;
        continue;
      }
      if (code === 0x09) {
        // \t
        events.push(makeKey("tab", "\t"));
        i += 1;
        continue;
      }
      if (code === 0x7f || code === 0x08) {
        events.push(makeKey("backspace", input[i]));
        i += 1;
        continue;
      }
      if (code >= 0x01 && code <= 0x1a) {
        const letter = String.fromCharCode(code + 96);
        events.push(makeKey("char", input[i], { char: letter, ctrl: true }));
        i += 1;
        continue;
      }
      if (code < 0x20) {
        // Ignore other non-printable C0 controls (e.g. NUL, FS, GS)
        i += 1;
        continue;
      }
      if (code === 0x20) {
        events.push(makeKey("space", " ", { char: " " }));
        i += 1;
        continue;
      }

      // Normal UTF-8 character (including astral codepoints / emoji)
      const cp = input.codePointAt(i);
      if (cp === undefined) {
        i += 1;
        continue;
      }
      const charLen = cp > 0xffff ? 2 : 1;
      const ch = input.slice(i, i + charLen);
      events.push(makeKey("char", ch, { char: ch }));
      i += charLen;
    }

    return events;
  }
}

export function parseInputSequence(data: string): InputEvent[] {
  const parser = new InputParser();
  return parser.feed(data);
}

export function copyToClipboardOsc52(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  return `\x1b]52;c;${b64}\x07`;
}
