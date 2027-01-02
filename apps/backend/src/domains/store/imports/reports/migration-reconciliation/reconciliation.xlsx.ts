import { formatStoreDate, localTimeString } from '@common/utils/store-timezone.util';
import { textCell, type ImportReportCell } from '../import-report-cells';
import { buildImportReportWorkbook, type ImportReportSheet } from '../import-report-workbook';
import { OUTCOME_LABELS, countText, originNote } from './reconciliation.copy';
import type { ReconciliationIssue, ReconciliationMissing, ReconciliationView } from './reconciliation.types';

/** The same report as a workbook: its figures are numbers, so the accountant can add them up. */

const EMPTY: ImportReportCell = { kind: 'empty' };
const text = (value: string | null | undefined): ImportReportCell => (value ? textCell(value) : EMPTY);
/** Beyond what a cell keeps exact it goes as text: a cent is never lost in silence. */
const figure = (value: string | null): ImportReportCell => {
  if (value === null) return EMPTY;
  return value.replace(/[-.]/g, '').length <= 15 ? { kind: 'number', value: Number(value) } : textCell(value);
};
const number = (value: number | null): ImportReportCell => (value === null ? EMPTY : { kind: 'number', value });

export function buildReconciliationWorkbook(view: ReconciliationView, missing: ReconciliationMissing, issued: ReconciliationIssue): Promise<Buffer> {
  const outcomes = Object.keys(OUTCOME_LABELS);
  const sheets: ImportReportSheet[] = [
    {
      name: 'Totales',
      headers: ['Total', 'Sistema anterior', 'Vendix', 'Diferencia', 'Estado', 'Qué falta', 'Notas'],
      widths: [32, 20, 20, 18, 24, 60, 70],
      rows: view.lines.map((line) => [
        text(line.label),
        line.origin === null ? text(line.origin_text) : figure(line.origin),
        figure(line.vendix),
        figure(line.difference),
        text(line.status_text),
        text([line.headline, ...(line.reasons.length > 1 ? line.reasons.map((r) => `${countText(r.rows)} · ${r.text}`) : [])].filter(Boolean).join(' ')),
        text([...line.notes, originNote(line)].filter(Boolean).join(' ')),
      ]),
    },
    ...(missing.total > 0
      ? [{
          name: 'No quedó en Vendix',
          headers: ['Total', 'Importación', 'Archivo', 'Hoja', 'Fila', 'Documento', 'Valor', 'Motivo'],
          widths: [32, 13, 36, 24, 9, 24, 18, 70],
          rows: missing.rows.map((r) => [text(r.line_label), number(r.import_number), text(r.file_name), text(r.locator), number(r.row_number), text(r.document), r.amount === null ? text(r.amount_text) : figure(r.amount), text(r.reason)]),
        }]
      : []),
    {
      name: 'Filas',
      headers: ['Importación', 'Dato', 'Archivo', 'Hoja', 'Recibidas', ...outcomes.map((outcome) => OUTCOME_LABELS[outcome])],
      widths: [13, 32, 36, 24, 12],
      rows: view.imports.flatMap((run) => run.tables.map((t) => [number(run.number), text(t.label), text(t.file_name), text(t.locator), number(t.received), ...outcomes.map((outcome) => number(t.outcomes?.[outcome] ?? null))])),
    },
    ...(view.consult.length > 0
      ? [{
          name: 'Para consultar',
          headers: ['Importación', 'Dato', 'Archivo', 'Filas', 'Motivo'],
          widths: [13, 32, 36, 10, 70],
          rows: view.consult.map((group) => [number(group.import_number), text(group.label), text(group.file_name), number(group.rows), text(group.reason)]),
        }]
      : []),
    {
      name: 'Aviso',
      headers: ['Informe de cuadre'],
      widths: [110],
      rows: [
        ...(issued.store ? [issued.store] : []),
        `Importación #${view.number} · ${formatStoreDate(issued.at, issued.tz)} ${localTimeString(issued.at, issued.tz)}`,
        view.subtitle,
        'Los totales de Vendix son los del momento de la carga.',
        ...view.notices,
        ...(missing.total > missing.rows.length ? [
              `«No quedó en Vendix» trae ${countText(missing.rows.length, false)} de ${countText(missing.total)}. Las demás están en el informe en pantalla.`,
              ...missing.cut.map(({ label, shown, total }) => `${label}: ${countText(shown, false)} de ${countText(total)}.`),
            ] : []),
      ].map((line) => [textCell(line)]),
    },
  ];
  return buildImportReportWorkbook(sheets);
}
