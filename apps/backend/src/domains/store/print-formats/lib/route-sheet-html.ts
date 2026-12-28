import type { RouteSheet, RouteSheetStop } from '../../dispatch-routes/utils/route-sheet.util';

type Escape = (value: unknown) => string;
type Align = 'left' | 'center' | 'right';
interface Column {
  label: string;
  width: number;
  align: Align;
}

const STOP_COLUMNS: Column[] = [
  { label: '#', width: 5, align: 'center' },
  { label: 'Remisión', width: 14, align: 'left' },
  { label: 'Cliente / Dirección', width: 27, align: 'left' },
  { label: 'Valor', width: 14, align: 'right' },
  { label: 'Entrega', width: 11, align: 'center' },
  { label: 'Recaudo', width: 11, align: 'center' },
  { label: 'Recaudado', width: 18, align: 'left' },
];
const ARTICLE_COLUMNS: Column[] = [
  { label: 'Código', width: 25, align: 'left' },
  { label: 'Descripción', width: 45, align: 'left' },
  { label: 'Unidad', width: 12, align: 'center' },
  { label: 'Total Und', width: 18, align: 'right' },
];

const checkbox = (checked: boolean) =>
  `<span style="display:inline-block;width:13px;height:13px;border:1.5px solid #222;line-height:12px;font-size:12px;font-weight:bold;text-align:center;">${checked ? '✓' : ''}</span>`;

/** `cells` ya vienen escapadas. */
const table = (columns: Column[], rows: string[][]) =>
  `<table class="print-table"><thead><tr>${columns
    .map((c) => `<th style="width: ${c.width}%; text-align: ${c.align};">${c.label}</th>`)
    .join('')}</tr></thead><tbody>${rows
    .map(
      (cells) =>
        `<tr>${cells.map((cell, i) => `<td style="text-align: ${columns[i].align}; vertical-align: top;">${cell}</td>`).join('')}</tr>`,
    )
    .join('')}</tbody></table>`;

/** Qué hoja es, encima de su número: la plantilla de fábrica solo trae el número. */
export const ROUTE_SHEET_TITLE = '<div class="doc-number">Guía de ruta</div>';

/**
 * QUI-1455 — los bloques propios de la guía de ruta, con lo mismo que su PDF
 * (`dispatch-routes/route-flow/pdf-export.service.ts`). Ni las paradas ni los
 * artículos son `items` del documento, por eso no salen con la tabla común.
 * `null` = ese bloque se dibuja como en cualquier otro documento.
 */
export function routeSheetBlock(
  type: string,
  sheet: RouteSheet,
  esc: Escape,
  dateTime: (date: Date) => string,
): string | null {
  switch (type) {
    case 'custom_notes':
      return details(sheet, esc, dateTime);
    case 'items_table':
      return stops(sheet, esc);
    case 'totals_summary':
      return summary(sheet, esc);
    default:
      return null;
  }
}

function details(sheet: RouteSheet, esc: Escape, dateTime: (date: Date) => string): string {
  const rows = [...sheet.details];
  if (sheet.dispatched_at) rows.push(['Despachada', dateTime(sheet.dispatched_at)]);
  if (sheet.closed_at) rows.push(['Cerrada', dateTime(sheet.closed_at)]);
  return `<div class="print-section section-route-details">${rows
    .map(
      ([label, value]) =>
        `<div class="field-row"><span class="field-label">${esc(label)}:</span> <span class="field-val">${esc(value)}</span></div>`,
    )
    .join('')}${sheet.assistants.map((line) => `<div class="field-row">${esc(line)}</div>`).join('')}</div>`;
}

function stops(sheet: RouteSheet, esc: Escape): string {
  const small = (text: string) => (text ? `<br><small>${esc(text)}</small>` : '');
  const row = (stop: RouteSheetStop) => [
    esc(stop.sequence),
    esc(stop.dispatch_number),
    `${esc(stop.customer)}${small(stop.address)}`,
    `${esc(stop.value)}${small(stop.value_note)}`,
    checkbox(stop.delivered),
    stop.collected === null ? '<strong>N/A</strong>' : checkbox(stop.collected),
    (stop.collected_value === null
      ? '<div style="border-bottom:1px solid #444;">$</div>'
      : `<strong>${esc(stop.collected_value)}</strong>`) +
      (stop.card_due ? `<small><strong>Por cobrar con datáfono ${esc(stop.card_due)}</strong></small>` : ''),
  ];
  const hint = sheet.is_closed
    ? 'Las casillas muestran cómo cerró cada parada.'
    : 'Llene en campo: marque las casillas y escriba el monto recaudado.';
  return `<div class="print-section section-items section-route-stops"><div class="section-label"><strong>Paradas</strong><br><small>${hint}</small></div>${
    sheet.stops.length
      ? table(STOP_COLUMNS, sheet.stops.map(row))
      : '<div class="items-empty">Esta ruta no tiene paradas.</div>'
  }</div>`;
}

function summary(sheet: RouteSheet, esc: Escape): string {
  const rows = sheet.summary
    .map(
      ([label, value]) =>
        `<tr><td class="total-label">${esc(label)}</td><td class="total-val">${esc(value)}</td></tr>`,
    )
    .join('');
  const notes = sheet.closing_notes
    ? `<div class="notes-body">Notas: ${esc(sheet.closing_notes)}</div>`
    : '';
  return `<div class="print-section section-totals section-route-summary"><table class="totals-table"><tbody>${rows}</tbody></table>${notes}</div>`;
}

/** Última página: todo lo que sale de la bodega en la ruta, sumado por producto. */
export function routeArticlesBlock(sheet: RouteSheet, esc: Escape): string {
  const { rows, article_count, total_units } = sheet.articles;
  const body = rows.length
    ? table(
        ARTICLE_COLUMNS,
        rows.map((row) => [
          esc(row.code),
          esc(row.name),
          esc(row.unit),
          esc(row.total_units.toLocaleString('es-CO')),
        ]),
      )
    : '<div class="items-empty">Sin artículos despachados en esta ruta.</div>';
  return `<div class="print-section section-route-articles" style="break-before: page;"><div class="section-label"><strong>DETALLE DE SALIDA DE ARTÍCULOS</strong>${
    sheet.origin ? `<br>Bodega: ${esc(sheet.origin)}` : ''
  }</div>${body}<div style="text-align: right;"><strong>TOTAL ARTÍCULOS: ${article_count} &nbsp; TOTAL UNIDADES: ${esc(total_units.toLocaleString('es-CO'))}</strong></div></div>`;
}
