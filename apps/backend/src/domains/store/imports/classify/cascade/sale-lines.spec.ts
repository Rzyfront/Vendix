import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
import { TableNormalizer } from '../../normalize/table-normalizer';
import type { CascadeRunInput, CascadeTableInput, CascadeTableResult } from './cascade.types';
import { ImportCascadeService } from './import-cascade.service';
import { RegistryCascadeTargetCatalog } from './target-catalog';

/**
 * u6-06 · los productos de las ventas anteriores, en una hoja aparte (§18.3).
 *
 * Como dueño de una tienda que sube el Excel de su otro sistema, con una hoja
 * de facturas y otra con lo que se vendió en cada una, quiero que Vendix las
 * reconozca a las dos, para no decidir qué es «Detalle» ni terminar con las
 * ventas viejas cargadas como productos.
 */
const normalizer = new TableNormalizer({ today: '2026-12-29' });
type Sheet = { name: string; rows: string[][]; source?: number };
const HEADS = ['Factura', 'Fecha', 'NIT cliente', 'Cliente', 'Total', 'Vendedor'];
const LINES = ['Factura', 'SKU', 'Producto', 'Cantidad', 'Precio unitario', 'Total'];
const sales: Sheet = { name: 'Facturas', rows: [HEADS, ...[1, 2, 3].map((n) => [`FV-${n}`, `2025-03-0${n}`, `5212345${n}`, `Cliente ${n}`, '3000', 'Ana'])] };
const lines = (name: string, headers = LINES, numbers = ['FV-1', 'FV-1', 'FV-2', 'FV-3']): Sheet => ({ name, rows: [headers, ...numbers.map((n, i) => [n, `A-${i}`, `Producto ${i}`, '1', '1500', '1500'])] });

function input({ name, rows, source = 1 }: Sheet, at: number): CascadeTableInput {
  const [table] = normalizer.normalize({ table_key: `s${at}`, locator: name, rows });
  return { table_id: `t${at}`, source_id: source, table_key: `s${at}`, locator: name, format: 'sheet', table, sheet_name: name };
}
const RUN = { run_id: 1, run_public_id: 'p', revision: 0, attempt: 1, store_id: 1, organization_id: 1, today: '2026-12-29', ai_disabled: true };
const catalogs = { 'con los módulos de hoy': IMPORT_DEFERRED_KINDS, 'con todo encendido': {} };
const classify = async (sheets: Sheet[], extra: Partial<CascadeRunInput> = {}, deferred: object = IMPORT_DEFERRED_KINDS): Promise<CascadeTableResult[]> =>
  (await new ImportCascadeService(new RegistryCascadeTargetCatalog(), {} as never, {} as never, undefined, undefined, deferred).classify({ ...RUN, tables: sheets.map(input), ...extra })).tables;
const isSales = (table: CascadeTableResult) => {
  expect(table).toMatchObject({ status: 'unsupported', unsupported_kind: 'historical_sales', target: { key: null }, stock_history: true });
  // Nothing to answer, and no module to send it to.
  expect(table.decisions.map((d) => [d.kind, d.status, d.options.map((o) => o.value)])).toEqual([['target', 'resolved', ['unsupported:historical_sales']]]);
};
const isAsked = (table: CascadeTableResult) => {
  expect(table.unsupported_kind ?? null).toBeNull();
  expect(table.decisions.some((d) => d.kind === 'target' && d.status === 'open')).toBe(true);
};

