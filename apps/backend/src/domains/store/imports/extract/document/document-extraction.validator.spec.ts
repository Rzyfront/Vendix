/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from 'crypto';
import { IMPORT_TARGET_PERMISSIONS } from '../../contracts/imports-contract';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { ImportRunAccessService } from '../../staging/import-run-access.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingDecisionsService } from '../../staging/import-staging-decisions.service';
import { ImportStagingValidationService } from '../../staging/import-staging-validation.service';
import { ImportStagingWriterService, type StagingExtractedRow } from '../../staging/import-staging-writer.service';
import { ImportStagingService } from '../../staging/import-staging.service';
import {
  MemoryDb,
  MemoryStagingRepository,
  asUser,
  fakeHandler,
  fakeRegistry,
  memoryPrisma,
} from '../../staging/testing/staging-memory.double';
import {
  DOCUMENT_DOUBT_CODES,
  IMPORT_AI_LOW_ROW_CONFIDENCE,
  IMPORT_AI_ROW_DOUBTS,
  IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE,
  documentAmount,
  documentFigure,
  documentTotalDigest,
  isDocumentTable,
  manualPageLocator,
  summaryKind,
  validateDocumentExtraction,
  type DocumentCheckRow,
  type DocumentCheckTable,
} from './document-extraction.validator';

/**
 * u4-03 · what was read from a document is checked before it is loaded
 * (§7.2 E4, §7.5): each rule by itself, and then over the staging, where the
 * printed total that does not match keeps the run from being confirmed.
 */

// ─── The rules ──────────────────────────────────────────────────────────────

const LINES = ['Producto', 'Cantidad', 'Valor unitario', 'Valor total'];
const TWO_LINES = [
  ['Arroz Diana', '10', '100.000', '1.000.000'],
  ['Aceite Premier', '5', '41.000', '205.000'],
];

let tableNumber = 0;
function table(
  headers: string[],
  rows: string[][],
  over: Partial<DocumentCheckTable> & { row?: (index: number) => Partial<DocumentCheckRow> } = {},
): DocumentCheckTable {
  const { row: patch, ...rest } = over;
  const id = `t${++tableNumber}`;
  const page = over.page ?? 1;
  return {
    id,
    page,
    included: true,
    photo: false,
    header: null,
    columns: headers.map((header, i) => ({ ref: String(i), header, field: null })),
    rows: rows.map((cells, i) => {
      const values = Object.fromEntries(cells.map((c, k) => [String(k), c]));
      return {
        id: `${id}-r${i + 1}`,
        row_number: i + 1,
        page,
        values,
        read: values,
        excluded: false,
        edited: new Set<string>(),
        uncertain: [],
        unrecovered: [],
        ...patch?.(i),
      };
    }),
    ...rest,
  };
}

const header = (pairs: Record<string, string>) => Object.entries(pairs).map(([key, value]) => ({ key, value }));
const check = (...tables: DocumentCheckTable[]) => {
  const result = validateDocumentExtraction(tables);
  return {
    ...result,
    view: (t = tables[0]) => result.tables.get(t.id)!,
    total: (t = tables[0]) => result.tables.get(t.id)!.total,
    doubts: (index: number, t = tables[0]) => result.rows.get(t.rows[index].id)!.doubts,
    confidence: (index: number, t = tables[0]) => result.rows.get(t.rows[index].id)!.confidence,
  };
};

