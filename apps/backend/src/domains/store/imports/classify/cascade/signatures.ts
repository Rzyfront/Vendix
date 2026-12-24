/**
 * Deterministic signatures of the R level (§3.3): standard formats (OFX,
 * MT940, UBL) and header shapes of the data whose handler is still
 * deferred (SP4: bank CSV, expenses, rooms, serials, document lines…) or that
 * Vendix does not import (`IMPORT_UNSUPPORTED_KINDS`). Pure: no I/O, no AI.
 *
 * A signature names a KIND; the cascade decides what that kind is today:
 * `deferred` while it is in `IMPORT_DEFERRED_KINDS`, the target itself once
 * its unit removes the key, `unsupported` for the unsupported list.
 */
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type {
  ImportDeferredKind,
  ImportFormatClass,
  ImportUnsupportedKind,
} from '../../contracts/imports-contract';

export type SignatureKind =
  | { outcome: 'deferrable'; kind: ImportDeferredKind; via: 'format' | 'headers' }
  | { outcome: 'unsupported'; kind: ImportUnsupportedKind; via: 'format' | 'headers' };

/** Standard formats recognised from the first characters of the source. */
export function formatSignature(
  format: ImportFormatClass,
  headText: string | undefined,
): SignatureKind | null {
  const head = (headText ?? '').slice(0, 4096);
  if (/OFXHEADER\s*:/i.test(head) || /<OFX>/i.test(head))
    return { outcome: 'deferrable', kind: 'bank_statement', via: 'format' };
  if (/(^|\n):20:/.test(head) && /(^|\n):61:/.test(head))
    return { outcome: 'deferrable', kind: 'bank_statement', via: 'format' };
  if (
    /urn:oasis:names:specification:ubl:schema:xsd:(Invoice|CreditNote|DebitNote|AttachedDocument)/i.test(head) ||
    /<([A-Za-z]+:)?AttachedDocument\b/.test(head)
  )
    return { outcome: 'deferrable', kind: 'received_documents_xml', via: 'format' };
  if (format === 'bank')
    return { outcome: 'deferrable', kind: 'bank_statement', via: 'format' };
  return null;
}

/** Header keys of a table with whole-word lookups (same idea as the mapper). */
class HeaderSet {
  private readonly padded: string[];

  constructor(headers: readonly string[]) {
    this.padded = headers.map((h) => headerKey(h)).filter(Boolean).map((k) => ` ${k} `);
  }

  /** Some header contains one of the phrases as whole words. */
  has(...phrases: string[]): boolean {
    return phrases.some((phrase) => {
      const key = headerKey(phrase);
      return !!key && this.padded.some((h) => h.includes(` ${key} `));
    });
  }

  /** Some header IS one of the phrases («Fecha», not «Fecha de vencimiento»). */
  is(...phrases: string[]): boolean {
    return phrases.some((phrase) => this.padded.includes(` ${headerKey(phrase)} `));
  }
}

const DATE = ['fecha', 'date', 'fecha movimiento', 'fecha transaccion'];
const DESCRIPTION = ['descripcion', 'concepto', 'detalle', 'transaccion', 'description', 'movimiento'];
const DEBIT = ['debito', 'debitos', 'debe', 'cargo', 'retiro', 'retiros', 'debit'];
const CREDIT = ['credito', 'creditos', 'haber', 'abono', 'deposito', 'depositos', 'credit'];
const AMOUNT = ['valor', 'monto', 'importe', 'amount', 'total'];
const BALANCE = ['saldo', 'balance'];
const QUANTITY = ['cantidad', 'cant', 'unidades', 'qty', 'quantity'];
const PRODUCT_REF = ['sku', 'codigo', 'referencia', 'producto', 'articulo', 'item'];

/** The date OF the record, not one more date of a product or a customer. */
const RECORD_DATE = [
  ...['fecha', 'date', 'fecha y hora', 'fecha hora', 'fecha movimiento', 'fecha de movimiento', 'fecha del movimiento'],
  ...['fecha documento', 'fecha de documento', 'fecha factura', 'fecha de factura', 'fecha emision', 'fecha de emision'],
  ...['fecha elaboracion', 'fecha de elaboracion', 'fecha compra', 'fecha de compra', 'fecha venta', 'fecha de venta'],
  ...['fecha pago', 'fecha de pago', 'fecha recibo', 'fecha transaccion'],
];
const TOTALS = ['total', 'valor total', 'subtotal', 'total factura', 'costo total', 'valor compra', 'total compra', 'total venta'];
const INVOICE = ['factura', 'no factura', 'numero factura', 'factura de venta', 'prefijo'];
const SUPPLIER = ['proveedor', 'proveedores', 'supplier'];
const UNPAID = ['saldo', 'vencimiento', 'pendiente', 'por cobrar', 'por pagar'];
const ORDER = ['remision', 'pedido', 'orden de compra', 'numero de orden', 'pop'];

