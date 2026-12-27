import { INVENTORY_ADJUSTMENT_IMPORT_FIELDS } from '../../adapters/inventory-adjustments.import-target';
import { MENU_ITEMS_IMPORT_FIELDS } from '../../adapters/menu-items-import-target.adapter';
import { PRODUCTS_IMPORT_FIELDS } from '../../adapters/products-import-target.adapter';
import { SERVICES_IMPORT_FIELDS } from '../../adapters/services-import-target.adapter';
import { IMPORT_DEFERRED_KINDS, IMPORT_TARGET_MOVEMENTS } from '../../contracts/imports-contract';
import { TableNormalizer } from '../../normalize/table-normalizer';
import type { CascadeTableInput, CascadeTableResult } from './cascade.types';
import { ImportCascadeService } from './import-cascade.service';
import { historyEvidence, isHistoryRecord, tableNameOf } from './signatures';
import { RegistryCascadeTargetCatalog, StaticCascadeTargetCatalog, defaultMovementImpact, type CascadeTargetSpec } from './target-catalog';

/**
 * u6-00 · one table of real files (headers, rows, name of the sheet) → what
 * the real cascade does with them, with the real fields of the adapters.
 *
 * - a KIND: it says it is history. Set aside, and not movable by hand.
 * - `ask`: it may be. Open target card, without a suggestion.
 * - a module: a list, with its stock.
 * - `list`: nothing says it is history; which module it is, is not the point here.
 *
 * A shape somebody slips past goes here, next to the one it looks like.
 */
type Expected = 'ask' | 'list' | 'products' | 'customers' | 'suppliers' | 'inventory_adjustments' | Kind;
type Kind = 'historical_sales' | 'purchases_history' | 'payments_history' | 'inventory_movements' | 'other';
type Case = [headers: string, rows: string[], sheet: string | null, expected: Expected, column?: string];

const KINDS: ReadonlySet<string> = new Set<Kind>(['historical_sales', 'purchases_history', 'payments_history', 'inventory_movements', 'other']);

