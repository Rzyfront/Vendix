import { DirectPrintFormat, PrintNotice } from '../vendix-print.constants';

/**
 * Lo que el navegador le agrega hoy a la hoja antes de imprimirla
 * (`DocumentPrintService` en la web). Vendix Print recibe la hoja del servidor,
 * así que se agrega aquí para que el papel diga lo mismo por los dos caminos.
 * Si cambia uno, cambia el otro.
 */
const GUARD_STYLE =
  '<style data-vx-print-guard>' +
  'html,body{max-width:100%;overflow-wrap:anywhere;}' +
  'img,svg{max-width:100%;height:auto;}' +
  'table{table-layout:fixed;}' +
  '</style>';

const NOTICE_HTML: Record<PrintNotice, string> = {
  fe_pending:
    '<div style="border:1.5px dashed #000;text-align:center;font-family:Arial,sans-serif;' +
    'font-size:11px;font-weight:bold;padding:6px;margin:0 0 8px;box-sizing:border-box;max-width:100%;overflow-wrap:anywhere;">' +
    'COPIA INFORMATIVA — NO ES FACTURA ELECTRÓNICA</div>',
  pre_bill:
    '<div class="vx-pre-bill-notice" style="text-align:center;font-family:Arial,sans-serif;' +
    'font-size:10px;line-height:1.2;margin:0 0 4px;box-sizing:border-box;max-width:100%;">Pre-cuenta</div>',
};

/** Orden en el papel: «Pre-cuenta» encima del recuadro de copia informativa. */
const NOTICE_ORDER: readonly PrintNotice[] = ['pre_bill', 'fe_pending'];

/** Solo el tiquete lleva rótulos: una factura o una comanda nunca. */
export const noticesFor = (
  format: DirectPrintFormat | null,
  notices: readonly PrintNotice[] = [],
): PrintNotice[] =>
  format === 'pos_sale_ticket' ? NOTICE_ORDER.filter((n) => notices.includes(n)) : [];

/**
 * Reparto en páginas: ningún renglón, firma ni total queda partido, el encabezado
 * de la tabla se repite y un título no queda solo al final de la hoja.
 */
const PAGES_STYLE =
  '<style data-vx-print-pages>' +
  'thead{display:table-header-group;break-inside:avoid;}' +
  'tr,img,.section-totals,.totals-table,.section-signatures,.section-qr-fiscal{break-inside:avoid;}' +
  '.section-label,h1,h2,h3{break-after:avoid;}' +
  'p,li{orphans:2;widows:2;}' +
  '</style>';

/** Una hoja carta, media carta o A4 que puede ocupar varias páginas. */
export const keepRowsWhole = (html: string): string =>
  /<\/head\s*>/i.test(html)
    ? html.replace(/<\/head\s*>/i, (head) => `${PAGES_STYLE}${head}`)
    : `${PAGES_STYLE}${html}`;

export function finishSheet(html: string, notices: readonly PrintNotice[]): string {
  const marks = notices.map((n) => NOTICE_HTML[n]).join('');
  const marked = !marks
    ? html
    : /<body[^>]*>/i.test(html)
      ? html.replace(/<body[^>]*>/i, (body) => `${body}${marks}`)
      : `${marks}${html}`;
  return /<\/head\s*>/i.test(marked)
    ? marked.replace(/<\/head\s*>/i, (head) => `${GUARD_STYLE}${head}`)
    : marked;
}

/**
 * Una hoja armada por la pantalla solo lleva texto, estilos e imágenes. La app y
 * el navegador la abren sin permiso de ejecutar código; esto además evita guardar
 * algo que lo intente o que lea archivos del equipo.
 */
export const isSafeLocalSheet = (html: string): boolean =>
  !/<\s*(script|iframe|frame|object|embed|link|base|form)\b|http-equiv\s*=|["'(=]\s*(javascript|file):/i.test(html) &&
  // Ni atributos de evento (`onerror=`, `onload=`), con espacio, comilla o barra antes.
  !/<[a-z][\w:-]*(?:\/+|[^<>]*[\s"']\/*)on[a-z]+\s*=/i.test(html);