/** Lines of accounting (account + debit / credit) are journal entries or balances, whatever document they name. */
const isAccounting = (h: HeaderSet): boolean =>
  h.has('cuenta', 'codigo cuenta', 'cuenta contable', 'puc') && h.has(...DEBIT, ...CREDIT);

/**
 * History of another system (§18.3): what already happened. These shapes are
 * decisive — they win over any module that also explains the columns —
 * because a purchase, a payment or a kardex line looks like a product or a
 * stock count («SKU, Producto, Cantidad, Costo») and loading it there would
 * write figures that are not today's.
 */
const HISTORY_SIGNATURES: readonly { kind: ImportUnsupportedKind; test: (h: HeaderSet) => boolean }[] = [
  {
    // Before the kardex: a booking also has «Entrada» and «Salida».
    kind: 'lodging_reservations',
    test: (h) =>
      h.has('check in', 'checkin', 'llegada', 'fecha entrada', 'fecha de entrada', 'fecha ingreso', 'entrada') &&
      h.has('check out', 'checkout', 'salida') &&
      h.has('habitacion', 'huesped', 'huespedes', 'reserva', 'alojamiento', 'noches'),
  },
  {
    kind: 'inventory_movements',
    test: (h) =>
      h.has('kardex') ||
      (h.has(...PRODUCT_REF, 'nombre') &&
        ((h.has('entrada', 'entradas') && h.has('salida', 'salidas')) ||
          h.has('tipo de movimiento', 'tipo movimiento', 'movimiento de inventario', 'clase de movimiento') ||
          (h.is(...RECORD_DATE) &&
            h.has(...QUANTITY) &&
            h.has('movimiento', 'saldo', 'concepto', 'documento', 'comprobante', 'existencia final', 'cantidad final') &&
            !h.has(...TOTALS, ...INVOICE, ...SUPPLIER, ...ORDER, 'cliente')))),
  },
  {
    kind: 'credit_notes',
    test: (h) =>
      h.has('nota credito', 'nota de credito', 'nota debito', 'nota de debito', 'numero nota', 'numero de nota', 'cude') &&
      (h.has(...DATE) || h.has(...AMOUNT)),
  },
  {
    kind: 'settled_receivables',
    test: (h) =>
      h.has('cartera pagada', 'factura pagada', 'facturas pagadas') ||
      (h.has(...INVOICE) &&
        h.has('cliente') &&
        h.has('fecha pago', 'fecha de pago', 'fecha cancelacion', 'fecha de cancelacion') &&
        h.has('pagado', 'valor pagado', 'total pagado') &&
        !h.has(...UNPAID, 'recibo', 'recibo de caja', 'numero de recibo')),
  },
  {
    kind: 'payments_history',
    test: (h) =>
      !h.has('saldo') &&
      ((h.has('recibo', 'recibo de caja', 'comprobante de egreso', 'comprobante egreso', 'numero de egreso', 'egreso') &&
        h.has(...DATE) &&
        h.has(...AMOUNT, 'pagado', 'abono')) ||
        (h.is(...RECORD_DATE) &&
          h.has('cliente', 'proveedor', 'tercero', 'factura') &&
          (h.has('abono', 'abonos', 'pagado') || (h.has('pago', 'pagos') && h.has(...AMOUNT))) &&
          !h.has('debito', 'cargo', 'retiro', ...QUANTITY, ...TOTALS))),
  },
  {
    kind: 'cash_sessions',
    test: (h) =>
      h.has('cierre de caja', 'apertura de caja', 'arqueo', 'cuadre de caja', 'efectivo contado') ||
      (h.has('caja', 'cajero') && h.has('cierre') && h.has('apertura', 'efectivo', 'diferencia', 'base', ...AMOUNT)),
  },
  {
    kind: 'commissions',
    test: (h) =>
      h.has('comision', 'comisiones') &&
      h.has('vendedor', 'asesor', 'empleado', 'beneficiario') &&
      h.has(...DATE, 'periodo', 'mes', 'base', 'venta', 'ventas', 'factura', 'valor comision') &&
      !h.has('salario', 'sueldo', 'cargo'),
  },
  {
    // A supplier next to a dated invoice with its total, or dated lines bought.
    kind: 'purchases_history',
    test: (h) =>
      !h.has(...UNPAID, ...ORDER) &&
      ((h.has('factura de compra', 'factura compra', 'factura proveedor', 'factura de proveedor', 'documento de compra', 'numero de compra', 'no compra') &&
        h.has(...DATE) &&
        h.has(...TOTALS, ...AMOUNT, 'costo')) ||
        (h.has(...SUPPLIER) && h.has(...INVOICE) && h.has(...DATE) && h.has(...TOTALS)) ||
        (h.is(...RECORD_DATE) &&
          (h.has(...SUPPLIER) || h.is('fecha compra', 'fecha de compra')) &&
          h.has(...PRODUCT_REF) &&
          h.has(...QUANTITY) &&
          h.has(...TOTALS, 'costo', 'precio', 'valor'))),
  },
  {
    // Sales by lines without an invoice number («Fecha, Producto, Cantidad, Valor unitario, Total»).
    kind: 'historical_sales',
    test: (h) =>
      h.is(...RECORD_DATE) &&
      h.has(...PRODUCT_REF) &&
      h.has(...QUANTITY) &&
      h.has(...TOTALS) &&
      !h.has(...SUPPLIER, ...UNPAID, ...ORDER, 'costo total', 'costo unitario'),
  },
];

