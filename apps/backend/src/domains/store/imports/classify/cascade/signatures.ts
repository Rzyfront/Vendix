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

  /** Some header has one word of each list, in any order and distance. */
  both(first: readonly string[], second: readonly string[]): boolean {
    const word = (h: string, list: readonly string[]) => list.some((w) => h.includes(` ${w} `));
    return this.padded.some((h) => word(h, first) && word(h, second));
  }

  /** Some header has a word of the first list and none of the second. */
  only(first: readonly string[], second: readonly string[]): boolean {
    const word = (h: string, list: readonly string[]) => list.some((w) => h.includes(` ${w} `));
    return this.padded.some((h) => word(h, first) && !word(h, second));
  }

  /** Some header is a date of the product or of the count («Fecha de corte»). */
  otherDate(): boolean {
    return this.padded.some((h) => /^ (fecha|fec|f|date|dia) /.test(h) && NOT_MOVEMENT_DATE.some((w) => h.includes(` ${w} `)));
  }

  /** Some header is a date a movement may have, however it is written («F. Mov», «Fecha de cargue»). */
  dated(): boolean {
    return this.padded.some(
      (h) => /^ (fecha|fec|f|date|dia) /.test(h) && !NOT_MOVEMENT_DATE.some((w) => h.includes(` ${w} `)),
    );
  }
}

const DATE = ['fecha', 'date', 'fecha movimiento', 'fecha transaccion'];
const DESCRIPTION = ['descripcion', 'concepto', 'detalle', 'transaccion', 'description', 'movimiento'];
const DEBIT = ['debito', 'debitos', 'debe', 'cargo', 'retiro', 'retiros', 'debit'];
const CREDIT = ['credito', 'creditos', 'haber', 'abono', 'deposito', 'depositos', 'credit'];
const AMOUNT = ['valor', 'monto', 'importe', 'amount', 'total'];
const BALANCE = ['saldo', 'balance'];
const QUANTITY = ['cantidad', 'cant', 'unidades', 'qty', 'quantity'];
const PRODUCT_REF = ['sku', 'codigo', 'referencia', 'producto', 'articulo', 'item', 'product'];

/** The date OF the record, not one more date of a product or a customer. */
const RECORD_DATE = [
  ...['fecha', 'date', 'fecha y hora', 'fecha hora', 'fecha movimiento', 'fecha de movimiento', 'fecha del movimiento'],
  ...['fecha documento', 'fecha de documento', 'fecha factura', 'fecha de factura', 'fecha emision', 'fecha de emision'],
  ...['fecha elaboracion', 'fecha de elaboracion', 'fecha compra', 'fecha de compra', 'fecha venta', 'fecha de venta'],
  ...['fecha pago', 'fecha de pago', 'fecha recibo', 'fecha transaccion', 'fecha de transaccion', 'fecha de la transaccion'],
  ...['fecha del documento', 'fecha contable', 'fecha proceso', 'fecha de proceso', 'fecha efectiva', 'dia'],
];
/** A date that says something of the product, the person or the count, not when a movement happened. */
const NOT_MOVEMENT_DATE = [
  ...['vencimiento', 'vence', 'caducidad', 'expira', 'expiracion', 'nacimiento', 'fabricacion', 'ultimo', 'ultima'],
  ...['conteo', 'inventario', 'corte', 'actualizacion'],
];
/**
 * Every name the adjustments target takes as its quantity, so the signature
 * and the target look at the same column (pinned by the cascade spec).
 */
