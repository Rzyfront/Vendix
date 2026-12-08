/**
 * Linear HTML tag scanning for stored email HTML (r8 H1).
 *
 * The store writes the HTML of its templates and campaigns, and the preview
 * and resend read it back on the API event loop that every store shares. A
 * backtracking regex such as `<script\b[\s\S]*?<\/script>` rescans to the end
 * of the document for every unclosed tag, so a few hundred KB of `<script `
 * blocks the process for seconds to minutes. This scanner never scans a
 * position more than a bounded number of times:
 *
 * - The next `>` and the next closing tag of each removed block are
 *   remembered and only searched again once the scan has passed them.
 * - A tag spans from `<` to the first `>`; tags never overlap, so the visitor
 *   sees disjoint slices.
 * - Tag names are read for at most `MAX_TAG_NAME` characters.
 *
 * Where it differs from a browser it only removes more, never less: a tag
 * the browser would see always starts at a `<` the scanner also visits,
 * because a browser tag never ends before the first `>`.
 */

/** Lowercases ASCII letters only, so every index matches the original. */
export function asciiLowerCase(text: string): string {
  return text.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
}

export interface ScannedTag {
  /** Lowercase tag name (`script`, `img`...); longer names are cut. */
  name: string;
  /** The opening tag, from `<` to its first `>`, as written. */
  source: string;
  /** `source` with ASCII letters lowercased. */
  lower: string;
}

export type TagAction =
  /** Drop the tag, and up to its closing tag when `through` is given. */
  | { remove: true; through?: string }
  /** Write this text instead of the tag. */
  | { replace: string };

const MAX_TAG_NAME = 10;

/** Rewrites opening tags in one linear pass; unvisited markup is kept as is. */
export function rewriteHtmlTags(
  html: string,
  visit: (tag: ScannedTag) => TagAction | undefined,
): string {
  const lower = asciiLowerCase(html);
  const nextClose = new Map<string, number>();
  const parts: string[] = [];
  let copied = 0;
  let from = 0;
  let nextGt = -2;
  while (from < html.length) {
    const lt = html.indexOf('<', from);
    if (lt === -1) break;
    if (nextGt !== -1 && nextGt <= lt) nextGt = html.indexOf('>', lt + 1);
    if (nextGt === -1) break;
    const name = tagName(lower, lt + 1);
    if (!name) {
      // `</x`, `<!--`, `< 3`: not an opening tag for the browser either.
      from = lt + 1;
      continue;
    }
    const gt = nextGt;
    const action = visit({
      name,
      source: html.slice(lt, gt + 1),
      lower: lower.slice(lt, gt + 1),
    });
    from = gt + 1;
    if (!action) continue;
    let end = gt + 1;
    let replacement = '';
    if ('replace' in action) {
      replacement = action.replace;
    } else if (action.through) {
      const close = findClose(lower, action.through, end, nextClose);
      if (close !== -1) {
        const closeGt = html.indexOf('>', close);
        end = closeGt === -1 ? html.length : closeGt + 1;
      }
    }
    parts.push(html.slice(copied, lt), replacement);
    copied = end;
    from = end;
  }
  parts.push(html.slice(copied));
  return parts.join('');
}

function isNameChar(char: string): boolean {
  return char !== '' && !/[\s/>]/.test(char);
}

/** Name of the tag opened at `start` (just after `<`), or '' if none. */
function tagName(lower: string, start: number): string {
  if (!/[a-z]/.test(lower.charAt(start))) return '';
  let end = start + 1;
  while (end < start + MAX_TAG_NAME && isNameChar(lower.charAt(end))) end += 1;
  return lower.slice(start, end);
}

/** Start of the next `</name` (ending the name) at or after `from`, or -1. */
function findClose(
  lower: string,
  name: string,
  from: number,
  memo: Map<string, number>,
): number {
  const known = memo.get(name);
  if (known !== undefined && (known === -1 || known >= from)) return known;
  let at = lower.indexOf(`</${name}`, from);
  while (at !== -1 && isNameChar(lower.charAt(at + 2 + name.length))) {
    at = lower.indexOf(`</${name}`, at + 1);
  }
  memo.set(name, at);
  return at;
}