/** Name of a sheet that says what its rows are, when they are dated. */
const HISTORY_SHEET_NAMES: readonly { kind: ImportUnsupportedKind; names: readonly string[] }[] = [
  { kind: 'historical_sales', names: ['ventas', 'facturas', 'facturas de venta', 'historico de ventas', 'historial de ventas'] },
  { kind: 'purchases_history', names: ['compras', 'facturas de compra', 'historico de compras', 'historial de compras'] },
  { kind: 'payments_history', names: ['pagos', 'recibos', 'recibos de caja', 'egresos', 'comprobantes de egreso', 'abonos'] },
  { kind: 'credit_notes', names: ['notas credito', 'notas debito', 'notas credito y debito'] },
  { kind: 'cash_sessions', names: ['cierres de caja', 'cierres', 'arqueos'] },
  { kind: 'commissions', names: ['comisiones'] },
];

/** Ordered: the first matching shape wins. */
const HEADER_SIGNATURES: readonly {
  kind: SignatureKind['kind'];
  outcome: SignatureKind['outcome'];
  test: (h: HeaderSet) => boolean;
}[] = [
  // ── Data Vendix does not import ──
  {
    outcome: 'unsupported',
    kind: 'historical_sales',
    test: (h) =>
      h.has('cufe') ||
      (h.has('factura', 'no factura', 'numero factura', 'factura de venta', 'comprobante', 'prefijo') &&
        h.has('total', 'valor total', 'subtotal', 'iva', 'total factura') &&
        h.has(...DATE) &&
        !h.has('proveedor', 'saldo', 'vencimiento', 'pendiente', 'por cobrar')),
  },
  { outcome: 'unsupported', kind: 'quotes', test: (h) => h.has('cotizacion', 'cotizaciones', 'quote') },
  {
    outcome: 'unsupported',
    kind: 'fixed_assets',
    test: (h) => h.has('activo fijo', 'activos fijos', 'depreciacion', 'vida util'),
  },
  {
    outcome: 'unsupported',
    kind: 'payroll_history',
    test: (h) =>
      h.has('devengado', 'devengados', 'total devengado', 'neto a pagar', 'deducciones') &&
      h.has('salario', 'sueldo', 'empleado', 'cedula', 'nombre empleado'),
  },
  {
    outcome: 'unsupported',
    kind: 'cost_centers',
    test: (h) =>
      h.has('centro de costo', 'centro de costos', 'centros de costo') &&
      // An expense with its cost center is an expense (deferred), not the list.
      !h.has(...DEBIT, ...CREDIT, 'gasto', 'gastos', 'tipo de gasto', 'categoria de gasto'),
  },
  {
    outcome: 'unsupported',
    kind: 'bank_accounts',
    test: (h) =>
      h.has('banco', 'entidad bancaria') &&
      h.has('numero de cuenta', 'cuenta bancaria', 'no cuenta', 'numero cuenta') &&
      !h.has('nit', 'razon social', 'proveedor', 'documento', 'cliente', ...DATE),
  },
  {
    outcome: 'unsupported',
    kind: 'locations',
    test: (h) =>
      h.has('bodega', 'bodegas', 'almacen') &&
      h.has('direccion', 'codigo bodega', 'nombre bodega', 'ciudad') &&
      !h.has(...QUANTITY, 'sku', 'stock', 'existencias'),
  },
  // ── Data whose handler may still be deferred (SP4) ──
  {
    outcome: 'deferrable',
    kind: 'bank_statement',
    test: (h) =>
      h.has(...DATE) &&
      h.has(...DESCRIPTION) &&
      ((h.has(...DEBIT) && h.has(...CREDIT)) || (h.has(...AMOUNT) && h.has(...BALANCE))) &&
      // Journal entries, opening balances and receivables share the shape.
      !h.has('cuenta', 'codigo cuenta', 'puc', 'comprobante', 'cliente', 'proveedor', 'tercero', 'factura', 'nit'),
  },
  {
    outcome: 'deferrable',
    kind: 'expenses',
    test: (h) => h.has('gasto', 'gastos', 'tipo de gasto', 'categoria de gasto') && h.has(...AMOUNT),
  },
  {
    outcome: 'deferrable',
    kind: 'rooms',
    test: (h) =>
      h.has('habitacion', 'habitaciones', 'numero de habitacion', 'cuarto') &&
      h.has('tipo', 'capacidad', 'piso', 'tarifa', 'camas'),
  },
  {
    outcome: 'deferrable',
    kind: 'serial_numbers',
    test: (h) => h.has('serial', 'seriales', 'numero de serie', 'imei') && h.has(...PRODUCT_REF),
  },
  {
    outcome: 'deferrable',
    kind: 'document_lines',
    test: (h) =>
      h.has('remision', 'orden de compra', 'pedido', 'numero de orden', 'pop') &&
      h.has(...QUANTITY) &&
      h.has(...PRODUCT_REF),
  },
  {
    outcome: 'deferrable',
    kind: 'crm_segment_members',
    test: (h) =>
      h.has('segmento', 'segmentos') && h.has('documento', 'cedula', 'nit', 'correo', 'email', 'telefono'),
  },
  {
    outcome: 'deferrable',
    kind: 'org_inventory_adjustments',
    test: (h) =>
      h.has('tienda', 'sucursal') && h.has('sku', 'codigo', 'producto') && h.has(...QUANTITY, 'stock', 'existencias'),
  },
];

