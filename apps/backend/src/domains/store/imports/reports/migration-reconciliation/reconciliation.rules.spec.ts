import { RepeatedCache } from './reconciliation.cache';
import { withinBudget } from './reconciliation.store';
import { figureText, overallStatus, reconcile, shareRows, unreadFiles, type CountedRun, type ReconciliationInput } from './reconciliation.rules';
import { repeatedRecords, type RecordRow, type StoredRecord } from './reconciliation.records';
import { printedLines, unitsTotalText } from './reconciliation-totals';
import type { ImportTargetKey } from '../../contracts/imports-contract';
import type { StoredReconciliationTable } from './reconciliation.types';

/**
 * u6-13 · Informe de cuadre (odd/tasks/importador-universal.md §18.2; S26b).
 *
 * Como dueño que cambió de sistema, quiero ver los totales de mi sistema
 * anterior al lado de los de Vendix, para saber qué falta y por qué.
 *
 * Pasos en pantalla: Configuración → Importación inteligente → abrir la
 * importación → «Comparar con mi sistema anterior».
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
const written = (amount: string, runs: number[] = [1], at = '2026-12-31T00:00:00.000Z') => [{ amount, by: 1, at, runs }];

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
    expect(report({ runs: [run(1, [])], declared: { layaway: written('250000') } })[0]).toMatchObject({ label: 'Planes separe (abonado)', status: 'review', vendix_text: '$0', difference_text: '−$250.000' });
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

    describe('cada una con el total que la persona escribió: $10.000.000 y $5.000.000', () => {
      const of = (n: number, amount: string) => run(n, [table('receivables_opening', { receivables: { file: amount, unread: 0, vendix: amount } })]);
      const both = [of(1, '10000000'), of(2, '5000000')];
      const each = [...written('10000000', [1], '2026-12-30T00:00:00.000Z'), ...written('5000000', [2])];

      it('juntas se comparan con los dos', () => {
        const [line] = report({ runs: both, declared: { receivables: each } });
        expect(line).toMatchObject({ status: 'match', origin_text: '$15.000.000', vendix_text: '$15.000.000', difference_text: '$0', origin_from: 'person' });
        expect(line.notes).toEqual(['El total del sistema anterior es la suma de los que escribiste en cada importación.']);
      });

      it('con el de una sola pide el de todas, y nunca lo da por el de las dos', () => {
        const [line] = report({ runs: both, declared: { receivables: written('10000000') } });
        expect(line).toMatchObject({ status: 'no_data', origin: null, difference: null });
        expect(line.notes).toEqual([expect.stringMatching(/solo de una parte de estas importaciones/)]);
      });

      it('el que se escribe con todas juntas manda; el que trae el otro archivo completa el de una', () => {
        const joint = [...each, ...written('16000000', [1, 2], '2026-12-31T10:00:00.000Z')];
        expect(report({ runs: both, declared: { receivables: joint } })[0]).toMatchObject({ origin_text: '$16.000.000', difference_text: '−$1.000.000' });
        const prints = run(2, [table('receivables_opening', { receivables: { file: '5000000', unread: 0, vendix: '5000000' } }, { printed: { receivables: '5000000' } })]);
        expect(report({ runs: [both[0], prints], declared: { receivables: written('10000000') } })[0]).toMatchObject({ status: 'match', origin_text: '$15.000.000' });
      });

      it('el mismo archivo importado dos veces no suma su total dos veces', () => {
        const same = (n: number) => run(n, [table('receivables_opening', { receivables: { file: '100', unread: 0, vendix: '100' } }, { sha256: 'a' })]);
        const [line] = report({ runs: [same(1), same(2)], declared: { receivables: [...written('100', [1], '2026-12-30T00:00:00.000Z'), ...written('100', [2])] } });
        expect(line).toMatchObject({ origin_text: '$100', vendix_text: '$200' });
        expect(line.notes.join(' ')).toContain('un archivo cargado dos veces');
      });
    });

    it('la variante que se reintenta no es otro producto', () => {
      const first = table('products', { products: { file: '1', unread: 0, vendix: '1' } }, { sha256: 'a' });
      const again = table('products', { products: { file: '1', unread: 0, vendix: '1' } }, { sha256: 'a', retry: true });
      expect(report({ runs: [run(1, [first]), run(2, [again])], declared: { products: written('1') } })[0]).toMatchObject({ status: 'match', vendix_text: '1' });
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

  describe('el mismo registro en varios archivos de la migración', () => {
    /** One file of a line, with the rows as the load keeps them. */
    interface Kept extends Omit<StoredRecord, 'said'> { amount: string; out?: string }
    const lineOf = (target: ImportTargetKey) => (target === 'customers' ? 'customers' : target === 'receivables_opening' ? 'receivables' : 'inventory_units');
    const together = (files: { target: ImportTargetKey; rows: Kept[]; vendix: string; total?: string; sha256?: string }[], declared: ReconciliationInput['declared'] = {}) => {
      const rows: RecordRow[] = [];
      const missing: ReconciliationInput['missing'][number][] = [];
      const runs = files.map(({ target, rows: own, vendix, total, sha256 = `f${rows.length}-${seq}` }, i) => {
        const key = lineOf(target);
        const file = own.reduce((sum, row) => sum + Number(row.amount), 0);
        own.forEach(({ amount, out, ...record }, n) => rows.push({ id: `${i + 1}${n + 1}`, run_id: i + 1, file: `${sha256}|s0`, row_number: n + 1, record: { ...record, said: { [key]: amount } }, out: out ? [key] : [] }));
        return run(i + 1, [table(target, { [key]: { file: String(file), unread: 0, vendix } }, { sha256, printed: total ? { [key]: total } : {} })]);
      });
      const repeated = repeatedRecords(rows, runs.map((r) => r.run_id));
      for (const [i, { target, rows: own }] of files.entries()) {
        own.forEach(({ amount, out }, n) => {
          if (out && !repeated.solved.some(({ id }) => id === `${i + 1}${n + 1}`)) missing.push({ line: lineOf(target), outcome: out, code: null, rows: 1, amount });
        });
      }
      return report({ runs, missing, repeated, declared })[0];
    };
    const bill = (n: string, amount: string, more: Partial<Kept> = {}): Kept => ({ own: { k: [n], p: 'ana', d: 'enero' }, amount, ...more });
    const counted = (sku: string, amount: string, move?: 'count' | 'delta'): Kept => ({ stock: { k: [sku] }, place: `${sku}:0:1`, amount, left: { inventory_units: amount, inventory_value: '0' }, ...(move ? { move } : {}) });
    const customer = (n: number, more: Partial<Kept> = {}): Kept => ({ own: { k: [`c${n}`], p: `c${n}` }, entity: String(n), amount: '1', ...more });
    const portfolio = (more: Partial<Kept> = {}, total?: string) => ({ target: 'receivables_opening' as const, total, vendix: '12350000', rows: [bill('FV-1', '12000000'), bill('FV-2', '350000'), bill('FV-3', '50000', { out: 'error', ...more })] });

    it.each([
      ['no traía cliente', { own: { k: ['FV-3'], d: 'enero' } }],
      ['traía otro documento', { own: { k: ['FV-3'], p: 'mal', d: 'enero' } }],
      ['no traía vencimiento', { own: { k: ['FV-3'], p: 'ana' } }],
    ])('la factura que falló porque %s y entró en otro archivo ya no falta', (_why, wrong) => {
      const fixed = { target: 'receivables_opening' as const, vendix: '50000', rows: [bill('FV-3', '50000')] };
      expect(together([portfolio(wrong), fixed])).toMatchObject({ status: 'no_data', vendix_text: '$12.400.000', missing_rows: 0, headline: null });
      // The total of the first file is the one of both: the second one brings nothing else.
      expect(together([portfolio(wrong, '12400000'), fixed])).toMatchObject({ status: 'match', origin_text: '$12.400.000', difference_text: '$0' });
      expect(together([portfolio(wrong), fixed], { receivables: written('12400000', [1, 2]) })).toMatchObject({ status: 'match', missing_rows: 0 });
      expect(together([portfolio(wrong), fixed], { receivables: written('12400000', [1]) })).toMatchObject({ status: 'match', origin_text: '$12.400.000' });
    });

    it('el archivo completo, corregido y vuelto a subir, no suma sus filas ni su total dos veces', () => {
      const whole = { target: 'receivables_opening' as const, total: '12400000', vendix: '50000', rows: [bill('FV-1', '12000000', { out: 'existing' }), bill('FV-2', '350000', { out: 'existing' }), bill('FV-3', '50000')] };
      const line = together([portfolio({}, '12400000'), whole]);
      expect(line).toMatchObject({ status: 'match', origin_text: '$12.400.000', vendix_text: '$12.400.000', missing_rows: 0 });
      expect(line.notes).toEqual(['3 facturas están en más de un archivo o en más de una hoja: cada una cuenta una sola vez, con lo último que cargaste.']);
    });

    it('la que falla en los dos archivos falta una vez; la de otro cliente o de otra cuota no es la misma', () => {
      const again = { target: 'receivables_opening' as const, vendix: '0', rows: [bill('FV-3', '50000', { out: 'error' })] };
      expect(together([portfolio(), again])).toMatchObject({ origin_text: '$12.400.000', difference_text: '−$50.000', missing_rows: 1 });
      for (const own of [{ k: ['FV-3'], p: 'luis', d: 'enero' }, { k: ['FV-3'], p: 'ana', d: 'febrero' }]) {
        const other = { target: 'receivables_opening' as const, vendix: '70000', rows: [bill('FV-3', '70000', { own })] };
        expect(together([portfolio(), other])).toMatchObject({ missing_rows: 1, vendix_text: '$12.420.000', difference_text: '−$50.000' });
      }
    });

    describe('dos asientos con el mismo número y fecha (CE 1 y RC 1 sin su tipo)', () => {
      const entry = (run_id: number, amount: string, out = false): RecordRow => ({
        id: String(run_id), run_id, file: `f${run_id}`, row_number: 1, record: { own: { k: ['1'], d: 'enero' }, said: { 'journal_debit:2026': amount, 'journal_credit:2026': amount } }, out: out ? ['journal_debit:2026', 'journal_credit:2026'] : [],
      });
      const seen = (...rows: RecordRow[]) => {
        const repeated = repeatedRecords(rows, rows.map((row) => row.run_id));
        const missing = rows.filter((row) => row.out.length > 0 && !repeated.solved.some(({ id }) => id === row.id)).map((row) => ({ line: 'journal_debit:2026', outcome: 'error', code: null, rows: 1, amount: row.record.said['journal_debit:2026']! }));
        const runs = rows.map(({ run_id, record, out }) => {
          const amount = record.said['journal_debit:2026']!;
          return run(run_id, [table('journal_entries', { 'journal_debit:2026': { file: amount, unread: 0, vendix: out.length > 0 ? '0' : amount } }, { sha256: `f${run_id}`, printed: { 'journal_debit:2026': amount } })]);
        });
        // `fileOf` of a table is its file and its sheet.
        const chains = repeated.chains.map((chain) => ({ ...chain, said: chain.said.map((said) => ({ ...said, file: `${said.file}|s0` })) }));
        return report({ runs, missing, repeated: { ...repeated, chains } })[0];
      };

      it('con otro total son dos: falla uno y falta, entran los dos y cuadran', () => {
        expect(seen(entry(1, '100', true), entry(2, '250'))).toMatchObject({ status: 'review', origin_text: '$350', vendix_text: '$250', missing_rows: 1 });
        expect(seen(entry(1, '100'), entry(2, '250', true))).toMatchObject({ status: 'review', origin_text: '$350', vendix_text: '$100', missing_rows: 1 });
        expect(seen(entry(1, '100'), entry(2, '250'))).toMatchObject({ status: 'match', origin_text: '$350', vendix_text: '$350' });
      });

      it('con el mismo total es el mismo: corregido deja de faltar, y cargado dos veces no cuadra', () => {
        expect(seen(entry(1, '100', true), entry(2, '100'))).toMatchObject({ status: 'match', origin_text: '$100', missing_rows: 0 });
        expect(seen(entry(1, '100'), entry(2, '100'))).toMatchObject({ status: 'review', origin_text: '$100', vendix_text: '$200' });
      });

      it('las partes de un libro no se comparan entre sí, y la que se reintenta sigue siendo su fila', () => {
        const part = (run_id: number, name: string, out = false): RecordRow => ({ ...entry(run_id, '100', out), file: 'libro', part: name });
        expect(repeatedRecords([part(1, 'a', true), part(2, 'b')], [1, 2]).solved).toEqual([]);
        expect(repeatedRecords([part(1, 'a', true), part(2, 'a')], [1, 2]).solved).toHaveLength(2);
      });
    });

    it('con demasiados registros repetidos lo dice y no da la línea por cuadrada', () => {
      const same = (n: number) => run(n, [table('customers', { customers: { file: '3', unread: 0, vendix: '3' } }, { printed: {} })]);
      const input = { runs: [same(1), same(2)], declared: { customers: written('6', [1, 2]) } };
      expect(report(input)[0].status).toBe('match');
      const [line] = report({ ...input, repeated: { chains: [], solved: [], replaced: {}, over: ['customers'] } });
      expect(line.status).toBe('review');
      expect(line.notes[0]).toContain('más de 60.000 registros repetidos');
    });

    it('lo que se repite se busca una vez por informe, y lo guardado nunca pasa del tope', async () => {
      const cache = new RepeatedCache(3);
      const found = (n: number) => ({ chains: [], replaced: {}, solved: Array.from({ length: n }, (_, i) => ({ id: String(i), line: 'customers' })) });
      const read = jest.fn(async () => found(1));
      await Promise.all([cache.get('a', read), cache.get('a', read)]);
      await cache.get('a', read);
      expect(read).toHaveBeenCalledTimes(1);
      await cache.get('b', async () => found(2));
      await cache.get('a', read);
      expect(read).toHaveBeenCalledTimes(2);
      // What failed is asked again.
      await expect(cache.get('c', async () => Promise.reject(new Error('x')))).rejects.toThrow('x');
      await expect(cache.get('c', async () => found(0))).resolves.toEqual(found(0));
    });

    it('si nada dice cuál de dos facturas es, no resuelve ninguna', () => {
      const two = { target: 'receivables_opening' as const, vendix: '80000', rows: [bill('FV-3', '50000', { own: { k: ['FV-3'], p: 'ana', d: 'enero' } }), bill('FV-3', '30000', { own: { k: ['FV-3'], p: 'luis', d: 'enero' } })] };
      const doubt = { target: 'receivables_opening' as const, vendix: '0', rows: [bill('FV-3', '50000', { out: 'error', own: { k: ['FV-3'], d: 'enero' } })] };
      expect(together([two, doubt])).toMatchObject({ missing_rows: 1, status: 'review' });
    });

    it('dos conteos del mismo producto dejan el último: 9 y 9 son 9, aunque cada archivo traiga su total', () => {
      const count = (amount: string) => ({ target: 'inventory_adjustments' as const, total: amount, vendix: amount, rows: [counted('A', amount, 'count')] });
      expect(together([count('9'), count('9')])).toMatchObject({ status: 'match', origin_text: '9', vendix_text: '9' });
      expect(together([count('9'), count('7')])).toMatchObject({ status: 'match', origin_text: '7', vendix_text: '7' });
      expect(together([count('9'), count('9')], { inventory_units: written('18', [1, 2]) })).toMatchObject({ status: 'review', difference_text: '−9' });
      // A count of only one of them leaves the other one as it was.
      const both = { target: 'inventory_adjustments' as const, total: '14', vendix: '14', rows: [counted('A', '9', 'count'), counted('B', '5', 'count')] };
      expect(together([both, count('7')])).toMatchObject({ status: 'match', origin_text: '12', vendix_text: '12' });
    });

    it('el mismo archivo vuelto a subir con «Conteo»: 500 cargadas y 550 contadas son 550', () => {
      const first = { target: 'products' as const, sha256: 'x', vendix: '500', rows: [counted('A', '500'), { stock: { k: ['B'] }, amount: '50', out: 'error' }] };
      const again = { target: 'products' as const, sha256: 'x', vendix: '550', rows: [counted('A', '500', 'count'), counted('B', '50', 'count')] };
      expect(together([first, again])).toMatchObject({ status: 'no_data', vendix_text: '550', missing_rows: 0 });
      expect(together([first, again], { inventory_units: written('550', [1, 2]) })).toMatchObject({ status: 'match', vendix_text: '550' });
    });

    it('un ajuste se suma a lo que había, y un conteo posterior lo reemplaza', () => {
      const file = (row: Kept) => ({ target: 'inventory_adjustments' as const, vendix: row.amount, rows: [row] });
      expect(together([file(counted('A', '5')), file(counted('A', '3', 'delta'))], { inventory_units: written('8', [1, 2]) })).toMatchObject({ status: 'match', vendix_text: '8' });
      expect(together([file(counted('A', '5')), file(counted('A', '3', 'delta')), file(counted('A', '10', 'count'))], { inventory_units: written('10', [1, 2, 3]) })).toMatchObject({ status: 'match', vendix_text: '10' });
    });

    it('una cuenta abierta por miles de terceros no compara cada fila con todas las demás', () => {
      const n = 8_000;
      const file = (run_id: number, more: Partial<RecordRow> = {}): RecordRow[] =>
        Array.from({ length: n }, (_, i) => ({ id: `${run_id}-${i}`, run_id, file: `f${run_id}`, row_number: i + 1, record: { own: { k: ['130505'], p: `t${i}` }, said: { opening_debit: '10' } }, out: [], ...more }));
      const from = Date.now();
      const { chains, solved } = repeatedRecords([...file(1, { out: ['opening_debit'] }), ...file(2)], [1, 2]);
      const ms = Date.now() - from;
      expect(solved).toHaveLength(n);
      expect(chains.filter((chain) => chain.said.length === 2)).toHaveLength(n);
      // Compared one by one it took 14 s.
      expect(ms).toBeLessThan(3_000);
    });

    it('los mismos 3.420 clientes en dos archivos son 3.420, con uno o con dos totales escritos', () => {
      const all = (outcome?: string) => ({ target: 'customers' as const, vendix: '3420', rows: Array.from({ length: 3420 }, (_, n) => customer(n, outcome ? { out: outcome } : {})) });
      for (const declared of [written('3420', [1, 2]), [...written('3420', [1], '2026-12-30T00:00:00.000Z'), ...written('3420', [2])]]) {
        expect(together([all(), all()], { customers: declared })).toMatchObject({ status: 'match', origin_text: '3.420', vendix_text: '3.420' });
      }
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
    // Its only total is compared: the report is «Cuadra» and no year asks for another one.
    expect(overallStatus(lines)).toBe('match');
    expect(lines[0].notes).toEqual(['El archivo trae un solo total para todos los años: está comparado en «Débitos de todos los años».']);
    expect(overallStatus([...lines, { key: 'customers', status: 'no_data' }])).toBe('no_data');
  });

  it('un libro dividido por periodos se compara con el total del libro entero, también si falta una parte', () => {
    const part = (n: number, year: string, amount: string) =>
      run(n, [table('journal_entries', { [`journal_debit:${year}`]: { file: amount, unread: 0, vendix: amount } }, { whole: 'period_of:1:9', printed: { 'journal_debit:all': '100' } })], 'g');
    const all = (lines: ReturnType<typeof report>) => lines.find((line) => line.key === 'journal_debit:all');
    expect(all(report({ runs: [part(1, '2025', '70'), part(2, '2026', '30')] }))).toMatchObject({ status: 'match', origin_text: '$100', origin_from: 'file_total' });
    const first = report({ runs: [part(1, '2025', '70')] });
    expect(first.map((line) => [line.label, line.status, line.difference_text])).toEqual([['Débitos de 2025', 'no_data', null], ['Débitos de todos los años', 'review', '−$30']]);
  });

  it.each([
    ['products', 'products', '3000', 'El archivo trae 3.000 productos'],
    ['customers', 'customers', '1', 'El archivo trae 1 cliente'],
  ] as const)('%s: contar las filas del archivo no es el total del sistema anterior', (target, key, n, brings) => {
    const all = [run(1, [table(target, { [key]: { file: n, unread: 0, vendix: n } })])];
    const lines = report({ runs: all });
    expect(lines[0]).toMatchObject({ status: 'no_data', origin: null, difference: null });
    expect(lines[0].notes).toEqual([`${brings}, pero no trae el total de tu sistema anterior. Escríbelo para compararlo.`]);
    expect(overallStatus(lines)).toBe('no_data');
    expect(report({ runs: all, declared: { [key]: written(n) } })[0].status).toBe('match');
    expect(report({ runs: all, missing: [{ line: key, outcome: 'error', code: null, rows: 1, amount: '1' }] })[0]).toMatchObject({ status: 'review', difference_text: '−1' });
  });

  it('si el total coincide pero falta una fila, no dice «Cuadra»', () => {
    const [line] = report({
      runs: [run(1, [table('receivables_opening', { receivables: { file: '150', unread: 0, vendix: '100' } }, { printed: { receivables: '100' } })])],
      missing: [{ line: 'receivables', outcome: 'error', code: 'invalid_amount', rows: 1, amount: '50' }],
    });
    expect(line).toMatchObject({ status: 'review', difference_text: '$0', missing_rows: 1 });
    expect(line.notes).toEqual([expect.stringMatching(/^El total coincide aunque falten filas/)]);
  });

  it('un archivo sin costos no le inventa $0 al sistema anterior ni dice que no se pudo leer', () => {
    const value = (vendix: string) => report({ runs: [run(1, [table('products', { inventory_value: { file: null, unread: 0, vendix, silent: 500 } })])] })[0];
    for (const line of [value('0'), value('90')]) {
      expect(line).toMatchObject({ status: 'no_data', origin: null, origin_text: 'Sin dato', difference: null });
      expect(line.notes).toEqual(['El archivo no trae el total de tu sistema anterior. Escríbelo para compararlo.', 'El archivo no trae el costo de 500 filas.']);
    }
  });

  it('si ninguna cifra se pudo leer lo dice, sin tomar $0 como el total de antes', () => {
    const [line] = report({ runs: [run(1, [table('receivables_opening', { receivables: { file: null, unread: 2, vendix: '0' } })])] });
    expect(line).toMatchObject({ status: 'review', origin: null, notes: ['2 filas traen una cifra que no se pudo leer.'] });
  });

  it('el redondeo del costo por gramo se dice y no se confunde con una fila de más', () => {
    const own = { inventory_value: { file: '228999.38', unread: 0, vendix: '229061.25', rounding: '61.87' } };
    expect(report({ runs: [run(1, [table('products', own)])] })[0]).toMatchObject({ status: 'no_data', difference: null });
    const [line] = report({ runs: [run(1, [table('products', own)])], declared: { inventory_value: written('228999.38') } });
    expect(line).toMatchObject({ status: 'review', difference_text: '$61,87' });
    expect(line.notes).toEqual(['$61,87 de más en Vendix son del costo por unidad de inventario, que se guarda con dos decimales.']);
  });

  describe('costos con más de dos decimales: Vendix redondea cada fila (r11)', () => {
    // 3 filas de 1 × 10,125: el archivo suma 30,375 y Vendix guardó 10,13 tres veces.
    const own = (vendix = '30.39') => [run(1, [table('inventory_adjustments', { inventory_value: { file: '30.375', unread: 0, vendix, inexact: 3 } }, { printed: {} })])];

    it('con el total del sistema anterior cuadra y dice de dónde salen los centavos', () => {
      const [line] = report({ runs: own(), declared: { inventory_value: written('30.38') } });
      expect(line).toMatchObject({ status: 'match', origin_text: '$30,38', vendix_text: '$30,39', difference_text: '$0,01' });
      expect(line.notes).toEqual(['$0,01 de diferencia son del redondeo: Vendix guarda el valor de cada fila con dos decimales.']);
    });

    it('sin total no manda a revisar nada', () => {
      expect(report({ runs: own() })[0]).toMatchObject({ status: 'no_data', difference: null });
    });

    it('lo que pasa de medio centavo por fila, o una fila que falta, sigue en «Revisar»', () => {
      expect(report({ runs: own('30.41'), declared: { inventory_value: written('30.38') } })[0]).toMatchObject({ status: 'review', difference_text: '$0,03' });
      const missing = [{ line: 'inventory_value', outcome: 'error', code: null, rows: 1, amount: '0.01' }];
      expect(report({ runs: own(), missing, declared: { inventory_value: written('30.38') } })[0].status).toBe('review');
    });
  });

  it('lo que sobra en los saldos iniciales puede ser la línea de cuadre de Vendix', () => {
    const [line] = report({ runs: [run(1, [table('opening_balances', { opening_debit: { file: '100', unread: 0, vendix: '120' } })])], declared: { opening_debit: written('100') } });
    expect(line.notes.join(' ')).toContain('la línea de cuadre que Vendix agrega a los saldos iniciales');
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
    expect(line).toMatchObject({ difference_text: '−$50', headline: 'Ya estaba en la tienda 1 factura de $20 que esta carga no sumó' });
    expect(line.notes).toContain('Si lo que ya estaba lo cargaste en otra importación, agrégala con «Sumar otras importaciones».');
    expect(line.notes.join(' ')).toContain('$30 de la diferencia');
    expect(line.notes.join(' ')).toContain('filas repetidas, que se cargan una sola vez');
  });

  describe('un archivo que no se pudo leer', () => {
    const file = (id: number, file_name: string, over = {}) => ({ id, file_name, sha256: `h${id}`, origin_ref: null, storage_status: 'stored', ...over });

    it('se dice por su nombre, una vez', () => {
      expect(unreadFiles([file(1, 'productos.xlsx'), file(2, 'clientes.xlsx'), file(3, 'clientes.xlsx')], new Set([1]))).toEqual(['clientes.xlsx']);
      expect(unreadFiles([file(1, 'productos.xlsx')], new Set([1]))).toEqual([]);
    });

    it('deja de decirse si se cambió por otro, se leyó con el mismo nombre o es el mismo archivo; uno que no terminó de subir no cuenta', () => {
      const good = file(2, 'bien.xlsx', { origin_ref: 'replaces_source:1' });
      expect(unreadFiles([file(1, 'con clave.xlsx'), good], new Set([2]))).toEqual([]);
      expect(unreadFiles([file(1, 'clientes.xlsx'), file(2, 'clientes.xlsx')], new Set([2]))).toEqual([]);
      expect(unreadFiles([file(1, 'a.xlsx', { sha256: 'h2' }), file(2, 'b.xlsx')], new Set([2]))).toEqual([]);
      expect(unreadFiles([file(1, 'a.xlsx', { storage_status: 'pending_upload' })], new Set())).toEqual([]);
    });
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

describe('Topes del informe (u6-13)', () => {
  it('las filas del Excel se reparten: diez mil productos no dejan por fuera la factura', () => {
    expect(shareRows([10_000, 1, 40], 10_000)).toEqual([9_959, 1, 40]);
    expect(shareRows([30_000, 20_000], 10_000)).toEqual([5_000, 5_000]);
    expect(shareRows([3, 2], 10)).toEqual([3, 2]);
  });

  it('el tiempo es de todas las lecturas juntas, no de cada una', async () => {
    jest.useFakeTimers();
    try {
      const given: string[] = [];
      const step = withinBudget({ $executeRaw: ((_sql: TemplateStringsArray, ms: string) => (given.push(ms), Promise.resolve(0))) as never }, 30_000);
      const slow = async () => jest.advanceTimersByTime(20_000);
      await step(slow);
      await step(slow);
      await expect(step(slow)).rejects.toThrow('30000 ms');
      expect(given).toEqual(['30000', '10000']);
    } finally {
      jest.useRealTimers();
    }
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

  it('«Valor total» en una lista con precios de venta puede ser lo que se vendería: no se toma como costo', () => {
    const columns = [{ column_index: 0, field: 'base_price' }, { column_index: 1, header: 'Valor total', field: null }, { column_index: 2, header: 'Costo total', field: null }];
    expect(of('products', columns, { 1: '900' })).toEqual({});
    expect(of('products', columns, { 1: '900', 2: '600' })).toEqual({ inventory_value: '600' });
  });

  it('con «Valor total» y «Costo total» vale el costo, en cualquier orden; si dos dicen cifras distintas, ninguna', () => {
    const columns = (...headers: string[]) => headers.map((header, column_index) => ({ column_index, header, field: null }));
    expect(of('products', columns('Costo total', 'Valor total'), { 0: '100', 1: '200' })).toEqual({ inventory_value: '100' });
    expect(of('products', columns('Valor total', 'Costo total'), { 0: '200', 1: '100' })).toEqual({ inventory_value: '100' });
    expect(of('products', columns('Valor total', 'Valor inventario'), { 0: '200', 1: '100' })).toEqual({});
    expect(of('products', columns('Valor total', 'Valor inventario'), { 0: '200', 1: '200' })).toEqual({ inventory_value: '200' });
  });

  it('el total de unidades: sin decimales de más de Excel, y leído como su columna cuando «38,125» puede ser dos cosas', () => {
    const columns = [{ column_index: 0, field: 'stock_quantity' }];
    expect(of('products', columns, { 0: '0.30000000000000004' })).toEqual({ inventory_units: '0.3' });
    const kilos = { row_number: 9, values: { 0: '38125' }, texts: { 0: '38,125' } };
    const read = (units?: string | null) => printedLines('products', columns, kilos, { plans_repeat: false, lines: [], units });
    expect([read('38.125'), read(null), read()]).toEqual([{ inventory_units: '38.125' }, {}, { inventory_units: '38125' }]);
    expect(unitsTotalText('products', columns, kilos, [])).toBe('38,125');
    expect(unitsTotalText('products', columns, kilos, [{ op: 'parse', col: 0, decimal: ',' }])).toBeNull();
    expect(unitsTotalText('products', columns, { ...kilos, texts: { 0: '24,5' } }, [])).toBeNull();
  });

  it('las bodegas de la organización también leen el suyo', () => {
    expect(of('org_inventory_adjustments', [{ column_index: 0, field: 'quantity' }, { column_index: 1, header: 'Valor total', field: null }], { 0: '30', 1: '900' })).toEqual({ inventory_units: '30', inventory_value: '900' });
  });

  it('se lee con los decimales que la persona dijo después, como sus filas', () => {
    const read = (decimal: string) =>
      printedLines('receivables_opening', [{ column_index: 2, field: 'balance' }], { row_number: 9, values: { 2: '12400' }, texts: { 2: '12.400' } }, { plans_repeat: false, lines: [], layout_ops: [{ op: 'parse', col: 2, decimal }] });
    expect([read(','), read('.')]).toEqual([{ receivables: '12400' }, { receivables: '12.4' }]);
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
