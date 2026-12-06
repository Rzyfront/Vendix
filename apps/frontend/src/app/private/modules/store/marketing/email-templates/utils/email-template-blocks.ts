/**
 * QUI-1131 · Email-safe building blocks.
 *
 * Email clients (Gmail, Outlook, Apple Mail, mobile) ignore most modern CSS,
 * so every block is a table with inline styles, a 600 px max width and no
 * scripts, flexbox, grid or external stylesheets.
 */

import type { IconName } from '../../../../../../shared/components/icon/icons.registry';

export interface EmailBlock {
  id: string;
  label: string;
  icon: IconName;
  html: string;
}

const FONT = "font-family:Arial,Helvetica,sans-serif;";

export const EMAIL_BLOCKS: readonly EmailBlock[] = [
  {
    id: 'header',
    label: 'Encabezado',
    icon: 'layout-template',
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#ffffff;"><tr><td align="center" style="padding:24px;"><img src="{{store.logo_url}}" alt="{{store.name}}" width="160" style="display:block;max-width:160px;height:auto;border:0;"></td></tr></table>`,
  },
  {
    id: 'text',
    label: 'Texto',
    icon: 'file-text',
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:16px 24px;${FONT}font-size:15px;line-height:24px;color:#333333;"><p style="margin:0;">Escribe aquí tu mensaje, {{customer.first_name}}.</p></td></tr></table>`,
  },
  {
    id: 'image',
    label: 'Imagen',
    icon: 'image',
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:8px 24px;"><img src="{{product.image_url}}" alt="{{product.name}}" width="552" style="display:block;width:100%;max-width:552px;height:auto;border:0;"></td></tr></table>`,
  },
  {
    id: 'button',
    label: 'Botón',
    icon: 'mouse-pointer-click',
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:16px 24px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td align="center" bgcolor="#1e8e4e" style="border-radius:6px;"><a href="{{store.website}}" target="_blank" style="display:inline-block;padding:12px 28px;${FONT}font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:6px;">Ver más</a></td></tr></table></td></tr></table>`,
  },
  {
    id: 'columns',
    label: 'Dos columnas',
    icon: 'columns',
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td width="50%" valign="top" style="padding:12px 12px 12px 24px;${FONT}font-size:14px;line-height:22px;color:#333333;"><p style="margin:0;"><strong>{{product.name}}</strong><br>{{product.price}}</p></td><td width="50%" valign="top" style="padding:12px 24px 12px 12px;${FONT}font-size:14px;line-height:22px;color:#333333;"><p style="margin:0;"><strong>{{promotion.name}}</strong><br>{{promotion.discount}} con el código {{promotion.code}}</p></td></tr></table>`,
  },
  {
    id: 'divider',
    label: 'Separador',
    icon: 'minus',
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:8px 24px;"><hr style="border:0;border-top:1px solid #e5e7eb;margin:0;"></td></tr></table>`,
  },
  {
    id: 'footer',
    label: 'Pie',
    icon: 'panel-bottom',
    html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;"><tr><td align="center" style="padding:20px 24px;${FONT}font-size:12px;line-height:18px;color:#6b7280;"><p style="margin:0;">{{store.name}} · {{store.address}} · {{store.phone}}</p><p style="margin:6px 0 0;">© {{extra.current_year}} {{store.name}}</p></td></tr></table>`,
  },
];

/** Full document that wraps the blocks in a centered 600 px container. */
export function buildEmailDocument(innerHtml: string): string {
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{store.name}}</title>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;">
<tr><td align="center" style="padding:24px 8px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:8px;">
<tr><td data-vx-content="true">
${innerHtml}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

/** Starting point of a new template: header, text, button and footer. */
export function buildStarterEmailHtml(): string {
  const pick = (id: string) =>
    EMAIL_BLOCKS.find((block) => block.id === id)?.html ?? '';
  return buildEmailDocument(
    [pick('header'), pick('text'), pick('button'), pick('footer')].join('\n'),
  );
}

export function variableToken(key: string): string {
  return `{{${key}}}`;
}

export interface TextInsertion {
  value: string;
  /** Caret position after the inserted text. */
  caret: number;
}

