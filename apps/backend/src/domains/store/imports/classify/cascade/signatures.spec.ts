import { IMPORT_DEFERRED_KINDS } from '../../contracts/imports-contract';
import { InventoryAdjustmentsImportTarget } from '../../adapters/inventory-adjustments.import-target';
import { EmployeesImportTarget } from '../../adapters/employees.import-target';
import { InventoryBatchesImportTarget } from '../../adapters/inventory-batches/inventory-batches.import-target';
import { LocationsImportTarget } from '../../adapters/locations/locations.import-target';
import { CustomersImportTargetAdapter } from '../../adapters/party/customers-import-target.adapter';
import { CustomersImportTarget, SuppliersImportTarget } from '../../adapters/party/party-import-target.handler';
import { SuppliersImportTargetAdapter } from '../../adapters/party/suppliers-import-target.adapter';
import { ProductsImportTargetAdapter } from '../../adapters/products-import-target.adapter';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import type { CascadeTableInput } from './cascade.types';
import { buildKQuestions } from './classifier-level';
import { decisionStatus } from './decision-rule';
import { ruleLevel } from './rule-level';
import {
  NOTE_SAYS_OTHER,
  RowsBeyondSample,
  SAYS_OTHER,
  formatSignature,
  headerSignature,
  historyEvidence,
  isCustomerList,
  isSupplierDataHeader,
  offModuleSignature,
  stemsOf,
  warehouseList,
} from './signatures';
import { RegistryCascadeTargetCatalog } from './target-catalog';

/** The kind a table says it is, or `null`; `'weak'` when it only may be. */
const decisiveHeaderSignature = (headers: string[], sheet?: string, rows: string[][] = []) => {
  const evidence = historyEvidence(headers, sheet, rows);
  return evidence?.level === 'strong' ? { outcome: 'unsupported', kind: evidence.kind, via: 'headers' } : evidence && 'weak';
};

/** u2-02 · R signatures (§3.3) and the confidence × impact rule. */

describe('firmas del nivel R', () => {
  it('columnas del proveedor de un producto, con cualquier redacción (§18.4.1)', () => {
    const supplier = ['Proveedor', 'PROVEEDORES', 'Nombre del proveedor', 'Razón social proveedor', 'NIT proveedor', 'N.I.T. del Proveedor', 'Código proveedor', 'Supplier name'];
    expect(supplier.filter((h) => !isSupplierDataHeader(h))).toEqual([]);
    const other = ['Costo proveedor', 'Referencia del proveedor', 'Precio proveedor', 'Marca / Proveedor', 'Código de barras proveedor', 'EAN proveedor', 'Categoría proveedor', 'Nombre', 'Vendedor', 'NIT'];
    expect(other.filter(isSupplierDataHeader)).toEqual([]);
  });

  it('formatos estándar: OFX, MT940 y UBL por su contenido', () => {
    expect(formatSignature('text', 'OFXHEADER:100\nDATA:OFXSGML')).toMatchObject({ kind: 'bank_statement', via: 'format' });
    expect(formatSignature('text', '<OFX><SIGNONMSGSRSV1>')).toMatchObject({ kind: 'bank_statement' });
    expect(formatSignature('text', ':20:REF123\n:25:CUENTA\n:61:2612011201C100,00')).toMatchObject({ kind: 'bank_statement' });
    expect(
      formatSignature('xml', '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">'),
    ).toMatchObject({ kind: 'received_documents_xml' });
    expect(formatSignature('sheet', 'Nombre,Precio')).toBeNull();
  });

  it('CSV bancario por encabezados, sin confundirlo con asientos ni cartera', () => {
    expect(headerSignature(['Fecha', 'Descripción', 'Débito', 'Crédito', 'Saldo'])).toMatchObject({
      outcome: 'deferrable',
      kind: 'bank_statement',
    });
    expect(headerSignature(['Fecha', 'Cuenta', 'Descripción', 'Débito', 'Crédito'])).toBeNull();
    expect(headerSignature(['Cliente', 'Factura', 'Fecha', 'Concepto', 'Total', 'Saldo'])).toBeNull();
  });

  it.each([
    ...['Pagado y entregado', 'Ya entregado', 'Plan terminado', 'Separe anulado', 'Entregado'].map((status) => [status, 'layaway_history'] as const),
    ...['Sin entregar', 'No entregado', 'Pendiente por entregar', 'Pagado', 'Devuelto', 'Vigente'].map((status) => [status, null] as const),
  ])('un plan separe «%s» → %s: la misma regla con que se carga (u6-39)', (status, kind) => {
    const evidence = historyEvidence(['Cliente', 'Artículo', 'Plazo', 'Total', 'Estado'], 'Planes separe', [['Ana', 'Nevera', '30', '9000', status]]);
    expect(evidence?.level === 'strong' ? evidence.kind : null).toBe(kind);
  });

  it('ventas históricas (con CUFE o factura + total + fecha) son unsupported; la cartera no', () => {
    expect(headerSignature(['Factura', 'Fecha', 'Cliente', 'Total'])).toMatchObject({
      outcome: 'unsupported',
      kind: 'historical_sales',
    });
    expect(headerSignature(['Número', 'CUFE', 'Valor'])).toMatchObject({ kind: 'historical_sales' });
    expect(headerSignature(['Cliente', 'Factura', 'Fecha', 'Total', 'Vencimiento'])).toBeNull();
  });

  it('firmas decisivas (ganan al puntaje): CUFE o número de factura + fecha + total; no comprobante, proveedor ni cartera', () => {
    expect(decisiveHeaderSignature(['Factura', 'Fecha', 'Código', 'Producto', 'Cantidad', 'Valor unitario', 'Total', 'CUFE'])).toMatchObject({
      outcome: 'unsupported',
      kind: 'historical_sales',
    });
    expect(decisiveHeaderSignature(['Prefijo', 'Número', 'Fecha', 'Referencia', 'Cantidad', 'IVA', 'Total'])).toMatchObject({
      kind: 'historical_sales',
    });
    // u6-00: dated lines with their total are a sale already made, and an
    // invoice of a supplier is a purchase already made (§18.3).
    expect(decisiveHeaderSignature(['Comprobante', 'Fecha', 'SKU', 'Cantidad', 'Total'])).toMatchObject({ kind: 'historical_sales' });
    expect(decisiveHeaderSignature(['Proveedor', 'Factura', 'Fecha', 'Total', 'CUFE'])).toMatchObject({ kind: 'purchases_history' });
    expect(decisiveHeaderSignature(['Cliente', 'Factura', 'Fecha', 'Total', 'Saldo'])).toBeNull();
    expect(decisiveHeaderSignature(['Nombre', 'SKU', 'Precio', 'IVA', 'Cantidad'])).toBeNull();
    // Same three words without lines: a POS customer list and an AR export are not sales.
    expect(decisiveHeaderSignature(['Nombre', 'Cédula', 'Última factura', 'Fecha de registro', 'Total compras'])).toBeNull();
    expect(decisiveHeaderSignature(['Cliente', 'No. factura', 'Fecha', 'Total'])).toBeNull();
  });

  it('otros no soportados y diferidos por encabezados', () => {
    expect(headerSignature(['Activo fijo', 'Valor', 'Vida útil'])).toMatchObject({ kind: 'fixed_assets' });
    expect(headerSignature(['Cotización', 'Cliente', 'Total'])).toMatchObject({ kind: 'quotes' });
    expect(headerSignature(['Centro de costo', 'Nombre'])).toMatchObject({ kind: 'cost_centers' });
    expect(headerSignature(['Habitación', 'Tipo', 'Capacidad'])).toMatchObject({ kind: 'rooms' });
    expect(headerSignature(['SKU', 'Serial'])).toMatchObject({ kind: 'serial_numbers' });
    expect(headerSignature(['Tipo de gasto', 'Valor', 'Fecha'])).toMatchObject({ kind: 'expenses' });
    // Supplier bank data is not «cuentas bancarias de la empresa».
    expect(headerSignature(['Razón social', 'NIT', 'Banco', 'Número de cuenta'])).toBeNull();
    expect(headerSignature(['Nombre', 'SKU', 'Precio'])).toBeNull();
    // A cost center inside an expense keeps the expense shape.
    expect(headerSignature(['Tipo de gasto', 'Valor', 'Centro de costos'])).toMatchObject({ kind: 'expenses' });
  });
});

