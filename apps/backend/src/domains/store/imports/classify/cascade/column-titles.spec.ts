import { mapColumnsBySynonyms, titleKey } from '@common/ai-ingest/sheets/column-mapper';
import { canonicalImportDocument, ImportArchiveIndexer } from '../../archive/import-archive-index';
import type { ImportTargetKey } from '../../contracts/imports-contract';
import { givesWay, neverTakes } from '@common/ai-ingest/sheets/column-title-rules';
import { BULK_ENTITY_PROFILES, BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { takesColumn } from '../../staging/staging-layout';
import { TITLE_PAIRS, TITLE_TABLE } from './column-titles.table-spec';
import { priceTitleDoubt } from './price-titles';
import { classifySheet } from './testing/everyday-cascade';

/**
 * QUI-1471 · todos los títulos de columna vistos en las revisiones r1 a r14.
 * La tabla de cada título está en `column-titles.table-spec.ts`; aquí, las hojas enteras.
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

const alone: typeof SHEETS = TITLE_TABLE.flatMap((row) => row.titles.map((title): (typeof SHEETS)[number] => [row.sheet, row.target, [[title, row.value, row.field], ...row.beside]]));

describe('título de columna → campo, en los dos órdenes', () => {
  const cases = [...SHEETS, ...TITLE_PAIRS, ...alone].flatMap(([sheet, target, columns]) => [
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

describe('dos títulos de la lista para el mismo valor (r15)', () => {
  const { base_price, cost_price, stock_quantity } = BULK_ENTITY_PROFILES.products.synonyms;
  const mapper = new BulkColumnMapperService();
  const bulk = (entity: 'products' | 'customers', headers: string[], value = (at: number) => String(at + 1)) =>
    mapper.mapHeaders(entity, headers, [Object.fromEntries(headers.map((h, i) => [h, value(i)]))]);

  it.each([['base_price', base_price], ['cost_price', cost_price], ['stock_quantity', stock_quantity]] as const)('%s: cualquier par se pregunta, en el importador y en la carga masiva', async (field, titles) => {
    const wrong: string[] = [];
    for (const [at, a] of titles.entries()) {
      // Con el siguiente y con el primero: cada título se cruza con uno más corto y uno más largo.
      for (const b of new Set([titles[(at + 1) % titles.length], titles[0]])) {
        if (titleKey(a) === titleKey(b) || givesWay(a, field, [a, b]) || givesWay(b, field, [a, b])) continue;
        for (const pair of [[a, b], [b, a]]) {
          const rest = field === 'base_price' ? 'Costo' : 'Precio';
          const table = await classifySheet('Productos', ['SKU', 'Producto', rest, ...pair].join(', '), 'A-1, Martillo, 9000, 12, 5');
          const asked = table.decisions.filter((d) => d.kind === 'column' && d.status === 'open').map((d) => d.column);
          if (!pair.every((title) => asked.includes(title))) wrong.push(`importador: ${pair.join(' | ')}`);
          const { rivals } = bulk('products', ['SKU', 'Producto', rest, ...pair]);
          if (JSON.stringify(rivals) !== JSON.stringify([{ field, columns: pair }])) wrong.push(`carga masiva: ${pair.join(' | ')}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('en la carga masiva, lo que la persona eligió ya no se pregunta; una columna vacía tampoco', () => {
    const headers = ['Nombre', 'Precio', 'Existencias', 'Inventario inicial'];
    const row = { Nombre: 'Martillo', Precio: '5000', Existencias: '12', 'Inventario inicial': '5' };
    expect(mapper.mapHeaders('products', headers, [row]).rivals).toEqual([{ field: 'stock_quantity', columns: ['Existencias', 'Inventario inicial'] }]);
    const chosen = mapper.mapHeaders('products', headers, [row], { Existencias: 'stock_quantity' });
    expect(chosen.rivals).toEqual([]);
    expect(chosen.headerToField.get('Existencias')).toBe('stock_quantity');
    expect(chosen.headerToField.has('Inventario inicial')).toBe(false);
    expect(mapper.mapHeaders('products', ['Nombre', 'Precio de venta', 'Precio'], [{ Nombre: 'Martillo', 'Precio de venta': '5000', Precio: '' }]).rivals).toEqual([]);
  });

  it.each([
    ['products', 'Nombre', 'Descripción del producto', 'name'],
    ['products', 'Nombre', 'Descripción', 'name'],
    ['products', 'Nombre', 'Nombre comercial', 'name'],
    ['customers', 'Nombre', 'Nombre comercial', 'first_name'],
  ] as const)('carga masiva de %s: «%s» va antes que «%s»', (entity, name, other, field) => {
    for (const headers of [[name, other], [other, name]]) {
      const { headerToField } = bulk(entity, headers, () => 'De acero');
      expect(headerToField.get(name)).toBe(field);
      expect(headerToField.has(other)).toBe(false);
      expect(bulk(entity, [other]).headerToField.get(other)).toBe(field);
    }
  });

  it('carga masiva: lo contado va antes de lo que decía el sistema, sin preguntar', () => {
    const { headerToField, rivals } = bulk('products', ['Nombre', 'Existencia actual', 'Conteo']);
    expect(headerToField.get('Conteo')).toBe('stock_quantity');
    expect(rivals).toEqual([]);
    for (const headers of [['Nombre', 'Stock inicial', 'Stock actual'], ['Stock actual', 'Stock inicial', 'Nombre']]) {
      const both = bulk('products', headers);
      expect(both.headerToField.get('Stock actual')).toBe('stock_quantity');
      expect(both.rivals).toEqual([]);
    }
  });
});

describe('lo que un título nunca puede ser', () => {
  it.each(['Costo', 'Precio unitario de compra', 'Precio de última compra', 'Valor unitario costo'])('sin otro precio que «%s», nadie le pone precio de venta al producto: se pregunta', async (title) => {
    for (const [titles, row] of [[`Código, Producto, ${title}, Existencias`, 'A-1, Martillo, 3000, 10'], [`Existencias, ${title}, Producto, Código`, '10, 3000, Martillo, A-1']]) {
      const table = await classifySheet('Productos', titles, row);
      expect(table.column_map.map((c) => c.field)).not.toContain('base_price');
      expect(table.decisions.some((d) => d.status === 'open')).toBe(true);
    }
  });

  const rejected = TITLE_TABLE.flatMap((row) => row.titles.flatMap((title) => (row.never ?? []).map((field) => [title, field, row.beside] as const)));
  it.each(rejected)('«%s» nunca es %s', (title, field) => expect(neverTakes(title, field) || !takesColumn(title, field, [title])).toBe(true));

  it('la carga masiva tampoco vende por lo que costó, ni llama al producto por su código', () => {
    const map = (headers: string[], row: string[]) =>
      Object.fromEntries(new BulkColumnMapperService().mapHeaders('products', headers, [Object.fromEntries(headers.map((h, i) => [h, row[i]]))]).headerToField);
    for (const turn of [<T>(list: T[]) => list, <T>(list: T[]) => [...list].reverse()]) {
      expect(map(turn(['Código del producto', 'Nombre del producto', 'Precio', 'Inventario valorizado']), turn(['001', 'Martillo', '5000', '120000']))).toEqual({ 'Código del producto': 'sku', 'Nombre del producto': 'name', Precio: 'base_price' });
      expect(map(turn(['Código', 'Producto', 'Precio unitario de compra']), turn(['001', 'Martillo', '3000']))).toEqual({ 'Código': 'sku', Producto: 'name', 'Precio unitario de compra': 'cost_price' });
      // m15: «120000» looks like a code, but the title says it is money.
      for (const value of ['Valor inventario', 'Costo total']) expect(map(turn(['Nombre del producto', 'Precio', value]), turn(['Martillo', '5000', '120000']))[value]).not.toBe('sku');
    }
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
    // Dos fechas o dos totales: manda la lista cerrada, no la que esté primero (r15)
    ...(
      [
        ['Fecha emisión', 'Fecha factura'], ['Fecha factura', 'Fecha venta'], ['Fecha de la factura', 'Fecha del pedido'], ['Fecha factura', 'Fecha entrega factura'], ['Fecha emisión', 'Fecha de entrega de la factura'],
        ['Fecha registro', 'Fecha entrega'], ['Fecha', 'Fecha factura'], ['Fecha venta', 'Fecha despacho'], ['Fecha de registro', 'Fecha envío'], ['Emisión', 'Registro'], ['Fecha documento', 'Fecha comprobante'],
        ['Fecha envío', 'Fecha entrega pedido'],
      ] as const
    ).map(([own, other]): [string, [string, string][], Read] => ['historical_sales', [[own, '15/03/2026'], [other, '20/04/2026'], ['Factura', 'FV-120']], { entry_date: '2026-03-15' }]),
    ['payments_history', [['Fecha pago', '15/03/2026'], ['Fecha recibo', '20/04/2026']], { entry_date: '2026-03-15' }],
    ...(
      [
        ['Total con IVA', 'Total'], ['Total factura', 'Total'], ['Total factura', 'Total venta'], ['Gran total', 'Total'], ['Total', 'Valor venta'], ['Valor', 'Total propina'], ['Total', 'Total propina'], ['Total a pagar', 'Total domicilio'],
        ['Valor neto', 'Valor'], ['Valor', 'Valor domicilio'], ['Total', 'Total mercancía'], ['Total COP', 'Total'], ['Valor factura', 'Valor compra'], ['Neto a pagar', 'Total efectivo'],
      ] as const
    ).map(([own, other]): [string, [string, string][], Read] => ['historical_sales', [['Factura', 'FV-120'], [own, '1000'], [other, '840']], { total: '1000.0000' }]),
    ['payments_history', [['Recibo', 'RC-1'], ['Valor pagado', '1000'], ['Abono a capital', '840']], { total: '1000.0000' }],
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