/** Inserts `snippet` replacing the [start, end) selection of `value`. */
export function insertAt(
  value: string,
  snippet: string,
  start: number | null | undefined,
  end: number | null | undefined,
): TextInsertion {
  const length = value.length;
  const from = clamp(start ?? length, 0, length);
  const to = clamp(end ?? from, from, length);
  return {
    value: value.slice(0, from) + snippet + value.slice(to),
    caret: from + snippet.length,
  };
}

/**
 * Appends a block at the end of the template content: inside the 600 px
 * container (`data-vx-content`) when present, otherwise at the end of the
 * body. Returns a full document.
 */
export function appendBlock(html: string, blockHtml: string): string {
  const doc = new DOMParser().parseFromString(html || '', 'text/html');
  const target = doc.querySelector('[data-vx-content]') ?? doc.body;
  target.insertAdjacentHTML('beforeend', blockHtml);
  return serializeDocument(doc);
}

export function serializeDocument(doc: Document): string {
  return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}

/*
 * Allowlist sanitizer, mirror of the backend one
 * (`apps/backend/src/email/services/email-html-sanitizer.ts`). It uses the
 * browser's own parser, so what is checked is exactly what the designer
 * frame renders; the frame is also sandboxed without scripts.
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

/** Removed together with their content. Any other unknown tag is unwrapped. */
const DROP_WITH_CONTENT = new Set([
  'script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
  'noscript', 'noembed', 'noframes', 'template', 'xmp', 'plaintext',
  'textarea', 'select', 'svg', 'math', 'base', 'link',
]);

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

/**
 * Keeps only email-safe tags and attributes: no scripts, frames, SVG, inline
 * handlers, meta refreshes or `javascript:` URLs, however they are encoded.
 * Returns a full document.
 */
export function sanitizeEmailHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html ?? '', 'text/html');
  for (const element of Array.from(doc.querySelectorAll('*'))) {
    const tag = element.tagName.toLowerCase();
    if (
      DROP_WITH_CONTENT.has(tag) ||
      (tag === 'meta' && element.hasAttribute('http-equiv'))
    ) {
      element.remove();
      continue;
    }
    if (!ALLOWED_TAGS.has(tag)) {
      element.replaceWith(...Array.from(element.childNodes));
      continue;
    }
    for (const { name, value } of Array.from(element.attributes)) {
      if (!isAllowedAttribute(name)) {
        element.removeAttribute(name);
      } else if (URL_ATTRIBUTES.has(name) && !isSafeUrl(value, name === 'src')) {
        element.setAttribute(name, '#');
      } else if (name === 'style' && DANGEROUS_CSS.test(normalizeUrl(value))) {
        element.removeAttribute(name);
      }
    }
  }
  return serializeDocument(doc);
}

function isAllowedAttribute(name: string): boolean {
  return (
    ALLOWED_ATTRIBUTES.has(name) ||
    /^data-[a-z0-9_.-]+$/.test(name) ||
    /^aria-[a-z]+$/.test(name)
  );
}

/**
 * Same rule as the backend sanitizer: a `{{variable}}` URL must start with the
 * variable, be followed by nothing or a path, and carry a safe fallback.
 */
const VARIABLE_URL =
  /^\{\{[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*(?:\|([^{}]*))?\}\}(?:[/?#].*)?$/;

function isSafeUrl(raw: string, isImageSource: boolean): boolean {
  const url = normalizeUrl(raw);
  if (url.startsWith('{{')) {
    const match = VARIABLE_URL.exec(url);
    if (!match) return false;
    return !match[1] || isSafeUrl(match[1], isImageSource);
  }
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(url)?.[1];
  if (!scheme) return !/^[^/?#]*[:&]/.test(url);
  if (SAFE_SCHEMES.has(scheme)) return true;
  return isImageSource && url.startsWith('data:image/');
}

/** Attribute values come decoded; drop what browsers ignore in a URL. */
function normalizeUrl(value: string): string {
  return value.replace(/[\u0000-\u0020\u007f-\u009f]/g, '').toLowerCase();
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