describe('u4-03 · validateDocumentExtraction', () => {
  it('el IVA de una factura de compra se toma del campo cuando el encabezado no lo dice (u4-07)', () => {
    const t = table(
      ['Ref.', 'Cant.', 'Costo', 'Gravamen', 'Total'],
      [['CAM-1', '2', '25.000', '19', '50.000'], ['PAN-1', '1', '60.000', '19', '60.000']],
      { header: header({ Total: '$ 130.900' }) },
    );
    expect(check(t).total()).toMatchObject({ balanced: false, difference: 20_900 });
    t.columns = t.columns.map((c, i) => ({ ...c, field: ['sku', 'quantity', 'unit_cost', 'tax_rate', 'amount'][i] }));
    expect(check(t).total()).toMatchObject({ balanced: true, expected: 130_900, difference: 0 });
  });

  it('el cuadro que el módulo aparta no suma líneas, pero sus cifras cuentan; una copia no cuenta en nada (u5-26)', () => {
    const lines = () => table(LINES, [['Camisa', '1', '100', '100']], { header: header({ Total: '90' }) });
    const box = (over: Partial<DocumentCheckTable>) => table(['Tarifa', 'Costo', 'Total'], [['Gravado', '100', '19'], ['Descuento', '', '10']], over);
    expect(check(lines(), box({})).total()).toMatchObject({ balanced: false });
    expect(check(lines(), box({ included: false })).total()).toMatchObject({ balanced: true, lines: 100, printed: 90 });
    const copy = table(LINES, [['Camisa', '1', '100', '100']], { header: header({ 'Factura No': 'FC-1', Total: '900' }), included: false, copy: true });
    const plain = table(LINES, [['Camisa', '1', '100', '100']], { header: header({ 'Factura No': 'FC-1', Total: '100' }) });
    const result = check(plain, copy);
    expect(result.totals.map((t) => t.table_ids)).toEqual([[plain.id]]);
    expect([result.total()?.balanced, result.total(copy)]).toEqual([true, undefined]);
  });

  describe('números y fechas locales', () => {
    it('lee las cifras como las imprime un documento colombiano', () => {
      expect(documentAmount('$ 1.250.000')).toBe(1_250_000);
      expect(documentAmount('1.250.000,50 COP')).toBe(1_250_000.5);
      expect(documentAmount('1.250.000 pesos m/cte')).toBe(1_250_000);
      expect(documentAmount('Arroz')).toBeNull();
      expect(documentAmount('')).toBeNull();
      expect([1_250_000, 45_000.5, -1205, 999, 0].map(documentFigure)).toEqual(['1.250.000', '45.000,5', '-1.205', '999', '0']);
    });

    it('una cifra o una fecha que no se entiende deja la celda con duda y su motivo', () => {
      const t = table(
        ['Producto', 'Fecha', 'Valor total'],
        [
          ['Arroz', '03/12/2026', '12.500'],
          ['Aceite', '31/02/2026', '1Z.5OO'],
          ['Panela', '05/12/2026', '8.000'],
          ['Café', '06/12/2026', '9.000'],
        ],
      );
      const r = check(t);
      expect(r.doubts(0)).toEqual([]);
      expect(r.confidence(0)).toBeNull();
      expect(r.doubts(1)).toEqual(
        expect.arrayContaining([
          { column: '1', code: 'invalid_date', message: 'No se entiende como fecha' },
          { column: '2', code: 'invalid_number', message: 'No se entiende como número' },
        ]),
      );
      expect(r.confidence(1)).toBe(IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE);
      expect(r.view().doubtful_rows).toBe(1);
    });
  });

  describe('DV del NIT', () => {
    it('marca el NIT cuyo dígito de verificación no corresponde', () => {
      const r = check(table(['Cliente', 'NIT'], [['Exito', '890900608-9'], ['Otro', '890900608-1']]));
      expect(r.doubts(0)).toEqual([]);
      expect(r.doubts(1)).toEqual([
        { column: '1', code: 'nit_dv_mismatch', message: 'El dígito de verificación no corresponde a este NIT' },
      ]);
    });

    it('también en los datos del documento, sin bloquear', () => {
      const r = check(table(LINES, TWO_LINES, { header: header({ NIT: '890900608-1', Fecha: '40/13/2026', 'Fecha de vencimiento': '15/12/2026' }) }));
      expect(r.view().header_doubts).toEqual([
        expect.objectContaining({ key: 'NIT', code: 'nit_dv_mismatch' }),
        expect.objectContaining({ key: 'Fecha', code: 'invalid_date' }),
      ]);
      expect(r.totals).toEqual([]);
    });
  });

  describe('cuadre con el total impreso', () => {
    it('muestra la diferencia entre el total impreso y la suma de las líneas', () => {
      const t = table(LINES, TWO_LINES, { header: header({ Total: '$ 1.250.000' }) });
      const total = check(t).total()!;
      expect(total).toMatchObject({ balanced: false, printed: 1_250_000, lines: 1_205_000, line_count: 2, difference: 45_000 });
      expect(total.message).toBe('El total impreso (1.250.000) no coincide con la suma de las líneas (1.205.000). Diferencia: 45.000.');
    });

    it('con descuento por línea, el IVA de cada línea es sobre su valor ya descontado (u5-26)', () => {
      const titles = ['Producto', 'Cantidad', 'Valor unitario', 'Descuento %', 'IVA %'];
      const rows = [['Arroz Diana', '10', '1.000', '10', '19']];
      expect(check(table(titles, rows, { header: header({ Total: '10.710' }) })).total()).toMatchObject({ balanced: true });
      expect(check(table(titles, rows, { header: header({ Total: '12.500' }) })).total()).toMatchObject({ balanced: false });
    });

    it('cuadra directo, y con IVA, descuento, flete y retención impresos aparte', () => {
      const total = (pairs: Record<string, string>) => check(table(LINES, TWO_LINES, { header: header(pairs) })).total();
      expect(total({ Total: '1.205.000' })).toMatchObject({ balanced: true, adjustments: [], message: null, difference: 0 });
      expect(total({ Subtotal: '1.205.000', 'IVA 19%': '228.950', 'Total a pagar': '1.433.950' })).toMatchObject({
        balanced: true,
        adjustments: [{ kind: 'tax', amount: 228_950 }],
      });
      expect(total({ Descuento: '5.000', Flete: '20.000', Retefuente: '30.000', Total: '1.190.000' })!.adjustments).toEqual([
        { kind: 'discount', amount: -5000 },
        { kind: 'freight', amount: 20_000 },
        { kind: 'withholding', amount: -30_000 },
      ]);
      for (const label of ['Descuento comercial', 'Descuento global', 'Descuento general', 'Total descuentos globales']) {
        expect(total({ [label]: '5.000', Total: '1.200.000' })).toMatchObject({ balanced: true, adjustments: [{ kind: 'discount', amount: -5000 }] });
      }
      // The total itself was misread, although the subtotal matches the lines.
      expect(total({ Subtotal: '1.205.000', IVA: '228.950', Total: '1.488.950' })).toMatchObject({ balanced: false, difference: 55_000 });
    });

    it('sin total impreso compara con el subtotal; sin ninguno no hay nada que cuadrar', () => {
      expect(check(table(LINES, TWO_LINES, { header: header({ Subtotal: '1.300.000' }) })).total()).toMatchObject({ against: 'subtotal', balanced: false, difference: 95_000 });
      expect(check(table(LINES, TWO_LINES)).total()).toBeUndefined();
      expect(check(table(['Producto', 'Marca'], [['Arroz', 'Diana']], { header: header({ Total: '5.000' }) })).total()).toBeUndefined();
    });

    it('sin columna de total usa cantidad × precio, con el IVA de cada línea y el redondeo del papel', () => {
      const t = table(['Cant', 'Descripción', 'Vr. Unitario', 'IVA %'], [['3', 'Arroz', '3.333,33', '19'], ['2', 'Sal', '1.000', '0']], {
        header: header({ Total: '13.900' }),
      });
      expect(check(t).total()).toMatchObject({ balanced: true, adjustments: [{ kind: 'tax', amount: 1900 }] });
    });

    it('«Cant · Descripción · Valor»: el valor puede ser el de una unidad', () => {
      const rows = [['3', 'Arroz', '5.000'], ['2', 'Sal', '1.000']];
      expect(check(table(['Cant', 'Descripción', 'Valor'], rows, { header: header({ Total: '17.000' }) })).total()!.balanced).toBe(true);
      expect(check(table(['Cant', 'Descripción', 'Valor'], rows, { header: header({ Total: '6.000' }) })).total()!.balanced).toBe(true);
      expect(check(table(['Cant', 'Descripción', 'Valor'], rows, { header: header({ Total: '19.000' }) })).total()!.balanced).toBe(false);
    });

    it('el total que la persona escribe en los datos del documento manda sobre el leído', () => {
      const stored = { detected: header({ Total: '1.250.000' }), assigned: { total: { value: '1205000' } } };
      expect(check(table(LINES, TWO_LINES, { header: stored })).total()!.balanced).toBe(true);
    });

    it('la fila «TOTAL» de la tabla no se suma: dice el total, aunque se excluya', () => {
      const rows = [...TWO_LINES, ['TOTAL', '', '', '1.250.000']];
      const r = check(table(LINES, rows));
      expect(r.total()).toMatchObject({ balanced: false, printed: 1_250_000, lines: 1_205_000 });
      expect(r.doubts(2)).toEqual([
        { column: null, code: DOCUMENT_DOUBT_CODES.summary, message: 'Parece un total del documento, no una línea: exclúyela para no cargarla' },
        { column: '3', code: DOCUMENT_DOUBT_CODES.total, message: 'No cuadra con el total impreso: 1.250.000 vs 1.205.000' },
      ]);
      const excluded = check(table(LINES, rows, { row: (i) => ({ excluded: i === 2 }) }));
      expect(excluded.total()).toMatchObject({ balanced: false, printed: 1_250_000 });
      expect(excluded.doubts(2)).toEqual([]);
    });

    it('un gasto llamado «Transporte» es una línea, no un cargo del documento', () => {
      const r = check(table(['Concepto', 'Valor'], [['Transporte', '20.000'], ['Almuerzo', '30.000'], ['Total', '50.000']]));
      expect(r.total()).toMatchObject({ balanced: true, lines: 50_000, line_count: 2 });
      expect(r.doubts(0)).toEqual([]);
      const single = check(table(['Concepto', 'Valor'], [['Transporte', '20.000'], ['Total', '20.000']]));
      expect(single.total()).toMatchObject({ balanced: true, line_count: 1 });
    });

    it('el cuadro de totales leído como otra tabla cuenta para el mismo documento', () => {
      const lines = table(LINES, TWO_LINES);
      const box = table(['Concepto', 'Valor'], [['Subtotal', '1.205.000'], ['IVA 19%', '228.950'], ['Total', '1.433.950']]);
      expect(check(lines, box).total(lines)).toMatchObject({ balanced: true, lines: 1_205_000 });
    });

    it('una factura de varias páginas suma todas sus líneas; otra factura del mismo PDF va aparte', () => {
      const first = table(LINES, [TWO_LINES[0]], { page: 1, header: header({ 'Factura No.': 'FE-1', Total: '1.205.000' }) });
      const second = table(LINES, [TWO_LINES[1]], { page: 2 });
      const other = table(LINES, [['Sal', '1', '900', '900']], { page: 3, header: header({ 'Factura No.': 'FE-2', Total: '1.000' }) });
      const r = check(first, second, other);
      expect(r.total(second)).toMatchObject({ balanced: true, line_count: 2 });
      expect(r.total(other)).toMatchObject({ balanced: false, difference: 100 });
      expect(r.totals.map((t) => t.table_ids)).toEqual([[first.id, second.id], [other.id]]);
    });

    it('lo excluido y lo que no se importa deja de sumar', () => {
      const h = header({ Total: '1.205.000' });
      expect(check(table(LINES, TWO_LINES, { header: h, row: (i) => ({ excluded: i === 1 }) })).total()).toMatchObject({ balanced: false, difference: 205_000 });
      expect(check(table(LINES, TWO_LINES, { header: h, included: false })).total()).toBeUndefined();
    });

    describe('qué cifra de la fila «TOTAL» es dinero', () => {
      const stock = [['Arroz', '10', '2.000'], ['Sal', '5', '1.000']];
      const of = (headers: string[], total: string[], rows = stock) => check(table(headers, [...rows, total]));

      it('un total de unidades no se compara con el valor de las líneas', () => {
        const r = of(['Producto', 'Cantidad', 'Costo unitario'], ['TOTAL', '15', '']);
        expect(r.total()).toBeUndefined();
        expect(r.totals).toEqual([]);
        // Still not a line: it asks to be taken out.
        expect(r.doubts(2).map((d) => [d.column, d.code])).toEqual([[null, DOCUMENT_DOUBT_CODES.summary]]);
        expect(of(['Producto', 'Existencia', 'Precio'], ['TOTAL', '15', '']).total()).toBeUndefined();
        expect(of(['Producto', 'Cantidad', 'Costo unitario'], ['TOTAL', '15', '3.000']).total()).toBeUndefined();
        const withValue = stock.map((r2, i) => [...r2, ['20.000', '5.000'][i]]);
        expect(of(['Producto', 'Cantidad', 'Costo unitario', 'Valor total'], ['TOTAL', '15', '', ''], withValue).total()).toBeUndefined();
        expect(of(['Producto', 'Peso', 'Cantidad', 'Precio'], ['TOTAL', '35', '', ''], [['Arroz', '20', '10', '2.000'], ['Sal', '15', '5', '1.000']]).total()).toBeUndefined();
      });

      it('el valor sí se compara, aunque lo impriman bajo el precio o al lado de las unidades', () => {
        const headers = ['Producto', 'Cantidad', 'Costo unitario'];
        expect(of(headers, ['TOTAL', '', '25.000']).total()).toMatchObject({ balanced: true });
        expect(of(headers, ['TOTAL', '15', '26.000']).total()).toMatchObject({ balanced: false, printed: 26_000, difference: 1000 });
        expect(of(headers, ['TOTAL', '$ 26.000', '']).total()).toMatchObject({ balanced: false, printed: 26_000 });
      });

      it('«Total: 1» en los datos es el conteo de registros', () => {
        const one = (value: string) => check(table(['Cliente', 'Valor'], [['Ana', '50.000']], { header: header({ Total: value }) })).total();
        expect(one('1')).toBeUndefined();
        expect(one('$ 1')).toMatchObject({ balanced: false });
        expect(one('60.000')).toMatchObject({ balanced: false, difference: 10_000 });
      });
    });

    it('la propina y otros cargos explican el total', () => {
      const rows = [['Almuerzo', '2', '15.000']];
      const total = (pairs: Record<string, string>) => check(table(['Plato', 'Cantidad', 'Precio'], rows, { header: header(pairs) })).total();
      expect(total({ 'Propina voluntaria (10%)': '3.000', Total: '33.000' })).toMatchObject({ balanced: true, adjustments: [{ kind: 'charge', amount: 3000 }] });
      // Suggested, but not charged.
      expect(total({ 'Propina sugerida': '3.000', Total: '30.000' })).toMatchObject({ balanced: true, adjustments: [] });
    });

    describe('un total que cuadra no tapa a otro que no', () => {
      const of = (pairs: Record<string, string>, ...totals: string[][]) => check(table(LINES, [...TWO_LINES, ...totals], { header: header(pairs) }));

      it.each<[string, Record<string, string>, string[][], number]>([
        ['fila TOTAL que cuadra y total a pagar mayor', { 'Total a pagar': '3.900.000' }, [['TOTAL', '', '', '1.205.000']], 2_695_000],
        ['valor total que cuadra e IVA sin leer', { 'Valor total': '1.205.000', 'Total a pagar': '1.433.950' }, [], 228_950],
        ['el que no cuadra va primero', { 'Total a pagar': '1.500.000', 'Valor total': '1.205.000' }, [], 295_000],
        ['las dos en filas', {}, [['TOTAL', '', '', '1.205.000'], ['TOTAL A PAGAR', '', '', '1.433.950']], 228_950],
        ['un «Total» mayor, sin decir que es a pagar', { Total: '9.000.000' }, [['TOTAL', '', '', '1.205.000']], 7_795_000],
        ['un total a pagar menor', { Total: '1.205.000', 'Total a pagar': '1.105.000' }, [], -100_000],
      ])('%s', (_, pairs, rows, difference) => {
        expect(of(pairs, ...rows).total()).toMatchObject({ balanced: false, lines: 1_205_000, difference });
      });

      it('uno menor que no es el de pagar queda con duda, sin bloquear', () => {
        const r = of({ 'Valor total': '1.205.000', 'Total compra': '900.000' });
        expect(r.total()).toMatchObject({ balanced: true });
        expect(r.view().header_doubts).toEqual([expect.objectContaining({ key: 'Total compra', code: DOCUMENT_DOUBT_CODES.other_total })]);
      });

      it('lo ya pagado no abre una diferencia', () => {
        expect(of({ Total: '1.205.000', Anticipo: '500.000', 'Total a pagar': '705.000' }).total()).toMatchObject({ balanced: true, printed: 705_000 });
        expect(of({ Total: '1.205.000', 'Total a pagar': '0' }).total()).toMatchObject({ balanced: true, printed: 1_205_000 });
      });

      it('el total a pagar de una página no compite con el del documento', () => {
        const one = table(LINES, [TWO_LINES[0]], { page: 1, header: header({ 'Factura No.': 'FE-1', 'Total a pagar': '1.000.000' }) });
        const two = table(LINES, [TWO_LINES[1]], { page: 2, header: header({ 'Factura No.': 'FE-1', 'Total a pagar': '1.205.000' }) });
        expect(check(one, two).totals.map((t) => [t.total.balanced, t.total.printed])).toEqual([[true, 1_205_000]]);
      });
    });

    describe('el rótulo y la cifra en una sola celda', () => {
      const of = (...rows: string[][]) => check(table(LINES, [...TWO_LINES, ...rows]));
      const SAID = [
        'Total: $ 1.250.000', 'Total a pagar: 1.250.000', 'TOTAL $ 1.250.000', 'Total factura: $ 1.250.000', 'TOTAL 1.250.000', 'Total - 1.250.000',
        'Total: 1250000', 'TOTAL A PAGAR COP 1.250.000', 'Total: 1.250.000 pesos m/cte', 'Total: $ 1 250 000', 'Total (IVA incluido): $1.250.000,00',
      ];
      it.each(SAID)('«%s»: bajo el producto o bajo el valor', (text) => {
        for (const [row, column] of [[[text, '', '', ''], '0'], [['', '', '', text], '3']] as [string[], string][]) {
          const r = of(row);
          expect(r.total()).toMatchObject({ balanced: false, printed: 1_250_000, lines: 1_205_000, difference: 45_000 });
          expect(r.doubts(2).map((d) => [d.column, d.code])).toEqual([[null, DOCUMENT_DOUBT_CODES.summary], [column, DOCUMENT_DOUBT_CODES.total]]);
        }
      });

      it('con las unidades al lado, la cifra del rótulo es el total', () => {
        expect(of(['Total: $ 1.250.000', '15', '', '']).total()).toMatchObject({ balanced: false, printed: 1_250_000 });
      });

      it('con más texto en la fila, el total se sigue viendo', () => {
        for (const row of [['TOTAL', '15 und', '', '1.250.000'], ['Son: un millón doscientos cincuenta mil', '', 'TOTAL', '1.250.000'], ['Observaciones: ninguna', '', '', 'Total: $ 1.250.000']]) {
          expect(of(row).total()).toMatchObject({ balanced: false, printed: 1_250_000, lines: 1_205_000 });
        }
        // A line with its quantity and its price, whatever its name.
        const brand = check(table(['Producto', 'Marca', 'Cantidad', 'Precio'], [['Crema dental', 'Total', '2', '5.000']]));
        expect(brand.doubts(0)).toEqual([]);
      });

      it('el subtotal, el IVA y el total, cada uno en su celda', () => {
        const box = (total: string) => [['Subtotal: $ 1.205.000', '', '', ''], ['IVA 19%: $ 228.950', '', '', ''], [`Total: ${total}`, '', '', '']];
        expect(of(...box('$ 1.433.950')).total()).toMatchObject({ balanced: true, line_count: 2, adjustments: [{ kind: 'tax', amount: 228_950 }] });
        expect(of(...box('$ 1.488.950')).total()).toMatchObject({ balanced: false, difference: 55_000 });
        const lines = table(LINES, TWO_LINES);
        const apart = table(['Columna 1'], [['Subtotal 1.205.000'], ['IVA (19%) 228.950 COP'], ['Total 1.488.950 COP']]);
        expect(check(lines, apart).total(lines)).toMatchObject({ balanced: false, difference: 55_000 });
      });

      it('un número suelto no es dinero, y una fecha no es una cifra', () => {
        for (const text of ['Total 15', 'Total: 15', 'Total: 2', 'Total factura 1234', 'Total productos: 2', 'Total a 31/12/2026', 'Total a 31-12-2026']) {
          expect(of([text, '', '', '']).total()).toBeUndefined();
        }
        // A product with its size, even without its figures.
        const bag = of(['Bolsa 500', '', '', '']);
        expect(bag.doubts(2)).toEqual([]);
      });

      it('un total que no se reconoce se compara si es el único; si hay otro, deja la duda', () => {
        const alone = of(['Total bodega norte $ 1.250.000', '', '', '']);
        expect(alone.total()).toMatchObject({ balanced: false, difference: 45_000 });
        expect(alone.doubts(2).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.total]);
        const next = of(['Total bodega norte $ 1.100.000', '', '', ''], ['Total: $ 1.205.000', '', '', '']);
        expect(next.total()).toMatchObject({ balanced: true });
        expect(next.doubts(2).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.unknown_total]);
      });
    });

    it('un IVA que las líneas ya incluyen no se suma otra vez', () => {
      const of = (Total: string) =>
        check(table(['Producto', 'Valor total'], [['Arroz', '11.900'], ['Sal', '11.900']], { header: header({ Subtotal: '20.000', IVA: '3.800', Total }) })).total();
      expect(of('23.800')).toMatchObject({ balanced: true, adjustments: [] });
      expect(of('27.600')).toMatchObject({ balanced: false, expected: 23_800, difference: 3800 });
    });

    it('el ajuste al peso y el impuesto a las bolsas explican el total', () => {
      const of = (pairs: Record<string, string>) => check(table(LINES, TWO_LINES, { header: header(pairs) })).total();
      expect(of({ 'Ajuste al peso': '50', Total: '1.205.050' })).toMatchObject({ balanced: true });
      expect(of({ 'Ajuste al peso': '-50', Total: '1.204.950' })).toMatchObject({ balanced: true });
      expect(of({ 'Impuesto bolsas': '100', Total: '1.205.100' })).toMatchObject({ balanced: true, adjustments: [{ kind: 'tax', amount: 100 }] });
    });

    describe('varias facturas leídas como una', () => {
      const PLAIN = ['Producto', 'Cantidad', 'Valor unitario', 'Valor total'];
      const one = ['Arroz', '1', '1.000', '1.000'];
      const two = ['Sal', '2', '1.000', '2.000'];
      const flat = (a: string, b: string) => [...header({ 'Factura No.': 'FE-1', Total: a }), ...header({ 'Factura No.': 'FE-2', Total: b })];

      it('un solo encabezado con las dos: cada tabla se compara con su total', () => {
        const [first, second] = [table(PLAIN, [one], { page: 1, header: flat('1.000', '2.000') }), table(PLAIN, [two], { page: 2 })];
        const r = check(first, second);
        expect(r.totals.map((t) => [t.table_ids, t.total.balanced, t.total.printed])).toEqual([[[first.id], true, 1000], [[second.id], true, 2000]]);
      });

      it('la que no cuadra se dice sola, sin culpar a la otra', () => {
        const [first, second] = [table(PLAIN, [one], { page: 1, header: flat('1.000', '2.500') }), table(PLAIN, [two], { page: 2 })];
        const r = check(first, second);
        expect(r.total(first)).toMatchObject({ balanced: true });
        expect(r.total(second)).toMatchObject({ balanced: false, printed: 2500, lines: 2000, difference: 500 });
      });

      it('en una sola tabla se comparan los totales sumados', () => {
        expect(check(table(PLAIN, [one, two], { header: flat('1.000', '2.000') })).total()).toMatchObject({ balanced: true });
        const wrong = check(table(PLAIN, [one, two], { header: flat('1.000', '2.500') })).total()!;
        expect(wrong.message).toBe('La suma de los totales impresos (3.500) no coincide con la suma de las líneas (3.000). Diferencia: 500.');
      });

      it('si no se sabe de cuál es el total, no afirma una diferencia y deja la duda', () => {
        const pairs = [...header({ 'Factura No.': 'FE-1' }), ...header({ 'Factura No.': 'FE-2', Total: '2.000' })];
        const r = check(table(PLAIN, [one, two], { header: pairs }));
        expect(r.totals).toEqual([]);
        expect(r.view().header_doubts).toEqual([expect.objectContaining({ key: 'Total', code: DOCUMENT_DOUBT_CODES.unassigned_total })]);
      });

      it('recibos sin número: cada uno con su total, en la tabla o en los datos, aunque sean iguales', () => {
        const receipt = (line: string[], page: number, total: string) => table(PLAIN, [line, ['Total', '', '', total]], { page });
        expect(check(receipt(one, 1, '1.000'), receipt(two, 2, '2.000')).totals.map((t) => t.total.balanced)).toEqual([true, true]);
        expect(check(receipt(one, 1, '1.000'), receipt(two, 2, '2.300')).totals.map((t) => t.total.difference)).toEqual([0, 300]);
        const same = (page: number) => table(PLAIN, [one], { page, header: header({ Total: '1.000' }) });
        expect(check(same(1), same(2)).totals.map((t) => t.total.balanced)).toEqual([true, true]);
      });

      it('una factura de dos páginas que repite su encabezado sigue siendo una', () => {
        const page = (n: number, line: string[]) => table(PLAIN, [line], { page: n, header: header({ 'Factura No.': 'FE-1', Total: '3.500' }) });
        const r = check(page(1, one), page(2, two));
        expect(r.totals).toHaveLength(1);
        expect(r.totals[0].total).toMatchObject({ balanced: false, printed: 3500, lines: 3000 });
      });
    });

    describe('cada proveedor rotula el total a su manera', () => {
      const LABELS = [
        'Valor total a pagar', 'Total neto a pagar', 'Total a pagar COP', 'Total a pagar (COP)', 'Total factura COP', 'Valor total factura', 'Total Factura de Venta',
        'Monto total', 'Total compra', 'Total venta', 'Total a cancelar', 'Total remisión', 'Total facturado', 'Total con IVA', 'TOTAL IVA INCLUIDO', 'Valor a pagar', 'Valor factura',
      ];
      it.each(LABELS)('«%s», en los datos y en la fila', (label) => {
        const inHeader = check(table(LINES, TWO_LINES, { header: header({ [label]: '$ 1.250.000' }) }));
        expect(inHeader.total()).toMatchObject({ balanced: false, printed: 1_250_000, difference: 45_000 });
        const inRow = check(table(LINES, [...TWO_LINES, [label.toUpperCase(), '', '', '1.250.000']]));
        expect(inRow.total()).toMatchObject({ balanced: false, lines: 1_205_000, difference: 45_000 });
        expect(inRow.doubts(2).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.total]);
      });

      it('con el subtotal bien leído, el total que no cuadra no se da por bueno', () => {
        const total = (pairs: Record<string, string>) => check(table(LINES, TWO_LINES, { header: header(pairs) })).total();
        expect(total({ Subtotal: '1.205.000', 'Monto total': '1.999.000' })).toMatchObject({ balanced: false, printed: 1_999_000 });
        expect(total({ Subtotal: '1.205.000', IVA: '228.950', 'VALOR TOTAL A PAGAR': '1.488.950' })).toMatchObject({ balanced: false, difference: 55_000 });
        // «Total compra» before the VAT is its subtotal.
        expect(total({ 'Total compra': '1.205.000', IVA: '228.950', 'Total a pagar': '1.488.950' })).toMatchObject({ balanced: false, printed: 1_488_950, difference: 55_000 });
        expect(total({ 'Total compra': '1.205.000', IVA: '228.950', 'Total a pagar': '1.433.950' })).toMatchObject({ balanced: true });
      });

      it('lo que suena a total junto a otro que sí cuadra deja la duda, sin bloquear', () => {
        const inHeader = check(table(LINES, TWO_LINES, { header: header({ Total: '1.205.000', 'Total bodega norte': '1.150.000', 'Valor asegurado': '9.000.000', 'Total líneas': '2' }) }));
        expect(inHeader.total()).toMatchObject({ balanced: true });
        expect(inHeader.view().header_doubts.map((d) => [d.key, d.code])).toEqual([
          ['Total bodega norte', DOCUMENT_DOUBT_CODES.unknown_total],
          ['Valor asegurado', DOCUMENT_DOUBT_CODES.unknown_total],
        ]);
        // The figure of the lines, with another name: nothing to look at.
        expect(check(table(LINES, TWO_LINES, { header: header({ Total: '1.205.000', 'Total mercancía': '1.205.000' }) })).view().header_doubts).toEqual([]);

        const row = check(table(LINES, [...TWO_LINES, ['TOTAL BODEGA NORTE', '', '', '1.250.000']], { header: header({ Total: '1.205.000' }) }));
        expect(row.total()).toMatchObject({ balanced: true, line_count: 2 });
        expect(row.doubts(2).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.unknown_total]);
        // It may as well be an expense: it stays, with its doubt.
        const expense = check(table(['Concepto', 'Valor'], [['Total papelería', '30.000'], ['Almuerzo', '20.000']]));
        expect(expense.doubts(0).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.unknown_total]);
        expect(expense.doubts(1)).toEqual([]);
      });

      it('un total sin líneas con valor dice que no se comparó', () => {
        const r = check(table(['Producto', 'Marca'], [['Arroz', 'Diana'], ['Sal', 'Refisal']], { header: header({ Total: '5.000', 'Total productos': '2' }) }));
        expect(r.total()).toBeUndefined();
        expect(r.view().header_doubts.map((d) => [d.key, d.code])).toEqual([['Total', DOCUMENT_DOUBT_CODES.unchecked_total]]);
      });

      it('«Total: 120» de una lista de precios es un conteo', () => {
        const prices = (value: string) => check(table(['Producto', 'Precio'], [['Arroz', '5.000'], ['Sal', '4.000']], { header: header({ Total: value }) }));
        expect(prices('120').total()).toBeUndefined();
        expect(prices('120').view().header_doubts.map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.unchecked_total]);
        expect(prices('$ 120').total()).toMatchObject({ balanced: false });
      });

      it.each(['V. Total', 'Importe total', 'Valor venta', 'Valor bruto', 'Valor total sin IVA', 'Total con impuestos'])('la columna «%s» es el valor de la línea', (column) => {
        const rows = TWO_LINES.map(([name, , , value]) => [name, value]);
        expect(check(table(['Producto', column], rows, { header: header({ Total: '1.250.000' }) })).total()).toMatchObject({ balanced: false, difference: 45_000 });
      });

      it('una tabla leída sin títulos se compara con los campos que eligió la persona', () => {
        const t = table(['Columna 1', 'Columna 2', 'Columna 3'], [['Arroz', '10', '2.000'], ['Sal', '5', '1.000']], { header: header({ Total: '9.000.000' }) });
        t.columns = t.columns.map((c, i) => ({ ...c, field: ['name', 'stock_quantity', 'cost_price'][i] }));
        expect(check(t).total()).toMatchObject({ balanced: false, lines: 25_000 });
      });
    });

    describe('un total con un rótulo fuera de lo común no deja cargar', () => {
      const inHeader = (pairs: Record<string, string>) => check(table(LINES, TWO_LINES, { header: header(pairs) }));
      const inRow = (...rows: string[][]) => check(table(LINES, [...TWO_LINES, ...rows]));

      it.each(['Saldo a pagar', 'Total documento equivalente', 'Total a pagar cliente', 'Total a pagar contado', 'Total a pagar con descuento', 'Total bodega norte', 'Total + IVA', 'Grand total', 'invoice_total'])(
        '«%s», en los datos y como fila',
        (label) => {
          expect(inHeader({ [label]: '1.250.000' }).total()).toMatchObject({ against: 'total', balanced: false, difference: 45_000 });
          const r = inRow([label, '', '', '1.250.000']);
          expect(r.total()).toMatchObject({ balanced: false, lines: 1_205_000, difference: 45_000 });
          expect(r.doubts(2).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.total]);
        },
      );

      it('el subtotal que cuadra no lo tapa', () => {
        for (const label of ['Total a pagar cliente', 'Total a pagar contado', 'Total a pagar con descuento', 'Saldo a pagar']) {
          expect(inHeader({ Subtotal: '1.205.000', [label]: '1.999.000' }).total()).toMatchObject({ balanced: false, printed: 1_999_000 });
        }
      });

      it('lo que no es el valor del documento no se compara, y lo dice', () => {
        for (const label of ['Total USD', 'Total a pagar USD', 'Total clientes']) {
          const header_ = inHeader({ [label]: '3.500' });
          expect(header_.total()).toBeUndefined();
          expect(header_.view().header_doubts.map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.unknown_total]);
          const row = inRow([label, '', '', '3.500']);
          expect(row.total()).toBeUndefined();
          expect(row.doubts(2).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.unknown_total]);
        }
      });

      it('los totales de varias partes no son el del documento: quedan con duda', () => {
        const parts = inRow(['TOTAL BODEGA NORTE', '', '', '1.000.000'], ['TOTAL BODEGA SUR', '', '', '300.000']);
        expect(parts.total()).toBeUndefined();
        expect([2, 3].map((i) => parts.doubts(i).map((d) => d.code))).toEqual([2, 3].map(() => [DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.unknown_total]));
        const middle = check(table(LINES, [TWO_LINES[0], ['TOTAL BODEGA NORTE', '', '', '1.100.000'], TWO_LINES[1]]));
        expect(middle.total()).toBeUndefined();
        expect(middle.doubts(1).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.unknown_total]);
      });

      it('cierra una lista de gastos', () => {
        const rows = [['Transporte', '20.000'], ['Almuerzo', '30.000'], ['Total a pagar cliente', '55.000']];
        expect(check(table(['Concepto', 'Valor'], rows)).total()).toMatchObject({ balanced: false, lines: 50_000, difference: 5000 });
      });
    });

    it('la deuda anterior y los abonos explican lo que se pide pagar', () => {
      const of = (pairs: Record<string, string>) => check(table(LINES, TWO_LINES, { header: header(pairs) })).total();
      expect(of({ 'Total factura': '1.205.000', 'Saldo anterior': '300.000', 'Total a pagar': '1.505.000' })).toMatchObject({ balanced: true, adjustments: [{ kind: 'charge', amount: 300_000 }] });
      expect(of({ 'Total factura': '1.205.000', Abono: '200.000', 'Saldo a pagar': '1.005.000' })).toMatchObject({ balanced: true, printed: 1_005_000 });
      expect(of({ 'Total factura': '1.205.000', 'Saldo anterior': '300.000', 'Total a pagar': '1.600.000' })).toMatchObject({ balanced: false, difference: 95_000 });
    });

    it('una cartera con «Valor» y «Saldo» se compara con la columna de la que es el total', () => {
      const headers = ['Cliente', 'Valor', 'Saldo'];
      const rows = [['Ana', '500.000', '200.000'], ['Luis', '300.000', '300.000']];
      const of = (Total: string) => check(table(headers, rows, { header: header({ Total }) })).total();
      expect(of('500.000')).toMatchObject({ balanced: true, lines: 500_000 });
      expect(of('800.000')).toMatchObject({ balanced: true, lines: 800_000 });
      expect(of('520.000')).toMatchObject({ balanced: false, difference: 20_000 });
      expect(check(table(headers, [...rows, ['TOTAL', '', '560.000']])).total()).toMatchObject({ balanced: false, printed: 560_000, difference: 60_000 });
    });

    it('un subtotal que contradice las líneas queda con duda aunque el total cuadre', () => {
      const of = (pairs: Record<string, string>) => check(table(LINES, TWO_LINES, { header: header(pairs) }));
      const wrong = of({ Subtotal: '1.500.000', IVA: '285.000', 'Total a pagar': '1.205.000' });
      expect(wrong.total()).toMatchObject({ balanced: true });
      expect(wrong.view().header_doubts.map((d) => [d.key, d.code])).toEqual([['Subtotal', DOCUMENT_DOUBT_CODES.other_total]]);
      const row = check(table(LINES, [...TWO_LINES, ['Subtotal', '', '', '1.500.000'], ['Total', '', '', '1.205.000']]));
      expect(row.doubts(2).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.other_total]);
      // Lines with their VAT, a VAT that was not read, or a base that leaves goods out: nothing to look at.
      const fine: Record<string, string>[] = [
        { Subtotal: '1.012.605', IVA: '192.395', Total: '1.205.000' },
        { Subtotal: '1.012.605', Total: '1.205.000' },
        { 'Base gravable': '500.000', IVA: '95.000', Total: '1.300.000' },
      ];
      for (const pairs of fine) expect(of(pairs).view().header_doubts).toEqual([]);
    });

    it('lee el total como se escribe a mano; el que llegó sin cifra lo dice', () => {
      const of = (Total: string) => check(table(LINES, TWO_LINES, { header: header({ Total }) }));
      for (const value of ['1.250.000.-', "1'250.000", "$ 1'250.000,00", "1'250'000.00 COP", '1.250.000,-']) {
        expect(of(value).total()).toMatchObject({ balanced: false, printed: 1_250_000 });
        expect(of(value).view().header_doubts).toEqual([]);
      }
      expect(of('').total()).toBeUndefined();
      expect(of('').view().header_doubts.map((d) => [d.key, d.code])).toEqual([['Total', DOCUMENT_DOUBT_CODES.unchecked_total]]);
      // The load does not read it in a line: there it is still a doubt.
      const line = check(table(LINES, [TWO_LINES[0], ['Aceite', '5', '41.000', "1'205.000"]]));
      expect(line.doubts(1)).toContainEqual(expect.objectContaining({ column: '3', code: 'invalid_number' }));
    });

    describe('varios totales en una sola celda', () => {
      const of = (...row: string[]) => check(table(LINES, [...TWO_LINES, row]));
      it('se separan por renglón', () => {
        const wrong = of('SUBTOTAL\nIVA\nTOTAL', '', '', '1.205.000\n228.950\n1.488.950');
        expect(wrong.total()).toMatchObject({ balanced: false, lines: 1_205_000, difference: 55_000 });
        expect(wrong.doubts(2).map((d) => [d.column, d.code])).toEqual([[null, DOCUMENT_DOUBT_CODES.summary], ['3', DOCUMENT_DOUBT_CODES.total]]);
        expect(of('SUBTOTAL\nIVA\nTOTAL', '', '', '1.205.000\n228.950\n1.433.950').total()).toMatchObject({ balanced: true });
        expect(of('Subtotal: $ 1.205.000\nTotal: $ 1.250.000', '', '', '').total()).toMatchObject({ balanced: false, difference: 45_000 });
      });

      it('si no hay una cifra para cada uno, queda la duda', () => {
        const r = of('SUBTOTAL\nIVA\nTOTAL', '', '', '1.205.000\n1.433.950');
        expect(r.total()).toBeUndefined();
        expect(r.doubts(2).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary, DOCUMENT_DOUBT_CODES.unchecked_total]);
      });
    });

    it('«Van» y «Vienen» son lo que pasa de una página a otra, no líneas', () => {
      const one = table(LINES, [TWO_LINES[0], ['VAN', '', '', '1.000.000']], { page: 1 });
      const two = table(LINES, [['Vienen de la página anterior', '', '', '1.000.000'], TWO_LINES[1], ['TOTAL', '', '', '1.205.000']], { page: 2 });
      const r = check(one, two);
      expect(r.totals.map((t) => [t.total.balanced, t.total.line_count])).toEqual([[true, 2]]);
      expect([r.doubts(1, one), r.doubts(0, two)].map((doubts) => doubts.map((d) => d.code))).toEqual([[DOCUMENT_DOUBT_CODES.summary], [DOCUMENT_DOUBT_CODES.summary]]);
      expect(check(table(LINES, [['Van', '2', '50.000.000', '100.000.000']], { header: header({ Total: '100.000.000' }) })).total()).toMatchObject({ balanced: true, line_count: 1 });
    });

    it('las filas de un reintento no suman el total de la factura', () => {
      const t = table(LINES, [TWO_LINES[1], ['TOTAL', '', '', '1.205.000']], { partial: true });
      const r = check(t);
      expect(r.totals).toEqual([]);
      expect(r.doubts(1).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary]);
      expect(check(table(['Cuenta', 'Débito', 'Crédito'], [['110505', '1.000', '']], { partial: true })).view().debit_credit).toBeUndefined();
    });

    it('muchas filas de total no recorren la tabla por cada una', () => {
      const rows = Array.from({ length: 3000 }, (_, i) => (i % 10 === 9 ? ['TOTAL', '', '9.000'] : [`Producto ${i}`, '1', '1.000']));
      const t = table(['Producto', 'Cantidad', 'Precio'], rows);
      let reads = 0;
      t.rows.forEach((row) => {
        const { values } = row;
        Object.defineProperty(row, 'values', { get: () => (reads++, values) });
      });
      check(t);
      expect(reads).toBeLessThan(rows.length * 100);
    });

    describe('una factura de varias páginas con cifras en cada una', () => {
      const [first, second] = TWO_LINES;
      const number = { 'Factura No.': 'FE-1' };
      const pages = (one: [string[][], Record<string, string>], two: [string[][], Record<string, string>]) =>
        check(table(LINES, one[0], { page: 1, header: header(one[1]) }), table(LINES, two[0], { page: 2, header: header(two[1]) }));
      const only = (r: ReturnType<typeof check>) => {
        expect(r.totals).toHaveLength(1);
        return r.totals[0].total;
      };

      it.each([['con número', number], ['sin número', {}]])('el subtotal de la primera no parte la factura (%s)', (_, n) => {
        expect(only(pages([[first], { ...n, Subtotal: '1.000.000' }], [[second], { ...n, Total: '1.250.000' }]))).toMatchObject({ balanced: false, lines: 1_205_000, difference: 45_000 });
        const accumulated = pages([[first], { ...n, Subtotal: '1.000.000' }], [[second], { ...n, Subtotal: '1.205.000', IVA: '228.950', Total: '1.500.000' }]);
        expect(only(accumulated)).toMatchObject({ balanced: false, difference: 66_050 });
      });

      it.each([['con número', number], ['sin número', {}]])('el «Total» correcto de cada página no tapa el total a pagar (%s)', (_, n) => {
        const page = (line: string[]): [string[][], Record<string, string>] => [[line, ['TOTAL', '', '', line[3]]], { ...n, 'Total a pagar': '1.250.000' }];
        expect(only(pages(page(first), page(second)))).toMatchObject({ balanced: false, printed: 1_250_000, lines: 1_205_000, difference: 45_000 });
        const lastOnly = pages([[first, ['TOTAL', '', '', '1.000.000']], n], page(second));
        expect(only(lastOnly)).toMatchObject({ balanced: false, difference: 45_000 });
        const right = pages([[first, ['TOTAL', '', '', '1.000.000']], n], [[second, ['TOTAL', '', '', '205.000']], { ...n, 'Total a pagar': '1.205.000' }]);
        expect(only(right)).toMatchObject({ balanced: true, line_count: 2 });
        expect(right.doubts(1).map((d) => d.code)).toEqual([DOCUMENT_DOUBT_CODES.summary]);
      });

      it('si solo hay totales de página, cada uno se compara con la suya', () => {
        const r = pages([[first], { ...number, Total: '1.000.000' }], [[second], { ...number, Total: '250.000' }]);
        expect(r.totals.map((t) => t.total.difference)).toEqual([0, 45_000]);
      });

      it('una página de más no pasa en silencio', () => {
        expect(only(pages([[first], { ...number, Total: '1.000.000' }], [[second], {}]))).toMatchObject({ balanced: false, difference: -205_000 });
      });

      it('las dos páginas leídas con un solo encabezado', () => {
        const flat = [...header({ 'Total a pagar': '1.250.000', Total: '1.000.000' }), ...header({ 'Total a pagar': '1.250.000', Total: '205.000' })];
        const r = check(table(LINES, [first], { page: 1, header: flat }), table(LINES, [second], { page: 2 }));
        expect(only(r)).toMatchObject({ balanced: false, printed: 1_250_000, difference: 45_000 });
      });
    });

    describe('página escrita a mano', () => {
      it('sus líneas suman en el total del documento, sin dudas propias', () => {
        const read = table(LINES, [TWO_LINES[0]], { page: 1, header: header({ Total: '1.205.000' }) });
        const manual = table(LINES, [TWO_LINES[1], TWO_LINES[1]], { page: 2, manual: true, row: (i) => ({ excluded: i === 1 }) });
        const r = check(read, manual);
        expect(r.total(read)).toMatchObject({ balanced: true, line_count: 2 });
        expect(r.doubts(0, manual)).toEqual([]);
      });

      it('si no traen valor, el mensaje dice que no están sumadas', () => {
        const read = table(LINES, [TWO_LINES[0]], { page: 1, header: header({ Total: '1.205.000' }) });
        const manual = table(['Nombre', 'Precio de venta'], [['Aceite', '41.000']], { page: 2, manual: true });
        manual.columns = [{ ref: '0', header: 'Nombre', field: 'name' }, { ref: '1', header: 'Precio de venta', field: 'base_price' }];
        const total = check(read, manual).total(read)!;
        expect(total).toMatchObject({ balanced: false, lines: 1_000_000, difference: 205_000 });
        expect(total.message).toMatch(/Las filas escritas a mano sin cantidad o sin valor no están sumadas\.$/);
      });

      it('sola, no hay lectura que revisar', () => {
        expect(check(table(LINES, TWO_LINES, { manual: true, header: header({ Total: '9' }) })).totals).toEqual([]);
      });
    });

    it('la huella de la diferencia cambia con las cifras', () => {
      const of = (value: string) => documentTotalDigest(check(table(LINES, TWO_LINES, { header: header({ Total: value }) })).total()!);
      expect(of('1.250.000')).toBe(of('$ 1.250.000'));
      expect(of('1.250.000')).not.toBe(of('1.260.000'));
      expect(of('1.250.000')).toMatch(/^[0-9a-f]{12}$/);
    });

    it('reconoce los nombres de un total', () => {
      expect(['TOTAL', 'Total a pagar:', 'Neto a pagar', 'Sub-total', 'IVA (19%)', 'Rete Fuente', 'Total unidades', 'Limpiador Total'].map(summaryKind)).toEqual([
        'total', 'total', 'total', 'subtotal', 'tax', 'withholding', 'count', null,
      ]);
    });
  });

  describe('débito = crédito', () => {
    const headers = ['Cuenta', 'Nombre', 'Débito', 'Crédito'];
    it('muestra la diferencia de un asiento que no cuadra', () => {
      const r = check(table(headers, [['110505', 'Caja', '1.000.000', ''], ['413595', 'Ventas', '', '950.000'], ['', 'Sumas iguales', '1.000.000', '950.000']]));
      expect(r.view().debit_credit).toEqual({
        balanced: false,
        debit: 1_000_000,
        credit: 950_000,
        difference: 50_000,
        message: 'Los débitos (1.000.000) no son iguales a los créditos (950.000). Diferencia: 50.000.',
      });
      expect(r.totals).toEqual([]);
    });

    it('cuadra al centavo, y un extracto bancario no tiene por qué cuadrar', () => {
      expect(check(table(headers, [['110505', 'Caja', '1.000,50', ''], ['413595', 'Ventas', '', '1.000,50']])).view().debit_credit).toMatchObject({ balanced: true, message: null });
      expect(check(table(['Fecha', 'Descripción', 'Débito', 'Crédito'], [['01/12/2026', 'Pago', '500', '']])).view().debit_credit).toBeUndefined();
    });
  });

  describe('débito = crédito en los encabezados corrientes', () => {
    const rows = [['110505', 'Caja', '1.000.000', ''], ['413595', 'Ventas', '', '950.000']];
    it.each([
      ['Código', 'Débito', 'Crédito'],
      ['Cuenta PUC', 'Débito', 'Crédito'],
      ['Código contable', 'Saldo débito', 'Saldo crédito'],
    ])('«%s · %s · %s»', (code, debit, credit) => {
      expect(check(table([code, 'Nombre', debit, credit], rows)).view().debit_credit).toMatchObject({ balanced: false, difference: 50_000 });
    });

    it('la columna que la persona eligió como cuenta manda; un código que no es de cuenta no hace un asiento', () => {
      const bank = [['12', 'Pago', '500', ''], ['7', 'Nota', '', '300']];
      const t = table(['Código', 'Nombre', 'Débito', 'Crédito'], bank);
      expect(check(t).view().debit_credit).toBeUndefined();
      t.columns = t.columns.map((c, i) => ({ ...c, field: i === 0 ? 'account_code' : null }));
      expect(check(t).view().debit_credit).toMatchObject({ difference: 200 });
    });
  });

  describe('filas leídas dos veces', () => {
    const list = ['Producto', 'Cantidad'];
    it('las últimas filas de una página repetidas al empezar la siguiente', () => {
      const one = table(list, [['Arroz', '1'], ['Sal', '2'], ['Café', '3']], { page: 1 });
      const two = table(list, [['SAL ', '2'], ['Cafe', '3'], ['Panela', '4']], { page: 2 });
      const r = check(one, two);
      expect([0, 1, 2].map((i) => r.doubts(i, two).map((d) => d.code))).toEqual([[DOCUMENT_DOUBT_CODES.duplicate], [DOCUMENT_DOUBT_CODES.duplicate], []]);
      expect(r.doubts(0, two)[0].message).toBe('Parece repetida: es igual a la fila 2 de la pág. 1');
      expect([0, 1, 2].flatMap((i) => r.doubts(i, one))).toEqual([]);
    });

    it('en una foto por tiras basta una línea; en una página de PDF, dos iguales seguidas son lo que dice la factura', () => {
      const rows = [['Arroz', '1'], ['Sal', '2'], ['Sal', '2'], ['Café', '3']];
      expect(check(table(list, rows, { photo: true })).doubts(2)).toHaveLength(1);
      expect(check(table(list, rows)).doubts(2)).toEqual([]);
      // Equal, but not one after the other: two purchases of the same thing.
      expect(check(table(list, [['Sal', '2'], ['Café', '3'], ['Sal', '2']], { photo: true })).doubts(2)).toEqual([]);
    });
  });

  describe('confianza por celda', () => {
    it('la celda que el modelo no vio bien lleva su motivo hasta que la persona la corrige', () => {
      const uncertain = { uncertain: ['1'] };
      const r = check(table(['Producto', 'Cantidad'], [['Arroz', '1'], ['Sal', '2']], { row: (i) => (i === 0 ? uncertain : {}) }));
      expect(r.doubts(0)).toEqual([{ column: '1', code: DOCUMENT_DOUBT_CODES.uncertain, message: 'El modelo no estaba seguro' }]);
      expect(r.confidence(0)).toBe(IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE);
      const fixed = check(table(['Producto', 'Cantidad'], [['Arroz', '1']], { row: () => ({ ...uncertain, edited: new Set(['1']) }) }));
      expect(fixed.doubts(0)).toEqual([]);
      expect(fixed.confidence(0)).toBeNull();
    });

    it('el valor que no se pudo recuperar señala su celda; la página cortada, toda la fila', () => {
      const r = check(
        table(['Cliente', 'Teléfono'], [['Ana', ''], ['Luis', '3001234567']], {
          row: (i) => (i === 0 ? { doubt: IMPORT_AI_ROW_DOUBTS.unrecovered_value, unrecovered: ['1'] } : { doubt: IMPORT_AI_ROW_DOUBTS.truncated_page }),
        }),
      );
      expect(r.doubts(0)).toEqual([{ column: '1', ...IMPORT_AI_ROW_DOUBTS.unrecovered_value }]);
      expect(r.doubts(1)).toEqual([{ column: null, ...IMPORT_AI_ROW_DOUBTS.truncated_page }]);
      expect([r.confidence(0), r.confidence(1)]).toEqual([IMPORT_AI_LOW_ROW_CONFIDENCE, IMPORT_AI_LOW_ROW_CONFIDENCE]);
    });

    it('una fila de página cortada también señala el valor que se perdió', () => {
      const r = check(table(['Cliente', 'Teléfono'], [['Ana', '']], { row: () => ({ doubt: IMPORT_AI_ROW_DOUBTS.truncated_page, unrecovered: ['1'] }) }));
      expect(r.doubts(0)).toEqual([{ column: '1', ...IMPORT_AI_ROW_DOUBTS.unrecovered_value }, { column: null, ...IMPORT_AI_ROW_DOUBTS.truncated_page }]);
    });

    it('dice qué columnas llegaron vacías', () => {
      expect(check(table(['Producto', 'Lote', 'Cantidad'], [['Arroz', '', '1'], ['Sal', ' ', '2']])).view().empty_columns).toEqual(['1']);
    });
  });

  it('solo mira tablas leídas de un documento', () => {
    const of = (table_key: string, is_manual = false, locator?: string) => isDocumentTable({ table_key, is_manual, locator });
    expect(['ai-p1', 'ai-p12-t2', 'p3', 'p3t2'].map((k) => of(k))).toEqual([true, true, true, true]);
    expect([of('s1'), of('productos'), of('p3', true), of('m1', true, 'a mano')]).toEqual([false, false, false, false]);
    expect(of('m1', true, manualPageLocator(2))).toBe(true);
  });
});

