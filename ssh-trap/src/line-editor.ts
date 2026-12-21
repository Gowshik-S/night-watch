/**
 * Turns the bytes of an interactive session into typed lines, with the line editing a terminal
 * user expects: echo, backspace, Ctrl-C (drop the line), Ctrl-D (log out on an empty line), Ctrl-U
 * (clear the line). Arrow keys and other escape sequences are swallowed. Pure apart from its buffer.
 */
export type EditorEvent =
  | { readonly kind: "echo"; readonly text: string }
  | { readonly kind: "line"; readonly text: string }
  | { readonly kind: "interrupt" }
  | { readonly kind: "eof" };

/** Longest line kept; further characters are ignored until Enter. */
export const MAX_LINE = 1024;

const BACKSPACE = 0x7f;
const CTRL_H = 0x08;
const CTRL_C = 0x03;
const CTRL_D = 0x04;
const CTRL_U = 0x15;
const ESC = 0x1b;
const CR = 0x0d;
const LF = 0x0a;

export class LineEditor {
  private buffer = "";
  /** Where the editor is in an escape sequence (arrow keys and the like are swallowed). */
  private escape: "none" | "start" | "csi" = "none";
  private lastWasCr = false;

  /** @param echo whether typed characters are echoed back (only with a terminal). */
  constructor(private readonly echo: boolean) {}

  feed(data: Buffer): EditorEvent[] {
    const events: EditorEvent[] = [];
    for (const byte of data) {
      const event = this.byte(byte);
      if (event !== undefined) events.push(event);
    }
    return events;
  }

  private byte(byte: number): EditorEvent | undefined {
    if (this.escape !== "none") {
      this.skipEscape(byte);
      return undefined;
    }
    const afterCr = this.lastWasCr;
    this.lastWasCr = byte === CR;
    switch (byte) {
      case CR:
      case LF: {
        // CR LF counts as one Enter.
        if (byte === LF && afterCr) return undefined;
        const text = this.buffer;
        this.buffer = "";
        return { kind: "line", text };
      }
      case BACKSPACE:
      case CTRL_H:
        if (this.buffer === "") return undefined;
        this.buffer = this.buffer.slice(0, -1);
        return this.echo ? { kind: "echo", text: "\b \b" } : undefined;
      case CTRL_C:
        this.buffer = "";
        return { kind: "interrupt" };
      case CTRL_D:
        return this.buffer === "" ? { kind: "eof" } : undefined;
      case CTRL_U: {
        const erase = "\b \b".repeat(this.buffer.length);
        this.buffer = "";
        return this.echo && erase !== "" ? { kind: "echo", text: erase } : undefined;
      }
      case ESC:
        this.escape = "start";
        return undefined;
      default:
        return this.printable(byte);
    }
  }

  private printable(byte: number): EditorEvent | undefined {
    if (byte < 0x20 || byte > 0x7e || this.buffer.length >= MAX_LINE) return undefined;
    const char = String.fromCodePoint(byte);
    this.buffer += char;
    return this.echo ? { kind: "echo", text: char } : undefined;
  }

  private skipEscape(byte: number): void {
    if (this.escape === "start") this.escape = byte === 0x5b || byte === 0x4f ? "csi" : "none";
    // A CSI sequence ends with a byte from @ to ~.
    else if (byte >= 0x40 && byte <= 0x7e) this.escape = "none";
  }
}