describe('datos históricos de §18.3 (u6-00): decisivos, nunca un módulo parecido', () => {
  it.each([
    ['inventory_movements', ['Fecha', 'SKU', 'Producto', 'Tipo de movimiento', 'Cantidad']],
    ['inventory_movements', ['Código', 'Descripción', 'Saldo inicial', 'Entradas', 'Salidas', 'Saldo final']],
    ['inventory_movements', ['Fecha', 'Código', 'Producto', 'Documento', 'Cantidad', 'Saldo']],
    ['purchases_history', ['Factura de compra', 'Fecha', 'NIT', 'Total']],
    ['payments_history', ['Recibo de caja', 'Fecha', 'Cliente', 'Valor']],
    ['payments_history', ['Comprobante de egreso', 'Fecha', 'Proveedor', 'Valor']],
    ['payments_history', ['Fecha', 'Cliente', 'Documento', 'Abono']],
    ['credit_notes', ['Nota crédito', 'Fecha', 'Cliente', 'Total']],
    ['cash_sessions', ['Caja', 'Cajero', 'Fecha apertura', 'Fecha cierre', 'Efectivo']],
    ['lodging_reservations', ['Reserva', 'Huésped', 'Habitación', 'Check-in', 'Check-out', 'Total']],
    ['commissions', ['Vendedor', 'Periodo', 'Ventas', 'Comisión']],
    ['settled_receivables', ['Factura', 'Cliente', 'Fecha de pago', 'Valor pagado']],
  ])('%s · %j', (kind, headers) => {
    expect(decisiveHeaderSignature(headers)).toEqual({ outcome: 'unsupported', kind, via: 'headers' });
  });

  it('el nombre de la hoja lo dice cuando los encabezados no', () => {
    expect(decisiveHeaderSignature(['Código', 'Nombre', 'Cantidad'], 'Kardex 2025')).toMatchObject({ kind: 'inventory_movements' });
    expect(decisiveHeaderSignature(['Fecha', 'Producto', 'Valor'], 'Ventas')).toMatchObject({ kind: 'historical_sales' });
    // Without a date it is a list for selling, not sales.
    expect(decisiveHeaderSignature(['Código', 'Nombre', 'Precio'], 'Ventas')).toBeNull();
  });

  it.each([
    ['productos con stock', ['Nombre', 'SKU', 'Precio', 'Costo', 'Cantidad', 'Proveedor', 'Marca', 'IVA']],
    ['existencias con lote', ['SKU', 'Producto', 'Cantidad', 'Lote', 'Fecha de vencimiento']],
    ['conteo con fecha', ['Fecha', 'SKU', 'Producto', 'Cantidad']],
    ['productos con comisión', ['Nombre', 'SKU', 'Precio', 'Comisión']],
    ['clientes', ['Nombre', 'Cédula', 'Teléfono', 'Correo', 'Dirección', 'Fecha de registro', 'Forma de pago']],
    ['proveedores', ['Proveedor', 'NIT', 'Contacto', 'Plazo de pago', 'Banco', 'Número de cuenta']],
    ['cartera', ['Cliente', 'Factura', 'Fecha', 'Total', 'Saldo']],
    ['asientos', ['Fecha', 'Comprobante', 'Cuenta', 'Tercero', 'Débito', 'Crédito']],
    ['pedido', ['Orden de compra', 'Fecha', 'SKU', 'Cantidad', 'Costo']],
  ])('no se confunde con %s', (_name, headers) => {
    expect(decisiveHeaderSignature(headers)).toBeNull();
  });

  /** Every shape a reviewer slipped past the first signature, plus their neighbours. */
  it.each([
    [['Fecha', 'SKU', 'Producto', 'Tipo', 'Cantidad', 'Bodega']],
    [['Fecha', 'Código', 'Producto', 'Motivo', 'Cantidad', 'Bodega']],
    [['Fecha', 'SKU', 'Tipo', 'Cantidad']],
    [['Fecha', 'SKU', 'Tipo', 'Cantidad', 'Costo unitario']],
    [['Fecha', 'Código', 'Descripción', 'Tipo', 'Cantidad', 'Costo']],
    [['Fecha', 'Referencia', 'Producto', 'E/S', 'Cantidad', 'Bodega']],
    [['Fecha', 'SKU', 'Operación', 'Cantidad']],
    [['Fecha', 'SKU', 'Bodega origen', 'Bodega destino', 'Cantidad']],
    [['SKU', 'Producto', 'Bodega origen', 'Bodega destino', 'Cantidad']],
    [['SKU', 'Producto', 'Ingresos', 'Egresos', 'Saldo']],
    [['Fecha', 'SKU', 'Tipo', 'Cantidad', 'Costo total', 'Saldo']],
    [['Fecha', 'SKU', 'Producto', 'Tipo', 'Cantidad', 'Precio']],
    [['Fecha registro', 'SKU', 'Tipo mov.', 'Cantidad']],
  ])('kardex por sus encabezados: %j', (headers) => {
    expect(decisiveHeaderSignature(headers)).toMatchObject({ kind: 'inventory_movements' });
  });

  it('kardex por el nombre de la hoja «Movimientos», solo si lleva producto y cantidad', () => {
    expect(decisiveHeaderSignature(['Código', 'Producto', 'Cantidad'], 'Movimientos')).toMatchObject({ kind: 'inventory_movements' });
    expect(decisiveHeaderSignature(['Referencia', 'Descripción', 'Valor'], 'Movimientos')).toBeNull();
  });

  it.each([
    ['dice entrada o salida, sin fecha', ['SKU', 'Clasificación', 'Cantidad'], [['A1', 'Entrada compra', '10'], ['B2', 'Salida', '3']]],
    ['dice E o S', ['SKU', 'Mvt', 'Cantidad'], [['A1', 'E', '10'], ['B2', 'S', '3']]],
    ['nombra compras y ventas con fecha', ['Fecha', 'SKU', 'Detalle', 'Cantidad'], [['2025-11-01', 'A1', 'Compra', '10'], ['2025-11-02', 'B2', 'Venta', '3']]],
  ])('kardex por sus filas: %s', (_name, headers, rows) => {
    expect(decisiveHeaderSignature(headers, undefined, rows)).toMatchObject({ kind: 'inventory_movements' });
  });

  /** Third review: forms that slipped past, with the rows the reviewers used. */
  const two = (a: string[], b: string[]) => [a, b];
  it.each([
    [['SKU', 'F. Movimiento', 'Tipo Mov', 'Cantidad'], two(['A1', '01/11', 'ENT', '10'], ['A1', '02/11', 'SAL', '3'])],
    [['Código', 'Producto', 'Tipo Mov', 'Cantidad', 'Bodega'], two(['A1', 'Café', 'ENT', '10', 'P'], ['A1', 'Café', 'SAL', '3', 'P'])],
    [['SKU', 'Día', 'Tipo Mov', 'Cantidad'], two(['A1', '1', 'ENT', '10'], ['A1', '2', 'SAL', '3'])],
    [['SKU', 'Movimiento', 'Cantidad'], two(['A1', '+', '10'], ['A1', '-', '3'])],
    [['SKU', 'Signo', 'Cantidad'], two(['A1', '+', '10'], ['A1', '-', '3'])],
    [['SKU', 'Dcto', 'Cantidad'], two(['A1', 'EN-001', '10'], ['A1', 'SA-001', '3'])],
    [['SKU', 'Dcto', 'Cantidad'], two(['A1', 'EN001', '10'], ['A1', 'SA001', '3'])],
    [['SKU', 'Clase', 'Cantidad'], two(['A1', 'Positivo', '10'], ['A1', 'Negativo', '3'])],
    [['SKU', 'Clase', 'Cantidad'], two(['A1', 'Positivo', '10'], ['B2', 'Positivo', '3'])],
    [['SKU', 'Cantidad'], two(['A1', '+10'], ['A1', '-3'])],
    [['Fecha de transacción', 'SKU', 'Tipo', 'Cantidad', 'Bodega'], two(['2025-11-01', 'A1', 'Compra', '10', 'P'], ['2025-11-01', 'A1', 'Venta', '3', 'P'])],
    ...['Fecha de creación', 'F. Mov', 'Fecha contable', 'Fecha del documento', 'Fecha de proceso', 'Fecha efectiva', 'Día'].map(
      (date): [string[], string[][]] => [[date, 'SKU', 'Producto', 'Detalle', 'Cantidad'], two(['2025-11-01', 'A1', 'Café', 'FC-120', '10'], ['2025-11-02', 'A1', 'Café', 'FV-88', '3'])],
    ),
    [['SKU', 'Detalle', 'Cantidad'], two(['A1', 'Compra', '10'], ['B2', 'Venta', '3'])],
    [['Fecha', 'SKU', 'Cantidad', 'Existencia anterior', 'Existencia nueva', 'Bodega'], two(['2025-11-01', 'A1', '3', '10', '13', 'P'], ['2025-11-01', 'A1', '2', '13', '15', 'P'])],
    [['Fecha', 'Código', 'Bodega', 'Stock anterior', 'Cantidad', 'Stock final'], two(['2025-11-01', 'A1', 'P', '10', '3', '13'], ['2025-11-01', 'A1', 'P', '13', '2', '15'])],
    [['Código', 'Producto', 'Stock inicial', 'Compras', 'Ventas', 'Stock final'], two(['A1', 'Café', '10', '5', '2', '13'], ['B2', 'Té', '1', '1', '1', '1'])],
    [['SKU', 'Movimiento', 'Cantidad', 'Bodega'], two(['A1', 'EN', '10', 'P'], ['A1', 'SA', '3', 'P'])],
    [['SKU', 'Mov.', 'Cantidad'], two(['A1', 'ENT', '10'], ['A1', 'SAL', '3'])],
    [['SKU', 'Tipo', 'Cantidad'], two(['A1', 'ENT', '10'], ['A1', 'SAL', '3'])],
    [['Fecha', 'SKU', 'Cantidad', 'Observación'], two(['2025-11-01', 'A1', '1', 'Merma'], ['2025-11-01', 'B2', '2', 'Daño'])],
    [['SKU', 'Tipo', 'Existencias'], two(['A1', 'Entrada', '10'], ['A1', 'Salida', '3'])],
    [['Fecha', 'SKU', 'Tipo', 'Existencias'], two(['2025-11-01', 'A1', 'Entrada', '10'], ['2025-11-01', 'A1', 'Salida', '3'])],
    [['SKU', 'Producto', 'No. documento', 'Cantidad'], two(['A1', 'Café', '1001', '10'], ['A1', 'Café', '1002', '3'])],
  ])('kardex de la tercera revisión: %j', (headers, rows) => {
    expect(decisiveHeaderSignature(headers, undefined, rows)).toMatchObject({ kind: 'inventory_movements' });
  });

  it.each([
    ['existencias a una fecha', ['Fecha de corte', 'SKU', 'Producto', 'Existencias'], two(['2025-11-01', 'A1', 'Café', '10'], ['2025-11-02', 'A1', 'Café', '3'])],
    ['saldos a hoy', ['Fecha', 'SKU', 'Producto', 'Saldo'], two(['2025-11-01', 'A1', 'Café', '10'], ['2025-11-01', 'B2', 'Té', '3'])],
    ['lotes del mismo producto', ['Fecha', 'SKU', 'Lote', 'Cantidad'], two(['2025-11-01', 'A1', 'L1', '10'], ['2025-11-01', 'A1', 'L2', '3'])],
    ['fila repetida', ['Fecha', 'SKU', 'Cantidad'], two(['2025-11-01', 'A1', '10'], ['2025-11-01', 'A1', '10'])],
    ['último movimiento', ['SKU', 'Producto', 'Existencia', 'Fecha último movimiento'], two(['A1', 'Café', '10', '2025-11-01'], ['B2', 'Té', '3', '2025-11-02'])],
    ['vencimientos', ['SKU', 'Cantidad', 'F. vencimiento'], two(['A1', '10', '2026-11-01'], ['A1', '3', '2026-12-01'])],
    ['categorías y bodegas con esas palabras', ['SKU', 'Categoría', 'Bodega', 'Cantidad'], two(['A1', 'Consumo', 'Ventas', '10'], ['B2', 'Consumo', 'Ventas', '3'])],
    ['SKU que empiezan por E y S', ['SKU', 'Cantidad'], two(['E-001', '10'], ['S-002', '3'])],
    ['existencias en negativo', ['SKU', 'Producto', 'Existencias'], two(['A1', 'Café', '10'], ['B2', 'Té', '-3'])],
    ['stock mínimo y actual', ['SKU', 'Producto', 'Stock mínimo', 'Stock actual'], two(['A1', 'Café', '5', '10'], ['B2', 'Té', '1', '3'])],
    ['clientes con saldo', ['Código', 'Nombre', 'Documento', 'Fecha de ingreso', 'Saldo'], two(['C1', 'Ana', '52', '2025-11-01', '10'], ['C2', 'Luis', '79', '2025-11-02', '3'])],
    ['clientes con compras', ['Nombre', 'Documento', 'Teléfono', 'Cantidad de compras'], two(['Ana', '52', '300', '10'], ['Luis', '79', '301', '3'])],
    ['productos con fecha, proveedor y precio de venta', ['Fecha', 'SKU', 'Nombre', 'Proveedor', 'Costo', 'Precio de venta', 'Cantidad'], two(['2025-11-01', 'A1', 'Café', 'X', '5', '9', '10'], ['2025-11-02', 'B2', 'Té', 'X', '5', '9', '3'])],
  ])('no es historial: %s', (_name, headers, rows) => {
    expect(decisiveHeaderSignature(headers, undefined, rows)).toBeNull();
  });

  it.each([
    ['conteo de un día', ['Fecha', 'SKU', 'Producto', 'Cantidad', 'Bodega'], [['2025-11-01', 'A1', 'Café', '10', 'P'], ['2025-11-01', 'A1', 'Café', '3', 'Norte']]],
    ['tipo de producto en una lista con precio', ['Nombre', 'SKU', 'Tipo', 'Precio', 'Cantidad', 'Fecha'], [['Café', 'A1', 'Producto', '900', '4', '2025-11-01'], ['Corte', 'B2', 'Servicio', '800', '1', '2025-11-02']]],
    ['tallas', ['SKU', 'Talla', 'Cantidad'], [['A1', 'S', '10'], ['B2', 'M', '3']]],
  ])('no es kardex: %s', (_name, headers, rows) => {
    expect(decisiveHeaderSignature(headers, undefined, rows)).toBeNull();
  });

  it.each([
    [['Nombre', 'SKU', 'Precio', 'Costo', 'Cantidad', 'Proveedor', 'Fecha de compra']],
    [['SKU', 'Producto', 'Cantidad', 'Costo', 'Precio', 'Fecha de compra']],
    [['Nombre', 'SKU', 'Precio', 'Comisión vendedor', 'Precio de venta']],
  ])('una lista de productos con su precio no es historial: %j', (headers) => {
    expect(decisiveHeaderSignature(headers)).toBeNull();
  });

  /** Fourth review: a kardex without date, type or balance, and dated lines whose product never comes back. */
  const days = (n: number, row: (i: number) => string[]) => Array.from({ length: n }, (_, i) => row(i));
  const day = (i: number) => `2025-11-${String((i % 25) + 1).padStart(2, '0')}`;
  it.each([
    [['SKU', 'Cantidad', 'Saldo'], [['A1', '10', '10'], ['A1', '-3', '7'], ['A1', '5', '12']]],
    [['SKU', 'Bodega', 'Cantidad', 'Saldo'], [['A1', 'P', '10', '10'], ['A1', 'P', '-3', '7']]],
    [['SKU', 'Factura', 'Cantidad', 'Bodega'], two(['A1', 'FC-120', '10', 'P'], ['A1', 'FV-88', '3', 'P'])],
    [['SKU', 'Detalle', 'Cantidad', 'Bodega'], two(['A1', 'FC-120', '10', 'P'], ['B2', 'FV-88', '3', 'P'])],
    [['SKU', 'Type', 'Quantity'], two(['A1', 'Purchase', '10'], ['A1', 'Sale', '3'])],
    [['SKU', 'Item', 'Type', 'Quantity'], two(['A1', 'Coffee', 'Purchase', '10'], ['B2', 'Tea', 'Sale', '3'])],
    [['SKU', 'Producto', 'Cantidad'], two(['A1', 'Café', '10'], ['A1', 'Café', '-3'])],
    [['SKU', 'Cantidad', 'Precio'], two(['A1', '10', '900'], ['A1', '3-', '900'])],
    [['Fecha', 'SKU', 'Cantidad', 'Bodega', 'Observación'], days(100, (i) => [day(i), `P${i}`, '4', 'P', `${i % 2 ? 'FV' : 'FC'} ${100 + i}`])],
    [['SKU', 'Producto', 'Cantidad', 'Bodega'], days(20, (i) => [`P${i % 5}`, `Café ${i % 5}`, `${i % 2 ? -3 : 10 + i}`, 'P'])],
  ])('kardex de la cuarta revisión: %j', (headers, rows) => {
    expect(decisiveHeaderSignature(headers, undefined, rows)).toMatchObject({ kind: 'inventory_movements' });
  });

  it.each([
    ['un producto contado dos veces por error', ['SKU', 'Cantidad'], days(30, (i) => [`P${Math.min(i, 28)}`, `${i + 1}`])],
    ['conteo de una mañana', ['Fecha y hora', 'SKU', 'Cantidad'], two(['2025-11-01 08:10', 'A1', '10'], ['2025-11-01 09:30', 'B2', '3'])],
    ['tallas del mismo código', ['SKU', 'Talla', 'Color', 'Cantidad'], two(['A1', 'S', 'Rojo', '10'], ['A1', 'M', 'Rojo', '3'])],
    ['misma prenda con otra referencia', ['Producto', 'Referencia', 'Cantidad'], two(['Camisa', 'R1', '10'], ['Camisa', 'R2', '3'])],
    ['existencias con su fecha de ingreso', ['SKU', 'Producto', 'Cantidad', 'Fecha de ingreso'], two(['A1', 'Café', '10', '2025-11-01'], ['B2', 'Té', '3', '2025-11-02'])],
    ['productos con proveedor y fecha', ['Código', 'Nombre', 'Precio', 'Costo', 'Cantidad', 'Proveedor', 'Fecha'], two(['A1', 'Café', '900', '500', '10', 'X', '2025-11-01'], ['B2', 'Té', '800', '400', '3', 'X', '2025-11-02'])],
    ['productos con precio y fecha', ['Nombre', 'SKU', 'Precio', 'Cantidad', 'Fecha'], two(['Café', 'A1', '900', '10', '2025-11-01'], ['Té', 'B2', '800', '3', '2025-11-02'])],
    ['mínimos y máximos', ['Código', 'Nombre', 'Precio', 'Stock mínimo', 'Stock máximo', 'Stock actual'], two(['A1', 'Café', '900', '1', '9', '5'], ['B2', 'Té', '800', '1', '9', '3'])],
    ['proveedores', ['Proveedor', 'NIT', 'Teléfono', 'Correo'], two(['X', '900', '300', 'x@x.co'], ['Y', '901', '301', 'y@y.co'])],
    ['productos con su valor y proveedor', ['Código', 'Nombre', 'Proveedor', 'Valor'], two(['A1', 'Café', 'X', '900'], ['B2', 'Té', 'X', '800'])],
    ['clientes con total de compras', ['Cliente', 'Documento', 'Teléfono', 'Total compras', 'Última compra'], two(['Ana', '52', '300', '10', '2025-11-01'], ['Luis', '79', '301', '3', '2025-11-02'])],
  ])('no es historial (cuarta revisión): %s', (_name, headers, rows) => {
    expect(decisiveHeaderSignature(headers, undefined, rows)).toBeNull();
  });

  it.each([
    ['purchases_history', ['No. compra', 'Proveedor', 'NIT', 'Total'], undefined],
    ['purchases_history', ['Proveedor', 'NIT', 'Teléfono', 'Total'], 'Compras'],
    ['purchases_history', ['NIT', 'Proveedor', 'Teléfono', 'Valor'], 'Compras 2025'],
    ['payments_history', ['Fecha', 'Proveedor', 'NIT', 'Valor'], 'Pagos a proveedores'],
    ['payments_history', ['Cliente', 'Documento', 'Recibo', 'Valor'], undefined],
    ['historical_sales', ['Fecha', 'Cliente', 'Producto', 'Cantidad', 'Precio'], 'Ventas'],
    ['historical_sales', ['Fecha', 'Producto', 'Cantidad', 'Precio'], 'Ventas 2025'],
    ['historical_sales', ['Fecha', 'Producto', 'Cantidad'], 'Detalle de ventas'],
    ['historical_sales', ['Producto', 'Cantidad vendida', 'Total vendido'], 'Ventas'],
  ])('%s, nunca un tercero ni un producto: %j (hoja %s)', (kind, headers, sheet) => {
    expect(decisiveHeaderSignature(headers, sheet)).toMatchObject({ kind });
  });

  it('una hoja «Movimientos» o «Ventas» con una lista de precios es una lista', () => {
    expect(decisiveHeaderSignature(['Código', 'Nombre', 'Precio', 'Cantidad'], 'Movimientos')).toBeNull();
    expect(decisiveHeaderSignature(['Nombre', 'Documento', 'Fecha'], 'Clientes ventas')).toBeNull();
  });

  /** May be history, may be a list: nobody decides alone (u6-00, closed list). */
  it.each<[string[], ...string[][][]]>([
    [['Fecha', 'Proveedor', 'SKU', 'Producto', 'Cantidad', 'Costo unitario']],
    [['Fecha', 'Producto', 'Cantidad', 'Valor unitario', 'Total']],
    [['Fecha', 'SKU', 'Producto', 'Cantidad'], two(['2025-11-01', 'A1', 'Café', '10'], ['2025-11-01', 'B2', 'Té', '-3'])],
    [['Fecha', 'SKU', 'Producto', 'Cantidad'], two(['2025-11-01', 'A1', 'Café', '10'], ['2025-11-01', 'A1', 'Café', '3'])],
    [['Fecha', 'SKU', 'Producto', 'Cantidad', 'Bodega'], two(['2025-11-01', 'A1', 'Café', '10', 'P'], ['2025-11-02', 'A1', 'Café', '3', 'P'])],
    [['Mes', 'SKU', 'Cantidad'], two(['Noviembre', 'A1', '10'], ['Diciembre', 'B2', '3'])],
    [['Período', 'SKU', 'Bodega', 'Cantidad'], two(['2025-11', 'A1', 'P', '10'], ['2025-12', 'A1', 'P', '3'])],
    [['SKU', 'Referencia', 'Cantidad'], two(['A1', 'FC-120', '10'], ['B2', 'FV-88', '3'])],
    [['Código', 'Entradas', 'Saldo', 'Bodega'], two(['A1', '10', '10', 'P'], ['A1', '3', '13', 'P'])],
    [['Código', 'Cantidad', 'Bodega'], two(['A1', '10', 'P'], ['A1', '3', 'P'])],
    [['Fecha', 'SKU', 'Producto', 'Cantidad', 'Bodega'], days(100, (i) => [day(i), `P${i}`, `Café ${i}`, '4', 'P'])],
    // The product comes back with another date, whatever its prices say.
    [['SKU', 'Producto', 'Cantidad', 'Costo', 'Precio', 'Fecha de compra'], two(['A1', 'Café', '10', '500', '900', '2025-11-01'], ['A1', 'Café', '5', '550', '900', '2025-12-01'])],
    [['Fecha', 'Proveedor', 'NIT', 'Total']],
    [['Orden', 'Proveedor', 'NIT', 'Total']],
    [['Cliente', 'NIT', 'Total']],
    [['No. factura', 'Proveedor', 'Producto', 'Cantidad', 'Costo']],
    [['Fecha', 'Cliente', 'Documento', 'Valor']],
    [['Factura', 'Cliente', 'Producto', 'Cantidad', 'Precio']],
    [['Fecha', 'Cliente', 'Documento', 'Total']],
    [['Fecha', 'Producto', 'Cantidad', 'Precio', 'Cliente']],
  ])('evidencia débil, se pregunta: %j', (...[headers, rows]) => {
    expect(historyEvidence(headers, undefined, rows)).toEqual({ level: 'weak' });
  });

  it('contabilidad y cartera solo mientras su destino está apagado', () => {
    const off = () => true;
    expect(offModuleSignature(['Código cuenta', 'Nombre cuenta'], off)).toBe('chart_of_accounts');
    expect(offModuleSignature(['Cuenta', 'Nombre', 'Débito', 'Crédito'], off)).toBe('opening_balances');
    expect(offModuleSignature(['Fecha', 'Cuenta', 'Débito', 'Crédito'], off)).toBe('journal_entries');
    expect(offModuleSignature(['Cliente', 'Documento', 'Teléfono', 'Factura', 'Saldo'], off)).toBe('receivables_opening');
    expect(offModuleSignature(['Proveedor', 'Factura', 'Vencimiento', 'Valor'], off)).toBe('payables_opening');
    expect(offModuleSignature(['Código', 'Nombre', 'Precio', 'Cuenta contable'], off)).toBeNull();
    expect(offModuleSignature(['Código', 'Nombre', 'Cuenta contable', 'IVA', 'Categoría'], off)).toBeNull();
    expect(offModuleSignature(['Código cuenta', 'Nombre cuenta', 'Categoría'], off)).toBe('chart_of_accounts');
    expect(offModuleSignature(['Nombre', 'Apellido', 'Dirección', 'Ciudad', 'Cuenta contable'], off)).toBeNull();
    expect(offModuleSignature(['Proveedor', 'NIT', 'Banco', 'Cuenta bancaria', 'Crédito'], off)).toBeNull();
    expect(offModuleSignature(['Código cuenta', 'Nombre cuenta'], () => false)).toBeNull();
  });
});