// ─── Over the staging ───────────────────────────────────────────────────────

const products = fakeHandler({
  key: 'products',
  fields: [
    { key: 'name', label: 'Nombre', type: 'string', required: true, synonyms: ['producto'] },
    { key: 'quantity', label: 'Cantidad', type: 'number', required: false, synonyms: ['cantidad'] },
    { key: 'price', label: 'Precio', type: 'money', required: false, synonyms: ['valor unitario'] },
  ],
  matchKeys: [['sku']],
});

const AUTHOR = {
  store_id: 1,
  organization_id: 10,
  user_id: 100,
  permissions: ['store:imports:use', ...Object.values(IMPORT_TARGET_PERMISSIONS.products.load).flatMap((list) => [...(list ?? [])])],
};

const COLUMN_MAP = LINES.map((h, i) => ({ column_index: i, header: h, field: ['name', 'quantity', 'price', null][i], decided_by: 'user' }));

function build() {
  const db = new MemoryDb();
  const prisma = memoryPrisma(db);
  const repo = new MemoryStagingRepository(db) as any;
  const registry = fakeRegistry([products]);
  const access = new ImportRunAccessService(prisma);
  const decisions = new ImportStagingDecisionsService(prisma);
  const validation = new ImportStagingValidationService(prisma, repo, registry, decisions);
  const capabilities = { forStore: jest.fn(async () => ({ ai_plan_enabled: true })) };
  const view = new ImportRunViewService(prisma, repo, registry, decisions, access, capabilities as any);
  const staging = new ImportStagingService(prisma, repo, registry, access, view, validation, decisions);
  const writer = new ImportStagingWriterService(prisma, repo, access, validation, decisions);
  return { db, access, decisions, validation, view, staging, writer };
}

