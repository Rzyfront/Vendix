import { readFileSync } from 'fs';
import { resolve } from 'path';
import { Workbook } from 'exceljs';
import { pdfText } from '../../../documents/templates/pdf-text.testutil';
import { originNote } from './reconciliation.copy';
import { reconcile } from './reconciliation.rules';
import { PDF_MAX_ROWS, buildReconciliationPdf } from './reconciliation.pdf';
import { buildReconciliationWorkbook } from './reconciliation.xlsx';
import type { ReconciliationMissingRow, ReconciliationView, StoredReconciliationTable } from './reconciliation.types';

/**
 * u6-13 · Los archivos del informe (odd/tasks/importador-universal.md §18.2; S26b).
 *
 * Como dueño, quiero mandarle el informe a mi contador y que diga lo mismo que
 * la pantalla.
 */

const table = (target_key: StoredReconciliationTable['target_key'], lines: StoredReconciliationTable['lines'], printed: Record<string, string> = {}): StoredReconciliationTable => ({
  table_id: target_key, source_id: 1, table_key: target_key, sha256: target_key, target_key, retry: false, lines, printed,
});

const lines = reconcile({
  runs: [{
    run_id: 1,
    split_group_id: null,
    tables: [
      table('products', { products: { file: '1248', unread: 0, vendix: '1248' } }),
      table('receivables_opening', { receivables: { file: '12400000', unread: 0, vendix: '12350000' } }, { receivables: '12400000' }),
      table('payables_opening', { payables: { file: '9150000.25', unread: 0, vendix: '9150000.25' } }, { payables: '9150000.25' }),
      table('wallets_opening', { wallets: { file: '80000', unread: 0, vendix: '80000' } }),
    ],
  }],
  missing: [{ line: 'receivables', outcome: 'error', code: 'invalid_amount', rows: 1, amount: '50000' }],
  retried: [],
  declared: {},
  currency: 'COP',
});

const view: ReconciliationView = {
  public_id: 'x', number: 7, can_edit: true, status: 'review', subtitle: 'Comparé los totales con los de tu sistema anterior.', lines,
  imports: [{ public_id: 'x', number: 7, file_names: ['cartera.xlsx'], received: 3, outcomes: { created: 2, error: 1 }, can_fix: true, tables: [{ label: 'Cartera por cobrar', file_name: 'cartera.xlsx', locator: 'Hoja 1', received: 3, outcomes: { created: 2, error: 1 } }] }],
  consult: [{ import_number: 7, label: 'Cotizaciones', file_name: 'cotizaciones.xlsx', rows: 12, reason: 'Solo queda para consultar.' }],
  not_loaded: [],
  notices: ['La importación #5 se deshizo: no cuenta en el informe.'],
};
const row = (n: number): ReconciliationMissingRow => ({
  line: 'receivables', line_label: 'Por cobrar', import_public_id: 'x', import_number: 7, file_name: 'cartera.xlsx', locator: 'Hoja 1', row_number: n, document: `FV-${n}`, amount: '50000', amount_text: '$50.000', outcome: 'error', reason: 'No trae cliente',
});
const issued = { store: 'Café del Puente', tz: 'America/Bogota', at: new Date('2026-12-31T15:00:00.000Z') };
/** Neither the break of a line nor the hyphen of the font change what it says. */
const plain = (text: string): string => text.replace(/−/g, '-').replace(/\s+/g, '');

describe('Informe de cuadre · archivos (u6-13)', () => {
  it('el PDF dice lo mismo que la pantalla, línea por línea', async () => {
    const paper = plain(pdfText(await buildReconciliationPdf(view, { rows: [row(3)], total: 1, cut: [] }, issued)));
    const says = [
      view.subtitle,
      ...view.notices,
      ...view.lines.flatMap((l) => [l.label, l.origin_text, l.vendix_text, l.difference_text, l.status_text, l.headline, ...l.notes]),
      'FV-3', 'No trae cliente', 'Cotizaciones', 'Solo queda para consultar.', 'Creadas: 2', 'Con error: 1', '31/12/2026',
    ].filter((text): text is string => !!text);
    for (const text of says) expect(paper).toContain(plain(text));
    expect(paper).toContain(plain('Por cobrar $12.400.000 $12.350.000 −$50.000 Revisar'));
    expect(paper).toContain(plain('Saldos a favor Sin dato $80.000 Sin dato para comparar'));
  });

  it('con muchas filas dice cuántas muestra y que el Excel trae las demás', async () => {
    const rows = Array.from({ length: PDF_MAX_ROWS + 5 }, (_, i) => row(i + 1));
    const paper = plain(pdfText(await buildReconciliationPdf(view, { rows, total: rows.length, cut: [] }, issued)));
    expect(paper).toContain(plain(`Aquí están ${PDF_MAX_ROWS} de ${rows.length} filas`));
    expect(paper).not.toContain(`FV-${PDF_MAX_ROWS + 1}cartera`);
  });

  it('cuando el Excel tampoco las trae todas, no lo promete', async () => {
    const rows = Array.from({ length: PDF_MAX_ROWS + 5 }, (_, i) => row(i + 1));
    const paper = plain(pdfText(await buildReconciliationPdf(view, { rows, total: 30_000, cut: [] }, issued)));
    expect(paper).toContain(plain('El Excel trae las primeras 205; todas están en el informe en pantalla.'));
    expect(paper).not.toContain(plain('El Excel trae las demás'));
  });

  it('de dónde sale el total lo dicen igual la pantalla y los archivos', () => {
    const screen = readFileSync(resolve(__dirname, '../../../../../../../frontend/src/app/private/modules/store/settings/imports/pages/run/reconciliation/reconciliation.copy.ts'), 'utf8');
    for (const origin_from of ['person', 'file_total'] as const) expect(screen).toContain(`${origin_from}: '${originNote({ origin_from })}'`);
  });

  it('el Excel trae las mismas cifras como números', async () => {
    const book = new Workbook();
    await book.xlsx.load((await buildReconciliationWorkbook(view, { rows: [row(3)], total: 1, cut: [] }, issued)) as unknown as ArrayBuffer);
    expect(book.worksheets.map((sheet) => sheet.name)).toEqual(['Totales', 'No quedó en Vendix', 'Filas', 'Para consultar', 'Aviso']);
    const totals = book.getWorksheet('Totales')!;
    const seen = Array.from({ length: totals.rowCount }, (_, i) => totals.getRow(i + 1)).map((r) => [1, 2, 3, 4, 5].map((c) => r.getCell(c).value));
    expect(seen).toContainEqual(['Por cobrar', 12400000, 12350000, -50000, 'Revisar']);
    expect(seen).toContainEqual(['Por pagar', 9150000.25, 9150000.25, 0, 'Cuadra']);
    expect(seen).toContainEqual(['Saldos a favor', 'Sin dato', 80000, null, 'Sin dato para comparar']);
  });

  it('si no caben todas las filas, el Excel dice de cuáles totales faltan', async () => {
    const book = new Workbook();
    await book.xlsx.load((await buildReconciliationWorkbook(view, { rows: [row(3)], total: 12_001, cut: [{ label: 'Productos', shown: 9_999, total: 12_000 }] }, issued)) as unknown as ArrayBuffer);
    const says: unknown[] = [];
    book.getWorksheet('Aviso')!.eachRow((one) => says.push(one.getCell(1).value));
    expect(says).toContain('Productos: 9.999 de 12.000 filas.');
    // «Todavía falta en Vendix…», as the screen and the PDF say it.
    expect(says).toContain(view.subtitle);
  });
});