export const STOCK_QUANTITY = [...QUANTITY, 'existencia', 'existencias', 'stock', 'conteo', 'contado', 'saldo'];
/** What names a product and nothing else («Código» or «Nombre» may be a customer's). */
const PRODUCT_ONLY = ['sku', 'referencia', 'producto', 'articulo', 'item', 'product'];
const TOTALS = ['total', 'valor total', 'subtotal', 'total factura', 'costo total', 'valor compra', 'total compra', 'total venta'];
const INVOICE = ['factura', 'no factura', 'numero factura', 'factura de venta', 'prefijo'];
/** The number of an invoice as the whole header, never «Última factura» or a prefix. */
const INVOICE_NUMBER = ['factura', 'no factura', 'numero factura', 'numero de factura', 'no de factura', 'nro factura', 'factura de venta', 'invoice'];
/** The amount of ONE record, as the whole header: «Total», never «Total compras» of a customer. */
const RECORD_TOTAL = ['total', 'valor total', 'subtotal', 'total factura', 'total venta', 'gran total', 'total general'];
const RECORD_AMOUNT = ['valor', 'monto', 'importe', 'amount'];
/** A line of a ledger or an expense names somebody too, and is neither a purchase nor a payment. */
const OTHER_RECORD = ['cuenta', 'puc', 'gasto', 'gastos', 'concepto', 'categoria'];
const PURCHASE_DOCUMENT = [
  ...['factura de compra', 'factura compra', 'factura proveedor', 'factura de proveedor', 'documento de compra'],
  ...['numero de compra', 'numero compra', 'no compra', 'no de compra', 'nro compra'],
];
/** A table of people or companies: its repeated rows are not movements. */
const PERSON = ['cliente', 'cedula', 'nit', 'telefono', 'celular', 'correo', 'email', 'direccion', 'apellido', 'apellidos'];
/** «Mes» or «Período» date a movement as well as a day does. */
const PERIOD = ['mes', 'periodo', 'semana', 'quincena', 'trimestre', 'mes ano', 'ano mes', 'mes y ano', 'month', 'period', 'week'];
/** When the product came in or was created: every product has its own, so several of them are not movements. */
const PRODUCT_DATE = ['ingreso', 'creacion', 'alta'];
const SUPPLIER = ['proveedor', 'proveedores', 'supplier'];
const UNPAID = ['saldo', 'vencimiento', 'pendiente', 'por cobrar', 'por pagar'];
const ORDER = ['remision', 'pedido', 'orden de compra', 'numero de orden', 'pop'];