type Page = { rows: (string[] | Partial<StagingExtractedRow>)[]; header?: unknown; target?: string | null };

/** What the AI reader leaves (`ai-p<n>`), closed as it does, and the run in review. */
async function read(w: ReturnType<typeof build>, pages: Page[]) {
  const run: any = w.db.insert('import_runs', {
    public_id: randomUUID(), store_id: 1, organization_id: 10, user_id: 100, number: 1, origin: 'importer', status: 'analyzing',
    expires_at: new Date(Date.now() + 86_400_000), stage_progress: [], completed_at: null, undo_until: null, confirmed_revision: null,
  });
  const source: any = w.db.insert('import_sources', {
    run_id: run.id, store_id: 1, organization_id: 10, sha256: 'a'.repeat(64), file_name: 'factura.pdf', size_bytes: BigInt(10),
    format_class: 'pdf_image', mime: 'application/pdf', storage_status: 'stored', pages_total: pages.length, pages_done: pages.length,
  });
  const tables: bigint[] = [];
  for (const [i, page] of pages.entries()) {
    const table_key = `ai-p${i + 1}`;
    const id = (await w.writer.ensureTable(await w.access.reload(run), { source_id: source.id, table_key, locator: `pág. ${i + 1}`, layout: 'grid' }))!;
    Object.assign(w.db.rows('import_tables', { id })[0], {
      column_map: COLUMN_MAP,
      document_header: page.header ?? null,
      target_key: page.target === undefined ? 'products' : page.target,
      movement: page.target === null ? null : 'create',
    });
    await w.writer.writeRows(
      await w.access.reload(run),
      { id, source_id: source.id, table_key },
      page.rows.map((r, k) => ({ row_number: k + 1, page: i + 1, row_in_page: k + 1, cells: [], ...(Array.isArray(r) ? { cells: r } : r) })),
    );
    if (page.target !== null) await w.writer.prepareTable(await w.access.reload(run), id);
    tables.push(id);
  }
  await w.writer.closeAiRead(await w.access.reload(run));
  // Close of the analysis: ready, unless a card waits for an answer.
  Object.assign(w.db.rows('import_runs', { id: run.id })[0], { status: 'ready', needs_input_reason: null });
  await w.decisions.settle(await w.access.reload(run));
  return { run, tables, source };
}

