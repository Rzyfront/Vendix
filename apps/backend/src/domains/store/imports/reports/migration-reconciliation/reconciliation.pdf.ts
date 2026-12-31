import { PDFDocument } from '@common/pdf/pdfkit';
import { formatStoreDate, localTimeString } from '@common/utils/store-timezone.util';
import { OUTCOME_LABELS, countText, originNote } from './reconciliation.copy';
import type { ReconciliationIssue, ReconciliationMissingRow, ReconciliationStatus, ReconciliationView } from './reconciliation.types';

/** The report for the accountant (§18.2): the same texts the screen shows, on Letter. */

const MARGIN = 40;
const WIDTH = 612 - MARGIN * 2;
const BOTTOM = 792 - MARGIN - 16;
const INK = '#0F172A';
const SOFT = '#64748B';
const RULE = '#E2E8F0';
const STATUS_INK: Readonly<Record<ReconciliationStatus, string>> = { match: '#14833F', review: '#C0392B', no_data: '#64748B' };
/** Rows on paper; the workbook has all of them. */
export const PDF_MAX_ROWS = 200;

/** The standard fonts have no minus sign (U+2212) nor most of what is not Latin. */
const latin = (text: string): string => text.replace(/−/g, '-').replace(/[^\n\x20-\x7e\xa0-\xff–—‘’“”•…€]/g, '?');

interface Column {
  title: string;
  width: number;
  right?: boolean;
}
interface CellText {
  text: string;
  bold?: boolean;
  color?: string;
}

export async function buildReconciliationPdf(view: ReconciliationView, missing: { rows: readonly ReconciliationMissingRow[]; total: number }, issued: ReconciliationIssue): Promise<Buffer> {
  const doc = new PDFDocument({ size: 'LETTER', margin: MARGIN, bufferPages: true, info: { Title: 'Informe de cuadre', Creator: 'Vendix' } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  let y = MARGIN;
  const room = (height: number): boolean => {
    if (y + height <= BOTTOM) return false;
    doc.addPage();
    y = MARGIN;
    return true;
  };
  const write = (text: string, { size = 9, bold = false, color = INK, gap = 3 } = {}): void => {
    const safe = latin(text);
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
    room(doc.heightOfString(safe, { width: WIDTH }));
    doc.fillColor(color).text(safe, MARGIN, y, { width: WIDTH });
    y = doc.y + gap;
  };
  const row = (columns: readonly Column[], cells: readonly CellText[], header = false, head?: () => void): void => {
    const font = (cell: CellText) => doc.font(cell.bold || header ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5);
    const heights = cells.map((cell, i) => font(cell).heightOfString(latin(cell.text), { width: columns[i].width - 8 }));
    const height = Math.max(...heights, 9) + 8;
    if (room(height)) head?.();
    let x = MARGIN;
    cells.forEach((cell, i) => {
      font(cell).fillColor(header ? SOFT : (cell.color ?? INK)).text(latin(cell.text), x + 4, y + 4, { width: columns[i].width - 8, align: columns[i].right ? 'right' : 'left' });
      x += columns[i].width;
    });
    y += height;
    doc.moveTo(MARGIN, y).lineTo(MARGIN + WIDTH, y).lineWidth(0.5).strokeColor(RULE).stroke();
  };
  const table = (title: string, columns: readonly Column[], rows: readonly (readonly CellText[])[]): void => {
    y += 10;
    room(60);
    write(title, { size: 11, bold: true, gap: 4 });
    const head = () => row(columns, columns.map((column) => ({ text: column.title })), true);
    head();
    for (const cells of rows) row(columns, cells, false, head);
  };

  if (issued.store) write(issued.store, { size: 13, bold: true });
  write('Informe de cuadre contra el sistema anterior', { size: 12, bold: true });
  write(`Importación #${view.number} · ${formatStoreDate(issued.at, issued.tz)} ${localTimeString(issued.at, issued.tz)}`, { color: SOFT });
  write(view.subtitle, { gap: 2 });
  write('Los totales de Vendix son los del momento de la carga.', { color: SOFT });
  for (const notice of view.notices) write(notice, { color: SOFT });

  table(
    'Totales',
    [{ title: '', width: 132 }, { title: 'Sistema anterior', width: 104, right: true }, { title: 'Vendix', width: 104, right: true }, { title: 'Diferencia', width: 92, right: true }, { title: 'Estado', width: 100 }],
    view.lines.map((line) => [
      { text: line.label, bold: true },
      { text: line.origin_text },
      { text: line.vendix_text, bold: true },
      { text: line.difference_text ?? '' },
      { text: line.status_text, bold: true, color: STATUS_INK[line.status] },
    ]),
  );
  y += 6;
  for (const line of view.lines) {
    const says = [line.headline, ...(line.reasons.length > 1 ? line.reasons.map((r) => `${countText(r.rows)} · ${r.text}`) : []), ...line.notes, originNote(line)].filter((text): text is string => !!text);
    if (says.length > 0) write(`${line.label}: ${says.join(' ')}`, { size: 8.5 });
  }

  if (missing.total > 0) {
    const shown = missing.rows.slice(0, PDF_MAX_ROWS);
    table(
      'Lo que no quedó en Vendix',
      [{ title: 'Total', width: 96 }, { title: 'Documento', width: 86 }, { title: 'Archivo y fila', width: 130 }, { title: 'Valor', width: 80, right: true }, { title: 'Motivo', width: 140 }],
      shown.map((r) => [{ text: r.line_label }, { text: r.document ?? '' }, { text: `${r.file_name} · fila ${r.row_number}` }, { text: r.amount_text ?? '' }, { text: r.reason }]),
    );
    if (missing.total > shown.length) write(`Aquí están ${shown.length} de ${countText(missing.total)}. ${missing.rows.length < missing.total ? `El Excel trae las primeras ${countText(missing.rows.length, false)}; todas están en el informe en pantalla` : 'El Excel trae las demás'}.`, { color: SOFT });
  }
  table(
    'Qué pasó con cada fila',
    [{ title: 'Importación', width: 70 }, { title: 'Hoja', width: 170 }, { title: 'Filas', width: 52, right: true }, { title: 'Resultado', width: 240 }],
    view.imports.flatMap((run) => run.tables.map((t) => [
      { text: `#${run.number}` },
      { text: [t.label, t.file_name, t.locator].filter(Boolean).join(' · ') },
      { text: t.received === null ? '' : countText(t.received, false) },
      { text: Object.entries(t.outcomes ?? {}).filter(([, n]) => n > 0).map(([outcome, n]) => `${OUTCOME_LABELS[outcome] ?? outcome}: ${countText(n, false)}`).join(' · ') },
    ])),
  );
  if (view.consult.length > 0) {
    table(
      'Guardado solo para consultar',
      [{ title: 'Importación', width: 70 }, { title: 'Dato', width: 210 }, { title: 'Filas', width: 52, right: true }, { title: 'Motivo', width: 200 }],
      view.consult.map((group) => [{ text: `#${group.import_number}` }, { text: `${group.label} · ${group.file_name}` }, { text: countText(group.rows, false) }, { text: group.reason }]),
    );
  }

  const { start, count } = doc.bufferedPageRange();
  for (let i = start; i < start + count; i++) {
    doc.switchToPage(i);
    // Inside the bottom margin: without this pdfkit adds a page.
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(8).fillColor(SOFT).text(`Página ${i - start + 1} de ${count}`, MARGIN, 792 - MARGIN + 4, { width: WIDTH, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}
