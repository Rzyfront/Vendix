import { decisionStatus } from './decision-rule';
import { decisiveHeaderSignature, formatSignature, headerSignature, isSupplierDataHeader } from './signatures';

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
    expect(decisiveHeaderSignature(['Comprobante', 'Fecha', 'SKU', 'Cantidad', 'Total'])).toBeNull();
    expect(decisiveHeaderSignature(['Proveedor', 'Factura', 'Fecha', 'Total', 'CUFE'])).toBeNull();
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
