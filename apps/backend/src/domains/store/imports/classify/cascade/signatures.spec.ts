import { decisionStatus } from './decision-rule';
import { decisiveHeaderSignature, formatSignature, headerSignature, isSupplierDataHeader, offModuleSignature } from './signatures';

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
    ['purchases_history', ['Fecha', 'Proveedor', 'SKU', 'Producto', 'Cantidad', 'Costo unitario']],
    ['purchases_history', ['Factura de compra', 'Fecha', 'NIT', 'Total']],
    ['payments_history', ['Recibo de caja', 'Fecha', 'Cliente', 'Valor']],
    ['payments_history', ['Comprobante de egreso', 'Fecha', 'Proveedor', 'Valor']],
    ['payments_history', ['Fecha', 'Cliente', 'Documento', 'Abono']],
    ['credit_notes', ['Nota crédito', 'Fecha', 'Cliente', 'Total']],
    ['cash_sessions', ['Caja', 'Cajero', 'Fecha apertura', 'Fecha cierre', 'Efectivo']],
    ['lodging_reservations', ['Reserva', 'Huésped', 'Habitación', 'Check-in', 'Check-out', 'Total']],
    ['commissions', ['Vendedor', 'Periodo', 'Ventas', 'Comisión']],
    ['settled_receivables', ['Factura', 'Cliente', 'Fecha de pago', 'Valor pagado']],
    ['historical_sales', ['Fecha', 'Producto', 'Cantidad', 'Valor unitario', 'Total']],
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
    ['resta cantidades', ['Fecha', 'SKU', 'Producto', 'Cantidad'], [['2025-11-01', 'A1', 'Café', '10'], ['2025-11-01', 'B2', 'Té', '-3']]],
    ['repite el producto en otra fecha', ['Fecha', 'SKU', 'Producto', 'Cantidad', 'Bodega'], [['2025-11-01', 'A1', 'Café', '10', 'P'], ['2025-11-02', 'A1', 'Café', '3', 'P']]],
  ])('kardex por sus filas: %s', (_name, headers, rows) => {
    expect(decisiveHeaderSignature(headers, undefined, rows)).toMatchObject({ kind: 'inventory_movements' });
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

  it('esas mismas columnas sí son compras si el producto vuelve con otra fecha', () => {
    const headers = ['SKU', 'Producto', 'Cantidad', 'Costo', 'Precio', 'Fecha de compra'];
    const rows = [['A1', 'Café', '10', '500', '900', '2025-11-01'], ['A1', 'Café', '5', '550', '900', '2025-12-01']];
    expect(decisiveHeaderSignature(headers, undefined, rows)).toMatchObject({ kind: 'purchases_history' });
  });

  it('contabilidad y cartera solo mientras su destino está apagado', () => {
    const off = () => true;
    expect(offModuleSignature(['Código cuenta', 'Nombre cuenta'], off)).toBe('chart_of_accounts');
    expect(offModuleSignature(['Cuenta', 'Nombre', 'Débito', 'Crédito'], off)).toBe('opening_balances');
    expect(offModuleSignature(['Fecha', 'Cuenta', 'Débito', 'Crédito'], off)).toBe('journal_entries');
    expect(offModuleSignature(['Cliente', 'Documento', 'Teléfono', 'Factura', 'Saldo'], off)).toBe('receivables_opening');
    expect(offModuleSignature(['Proveedor', 'Factura', 'Vencimiento', 'Valor'], off)).toBe('payables_opening');
    expect(offModuleSignature(['Código', 'Nombre', 'Precio', 'Cuenta contable'], off)).toBeNull();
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