const CASES: Record<string, Case[]> = {
  'ventas en su hoja (4a-M1)': [
    ['SKU, Producto, Cantidad, Precio', ['A1|Café|2|9000', 'B2|Té|1|7000'], 'Ventas', 'historical_sales'],
    ['Producto, Cantidad, Precio unitario, Cliente', ['Café|2|9000|Ana', 'Té|1|7000|Luis'], 'Ventas', 'historical_sales'],
    ['Producto, Cantidad, Valor', ['Café|2|18000', 'Té|1|7000'], 'Ventas dic', 'historical_sales'],
    ['Cliente, Documento, Teléfono, Producto, Valor', ['Ana|52123456|3001112233|Café|9000', 'Luis|79123456|3004445566|Té|7000'], 'Ventas', 'historical_sales'],
    ['Cliente, Producto, Valor', ['Ana|Café|9000', 'Luis|Té|7000'], 'Facturas', 'historical_sales'],
    // A price list on that sheet is still a list.
    ['Código, Nombre, Precio', ['A1|Café|9000', 'B2|Té|7000'], 'Ventas', 'products'],
    ['Producto, Cantidad, Precio unitario, Cliente', ['Café|2|9000|Ana', 'Té|1|7000|Luis'], null, 'ask'],
  ],
  'kardex y salidas (4a-M2)': [
    ['SKU, Bodega, Cantidad', ['A1|Principal|10', 'B2|Principal|3'], 'Salidas', 'inventory_movements'],
    ['SKU, Bodega, Cantidad', ['A1|Principal|10', 'B2|Principal|3'], 'Traslados', 'inventory_movements'],
    ['SKU, Bodega, Cantidad', ['A1|Principal|10', 'B2|Principal|3'], 'Entradas', 'inventory_movements'],
    ['SKU, Bodega, Cantidad', ['A1|Principal|10', 'B2|Principal|3'], 'Historial', 'inventory_movements'],
    ['SKU, Producto, Cantidad', ['A1|Café|10', 'B2|Té|3'], 'Kardex', 'inventory_movements'],
    ['SKU, Compras, Ventas, Stock', ['A1|10|4|6', 'B2|5|1|4'], null, 'inventory_movements', 'Compras'],
    ['SKU, Stock anterior, Stock nuevo', ['A1|10|6', 'B2|5|4'], null, 'inventory_movements', 'Stock anterior'],
    ['SKU, Bodega, Cantidad', ['A1|Principal|10', 'B2|Principal|3'], null, 'inventory_adjustments'],
    ['SKU, Bodega, Cantidad', ['A1|Principal|10', 'B2|Principal|3'], 'Inventario', 'inventory_adjustments'],
  ],
  'catálogos con datos de sus movimientos (4a-M3)': [
    ['Código, Producto, Precio, Existencia, Última entrada, Última salida', ['A1|Café|9000|10|2025-11-01|2025-11-09', 'B2|Té|7000|3|2025-10-01|2025-11-02'], 'Productos', 'products'],
    ['SKU, Nombre, Precio de venta, Costo, Entradas, Salidas, Stock', ['A1|Café|9000|5000|12|2|10', 'B2|Té|7000|4000|5|2|3'], 'Productos', 'products'],
    ['Código, Nombre, Precio, Stock inicial, Ventas, Stock actual', ['A1|Café|9000|12|2|10', 'B2|Té|7000|5|2|3'], 'Productos', 'products'],
    ['SKU, Nombre, Costo, Precio, Cantidad, Factura, Proveedor, Fecha', ['A1|Café|5000|9000|10|FC-1|Granos|2025-11-01', 'B2|Té|4000|7000|3|FC-2|Hojas|2025-11-02'], 'Productos', 'ask'],
    ['Producto, Sabor, Cantidad', ['Helado|Fresa|10', 'Helado|Mora|3'], null, 'list'],
    ['Cliente, Documento, Teléfono, Fecha, Valor', ['Ana|52123456|3001112233|2025-11-01|9000', 'Luis|79123456|3004445566|2025-11-02|7000'], 'Clientes', 'ask'],
    // The same columns without a price are a report of movements.
    ['Código, Descripción, Saldo inicial, Entradas, Salidas, Saldo final', ['A1|Café|12|0|2|10', 'B2|Té|5|0|2|3'], null, 'inventory_movements', 'Entradas'],
    ['Código, Descripción, Entradas, Salidas, Saldo', ['A1|Café|12|2|10', 'B2|Té|5|2|3'], 'Inventario', 'ask'],
    ['SKU, Nombre, Precio, Entradas, Salidas', ['A1|Café|9000|12|2', 'B2|Té|7000|5|2'], null, 'ask'],
  ],
  'lo dice el participio de la columna (4b-M1)': [
    ['Código, Producto, Cantidad comprada, Costo, Precio', ['A1|Café|10|5000|9000', 'B2|Té|3|4000|7000'], null, 'purchases_history', 'Cantidad comprada'],
    ['Código, Producto, Cantidad vendida, Valor', ['A1|Café|10|90000', 'B2|Té|3|21000'], null, 'historical_sales', 'Cantidad vendida'],
    ['Referencia, Descripción, Unidades vendidas, Valor venta', ['A1|Café|10|90000', 'B2|Té|3|21000'], null, 'historical_sales', 'Unidades vendidas'],
    ['SKU, Producto, Cantidad enviada, Bodega destino', ['A1|Café|10|Norte', 'B2|Té|3|Sur'], null, 'inventory_movements', 'Cantidad enviada'],
    ['SKU, Producto, Cantidad, Motivo', ['A1|Café|10|Daño', 'B2|Té|3|Vencido'], null, 'inventory_movements', 'Motivo'],
    ['Proveedor, NIT, Valor pagado, Forma de pago', ['Granos|900123456|90000|Efectivo', 'Hojas|900654321|70000|Transferencia'], null, 'payments_history', 'Valor pagado'],
    ['SKU, Producto, Cantidad recibida', ['A1|Café|10', 'B2|Té|3'], null, 'purchases_history', 'Cantidad recibida'],
    ['SKU, Producto, Cantidad despachada', ['A1|Café|10', 'B2|Té|3'], null, 'inventory_movements', 'Cantidad despachada'],
    // The participle wins even over a sheet of products…
    ['Código, Producto, Cantidad vendida, Precio', ['A1|Café|10|9000', 'B2|Té|3|7000'], 'Productos', 'historical_sales', 'Cantidad vendida'],
    // …unless the list also says what there is today, or it is only a state.
    ['SKU, Nombre, Precio, Stock, Vendidos', ['A1|Café|9000|10|40', 'B2|Té|7000|3|12'], null, 'products'],
    ['SKU, Nombre, Precio, Stock, Cantidad vendida', ['A1|Café|9000|10|40', 'B2|Té|7000|3|12'], 'Productos', 'products'],
    ['SKU, Nombre, Precio, Vendido', ['A1|Café|9000|No', 'B2|Té|7000|Sí'], null, 'products'],
    ['SKU, Nombre, Precio, Cantidad, Vendidos', ['A1|Café|9000|10|40', 'B2|Té|7000|3|12'], null, 'ask'],
  ],
  'número de documento y devoluciones (4c-M1)': [
    ['SKU, N° documento, Cantidad', ['A1|1001|10', 'B2|1002|3', 'C3|1003|4'], null, 'inventory_movements', 'N° documento'],
    ['SKU, No. documento, Cantidad', ['A1|1001|10', 'B2|1002|3', 'C3|1003|4'], null, 'inventory_movements', 'No. documento'],
    ['SKU, Nº documento, Cantidad', ['A1|1001|10', 'B2|1002|3', 'C3|1003|4'], null, 'inventory_movements', 'Nº documento'],
    ['Código, Producto, N° factura, Cantidad', ['A1|Café|1001|10', 'B2|Té|1002|3', 'C3|Mora|1003|4'], null, 'inventory_movements', 'N° factura'],
    ['Código, Producto, No. factura, Cantidad', ['A1|Café|1001|10', 'B2|Té|1002|3', 'C3|Mora|1003|4'], null, 'inventory_movements', 'No. factura'],
    ['Código, Producto, Nro. factura, Cantidad', ['A1|Café|1001|10', 'B2|Té|1002|3', 'C3|Mora|1003|4'], null, 'inventory_movements', 'Nro. factura'],
    ['Código, Producto, Núm. factura, Cantidad', ['A1|Café|1001|10', 'B2|Té|1002|3', 'C3|Mora|1003|4'], null, 'inventory_movements', 'Núm. factura'],
    ['Código, Producto, Cantidad devuelta, Motivo', ['A1|Café|10|Daño', 'B2|Té|3|Cambio', 'C3|Mora|4|Daño'], null, 'inventory_movements', 'Cantidad devuelta'],
    ['SKU, Bodega, Cantidad, Usuario', ['A1|Principal|10|ana', 'B2|Principal|3|luis', 'C3|Principal|4|ana'], null, 'ask'],
    ['Código, Producto, Cantidad vendida', ['A1|Café|10', 'B2|Té|3', 'C3|Mora|4'], null, 'historical_sales', 'Cantidad vendida'],
    // 4b-m3: an invoice in a list with its cost only asks.
    ['SKU, Nombre, Costo, Cantidad, Factura', ['A1|Café|5000|10|FC-1', 'B2|Té|4000|3|FC-2'], null, 'ask'],
    ['Código, Producto, N° factura, Cantidad', ['A1|Café|1001|10', 'B2|Té|1002|3'], 'Productos', 'ask'],
  ],
  'compras y pagos de un tercero (4c-M2)': [
    ['Fecha, Razón social, NIT, Total', ['2025-11-01|Granos|900123456|90000', '2025-11-02|Hojas|900654321|70000', '2025-11-03|Mora|900777888|5000'], null, 'ask'],
    ['Fecha, Nombre, Documento, Teléfono, Valor pagado', ['2025-11-01|Ana|52123456|3001112233|90000', '2025-11-02|Luis|79123456|3004445566|70000'], null, 'payments_history', 'Valor pagado'],
    // 4c-3: the voucher does not say if it was sold or bought, and neither does the notice.
    ['Fecha, Comprobante, NIT, Razón social, Total', ['2025-11-01|C-1|900123456|Granos|90000', '2025-11-02|C-2|900654321|Hojas|70000'], null, 'other', 'Comprobante'],
    ['Nombre, Documento, Teléfono, Correo', ['Ana|52123456|3001112233|ana@correo.co', 'Luis|79123456|3004445566|luis@correo.co'], null, 'customers'],
  ],
  'listas normales de existencias (4c-M3)': [
    ['Nombre, Categoría, Material, Existencias', ['Anillo|Joyas|Oro|10', 'Anillo|Joyas|Plata|3'], 'Productos', 'list'],
    ['Producto, Sabor, Cantidad', ['Helado|Fresa|10', 'Helado|Mora|3'], 'Inventario', 'list'],
    ['Código, Nombre, Referencia, Cantidad', ['A1|Taladro|TR 120|10', 'B2|Taladro mini|TR 88|3'], 'Productos', 'ask'],
    ['SKU, Producto, Cantidad, Fecha de compra', ['A1|Café|10|2025-11-01', 'B2|Té|3|2025-11-02'], 'Inventario', 'ask'],
    ['Fecha, Código, Producto, Cantidad, Costo, Total', ['2025-11-30|A1|Café|10|5000|50000', '2025-11-30|B2|Té|3|4000|12000'], 'Inventario', 'ask'],
    ...['Diámetro', 'Diseño', 'Estilo', 'Género', 'Talla'].map(
      (axis): Case => [`Producto, ${axis}, Cantidad`, ['Anillo|X1|10', 'Anillo|X2|3'], 'Inventario', 'list'],
    ),
  ],
  'señales débiles': [
    ['SKU, Producto, Cantidad', ['A1|Café|10', 'A1|Café|3'], null, 'ask'],
    ['SKU, Nombre, Precio, Cantidad', ['A1|Café|9000|10', 'A1|Café|9000|3'], null, 'ask'],
    ['Mes, SKU, Cantidad', ['Noviembre|A1|10', 'Diciembre|B2|3'], null, 'ask'],
    ['Fecha, Producto, Cantidad, Total', ['2025-11-01|Café|10|90000', '2025-11-02|Té|3|21000'], null, 'ask'],
    // A text file has no sheets: its name counts as one.
    ['Fecha, Producto, Cantidad, Total', ['2025-11-01|Café|10|90000', '2025-11-02|Té|3|21000'], 'ventas.csv', 'historical_sales'],
    // The type of movement wins over the name of the sheet.
    ['SKU, Tipo, Cantidad', ['A1|Entrada|10', 'A1|Salida|3'], 'Inventario', 'inventory_movements', 'Tipo'],
  ],
};

