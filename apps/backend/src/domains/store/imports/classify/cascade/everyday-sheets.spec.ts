import { EmployeesImportTarget } from '../../adapters/employees.import-target';
import { InventoryAdjustmentsImportTarget } from '../../adapters/inventory-adjustments.import-target';
import { LayawayOpeningImportTarget } from '../../adapters/layaway/layaway-opening.import-target';
import { CustomersImportTargetAdapter } from '../../adapters/party/customers-import-target.adapter';
import { CustomersImportTarget, SuppliersImportTarget } from '../../adapters/party/party-import-target.handler';
import { SuppliersImportTargetAdapter } from '../../adapters/party/suppliers-import-target.adapter';
import { ProductsImportTargetAdapter } from '../../adapters/products-import-target.adapter';
import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import type { CascadeTableResult } from './cascade.types';
import { ImportCascadeService } from './import-cascade.service';
import { RegistryCascadeTargetCatalog } from './target-catalog';

/**
 * QUI-1471 · las hojas de todos los días.
 *
 * Como dueño que trae su negocio desde otro sistema, quiero que mi inventario
 * y mis clientes entren sin rodeos, y que Vendix me pregunte cuando un título
 * puede ser otra cosa, para que nada quede con un precio que no es.
 */
const inner = (entity: string) => ({ entity, requiredPermission: `store:${entity}:create`, templateColumns: () => [] }) as never;

function service(): ImportCascadeService {
  const registry = new ImportTargetRegistry();
  registry.register(new CustomersImportTarget(new CustomersImportTargetAdapter(inner('customers'), {} as never)));
  registry.register(new SuppliersImportTarget(new SuppliersImportTargetAdapter(inner('suppliers'), {} as never)));
  registry.register(new ProductsImportTargetAdapter(inner('products'), {} as never, {} as never, {} as never));
  registry.register(new InventoryAdjustmentsImportTarget({} as never, {} as never));
  registry.register(new EmployeesImportTarget({} as never, {} as never));
  registry.register(new LayawayOpeningImportTarget({} as never));
  return new ImportCascadeService(new RegistryCascadeTargetCatalog(registry), {} as never, {} as never, undefined, undefined, IMPORT_DEFERRED_KINDS);
}
const cascade = service();

async function classify(sheet: string, headers: string, ...rows: string[]): Promise<CascadeTableResult> {
  const cells = [headers, ...rows].map((line) => line.split(', '));
  const [table] = new TableNormalizer({ today: '2026-12-31' }).normalize({ table_key: 's1', locator: sheet, rows: cells });
  const { tables } = await cascade.classify({
    run_id: 1, run_public_id: 'p', revision: 0, attempt: 1, store_id: 1, organization_id: 1, today: '2026-12-31', ai_disabled: true,
    tables: [{ table_id: 's1', source_id: 1, table_key: 's1', locator: sheet, sheet_name: sheet, format: 'sheet', table }],
  } as never);
  return tables[0];
}
const openOf = (table: CascadeTableResult, kind: string) => table.decisions.filter((d) => d.kind === kind && d.status === 'open');
const kindOf = (table: CascadeTableResult) => table.target.key ?? table.deferred_kind ?? table.unsupported_kind ?? null;
const fieldOf = (table: CascadeTableResult, column: string) => table.column_map.find((c) => c.column === column)?.field;
const noticesOf = (table: CascadeTableResult) => table.notices.map((n) => n.key);

describe('inventario con «Valor total»', () => {
  const ROWS = ['A-1, Martillo, 10, 3000, 30000', 'A-2, Puntilla, 4, 500, 2000'];

  it.each(['Inventario', 'Existencias', 'Hoja1', 'Productos'])('«%s» entra como productos, nunca como planes separe', async (sheet) => {
    const table = await classify(sheet, 'Código, Producto, Cantidad, Precio unitario, Valor total', ...ROWS);
    expect(table.target.key).toBe('products');
    expect(fieldOf(table, 'Precio unitario')).toBe('base_price');
    expect(fieldOf(table, 'Valor total')).toBeNull();
  });

  it.each([
    ['Hoja1', 'Plan, Cliente, Producto, Total, Abonado, Saldo', 'PS-1, Ana Prueba, Nevera, 900000, 300000, 600000'],
    ['Planes separe', 'Producto, Cantidad, Precio unitario, Valor total', 'Nevera, 1, 900000, 900000'],
  ])('un plan separe de verdad lo sigue siendo: «%s» con %s', async (sheet, headers, row) => {
    expect((await classify(sheet, headers, row)).target.key).not.toBe('products');
  });
});

