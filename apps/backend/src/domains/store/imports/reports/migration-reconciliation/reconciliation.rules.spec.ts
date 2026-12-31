import { figureText, overallStatus, reconcile, type CountedRun, type ReconciliationInput } from './reconciliation.rules';
import { printedLines } from './reconciliation-totals';
import type { ImportTargetKey } from '../../contracts/imports-contract';
import type { StoredReconciliationTable } from './reconciliation.types';

/**
 * u6-13 · Informe de cuadre (odd/tasks/importador-universal.md §18.2; S26b).
 *
 * Como dueño que cambió de sistema, quiero ver los totales de mi sistema
 * anterior al lado de los de Vendix, para saber qué falta y por qué.
 *
 * Pasos en pantalla: Configuración → Importación inteligente → abrir la
 * importación → «Ver el cuadre con mi sistema anterior».
 */

let seq = 0;
const table = (target_key: ImportTargetKey, lines: StoredReconciliationTable['lines'], more: Partial<StoredReconciliationTable> = {}): StoredReconciliationTable => ({
  table_id: String(++seq),
  source_id: seq,
  table_key: 's0',
  sha256: `sha-${seq}`,
  target_key,
  retry: false,
  lines,
  printed: {},
  ...more,
});
const run = (run_id: number, tables: StoredReconciliationTable[], split_group_id: string | null = null): CountedRun => ({ run_id, split_group_id, tables });
const report = (input: Partial<ReconciliationInput>) => reconcile({ runs: [], missing: [], retried: [], declared: {}, currency: 'COP', ...input });
const written = (amount: string) => ({ amount, by: 1, at: '2026-12-31T00:00:00.000Z' });