/** Words of a dated line that say it is a movement: whom, with which document, what is left. */
const MOVEMENT_WORDS = [
  ...['movimiento', 'mov', 'mvto', 'movto', 'concepto', 'documento', 'comprobante'],
  ...['operacion', 'transaccion', 'naturaleza', 'cliente', 'tercero', 'origen', 'destino'],
];
/** What is left after a movement, next to the quantity that moved. */
const BALANCE_WORDS = ['saldo', 'existencia final', 'cantidad final'];
/** Headers that name the movement, or its document, of each row: no date needed. */
const MOVEMENT_HEADERS = ['movimiento', 'movimientos', 'mov', 'movs', 'mvto', 'mvtos', 'movto', 'mvt', 'movement'];
const DOCUMENT_HEADERS = [...INVOICE_NUMBER, 'recibo', 'documento', 'no documento', 'numero documento', 'numero de documento', 'comprobante', 'no comprobante', 'numero comprobante', 'consecutivo', 'soporte'];
/** The stock before and after a movement («Existencia anterior» → «Existencia nueva»). */
const BEFORE_WORDS = ['anterior', 'previo', 'previa', 'antes', 'inicial'];
const AFTER_WORDS = ['nuevo', 'nueva', 'final', 'actual', 'despues', 'resultante', 'posterior'];
/** One of the two ways alone («Código, Entradas, Saldo»). */
const ONE_WAY_HEADERS = ['entrada', 'entradas', 'salida', 'salidas'];
const MOVED_HEADERS = ['compras', 'ventas', 'entradas', 'salidas', 'ajustes', 'consumos', 'traslados', 'devoluciones'];
/** The same, but only as the whole header: «Tipo», never «Tipo de producto». «E/S» reads `es`. */
const MOVEMENT_KIND_HEADERS = ['tipo', 'motivo', 'clase', 'causa', 'razon', 'es', 'signo', 'type', 'reason'];
/** More ways to write the date of a movement; none is a date OF the product. */
const MOVEMENT_DATE = [
  ...['fecha registro', 'fecha de registro', 'fecha doc', 'fecha mov', 'fecha mvto', 'fecha movto', 'fecha ajuste', 'fecha de ajuste'],
  ...['fecha operacion', 'fecha de operacion', 'fecha traslado', 'fecha de traslado'],
];
const PURCHASE_DATE = ['fecha compra', 'fecha de compra'];
const PRICE = ['precio', 'precios', 'price'];
const SALE_PRICE = ['precio venta', 'precio de venta', 'precio publico', 'precio al publico', 'precio de venta al publico', 'pvp'];
/** First word of a cell that names a movement of stock, whichever way it goes: no date needed next to them… */
const IN_OUT_VALUES = new Set(['entrada', 'entradas', 'salida', 'salidas', 'ingreso', 'ingresos', 'egreso', 'egresos', 'traslado', 'traslados']);
/** …nor next to these, unless the table is a priced list… */
const TRADE_VALUES = new Set([
  ...['compra', 'compras', 'venta', 'ventas', 'devolucion', 'devoluciones', 'consumo', 'consumos', 'transferencia', 'transferencias'],
  ...['produccion', 'remision', 'factura', 'recepcion', 'despacho'],
  ...['purchase', 'purchases', 'sale', 'sales', 'return', 'returns', 'transfer', 'transfers', 'receipt', 'shipment', 'consumption'],
]);
/** …while a reason to adjust only tells a movement when it is dated. */
const REASON_VALUES = new Set([
  ...['ajuste', 'ajustes', 'baja', 'bajas', 'merma', 'mermas', 'dano', 'danos', 'averia', 'averias', 'perdida', 'perdidas'],
  ...['robo', 'hurto', 'vencimiento', 'donacion', 'obsequio', 'muestra', 'reposicion'],
  ...['adjustment', 'adjustments', 'damage', 'loss', 'waste', 'theft'],
]);
/** The two ways of a movement, abbreviated or as a sign: «ENT / SAL», «EN-001 / SA-001», «Positivo / Negativo». */
const IN_WORDS = new Set(['e', 'en', 'ent', 'entr', 'in', 'positivo', 'positiva', 'suma', 'aumento', 'incremento', 'mas', 'cargue']);
const OUT_WORDS = new Set(['s', 'sa', 'sal', 'out', 'negativo', 'negativa', 'resta', 'disminucion', 'decremento', 'menos', 'descargue']);
/** A document number in a free column: «FC-120», «FV 88», «EN001». */
const DOCUMENT_CODE = /^(fc|fv|fe|fac|fact|factura|rc|ce|nc|nd|oc|op|rem|rm|remision|tr|tras|aj|ajuste|ent|sal|en|sa|ea|doc|cot|ped|vta|cmp|com|inv) ?\d+/;
/** Columns whose cells describe the product or the place («Categoría: Consumo», «Bodega: Ventas»). */
const DESCRIPTIVE_COLUMNS = [
  ...PRODUCT_REF,
  ...['nombre', 'categoria', 'linea', 'grupo', 'familia', 'marca', 'talla', 'color', 'unidad', 'unidad de medida', 'presentacion'],
  ...['bodega', 'almacen', 'ubicacion', 'sede', 'sucursal', 'tienda', 'area', 'zona'],
];
/** With one of these apart, the same product on two rows is two places or two lots, not two movements. */
const PLACE_COLUMNS = [
  ...['bodega', 'almacen', 'ubicacion', 'sede', 'sucursal', 'tienda', 'zona', 'area', 'estante', 'pasillo'],
  ...['lote', 'serial', 'serie', 'vencimiento', 'talla', 'color', 'variante', 'presentacion', 'unidad'],
  ...['corte', 'caducidad', 'fabricacion', 'imei', 'modelo', 'medida', 'warehouse', 'location', 'batch', 'lot', 'size'],
];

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
const HISTORY_SIGNATURES: readonly { kind: ImportUnsupportedKind; test: (h: HeaderSet, c: MovementCells) => boolean }[] = [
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
          (h.is(...ONE_WAY_HEADERS) && (h.has(...STOCK_QUANTITY) || (h.has(...PRODUCT_ONLY) && !h.is(...PRICE, ...SALE_PRICE)))) ||
          (h.has('ingreso', 'ingresos') && h.has('egreso', 'egresos')) ||
          (h.has(...QUANTITY) && h.has('origen') && h.has('destino')) ||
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
          !h.has('debito', 'cargo', 'retiro', ...QUANTITY, ...TOTALS)) ||
        // A receipt number says it without a date…
        (h.has('recibo', 'recibo de caja', 'comprobante de egreso', 'comprobante egreso') &&
          h.has('cliente', 'proveedor', 'tercero') &&
          h.has(...AMOUNT, 'pagado', 'abono') &&
          !h.has(...QUANTITY)) ||
        // …and so does what a customer gave on a date.
        (h.is(...RECORD_DATE) &&
          h.has('cliente', 'tercero') &&
          h.is(...RECORD_AMOUNT) &&
          !h.has(...PRODUCT_ONLY, ...QUANTITY, ...DEBIT, ...UNPAID, 'cuenta', 'puc', 'gasto', 'gastos', 'total'))),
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
      !h.has('salario', 'sueldo', 'cargo') &&
      // A priced product with the commission it pays is a product.
      !(h.is(...PRICE, ...SALE_PRICE) && !h.has(...DATE, 'periodo', 'mes', 'factura')),
  },
  {
    // A supplier next to a dated invoice with its total, or dated lines bought.
    kind: 'purchases_history',
    test: (h, c) =>
      !h.has(...UNPAID, ...ORDER) &&
      !(isProductListWithPurchaseDate(h) && !c.repeatsOnOtherDates) &&
      ((h.has(...PURCHASE_DOCUMENT) &&
        (h.has(...DATE) || (h.has(...SUPPLIER, 'nit') && !h.is(...PRICE, ...SALE_PRICE))) &&
        h.has(...TOTALS, ...AMOUNT, 'costo')) ||
        // What was bought from a supplier: on a date, with an invoice, or an amount no list of suppliers has.
        (h.has(...SUPPLIER) &&
          (h.is(...RECORD_DATE, ...INVOICE_NUMBER) || !h.has(...PRODUCT_REF, 'nombre', 'descripcion', 'marca')) &&
          h.is(...RECORD_TOTAL, ...RECORD_AMOUNT) &&
          !h.has(...OTHER_RECORD)) ||
        (h.has(...SUPPLIER) &&
          h.is(...INVOICE_NUMBER) &&
          h.has(...PRODUCT_REF) &&
          h.has(...QUANTITY) &&
          !h.is(...PRICE, ...SALE_PRICE)) ||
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
  {
    // Sales without a total: whom each line was sold to, or a priced product that comes back.
    kind: 'historical_sales',
    test: (h, c) => {
      if (h.has(...SUPPLIER, ...UNPAID, ...ORDER, 'costo', 'costo total', 'costo unitario')) return false;
      const recorded = h.is(...RECORD_DATE);
      const invoice = h.is(...INVOICE_NUMBER);
      if (h.has(...PRODUCT_REF) && h.has(...QUANTITY)) {
        if (c.inOut || c.named || h.is(...MOVEMENT_KIND_HEADERS, ...MOVEMENT_HEADERS) || h.has('origen', 'destino')) return false;
        return h.has('cliente') ? recorded || invoice : (recorded || invoice) && h.is(...PRICE, ...SALE_PRICE) && c.repeatsOnOtherDates;
      }
      if (!h.has('cliente') || h.has(...OTHER_RECORD, ...DEBIT)) return false;
      // With a date AND an invoice it may be a receivable: the later levels tell.
      return invoice ? !h.has(...DATE) && h.is(...RECORD_TOTAL, ...RECORD_AMOUNT) : (recorded || !h.has(...DATE, ...PRODUCT_REF)) && h.is(...RECORD_TOTAL);
    },
  },
  {
    // Last: any other line of stock that is dated or says which way it went.
    // It names no better kind above, but it is a movement, never today's stock.
    kind: 'inventory_movements',
    test: (h, c) => {
      const product = h.has(...PRODUCT_ONLY);
      // «Saldo» or «Contado» next to a name alone is what a customer owes or paid.
      const quantity = h.has(...QUANTITY, 'existencia', 'existencias', 'stock') || (product && h.has(...STOCK_QUANTITY));
      if (!quantity || !h.has(...PRODUCT_REF, 'nombre')) return false;
      if (c.inOut || c.opposite || hasRunningBalance(h)) return true;
      const priced = h.is(...PRICE, ...SALE_PRICE);
      // No date needed: the document of each row, or a product that keeps coming back.
      if (!priced && (c.documented || (c.repeatsOften && (product || !h.has(...PERSON))))) return true;
      // «Cantidad» next to «Saldo» is what moved and what was left.
      if (!priced && product && h.has(...QUANTITY) && h.has('saldo', 'balance')) return true;
      // A count is taken on a day; lines of several days or months are movements.
      if (!priced && c.spread && h.has(...QUANTITY) && (product || !h.has(...PERSON))) return true;
      if (!priced && (c.traded || h.only(MOVEMENT_HEADERS, ['fecha', 'f', 'ultimo', 'ultima']))) return true;
      if (!priced && product && h.is(...DOCUMENT_HEADERS) && !h.has(...ORDER)) return true;
      const recorded = h.is(...RECORD_DATE.filter((d) => !priced || !PURCHASE_DATE.includes(d)), ...MOVEMENT_DATE);
      if (!recorded && !(h.dated() && product && (!priced || c.named))) return c.repeatsOnOtherDates && h.is(...RECORD_DATE);
      return (
        c.repeatsOnOtherDates ||
        c.named ||
        (!priced && (c.negative || c.repeatsInPlace || (recorded && h.has(...SUPPLIER)))) ||
        (h.has(...MOVEMENT_WORDS, ...INVOICE, ...(h.has(...QUANTITY) ? BALANCE_WORDS : [])) && !h.has(...ORDER)) ||
        // «Tipo» of a priced list may be the type of product: its cells say.
        (h.is(...MOVEMENT_KIND_HEADERS) && !(priced && c.read))
      );
    },
  },
];

/** The stock before and after, with what moved in between (or when it did). */
function hasRunningBalance(h: HeaderSet): boolean {
  const stock = [...STOCK_QUANTITY, 'inventario'];
  if (!h.both(stock, BEFORE_WORDS) || !h.both(stock, AFTER_WORDS)) return false;
  return h.dated() || h.is(...MOVED_HEADERS) || h.only(STOCK_QUANTITY, [...BEFORE_WORDS, ...AFTER_WORDS, 'minimo', 'maximo', 'reservado']);
}

/** «Nombre, SKU, Costo, Precio, Cantidad, Fecha de compra»: products that remember when they were bought. */
function isProductListWithPurchaseDate(h: HeaderSet): boolean {
  return (
    // What it costs and what it sells for: a bare «Fecha» is then one more fact of the product.
    ((h.is('fecha', ...PURCHASE_DATE) && h.has('costo') && h.is(...PRICE, ...SALE_PRICE)) ||
      (h.is(...PURCHASE_DATE) && h.is(...SALE_PRICE))) &&
    !h.has(...INVOICE, ...TOTALS)
  );
}

/** What the cells of a table say about being movements of stock. */
interface MovementCells {
  /** There were rows to look at. */
  read: boolean;
  /** A column says entrada / salida (or E / S, ENT / SAL, + / −) row by row. */
  inOut: boolean;
  /** A column names movements (compra, venta, ajuste…) row by row. */
  named: boolean;
  /** Of them, the ones of buying, selling or moving stock: they need no date. */
  traded: boolean;
  negative: boolean;
  /** The same product comes back with another date. */
  repeatsOnOtherDates: boolean;
  /** The same product comes back in the same place with other figures. */
  repeatsInPlace: boolean;
  /** …in so many rows that it is not a product counted twice by mistake. */
  repeatsOften: boolean;
  /** The same product in the same place with a positive and a negative quantity. */
  opposite: boolean;
  /** The rows are of several days or periods. */
  spread: boolean;
  /** A free column holds document numbers («FC-120»). */
  documented: boolean;
}

/** From this share of repeated rows on, a product comes back because it moved. */
const REPEATED_SHARE = 0.1;

/** Best column to tell one product from another, in this order. */
const PRODUCT_ID = ['sku', 'codigo', 'producto', 'articulo', 'item', 'nombre', 'descripcion', 'referencia'];

function movementCells(headers: readonly string[], rows: readonly (readonly string[])[]): MovementCells {
  const sets = headers.map((header) => new HeaderSet([header]));
  const column = (index: number) => rows.map((row) => (row[index] ?? '').trim());
  const out: MovementCells = {
    ...{ read: rows.length > 0, inOut: false, named: false, traded: false },
    ...{ negative: false, repeatsOnOtherDates: false, repeatsInPlace: false },
    ...{ repeatsOften: false, opposite: false, spread: false, documented: false },
  };
  if (!out.read) return out;
  // Next to the code of the product, «Referencia» may be the one of the document.
  const coded = sets.some((h) => h.has('sku', 'codigo'));
  sets.forEach((header, index) => {
    const values = column(index).filter(Boolean);
    if (!values.length) return;
    const reference = coded && header.is('referencia');
    if ((reference || !header.has(...DESCRIPTIVE_COLUMNS, ...PLACE_COLUMNS)) && values.filter((v) => DOCUMENT_CODE.test(headerKey(v))).length >= values.length * 0.5) {
      out.documented = true;
    }
    if (header.has(...DESCRIPTIVE_COLUMNS)) return;
    // «EN-001» and «EN001» are the same word: the letters it starts with.
    const words = values.map((value) => /^[a-z]+/.exec(headerKey(value))?.[0] ?? (/^[+]$/.test(value) ? 'mas' : /^[-−–]$/.test(value) ? 'menos' : ''));
    // A few odd cells (a total, a note) do not change what the column is.
    const mostly = (...lists: ReadonlySet<string>[]) => words.filter((w) => lists.some((l) => l.has(w))).length >= words.length * 0.8;
    if (mostly(IN_WORDS, OUT_WORDS)) {
      const bothWays = words.some((w) => IN_WORDS.has(w)) && words.some((w) => OUT_WORDS.has(w));
      if (bothWays || (header.is(...MOVEMENT_KIND_HEADERS) && words.every((w) => w.length > 2))) out.inOut = true;
    }
    if (!mostly(IN_OUT_VALUES, TRADE_VALUES, REASON_VALUES)) return;
    out.named = true;
    if (words.some((w) => IN_OUT_VALUES.has(w))) out.inOut = true;
    if (words.some((w) => TRADE_VALUES.has(w))) out.traded = true;
  });
  const quantity = [QUANTITY, STOCK_QUANTITY].map((names) => sets.findIndex((h) => h.has(...names))).find((i) => i >= 0);
  const isNegative = (value: string) => /^([-−]\s*[\d.,]|\([\d.,]+\)$)|\d\s*[-−]$/.test(value);
  const figures = quantity === undefined ? [] : column(quantity);
  if (quantity !== undefined) {
    out.negative = figures.some(isNegative);
    // «+10» next to «-3»: nobody signs a count.
    if (out.negative && figures.some((value) => /^\+\s*\d/.test(value))) out.inOut = true;
  }
  const exactDate = sets.findIndex((h) => h.is(...RECORD_DATE, ...MOVEMENT_DATE));
  const date = exactDate >= 0 ? exactDate : sets.findIndex((h) => h.dated());
  const id = PRODUCT_ID.map((name) => sets.findIndex((h) => h.has(name) && !h.has('bodega', 'cliente', 'proveedor'))).find((i) => i >= 0);
  const when = date >= 0 ? date : sets.findIndex((h) => h.is(...PERIOD));
  const dates = when < 0 ? rows.map(() => '') : column(when).map(dayOf);
  out.spread = when >= 0 && (exactDate >= 0 || !sets[when].has(...PRODUCT_DATE)) && new Set(dates.filter(Boolean)).size > 1;
  if (id === undefined) return out;
  const byCode = sets[id].has('sku', 'codigo');
  // What tells apart two rows of the same product: its place, its lot, its size…
  const places = headers
    .map((_, i) => i)
    .filter((i) => i !== id && !(byCode && sets[i].is('referencia')) && (sets[i].has(...PLACE_COLUMNS, ...DESCRIPTIVE_COLUMNS) || sets[i].otherDate()));
  const firstDate = new Map<string, string>();
  const firstRow = new Map<string, string>();
  const signs = new Map<string, boolean>();
  let filled = 0;
  let repeated = 0;
  column(id).forEach((product, i) => {
    if (!product) return;
    filled += 1;
    if (dates[i]) {
      const before = firstDate.get(product);
      if (before === undefined) firstDate.set(product, dates[i]);
      else if (before !== dates[i]) out.repeatsOnOtherDates = true;
    }
    const place = JSON.stringify([product, ...places.map((p) => (rows[i][p] ?? '').trim())]);
    if (/[1-9]/.test(figures[i] ?? '')) {
      const negative = isNegative(figures[i]);
      if (signs.has(place) && signs.get(place) !== negative) out.opposite = true;
      signs.set(place, negative);
    }
    // The very same row twice is a duplicate, not a second movement.
    const whole = JSON.stringify(rows[i]);
    if (!firstRow.has(place)) firstRow.set(place, whole);
    else if (firstRow.get(place) !== whole) {
      out.repeatsInPlace = true;
      repeated += 1;
    }
  });
  out.repeatsOften = repeated > 0 && repeated >= filled * REPEATED_SHARE;
  return out;
}

/** The day of a date cell: a count that lasted a morning is of one day. */
const dayOf = (value: string): string =>
  /^\d{5}\.\d+$/.test(value) ? value.slice(0, 5) : value.replace(/[T,\s]+\d{1,2}:\d{2}.*$/, '');

/** Name of a sheet that says what its rows are, when they are dated or carry an amount. */
const HISTORY_SHEET_NAMES: readonly { kind: ImportUnsupportedKind; name: RegExp; amounts: readonly string[] }[] = [
  { kind: 'credit_notes', name: /\bnotas? (de )?(credito|debito)\b/, amounts: [...AMOUNT, ...TOTALS] },
  { kind: 'commissions', name: /\bcomisiones\b/, amounts: [...AMOUNT, ...TOTALS] },
  { kind: 'cash_sessions', name: /\b(cierres? de caja|arqueos?)\b|^cierres$/, amounts: [...AMOUNT, ...TOTALS] },
  { kind: 'payments_history', name: /\b(pagos|recibos|egresos|abonos|recaudos)\b/, amounts: [...AMOUNT, ...TOTALS] },
  { kind: 'purchases_history', name: /\bcompras\b|\bfacturas? de compra\b/, amounts: [...AMOUNT, ...TOTALS] },
  { kind: 'historical_sales', name: /\b(ventas|facturas)\b/, amounts: [...TOTALS, 'vendido', 'vendida', 'vendidos', 'vendidas'] },
];
/** «Clientes ventas» or «Productos - compras» are lists, whatever comes after. */
const LIST_SHEET_NAME = /^(productos?|clientes?|proveedores|terceros|catalogo|inventario|existencias|precios|lista|medios|formas)\b/;

/** What the name of the sheet says of a table whose rows are records. */
function sheetHistory(h: HeaderSet, sheet: string): ImportUnsupportedKind | null {
  if (!sheet || LIST_SHEET_NAME.test(sheet) || h.has(...UNPAID)) return null;
  const entry = HISTORY_SHEET_NAMES.find(({ name }) => name.test(sheet));
  return entry && (h.is(...RECORD_DATE) || h.has(...entry.amounts)) ? entry.kind : null;
}

/** Kinds that look alike by their columns: between them, the name of the sheet decides. */
const LOOK_ALIKE: ReadonlySet<ImportUnsupportedKind> = new Set(['historical_sales', 'purchases_history', 'payments_history', 'inventory_movements']);

/**
 * Lines of stock that already went in or out (§18.3): the quantities of a
 * kardex, or of a sales export, never load as stock.
 */
export function isPastStock(kind: string | null | undefined): boolean {
  return kind === 'inventory_movements' || kind === 'historical_sales';
}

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
 * `rows` (a sample, cells in the order of `headers`) tells a kardex whose
 * headers are the ones of a count: «Entrada» / «Salida», the same product on
 * several dates, negative quantities.
 */
export function decisiveHeaderSignature(
  headers: readonly string[],
  sheetName?: string,
  rows: readonly (readonly string[])[] = [],
): SignatureKind | null {
  const h = new HeaderSet(headers);
  const unsupported = (kind: ImportUnsupportedKind): SignatureKind => ({ outcome: 'unsupported', kind, via: 'headers' });
  if (isAccounting(h)) return null;
  const sheet = headerKey(sheetName ?? '');
  if (/\b(kardex|movimientos? de inventario)\b/.test(sheet)) return unsupported('inventory_movements');
  const cells = movementCells(headers, rows);
  // A priced list on a sheet called «Movimientos» needs something else that says so.
  const listed = h.is(...PRICE, ...SALE_PRICE) && !h.dated() && !cells.named && !cells.inOut;
  if (/\b(movimientos?|entradas y salidas)\b/.test(sheet) && h.has(...PRODUCT_REF) && h.has(...QUANTITY) && !listed) {
    return unsupported('inventory_movements');
  }
  const sale = saleSignature(h);
  if (sale) return sale;
  const named = sheetHistory(h, sheet);
  const history = HISTORY_SIGNATURES.find((sig) => sig.test(h, cells));
  if (history && !(named && LOOK_ALIKE.has(history.kind) && !cells.inOut)) return unsupported(history.kind);
  return named ? unsupported(named) : null;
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
  // The account of a customer or a supplier, next to their contact data.
  ...['direccion', 'ciudad', 'apellido', 'apellidos', 'razon social', 'celular', 'contacto'],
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
  {
    kind: 'chart_of_accounts',
    test: (h) =>
      h.has(...ACCOUNT) &&
      !h.has(...NOT_AN_ACCOUNT) &&
      // A catalog that says to which account each product goes.
      !(h.is('nombre', 'producto', 'descripcion', 'articulo') && h.has('iva', 'impuesto', 'categoria', 'marca', 'unidad', 'linea', 'barras')),
  },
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