describe('regla confianza × impacto (§3.3)', () => {
  it('bajo impacto: ≥ 0,5 resuelta; < 0,5 o sin sugerencia abierta; null según la señal determinista', () => {
    expect(decisionStatus({ confidence: 0.9, impact: 'low', suggested: true })).toBe('resolved');
    expect(decisionStatus({ confidence: 0.6, impact: 'low', suggested: true })).toBe('resolved');
    expect(decisionStatus({ confidence: 0.4, impact: 'low', suggested: true })).toBe('open');
    expect(decisionStatus({ confidence: 0.9, impact: 'low', suggested: false })).toBe('open');
    expect(decisionStatus({ confidence: null, impact: 'low', suggested: true, matchesDeterministic: true })).toBe('resolved');
    expect(decisionStatus({ confidence: null, impact: 'low', suggested: true })).toBe('open');
  });

  it('alto impacto: siempre abierta', () => {
    expect(decisionStatus({ confidence: 0.99, impact: 'high', suggested: true, matchesDeterministic: true })).toBe('open');
  });
});

/**
 * u6-07 · Como dueño de una tienda, quiero que la hoja «Bodegas» de mi archivo
 * vaya al módulo de bodegas en cuanto exista, para no crearlas a mano; mientras
 * no exista, se sigue guardando para consulta, igual que hoy.
 */
