/**
 * Reading HTML and XML from pages and files the free models are given, in one
 * pass. Regexes like /<script[\s\S]*?<\/script>/ or /<[^>]+>/ scan to the end
 * of the text for every opening tag that has no close: a page made of such
 * tags froze the whole server (100 KB took 9 s; a 2 MB page, about an hour).
 * Every scan here moves forward only, so the time grows with the size.
 */

/** Characters that continue a tag name: `<scripts` is not a `<script`. */
function isNameChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) || // 0-9
    code === 45 || code === 95 || code === 58 // - _ :
  );
}

/** Where the next `<name` opening tag starts, at or after `from` (-1: none). `lower` is the lower-cased text. */
function nextOpenTag(lower: string, name: string, from: number): number {
  const open = `<${name}`;
  for (let at = lower.indexOf(open, from); at !== -1; at = lower.indexOf(open, at + 1)) {
    if (!isNameChar(lower.charCodeAt(at + open.length))) return at;
  }
  return -1;
}

export interface ElementSpan {
  /** Where `<name` starts. */
  start: number;
  /** Just after the opening tag's `>`. */
  innerStart: number;
  /** Where `</name` starts (the end of the text for an element never closed). */
  innerEnd: number;
  /** Just after the closing tag's `>` (the end of the text for an element never closed). */
  end: number;
  /** False for an element whose close never comes: it runs to the end. */
  closed: boolean;
}

/**
 * The elements of one kind, in order, each up to its first close (as a lazy
 * regex would take them; elements of the same kind inside one are not told
 * apart). An element never closed runs to the end and is the last one.
 */
export function findElements(text: string, name: string, lower: string = text.toLowerCase()): ElementSpan[] {
  const spans: ElementSpan[] = [];
  const tagName = name.toLowerCase();
  const close = `</${tagName}`;
  // Where the next close is, once looked for: a close found ahead is reused,
  // and once none is left none is looked for again.
  let nextClose = -2;
  let at = 0;
  while (at < text.length) {
    const start = nextOpenTag(lower, tagName, at);
    if (start === -1) break;
    const tagEnd = lower.indexOf(">", start);
    if (tagEnd === -1) break;
    if (nextClose !== -1 && nextClose < tagEnd + 1) nextClose = lower.indexOf(close, tagEnd + 1);
    if (nextClose === -1) {
      spans.push({ start, innerStart: tagEnd + 1, innerEnd: text.length, end: text.length, closed: false });
      break;
    }
    const closeEnd = lower.indexOf(">", nextClose);
    const end = closeEnd === -1 ? text.length : closeEnd + 1;
    spans.push({ start, innerStart: tagEnd + 1, innerEnd: nextClose, end, closed: true });
    at = end;
  }
  return spans;
}

/** The inside of the first closed element of a kind, or undefined. */
export function firstElementInner(text: string, name: string, lower: string = text.toLowerCase()): string | undefined {
  const span = findElements(text, name, lower).find((element) => element.closed);
  return span ? text.slice(span.innerStart, span.innerEnd) : undefined;
}

/**
 * The text with whole elements of these kinds taken out (each replaced by a
 * space). One never closed takes the rest of the text with it, as a browser
 * reads an unclosed <script>.
 */
export function removeElements(text: string, names: readonly string[]): string {
  let out = text;
  for (const name of names) {
    const lower = out.toLowerCase();
    const spans = findElements(out, name, lower);
    if (spans.length === 0) continue;
    let rebuilt = "";
    let at = 0;
    for (const span of spans) {
      rebuilt += `${out.slice(at, span.start)} `;
      at = span.end;
    }
    out = rebuilt + out.slice(at);
  }
  return out;
}

/** The text with every `open … close` stretch (comments, CDATA) replaced by a space; an unclosed one takes the rest. */
export function removeBetween(text: string, open: string, close: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const start = text.indexOf(open, at);
    if (start === -1) break;
    const end = text.indexOf(close, start + open.length);
    out += `${text.slice(at, start)} `;
    if (end === -1) return out;
    at = end + close.length;
  }
  return out + text.slice(at);
}

/** The text without its tags. A `<` that never closes stays as text; it no longer makes every later `<` scan to the end. */
export function withoutTags(text: string): string {
  return text.replace(/<[^<>]*>/g, "");
}