describe('u4-03 · factura leída con IA en Revisar', () => {
  useImportScope();
  const wrong = [{ rows: TWO_LINES, header: header({ Total: '1.250.000' }) }];
  const asAuthor = <T>(fn: () => Promise<T>) => asUser(AUTHOR as any, fn);
  const seen = async (w: ReturnType<typeof build>, run: any) => w.view.view(await w.access.reload(run));
  const revision = async (w: ReturnType<typeof build>, run: any) => (await w.access.reload(run)).revision;

  it('un total que no cuadra muestra la diferencia y no deja cargar', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables } = await read(w, wrong);
      const view = await seen(w, run);
      expect(view).toMatchObject({ status: 'needs_input', needs_input_reason: 'decisions', can_confirm: false, decisions_open: 1 });
      const message = 'El total impreso (1.250.000) no coincide con la suma de las líneas (1.205.000). Diferencia: 45.000.';
      expect(view.tables[0].document_check!.total).toMatchObject({ balanced: false, difference: 45_000, message });
      expect(view.decisions).toEqual([
        expect.objectContaining({
          kind: 'document_total', impact: 'high', status: 'open', table_id: String(tables[0]),
          options: [expect.objectContaining({ label: 'Cargar con la diferencia' })],
          details: expect.objectContaining({ reason: message }),
        }),
      ]);
      expect((await w.view.decisionsOf(await w.access.reload(run))).decisions).toEqual(view.decisions);
      // §4.2 rule 3: the card of the database has no figure of the document.
      expect(JSON.stringify(w.db.tables.import_decisions.map(({ options, suggested }) => ({ options, suggested })))).not.toMatch(/1[.]?250|1[.]?205|45[.]?000/);
    }));

  it.each([
    ['otro total impreso sí cuadra', [{ rows: [...TWO_LINES, ['TOTAL', '', '', '1.205.000']], header: header({ 'Total a pagar': '1.250.000' }) }]],
    ['el total viene con su rótulo en una celda', [{ rows: [...TWO_LINES, ['Total: $ 1.250.000', '', '', '']] }]],
  ])('no deja cargar aunque %s', (_, pages) =>
    asAuthor(async () => {
      const w = build();
      const { run } = await read(w, pages);
      const view = await seen(w, run);
      expect(view.can_confirm).toBe(false);
      expect(view.decisions).toContainEqual(expect.objectContaining({ kind: 'document_total', status: 'open' }));
      expect(view.tables[0].document_check!.total).toMatchObject({ balanced: false, difference: 45_000 });
    }));

  it('se resuelve corrigiendo la celda mal leída', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables, source } = await read(w, wrong);
      await w.staging.editRow(run.public_id, tables[0], `${source.id}:p1:f2`, { revision: await revision(w, run), cells: { '3': '250.000' } } as any);
      const view = await seen(w, run);
      expect(view).toMatchObject({ status: 'ready', can_confirm: true, decisions_open: 0 });
      expect(view.tables[0].document_check!.total).toMatchObject({ balanced: true, message: null });
    }));

  it('se resuelve corrigiendo el total en los datos del documento, y se vuelve a pedir si deja de cuadrar', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables } = await read(w, wrong);
      await w.staging.setHeader(run.public_id, tables[0], { revision: await revision(w, run), fields: { total: { value: '1.205.000' } } });
      expect(await seen(w, run)).toMatchObject({ status: 'ready', can_confirm: true });
      await w.staging.setHeader(run.public_id, tables[0], { revision: await revision(w, run), fields: { total: { value: '1.300.000' } } });
      expect(await seen(w, run)).toMatchObject({ status: 'needs_input', can_confirm: false });
    }));

  it('se acepta la diferencia; si las cifras cambian, se pregunta otra vez', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables, source } = await read(w, wrong);
      const [card] = (await seen(w, run)).decisions;
      await w.staging.decide(run.public_id, BigInt(card.id), { revision: await revision(w, run), value: card.options[0].value });
      expect(await seen(w, run)).toMatchObject({ status: 'ready', can_confirm: true });

      // A name does not change the difference: the answer holds.
      await w.staging.editRow(run.public_id, tables[0], `${source.id}:p1:f1`, { revision: await revision(w, run), cells: { '0': 'Arroz Diana 500 g' } } as any);
      expect(await seen(w, run)).toMatchObject({ status: 'ready', can_confirm: true });

      await w.staging.setRowExcluded(run.public_id, tables[0], `${source.id}:p1:f2`, await revision(w, run), true);
      const view = await seen(w, run);
      expect(view).toMatchObject({ status: 'needs_input', can_confirm: false });
      expect(view.tables[0].document_check!.total).toMatchObject({ difference: 250_000 });
    }));

  it('la página que se escribe a mano suma en el total de su factura', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables, source } = await read(w, [{ rows: [TWO_LINES[0]], header: header({ Total: '1.205.000' }) }]);
      Object.assign(w.db.rows('import_sources', { id: source.id })[0], { pages_total: 2 });
      expect(await seen(w, run)).toMatchObject({ status: 'needs_input', can_confirm: false });
      const created = await w.staging.createManualTable(run.public_id, { revision: await revision(w, run), target_key: 'products', source_id: source.id, page: 2 });
      const manual = BigInt(created.table_id);
      Object.assign(w.db.rows('import_tables', { id: manual })[0], { column_map: COLUMN_MAP });
      const { row_refs } = await w.staging.addRows(run.public_id, manual, { revision: await revision(w, run) });
      const write = async (cells: Record<string, string>) =>
        w.staging.editRow(run.public_id, manual, row_refs[0], { revision: await revision(w, run), cells } as any);
      await write({ '0': 'Aceite Premier', '1': '5', '2': '41.000', '3': '205.000' });
      const view = await seen(w, run);
      expect(view).toMatchObject({ status: 'ready', can_confirm: true });
      expect(view.tables.find((t) => t.table_id === String(tables[0]))!.document_check!.total).toMatchObject({ balanced: true, line_count: 2 });

      await write({ '3': '200.000' });
      expect(await seen(w, run)).toMatchObject({ status: 'needs_input', can_confirm: false });
    }));

  it('una tabla que se revalida entera (segmentos) también vuelve a cuadrar al editarla', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables, source } = await read(w, [{ ...wrong[0], target: null }]);
      Object.assign(w.db.rows('import_tables', { id: tables[0] })[0], { target_key: 'crm_segment_members', movement: 'create' });
      await w.staging.editRow(run.public_id, tables[0], `${source.id}:p1:f2`, { revision: await revision(w, run), cells: { '3': '250.000' } } as any);
      expect((await seen(w, run)).tables[0].document_check!.total).toMatchObject({ balanced: true });
    }));

  it('una edición que no cambia el control no vuelve a escribir las tablas', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables, source } = await read(w, wrong);
      const stored = w.db.rows('import_tables', { id: tables[0] })[0].document_header;
      await w.staging.editRow(run.public_id, tables[0], `${source.id}:p1:f1`, { revision: await revision(w, run), cells: { '0': 'Arroz 500 g' } } as any);
      expect(w.db.rows('import_tables', { id: tables[0] })[0].document_header).toBe(stored);
    }));

  it('«Reintentar errores» trae solo algunas filas: no se comparan con el total de la factura', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables, source } = await read(w, [{ rows: [TWO_LINES[1], ['TOTAL', '', '', '1.205.000']] }]);
      expect(await seen(w, run)).toMatchObject({ can_confirm: false });
      Object.assign(w.db.rows('import_runs', { id: run.id })[0], { parent_run_id: 99 });
      Object.assign(w.db.rows('import_tables', { id: tables[0] })[0], { row_ledger: { received: 2, retry: true } });
      await w.staging.editRow(run.public_id, tables[0], `${source.id}:p1:f1`, { revision: await revision(w, run), cells: { '0': 'Aceite 900 ml' } } as any);
      const view = await seen(w, run);
      expect(view).toMatchObject({ status: 'ready', can_confirm: true });
      expect(view.tables[0].document_check!.total).toBeUndefined();
    }));

  it('con dos «Total» distintos, los datos muestran el mismo que la tarjeta', () =>
    asAuthor(async () => {
      const w = build();
      const pairs = [...header({ Total: '1.205.000' }), ...header({ Total: '1.250.000' })];
      const { run } = await read(w, [{ rows: TWO_LINES, header: pairs }]);
      const [t] = (await seen(w, run)).tables;
      expect(t.document_check!.total).toMatchObject({ balanced: false, printed: 1_250_000 });
      expect(t.document_header!.fields).toEqual([expect.objectContaining({ key: 'Total', value: '1.250.000' })]);
    }));

  it('preparar cada tabla de un documento no lo revisa: se revisa una vez al final', () =>
    asAuthor(async () => {
      const w = build();
      const check_ = jest.spyOn(w.validation, 'validateDocuments');
      const { run, tables } = await read(w, [{ rows: [TWO_LINES[0]] }, { rows: [TWO_LINES[1]], header: header({ Total: '1.250.000' }) }]);
      expect(check_).toHaveBeenCalledTimes(1);
      expect((await seen(w, run)).decisions.map((d) => [d.kind, d.table_id])).toEqual([['document_total', String(tables[0])]]);
    }));

  it('una sola tarjeta por documento, que pasa a la tabla que queda', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables } = await read(w, [{ rows: [TWO_LINES[0]], header: header({ Total: '1.250.000' }) }, { rows: [TWO_LINES[1]] }]);
      expect((await seen(w, run)).decisions.map((d) => d.table_id)).toEqual([String(tables[0])]);
      await w.staging.moveTable(run.public_id, tables[0], { revision: await revision(w, run), target_key: null });
      const view = await seen(w, run);
      expect(view.decisions.filter((d) => d.kind === 'document_total').map((d) => [d.table_id, d.status])).toEqual([[String(tables[1]), 'open']]);
      expect(view.can_confirm).toBe(false);
    }));

  it('la tabla sin módulo muestra la diferencia; al elegirlo aparece la tarjeta', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables } = await read(w, [{ ...wrong[0], target: null }]);
      const before = await seen(w, run);
      expect(before.tables[0].document_check!.total).toMatchObject({ balanced: false });
      // Nobody knows where it goes: only that is asked (u4-09).
      expect(before.decisions).toEqual([expect.objectContaining({ kind: 'target', status: 'open', table_id: String(tables[0]) })]);
      await w.staging.moveTable(run.public_id, tables[0], { revision: await revision(w, run), target_key: 'products' });
      expect(await seen(w, run)).toMatchObject({ status: 'needs_input', can_confirm: false });
    }));

  it('las celdas dudosas llevan su motivo y se pueden filtrar', () =>
    asAuthor(async () => {
      const w = build();
      const { run, tables, source } = await read(w, [
        { rows: [TWO_LINES[0], { cells: TWO_LINES[1], uncertain: [1] }, ['Sal', '1', '1.000', '1.000']] },
      ]);
      const page = await w.view.rowsPage(await w.access.reload(run), tables[0], { doubtful: true });
      expect(page.total).toBe(1);
      expect(page.rows[0].row_number).toBe(2);
      expect(page.rows[0].cells.find((c) => c.column === '1')).toMatchObject({
        confidence: 'low',
        doubt: { code: DOCUMENT_DOUBT_CODES.uncertain, message: 'El modelo no estaba seguro' },
      });
      expect(page.rows[0].cells.filter((c) => c.confidence)).toHaveLength(1);
      expect(page.rows[0].issues).toContainEqual({ code: DOCUMENT_DOUBT_CODES.uncertain, message: 'El modelo no estaba seguro', severity: 'warning' });
      const view = await seen(w, run);
      expect(view.tables[0].document_check!.doubtful_rows).toBe(1);
      // A doubt warns; it does not block.
      expect(view.can_confirm).toBe(true);

      await w.staging.editRow(run.public_id, tables[0], `${source.id}:p1:f2`, { revision: await revision(w, run), cells: { '1': '5' } } as any);
      expect((await w.view.rowsPage(await w.access.reload(run), tables[0], { doubtful: true })).total).toBe(0);
      expect((await w.view.rowsPage(await w.access.reload(run), tables[0], {})).total).toBe(3);
    }));
});