describe('hoja «Clientes» sin dirección', () => {
  it.each([
    ['Nombre, Cédula, Teléfono', 'Ana Prueba, 1090000900, 3005550090'],
    ['Nombres y apellidos, Cédula, Celular', 'Ana Prueba, 1090000900, 3005550090'],
    ['Tipo de identificación, Identificación, Nombre, Teléfono, Correo', 'CC, 1090000900, Ana Prueba, 3005550090, ana@correo.test'],
    ['Nombres, Apellidos, Documento, Celular, Correo', 'Ana, Prueba, 1090000900, 3005550090, ana@correo.test'],
  ])('%s → Clientes sin preguntar', async (headers, row) => {
    const table = await classify('Clientes', headers, row);
    expect({ key: table.target.key, asks: openOf(table, 'target').length }).toEqual({ key: 'customers', asks: 0 });
  });

  it.each([
    ['Clientes y empleados', 'Nombre, Cédula, Teléfono', 'Ana Prueba, 1090000900, 3005550090'],
    ['Empleados', 'Nombre, Cédula, Teléfono', 'Ana Prueba, 1090000900, 3005550090'],
    ['Clientes', 'Nombre, Cédula, Teléfono, Cargo', 'Ana Prueba, 1090000900, 3005550090, Cajera'],
  ])('«%s» con %s no entra sola a Clientes', async (sheet, headers, row) => {
    expect((await classify(sheet, headers, row)).target.key).not.toBe('customers');
  });
});

describe('nombres de personas', () => {
  it.each(['Nombres y apellidos', 'Nombre y apellido', 'Apellidos y nombres', 'Nombres y apellidos del cliente'])('«%s» es el nombre completo', async (title) => {
    const table = await classify('Clientes', `${title}, Cédula, Celular`, 'Ana Prueba, 1090000900, 3005550090');
    expect(fieldOf(table, title)).toBe('full_name');
  });

  it('también en Empleados', async () => {
    const table = await classify('Empleados', 'Nombres y apellidos, Cédula, Cargo, Salario', 'Ana Prueba, 1090000900, Cajera, 2000000');
    expect([table.target.key, fieldOf(table, 'Nombres y apellidos'), fieldOf(table, 'Salario')]).toEqual(['employees', 'full_name', 'base_salary']);
  });

  it('«Nombre comercial» no le quita el lugar a «Nombre cliente»: se pregunta', async () => {
    const table = await classify('Clientes', 'Nombre cliente, Nombre comercial, Cédula, Celular', 'Ana Prueba, Tienda Ana, 1090000900, 3005550090');
    expect([fieldOf(table, 'Nombre cliente'), fieldOf(table, 'Nombre comercial')]).toEqual(['full_name', null]);
    expect(openOf(table, 'column')).toEqual([expect.objectContaining({ column: 'Nombre comercial' })]);
  });
});

describe('salarios que no son el salario base', () => {
  const ROW = 'Ana, Prueba, 1090000900, Cajera, 4500000';
  it.each(['Salario neto', 'Sueldo neto', 'Salario anterior'])('«%s» se pregunta', async (title) => {
    const table = await classify('Empleados', `Nombres, Apellidos, Cédula, Cargo, ${title}`, ROW);
    expect([table.target.key, fieldOf(table, title)]).toEqual(['employees', null]);
    expect(openOf(table, 'column')).toEqual([expect.objectContaining({ column: title, suggested: null })]);
  });

  it('con «Salario anterior» y «Salario actual», el base es el actual', async () => {
    const table = await classify('Empleados', 'Nombres, Apellidos, Cédula, Cargo, Salario anterior, Salario actual', `${ROW}, 5000000`);
    expect([fieldOf(table, 'Salario anterior'), fieldOf(table, 'Salario actual')]).toEqual([null, 'base_salary']);
  });
});