const normalizer = new TableNormalizer({ today: '2026-12-13' });
const FIELDS: Partial<Record<string, CascadeTargetSpec['fields']>> = {
  products: PRODUCTS_IMPORT_FIELDS,
  services: SERVICES_IMPORT_FIELDS,
  menu_items: MENU_ITEMS_IMPORT_FIELDS,
};
const catalog = new StaticCascadeTargetCatalog([
  ...new RegistryCascadeTargetCatalog().list().map((spec): CascadeTargetSpec => {
    const fields = FIELDS[spec.key];
    return fields ? { ...spec, fields, required_groups: fields.filter((f) => f.required).map((f) => [f.key]) } : spec;
  }),
  {
    key: 'inventory_adjustments',
    fields: INVENTORY_ADJUSTMENT_IMPORT_FIELDS,
    required_groups: [['sku'], ['quantity']],
    movements: [...IMPORT_TARGET_MOVEMENTS.inventory_adjustments],
    impact: defaultMovementImpact,
  },
]);

const MODULES = ['products', 'customers', 'suppliers', 'inventory_adjustments'];

function parse([headers, rows, sheet]: Case) {
  const head = headers.split(', ');
  const cells = rows.map((row) => row.split('|'));
  const file = sheet?.endsWith('.csv') ? sheet : null;
  return { head, cells, name: file ? tableNameOf(file) : (sheet ?? undefined), file };
}

