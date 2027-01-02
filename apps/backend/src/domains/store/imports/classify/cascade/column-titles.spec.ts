import { mapColumnsBySynonyms } from '@common/ai-ingest/sheets/column-mapper';
import { canonicalImportDocument, ImportArchiveIndexer } from '../../archive/import-archive-index';
import type { ImportTargetKey } from '../../contracts/imports-contract';
import { priceTitleDoubt } from './price-titles';
import { classifySheet } from './testing/everyday-cascade';

/**
 * QUI-1471 · todos los títulos de columna vistos en las revisiones r1 a r7.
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
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio IVA 19%', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo', '3000', 'cost_price'], ['Precio (19% IVA)', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Costo IVA 19%', '3570', null]]],
  ['Empleados', 'employees', [['Nombre', 'Ana Prueba', 'first_name'], ['Cédula', '1090000900', 'document_number'], ['Cargo', 'Gerente', 'position'], ['Salario integral', '18000000', null]]],
  ['Empleados', 'employees', [['Nombre', 'Ana Prueba', 'first_name'], ['Cédula', '1090000900', 'document_number'], ['Cargo', 'Auxiliar', 'position'], ['Salario + transporte', '1600000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio detal', '5000', 'base_price'], ['Precio venta c/IVA', '5950', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Costo con IVA', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Precio compra con IVA', '4000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Costo sin IVA', '3000', 'cost_price'], ['Costo con IVA', '3570', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Costo', '3000', null], ['Precio compra', '4000', 'cost_price']]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Cantidad', '10', 'stock_quantity'], ['Precio unitario', '5000', 'base_price'], ['Valor total', '50000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Cantidad', '10', 'stock_quantity'], ['Precio', '5000', 'base_price'], ['Costo total', '30000', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Valor inventario', '50000', null]]],
  // Un valor del producto que no es su precio (r11)
  ...(['Valor IVA', 'Valor ICO', 'Valor utilidad', 'Valor descuento', 'Precio x 12'] as const).map(
    (title): [string, ImportTargetKey, Column[]] => ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Costo sin IVA', '1000', 'cost_price'], [title, '190', null]]],
  ),
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Código categoría', '07', null]]],
  // Una fecha nunca es el costo, y «Precio proveedor» no es un nombre (r12)
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Fecha última compra', '15/03/2026', null], ['Costo sin IVA', '3000', 'cost_price']]],
  ['Clientes', 'customers', [['Cliente', 'Ana Ruiz', 'full_name'], ['Cédula', '1090000900', 'document_number'], ['Contacto', 'Luis Paz', null], ['Teléfono', '3005550090', 'phone']]],
  ['Clientes', 'customers', [['Cliente', 'Ana Ruiz', 'full_name'], ['Cédula', '1090000900', 'document_number'], ['Contacto', '3005550090', 'phone']]],
  // Personas
  ...(['Código cliente', 'Id cliente', 'Tipo de cliente', 'Cliente desde'] as const).map(
    (title): [string, ImportTargetKey, Column[]] => ['Clientes', 'customers', [[title, 'C001', null], ['Nombre o razón social', 'Ana Ruiz', 'full_name'], ['NIT', '52123456', 'document_number'], ['Teléfono', '3005550090', 'phone']]],
  ),
  ['Clientes', 'customers', [['Código cliente', 'C001', null], ['Razón social', 'Ana Ruiz', 'legal_name'], ['NIT', '52123456', 'document_number'], ['Teléfono', '3005550090', 'phone']]],
  ['Clientes', 'customers', [['Cliente', 'Ana Ruiz', 'full_name'], ['Cédula', '1090000900', 'document_number'], ['Teléfono', '3005550090', 'phone'], ['Estado', 'Activo', null], ['Correo vendedor', 'luis@prueba.co', null]]],
  ['Clientes', 'customers', [['Cliente', 'Ana Ruiz', 'full_name'], ['Cédula', '1090000900', 'document_number'], ['Teléfono', '3005550090', 'phone'], ['Estado', 'Antioquia', 'state']]],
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
  // Nombre + otra palabra: nunca es el nombre de la persona si otra columna ya lo es (r7)
  ...([['Nombre completo', 'Nombre del cargo', 'position'], ['Nombres y apellidos', 'Nombre banco', 'bank_name'], ['Apellidos y nombres', 'Nombre del jefe', null], ['Nombre completo', 'Nombre EPS', 'health_provider'], ['Nombre completo', 'Nombre contacto de emergencia', null], ['Nombre completo', 'Nombre mascota', null], ['Nombre completo', 'Nombre sucursal', null]] as const).map(
    ([name, other, field]): [string, ImportTargetKey, Column[]] => ['Empleados', 'employees', [[name, 'Ana Ruiz', 'full_name'], ['Cédula', '1090000900', 'document_number'], [other, 'Algo', field], ['Salario', '2000000', 'base_salary'], ['Fecha de ingreso', '2024-01-15', 'hire_date']]],
  ),
  ...([['Nombre vendedor', null], ['Nombre ciudad', 'city'], ['Nombre contacto', null], ['Nombre mascota', null], ['Nombre sucursal', 'location_name']] as const).map(
    ([other, field]): [string, ImportTargetKey, Column[]] => ['Clientes', 'customers', [['Cliente', 'Ana Ruiz', 'full_name'], ['Cédula', '1090000900', 'document_number'], [other, 'Luis Paz', field], ['Teléfono', '3005550090', 'phone']]],
  ),
  ['Clientes', 'customers', [['Nombre vendedor', 'Luis Paz', null], ['Cédula', '1090000900', 'document_number'], ['Teléfono', '3005550090', 'phone']]],
  ['Clientes', 'customers', [['Primer nombre', 'Ana', 'first_name'], ['Apellidos', 'Ruiz', 'last_name'], ['Cédula', '1090000900', 'document_number'], ['Teléfono', '3005550090', 'phone']]],
  // Dos columnas que dicen lo mismo de un valor: se pregunta por las dos (r7)
  ...([['Precio x caja', 'Precio x unidad'], ['Precio 1', 'Precio 2'], ['Precio neto', 'Precio bruto']] as const).map(
    ([a, b]): [string, ImportTargetKey, Column[]] => ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], [a, '50000', null], [b, '5000', null]]],
  ),
  ['Empleados', 'employees', [['Nombres', 'Ana', 'first_name'], ['Apellidos', 'Ruiz', 'last_name'], ['Cédula', '1090000900', 'document_number'], ['Cargo', 'Cajera', 'position'], ['Salario 2025', '1800000', null], ['Salario 2026', '2000000', null]]],
  // Cuánto hay (r7)
  ['Conteo', 'inventory_adjustments', [['SKU', 'A-1', 'sku'], ['Cantidad sistema', '10', null], ['Cantidad física', '8', 'quantity']]],
  ['Conteo', 'inventory_adjustments', [['SKU', 'A-1', 'sku'], ['Cantidad teórica', '10', null], ['Cantidad contada', '8', 'quantity']]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Stock mínimo', '2', null], ['Stock actual', '10', 'stock_quantity']]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Stock mínimo', '2', null]]],
  ['Productos', 'products', [['Código', 'A-1', 'sku'], ['Producto', 'Martillo', 'name'], ['Precio', '5000', 'base_price'], ['Tipo de IVA', '19%', 'tax_category_names']]],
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
    // La fecha es la del documento, nunca la del vencimiento si hay otra (r7)
    ['historical_sales', [['Creación', '31/01/2024'], ['Vencimiento', '15/02/2024']], { entry_date: '2024-01-31' }],
    ['historical_sales', [['Fecha de vencimiento', '15/02/2024'], ['Fecha de creación', '31/01/2024']], { entry_date: '2024-01-31' }],
    ['historical_sales', [['Fecha de creación', '02/02/2024'], ['Fecha factura', '31/01/2024']], { entry_date: '2024-01-31' }],
    ['historical_sales', [['Creación', '02/02/2024'], ['Emisión', '31/01/2024']], { entry_date: '2024-01-31' }],
    ['historical_sales', [['Fecha de vencimiento', '15/02/2024'], ['Factura', 'FV-120']], { entry_date: '2024-02-15' }],
    ['payments_history', [['Fecha factura', '31/01/2024'], ['Fecha de pago', '15/02/2024']], { entry_date: '2024-02-15' }],
    ...(['20240315', 'marzo 15 de 2024', 'MARZO 15 DE 2024', 'Viernes, 15 de marzo de 2024', '15/03/2024  10:35', '15 de marzo del 2024', 'mar 15, 2024'] as const).map(
      (day): [string, [string, string][], Read] => ['historical_sales', [['Fecha', day], ['Factura', 'FV-120']], { entry_date: '2024-03-15' }],
    ),
    ['historical_sales', [['Fecha', 'ENERO 5 DEL 2025'], ['Factura', 'FV-121']], { entry_date: '2025-01-05' }],
    // En un pago, lo que se pagó; el saldo nunca es el total (r7)
    ['payments_history', [['Recibo', 'RC-1'], ['Abono', '50.000'], ['Saldo', '10.000']], { total: '50000.0000' }],
    ['payments_history', [['Recibo', 'RC-1'], ['Pago', '50.000'], ['Saldo pendiente', '10.000']], { total: '50000.0000' }],
    ['payments_history', [['Recibo', 'RC-1'], ['Valor factura', '100.000'], ['Valor pagado', '20.000']], { total: '20000.0000' }],
    ['payments_history', [['Recibo', 'RC-1'], ['Monto pagado', '50.000'], ['Total factura', '100.000']], { total: '50000.0000' }],
    ['payments_history', [['Pago', '881'], ['Valor', '50.000']], { total: '50000.0000' }],
    ['payments_history', [['Recibo', 'RC-1'], ['Saldo', '10.000']], { total: null }],
    ['payments_history', [['Recibo', 'RC-1'], ['Abono a capital', '50.000'], ['Total deuda', '90.000']], { total: '50000.0000' }],
    ['payments_history', [['No. recibo', '12'], ['Factura', 'FV-1'], ['Total recibido', '50.000']], { document_number: '12', total: '50000.0000' }],
    ['historical_sales', [['Factura', 'FV-120'], ['Saldo pendiente', '0'], ['Valor', '20.000']], { total: '20000.0000' }],
    ['historical_sales', [['Factura', 'FV-120'], ['Total pagado', '5.000'], ['Valor', '20.000']], { total: '20000.0000' }],
    ['historical_sales', [['Factura', 'FV-120'], ['Saldo', '10.000']], { total: null }],
    ...(['$ -5.000', '5.000-', '-$5.000', '(5.000)', '$5.000-'] as const).map(
      (value): [string, [string, string][], Read] => ['historical_sales', [['Factura', 'FV-120'], ['Total', value]], { total: '-5000.0000' }],
    ),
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

describe('el mismo documento, como venga escrito', () => {
  it.each([
    ['1,012,345,678.00', '1012345678'],
    ['1.012.345.678,00', '1012345678'],
    ['9001234568', '900123456'],
    ['900.123.456-8', '900123456'],
    ['9001234567', '9001234567'],
    ['8012345678', '8012345678'],
  ])('%s → %s', (written, key) => expect(canonicalImportDocument(written)).toBe(key));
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

  it.each([
    ['Costo mano de obra', 'cost_price', 'products', 'other'],
    ['Costo fijo', 'cost_price', 'products', 'other'],
    ['Costo adicional', 'cost_price', 'products', 'other'],
    ['Precio antes', 'base_price', 'products', 'other'],
    ['Precio antes de IVA', 'base_price', 'products', 'tax'],
    ['Precio millar', 'base_price', 'products', 'pack'],
    ['Precio (miles)', 'base_price', 'products', 'other'],
    ['Costo en millones', 'unit_cost', 'inventory_adjustments', 'other'],
    ['Precio fijo', 'base_price', 'products', null],
    ['Costo promedio', 'cost_price', 'products', null],
    ['Unidades por caja', 'quantity', 'inventory_adjustments', 'other'],
    ['Cantidad dañada', 'quantity', 'inventory_adjustments', 'other'],
    ['Stock mínimo', 'stock_quantity', 'products', 'other'],
    ['Cantidad contada', 'quantity', 'inventory_adjustments', null],
    ['Cantidad pedida', 'quantity', 'document_lines', null],
  ] as const)('«%s» como %s de %s: %s', (title, key, target, doubt) => {
    const type = key === 'quantity' || key === 'stock_quantity' ? 'integer' : 'money';
    expect(priceTitleDoubt(title, { key, type }, target)).toBe(doubt);
  });

  it('priceTitleDoubt también pregunta en membresías (M7)', () => {
    expect(priceTitleDoubt('Precio IVA 19%', { key: 'price', type: 'money' }, 'memberships')).toBe('tax');
    expect(priceTitleDoubt('Valor total', { key: 'price', type: 'money' }, 'memberships')).toBe('total');
  });
});