describe('hojas de bodegas (u6-07)', () => {
  const catalog = (withLocations: boolean) => {
    const registry = new ImportTargetRegistry();
    registry.register(new InventoryAdjustmentsImportTarget({} as never, {} as never, {} as never, {} as never) as never);
    if (withLocations) registry.register(new LocationsImportTarget({} as never, {} as never));
    return new RegistryCascadeTargetCatalog(registry).list();
  };
  const { locations: _on, ...others } = IMPORT_DEFERRED_KINDS as Record<string, never>;
  const ON = { catalog: catalog(true), deferredKinds: others };
  /** The registrar is mounted and the module is still off, as it will be until u6-31. */
  const OFF = { catalog: catalog(true), deferredKinds: IMPORT_DEFERRED_KINDS };
  const TODAY = { catalog: catalog(false), deferredKinds: IMPORT_DEFERRED_KINDS };

  const input = (sheet: string, headers: string, row: string): CascadeTableInput => {
    const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: sheet, rows: [headers.split(', '), row.split('|'), row.split('|')] });
    return { table_id: 's1', source_id: 1, table_key: 's1', locator: sheet, format: 'sheet', table, sheet_name: sheet };
  };
  const LISTS: [string, string, string][] = [
    ['Bodegas', 'Bodega, Dirección, Responsable', 'Norte|Calle 1|Ana'],
    ['Bodegas', 'Código, Nombre, Dirección', 'N1|Norte|Calle 1'],
    ['Bodegas', 'Código, Nombre', 'N1|Norte'],
    ['Hoja1', 'Código bodega, Nombre bodega, Tipo, Dirección, Ciudad', 'N1|Norte|Bodega|Calle 1|Cali'],
    ['Hoja1', 'Bodega, Dirección, Teléfono', 'Norte|Calle 1|3001234567'],
    ['Sucursales', 'Sede, Ciudad, Responsable, Horario', 'Norte|Cali|Ana|8 a 5'],
  ];

  it.each(LISTS)('con el módulo encendido, «%s» (%s) va a Bodegas', (sheet, headers, row) => {
    expect(ruleLevel(input(sheet, headers, row), ON)).toMatchObject({ kind: 'target', target: 'locations', movement: 'create' });
  });

  it.each(LISTS)('con el módulo apagado, «%s» (%s) queda igual que hoy, también si ya está registrado', (sheet, headers, row) => {
    const table = input(sheet, headers, row);
    const now = ruleLevel(table, TODAY);
    expect(ruleLevel(table, OFF)).toEqual(now);
    expect(now).not.toMatchObject({ target: 'locations' });
  });

  it.each([
    ['Inventario', 'SKU, Bodega, Cantidad', 'A1|Norte|10'],
    ['Hoja1', 'Código, Nombre, Bodega', 'A1|Camiseta|Norte'],
    ['Bodega', 'Código, Descripción, Valor', 'A1|Camiseta|1000'],
    ['Bodegas', 'SKU, Producto, Cantidad', 'A1|Camiseta|10'],
    ['Hoja1', 'Nombre, Dirección, Ciudad', 'Ana Gómez|Calle 1|Cali'],
  ])('dónde está cada producto o persona no es una lista de bodegas: «%s» (%s)', (sheet, headers, row) => {
    expect(ruleLevel(input(sheet, headers, row), ON)).not.toMatchObject({ target: 'locations' });
  });

  /** The modules a real store has on: here another one may explain the table (D11). */
  const REAL = (() => {
    const registry = new ImportTargetRegistry();
    const none = {} as never;
    const inner = (entity: string) => ({ entity, requiredPermission: `store:${entity}:create`, templateColumns: () => [] }) as never;
    for (const target of [
      new ProductsImportTargetAdapter(inner('products'), none, none, none),
      new CustomersImportTarget(new CustomersImportTargetAdapter(inner('customers'), none)),
      new SuppliersImportTarget(new SuppliersImportTargetAdapter(inner('suppliers'), none)),
      new EmployeesImportTarget(none, none),
      new InventoryAdjustmentsImportTarget(none, none, none, none),
      new LocationsImportTarget(none, none),
    ]) registry.register(target as never);
    return { catalog: new RegistryCascadeTargetCatalog(registry).list(), deferredKinds: others };
  })();

  it.each([
    ['Hoja1', 'Nombre, Apellido, Teléfono, Correo, Dirección, Ciudad, Bodega', 'Ana|Ruiz|3001234567|ana@correo.co|Calle 1|Cali|Norte', 'customers'],
    ['Hoja1', 'Nombre, Correo, Teléfono, Dirección, Ciudad, Almacén', 'Ana|ana@correo.co|3001234567|Calle 1|Cali|Norte', 'customers'],
    ['Hoja1', 'Nombres, Apellidos, Correo, Ciudad, Bodega', 'Ana|Ruiz|ana@correo.co|Cali|Norte', 'customers'],
    ['Hoja1', 'Nombre, Teléfono, Dirección, Ciudad, Bodega', 'Ana|3001234567|Calle 1|Cali|Norte', 'customers'],
    ['Hoja1', 'Proveedor, Teléfono, Dirección, Ciudad, Bodega', 'Granos SAS|3001234567|Calle 1|Cali|Norte', null],
    ['Empleados', 'Empleado, Cargo, Teléfono, Ciudad, Bodega', 'Ana Ruiz|Cajera|3001234567|Cali|Norte', null],
    ['Sedes', 'Nombre, Apellido, Correo, Teléfono, Ciudad', 'Ana|Ruiz|ana@correo.co|3001234567|Cali', null],
    ['Bodegas', 'Nombre, Apellido, Correo, Teléfono, Dirección, Ciudad', 'Ana|Ruiz|ana@correo.co|3001234567|Calle 1|Cali', null],
  ])('una lista de personas con su bodega no es la de bodegas: «%s» (%s) → %s', (sheet, headers, row, target) => {
    expect(ruleLevel(input(sheet, headers, row), REAL)).toMatchObject({ kind: 'target', target });
  });

  it.each([
    ...LISTS.filter(([sheet, headers]) => !(sheet === 'Hoja1' && headers.includes('Teléfono'))),
    ['Bodegas', 'Nombre, Dirección', 'Norte|Calle 1'],
    ['Bodegas', 'Bodega, Dirección, Ciudad, Teléfono', 'Norte|Calle 1|Cali|3001234567'],
  ])('con los demás módulos encendidos, «%s» (%s) sigue yendo a Bodegas', (sheet, headers, row) => {
    expect(ruleLevel(input(sheet, headers, row), REAL)).toMatchObject({ kind: 'target', target: 'locations' });
  });

  it('«Bodega, Dirección, Teléfono» en una hoja sin nombre también puede ser de clientes: se pregunta', () => {
    expect(ruleLevel(input('Hoja1', 'Bodega, Dirección, Teléfono', 'Norte|Calle 1|3001234567'), REAL)).toMatchObject({ kind: 'target', target: null });
  });

  it('la firma deja de mandarlas al archivo solo con el módulo encendido', () => {
    const headers = ['Bodega', 'Dirección', 'Ciudad'];
    expect(headerSignature(headers)).toMatchObject({ outcome: 'unsupported', kind: 'locations' });
    expect(headerSignature(headers, { warehouses: true })).toBeNull();
    expect(historyEvidence(['Bodega', 'Dirección', 'Responsable'], 'Bodegas', [])).toMatchObject({ kind: 'locations' });
    expect(historyEvidence(['Bodega', 'Dirección', 'Responsable'], 'Bodegas', [], { warehouses: true })).toBeNull();
    expect([warehouseList(headers), warehouseList(['Código', 'Nombre', 'Bodega']), warehouseList(['Nombre', 'Precio'])]).toEqual(['says', 'may', null]);
  });

  it('el clasificador ve Bodegas una sola vez: como módulo encendido o como dato para consulta, nunca los dos', () => {
    const offered = ({ catalog: list, deferredKinds }: typeof ON | typeof OFF) => {
      const plan = { table: input('Hoja1', 'Desc art, Ref int', 'x|y').table!, askTarget: true, fieldSpecs: [], movements: [], columns: [], doubts: [] };
      const { questions } = buildKQuestions(plan as never, list, deferredKinds);
      return Object.keys(questions.target.criteria).filter((choice) => choice.endsWith('locations'));
    };
    expect([offered(ON), offered(OFF), offered(TODAY)]).toEqual([['locations'], ['unsupported:locations'], ['unsupported:locations']]);
  });
});