async function classify(c: Case, extra: Record<string, unknown> = {}): Promise<CascadeTableResult> {
  const { head, cells, name, file } = parse(c);
  const [table] = normalizer.normalize({ table_key: 's1', locator: 's1', rows: [head, ...cells] });
  const input: CascadeTableInput = {
    ...{ table_id: 's1', source_id: 1, table_key: 's1', locator: file ?? 'CSV', format: 'sheet', table },
    ...(name && !file ? { sheet_name: name } : {}),
  };
  // Without AI (B1) neither the classifier nor its quota is touched.
  const service = new ImportCascadeService(catalog, {} as never, {} as never, undefined, undefined, IMPORT_DEFERRED_KINDS);
  const result = await service.classify({
    ...{ run_id: 1, run_public_id: 'p', revision: 0, attempt: 1, store_id: 1, organization_id: 1 },
    ...{ ai_disabled: true, tables: [input] },
    ...extra,
  });
  return result.tables[0];
}

describe.each(Object.entries(CASES))('historial, lista o pregunta · %s', (_group, cases) => {
  it.each(cases.map((c): [string, Case] => [`${c[2] ? `hoja ${c[2]}` : 'sin nombre de hoja'} · ${c[0]} → ${c[3]}`, c]))('%s', async (_name, c) => {
    const [, , , expected, column] = c;
    const { head, cells, name } = parse(c);
    const evidence = historyEvidence(head, name, cells);
    const table = await classify(c);
    const card = table.decisions.find((d) => d.kind === 'target');

    if (KINDS.has(expected)) {
      expect(table).toMatchObject({ status: 'unsupported', unsupported_kind: expected, target: { key: null } });
      // By hand neither: the card offers no module, and the barriers of Revisar read the same evidence.
      expect(card?.options.map((o) => o.value)).toEqual([`unsupported:${expected}`]);
      expect(isHistoryRecord(evidence)).toBe(true);
      // The message can always say what gave it away.
      const cause = isHistoryRecord(evidence) ? evidence.cause : {};
      expect(cause).toEqual(column ? { column } : { sheet: name });
      expect(table.column_map.map((m) => [m.column, m.field, m.history])).toEqual(column ? [[column, null, true]] : []);
      for (const target of MODULES) {
        expect(await classify(c, { person_targets: { '1|s1': target } })).toMatchObject({ status: 'unsupported', unsupported_kind: expected });
      }
      return;
    }
    expect(isHistoryRecord(evidence)).toBe(false);
    expect(table.status).toBe('classified');
    if (expected === 'ask') {
      expect(evidence).toEqual({ level: 'weak' });
      for (const context_hint of [null, 'products', 'inventory_adjustments']) {
        const asked = await classify(c, { context_hint });
        expect(asked).toMatchObject({ status: 'classified', target: { key: null } });
        const open = asked.decisions.find((d) => d.kind === 'target');
        expect(open).toMatchObject({ status: 'open', suggested: null, chosen: null });
        expect(open!.options.map((o) => o.value)).toEqual(expect.arrayContaining(MODULES));
      }
      // What the person picks is respected, with its stock.
      const picked = await classify(c, { person_targets: { '1|s1': 'products' } });
      expect(picked).toMatchObject({ target: { key: 'products', decided_by: 'user' }, stock_history: false });
      return;
    }
    expect(evidence).toBeNull();
    expect(table.stock_history).toBe(false);
    if (expected === 'list') return;
    expect(table.target.key).toBe(expected);
    if (expected === 'products' && head.some((h) => /^(stock|stock actual|existencia)$/i.test(h))) {
      expect(table.column_map.map((m) => m.field)).toContain('stock_quantity');
      expect(table.decisions).toContainEqual(expect.objectContaining({ kind: 'column_movement', status: 'open' }));
    }
  });
});

it('el nombre de una tabla es su hoja, o su archivo de texto sin la extensión', () => {
  expect(['libro.xlsx · Ventas', 'Ventas', 'ventas.csv', 'datos.zip · ventas_2025.csv', 'CSV', null].map(tableNameOf)).toEqual([
    ...['Ventas', 'Ventas', 'ventas', 'ventas_2025', 'CSV', ''],
  ]);
});