describe('una lista de productos sin precio', () => {
  it.each([
    ['Código, Nombre', 'A-1, Martillo'],
    ['Código, Nombre, Categoría', 'A-1, Martillo, Herramientas'],
  ])('«Productos» con %s no entra sola a Proveedores', async (headers, row) => {
    const table = await classify('Productos', headers, row);
    expect([table.target.key, openOf(table, 'target').length]).toEqual([null, 1]);
  });
});

describe('hojas de ventas, facturas, impuestos o préstamos', () => {
  it.each(['Impuestos', 'Ingresos', 'Por cobrar', 'Facturas', 'Préstamos', 'Ventas enero', 'Gastos', 'Anticipos'])('«%s» con Nombre y Valor no crea productos', async (sheet) => {
    const table = await classify(sheet, 'Nombre, Valor', 'IVA, 100000', 'ICA, 50000');
    expect(table.target.key).toBeNull();
  });

  it.each(['Productos ventas', 'Inventario facturas', 'Hoja1'])('«%s» sigue siendo de productos', async (sheet) => {
    expect((await classify(sheet, 'Código, Nombre, Precio', 'A-1, Martillo, 3000')).target.key).toBe('products');
  });
});

describe('títulos de precio y costo que pueden ser otra cosa', () => {
  it.each([
    ['Código, Producto, Cantidad, Costo, Valor total', 'Valor total', 'imports.notice.price_total'],
    ['Código, Producto, Cantidad, Costo total, Precio', 'Costo total', 'imports.notice.price_total'],
    ['Código, Producto, Cantidad, Costo, Precio con IVA', 'Precio con IVA', 'imports.notice.price_tax'],
    ['Código, Producto, Cantidad, Costo, Precio sin IVA', 'Precio sin IVA', 'imports.notice.price_tax'],
    ['Código, Producto, Cantidad, Costo, Precio IVA incluido', 'Precio IVA incluido', 'imports.notice.price_tax'],
    ['Código, Producto, Cantidad, Costo, Precio venta c/IVA', 'Precio venta c/IVA', 'imports.notice.price_tax'],
    ['Código, Producto, Cantidad, Costo, Precio venta s/IVA', 'Precio venta s/IVA', 'imports.notice.price_tax'],
    ['Código, Producto, Cantidad, Costo, Precio c/u c/IVA', 'Precio c/u c/IVA', 'imports.notice.price_tax'],
    ['Código, Producto, Cantidad, Costo, Precio + IVA', 'Precio + IVA', 'imports.notice.price_tax'],
  ])('%s: pregunta qué es «%s»', async (headers, column, notice) => {
    const table = await classify('Productos', headers, 'A-1, Martillo, 10, 3000, 30000', 'A-2, Puntilla, 4, 500, 2000');
    expect(table.target.key).toBe('products');
    expect(fieldOf(table, column)).toBeNull();
    expect(openOf(table, 'column')).toEqual([expect.objectContaining({ column, suggested: null })]);
    expect(noticesOf(table)).toEqual([notice]);
  });

  it('un precio y un costo de una unidad se toman sin preguntar', async () => {
    const table = await classify('Productos', 'Código, Producto, Costo unitario, Precio de venta al público', 'A-1, Martillo, 3000, 5000');
    expect([fieldOf(table, 'Costo unitario'), fieldOf(table, 'Precio de venta al público')]).toEqual(['cost_price', 'base_price']);
    expect(openOf(table, 'column')).toEqual([]);
  });

  it('en una hoja de existencias, «Costo total» tampoco entra como costo de una unidad', async () => {
    const table = await classify('Conteo', 'SKU, Cantidad, Bodega, Costo total', 'A-1, 10, Principal, 30000');
    expect(table.target.key).toBe('inventory_adjustments');
    expect(fieldOf(table, 'Costo total')).toBeNull();
  });
});
