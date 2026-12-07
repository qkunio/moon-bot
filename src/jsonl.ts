/**
 * Strict JSONL splitting: records end at LF only (an optional CR before it is stripped).
 * Unlike Node's `readline`, U+2028 / U+2029 inside JSON strings are not boundaries.
 */
export class LineSplitter {
  private buffer = "";

  /** Feed a chunk; returns the complete lines it finished. */
  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      let line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) lines.push(line);
    }
    return lines;
  }

  /** The unterminated rest, if any (call at end of stream). */
  flush(): string[] {
    const rest = this.buffer.replace(/\r$/u, "");
    this.buffer = "";
    return rest.length > 0 ? [rest] : [];
  }
}

export function parseJsonLine(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
}
