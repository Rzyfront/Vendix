/**
 * QUI-1131 · Allowlist sanitizer for store-authored email HTML.
 *
 * The template is rendered inside the admin panel (designer and preview), so
 * nothing executable may survive a save. Regex blacklists are bypassed by
 * trivial payloads (`<svg/onload=…>`, `href=javascript:…`, entity-encoded
 * schemes), so this walks the markup the way an HTML tokenizer does and
 * rebuilds every tag from an allowlist:
 *
 * - Only email-safe tags survive; dangerous containers (`script`, `iframe`,
 *   `svg`, `object`…) are removed with their content, any other unknown tag
 *   is dropped while its text is kept.
 * - Only allowlisted attributes survive; `on*`, `srcdoc`, `http-equiv`… never.
 * - URLs keep only `http(s)`, `mailto`, `tel`, `cid`, relative paths, S3 keys
 *   and `{{variables}}` whose fallback is safe (plus `data:image/` in `src`),
 *   after entity decoding. Rendered HTML goes through the sanitizer again, so
 *   a variable value can never introduce a script URL either.
 * - Text is copied as is, except that a stray `<` becomes `&lt;` so removed
 *   pieces can never join into new markup.
 */

const ALLOWED_TAGS = new Set([
  'html', 'head', 'body', 'meta', 'title', 'style',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption',
  'colgroup', 'col',
  'div', 'span', 'p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'a', 'img', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'small', 'big',
  'sup', 'sub', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'dl', 'dt',
  'dd', 'center', 'font', 'section', 'header', 'footer', 'article', 'main',
  'nav', 'aside', 'figure', 'figcaption', 'address', 'abbr', 'cite', 'q',
  'mark', 'del', 'ins', 'wbr', 'label',
]);

/** Removed together with everything up to their closing tag. */
const DROP_WITH_CONTENT = new Set([
  'script', 'iframe', 'frameset', 'object', 'applet',
  'noscript', 'noembed', 'noframes', 'template', 'xmp', 'plaintext',
  'textarea', 'select', 'svg', 'math',
]);

/** Elements whose content the browser reads as plain text. */
const RAW_TEXT_TAGS = new Set(['style', 'title']);

const VOID_TAGS = new Set(['br', 'hr', 'img', 'meta', 'col', 'wbr']);

const ALLOWED_ATTRIBUTES = new Set([
  'style', 'class', 'id', 'align', 'valign', 'width', 'height', 'bgcolor',
  'background', 'border', 'cellpadding', 'cellspacing', 'color', 'dir',
  'lang', 'title', 'role', 'colspan', 'rowspan', 'face', 'size', 'alt',
  'src', 'href', 'target', 'rel', 'name', 'content', 'charset', 'type',
  'media', 'xmlns', 'start', 'scope', 'nowrap',
]);