describe('Ventas anteriores en dos hojas · cascada real (u6-06)', () => {
  describe.each(Object.entries(catalogs))('%s', (_, deferred) => {
    it.each([
      ['Detalle', LINES],
      ['Hoja2', LINES],
      ['Detalle', ['Número', ...LINES.slice(1)]],
      ['Productos vendidos', ['No. Factura', 'Código', 'Descripción', 'Cantidad', 'Valor unitario', 'Valor total']],
    ])('la hoja «%s» con %j va con las ventas, sin preguntar', async (name, headers) => {
      for (const sheets of [[sales, lines(name, headers)], [lines(name, headers), sales]]) {
        const found = await classify(sheets, {}, deferred);
        expect(found.map((table) => table.unsupported_kind)).toEqual(['historical_sales', 'historical_sales']);
        isSales(found[sheets.findIndex((sheet) => sheet !== sales)]);
      }
    });
  });

  it('el número escrito de otra forma, o con el prefijo aparte, es el mismo', async () => {
    isSales((await classify([sales, lines('Detalle', LINES, ['fv 0001', 'fv 0002', 'fv 0003'])]))[1]);
    const apart: Sheet = { name: 'Facturas', rows: [['Prefijo', ...HEADS], ...sales.rows.slice(1).map(([n, ...rest]) => ['FV', n.slice(3), ...rest])] };
    isSales((await classify([apart, lines('Detalle', LINES, ['1', '2', '3', '3'])]))[1]);
  });

  it.each<[string, Sheet[]]>([
    ['no hay otra hoja', [lines('Detalle')]],
    ['los números no son los de las ventas', [lines('Detalle', LINES, ['FV-91', 'FV-92', 'FV-93']), sales]],
    ['la de ventas es de otro archivo', [lines('Detalle'), { ...sales, source: 2 }]],
  ])('sigue preguntando si %s', async (_, sheets) => {
    isAsked((await classify(sheets))[0]);
  });

  it('un «No.» que solo cuenta las filas no es el número de la factura: la hoja queda como si estuviera sola', async () => {
    const counted = lines('Hoja2', ['No.', ...LINES.slice(1)], ['1', '2', '3']);
    const plain: Sheet = { ...sales, rows: sales.rows.map(([n, ...rest]) => [n.replace('FV-', ''), ...rest]) };
    const [[alone], [next]] = [await classify([counted]), await classify([counted, plain])];
    expect(next.unsupported_kind ?? null).toBeNull();
    expect(next.target).toEqual(alone.target);
  });

  it('con una hoja de compras a proveedores no pasa a ventas, tampoco si las dos tienen esos números', async () => {
    const purchases: Sheet = { name: 'Compras', rows: [['Factura', 'Fecha', 'Proveedor', 'NIT', 'Total'], ...[1, 2, 3].map((n) => [`FV-${n}`, `2025-03-0${n}`, 'Granos SAS', '900123456', '3000'])] };
    for (const others of [[purchases], [purchases, sales]]) {
      const [detail, first] = await classify([lines('Detalle'), ...others]);
      expect(first.unsupported_kind).toBe('purchases_history');
      isAsked(detail);
    }
    expect((await classify([lines('Detalle compras'), sales]))[0].unsupported_kind).not.toBe('historical_sales');
  });

  it('lo que la persona ya había elegido para esa hoja no la saca de las ventas; una hoja de productos normal no se toca', async () => {
    isSales((await classify([sales, lines('Detalle')], { person_targets: { '1|s1': 'products' } }))[1]);
    const stock: Sheet = { name: 'Productos', rows: [['SKU', 'Nombre', 'Precio de venta', 'Existencias'], ['A-1', 'Café', '1000', '5'], ['A-2', 'Té', '500', '3']] };
    expect((await classify([sales, stock]))[1]).toMatchObject({ target: { key: 'products' } });
  });

  describe('un catálogo con sus filas numeradas no es de ventas', () => {
    const numbers = Array.from({ length: 30 }, (_, i) => String(i + 1));
    const plain: Sheet = { name: 'Ventas', rows: [HEADS, ...numbers.map((n, i) => [n, '2025-03-01', String(52123450 + i), `Cliente ${n}`, '3000', 'Ana'])] };
    const list = (name: string, headers: string[], own: string[]): Sheet => ({
      name,
      rows: [headers, ...own.map((n, i) => [n, `A-${i}`, `Producto ${i}`, ...headers.slice(3).map((header, at) => (header === 'Categoría' ? 'Bebidas' : String(1000 * (at + 1) + i)))])],
    });
    const gap = ['1', '2', '4', '5', '6', '7'];

    it.each<[string, string[], string[]]>([
      ['Productos', ['No.', 'SKU', 'Nombre', 'Precio de venta', 'Existencias'], gap],
      ['Productos', ['No.', 'Código', 'Producto', 'Precio', 'Cantidad'], gap],
      ['Inventario', ['N°', 'Referencia', 'Descripción', 'Cantidad', 'Precio venta'], ['3', '1', '5', '2', '6', '4']],
      ['Productos', ['No.', 'SKU', 'Nombre', 'Costo', 'Precio de venta', 'Existencias', 'Categoría'], gap],
      ['Productos', ['No.', 'SKU', 'Nombre', 'Existencias', 'Precio de venta'], ['1', '2', '4', '5', '7']],
      ['Inventario', ['No.', 'SKU', 'Nombre', 'Existencias', 'Precio de venta'], ['5', '4', '3', '2', '1']],
      ['Productos', ['Orden', 'SKU', 'Nombre', 'Existencias', 'Precio de venta'], ['3', '1', '2', '5']],
      ['Productos', ['Número', 'SKU', 'Nombre', 'Existencias', 'Precio de venta'], ['10', '11', '12']],
      ['Productos', ['Consecutivo', 'SKU', 'Nombre', 'Precio de venta', 'Cantidad'], ['5', '2', '9']],
      ['Hoja2', ['No.', 'SKU', 'Nombre', 'Existencias', 'Precio de venta'], gap],
    ])('«%s» con %j queda como si estuviera sola, y se puede elegir su módulo', async (name, headers, own) => {
      const sheet = list(name, headers, own);
      const [[alone], next] = [await classify([sheet]), await classify([sheet, plain])];
      expect(next[1].unsupported_kind).toBe('historical_sales');
      expect(next[0]).toEqual(alone);
      expect((await classify([sheet, plain], { person_targets: { '1|s0': 'products' } }))[0]).toMatchObject({ target: { key: 'products', decided_by: 'user' } });
    });

    it.each(['No.', 'N°', 'Número', 'Orden', 'Consecutivo'])('sin otra seña, «%s» se pregunta, y vale lo que la persona elija', async (header) => {
      const sheet = list('Hoja2', [header, 'SKU', 'Nombre', 'Precio de venta', 'Cantidad'], ['5', '2', '9']);
      const [asked] = await classify([sheet, plain]);
      isAsked(asked);
      expect(asked.target.key).toBeNull();
      const card = asked.decisions.find((d) => d.kind === 'target')!;
      expect(card.options.map((o) => o.value)).toContain('products');
      expect((await classify([sheet, plain], { person_targets: { '1|s0': 'products' } }))[0]).toMatchObject({ target: { key: 'products', decided_by: 'user' } });
      const [chosen] = await classify([sheet, plain], { person_targets: { '1|s0': 'unsupported:historical_sales' } });
      expect(chosen.unsupported_kind).toBe('historical_sales');
    });

    it('con otra seña sí es de las ventas: el número se repite, o dice «Factura»', async () => {
      const columns = ['SKU', 'Nombre', 'Precio de venta', 'Cantidad'];
      isSales((await classify([list('Hoja2', ['No.', ...columns], ['5', '5', '2', '9']), plain]))[0]);
      isSales((await classify([list('Hoja2', ['No. factura', ...columns], ['5', '2', '9']), plain]))[0]);
    });
  });
});
