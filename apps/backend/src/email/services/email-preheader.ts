import { escapeHtml } from './email-template-variables';

/**
 * QUI-1199 (S6) · Preheader of a library email: the line the inbox shows
 * next to the subject. The editor stores it in `design_json.preheader` and
 * the save writes it into `body_html` as hidden text right after `<body>`,
 * so every sender (flows, campaigns, test send) sends it without knowing it
 * exists and a template without preheader keeps exactly the same HTML.
 *
 * The block is delimited by comments (the sanitizer keeps comments and drops
 * `data-*` attributes), so a new save replaces it instead of stacking it.
 */
export const EMAIL_PREHEADER_MAX_LENGTH = 255;

const START = '<!--vendix-preheader-->';
const END = '<!--/vendix-preheader-->';
const BLOCK = /<!--vendix-preheader-->[\s\S]*?<!--\/vendix-preheader-->/g;
const BODY_OPEN = /<body\b[^>]*>/i;

/** Hidden in every client, including Outlook (`mso-hide`). */
const HIDDEN_STYLE =
  'display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;';

/** Trimmed preheader, or null when empty. */
export function normalizeEmailPreheader(value: string | null | undefined): string | null {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return text ? text : null;
}

/** `design_json.preheader` of a stored template, or null. */
export function storedEmailPreheader(design: unknown): string | null {
  if (!design || typeof design !== 'object' || Array.isArray(design)) return null;
  const value = (design as { preheader?: unknown }).preheader;
  return typeof value === 'string' ? normalizeEmailPreheader(value) : null;
}

/** `html` without the preheader block (what the editor shows and edits). */
export function stripEmailPreheader(html: string): string {
  return (html ?? '').replace(BLOCK, '');
}

/**
 * `html` with `preheader` as its first hidden text (after `<body>`, or at the
 * start for a fragment). Without preheader it only removes an old block, so
 * a template that never had one comes back byte for byte.
 */
export function withEmailPreheader(html: string, preheader: string | null | undefined): string {
  const clean = stripEmailPreheader(html);
  const text = normalizeEmailPreheader(preheader);
  if (!text) return clean;
  const block = `${START}<div class="vendix-preheader" style="${HIDDEN_STYLE}">${escapeHtml(text)}</div>${END}`;
  const body = BODY_OPEN.exec(clean);
  if (!body) return `${block}${clean}`;
  const at = body.index + body[0].length;
  return `${clean.slice(0, at)}${block}${clean.slice(at)}`;
}
