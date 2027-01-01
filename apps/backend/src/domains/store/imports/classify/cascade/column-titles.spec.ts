import { mapColumnsBySynonyms } from '@common/ai-ingest/sheets/column-mapper';
import { ImportArchiveIndexer } from '../../archive/import-archive-index';
import type { ImportTargetKey } from '../../contracts/imports-contract';
import { classifySheet } from './testing/everyday-cascade';

/**
 * QUI-1471 · todos los títulos de columna vistos en las revisiones r1 a r6.
 *
 * Como dueño que trae su negocio desde otro sistema, quiero que cada columna
 * quede en el mismo campo sin importar en qué orden vengan, para que un
 * archivo corriente no cargue un dato en el lugar de otro.
 *
 * Un título nuevo es una fila más de esta tabla. `null` = no se toma: se pregunta.
 */
type Column = [title: string, value: string, field: string | null];

const SHEETS: [sheet: string, target: ImportTargetKey, columns: Column[]][] = [
  // Precios y costos
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio detal', '5000', 'base_price'], ['Precio mayorista', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio actual', '5000', 'base_price'], ['Precio anterior', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio público', '5000', 'base_price'], ['Precio distribuidor', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio mayorista', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio al por mayor', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio distribuidor', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio anterior', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio con IVA', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio sin IVA', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio venta c/IVA', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio venta s/IVA', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio + IVA', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio detal', '5000', 'base_price'], ['Precio venta c/IVA', '5950', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Costo con IVA', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Precio compra con IVA', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Costo sin IVA', '3000', 'cost_price'], ['Costo con IVA', '3570', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Costo', '3000', null], ['Precio compra', '4000', 'cost_price']]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Cantidad', '10', 'stock_quantity'], ['Precio unitario', '5000', 'base_price'], ['Valor total', '50000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Cantidad', '10', 'stock_quantity'], ['Precio', '5000', 'base_price'], ['Costo total', '30000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Valor inventario', '50000', null]]],
  // Personas
  ...(['Nombres y apellidos', 'Nombre y apellido', 'Apellidos y nombres', 'Apellido y nombre', 'Nombre(s) y apellido(s)'] as const).flatMap((title): [string, ImportTargetKey, Column[]][] => [
    ['Clientes', 'customers', [[title, 'Ana Prueba', 'full_name'], ['Cédula', '1090000900', 'document_number'], ['Celular', '3005550090', 'phone']]],
    ['Empleados', 'employees', [[title, 'Ana Prueba', 'full_name'], ['Cédula', '1090000900', 'document_number'], ['Cargo', 'Cajera', 'position'], ['Salario', '2000000', 'base_salary']]],
  ]),
  ['Clientes', 'customers', [['Nombres', 'Ana', 'first_name'], ['Apellidos', 'Prueba', 'last_name'], ['Documento', '1090000900', 'document_number'], ['Celular', '3005550090', 'phone']]],
  ['Clientes', 'customers', [['Tipo de identificación', 'CC', 'document_type'], ['Identificación', '1090000900', 'document_number'], ['Nombre', 'Ana', 'first_name'], ['Teléfono', '3005550090', 'phone']]],
  ['Clientes', 'customers', [['Nombre', 'Acme SAS', 'first_name'], ['NIT', '900123456-8', 'document_number'], ['Teléfono', '3005550090', 'phone']]],
  ['Clientes', 'customers', [['Nombre cliente', 'Ana Prueba', 'full_name'], ['Nombre comercial', 'Tienda Ana', null], ['Cédula', '1090000900', 'document_number'], ['Celular', '3005550090', 'phone']]],
  ['Empleados', 'employees', [['Nombres', 'Ana', 'first_name'], ['Apellidos', 'Prueba', 'last_name'], ['Cédula', '1090000900', 'document_number'], ['Cargo', 'Cajera', 'position'], ['Salario actual', '2000000', 'base_salary'], ['Salario anterior', '1800000', null]]],
  ['Empleados', 'employees', [['Nombres', 'Ana', 'first_name'], ['Apellidos', 'Prueba', 'last_name'], ['Cédula', '1090000900', 'document_number'], ['Cargo', 'Cajera', 'position'], ['Salario neto', '1800000', null]]],
];

const said = (columns: Column[]) => columns.map(([title]) => title).join(' | ');

describe('título de columna → campo, en los dos órdenes', () => {
  const cases = SHEETS.flatMap(([sheet, target, columns]) => [
    [sheet, said(columns), target, columns] as const,
    [sheet, said([...columns].reverse()), target, [...columns].reverse()] as const,
  ]);
  it.each(cases)('%s: %s', async (sheet, _titles, target, columns) => {
    const table = await classifySheet(sheet, columns.map(([title]) => title).join(', '), columns.map(([, value]) => value).join(', '));
    expect(table.target.key).toBe(target);
    expect(Object.fromEntries(table.column_map.map((c) => [c.column, c.field]))).toEqual(Object.fromEntries(columns.map(([title, , field]) => [title, field])));
    // What is not taken is asked, never left out without a word.
    const asked = table.decisions.filter((d) => d.kind === 'column' && d.status === 'open').map((d) => d.column);
    expect(asked.sort()).toEqual(columns.filter(([, , field]) => field === null).map(([title]) => title).sort());
  });
});