/**
 * Header shapes that name their kind without doubt, so they win over the
 * scoring of supported targets: a sales export by lines (Código, Producto,
 * Cantidad, Valor unitario…) also looks like Products, but a CUFE or an
 * invoice number with its date and total is a sales invoice, and unsupported
 * data «never goes to another module by resemblance» (IMPORT_UNSUPPORTED_KINDS).
 * The invoice-number path also needs the lines (quantity + product reference).
 * Supplier or receivable words keep it out (received invoices, AR balances).
 *
 * The history of §18.3 ({@link HISTORY_SIGNATURES}) is decisive too, and so is
 * the NAME of the sheet («Ventas», «Kardex») when its headers do not say it.
 */
export function decisiveHeaderSignature(headers: readonly string[], sheetName?: string): SignatureKind | null {
  const h = new HeaderSet(headers);
  const unsupported = (kind: ImportUnsupportedKind): SignatureKind => ({ outcome: 'unsupported', kind, via: 'headers' });
  if (isAccounting(h)) return null;
  const sheet = headerKey(sheetName ?? '');
  if (/\b(kardex|movimientos? de inventario)\b/.test(sheet)) return unsupported('inventory_movements');
  const sale = saleSignature(h);
  if (sale) return sale;
  const history = HISTORY_SIGNATURES.find((sig) => sig.test(h));
  if (history) return unsupported(history.kind);
  const named = HISTORY_SHEET_NAMES.find((entry) => entry.names.includes(sheet));
  return named && h.is(...RECORD_DATE) && !h.has(...UNPAID) ? unsupported(named.kind) : null;
}

function saleSignature(h: HeaderSet): SignatureKind | null {
  if (h.has('proveedor', 'supplier', 'saldo', 'vencimiento', 'pendiente', 'por cobrar')) return null;
  // Without a CUFE, an invoice number with date and total is decisive only
  // with its lines (quantity + product reference): a customer list («Última
  // factura», «Fecha de registro», «Total compras») or an AR export («Cliente,
  // No. factura, Fecha, Total») has the same three words and is not a sale.
  const invoice =
    h.has('cufe') ||
    (h.has('factura', 'no factura', 'numero factura', 'factura de venta', 'prefijo') &&
      h.has('total', 'valor total', 'subtotal', 'iva', 'total factura') &&
      h.has(...DATE) &&
      h.has(...QUANTITY) &&
      h.has(...PRODUCT_REF));
  return invoice ? { outcome: 'unsupported', kind: 'historical_sales', via: 'headers' } : null;
}