describe('Informe de cuadre · reglas (u6-13)', () => {
  describe('una cartera de $12.400.000 en el archivo y $12.350.000 cargados', () => {
    const receivables = { receivables: { file: '12400000', unread: 0, vendix: '12350000' } };
    const missing = [{ line: 'receivables', outcome: 'error', code: 'invalid_amount', rows: 1, amount: '50000' }];

    it('muestra −$50.000 y la factura que no entró', () => {
      const [line] = report({ runs: [run(1, [table('receivables_opening', receivables, { printed: { receivables: '12400000' } })])], missing });
      expect(line).toMatchObject({
        label: 'Por cobrar',
        origin_text: '$12.400.000',
        origin_from: 'file_total',
        vendix_text: '$12.350.000',
        difference: '-50000',
        difference_text: '−$50.000',
        status: 'review',
        status_text: 'Revisar',
        missing_rows: 1,
      });
      expect(line.headline).toMatch(/^Falta 1 factura de \$50\.000: /);
      // The row explains the whole difference: nothing else to say.
      expect(line.notes).toEqual([]);
    });

    it('la muestra también cuando el archivo no trae el total: se ve contra la suma de sus filas', () => {
      const [line] = report({ runs: [run(1, [table('receivables_opening', receivables)])], missing });
      expect(line).toMatchObject({ status: 'review', difference_text: '−$50.000', origin_from: 'file_rows' });
      expect(line.notes).toContain('El archivo no trae un total: se compara con la suma de sus filas.');
    });
  });

  it('sin el total del sistema anterior no dice que cuadra, aunque haya cargado todo el archivo', () => {
    const lines = report({ runs: [run(1, [table('receivables_opening', { receivables: { file: '900000', unread: 0, vendix: '900000' } })])] });
    expect(lines[0]).toMatchObject({ status: 'no_data', status_text: 'Sin dato para comparar', origin: null, origin_text: 'Sin dato', difference: null, vendix_text: '$900.000' });
    expect(overallStatus(lines)).toBe('no_data');
  });

  it('con el total que escribe la persona cuadra exacto, y manda sobre el del archivo', () => {
    const own = table('payables_opening', { payables: { file: '900000', unread: 0, vendix: '900000' } }, { printed: { payables: '1000000' } });
    expect(report({ runs: [run(1, [own])] })[0]).toMatchObject({ status: 'review', difference_text: '−$100.000' });
    const lines = report({ runs: [run(1, [own])], declared: { payables: written('900000.00') } });
    expect(lines[0]).toMatchObject({ status: 'match', status_text: 'Cuadra', origin_from: 'person', difference: '0', difference_text: '$0' });
    expect(overallStatus(lines)).toBe('match');
  });

  it('compara a centavos exactos: ni 0,1 + 0,2 inventa una diferencia, ni un centavo se pierde', () => {
    const cents = (vendix: string) => [run(1, [table('wallets_opening', { wallets: { file: '0.1', unread: 0, vendix: '0.1' } }), table('wallets_opening', { wallets: { file: '0.2', unread: 0, vendix } })])];
    expect(report({ runs: cents('0.2'), declared: { wallets: written('0.30') } })[0].status).toBe('match');
    expect(report({ runs: cents('0.19'), declared: { wallets: written('0.30') } })[0]).toMatchObject({ status: 'review', difference_text: '−$0,01', vendix_text: '$0,29' });
  });

  it('un total que se nombra sin nada cargado queda por revisar, nunca cuadrado', () => {
    expect(report({ declared: { layaway: written('250000') } })[0]).toMatchObject({ label: 'Planes separe (abonado)', status: 'review', vendix_text: '$0', difference_text: '−$250.000' });
  });

  describe('varias importaciones de la misma migración', () => {
    it('suma las de archivos distintos', () => {
      const [line] = report({
        runs: [
          run(1, [table('receivables_opening', { receivables: { file: '100', unread: 0, vendix: '100' } }, { printed: { receivables: '100' } })]),
          run(2, [table('receivables_opening', { receivables: { file: '50', unread: 0, vendix: '50' } }, { printed: { receivables: '50' } })]),
        ],
      });
      expect(line).toMatchObject({ status: 'match', origin_text: '$150', vendix_text: '$150' });
    });

    it('con el total de un solo archivo no lo da por el de todos', () => {
      const [line] = report({
        runs: [
          run(1, [table('receivables_opening', { receivables: { file: '100', unread: 0, vendix: '100' } }, { printed: { receivables: '100' } })]),
          run(2, [table('receivables_opening', { receivables: { file: '50', unread: 0, vendix: '50' } })]),
        ],
      });
      expect(line.status).toBe('no_data');
    });

    it('una fila reintentada cuenta una vez, con su última cifra', () => {
      // The row came with $40; it was corrected to $50 and loaded again.
      const first = table('receivables_opening', { receivables: { file: '140', unread: 0, vendix: '100' } }, { sha256: 'a' });
      const again = table('receivables_opening', { receivables: { file: '50', unread: 0, vendix: '50' } }, { sha256: 'a', retry: true });
      const [line] = report({ runs: [run(1, [first]), run(2, [again])], retried: [{ line: 'receivables', amount: '40', unread: 0 }], declared: { receivables: written('150') } });
      expect(line).toMatchObject({ status: 'match', vendix_text: '$150', missing_rows: 0 });
    });

    it('un reintento no cuenta dos veces los productos', () => {
      const first = table('products', { products: { file: '10', unread: 0, vendix: '8' } }, { sha256: 'a' });
      const again = table('products', { products: { file: '2', unread: 0, vendix: '1' } }, { sha256: 'a', retry: true });
      const [line] = report({
        runs: [run(1, [first]), run(2, [again])],
        retried: [{ line: 'products', amount: '2', unread: 0 }],
        missing: [{ line: 'products', outcome: 'error', code: 'price_required', rows: 1, amount: '1' }],
      });
      expect(line).toMatchObject({ origin_text: '10', vendix_text: '9', difference_text: '−1', headline: 'Falta 1 producto: la fila no trae precio' });
    });

    it('las dos partes de un archivo dividido suman; el mismo archivo importado dos veces no', () => {
      const part = (n: string) => table('receivables_opening', { receivables: { file: n, unread: 0, vendix: n } }, { sha256: 'a', printed: { receivables: '100' } });
      expect(report({ runs: [run(1, [part('60')], 'g'), run(2, [part('40')], 'g')] })[0]).toMatchObject({ status: 'match', origin_text: '$100', vendix_text: '$100' });
      expect(report({ runs: [run(1, [part('100')]), run(2, [part('100')])] })[0]).toMatchObject({ status: 'review', origin_text: '$100', vendix_text: '$200', difference_text: '$100' });
    });
  });

  it('los débitos y los créditos van por año; un total de varios años se compara con todos', () => {
    const book = table(
      'journal_entries',
      {
        'journal_debit:2025': { file: '70', unread: 0, vendix: '70' },
        'journal_credit:2025': { file: '70', unread: 0, vendix: '70' },
        'journal_debit:2026': { file: '30', unread: 0, vendix: '30' },
        'journal_credit:2026': { file: '30', unread: 0, vendix: '30' },
      },
      { printed: { 'journal_debit:all': '100', 'journal_credit:all': '100' } },
    );
    const lines = report({ runs: [run(1, [book])] });
    expect(lines.map((line) => [line.label, line.status])).toEqual([
      ['Débitos de 2025', 'no_data'],
      ['Créditos de 2025', 'no_data'],
      ['Débitos de 2026', 'no_data'],
      ['Créditos de 2026', 'no_data'],
      ['Débitos de todos los años', 'match'],
      ['Créditos de todos los años', 'match'],
    ]);
  });

  it('una fila que no se pudo leer nunca deja la línea cuadrada sin decirlo', () => {
    const [line] = report({ runs: [run(1, [table('receivables_opening', { receivables: { file: '100', unread: 1, vendix: '100' } })])] });
    expect(line.status).toBe('review');
    expect(line.notes).toContain('1 fila trae una cifra que no se pudo leer.');
  });

  it('dice la parte de la diferencia que ninguna fila explica', () => {
    const [line] = report({
      runs: [run(1, [table('receivables_opening', { receivables: { file: '100', unread: 0, vendix: '80' } }, { printed: { receivables: '130' } })])],
      missing: [{ line: 'receivables', outcome: 'existing', code: null, rows: 1, amount: '20' }],
    });
    expect(line).toMatchObject({ difference_text: '−$50', headline: 'Falta 1 factura de $20: ya existe en la tienda' });
    expect(line.notes.join(' ')).toContain('$30 de la diferencia');
  });

  it('un balance de prueba no inventa el total de sus movimientos', () => {
    const [debit] = report({ runs: [run(1, [table('opening_balances', { opening_debit: { file: null, unread: 0, vendix: '500' } })])] });
    expect(debit).toMatchObject({ status: 'no_data', vendix_text: '$500' });
  });

  it('escribe las cifras como en Colombia', () => {
    expect([figureText('-1234567.5', true, 'COP'), figureText('0', true, 'COP'), figureText('1500', false, 'COP'), figureText('12.5', false, 'COP'), figureText('10', true, 'USD')]).toEqual([
      '−$1.234.567,50', '$0', '1.500', '12,5', 'USD 10',
    ]);
  });
});

