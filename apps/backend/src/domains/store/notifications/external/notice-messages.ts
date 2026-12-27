import type { NoticeWhatsappTemplate } from './notice-whatsapp.channel';

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const DEFAULT_COLOR = '#2F6F4E';

export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Pide permiso antes del primer envío: sirve para cualquier aviso. */
export const NOTICE_CONFIRMATION_TEMPLATE: NoticeWhatsappTemplate = {
  name: 'vendix_confirmar_aviso_v1',
  label: 'Confirmación',
  design: (pageUrl) => ({
    name: 'vendix_confirmar_aviso_v1',
    language: 'es',
    category: 'UTILITY',
    header: null,
    body: {
      text: 'Hola. {{1}} quiere enviarte por WhatsApp {{2}}. Confirma con el botón para empezar a recibirlo. Si no lo esperabas, elige «No recibir».',
      examples: ['Tienda Demo', 'el resumen de cada cierre de caja'],
    },
    footer: null,
    buttons: [
      { type: 'URL', text: 'Confirmar', url: `${pageUrl('confirm')}{{1}}`, example: `${pageUrl('confirm')}ejemplo` },
      { type: 'URL', text: 'No recibir', url: `${pageUrl('stop')}{{1}}`, example: `${pageUrl('stop')}ejemplo` },
    ],
  }),
};

export interface NoticeEmailLayout {
  store_name: string;
  color?: string | null;
  title: string;
  /** HTML ya escapado. */
  body_html: string;
  button?: { label: string; url: string };
  stop_url: string;
}

/** Marco común de los correos a destinatarios externos, con la baja siempre a la vista. */
export function noticeEmailHtml(layout: NoticeEmailLayout): string {
  const color = layout.color && HEX_COLOR.test(layout.color.trim()) ? layout.color.trim() : DEFAULT_COLOR;
  const button = layout.button
    ? `<p style="margin:24px 0 0;text-align:center"><a href="${escapeHtml(layout.button.url)}" style="display:inline-block;background:${color};color:#ffffff;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:600">${escapeHtml(layout.button.label)}</a></p>`
    : '';
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(layout.title)}</title></head>
<body style="margin:0;background:#f8fafc;color:#1f2937;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif">
<div style="max-width:560px;margin:24px auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e7eb">
<div style="background:${color};color:#ffffff;padding:20px 24px;font-size:18px;font-weight:700">${escapeHtml(layout.store_name)}</div>
<div style="padding:24px;font-size:15px;line-height:1.5"><h1 style="font-size:18px;margin:0 0 12px">${escapeHtml(layout.title)}</h1>${layout.body_html}${button}</div>
<div style="padding:16px 24px;border-top:1px solid #e5e7eb;text-align:center;font-size:12px"><a href="${escapeHtml(layout.stop_url)}" style="color:#6b7280">Dejar de recibir</a></div>
</div></body></html>`;
}

/** Página pública mínima (confirmar, baja y detalle). `body_html` ya escapado. */
export function noticePage(title: string, body_html: string): string {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;background:#f8fafc;color:#1f2937;font-family:Arial,sans-serif"><main style="max-width:560px;margin:24px auto;padding:24px 16px;background:#ffffff;border-radius:12px"><h1 style="font-size:20px;margin:0 0 12px">${escapeHtml(title)}</h1>${body_html}</main></body></html>`;
}

/** Botón que hace el cambio: abrir el enlace nunca confirma ni da de baja solo. */
export function noticePageButton(token: string, label: string): string {
  return `<form method="post" action="?t=${escapeHtml(encodeURIComponent(token))}"><button type="submit" style="width:100%;padding:14px;font-size:16px;font-weight:600;border:0;border-radius:10px;background:${DEFAULT_COLOR};color:#ffffff">${escapeHtml(label)}</button></form>`;
}