const ACCOUNT = ['codigo cuenta', 'codigo de cuenta', 'cuenta contable', 'cuenta puc', 'puc', 'nombre cuenta', 'nombre de la cuenta'];
const NOT_AN_ACCOUNT = [
  ...['banco', 'nit', 'cedula', 'documento', 'correo', 'email', 'telefono', 'cliente', 'proveedor'],
  ...['precio', 'costo', 'sku', 'stock', ...QUANTITY],
];

/**
 * Accounting and open balances by their headers. They only matter while the
 * target is off: a chart of accounts («Código cuenta, Nombre cuenta») or a
 * receivable («Cliente, Documento, Teléfono, Factura, Saldo») explains the
 * columns of Suppliers or Customers, and must not load there.
 */
const OFF_MODULE_SIGNATURES: readonly { kind: ImportDeferredKind; test: (h: HeaderSet) => boolean }[] = [
  { kind: 'journal_entries', test: (h) => h.has('cuenta', ...ACCOUNT) && h.has(...DEBIT) && h.has(...CREDIT) && h.is(...RECORD_DATE) },
  {
    kind: 'opening_balances',
    test: (h) =>
      !h.has('banco') &&
      ((h.has('cuenta', ...ACCOUNT) && h.has(...DEBIT) && h.has(...CREDIT)) ||
        (h.has(...ACCOUNT) && h.has(...BALANCE) && !h.has(...NOT_AN_ACCOUNT))),
  },
  { kind: 'chart_of_accounts', test: (h) => h.has(...ACCOUNT) && !h.has(...NOT_AN_ACCOUNT) },
  { kind: 'receivables_opening', test: (h) => h.has(...INVOICE) && h.has('cliente') && h.has(...UNPAID) && !h.has(...SUPPLIER) },
  { kind: 'payables_opening', test: (h) => h.has(...INVOICE) && h.has(...SUPPLIER) && h.has(...UNPAID) },
];

/** The target that is off a table belongs to by its headers, or `null`. */
export function offModuleSignature(
  headers: readonly string[],
  isOff: (kind: ImportDeferredKind) => boolean,
): ImportDeferredKind | null {
  const h = new HeaderSet(headers);
  return OFF_MODULE_SIGNATURES.find((sig) => isOff(sig.kind) && sig.test(h))?.kind ?? null;
}

/** «No. factura · Fecha · Total», each one whole: a list of invoices, also with the data of their customers. */
export function isInvoiceList(headers: readonly string[]): boolean {
  const h = new HeaderSet(headers);
  return h.is(...INVOICE, 'numero de factura', 'no de factura') && h.is(...RECORD_DATE) && h.is(...TOTALS);
}

/** Header shape of a deferred or unsupported kind, or `null`. */
export function headerSignature(headers: readonly string[]): SignatureKind | null {
  const set = new HeaderSet(headers);
  for (const sig of HEADER_SIGNATURES) {
    if (sig.test(set)) {
      return { outcome: sig.outcome, kind: sig.kind, via: 'headers' } as SignatureKind;
    }
  }
  return null;
}

const SUPPLIER_WORDS = ['proveedor', 'proveedores', 'supplier', 'suppliers', 'vendor', 'vendors'];
/**
 * With one of these the column is (also) about the product («Costo proveedor»,
 * «Marca / Proveedor», «Código de barras proveedor»): the person is asked.
 */
const PRODUCT_DATA_WORDS = [
  ...['costo', 'costos', 'coste', 'precio', 'precios', 'valor', 'tarifa', 'descuento', 'cost', 'price', 'discount'],
  ...['referencia', 'ref', 'sku', 'producto', 'articulo', 'item', 'product', 'reference'],
  ...['barras', 'ean', 'upc', 'gtin', 'barcode', 'marca', 'marcas', 'brand', 'categoria', 'categorias', 'category', 'linea'],
  ...['descripcion', 'description', 'cantidad', 'stock', 'existencia', 'existencias', 'unidad', 'unidades', 'iva', 'impuesto', 'peso'],
];

/** The header names a supplier, in any wording. */
export function mentionsSupplier(header: string): boolean {
  return new HeaderSet([header]).has(...SUPPLIER_WORDS);
}

/**
 * A column of a products table that holds the supplier («Proveedor», «Nombre
 * del proveedor», «NIT proveedor»…): never loaded from there (§18.4.1).
 */
export function isSupplierDataHeader(header: string): boolean {
  return mentionsSupplier(header) && !new HeaderSet([header]).has(...PRODUCT_DATA_WORDS);
}