describe('Total que trae el archivo (u6-13)', () => {
  const totals = (values: Record<string, string>) => ({ row_number: 9, values });
  const of = (target: ImportTargetKey, columns: { column_index: number; header?: string; field: string | null }[], values: Record<string, string>, more: { plans_repeat?: boolean; lines?: string[] } = {}) =>
    printedLines(target, columns, totals(values), { plans_repeat: false, lines: [], ...more });

  it('toma solo la columna de la línea, a centavos', () => {
    expect(of('receivables_opening', [{ column_index: 2, field: 'balance' }, { column_index: 3, header: 'Abonos', field: null }], { 2: '12400000.005', 3: '7' })).toEqual({ receivables: '12400000.01' });
  });

  it('el valor del inventario sale de su columna aunque Vendix no la cargue', () => {
    expect(of('products', [{ column_index: 0, field: 'stock_quantity' }, { column_index: 1, header: 'Costo Total', field: null }, { column_index: 2, header: 'Total venta', field: null }], { 0: '30', 1: '900', 2: '1200' })).toEqual({
      inventory_units: '30', inventory_value: '900',
    });
  });

  it('no usa los débitos del periodo de un balance de prueba, ni el total de planes con varias filas', () => {
    expect(of('opening_balances', [{ column_index: 0, field: 'debit' }, { column_index: 1, field: 'final_balance' }], { 0: '5', 1: '9' })).toEqual({});
    expect(of('layaway_opening', [{ column_index: 0, field: 'paid' }], { 0: '5' }, { plans_repeat: true })).toEqual({});
  });

  it('el total de un libro es el del año solo cuando trae uno', () => {
    const columns = [{ column_index: 0, field: 'debit' }];
    expect(of('journal_entries', columns, { 0: '5' }, { lines: ['journal_debit:2025', 'journal_credit:2025'] })).toEqual({ 'journal_debit:2025': '5', 'journal_debit:all': '5' });
    expect(of('journal_entries', columns, { 0: '5' }, { lines: ['journal_debit:2025', 'journal_debit:2026'] })).toEqual({ 'journal_debit:all': '5' });
  });
});