/** The rows past the sample are read one by one: the words are written once, and what they say does not change (u5-58). */
describe('las filas después de la muestra (u5-58)', () => {
  const DAY = '2026-12-30';
  const after = (headers: string[], ...rows: string[][]) => {
    const beyond = new RowsBeyondSample('Hoja1', DAY);
    for (const row of rows) beyond.add(headers.map((header) => ({ header })), row.map((raw) => ({ raw })));
    return beyond;
  };
  /** Phrase by phrase, as it was read before. */
  const phraseByPhrase = (cell: string, phrases: readonly string[]) => phrases.some((phrase) => ` ${stemsOf(cell)} `.includes(` ${stemsOf(phrase)} `));
  const TEXTS = [
    ...NOTE_SAYS_OTHER.flatMap((word) => [word, `${word}s`, word.toUpperCase(), `Ana ${word} de la sede`, `${word}ndo`, `pre${word}`]),
    ...['Ana Pérez', 'nos', 'vende', 'Nos vende pan', 'nos  vende', 'vende y nos paga', 'Paga a tiempo', 'Mecánico', 'mecánica del barrio', 'Jefferson', 'Técnicas', '¿Auxiliar?', '-', '3005550090'],
  ];

  it.each<[string, readonly string[]]>([
    ['Nombre', SAYS_OTHER],
    ['Notas', NOTE_SAYS_OTHER],
  ])('columna «%s»: dice lo mismo que palabra por palabra', (column, phrases) => {
    const headers = column === 'Nombre' ? ['Nombre', 'Cédula', 'Celular'] : ['Nombre', 'Cédula', 'Celular', column];
    const row = (text: string) => (column === 'Nombre' ? [text, '1090000900', '3005550090'] : ['Ana', '1090000900', '3005550090', text]);
    const read = TEXTS.map((text) => [text, after(headers, row(text)).others]);
    // «Carlos Barbero» is a surname: in a name it is a job only when it goes first (QUI-1469).
    const isSurname = (text: string) => column === 'Nombre' && text === 'Ana barbero de la sede';
    expect(read).toEqual(TEXTS.map((text) => [text, !isSurname(text) && phraseByPhrase(text, phrases)]));
    expect(new Set(read.map(([, others]) => others))).toEqual(new Set([true, false]));
  });

  it('una tabla que no es de personas no se revisa, y tampoco sería de clientes si se revisara', () => {
    const headers = ['Código', 'Producto', 'Proveedor', 'Tipo'];
    const beyond = after(headers, ['A1', 'Arroz', 'Proveedor Uno', 'Proveedor'], ['A2', 'Panela', 'Granos SAS', 'Empleado']);
    expect([beyond.others, beyond.beyond]).toEqual([false, 'current']);
    for (const others of [false, true]) expect(isCustomerList(headers, ['Hoja1'], [], others)).toBe(false);
  });

  it('si una columna que aparece después la vuelve de personas, lo que no se revisó es una duda', () => {
    const beyond = new RowsBeyondSample('Hoja1', DAY);
    const columns = [{ header: 'Nombre' }, { header: 'Celular' }];
    beyond.add(columns, [{ raw: 'Granos Andinos SAS' }, { raw: '3005550090' }]);
    expect(beyond.others).toBe(false);
    beyond.add([...columns, { header: 'Cédula' }], [{ raw: 'Ana' }, { raw: '3005550091' }, { raw: '1090000900' }]);
    expect(beyond.others).toBe(true);
  });
});

