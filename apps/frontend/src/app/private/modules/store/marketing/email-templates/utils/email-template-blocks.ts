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

/**
 * Nothing executable reaches the designer (it renders the HTML in a
 * same-origin frame). The backend applies the same rules when saving.
 */
export function stripScripts(html: string): string {
  return (html ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/<(iframe|object|embed|applet|frameset)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(iframe|object|embed|applet|frameset|frame|base)\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv[^>]*>/gi, '')
    .replace(/\s+(on[a-z]+|srcdoc)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, '$1=$2#$2');
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
