import stringWidth from "string-width";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
// CSI, OSC and two-byte escape sequences.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** Makes agent/tool output safe to paint: no escapes, no control characters, tabs expanded. */
export function sanitize(input: string): string {
  let text = input.replace(ANSI, "").replace(/\r\n/g, "\n");
  if (text.includes("\r")) {
    // Progress bars redraw with bare CRs; keep what the terminal would finally show.
    text = text
      .split("\n")
      .map((line) => line.slice(line.lastIndexOf("\r") + 1))
      .join("\n");
  }
  return text.replace(/\t/g, "  ").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function graphemeWidth(grapheme: string): number {
  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code >= 0x20 && code < 0x7f) return 1;
  }
  return stringWidth(grapheme);
}

export function textWidth(text: string): number {
  return PRINTABLE_ASCII.test(text) ? text.length : stringWidth(text);
}

/** Word-wraps to `width` terminal cells, hard-breaking words that do not fit. */
export function wrapText(text: string, width: number): string[] {
  const max = Math.max(1, Math.floor(width));
  const rows: string[] = [];
  for (const paragraph of text.split("\n")) {
    const ascii = PRINTABLE_ASCII.test(paragraph);
    if (ascii && paragraph.length <= max) {
      rows.push(paragraph);
      continue;
    }
    let line = "";
    let lineWidth = 0;
    let breakAt = -1;
    let breakWidth = 0;
    const feed = (segment: string, w: number) => {
      if (lineWidth + w > max && lineWidth > 0) {
        if (segment === " ") {
          rows.push(line);
          line = "";
          lineWidth = 0;
          breakAt = -1;
          return;
        }
        if (breakAt > 0) {
          rows.push(line.slice(0, breakAt).trimEnd());
          line = line.slice(breakAt);
          lineWidth -= breakWidth;
        } else {
          rows.push(line);
          line = "";
          lineWidth = 0;
        }
        breakAt = -1;
        if (lineWidth + w > max && lineWidth > 0) {
          rows.push(line);
          line = "";
          lineWidth = 0;
        }
      }
      line += segment;
      lineWidth += w;
      if (segment === " ") {
        breakAt = line.length;
        breakWidth = lineWidth;
      }
    };
    if (ascii) {
      for (let i = 0; i < paragraph.length; i++) feed(paragraph[i], 1);
    } else {
      for (const { segment } of segmenter.segment(paragraph)) feed(segment, graphemeWidth(segment));
    }
    rows.push(line);
  }
  return rows;
}

/** Truncates with an ellipsis and pads so the result is exactly `width` cells. */
export function fit(text: string, width: number): string {
  if (width <= 0) return "";
  const w = textWidth(text);
  if (w <= width) return text + " ".repeat(width - w);
  let out = "";
  let used = 0;
  for (const { segment } of segmenter.segment(text)) {
    const gw = graphemeWidth(segment);
    if (used + gw > width - 1) break;
    out += segment;
    used += gw;
  }
  return out + "…" + " ".repeat(Math.max(0, width - used - 1));
}

export function clip(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n… (${text.length - maxChars} more characters)` : text;
}

/** A run of text in one paint style (style names may be combined with "+"). */
export type Span = [text: string, style: string];

/**
 * Word-wraps styled spans to `width` cells, like `wrapText`, keeping each piece's style.
 * A "\n" inside a span forces a line break.
 */
export function wrapParts(spans: Span[], width: number): Span[][] {
  const max = Math.max(1, Math.floor(width));

  // Fast path: printable ASCII that already fits on one line without trailing spaces.
  let totalAscii = 0;
  let allAscii = true;
  let lastNonEmpty = "";
  for (const [text] of spans) {
    if (!PRINTABLE_ASCII.test(text)) {
      allAscii = false;
      break;
    }
    totalAscii += text.length;
    if (totalAscii > max) {
      allAscii = false;
      break;
    }
    if (text.length > 0) lastNonEmpty = text;
  }
  if (allAscii && !lastNonEmpty.endsWith(" ")) {
    const merged: Span[] = [];
    for (const [text, style] of spans) {
      if (!text) continue;
      const prev = merged[merged.length - 1];
      if (prev && prev[1] === style) prev[0] += text;
      else merged.push([text, style]);
    }
    return [merged];
  }

  const lines: Span[][] = [];
  let lineG: string[] = [];
  let lineS: string[] = [];
  let lineWidth = 0;
  let breakAt = -1;
  let breakWidth = 0;

  const push = (gs: string[], ss: string[], len = gs.length) => {
    let end = len;
    while (end > 0 && gs[end - 1] === " ") end--;
    const out: Span[] = [];
    for (let i = 0; i < end; i++) {
      const g = gs[i];
      const s = ss[i];
      const last = out[out.length - 1];
      if (last && last[1] === s) last[0] += g;
      else out.push([g, s]);
    }
    lines.push(out);
  };

  const feed = (g: string, w: number, s: string) => {
    if (g === "\n") {
      push(lineG, lineS);
      lineG = [];
      lineS = [];
      lineWidth = 0;
      breakAt = -1;
      return;
    }
    if (lineWidth + w > max && lineWidth > 0) {
      if (g === " ") {
        push(lineG, lineS);
        lineG = [];
        lineS = [];
        lineWidth = 0;
        breakAt = -1;
        return;
      }
      if (breakAt > 0) {
        push(lineG, lineS, breakAt);
        lineG = lineG.slice(breakAt);
        lineS = lineS.slice(breakAt);
        lineWidth -= breakWidth;
      } else {
        push(lineG, lineS);
        lineG = [];
        lineS = [];
        lineWidth = 0;
      }
      breakAt = -1;
      if (lineWidth + w > max && lineWidth > 0) {
        push(lineG, lineS);
        lineG = [];
        lineS = [];
        lineWidth = 0;
      }
    }
    lineG.push(g);
    lineS.push(s);
    lineWidth += w;
    if (g === " ") {
      breakAt = lineG.length;
      breakWidth = lineWidth;
    }
  };

  for (const [text, style] of spans) {
    if (!text) continue;
    if (PRINTABLE_ASCII.test(text)) {
      for (let i = 0; i < text.length; i++) feed(text[i], 1, style);
    } else {
      for (const { segment } of segmenter.segment(text)) {
        feed(segment, segment === "\n" ? 0 : graphemeWidth(segment), style);
      }
    }
  }
  push(lineG, lineS);
  return lines;
}