describe('título de columna → número, prefijo, fecha y total de lo anterior, en los dos órdenes', () => {
  type Read = { document_number?: string | null; document_prefix?: string | null; entry_date?: string | null; total?: string | null };
  const ARCHIVED: [kind: string, columns: [title: string, value: string][], read: Read][] = [
    ...(['Prefijo factura', 'Prefijo', 'Prefijo de factura', 'Prefijo de la factura', 'Factura prefijo', 'Prefijo resolución', 'Serie', 'Serie factura'] as const).map(
      (title): [string, [string, string][], Read] => ['historical_sales', [[title, 'FE1'], ['Número factura', '2035'], ['Total', '100']], { document_number: '2035', document_prefix: 'FE1' }],
    ),
    ['historical_sales', [['Prefijo factura', 'SETT'], ['Número factura', '2034']], { document_number: '2034', document_prefix: 'SETT' }],
    ['historical_sales', [['Prefijo', 'FV'], ['Factura', '120']], { document_number: '120', document_prefix: 'FV' }],
    ['historical_sales', [['Prefijo', 'FV'], ['Consecutivo', '120']], { document_number: '120', document_prefix: 'FV' }],
    ['historical_sales', [['Prefijo factura', 'FV'], ['Número', '120']], { document_number: '120', document_prefix: 'FV' }],
    ['credit_notes', [['Prefijo factura', 'FV'], ['Número factura', '120'], ['Prefijo nota', 'NC'], ['Número nota', '12']], { document_number: '12', document_prefix: 'NC' }],
    ['credit_notes', [['Prefijo nota crédito', 'NC'], ['Número nota crédito', '12']], { document_number: '12', document_prefix: 'NC' }],
    ['historical_sales', [['Comprobante', 'FV-1'], ['Consecutivo', '2034']], { document_number: '2034', document_prefix: 'FV-1' }],
    ['historical_sales', [['Comprobante', 'FV-120'], ['Total', '100']], { document_number: 'FV-120', document_prefix: null }],
    ['historical_sales', [['Comprobante', 'FV-1-2034'], ['Consecutivo', '2034']], { document_number: 'FV-1-2034', document_prefix: null }],
    ['purchases_history', [['Factura proveedor', 'FE-9981'], ['Proveedor', 'Granos Andinos']], { document_number: 'FE-9981' }],
    ['credit_notes', [['Número', 'NC-12'], ['Factura', 'FV-120']], { document_number: 'NC-12' }],
    ['historical_sales', [['No. documento', '10452'], ['NIT', '900123456']], { document_number: '10452' }],
    ['historical_sales', [['Pedido', '881'], ['Factura', 'FV-120']], { document_number: 'FV-120' }],
    ...(['Número', 'No.', 'Nro', 'Número de venta', 'Venta'] as const).map((title): [string, [string, string][], Read] => ['historical_sales', [[title, 'FV-120'], ['Total', '100'], ['NIT', '900123456']], { document_number: 'FV-120' }]),
    ...(['Emisión', 'Elaboración', 'Expedición', 'Fecha', 'Fecha factura', 'F. factura', 'Emisión factura'] as const).map(
      (title): [string, [string, string][], Read] => ['historical_sales', [[title, '15/03/2026'], ['Factura', 'FV-120']], { document_number: 'FV-120', entry_date: '2026-03-15' }],
    ),
    ['historical_sales', [['Emisión', '15/03/2026'], ['Fecha vencimiento', '15/04/2026']], { entry_date: '2026-03-15' }],
    ['historical_sales', [['Costo total', '600'], ['Total venta', '1000']], { total: '1000.0000' }],
    ['historical_sales', [['Total bruto', '840'], ['IVA', '160'], ['Total', '1000']], { total: '1000.0000' }],
  ];
  const cases = ARCHIVED.flatMap(([kind, columns, read]) => [[kind, columns, read] as const, [kind, [...columns].reverse(), read] as const]);
  it.each(cases)('%s: %j', (kind, columns, read) => {
    const row = columns.map(([, value]) => value);
    expect(new ImportArchiveIndexer(columns.map(([title]) => title), [row], false, { secret: 's', store_id: 4 }, kind).read(row)).toMatchObject(read);
  });

  it('dos ventas con «FV-1» en «Comprobante» quedan con su número, y el comprobante entero gana al conteo de filas', () => {
    const read = (rows: string[][]) => {
      const index = new ImportArchiveIndexer(['Comprobante', 'Consecutivo'], rows, false, { secret: 's', store_id: 4 }, 'historical_sales');
      return rows.map((row) => index.read(row)).map(({ document_number, document_prefix }) => [document_prefix, document_number]);
    };
    expect(read([['FV-1', '2034'], ['FV-1', '2035']])).toEqual([['FV-1', '2034'], ['FV-1', '2035']]);
    expect(read([['FV-120', '1'], ['FV-121', '2']])).toEqual([[null, 'FV-120'], [null, 'FV-121']]);
  });
});

describe('mapColumnsBySynonyms: prioridad y exclusión', () => {
  const FIELDS = { price: ['precio'], cost: ['costo', 'precio compra'] };
  const map = (headers: string[], takes?: Parameters<typeof mapColumnsBySynonyms<'price' | 'cost'>>[2]) => Object.fromEntries(mapColumnsBySynonyms(headers, FIELDS, takes));

  it('lo específico no cae en lo genérico aunque su campo ya esté tomado', () => {
    expect(map(['Precio compra', 'Costo'])).toEqual({ 'Precio compra': 'cost' });
    expect(map(['Costo', 'Precio compra viejo'])).toEqual({ Costo: 'cost' });
  });

  it('lo dudoso va después de cualquier otra columna, y solo si ninguna toma el campo', () => {
    const last = (header: string) => (/mayorista/.test(header) ? ('last' as const) : true);
    for (const headers of [['Precio mayorista', 'Precio detal'], ['Precio detal', 'Precio mayorista']]) expect(map(headers, last)).toEqual({ 'Precio detal': 'price' });
    expect(map(['Precio mayorista'], last)).toEqual({ 'Precio mayorista': 'price' });
  });
});