/**
 * u6-08 · Como dueño de una tienda, quiero que mi hoja de existencias con lote
 * y vencimiento entre como inventario inicial, y no que Vendix me diga que
 * «aún no se importa aquí».
 */
describe('existencias con lote (u6-08)', () => {
  const none = {} as never;
  const catalog = (withBatches: boolean) => {
    const registry = new ImportTargetRegistry();
    const products = { entity: 'products', requiredPermission: 'store:products:create', templateColumns: () => [] } as never;
    registry.register(new ProductsImportTargetAdapter(products, none, none, none) as never);
    registry.register(new InventoryAdjustmentsImportTarget(none, none, none, none) as never);
    if (withBatches) registry.register(new InventoryBatchesImportTarget(none, none, none, none) as never);
    return new RegistryCascadeTargetCatalog(registry).list();
  };
  const { inventory_batches: _on, ...others } = IMPORT_DEFERRED_KINDS as Record<string, never>;
  const ON = { catalog: catalog(true), deferredKinds: others };
  /** The registrar is mounted and the module is still off, as it will be until u6-31. */
  const OFF = { catalog: catalog(true), deferredKinds: IMPORT_DEFERRED_KINDS };
  const TODAY = { catalog: catalog(false), deferredKinds: IMPORT_DEFERRED_KINDS };
  const input = (sheet: string, headers: string, row: string): CascadeTableInput => {
    const [table] = new TableNormalizer({ today: '2026-12-29' }).normalize({ table_key: 's1', locator: sheet, rows: [headers.split(', '), row.split('|'), row.split('|')] });
    return { table_id: 's1', source_id: 1, table_key: 's1', locator: sheet, format: 'sheet', table, sheet_name: sheet };
  };
  const BATCHED: [string, string, string][] = [
    ['Inventario', 'SKU, Cantidad, Bodega, Lote, Vencimiento', 'A1|30|Norte|L1|2027-05-01'],
    ['Hoja1', 'SKU, Bodega, Cantidad, Costo unitario, Lote, Fecha de fabricación, Fecha de vencimiento', 'A1|Norte|30|1000|L1|2026-05-01|2027-05-01'],
    ['Hoja1', 'SKU, Bodega, Cantidad, Lote', 'A1|Norte|30|L1'],
  ];

  it.each(BATCHED)('con el módulo encendido, «%s» (%s) va a lotes como inventario inicial', (sheet, headers, row) => {
    expect(ruleLevel(input(sheet, headers, row), ON)).toMatchObject({ kind: 'target', target: 'inventory_batches', movement: 'initial_stock' });
  });

  it.each(BATCHED)('con el módulo apagado, «%s» (%s) nunca queda en «aún no se importa aquí», también si ya está registrado', (sheet, headers, row) => {
    const table = input(sheet, headers, row);
    const now = ruleLevel(table, TODAY);
    expect(ruleLevel(table, OFF)).toEqual(now);
    expect(now).toMatchObject({ kind: 'target', target: 'inventory_adjustments' });
  });

  it.each<[string, string, string, Partial<CascadeTableInput>?]>([
    ['Bajas', 'SKU, Cantidad, Tipo de ajuste, Lote, Vencimiento', 'A1|5|daño|L1|2027-05-01'],
    ['Conteo', 'SKU, Conteo, Bodega, Lote', 'A1|5|Norte|L1'],
    ['Hoja1', 'SKU, Cantidad contada, Bodega, Lote', 'A1|5|Norte|L1'],
    ['Inventario', 'SKU, Cantidad, Tipo, Lote', 'A1|5|Corrección manual|L1'],
    ['Hoja1', 'SKU, Cantidad, Bodega, Lote', 'A1|5|Norte|L1', { file_names: ['conteo_junio.xlsx'] }],
  ])('un conteo o una baja con lote («%s»: %s) sigue en inventario, que pregunta qué es: nunca entra como inventario inicial', (sheet, headers, row, extra = {}) => {
    const found = ruleLevel({ ...input(sheet, headers, row), ...extra }, ON);
    expect(found).toMatchObject({ kind: 'target', target: 'inventory_adjustments' });
    expect(ON.catalog.find(({ key }) => key === 'inventory_adjustments')!.movements).toEqual(['initial_stock', 'stock_count', 'stock_adjustment']);
  });

  it.each<[string, string, string, Partial<CascadeTableInput>?]>([
    ['Inventario físico', 'SKU, Cantidad, Tipo, Lote, Vencimiento', 'A1|5|Lácteo|L1|2027-05-01'],
    ['Inventario', 'SKU, Cantidad, Bodega, Lote', 'A1|5|Norte|L1', { file_names: ['inventario y ajustes.xlsx'] }],
  ])('«%s» (%s) no es un conteo: va a lotes', (sheet, headers, row, extra = {}) => {
    expect(ruleLevel({ ...input(sheet, headers, row), ...extra }, ON)).toMatchObject({ kind: 'target', target: 'inventory_batches' });
  });

  it.each([['Motivo', 'vencimiento'], ['Tipo', 'Avería']])('una lista de bajas («%s: %s») con lote sigue en solo consulta, igual que con el módulo apagado', (column, reason) => {
    const table = input('Inventario', `SKU, Cantidad, ${column}, Lote`, `A1|5|${reason}|L1`);
    const now = ruleLevel(table, TODAY);
    expect(ruleLevel(table, ON)).toEqual(now);
    expect(now).toMatchObject({ kind: 'unsupported', unsupported_kind: 'inventory_movements' });
  });

  it('sin columna de lote sigue en inventario, igual que hoy', () => {
    const table = input('Inventario', 'SKU, Cantidad, Bodega, Costo unitario', 'A1|30|Norte|1000');
    expect(ruleLevel(table, TODAY)).toMatchObject({ kind: 'target', target: 'inventory_adjustments' });
    expect(ruleLevel(table, ON)).toMatchObject({ kind: 'target', target: 'inventory_adjustments' });
  });

  it('el clasificador ve inventario una sola vez: lotes solo cuando está encendido, nunca como apagado', () => {
    const offered = ({ catalog: list, deferredKinds }: typeof ON | typeof OFF) => {
      const plan = { table: input('Hoja1', 'Desc art, Ref int', 'x|y').table!, askTarget: true, fieldSpecs: [], movements: [], columns: [], doubts: [] };
      const { questions } = buildKQuestions(plan as never, list, deferredKinds);
      return Object.keys(questions.target.criteria).filter((choice) => /^(deferred:)?inventory_(batches|adjustments)$/.test(choice)).sort();
    };
    expect([offered(ON), offered(OFF), offered(TODAY)]).toEqual([['inventory_adjustments', 'inventory_batches'], ['inventory_adjustments'], ['inventory_adjustments']]);
  });
});