const URL_ATTRIBUTES = new Set(['href', 'src', 'background']);
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel', 'cid']);
const DANGEROUS_CSS = /expression\s*\(|javascript:|vbscript:|behavior\s*:|-moz-binding/;

const NAMED_ENTITIES: Record<string, string> = {
  colon: ':', tab: '\t', newline: '\n', nbsp: ' ', amp: '&', lt: '<',
  gt: '>', quot: '"', apos: "'", sol: '/', lpar: '(', rpar: ')',
  period: '.', comma: ',', semi: ';', num: '#', excl: '!', quest: '?',
};

const isWhitespace = (ch: string) =>
  ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
const isLetter = (ch: string | undefined) => !!ch && /[a-zA-Z]/.test(ch);

interface ParsedTag {
  name: string;
  attributes: Array<[string, string]>;
  end: number;
}

export function sanitizeEmailHtml(html: string): string {
  const input = html ?? '';
  let out = '';
  let i = 0;

  while (i < input.length) {
    const lt = input.indexOf('<', i);
    if (lt === -1) {
      out += input.slice(i).replace(/</g, '&lt;');
      break;
    }
    out += input.slice(i, lt);
    i = lt;
    const next = input[i + 1];

    if (input.startsWith('<!--', i)) {
      const { content, end } = readComment(input, i + 4);
      out += `<!--${content}-->`;
      i = end;
      continue;
    }
    if (next === '!' || next === '?') {
      const close = input.indexOf('>', i);
      const end = close === -1 ? input.length : close + 1;
      if (/^<!doctype\s+html\b/i.test(input.slice(i, end))) {
        out += '<!DOCTYPE html>';
      }
      i = end;
      continue;
    }
    if (next === '/' && isLetter(input[i + 2])) {
      const tag = readTag(input, i + 2);
      if (!tag) break; // EOF inside a tag: the browser drops it too.
      if (ALLOWED_TAGS.has(tag.name) && !VOID_TAGS.has(tag.name)) {
        out += `</${tag.name}>`;
      }
      i = tag.end;
      continue;
    }
    if (next === '/') {
      // `</>` or `</ x>`: ignored by the browser up to the next `>`.
      const close = input.indexOf('>', i);
      i = close === -1 ? input.length : close + 1;
      continue;
    }
    if (!isLetter(next)) {
      out += '&lt;';
      i += 1;
      continue;
    }

    const tag = readTag(input, i + 1);
    if (!tag) break;
    i = tag.end;

    if (DROP_WITH_CONTENT.has(tag.name)) {
      i = findClosingTag(input, i, tag.name).after;
      continue;
    }
    if (!ALLOWED_TAGS.has(tag.name)) continue;
    // `<meta http-equiv="refresh">` redirects the page: drop the whole tag.
    if (tag.name === 'meta' && tag.attributes.some(([n]) => n === 'http-equiv')) {
      continue;
    }

    out += `<${tag.name}${serializeAttributes(tag)}>`;

    if (RAW_TEXT_TAGS.has(tag.name)) {
      const closing = findClosingTag(input, i, tag.name);
      out += input.slice(i, closing.start) + `</${tag.name}>`;
      i = closing.after;
    }
  }
  return out;
}

/** Comment content up to the first `-->`/`--!>` (`<!-->` ends at once). */
function readComment(input: string, from: number) {
  if (input.startsWith('>', from)) return { content: '', end: from + 1 };
  if (input.startsWith('->', from)) return { content: '', end: from + 2 };
  const candidates = [input.indexOf('-->', from), input.indexOf('--!>', from)]
    .filter((index) => index !== -1);
  if (!candidates.length) return { content: '', end: input.length };
  const stop = Math.min(...candidates);
  const end = input.startsWith('--!>', stop) ? stop + 4 : stop + 3;
  return { content: input.slice(from, stop), end };
}

/** `</name` followed by whitespace, `/` or `>`, as the browser ends raw text. */
function findClosingTag(input: string, from: number, name: string) {
  const lower = input.toLowerCase();
  let search = from;
  while (true) {
    const start = lower.indexOf(`</${name}`, search);
    if (start === -1) return { start: input.length, after: input.length };
    const boundary = input[start + name.length + 2];
    if (boundary === undefined || isWhitespace(boundary) || boundary === '/' || boundary === '>') {
      const close = input.indexOf('>', start);
      return { start, after: close === -1 ? input.length : close + 1 };
    }
    search = start + 1;
  }
}

/**
 * Reads a tag starting at its name (after `<` or `</`), following the HTML
 * tokenizer: `/` separates attributes, values may be unquoted, a `>` inside
 * quotes does not close the tag. Returns null on EOF inside the tag.
 */
function readTag(input: string, from: number): ParsedTag | null {
  let i = from;
  let name = '';
  while (i < input.length && !isWhitespace(input[i]) && input[i] !== '/' && input[i] !== '>') {
    name += input[i];
    i += 1;
  }
  const attributes: Array<[string, string]> = [];

  while (i < input.length) {
    const ch = input[i];
    if (isWhitespace(ch) || ch === '/') {
      i += 1;
      continue;
    }
    if (ch === '>') {
      return { name: name.toLowerCase(), attributes, end: i + 1 };
    }

    let attrName = input[i];
    i += 1;
    while (
      i < input.length &&
      !isWhitespace(input[i]) &&
      input[i] !== '/' &&
      input[i] !== '>' &&
      input[i] !== '='
    ) {
      attrName += input[i];
      i += 1;
    }
    while (i < input.length && isWhitespace(input[i])) i += 1;

    let value = '';
    if (input[i] === '=') {
      i += 1;
      while (i < input.length && isWhitespace(input[i])) i += 1;
      const quote = input[i];
      if (quote === '"' || quote === "'") {
        const close = input.indexOf(quote, i + 1);
        if (close === -1) return null;
        value = input.slice(i + 1, close);
        i = close + 1;
      } else {
        while (i < input.length && !isWhitespace(input[i]) && input[i] !== '>') {
          value += input[i];
          i += 1;
        }
      }
    }
    attributes.push([attrName.toLowerCase(), value]);
  }
  return null;
}

function serializeAttributes(tag: ParsedTag): string {
  const seen = new Set<string>();
  let out = '';
  for (const [name, rawValue] of tag.attributes) {
    if (seen.has(name)) continue; // The browser keeps the first one.
    seen.add(name);
    if (!isAllowedAttribute(name)) continue;

    let value = rawValue;
    if (URL_ATTRIBUTES.has(name) && !isSafeUrl(rawValue, name === 'src')) {
      value = '#';
    }
    if (name === 'style' && DANGEROUS_CSS.test(normalize(rawValue))) continue;
    out += ` ${name}="${value.replace(/"/g, '&quot;')}"`;
  }
  return out;
}

function isAllowedAttribute(name: string): boolean {
  return (
    ALLOWED_ATTRIBUTES.has(name) ||
    /^data-[a-z0-9_.-]+$/.test(name) ||
    /^aria-[a-z]+$/.test(name)
  );
}

/**
 * A `{{variable}}` URL is kept only when the variable starts it and is
 * followed by nothing or a path/query/anchor, and its inline fallback is a safe
 * URL itself. `{{x|javascript:…}}` or `{{x}}javascript:…` would become a
 * script URL once the variable is rendered (empty or with its fallback).
 */
const VARIABLE_URL =
  /^\{\{[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*(?:\|([^{}]*))?\}\}(?:[/?#].*)?$/;

function isSafeUrl(raw: string, isImageSource: boolean): boolean {
  const url = normalize(raw);
  if (url.startsWith('{{')) {
    const match = VARIABLE_URL.exec(url);
    if (!match) return false;
    const fallback = match[1];
    return !fallback || isSafeUrl(fallback, isImageSource);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(url)?.[1];
  if (!scheme) {
    // Relative path, anchor or S3 key. Anything that still looks like an
    // undecoded scheme is refused.
    return !/^[^/?#]*[:&]/.test(url);
  }
  if (SAFE_SCHEMES.has(scheme)) return true;
  return isImageSource && url.startsWith('data:image/');
}

/** Decodes entities and drops the whitespace/control chars browsers ignore. */
function normalize(raw: string): string {
  return decodeEntities(raw)
    .replace(/[\u0000- \u007f-\u009f]/g, '')
    .toLowerCase();
}

function decodeEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);?/gi,
    (match, entity: string) => {
      if (entity[0] === '#') {
        const code =
          entity[1] === 'x' || entity[1] === 'X'
            ? parseInt(entity.slice(2), 16)
            : parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000
          ? String.fromCodePoint(code)
          : '';
      }
      return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    },
  );
}

// The link body may not contain another `<a`/`</a>`, so a match never spans
// two links (a real link next to an empty one survives).
const LINK_BODY = String.raw`(?:(?!</?a\b)[\s\S])*`;
const EMPTY_HREF_LINK = String.raw`<a\b[^>]*\shref=""[^>]*>${LINK_BODY}</a>`;
/** The `<table>` MJML compiles an `<mj-button>` into, when its link is empty. */
const EMPTY_BUTTON_TABLE = String.raw`<table\b[^>]*>\s*(?:<tbody>\s*)?<tr>\s*<td\b[^>]*>\s*${EMPTY_HREF_LINK}\s*</td>\s*</tr>\s*(?:</tbody>\s*)?</table>`;
const EMPTY_BUTTON_ROW = new RegExp(
  String.raw`<tr>\s*<td\b[^>]*>\s*${EMPTY_BUTTON_TABLE}\s*</td>\s*</tr>`,
  'gi',
);
const EMPTY_BUTTON = new RegExp(EMPTY_BUTTON_TABLE, 'gi');
const EMPTY_LINK = new RegExp(String.raw`<a\b[^>]*\shref=""[^>]*>(${LINK_BODY})</a>`, 'gi');

/**
 * QUI-1131 · Runs on SANITIZED, rendered HTML (attributes are already
 * normalized to `name="value"`). A link whose `{{variable}}` came out empty
 * (no online store, no booking…) must never reach the customer as a dead
 * button: the compiled `<mj-button>` (with its row) is removed, and any other
 * link with an empty `href` keeps only its text.
 */
export function removeEmptyLinks(html: string): string {
  if (!html || !html.includes('href=""')) return html ?? '';
  return html
    .replace(EMPTY_BUTTON_ROW, '')
    .replace(EMPTY_BUTTON, '')
    .replace(EMPTY_LINK, '$1');
}
