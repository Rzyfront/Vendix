/**
 * Deterministic signatures of the R level (§3.3): standard formats (OFX,
 * MT940, UBL) and header shapes of the data whose handler is still
 * deferred (SP4: bank CSV, expenses, rooms, serials, document lines…) or that
 * Vendix does not import (`IMPORT_ARCHIVE_KINDS`). Pure: no I/O, no AI.
 *
 * A signature names a KIND; the cascade decides what that kind is today:
 * `deferred` while it is in `IMPORT_DEFERRED_KINDS`, the target itself once
 * its unit removes the key, `unsupported` for the unsupported list.
 */
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { DEFAULT_STORE_TIMEZONE, localDateString } from '@common/utils/store-timezone.util';
import { parseDateCell } from '../../normalize/value-parsers';
import { BULK_ENTITY_PROFILES } from '../../../bulk-import/services/bulk-column-mapper.service';
import { layawayIsOver } from './layaway-status';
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

/** «N° factura», «Nro. factura», «Núm. factura» and «Número factura» are the same header. */
const wordsOf = (value: string): string => headerKey(value).replace(/\b(n|nro|num|numero)\b/g, 'no');

/** The same word in singular and in plural: «clientes» and «cliente», «proveedores» and «proveedor». */
export const stemsOf = (value: string): string =>
  wordsOf(value).split(' ').map((word) => (word.length > 3 ? word.replace(/(es|s|e)$/, '') : word)).join(' ');

/** `new HeaderSet([text], stemsOf).has(...phrases)` for many texts: the phrases are written once, not once per cell. */
export function namesAnyOf(phrases: readonly string[]): (text: string) => boolean {
  const keys = [...new Set(phrases.map(stemsOf))].filter(Boolean);
  const words = new Set(keys.filter((key) => !key.includes(' ')));
  const longer = keys.filter((key) => key.includes(' ')).map((key) => ` ${key} `);
  return (text) => {
    const read = stemsOf(text);
    return read.split(' ').some((word) => words.has(word)) || longer.some((key) => ` ${read} `.includes(key));
  };
}

/** Header keys of a table with whole-word lookups (same idea as the mapper). */
class HeaderSet {
  private readonly padded: string[];

  /** `read`: how a header and a phrase are written to compare them; with {@link stemsOf}, in singular or plural. */
  constructor(
    headers: readonly string[],
    private readonly read: (value: string) => string = wordsOf,
  ) {
    this.padded = headers.map((h) => read(h)).filter(Boolean).map((k) => ` ${k} `);
  }

  /** Some header contains one of the phrases as whole words. */
  has(...phrases: string[]): boolean {
    return phrases.some((phrase) => {
      const key = this.read(phrase);
      return !!key && this.padded.some((h) => h.includes(` ${key} `));
    });
  }

  /** Some header IS one of the phrases («Fecha», not «Fecha de vencimiento»). */
  is(...phrases: string[]): boolean {
    return phrases.some((phrase) => this.padded.includes(` ${this.read(phrase)} `));
  }

  /** Some header has one word of each list, in any order and distance. */
  both(first: readonly string[], second: readonly string[]): boolean {
    const word = (h: string, list: readonly string[]) => list.some((w) => h.includes(` ${this.read(w)} `));
    return this.padded.some((h) => word(h, first) && word(h, second));
  }

  /** Some header has a word of the first list and none of the second. */
  only(first: readonly string[], second: readonly string[]): boolean {
    const word = (h: string, list: readonly string[]) => list.some((w) => h.includes(` ${this.read(w)} `));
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
export const STOCK_QUANTITY = [...QUANTITY, 'existencia', 'existencias', 'stock', 'conteo', 'contado', 'inventario fisico', 'saldo'];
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

/** Words of a dated line that may say it is a movement. */
const MOVEMENT_WORDS = ['movimiento', 'mov', 'mvto', 'movto', 'concepto', 'transaccion', 'tercero'];
/** Headers that name the movement, or its document, of each row: no date needed. */
const MOVEMENT_HEADERS = ['movimiento', 'movimientos', 'mov', 'movs', 'mvto', 'mvtos', 'movto', 'mvt', 'movement'];
const DOCUMENT_HEADERS = [...INVOICE_NUMBER, 'recibo', 'no recibo', 'documento', 'no documento', 'no de documento', 'comprobante', 'no comprobante', 'no de comprobante', 'consecutivo', 'soporte'];
/** The stock before and after a movement («Existencia anterior» → «Existencia nueva»). */
const BEFORE_WORDS = ['anterior', 'previo', 'previa', 'antes', 'inicial'];
const AFTER_WORDS = ['nuevo', 'nueva', 'final', 'actual', 'despues', 'resultante', 'posterior'];
/** One of the two ways alone («Código, Entradas, Saldo»). */
const ONE_WAY_HEADERS = ['entrada', 'entradas', 'salida', 'salidas'];
const MOVED_HEADERS = ['compras', 'ventas', 'entradas', 'salidas', 'ajustes', 'consumos', 'traslados', 'devoluciones'];
/** The two ways of the stock, side by side. */
const TWO_WAYS: readonly (readonly [readonly string[], readonly string[]])[] = [
  [['entrada', 'entradas'], ['salida', 'salidas']],
  [['ingreso', 'ingresos'], ['egreso', 'egresos']],
  [['compras'], ['ventas']],
];
/** «Última entrada» or «Fecha de salida» is a date of the product; «Cuenta ventas», an account. */
const NOT_A_WAY = ['ultimo', 'ultima', 'ultimos', 'ultimas', 'proximo', 'proxima', 'fecha', 'fec', 'f', 'hora', 'precio', 'cuenta', 'iva', 'impuesto'];
/** Who typed the row: a kardex has it, and so may a count. */
const USER_HEADERS = ['usuario', 'user', 'registrado por', 'creado por', 'realizado por', 'hecho por'];
/**
 * A quantity or a value that already happened, said by its own header
 * («Cantidad vendida», «Unidades recibidas», «Total comprado»).
 */
const PAST_PARTICIPLES: readonly { kind: ImportUnsupportedKind; words: readonly string[] }[] = [
  { kind: 'historical_sales', words: ['vendido', 'vendida', 'vendidos', 'vendidas'] },
  { kind: 'purchases_history', words: ['comprado', 'comprada', 'comprados', 'compradas', 'recibido', 'recibida', 'recibidos', 'recibidas'] },
  {
    kind: 'inventory_movements',
    words: ['enviad', 'despachad', 'trasladad', 'consumid', 'devuelt', 'movid'].flatMap((w) => ['o', 'a', 'os', 'as'].map((end) => w + end)),
  },
];
const PAID = ['pagado', 'pagada', 'pagados', 'pagadas', 'abonado', 'abonada'];
/** Not how much moved: when it did, who did it, or its state. */
const NOT_A_FIGURE = ['ultimo', 'ultima', 'fecha', 'estado', 'por', 'mas', 'forma', 'medio'];
/** The same, but only as the whole header: «Tipo», never «Tipo de producto». «E/S» reads `es`. */
const MOVEMENT_KIND_HEADERS = ['tipo', 'motivo', 'clase', 'causa', 'razon', 'operacion', 'naturaleza', 'es', 'signo', 'type', 'reason'];
/** More ways to write the date of a movement; none is a date OF the product. */
const MOVEMENT_DATE = [
  ...['fecha registro', 'fecha de registro', 'fecha doc', 'fecha mov', 'fecha mvto', 'fecha movto', 'fecha ajuste', 'fecha de ajuste'],
  ...['fecha operacion', 'fecha de operacion', 'fecha traslado', 'fecha de traslado'],
];
const PRICE = ['precio', 'precios', 'price'];
const COST = ['costo', 'costos', 'coste', 'cost'];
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
  ...['robo', 'hurto', 'vencimiento', 'vencido', 'vencidos', 'vencida', 'vencidas', 'roto', 'rota', 'danado', 'danada', 'donacion', 'obsequio', 'muestra', 'reposicion'],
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
  // The axes of a variant are the ones of the products target: two variants are not two movements.
  ...Object.entries(BULK_ENTITY_PROFILES.products.synonyms as Record<string, string[]>).flatMap(([field, names]) =>
    /^(variant_|attr_)/.test(field) ? names : [],
  ),
  ...['sabor', 'diseno', 'estilo', 'genero', 'sexo', 'atributo', 'variante'],
  ...['bodega', 'almacen', 'ubicacion', 'sede', 'sucursal', 'tienda', 'zona', 'area', 'estante', 'pasillo'],
  ...['lote', 'serial', 'serie', 'vencimiento', 'talla', 'color', 'variante', 'presentacion', 'unidad'],
  ...['corte', 'caducidad', 'fabricacion', 'imei', 'modelo', 'medida', 'warehouse', 'location', 'batch', 'lot', 'size'],
];

/** Lines of accounting (account + debit / credit) are journal entries or balances, whatever document they name. */
const isAccounting = (h: HeaderSet): boolean =>
  h.has('cuenta', 'codigo cuenta', 'cuenta contable', 'puc') && h.has(...DEBIT, ...CREDIT);

/**
 * History of another system (§18.3) that no enabled module looks like: its
 * headers name it. Stock, sales, purchases and payments do look like a
 * product, a customer or a count: {@link historyEvidence} weighs those.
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
      // Next to what was earned in all, it is one more column of a payroll.
      !h.has('salario', 'sueldo', 'cargo', 'devengado', 'devengados', 'total devengado', 'neto a pagar') &&
      // A priced product with the commission it pays is a product.
      !(h.is(...PRICE, ...SALE_PRICE) && !h.has(...DATE, 'periodo', 'mes', 'factura')),
  },
];

const STAFF = [
  ...['empleado', 'empleados', 'empleada', 'trabajador', 'trabajadores', 'colaborador', 'colaboradores', 'employee', 'employees'],
  ...['funcionario', 'funcionarios', 'funcionaria', 'funcionarias'],
];
const STAFF_ADVANCE = ['anticipo', 'anticipos', 'prestamo', 'prestamos', 'adelanto', 'adelantos', 'vale', 'vales'];
/** What a list of employees has and an advance to one of them may have too. */
const STAFF_DATA = ['cargo', 'puesto', 'nomina', 'sueldo', 'salario', 'eps', 'arl', 'devengado', 'devengados'];
/** Who may get an advance, besides {@link STAFF}: they ask for the permission, and never classify a table («Vendedor» is in any sale). */
const STAFF_JOBS = [
  ...['vendedor', 'vendedores', 'vendedora', 'vendedoras', 'asesor', 'asesores', 'asesora', 'asesoras', 'mesero', 'meseros', 'mesera', 'meseras'],
  ...['cajero', 'cajeros', 'cajera', 'cajeras', 'conductor', 'conductores', 'conductora', 'conductoras', 'personal'],
];
const PHONE = ['telefono', 'celular'];
const EMAIL = ['correo', 'email'];
const CONTACT = [...PHONE, ...EMAIL];
const ID_DOCUMENT = ['documento', 'cedula', 'nit', 'identificacion'];
/** A price of the product itself, whatever else the header says («Precio», «Precio de venta»). */
const isPriced = (h: HeaderSet): boolean => h.is(...PRICE, ...SALE_PRICE);
/** SKU, stock or any price («Precio 1», «Precio detal»), not the one of a delivery: a list of products. */
const identifiesProduct = (h: HeaderSet): boolean =>
  h.has('sku', 'existencia', 'existencias', 'stock') || h.only([...PRICE, 'pvp'], ['envio', 'envios', 'domicilio', 'domicilios', 'flete']);
/** A document with whose it is: a customer, a supplier, an employee. */
const identifiesPerson = (h: HeaderSet): boolean =>
  h.has(...ID_DOCUMENT) && h.has(...CONTACT, 'cliente', 'nombre', 'nombres', 'apellido', 'apellidos', 'razon social');
/** The person of a plan or a booking, never the supplier of a product. */
const hasClient = (h: HeaderSet): boolean =>
  h.has('cliente', 'clientes', 'comprador', 'titular', 'apellido', 'apellidos', ...CONTACT) || h.only(ID_DOCUMENT, SUPPLIER);
/** What every sale, purchase or invoice has: none of the kinds below is one. */
const isTrade = (h: HeaderSet): boolean => h.has(...INVOICE, 'pedido') || h.is(...RECORD_TOTAL);
/** What was spent on a vehicle is an expense, not the vehicle. */
const isSpending = (h: HeaderSet): boolean => h.has('concepto', 'gasto', 'gastos') && h.has(...AMOUNT);
/** A delivery already made has its day or its waybill; a rate, at most until when it is valid. */
const isShipment = (h: HeaderSet): boolean => h.only(['fecha', 'date', 'guia', 'guias'], ['vigencia', 'vigente', 'inicio', 'fin']);
const SHIPPING_ZONE = [
  ...['zona', 'ciudad', 'departamento', 'municipio', 'barrio', 'destino', 'distancia', 'km', 'kilometros', 'peso', 'transportadora'],
];
const SHIPPING_FEE = ['tarifa', 'costo', 'valor', 'precio', 'flete'];
const PLAN = ['plan separe', 'planes separe', 'separe', 'layaway'];
/** What only a plan has: what was paid, what is owed, in how many parts. */
const PLAN_FIGURES = ['abono', 'abonos', 'abonado', 'saldo', 'cuota', 'cuotas'];
const PLAN_TOTAL = [...RECORD_TOTAL, 'total plan', 'total del plan', 'valor plan', 'valor del plan', 'total separe'];
const BOOKING = ['cita', 'citas', 'reserva', 'reservas', 'booking', 'agendamiento'];
/** What only a booking has, next to its date. */
const BOOKING_OWN = ['hora', 'servicio', 'profesional', 'especialista'];
const BOOKING_DATE = [...RECORD_DATE, 'fecha cita', 'fecha de cita', 'fecha de la cita', 'fecha reserva', 'fecha de reserva', 'fecha de la reserva'];

/** The number of a quote; «Cotización» alone may be one more column of a product. */
const QUOTE_NUMBER = ['no cotizacion', 'no de cotizacion', 'cotizacion no', 'codigo cotizacion', 'quote no'];

/** Also a module since u6-07: while it is off, its list is of the archive. */
const WAREHOUSES = 'locations';

/**
 * More data only kept for reference (§18.3), of no module of the importer but
 * often read as one: a quote as a customer, an advance as an employee. Either
 * its headers name it (`headers`), or the name of its sheet does and they fit
 * (`sheet` + `named`). It stays out by itself; the person may still move it.
 */
const ARCHIVE_SIGNATURES: readonly {
  kind: ImportUnsupportedKind;
  headers?: (h: HeaderSet) => boolean;
  sheet?: RegExp;
  named?: (h: HeaderSet) => boolean;
  /** Its rows name a customer or an employee without being their list: a module that explains them is asked, never loaded. */
  about?: true;
}[] = [
  {
    kind: 'payroll_history',
    headers: (h) =>
      h.has('devengado', 'devengados', 'total devengado', 'neto a pagar', 'neto pagado') &&
      h.has('salario', 'sueldo', 'cedula', 'nombre empleado', 'deducciones', ...STAFF),
    sheet: /\bnominas? (liquidadas?|pagadas?|historicas?|anterior(es)?)\b|\b(historial|historico|liquidacion(es)?) de nominas?\b/,
    named: (h) => h.has('cedula', 'documento', 'nombre', 'periodo', ...STAFF),
  },
  {
    kind: 'employee_advances',
    about: true,
    // Next to a salary it is one more column of the list of employees.
    headers: (h) =>
      h.has(...STAFF_ADVANCE) &&
      (h.has(...STAFF) || h.both(STAFF_ADVANCE, ['nomina', 'sueldo', 'salario'])) &&
      !h.only(['salario', 'sueldo'], STAFF_ADVANCE) &&
      !h.has('cliente', 'proveedor', 'eps', 'arl', 'devengado', 'devengados', 'neto a pagar'),
    sheet: /\b(anticipos?|prestamos?|adelantos?|vales?)( (de|a))?( los)? (empleados?|trabajadores|colaboradores|personal|nomina)\b/,
    named: (h) => h.has(...AMOUNT, ...TOTALS, ...STAFF_ADVANCE, 'cuotas'),
  },
  {
    kind: 'quotes',
    about: true,
    // «Cotización» alone, next to an undated product, is one more column of the list.
    headers: (h) =>
      (h.is(...QUOTE_NUMBER) && h.has(...DATE, ...AMOUNT, ...TOTALS, ...PRODUCT_ONLY, 'cliente')) ||
      (h.is('cotizacion', 'quote') &&
        h.has(...DATE, ...AMOUNT, ...TOTALS, 'cliente') &&
        (h.is(...RECORD_DATE) || h.has('cliente') || !(identifiesProduct(h) || h.is(...PRODUCT_REF, 'descripcion')))),
    sheet: /\b(cotizacion|cotizaciones|quotes?)\b/,
    named: (h) => h.is(...RECORD_DATE) || h.has(...AMOUNT, ...TOTALS, ...PRODUCT_ONLY) || identifiesProduct(h),
  },
  {
    kind: 'fixed_assets',
    // «Vida útil» alone is also how long a product lasts.
    headers: (h) =>
      !isPriced(h) &&
      (h.has('depreciacion', 'activo fijo', 'activos fijos') ||
        (h.has('vida util') && h.has('valor adquisicion', 'valor de adquisicion', 'fecha adquisicion', 'fecha de adquisicion', 'valor en libros', 'valor residual'))),
    sheet: /\bactivos? fijos?\b/,
    named: () => true,
  },
  {
    kind: 'cost_centers',
    headers: (h) =>
      h.is('codigo centro de costo', 'codigo centro de costos', 'nombre centro de costo', 'nombre centro de costos') &&
      !h.has(...PERSON, ...STAFF, ...PRODUCT_ONLY, ...DEBIT, ...CREDIT, ...AMOUNT, 'documento', 'cargo', 'salario', 'proveedor'),
    sheet: /\bcentros? de costos?\b/,
    named: (h) => h.has('codigo', 'nombre', 'descripcion', 'centro') && !h.has(...DATE, ...AMOUNT, ...PRODUCT_ONLY),
  },
  {
    kind: 'bank_accounts',
    headers: (h) =>
      h.has('banco', 'entidad bancaria') &&
      h.has('numero de cuenta', 'cuenta bancaria', 'no cuenta', 'numero cuenta') &&
      !h.has(...PERSON, ...STAFF, ...DATE, 'documento', 'identificacion', 'razon social', 'proveedor', 'cargo', 'salario', 'sueldo', 'contacto'),
    sheet: /\bcuentas? (bancarias?|de bancos?)\b|^bancos$/,
    named: (h) => h.has('banco', 'entidad', 'cuenta') && !h.has(...DATE),
  },
  {
    kind: 'locations',
    headers: (h) =>
      h.has('nombre bodega', 'codigo bodega', 'nombre de la bodega', 'codigo de bodega') &&
      h.has('direccion', 'ciudad', 'responsable', 'encargado') &&
      !h.has(...PRODUCT_ONLY, ...STOCK_QUANTITY, 'cliente', 'proveedor', 'nit'),
    sheet: /^(las )?(bodegas?|almacenes|sedes|sucursales)$|\blistado de (bodegas|sedes)\b/,
    named: (h) =>
      h.has('direccion', 'ciudad', 'codigo', 'nombre', 'responsable', 'encargado') &&
      !isPriced(h) &&
      !h.has(...PRODUCT_ONLY, ...STOCK_QUANTITY, 'cliente', 'proveedor', 'nit', 'cedula'),
  },
  {
    kind: 'coupons',
    headers: (h) =>
      h.has('cupon', 'cupones', 'coupon', 'codigo promocional', 'codigo de descuento') &&
      h.has('descuento', 'porcentaje', 'valor', 'usos', 'vigencia', 'vence', 'vencimiento', 'fecha inicio', 'fecha fin') &&
      !h.has('cliente') && !isTrade(h) && !isPriced(h),
    sheet: /\b(cupon|cupones|coupons?)\b/,
    named: (h) => h.has('codigo', 'descuento', 'porcentaje', 'valor', 'cupon'),
  },
  {
    kind: 'promotions',
    headers: (h) =>
      h.only(['promocion', 'promociones', 'promotion'], ['precio', 'valor', 'costo', 'price', 'aplica', 'en']) &&
      h.has('descuento', 'porcentaje', 'inicio', 'desde', 'hasta', 'vigencia', 'fin') &&
      !h.has('cliente') && !isTrade(h) && !isPriced(h),
    sheet: /\b(promocion|promociones|promotions?)\b/,
    named: (h) => h.has('descuento', 'porcentaje', 'inicio', 'desde', 'hasta', 'vigencia', 'fin') && !isPriced(h),
  },
  {
    kind: 'crm_records',
    headers: (h) =>
      !isTrade(h) &&
      ((h.is('oportunidad', 'no oportunidad', 'nombre oportunidad', 'nombre de la oportunidad', 'opportunity') &&
        h.has('etapa', 'probabilidad', 'cliente', 'valor', 'cierre', 'estado', 'responsable')) ||
        (h.is('tarea', 'tareas', 'task') &&
          h.has('responsable', 'asignado', 'fecha limite', 'vence', 'vencimiento', 'estado', 'prioridad', 'cliente'))),
    sheet: /\b(oportunidad|oportunidades|tareas)\b|^notas( de)?( los)?( clientes?)?$/,
    named: (h) =>
      h.has('nota', 'notas', 'cliente', 'responsable', 'estado', 'asunto', 'etapa', 'tarea', 'oportunidad', 'comentario') &&
      // The marks of a school.
      !h.has('estudiante', 'estudiantes', 'alumno', 'alumnos', 'materia', 'asignatura', 'calificacion'),
  },
  {
    kind: 'vehicles',
    // A customer with their plate is still a customer, and a workshop invoice an invoice.
    headers: (h) =>
      h.has('placa', 'placas') &&
      h.has('modelo', 'vehiculo', 'conductor', 'soat', 'cilindraje', 'chasis', 'kilometraje', 'tecnomecanica') &&
      !h.has(...CONTACT, 'sku', ...QUANTITY) && !isTrade(h) && !isPriced(h) && !isSpending(h),
    sheet: /\b(vehiculos?|automotores|flota)\b/,
    named: (h) => h.has('placa', 'marca', 'modelo', 'conductor') && !isPriced(h) && !isSpending(h),
  },
  {
    kind: 'shipping_rates',
    headers: (h) =>
      h.both(SHIPPING_FEE, ['envio', 'envios', 'domicilio', 'domicilios']) &&
      h.has(...SHIPPING_ZONE) &&
      !h.has(...PRODUCT_ONLY, ...CONTACT, 'cliente', 'direccion') && !isTrade(h) && !isShipment(h),
    sheet: /\b(tarifas?|costos?|zonas?) (de )?(envios?|domicilios?|fletes?)\b|^(envios|domicilios|fletes)$/,
    named: (h) => h.has(...SHIPPING_ZONE) && h.has(...SHIPPING_FEE) && !h.has(...PRODUCT_ONLY, 'cliente') && !isTrade(h) && !isShipment(h),
  },
];

/** Also given to an employee, but the words have other uses: they need a person next to them. */
const STAFF_LOAN = ['avance', 'libranza', 'deduccion'];
/** What is owed, by anybody: it takes a word of {@link STAFF} to be of an employee. */
const STAFF_DEBT = ['cuenta por cobrar', 'cxc', 'deuda'];

/**
 * The headers (or the name of the sheet) may be of advances or loans to
 * employees: data of employees, as a payroll (§18.2). It is not what
 * classifies the table: it is for the permission of the download, so in doubt
 * it says yes. An advance, a loan or a voucher always asks for it, unless the
 * table says it is of a customer, a supplier, a product or a service.
 */
export function mayHoldStaffAdvances(headers: readonly string[]): boolean {
  const h = new HeaderSet(headers, stemsOf);
  const staff = h.has(...STAFF, ...STAFF_JOBS, ...STAFF_DATA);
  const party = h.has('cliente', ...SUPPLIER);
  const someone = !party && identifiesPerson(h);
  const goods = identifiesProduct(h) || h.has(...PRODUCT_ONLY, 'servicio');
  if (h.has(...STAFF_ADVANCE)) return staff || someone || !(party || goods);
  if (h.has(...STAFF_LOAN)) {
    // How far a work got is not money, unless it says who got it.
    const named = !party && !goods && !h.has('obra', 'proyecto') && h.has('persona', 'nombre', 'apellido', ...ID_DOCUMENT);
    if (staff || someone || named) return true;
  }
  const ofStaff = (texts: readonly string[], set = new HeaderSet(texts, stemsOf)) => set.has(...STAFF_DEBT) && set.has(...STAFF, 'personal');
  return headers.some((header) => ofStaff([header])) || (!party && ofStaff(headers));
}

/** Cells of a plan or a booking that already ended. */
const ENDED: Readonly<Record<'layaway' | 'booking', (cell: string) => boolean>> = {
  // «Pagado» is not «Entregado»: the store still has to hand it over. The load reads it with the same rule.
  layaway: layawayIsOver,
  // «Pagada» or «Confirmada» may still be for tomorrow.
  booking: (cell) => /^(terminad|finalizad|completad|cancelad|cerrad|cumplid|atendid|realizad|anulad|no asistio)/.test(headerKey(cell)),
};
const ENDED_NAME = /\b(terminad|finalizad|entregad|cancelad|cerrad|anterior|pasad|historic|historial)/;

/** The last day a date cell may be, whichever way it was written («02/01/27» is of January or of February); `null` = it does not say. */
function latestDay(value: string): string | null {
  const days = (['dmy', 'mdy'] as const).flatMap((order) => parseDateCell(value, order, true) ?? []);
  return days.sort().pop() ?? null;
}

/** What {@link historyEvidence} needs to know besides the cells it gets. */
export interface HistoryReading {
  /** Today in the store (`YYYY-MM-DD`): what is for today is not over. */
  today?: string;
  /**
   * The table has more rows than the ones given, and what they say of a plan
   * or a booking: `ended` only when every one was read and is over.
   */
  beyond?: 'ended' | 'current';
  /** `false`: leave out {@link ARCHIVE_SIGNATURES}; a module explains the table. */
  archive?: false;
  /** The warehouses have their module on: no signature keeps their list in the archive. */
  warehouses?: boolean;
}

interface PlanOrBooking {
  what: 'layaway' | 'booking';
  resembles: Resemblance;
}

/** Layaway plans or bookings (§18.3), by their headers and the name of the sheet. */
function planOrBooking({ h, headers, lines, product, cost }: TableFacts, sheet: string): PlanOrBooking | null {
  // A plan or a booking never has the number of an invoice.
  if (LIST_SHEET_NAME.test(sheet) || h.has(...INVOICE)) return null;
  const client = hasClient(h);
  const priced = isPriced(h);
  const ofProducts = priced || product || lines || cost || identifiesProduct(h);
  // How many of a product are set aside is a column of the list of products.
  if (ofProducts && !client) return null;
  const planSheet = /\b(planes? separe|separes?|layaways?)\b/.test(sheet);
  const bookingSheet = /\b(citas|reservas|agenda|agendamientos?)\b/.test(sheet);
  /**
   * A module that explains the table keeps it, unless it has what only a plan
   * or a booking has (`own`): then it is asked. With a price, or as a loose
   * column next to the data of a person, nobody decides.
   */
  const reading = (what: PlanOrBooking['what'], own: boolean): PlanOrBooking | null => {
    if (priced && !own) return null;
    const explained = own ? 'asks' : 'stays';
    const listed = mayBeList(headers, planSheet || bookingSheet ? undefined : sheet, { kind: what === 'layaway' ? 'layaway_history' : 'bookings_history' });
    const nobody = priced || (!own && identifiesPerson(h)) || listed ? 'asks' : 'archive';
    return { what, resembles: { valued: explained, enabled: explained, nobody, named: planSheet || bookingSheet } };
  };
  if ((h.has(...PLAN) || planSheet) && h.has('cliente', 'nombre', 'documento', 'cedula')) {
    const somebody = client || !h.has(...PRODUCT_REF);
    return reading('layaway', somebody && (h.has(...PLAN_FIGURES) || h.is(...PLAN_TOTAL) || (planSheet && h.is(...RECORD_AMOUNT))));
  }
  if (h.has('sku') || lines || !h.is(...BOOKING_DATE) || !h.has(...BOOKING_OWN, 'cliente')) return null;
  if (!h.has(...BOOKING) && !bookingSheet) return null;
  return reading('booking', h.has(...BOOKING_OWN));
}

/**
 * Whether one row is over. Each row answers by itself, so the sample and the
 * rest of a long table are read the same way. In doubt it is current: nobody
 * archives by itself what the store still has to deliver.
 */
function rowEndedOf(what: 'layaway' | 'booking', columns: readonly HeaderSet[], sheet: string, today: string): (cells: readonly string[]) => boolean {
  const owed = columns.flatMap((column, i) => (column.has(...BALANCE, 'pendiente') ? [i] : []));
  const state = columns.findIndex((column) => column.is('estado', 'estado del plan', 'estado de la cita', 'estado reserva', 'status'));
  const day = columns.findIndex((column) => column.is(...BOOKING_DATE));
  const named = ENDED_NAME.test(sheet);
  return (cells) => {
    const cell = (index: number) => (index < 0 ? '' : (cells[index] ?? '').trim());
    if (what === 'layaway' && owed.some((index) => /[1-9]/.test(cell(index)))) return false;
    if (cell(state)) return ENDED[what](cell(state));
    if (what === 'layaway') return named;
    // The name of the sheet only speaks for a row without a date.
    if (!cell(day)) return named;
    const date = latestDay(cell(day));
    // «Citas anteriores» with one for next week, or for a day nobody understands, may still have one to attend.
    return (date !== null && date < today) || /\b(cancelad|anulad)/.test(sheet);
  };
}

const todayOf = (reading: HistoryReading): string => reading.today ?? localDateString(new Date(), DEFAULT_STORE_TIMEZONE);

function hasEnded(t: TableFacts, what: 'layaway' | 'booking', sheet: string, rows: readonly (readonly string[])[], reading: HistoryReading): boolean {
  if (reading.beyond === 'current') return false;
  if (rows.length === 0) return ENDED_NAME.test(sheet);
  return rows.every(rowEndedOf(what, t.columns, sheet, todayOf(reading)));
}

/**
 * The rows of a table past the sample, one by one as they are read: whether
 * all of them are plans or bookings that are over ({@link HistoryReading}),
 * and whether one is not of a customer.
 */
export class RowsBeyondSample {
  private readonly sheet: string;
  private width = -1;
  private ended: ((cells: readonly string[]) => boolean) | null = null;
  private seen: 'ended' | 'current' | undefined;
  /** `null`: the table is not of persons, so nobody asks whose its rows are ({@link isCustomerList}). */
  private isOther: ((cells: readonly string[]) => boolean) | null = null;
  private skipped = false;
  private otherSeen = false;

  constructor(
    sheetName: string,
    private readonly today: string,
  ) {
    this.sheet = headerKey(sheetName);
  }

  /** `headers` may grow: a column that was empty until this row. */
  add(headers: readonly { header: string }[], cells: readonly { raw: string }[]): void {
    const grew = headers.length !== this.width;
    if (!grew && this.seen === 'current' && (this.otherSeen || !this.isOther)) return;
    if (grew) {
      this.width = headers.length;
      const names = headers.map((c) => c.header);
      this.isOther = isOfPersons(new HeaderSet(names, stemsOf)) ? otherIn(names) : null;
      // It turned out to be of persons after rows nobody looked at: a doubt.
      if (this.isOther && this.skipped) this.otherSeen = true;
      const t = tableFacts(names, []);
      const what = planOrBooking(t, this.sheet)?.what;
      this.ended = what ? rowEndedOf(what, t.columns, this.sheet, this.today) : null;
    }
    const texts = cells.map((cell) => cell.raw);
    if (this.isOther) this.otherSeen ||= this.isOther(texts);
    else this.skipped = true;
    if (this.seen !== 'current') this.seen = this.ended?.(texts) ? 'ended' : 'current';
  }

  /** Some of them is of a company, a supplier or an employee ({@link isCustomerList}). */
  get others(): boolean {
    return this.otherSeen;
  }

  /** `undefined`: the sample was the whole table. */
  get beyond(): 'ended' | 'current' | undefined {
    return this.seen;
  }
}

/** A plan or a booking that is not over: of `layaway_opening` or `bookings_opening`, while they are off. */
export function currentPlanOrBooking(
  headers: readonly string[],
  sheetName?: string,
  rows: readonly (readonly string[])[] = [],
  reading: HistoryReading = {},
): { kind: Extract<ImportDeferredKind, 'layaway_opening' | 'bookings_opening'>; resembles: Resemblance } | null {
  const t = tableFacts(headers, rows);
  const sheet = headerKey(sheetName ?? '');
  const plan = planOrBooking(t, sheet);
  if (!plan || hasEnded(t, plan.what, sheet, rows, reading)) return null;
  return { kind: plan.what === 'layaway' ? 'layaway_opening' : 'bookings_opening', resembles: plan.resembles };
}

/** The kind of {@link ARCHIVE_SIGNATURES} a table is, with what said it. */
function archiveEvidence(
  t: TableFacts,
  sheet: string,
  sheetName: string | undefined,
  rows: readonly (readonly string[])[],
  reading: HistoryReading,
): HistoryEvidence | null {
  // A sheet called «Productos» or «Clientes» is what it says, whatever its columns resemble.
  const { h } = t;
  const found = LIST_SHEET_NAME.test(sheet)
    ? undefined
    : ARCHIVE_SIGNATURES.find((sig) => !(reading.warehouses && sig.kind === WAREHOUSES) && (sig.headers?.(h) || (!!sheet && sig.sheet?.test(sheet) && sig.named?.(h))));
  if (found) {
    const evidence = strong(found.kind, found.headers?.(h) ? {} : { sheet: sheetName });
    // A payroll already paid is history, as a sale: it gives way to no module.
    if (found.kind === SETTLED_PAYROLL.kind || evidence.level !== 'strong') return evidence;
    const product = identifiesProduct(h);
    // A branch has a phone too, and is not a supplier; a quote, the one of who asked for it.
    const somebody = h.has(...ID_DOCUMENT) || (!found.about && found.kind !== 'locations' && h.has(...CONTACT));
    // A quote of products is still a quote: it is asked, with its customer or without.
    const quoted = found.kind === 'quotes' && (product || t.product);
    const enabled = (product || somebody) && !found.about ? 'stays' : 'asks';
    return {
      ...evidence,
      resembles: {
        enabled,
        // An asset has a value too: it does not make it a product.
        valued: found.about || found.kind === 'fixed_assets' ? enabled : 'stays',
        nobody: quoted || mayBeList(t.headers, sheetName, found) ? 'asks' : 'archive',
        named: !!sheet && !!found.sheet?.test(sheet),
      },
    };
  }
  const plan = planOrBooking(t, sheet);
  if (!plan || !hasEnded(t, plan.what, sheet, rows, reading)) return null;
  return { level: 'strong', kind: plan.what === 'layaway' ? 'layaway_history' : 'bookings_history', cause: {}, resembles: plan.resembles };
}

/** The code of a product, whatever the product is called. */
const PRODUCT_CODE = ['sku', 'plu', 'ean', 'ean13', 'ean 13', 'upc', 'gtin', 'isbn', 'barras', 'barcode'];
/** What there is of a product today. «Cantidad», «Saldo» or «Conteo» alone may be of anything. */
const ON_HAND = ['existencia', 'exist', 'stock', 'stk', 'inventario'];
/** An amount, also shortened, that is of the product only next to other data. */
const LIST_VALUE = ['valor', 'vlr', 'vr'];
/** What makes of an amount the price of a product. */
const PRICE_KINDS = ['venta', 'de venta', 'vta', 'publico', 'unitario', 'unit'];
/** A price, also shortened («Vr. Venta», «P. Venta»). */
const LIST_PRICE = [
  ...[...PRICE, 'pvp', 'detal', 'mayorista', 'por mayor'],
  ...[...LIST_VALUE, 'v', 'p', 'pr', 'prec'].flatMap((word) => PRICE_KINDS.map((kind) => `${word} ${kind}`)),
];
/** What one of them costs; a cost alone may be of anything. */
const UNIT_COST = ['costo unitario', 'costo unit', 'cto unitario', 'cto unit', 'costo por unidad', 'costo und', 'unit cost'];
/** How a product is counted. */
const MEASURE = ['unidad', 'unidad de medida', 'und', 'uds', 'um', 'disponible'];
/** A way to reach somebody, also shortened. */
const LIST_CONTACT = [...CONTACT, 'tel', 'cel', 'movil', 'whatsapp', 'e mail', 'mail'];
/** What a list of products, stock or people is called, in a header or in any part of the name of its sheet («Lista de precios», «Base clientes»). */
const LISTED_GOODS = [...PRODUCT_ONLY, 'catalogo'];
const LISTED_PARTIES = ['cliente', 'proveedor', 'tercero', 'customer', 'supplier'];
const LISTED_NAMES = [...LISTED_GOODS, ...LISTED_PARTIES, ...ON_HAND, ...PRICE, 'inventory'];

const isValue = (column: HeaderSet): boolean => column.has(...LIST_VALUE) && !column.has(...LIST_PRICE);
const isParty = (column: HeaderSet): boolean => column.has(...LISTED_PARTIES);
/** Who a record is about: name, document and how to reach them. */
const isPersonal = (column: HeaderSet): boolean => isParty(column) || column.has(...LIST_CONTACT, ...ID_DOCUMENT, 'nombre', 'apellido');

/** What «Valor» is of when it is a setting or a loose figure, not the price of something. */
const LOOSE_VALUE_OF = ['parametro', 'concepto', 'campo', 'clave', 'dato', 'opcion', 'variable', 'configuracion', 'indicador', 'fecha'];

/**
 * What is of the kind itself says nothing of a product or a person (§5.6), by
 * name: the value of an asset, a coupon or a promotion; the fee of a delivery;
 * the customer, the contact and the amount of a quote; the customer and the
 * amount of an opportunity, a task or a note; the owner of a vehicle with its
 * plate; and whom an advance was given to. Anything else is asked about.
 */
const OWN_COLUMNS: Partial<Record<ImportUnsupportedKind, (column: HeaderSet, table: HeaderSet) => boolean>> = {
  fixed_assets: isValue,
  coupons: isValue,
  promotions: isValue,
  shipping_rates: (column) => isValue(column) || (column.has(...SHIPPING_FEE) && column.has('envio', 'domicilio', 'flete')),
  quotes: (column) => isValue(column) || isParty(column) || column.has(...LIST_CONTACT),
  crm_records: (column) => isValue(column) || isParty(column),
  vehicles: (column, table) => table.has('placa') && (isParty(column) || column.has(...LIST_CONTACT)),
  employee_advances: (column) => isValue(column) || isPersonal(column),
  // What was set aside, for whom and for how much; who comes to the appointment.
  layaway_history: (column) => isValue(column) || isPersonal(column) || column.has(...LISTED_GOODS),
  bookings_history: (column) => isValue(column) || isPersonal(column),
};

/**
 * The one reading of whether a table may be a list of products or of people:
 * any sign is enough to ask (§3.3), in singular or plural, in its headers or
 * in the name of its sheet. For a table nobody recognizes («Mercancía, PVP»,
 * «Titular, E-mail») and, with `kind`, for one of the archive, whose own
 * columns ({@link OWN_COLUMNS}) and own name are no sign.
 */
export function mayBeList(headers: readonly string[], sheetName?: string, kind?: { kind: ImportUnsupportedKind; sheet?: RegExp }): boolean {
  const own = kind && OWN_COLUMNS[kind.kind];
  const table = new HeaderSet(headers, stemsOf);
  const others = own ? headers.filter((header) => !own(new HeaderSet([header], stemsOf), table)) : headers;
  const h = new HeaderSet(others, stemsOf);
  const name = headerKey(sheetName ?? '');
  const sheet = new HeaderSet([kind?.sheet ? name.replace(kind.sheet, ' ') : name], stemsOf);
  if (sheet.has(...LISTED_NAMES)) return true;
  if (h.has(...LISTED_GOODS, ...LISTED_PARTIES, ...LIST_PRICE, ...LIST_CONTACT, ...ON_HAND, ...PRODUCT_CODE)) return true;
  if (h.has('talla') && h.has('color')) return true;
  if (h.has('cedula', 'nit', 'identificacion') || (h.has('documento') && identifiesPerson(table))) return true;
  // «Nombres y apellidos» alone is who came to a meeting.
  if (h.has('apellido') && h.has('direccion', 'ciudad', 'municipio', 'barrio', 'documento')) return true;
  // The cost of one, or of so many: a list of what there is. A cost center is not a cost.
  if (h.has(...UNIT_COST) || (h.only(COST, ['centro']) && h.has(...QUANTITY, ...MEASURE))) return true;
  if (h.is('codigo') && h.is('nombre', 'descripcion') && h.has(...QUANTITY)) return true;
  // «Parámetro, Valor» is a setting; next to anything else, «Valor» is a price.
  return (
    h.has('vlr', 'vr') ||
    (h.is('valor', 'venta', 'publico') && !(headers.length === 2 && table.is(...LOOSE_VALUE_OF))) ||
    (h.has('valor', 'publico') && h.has(...STOCK_QUANTITY, 'disponible'))
  );
}

/**
 * Some header is, in singular or plural, one of the names a module needs
 * («Productos», «Razones sociales»). The full name of a person is not:
 * {@link mayBeList} looks at what it comes with.
 */
export function namesRecord(headers: readonly string[], names: readonly string[]): boolean {
  return new HeaderSet(headers.filter((header) => !new HeaderSet([header], stemsOf).has('apellido')), stemsOf).has(...names);
}

/** What the cells of a table say about being movements of stock. */
interface MovementCells {
  /** There were rows to look at. */
  read: boolean;
  /** A column says entrada / salida (or E / S, ENT / SAL, + / −) row by row. */
  inOut: boolean;
  /** Which one, or the one that names movements. */
  typeColumn: number | null;
  /** A column names movements (compra, venta, ajuste…) row by row. */
  named: boolean;
  /** …under a header that asks for it («Motivo», «Tipo»). */
  namedByKind: boolean;
  /** Of them, the ones of buying, selling or moving stock: they need no date. */
  traded: boolean;
  negative: boolean;
  /** The same product comes back with another date. */
  repeatsOnOtherDates: boolean;
  /** The same product comes back in the same place with other figures. */
  repeatsInPlace: boolean;
  /** …in so many rows that it is not a product counted twice by mistake. */
  repeatsOften: boolean;
  /** The same product in the same place with a positive and a negative quantity: the sign says which way. */
  opposite: boolean;
  /** The rows are of several days or periods. */
  spread: boolean;
  /** The free column that holds document numbers («FC-120»). */
  documentColumn: number | null;
  /** …when it is called «Referencia»: it may be the model of the product. */
  documentReference: boolean;
}

/** From this share of repeated rows on, a product comes back because it moved. */
const REPEATED_SHARE = 0.1;

/** Best column to tell one product from another, in this order. */
const PRODUCT_ID = ['sku', 'codigo', 'producto', 'articulo', 'item', 'nombre', 'descripcion', 'referencia'];

function movementCells(headers: readonly string[], rows: readonly (readonly string[])[]): MovementCells {
  const sets = headers.map((header) => new HeaderSet([header]));
  const column = (index: number) => rows.map((row) => (row[index] ?? '').trim());
  const out: MovementCells = {
    ...{ read: rows.length > 0, inOut: false, typeColumn: null, named: false, namedByKind: false, traded: false },
    ...{ negative: false, repeatsOnOtherDates: false, repeatsInPlace: false },
    ...{ repeatsOften: false, opposite: false, spread: false, documentColumn: null, documentReference: false },
  };
  if (!out.read) return out;
  // Next to the code of the product, «Referencia» may be the one of the document.
  const coded = sets.some((h) => h.has('sku', 'codigo'));
  sets.forEach((header, index) => {
    const values = column(index).filter(Boolean);
    if (!values.length) return;
    const reference = coded && header.is('referencia');
    if ((reference || !header.has(...DESCRIPTIVE_COLUMNS, ...PLACE_COLUMNS)) && values.filter((v) => DOCUMENT_CODE.test(headerKey(v))).length >= values.length * 0.5) {
      if (reference) out.documentReference = true;
      else out.documentColumn ??= index;
    }
    if (header.has(...DESCRIPTIVE_COLUMNS)) return;
    // «EN-001» and «EN001» are the same word: the letters it starts with.
    const words = values.map((value) => /^[a-z]+/.exec(headerKey(value))?.[0] ?? (/^[+]$/.test(value) ? 'mas' : /^[-−–]$/.test(value) ? 'menos' : ''));
    // A few odd cells (a total, a note) do not change what the column is.
    const mostly = (...lists: ReadonlySet<string>[]) => words.filter((w) => lists.some((l) => l.has(w))).length >= words.length * 0.8;
    if (mostly(IN_WORDS, OUT_WORDS)) {
      const bothWays = words.some((w) => IN_WORDS.has(w)) && words.some((w) => OUT_WORDS.has(w));
      if (bothWays || (header.is(...MOVEMENT_KIND_HEADERS) && words.every((w) => w.length > 2))) {
        out.inOut = true;
        out.typeColumn ??= index;
      }
    }
    if (!mostly(IN_OUT_VALUES, TRADE_VALUES, REASON_VALUES)) return;
    out.named = true;
    out.typeColumn ??= index;
    if (header.is(...MOVEMENT_KIND_HEADERS)) out.namedByKind = true;
    if (words.some((w) => IN_OUT_VALUES.has(w))) out.inOut = true;
    if (words.some((w) => TRADE_VALUES.has(w))) out.traded = true;
  });
  const quantity = [QUANTITY, STOCK_QUANTITY].map((names) => sets.findIndex((h) => h.has(...names))).find((i) => i >= 0);
  const isNegative = (value: string) => /^([-−]\s*[\d.,]|\([\d.,]+\)$)|\d\s*[-−]$/.test(value);
  const figures = quantity === undefined ? [] : column(quantity);
  if (quantity !== undefined) {
    out.negative = figures.some(isNegative);
    // «+10» next to «-3»: nobody signs a count.
    if (out.negative && figures.some((value) => /^\+\s*\d/.test(value))) {
      out.inOut = true;
      out.typeColumn ??= quantity;
    }
  }
  const exactDate = sets.findIndex((h) => h.is(...RECORD_DATE, ...MOVEMENT_DATE));
  const date = exactDate >= 0 ? exactDate : sets.findIndex((h) => h.dated());
  const id = PRODUCT_ID.map((name) => sets.findIndex((h) => h.has(name) && !h.has('bodega', 'cliente', 'proveedor', 'padre', 'barras'))).find((i) => i >= 0);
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
/** Sheets of stock that already moved, when they carry a quantity. */
const MOVEMENT_SHEET_NAME = /\b(salidas?|entradas?|traslados?|historial|historico)\b/;
/** «Clientes ventas» or «Productos - compras» are lists, whatever comes after. */
const LIST_SHEET_NAME =
  /^(productos?|articulos?|clientes?|proveedores|terceros|catalogo|inventarios?|existencias|stock|precios|lista|medios|formas)\b/;

/** Sheets of accounts, expenses, balances or orders: their rows are never a product, a person or stock. */
const BOOKKEEPING_SHEET_NAME =
  /\b(plan(es)? (unico )?de cuentas?|puc|cuentas|gastos?|egresos|cartera|cuentas? por (cobrar|pagar)|cxc|cxp|pedidos|balances?( general)?|saldos( iniciales)?|bancos?)\b/;
/** Sheets of what was sold, billed, owed or taxed: «Impuestos: Nombre, Valor» is no catalogue, unless it also carries the stock. */
const MONEY_SHEET_NAME =
  /\b(impuestos?|ingresos|ventas|facturas?|facturacion|compras|pagos|recibos|abonos|recaudos|prestamos?|deudas?|deudores|acreedores|creditos?|anticipos?|por (cobrar|pagar)|nominas?|comisiones|devoluciones|notas? (de )?(credito|debito)|separes?|apartados)\b/;
/** Sheets that list something of the products, or who sells: with a code or a price of their own they may be the products. */
const AUXILIARY_SHEET_NAME = /^(listado de |lista de )?(las |los )?(marcas?|categorias?|subcategorias?|lineas|grupos|familias|vendedor(es|as)|asesor(es|as))( (de|del) (los |las |la )?(productos?|articulos?|tienda|inventario))?( \d{1,4})?$/;

/**
 * The name of the sheet says its rows are something else: «Gastos: Nombre,
 * Valor» are not products, nor «Plan de cuentas: Código, Nombre» suppliers.
 * The columns alone fit, so the person is asked instead. A sheet of stock is
 * called «Balance» too: its SKU or its stock say so.
 */
export function namesAnotherRecord(sheetName: string, headers: readonly string[]): boolean {
  const sheet = headerKey(sheetName);
  if (LIST_SHEET_NAME.test(sheet)) return false;
  const h = new HeaderSet(headers);
  const coded = h.has('sku', 'existencia', 'existencias', 'stock');
  if (BOOKKEEPING_SHEET_NAME.test(sheet)) return !((coded || namesGoods(sheet)) && /\b(balances?|saldos)\b/.test(sheet));
  return AUXILIARY_SHEET_NAME.test(sheet) && !identifiesProduct(h);
}

/**
 * The sheet is of what was sold, billed, owed or taxed, and its columns do not
 * say they are a catalogue (a code with its price, or the stock): «Ventas
 * enero: Producto, Valor» creates no products.
 */
export function namesMoney(sheetName: string, headers: readonly string[]): boolean {
  const sheet = headerKey(sheetName);
  if (LIST_SHEET_NAME.test(sheet) || !MONEY_SHEET_NAME.test(sheet)) return false;
  const h = new HeaderSet(headers);
  return !h.has('existencia', 'existencias', 'stock') && !(identifiesProduct(h) && h.has('precio'));
}

/** The sheet (or the file, when it has no sheets) is called as a list: «Productos», «Inventario». */
export function isListSheet(sheetName: string | undefined): boolean {
  return LIST_SHEET_NAME.test(headerKey(sheetName ?? ''));
}

/** Name of a table by its locator: the sheet, also inside a ZIP, or the text file without its extension. */
export function tableNameOf(locator: string | null | undefined): string {
  const sheet = (locator ?? '').replace(/^.*?\.(?:xlsx|xlsm|xls|ods) · /i, '');
  return sheet.replace(/^(?:.*[/·])?\s*(.+)\.(?:csv|tsv|txt)$/i, '$1');
}

/** What the name of the sheet says of a table whose rows are records. */
function sheetHistory(t: TableFacts, sheet: string): ImportUnsupportedKind | null {
  const { h } = t;
  if (!sheet || LIST_SHEET_NAME.test(sheet)) return null;
  const entry = HISTORY_SHEET_NAMES.find(({ name }) => name.test(sheet));
  if (entry) {
    if (h.has(...UNPAID)) return null;
    // Sold lines need neither a date nor a total: what and how many, or to whom.
    const sold = entry.kind === 'historical_sales' && (t.lines || (h.has('cliente') && h.has(...PRODUCT_REF, ...AMOUNT, ...PRICE)));
    return sold || h.is(...RECORD_DATE) || h.has(...entry.amounts) ? entry.kind : null;
  }
  return t.lines && MOVEMENT_SHEET_NAME.test(sheet) ? 'inventory_movements' : null;
}

/**
 * Lines that already happened (§18.3): a kardex, or sales, purchases and
 * payments already made. They never load, neither as stock nor as records.
 */
export function isPastStock(kind: string | null | undefined): boolean {
  return kind === 'inventory_movements' || kind === 'historical_sales' || kind === 'purchases_history' || kind === 'payments_history';
}

/**
 * The only module a history may go to, and only if the person picks it (D18):
 * the purchases already made, to «Compras». The rest never load.
 */
export function isChosenHistoryTarget(kind: string | null | undefined, target: string | null | undefined): boolean {
  return kind === 'purchases_history' && target === 'purchase_orders';
}

/** The table says it is history: `other` is a voucher that does not tell if it was sold or bought. */
export function isHistoryRecord(evidence: HistoryEvidence | null): evidence is Extract<HistoryEvidence, { level: 'strong' }> {
  return evidence?.level === 'strong' && (evidence.locked === true || evidence.kind === 'other' || isPastStock(evidence.kind));
}

/**
 * What only resembles data of no module never takes a table from the module
 * that explains it (§5.6): what to do when an enabled one does, by the prices
 * or the stock it finds in it (`valued`) or without them (`enabled`), and when
 * none does (`nobody`). A module that is off keeps its table.
 */
export interface Resemblance {
  valued: 'stays' | 'asks';
  enabled: 'stays' | 'asks';
  nobody: 'asks' | 'archive';
  /** The name of the sheet says the kind: a module that is off needs all its required fields to keep the table. */
  named: boolean;
}

/** What made a table look like history: a header, or the name of its sheet. */
export interface HistoryCause {
  column?: string;
  sheet?: string;
}

/**
 * How sure a table is about being history (§18.3):
 * - `strong`: it says so. Not loaded, not even by hand.
 * - `weak`: it may be. Nobody decides alone: the person picks the module, and
 *   what they pick is respected.
 * - `null`: nothing says it.
 */
export type HistoryEvidence =
  | {
      level: 'strong';
      kind: ImportUnsupportedKind;
      cause: HistoryCause;
      /** Only of {@link ARCHIVE_SIGNATURES}, plans and bookings, whose words a list may have too. */
      resembles?: Resemblance;
      /** History under a name of its own (a payroll already paid): no module takes it, as with {@link isPastStock}. */
      locked?: true;
    }
  | { level: 'weak' };

const WEAK: HistoryEvidence = { level: 'weak' };

/** What a table has, read once from its headers and its sampled cells. */
interface TableFacts {
  h: HeaderSet;
  c: MovementCells;
  headers: readonly string[];
  /** One set per column, to tell which one said it. */
  columns: readonly HeaderSet[];
  /** Products with a quantity. */
  lines: boolean;
  /** A column that can only be of a product («SKU», «Producto»). */
  product: boolean;
  priced: boolean;
  cost: boolean;
  /** «Stock», «Existencias»: what there is today, apart from what moved. */
  currentStock: boolean;
}

function tableFacts(headers: readonly string[], rows: readonly (readonly string[])[]): TableFacts {
  const h = new HeaderSet(headers);
  const product = h.has(...PRODUCT_ONLY);
  // «Saldo» or «Contado» next to a name alone is what a customer owes or paid.
  const quantity = h.has(...QUANTITY, 'existencia', 'existencias', 'stock') || (product && h.has(...STOCK_QUANTITY));
  const notToday = [...PAST_PARTICIPLES.flatMap((p) => p.words), ...BEFORE_WORDS, 'minimo', 'maximo', 'min', 'max', 'reservado', 'controla', 'maneja'];
  return {
    h,
    c: movementCells(headers, rows),
    headers,
    columns: headers.map((header) => new HeaderSet([header])),
    lines: quantity && h.has(...PRODUCT_REF, 'nombre') && (product || !h.has(...PERSON)),
    product,
    priced: h.has(...PRICE, 'pvp'),
    cost: h.has(...COST),
    currentStock: h.only(['existencia', 'existencias', 'stock', 'inventario', 'disponible', 'saldo'], notToday),
  };
}

const causeOf = (t: TableFacts, test: (column: HeaderSet) => boolean): HistoryCause => {
  const at = t.columns.findIndex(test);
  return at < 0 ? {} : { column: t.headers[at] };
};
const strong = (kind: ImportUnsupportedKind, cause: HistoryCause = {}): HistoryEvidence => ({ level: 'strong', kind, cause });

/** A header whose figures already happened: «Cantidad vendida», or «Vendidos» over numbers. */
function pastFigure(t: TableFacts, words: readonly string[], rows: readonly (readonly string[])[]): number {
  return t.columns.findIndex((column, index) => {
    if (!column.has(...words) || column.has(...NOT_A_FIGURE)) return false;
    if (column.has(...QUANTITY, ...AMOUNT, 'unidad', 'und', 'uds', 'stock', 'existencia', 'existencias')) return true;
    const cells = rows.map((row) => (row[index] ?? '').trim()).filter(Boolean);
    // «Vendido: sí / no» is a state.
    return column.is(...words) && cells.filter((cell) => /\d/.test(cell)).length * 2 >= cells.length;
  });
}

/** What the header of a quantity or a value says by itself: sold, bought, received, sent, paid. */
function participleEvidence(t: TableFacts, rows: readonly (readonly string[])[]): HistoryEvidence | null {
  const { h } = t;
  if (h.has(...PRODUCT_REF, 'nombre', 'descripcion') && (t.product || !h.has(...PERSON)) && !t.currentStock) {
    for (const { kind, words } of PAST_PARTICIPLES) {
      const at = pastFigure(t, words, rows);
      if (at < 0) continue;
      // «Nombre, Precio, Cantidad, Vendidos»: the plain quantity may be today's stock.
      const plain = h.is(...QUANTITY) && t.priced && !t.columns[at].has(...AMOUNT);
      return plain ? WEAK : strong(kind, { column: t.headers[at] });
    }
  }
  const party = h.has(...SUPPLIER, 'cliente', 'tercero', 'nit', 'cedula', 'razon social', 'documento', 'identificacion');
  if (!party || h.has('saldo', 'salario', 'sueldo')) return null;
  const paid = pastFigure(t, PAID, rows);
  if (paid >= 0) return strong('payments_history', { column: t.headers[paid] });
  return h.has('abono', 'abonos') && h.is(...RECORD_DATE) && !h.has(...DEBIT)
    ? strong('payments_history', causeOf(t, (x) => x.has('abono', 'abonos')))
    : null;
}

/** Every row says which movement it is: its type, its reason, its sign, or where it came from and went to. */
function movementTypeEvidence(t: TableFacts): HistoryEvidence | null {
  const { h, c } = t;
  const type = ['tipo de movimiento', 'tipo movimiento', 'movimiento de inventario', 'clase de movimiento'];
  const by = (cause: HistoryCause) => strong('inventory_movements', cause);
  if (h.has(...PRODUCT_REF, 'nombre') && h.has(...type)) return by(causeOf(t, (x) => x.has(...type)));
  if (!t.lines) return null;
  const typed = c.typeColumn === null ? {} : { column: t.headers[c.typeColumn] };
  if (c.inOut) return by(typed);
  if (c.opposite) return by(causeOf(t, (x) => x.has(...STOCK_QUANTITY)));
  if (h.has('origen') && h.has('destino')) return by(causeOf(t, (x) => x.has('origen')));
  const dated = h.is(...RECORD_DATE, ...MOVEMENT_DATE) || (h.dated() && t.product);
  if (!t.priced && h.only(MOVEMENT_HEADERS, ['fecha', 'f', 'ultimo', 'ultima'])) {
    return by(causeOf(t, (x) => x.only(MOVEMENT_HEADERS, ['fecha', 'f', 'ultimo', 'ultima'])));
  }
  if ((c.traded && !t.priced) || (c.named && dated) || (c.namedByKind && !t.priced)) return by(typed);
  // Without rows to look at, a dated «Tipo» is the one of the movement.
  return !c.read && dated && h.is(...MOVEMENT_KIND_HEADERS) ? by(causeOf(t, (x) => x.is(...MOVEMENT_KIND_HEADERS))) : null;
}

/** What came in next to what went out, or the stock before next to the one after. */
function twoWaysEvidence(t: TableFacts): HistoryEvidence | 'catalog' | null {
  const { h } = t;
  if (!h.has(...PRODUCT_REF, 'nombre')) return null;
  const ways = TWO_WAYS.find(([first, second]) => h.only(first, NOT_A_WAY) && h.only(second, NOT_A_WAY));
  const stock = [...STOCK_QUANTITY, 'inventario'];
  const change = h.both(stock, BEFORE_WORDS) && h.both(stock, AFTER_WORDS);
  if (!ways && !change) return null;
  if (h.has('nombre', 'producto', 'articulo', 'descripcion', 'item')) {
    // A priced catalog that also tells how much came in and out.
    if (t.priced) return t.currentStock ? 'catalog' : WEAK;
    if (ways && t.cost && t.currentStock) return WEAK;
  }
  if (ways) return strong('inventory_movements', causeOf(t, (x) => x.only(ways[0], NOT_A_WAY)));
  // «Stock inicial» and «Stock actual» alone may be two facts of a product.
  const moved = h.dated() || h.is(...MOVED_HEADERS) || h.only(STOCK_QUANTITY, [...BEFORE_WORDS, ...AFTER_WORDS, 'minimo', 'maximo', 'reservado']);
  return moved || h.both(stock, ['anterior', 'previo', 'previa', 'antes'])
    ? strong('inventory_movements', causeOf(t, (x) => x.both(stock, BEFORE_WORDS)))
    : WEAK;
}

/** Every row carries the number of its document, and no price or cost of a list. */
function documentEvidence(t: TableFacts): HistoryEvidence | null {
  const { h, c } = t;
  if (h.has(...OTHER_RECORD, ...DEBIT)) return null;
  const amount = h.has(...AMOUNT, ...TOTALS, 'pagado', 'abono');
  const supplier = h.has(...SUPPLIER);
  if (t.lines) {
    if (t.priced || t.cost || h.has(...ORDER)) return null;
    // Next to a customer, «Documento» is who they are.
    const names = h.has('cliente') ? DOCUMENT_HEADERS.filter((name) => !name.endsWith('documento')) : DOCUMENT_HEADERS;
    const numbered = [...names, ...PURCHASE_DOCUMENT];
    const column = h.is(...numbered) ? causeOf(t, (x) => x.is(...numbered)) : c.documentColumn !== null ? { column: t.headers[c.documentColumn] } : null;
    if (!column || (!t.product && !h.has('codigo'))) return null;
    const kind = supplier || h.has(...PURCHASE_DOCUMENT) ? 'purchases_history' : h.has('cliente', ...TOTALS) ? 'historical_sales' : 'inventory_movements';
    return strong(kind, column);
  }
  if (!amount || h.has(...UNPAID)) return null;
  const receipt = ['recibo', 'recibo de caja', 'comprobante de egreso', 'comprobante egreso', 'no de egreso', 'no egreso', 'egreso'];
  if (h.has(...receipt) && (h.has(...DATE) || h.has('cliente', 'tercero', ...SUPPLIER)) && !h.has(...QUANTITY)) {
    return strong('payments_history', causeOf(t, (x) => x.has(...receipt)));
  }
  const dated = h.has(...DATE);
  if (h.has(...PURCHASE_DOCUMENT) && (dated || h.has(...SUPPLIER, 'nit')) && !t.priced) {
    return strong('purchases_history', causeOf(t, (x) => x.has(...PURCHASE_DOCUMENT)));
  }
  const total = h.is(...RECORD_TOTAL, ...RECORD_AMOUNT);
  if (supplier && h.has(...INVOICE) && total && !t.priced) return strong('purchases_history', causeOf(t, (x) => x.has(...INVOICE)));
  // With a date AND an invoice of a customer it may be a receivable: the later levels tell.
  if (h.has('cliente') && h.is(...INVOICE_NUMBER) && !dated && total) return strong('historical_sales', causeOf(t, (x) => x.is(...INVOICE_NUMBER)));
  const voucher = ['comprobante', 'no comprobante', 'no de comprobante'];
  if (h.is(...voucher) && dated && total && h.has(...SUPPLIER, 'cliente', 'tercero', 'nit', 'razon social')) {
    // «NIT, Razón social» does not say if it was sold or bought: the notice does not guess.
    return strong(supplier ? 'purchases_history' : h.has('cliente') ? 'historical_sales' : 'other', causeOf(t, (x) => x.is(...voucher)));
  }
  return null;
}

/** Signs that a list may be records of the past, but that a good list has too. */
function hasWeakSigns(t: TableFacts): boolean {
  const { h, c } = t;
  const recorded = h.is(...RECORD_DATE);
  const catalog = t.priced || t.cost;
  if (h.is(...ONE_WAY_HEADERS) && h.has(...PRODUCT_REF, 'nombre') && !(catalog && (t.currentStock || !t.lines))) return true;
  if (t.lines) {
    // The same product again: with a price it is still not one product per row.
    if (c.repeatsOften || c.repeatsOnOtherDates) return true;
    if (!catalog && ((c.spread && h.has(...QUANTITY)) || (h.dated() && (c.negative || c.repeatsInPlace)))) return true;
    if (!catalog && (h.has(...USER_HEADERS) || c.documentReference)) return true;
    if (h.has('cliente')) return true;
    if (h.has(...SUPPLIER) && recorded && !(t.priced && t.cost)) return true;
    if (!t.priced && h.has(...QUANTITY) && h.has(...BALANCE)) return true;
    if (h.has(...ORDER)) return false;
    if ((recorded && h.has(...TOTALS)) || h.is(...DOCUMENT_HEADERS) || c.documentColumn !== null) return true;
    return !t.priced && h.dated() && (h.has(...MOVEMENT_WORDS) || h.is(...MOVEMENT_KIND_HEADERS));
  }
  // Whom and how much: what was sold, bought or paid, unless it is an invoice, a debt or an expense.
  if (h.has(...QUANTITY, ...UNPAID, ...OTHER_RECORD, ...DEBIT, ...INVOICE) || !h.is(...RECORD_TOTAL, ...RECORD_AMOUNT)) return false;
  const party = h.has('cliente', ...SUPPLIER);
  const somebody = party || h.has('tercero', 'nit', 'cedula', 'razon social') || (h.has('documento') && h.has('nombre'));
  // A quote, a payroll or an expense has its own shape.
  const shape = headerSignature(t.headers);
  if (shape && shape.kind !== 'historical_sales') return false;
  return recorded ? somebody && !t.product : party && !h.has(...PRODUCT_REF, 'nombre', 'descripcion', 'marca');
}

/**
 * The one reading of a table as history (§18.3), for the cascade, the changes
 * by hand and `confirm`. `rows` is a sample, with its cells in the order of
 * `headers`; `sheetName`, the sheet or the text file ({@link tableNameOf}).
 */
export function historyEvidence(
  headers: readonly string[],
  sheetName?: string,
  rows: readonly (readonly string[])[] = [],
  reading: HistoryReading = {},
): HistoryEvidence | null {
  const t = tableFacts(headers, rows);
  if (isAccounting(t.h)) return null;
  const sheet = headerKey(sheetName ?? '');
  const recorded = recordedEvidence(t, sheet, sheetName, rows);
  if (reading.archive === false) return recorded;
  const archive = archiveEvidence(t, sheet, sheetName, rows, reading);
  if (recorded?.level !== 'strong') return archive ?? recorded;
  // A sale with its quote, or a kardex of vehicles, is still a sale and a kardex.
  if (archive?.level !== 'strong' || archive.kind !== SETTLED_PAYROLL.kind || !isHistoryRecord(recorded)) return recorded;
  return { ...archive, cause: recorded.cause, locked: true };
}

/** What already happened: sales, purchases, payments, movements of stock and the closed list of {@link HISTORY_SIGNATURES}. */
function recordedEvidence(
  t: TableFacts,
  sheet: string,
  sheetName: string | undefined,
  rows: readonly (readonly string[])[],
): HistoryEvidence | null {
  const { h, c } = t;
  const bySheet: HistoryCause = { sheet: sheetName };
  if (/\b(kardex|movimientos? de inventario)\b/.test(sheet)) return strong('inventory_movements', bySheet);
  if (h.has('kardex')) return strong('inventory_movements', causeOf(t, (x) => x.has('kardex')));
  const list = LIST_SHEET_NAME.test(sheet);
  /** On a sheet called as a list, the same evidence only asks. */
  const unlessList = (evidence: HistoryEvidence): HistoryEvidence => (list ? WEAK : evidence);

  if (h.has('cufe') && !h.has(...UNPAID)) return strong(h.has(...SUPPLIER) ? 'purchases_history' : 'historical_sales', causeOf(t, (x) => x.has('cufe')));
  if (isInvoiceLines(h)) return unlessList(strong('historical_sales', causeOf(t, (x) => x.has(...INVOICE))));
  const other = HISTORY_SIGNATURES.find((sig) => sig.test(h));
  if (other) return strong(other.kind);

  const named = sheetHistory(t, sheet);
  /** «Ventas» tells better than its columns which history it is, unless they say entrada / salida. */
  const settle = (evidence: HistoryEvidence): HistoryEvidence =>
    evidence.level === 'strong' && named && !c.inOut ? { ...evidence, kind: named } : evidence;
  // The participle and the type of movement win even over a sheet called «Productos».
  const said = participleEvidence(t, rows) ?? movementTypeEvidence(t);
  if (said?.level === 'strong') return settle(said);
  if (named) return strong(named, bySheet);
  // A priced list on a sheet called «Movimientos» needs something else that says so.
  if (/\b(movimientos?|entradas y salidas)\b/.test(sheet) && t.lines && (!t.priced || h.dated())) return unlessList(strong('inventory_movements', bySheet));
  const ways = twoWaysEvidence(t);
  if (ways && ways !== 'catalog') return ways.level === 'strong' ? unlessList(ways) : ways;
  const document = documentEvidence(t);
  if (document) return unlessList(document);
  return said ?? (hasWeakSigns(t) ? WEAK : null);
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
 * An invoice number with its date, its total and its lines (quantity +
 * product). A customer list («Última factura», «Fecha de registro», «Total
 * compras») or an AR export («Cliente, No. factura, Fecha, Total») has the
 * same three words without lines, and supplier or receivable words are other
 * documents: none of them is decided here.
 */
function isInvoiceLines(h: HeaderSet): boolean {
  return (
    !h.has('proveedor', 'supplier', 'saldo', 'vencimiento', 'pendiente', 'por cobrar') &&
    h.has('factura', 'no factura', 'factura de venta', 'prefijo') &&
    h.has('total', 'valor total', 'subtotal', 'iva', 'total factura') &&
    h.has(...DATE) &&
    h.has(...QUANTITY) &&
    h.has(...PRODUCT_REF)
  );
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

/** The header that makes a table a list of invoices. */
export function invoiceColumn(headers: readonly string[]): string | undefined {
  return headers.find((header) => new HeaderSet([header]).has('cufe', 'factura', 'comprobante', 'prefijo'));
}

/** «No. factura · Fecha · Total», each one whole: a list of invoices, also with the data of their customers. */
export function isInvoiceList(headers: readonly string[]): boolean {
  const h = new HeaderSet(headers);
  return h.is(...INVOICE, 'numero de factura', 'no de factura') && h.is(...RECORD_DATE) && h.is(...TOTALS);
}

/** Header shape of a deferred or unsupported kind, or `null`. `warehouses`: as in {@link HistoryReading}. */
export function headerSignature(headers: readonly string[], { warehouses }: Pick<HistoryReading, 'warehouses'> = {}): SignatureKind | null {
  const set = new HeaderSet(headers);
  for (const sig of HEADER_SIGNATURES) {
    if (!(warehouses && sig.kind === WAREHOUSES) && sig.test(set)) {
      return { outcome: sig.outcome, kind: sig.kind, via: 'headers' } as SignatureKind;
    }
  }
  return null;
}

/** A header that names a warehouse. */
const WAREHOUSE_HEADER = ['bodega', 'bodegas', 'almacen', 'almacenes', 'sede', 'sucursal', 'warehouse'];

/** What a list of customers, suppliers or employees says and one of warehouses does not: a phone or a person in charge is of both. */
const SOMEBODY = [...EMAIL, ...SUPPLIER, 'apellido', 'apellidos', 'cliente', 'clientes', ...STAFF, ...STAFF_DATA];

/** Some header is of a person or a company, not of a warehouse. */
export const isAboutSomebody = (headers: readonly string[]): boolean => new HeaderSet(headers).has(...SOMEBODY, ...ID_DOCUMENT);

/** The sheet is called «Bodegas», «Sedes»… */
export const isWarehouseSheet = (sheetName: string): boolean =>
  ARCHIVE_SIGNATURES.find((sig) => sig.kind === WAREHOUSES)!.sheet!.test(headerKey(sheetName));

/**
 * How sure a table is about being the list of warehouses (u6-07), by the same
 * signatures that keep it in the archive while that module is off: `says`, it
 * is the list; `may`, some column names one, and only a module that explains
 * every column is that list (where each product is kept is not); `null`,
 * nothing names one, or it is a list of people with the warehouse of each one.
 */
export function warehouseList(headers: readonly string[], sheetName?: string): 'says' | 'may' | null {
  if (isAboutSomebody(headers)) return null;
  const h = new HeaderSet(headers);
  const sheet = headerKey(sheetName ?? '');
  const own = ARCHIVE_SIGNATURES.find((sig) => sig.kind === WAREHOUSES)!;
  const says =
    own.headers!(h) ||
    (own.sheet!.test(sheet) && own.named!(h)) ||
    HEADER_SIGNATURES.some((sig) => sig.kind === WAREHOUSES && sig.test(h));
  // «Bodega, Dirección, Teléfono»: a warehouse has a phone, not the code of a product.
  if (says && !LIST_SHEET_NAME.test(sheet) && !identifiesProduct(h) && !isPriced(h) && !h.has(...PRODUCT_ONLY)) return 'says';
  return h.has(...WAREHOUSE_HEADER) || own.sheet!.test(sheet) ? 'may' : null;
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

/** What the signatures call a payroll already settled. */
export const SETTLED_PAYROLL = { kind: 'payroll_history' } as const satisfies { kind: ImportUnsupportedKind };

/** Words only the headers of a list of employees have. */
const EMPLOYEE_HEADER =
  /\b(salario|sueldo|salary|eps|arl|afp|cesantias|fondo (de )?pension(es)?|caja (de )?compensacion)\b/;
/** Names of the salary and the pension that are loose words inside a longer header («Precio básico»). */
const EMPLOYEE_HEADERS: ReadonlySet<string> = new Set(
  (['base_salary', 'pension_fund'] as const).flatMap((field) =>
    BULK_ENTITY_PROFILES.employees.synonyms[field].map((name) => headerKey(name)),
  ),
);

export const isEmployeeHeader = (header: string): boolean => {
  const key = headerKey(header);
  return EMPLOYEE_HEADERS.has(key) || EMPLOYEE_HEADER.test(key);
};

/** Signs of a list of employees that alone may be of anything; two of them are not. */
const STAFF_SIGNS: readonly (readonly string[])[] = [
  ['empleado', 'empleados', 'trabajador', 'trabajadores', 'colaborador', 'employee', 'funcionario', 'funcionarios', 'funcionaria'],
  ['cargo', 'puesto', 'position', 'job title'],
  ['fecha de ingreso', 'fecha ingreso', 'fecha de contratacion', 'hire date'],
  ['tipo de contrato', 'tipo contrato', 'contract type'],
];

/**
 * `import_tables.is_payroll`: the headers of a table nobody classifies are of
 * employees or payroll. Nobody sees a hidden sheet, so it also takes a list
 * of employees without salaries.
 */
export function hasPayrollHeaders(headers: readonly string[]): boolean {
  const set = new HeaderSet(headers);
  return (
    headerSignature(headers)?.kind === SETTLED_PAYROLL.kind ||
    mayHoldStaffAdvances(headers) ||
    headers.some(isEmployeeHeader) ||
    STAFF_SIGNS.filter((names) => set.has(...names)).length >= 2
  );
}

/** A sheet called like this says what the people of the store are paid. */
const PAY_SHEET = ['nomina', 'nominas', 'payroll', 'salario', 'salarios', 'sueldo', 'sueldos'];
/**
 * «Nómina marzo»: «Cédula | Nombre | Valor pagado» reads as any list of
 * payments, and only the name of its sheet or its title says of whom.
 */
export const namesPayroll = (names: readonly string[]): boolean => names.some((name) => new HeaderSet([name]).has(...PAY_SHEET));

/** A sheet called like this is of the people who work in the store. */
const STAFF_SHEET = [
  ...PAY_SHEET, 'personal', 'staff',
  ...STAFF_SIGNS[0], 'empleada', 'empleadas', 'colaboradores', 'employees',
];
/** «CC», «C.C.» and «Doc.» too. Only read in hidden sheets: a visible list of customers has them as well. */
const PERSON_DOCUMENT = ['cedula', 'cc', 'c c', 'documento', 'doc', 'identificacion', 'document number', 'id number'];

/** How a person is named in a list. */
const PERSON_NAME = ['nombre', 'apellido'];
/**
 * Every word a column of a list of customers may be written with. Closed on
 * purpose, and the other way around it never is: a column nobody expects
 * («Oficio», «Horario», «Producto que vende») may be of an employee or of a
 * supplier, so it is a doubt and the person is asked.
 */
const CUSTOMER_COLUMN_WORDS: ReadonlySet<string> = new Set(
  [
    ...['nombre', 'apellido', 'primer', 'primero', 'segundo', 'completo', 'cliente', 'persona', 'dato', 'tipo'],
    ...['cedula', 'cc', 'documento', 'doc', 'identificacion', 'identidad', 'ciudadania', 'id', 'expedicion', 'lugar'],
    ...['telefono', 'tel', 'celular', 'cel', 'movil', 'fijo', 'whatsapp', 'correo', 'electronico', 'email', 'e', 'mail', 'indicativo'],
    ...['direccion', 'domicilio', 'residencia', 'casa', 'calle', 'barrio', 'ciudad', 'municipio', 'provincia', 'pais', 'localidad', 'complemento', 'dane', 'dir'],
    ...['fecha', 'nacimiento', 'nac', 'cumpleano', 'edad', 'sexo', 'genero', 'civil', 'registro', 'creacion', 'estado', 'activo'],
    ...['nota', 'observacion', 'comentario', 'principal', 'secundario', 'alterno', 'alternativo', 'adicional', 'otro', 'otra'],
    ...['habeas', 'data', 'acepta', 'autoriza', 'tratamiento', 'permiso', 'comunicacion', 'marketing'],
    ...['de', 'del', 'la', 'el', 'los', 'las', 'y', 'o', 'no', 'para', 'por'],
  ].map(stemsOf),
);
/** Words of a longer header that count next to the ones of the right only: «Teléfono de contacto», «Correo personal», «Código postal». */
const CUSTOMER_COLUMN_PAIRS: readonly (readonly [word: string, next: readonly string[]])[] = [
  ['contacto', LIST_CONTACT],
  ['personal', ['dato', ...LIST_CONTACT]],
  ['codigo', ['postal', 'municipio', 'dane']],
  ['postal', ['codigo']],
];

/** What is written freely in a column of a customer: who they are, how to reach them, when, or a note. */
const FREE_COLUMN_WORDS: ReadonlySet<string> = new Set(
  [
    ...['nombre', 'apellido', 'primer', 'segundo', 'cedula', 'cc', 'documento', 'doc', 'identificacion', 'identidad', 'ciudadania', 'id', 'expedicion'],
    ...['telefono', 'tel', 'celular', 'cel', 'movil', 'whatsapp', 'correo', 'email', 'mail'],
    ...['direccion', 'domicilio', 'residencia', 'casa', 'calle', 'barrio', 'ciudad', 'municipio', 'departamento', 'provincia', 'pais', 'localidad', 'complemento', 'dir'],
    ...['fecha', 'nacimiento', 'nac', 'cumpleano', 'nota', 'observacion', 'comentario'],
  ].map(stemsOf),
);
/**
 * What the other columns («Tipo», «Estado», «Registro», «Otro dato») may say
 * of a customer. Closed like the columns: «Proveedor», «Cajero», «Retirado»,
 * «Jurídica», «NIT» or a value nobody knows is a doubt.
 */
const CUSTOMER_VALUES: ReadonlySet<string> = new Set(
  [
    ...['cliente', 'cliente activo', 'cliente inactivo', 'cliente nuevo', 'cliente antiguo', 'cliente frecuente', 'cliente ocasional', 'cliente final', 'cliente vip', 'cliente particular'],
    ...['consumidor', 'consumidor final', 'comprador', 'particular', 'natural', 'persona', 'persona natural', 'fisica', 'persona fisica', 'n', 'pn'],
    ...['activo', 'activa', 'inactivo', 'inactiva', 'habilitado', 'habilitada', 'deshabilitado', 'deshabilitada', 'vigente', 'bloqueado', 'bloqueada'],
    ...['nuevo', 'nueva', 'antiguo', 'antigua', 'frecuente', 'ocasional', 'regular', 'vip', 'registrado', 'registrada'],
    ...['cc', 'ce', 'ti', 'rc', 'pa', 'pas', 'pep', 'ppt', 'pt', 'dni', 'nuip', 'cedula', 'cedula ciudadania', 'cedula de ciudadania', 'cedula extranjeria', 'cedula de extranjeria'],
    ...['tarjeta identidad', 'tarjeta de identidad', 'registro civil', 'pasaporte', 'permiso especial de permanencia', 'permiso por proteccion temporal'],
    ...['soltero', 'soltera', 'casado', 'casada', 'union libre', 'viudo', 'viuda', 'divorciado', 'divorciada', 'separado', 'separada'],
    ...['m', 'f', 'h', 'masculino', 'femenino', 'femenina', 'hombre', 'mujer', 'otro', 'otra', 'no binario'],
    ...['si', 's', 'no', 'x', 'true', 'false', 'verdadero', 'falso', 'acepta', 'no acepta', 'autoriza', 'no autoriza', 'autorizado', 'aceptado'],
    ...['casa', 'residencia', 'principal', 'secundario', 'secundaria', 'fijo', 'celular', 'movil', 'ninguno', 'ninguna', 'no aplica', 'na'],
  ].map(stemsOf),
);
/** Who a name or a note says the person is, when it is not a customer («Proveedor de quesos», «Cajera»). */
export const SAYS_OTHER: readonly string[] = [
  ...[...SUPPLIER, 'proveedora', 'distribuidor', 'distribuidora', 'contratista'],
  ...STAFF,
  ...STAFF_JOBS.filter((job) => job !== 'personal'),
  ...['operario', 'operaria', 'cocinero', 'cocinera', 'domiciliario', 'domiciliaria', 'mensajero', 'mensajera', 'barbero', 'estilista'],
];
/** The same in a note, where it is not the surname of anybody. */
export const NOTE_SAYS_OTHER: readonly string[] = [
  ...SAYS_OTHER,
  ...['barbera', 'mecanico', 'mecanica', 'bodeguero', 'bodeguera', 'secretaria', 'secretario', 'tecnico', 'tecnica', 'auxiliar', 'jefe', 'administrador', 'administradora', 'nos vende'],
];

const isNumber = (word: string): boolean => /^\d*$/.test(word);

/** «Código», «Cód.», «Código interno»: the number a program gave to each row. It does not say whose list it is. */
export const isPlainCode = (header: string): boolean => /^(codigo|cod|code)( interno)?$/.test(headerKey(header));
/** «15», «C-001», «CLI002». «PROV-1», «EMP-1» or letters nobody knows may be of somebody else. */
const isCustomerCode = (cell: string): boolean => /^(c|cl|cli|cliente)?[\s._-]*\d+$/i.test(cell);

/** All its words are of a customer; `table`, to tell the «Departamento» of an address from the one of a company. */
function isCustomerColumn(header: string, table: HeaderSet): boolean {
  if (isPlainCode(header)) return true;
  const column = new HeaderSet([header], stemsOf);
  return stemsOf(header).split(' ').every((word) => {
    if (isNumber(word) || CUSTOMER_COLUMN_WORDS.has(word)) return true;
    if (word === stemsOf('departamento')) return table.has('ciudad', 'municipio');
    return CUSTOMER_COLUMN_PAIRS.some(([own, next]) => word === stemsOf(own) && column.has(...next));
  });
}

/** Lists of people who are not the customers of the store. Only in plural: «Distribuidora El Socio» is the name of a business. */
const LISTS_OF_OTHERS: ReadonlySet<string> = new Set(
  [
    ...['operario', 'administrativo', 'administrador', 'auxiliar', 'ayudante', 'domiciliario', 'mensajero', 'cocinero', 'barbero', 'estilista', 'instructor', 'tecnico'],
    ...['socio', 'miembro', 'afiliado', 'contacto', 'turno', 'contratista', 'proveedora'],
    ...['distribuidor', 'fabricante', 'mayorista', 'transportador', 'productor', 'artesano', 'accionista', 'inversionista', 'arrendatario', 'inquilino'],
  ].map(stemsOf),
);
/** Names of a sheet or a title that do not say who is in the list: «Hoja2», «Base 2026», «Listado general», «Diciembre de 2026». */
const NEUTRAL_NAME_WORDS: ReadonlySet<string> = new Set(
  [
    ...['hoja', 'sheet', 'base', 'dato', 'data', 'tabla', 'lista', 'listado', 'relacion', 'todo', 'junto', 'general', 'completo', 'total', 'libro', 'archivo', 'copia', 'pagina', 'pag', 'csv', 'texto'],
    ...['nuevo', 'nueva', 'actual', 'actualizado', 'actualizada', 'final', 'version', 'reporte', 'informe', 'exportacion', 'export', 'informacion', 'registro', 'negocio'],
    ...['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre', 'ano', 'mes'],
    ...['de', 'del', 'la', 'el', 'los', 'las', 'y', 'a', 'en', 'mi', 'para', 'importar', 'vendix', 'no'],
    // Of something that is not a person: the columns already say that it is.
    // «Referencias» may be the ones somebody gave of a person.
    ...LISTED_GOODS.filter((word) => word !== 'referencia'), ...ON_HAND, ...PRICE,
  ].map(stemsOf),
);

/** «Granos Andinos S.A.S.», «Lácteos LTDA». */
const COMPANY_NAME = /\b(s\.?\s?a\.?\s?s|s\.?\s?a|ltda|limitada|e\.?\s?u|e\.?\s?s\.?\s?p|y c[ií]a|inc|llc|corp)\.?$/i;
/** A NIT of a company: nine digits that start with 8 or 9, with or without its check digit. */
const COMPANY_NIT = /^[89]\d{8}\d?$/;

/** «Datos personales» are of whoever they are; «Personal» is the staff. */
const withoutPersonalData = (text: string): string => headerKey(text).replace(/\b(datos?|informacion) personal(es)?\b/g, ' ');

/** It names the staff as such («Empleados Acme», «Nómina»), not only a job that may be in any name. */
export const namesStaff = (text: string): boolean =>
  new HeaderSet([withoutPersonalData(text)], stemsOf).has(...STAFF, ...STAFF_SHEET, 'equipo de trabajo', 'recurso humano', 'talento humano', 'rrhh');

/**
 * A table called «Empleados», «Socios» or «Distribuidores»: whoever is in it,
 * its name does not say they are customers, also when nothing else explains it
 * (a list without documents, that suppliers cannot take).
 */
export function isListOfOthers(text: string): boolean {
  const name = withoutPersonalData(text);
  if (namesStaff(text) || new HeaderSet([name], stemsOf).has(...STAFF_JOBS)) return true;
  return name.split(' ').some((word) => word.endsWith('s') && LISTS_OF_OTHERS.has(stemsOf(word)));
}

/**
 * The name does not say who is in the list. Any other one («Domiciliarios»,
 * «Cocina», «Aliados», also the one of the business) may be saying that they
 * are not customers.
 */
const isNeutralName = (name: string): boolean =>
  stemsOf(name).split(' ').every((word) => isNumber(word) || NEUTRAL_NAME_WORDS.has(word.replace(/\d+$/, '')));

/** «equipo.xlsx», «cuadrilla 2.xlsx»: people of the store, when the file is called only that. */
export const isCrewFile = (name: string): boolean => /^(mi )?(equipo|cuadrilla|aliados|cocina|prov)( \d+)*$/.test(headerKey(name));

/** The document of the table is the one of a person («Cédula», «Documento»), and no column is a NIT. */
export const hasPersonDocument = (headers: readonly string[]): boolean => {
  const set = new HeaderSet(headers, stemsOf);
  return isDocumentColumn(set) && !set.has('nit');
};

const isDocumentColumn = (set: HeaderSet): boolean => set.only(PERSON_DOCUMENT, ['tipo', 'type', 'nit', ...SUPPLIER]);

/** It names persons with their document: only then it matters whose its rows are. */
const isOfPersons = (h: HeaderSet): boolean => h.has(...PERSON_NAME) && isDocumentColumn(h);

/** The column says which kind of person each one is («Tipo», «Estado»): only a closed list of values is of a customer. */
const isKindColumn = (header: string): boolean => {
  const words = stemsOf(header).split(' ');
  return words.includes('tipo') || !words.some((word) => FREE_COLUMN_WORDS.has(word));
};
/** A value, a figure or a date that a customer may have there. */
const isCustomerValue = (cell: string): boolean => /^[\d\s.,:/+()-]*( años?)?$/i.test(cell) || CUSTOMER_VALUES.has(stemsOf(cell));

/** «Barbero» is also a surname: in a name it is a job only where {@link BARBER_FIRST} says so. */
const nameSaysOther = namesAnyOf(SAYS_OTHER.filter((word) => word !== 'barbero'));
const noteSaysOther = namesAnyOf(NOTE_SAYS_OTHER);
/** «Barbero Carlos», «Carlos (barbero)», «Carlos - Barbero»; not «Carlos Barbero». */
const BARBER_FIRST = /(^|[-–—(,/:|]\s*)barberos?\b/i;
/** «Lucia Sa»: a surname. A company writes it «SA» or «S.A.». */
const SURNAME_SA = /\p{Ll}\s+Sa$/u;
/** «El vendedor lo recomendó», «Atendida por la vendedora»: what somebody did for the customer, not who the customer is. */
const DONE_BY_OTHER =
  /\b(recomendad|referid|atendid|enviad|traid)[oa] por (el |la |un |una )?\S+|\b(el |la |un |una )?\S+ (nos )?(lo|la) (recomendo|refirio|atendio|atiende|envio|trajo)\b/g;

/**
 * Whether a row of the table is, or may be, of somebody who is not a customer:
 * a company, by its NIT or its name; what a column like «Tipo» says of it; or
 * a supplier or an employee named in its name or its notes.
 */
function otherIn(headers: readonly string[]): (cells: readonly string[]) => boolean {
  const checks = headers.map((header): ((cell: string) => boolean) => {
    if (isPlainCode(header)) return (cell) => !isCustomerCode(cell);
    if (isKindColumn(header)) return (cell) => !isCustomerValue(cell);
    const column = new HeaderSet([header], stemsOf);
    if (isDocumentColumn(column)) return (cell) => /nit/i.test(cell) || COMPANY_NIT.test(cell.replace(/[\s.-]/g, ''));
    if (column.has(...PERSON_NAME)) {
      const surnames = column.has('apellido');
      return (cell) => (COMPANY_NAME.test(cell) && !SURNAME_SA.test(cell)) || nameSaysOther(cell) || (!surnames && BARBER_FIRST.test(cell));
    }
    return column.has('nota', 'observacion', 'comentario') ? (cell) => cell.split(/[,.;]/).some((said) => noteSaysOther(headerKey(said).replace(DONE_BY_OTHER, ' '))) : () => false;
  });
  return (cells) => cells.some((raw, i) => {
    const cell = (raw ?? '').trim();
    return cell !== '' && !!checks[i]?.(cell);
  });
}

/** «Ventas y Servicios del Caribe SAS»: the name of a business, whatever its words are. */
export const isBusinessName = (name: string): boolean => COMPANY_NAME.test(name.trim());

/**
 * All the name says is who is in the list («LISTADO DE PROVEEDORES 2026»). One
 * more word («Clientes Felices», «Taller Los Socios») makes it a name of its own.
 */
export function onlyNamesPeople(name: string): boolean {
  const words = stemsOf(withoutPlaces(name)).split(' ').filter((word) => !isNumber(word));
  const who = new Set([...LISTED_PARTIES, ...STAFF, ...STAFF_JOBS, ...STAFF_SHEET].map(stemsOf));
  const names = words.filter((word) => who.has(word) || LISTS_OF_OTHERS.has(word));
  return names.length > 0 && words.every((word) => names.includes(word) || isNeutralName(word)) && !namesGoods(name);
}

/** Where or when, in the name of a list: «Clientes de Bogotá», «Citas sede norte», «Clientes al 31 de diciembre». */
const PLACE_WORDS: ReadonlySet<string> = new Set(
  [
    ...['sede', 'sucursal', 'zona', 'norte', 'sur', 'oriente', 'occidente', 'centro', 'colombia', 'al'],
    ...['bogota', 'medellin', 'cali', 'barranquilla', 'cartagena', 'bucaramanga', 'cucuta', 'pereira', 'manizales', 'armenia', 'ibague', 'neiva'],
    ...['villavicencio', 'pasto', 'popayan', 'monteria', 'valledupar', 'sincelejo', 'riohacha', 'tunja', 'yopal', 'florencia', 'quibdo', 'soacha', 'envigado', 'itagui', 'palmira'],
  ].map(stemsOf),
);
const withoutLongPlaces = (key: string): string => key.replace(/\b(santa marta|san andres)\b/g, 'colombia');
/** The word does not change which list it is. */
const isLoose = (word: string): boolean => isNumber(word) || isNeutralName(word) || PLACE_WORDS.has(stemsOf(word));

/** What the name of a list of records may add: how they are, whose they are, and the words that only go with them. */
const RECORD_QUALIFIERS: ReadonlySet<string> = new Set(
  [
    ...['pendiente', 'activo', 'activa', 'vigente', 'vencido', 'vencida', 'abierto', 'abierta', 'cerrado', 'cerrada', 'terminado', 'terminada', 'finalizado', 'finalizada'],
    ...['confirmado', 'confirmada', 'cancelado', 'cancelada', 'anulado', 'anulada', 'entregado', 'entregada', 'atendido', 'atendida', 'enviado', 'enviada', 'aprobado', 'aprobada'],
    ...['anterior', 'pasado', 'pasada', 'historico', 'historica', 'historial', 'proximo', 'proxima', 'futuro', 'futura', 'semana', 'dia', 'hoy'],
    ...['semanal', 'mensual', 'diario', 'diaria', 'habitacion', 'mesa', 'medica', 'cliente', 'plan', 'descuento'],
    ...['programado', 'programada', 'agendado', 'agendada', 'realizado', 'realizada', 'por', 'atender', 'vencer', 'pagado', 'pagada', 'pagar', 'turno', 'mis', 'nuestro', 'nuestra', 'control'],
  ].map(stemsOf),
);

/**
 * A word that leaves the name of a list of records as it is. A place only as
 * where they are («Citas sede norte», «Reservas de Bogotá»): «Centro de
 * Citas», «Reservas del Sur» and «Separes La 14» may be businesses, and so may
 * «Reservas y Productos», which names two things.
 */
function fitsRecords(words: readonly string[], at: number): boolean {
  const word = words[at];
  const before = words[at - 1] ?? '';
  if (at === 0 && /^(el|la|los|las)$/.test(word)) return false;
  if (namesGoods(word) && (before === 'y' || words[at + 1] === 'y')) return false;
  if (/^(el|la)$/.test(before) && (isNumber(word) || word === 'mesa')) return false;
  if (!PLACE_WORDS.has(stemsOf(word))) return isLoose(word) || RECORD_QUALIFIERS.has(stemsOf(word));
  if (word === 'al') return /^\d/.test(words[at + 1] ?? '');
  const listed = words.slice(0, at).some((other) => !isLoose(other));
  return listed && (/^(sede|sucursal|zona)$/.test(word) || /^(de|en|sede|sucursal|zona)$/.test(before));
}

/**
 * A title IS the name of a list of records («CITAS», «Reservas de enero») when
 * every word of it is needed to say so, or says nothing else. `says`: whether a
 * text alone leads to the same kind. One word to spare («Spa Citas y Belleza»,
 * «Cotizaciones Rápidas») makes it a name of its own: the one of a business.
 */
export function onlyNamesRecords(title: string, says: (text: string) => boolean): boolean {
  if (isBusinessName(title)) return false;
  const words = withoutLongPlaces(headerKey(title.replace(/[&+]/g, ' y '))).split(' ').filter(Boolean);
  return words.every(
    (word, at) => fitsRecords(words, at) || says(word) || !says(words.filter((_word, i) => i !== at).join(' ')),
  );
}

/** «Equipo de trabajo», «RRHH»: the staff, in words that alone say something else. */
const STAFF_PHRASE = /\b(equipo de (trabajo|servicio|atencion|ventas)|recursos? humanos?|talento humano|rrhh)\b/g;
/** Words of the staff as a whole, which have no plural of their own. */
const COLLECTIVE: ReadonlySet<string> = new Set(['personal', 'staff', 'payroll', 'nomina']);
/** What a title may add to a list of persons and it is still only its name («CLIENTES ACTIVOS»). */
const LIST_QUALIFIERS: ReadonlySet<string> = new Set(['activo', 'inactivo', 'registrado', 'frecuente', 'vigente', 'vip'].map(stemsOf));
const PEOPLE_WORDS: ReadonlyMap<string, 'customers' | 'suppliers' | 'staff' | 'jobs' | 'others'> = new Map([
  ...[...LISTS_OF_OTHERS].map((word) => [word, 'others'] as const),
  ...STAFF_JOBS.map((word) => [stemsOf(word), 'jobs'] as const),
  ...[...STAFF, ...STAFF_SHEET].map((word) => [stemsOf(word), 'staff'] as const),
  ...['cliente', 'customer'].map((word) => [stemsOf(word), 'customers'] as const),
  ...['proveedor', 'supplier'].map((word) => [stemsOf(word), 'suppliers'] as const),
]);

/**
 * «Clientes de Bogotá», «CLIENTES - Sede Norte»: the name of a list of
 * customers without where or when they are. Only after that word, and only when
 * nobody else is named: «Centro de Clientes» and «Proveedores del Sur» may be
 * the name of the business, and it stays whole.
 */
function withoutPlaces(name: string): string {
  const at = name.search(/\b(clientes|contactos)\b/i);
  const others = headerKey(name).split(' ').some((word) => !/^contactos?$/.test(word) && (PEOPLE_WORDS.get(stemsOf(word)) ?? 'customers') !== 'customers');
  if (at < 0 || others) return name;
  const rest = name.slice(at).replace(/\b(santa marta|san andr[eé]s)\b/gi, ' ');
  return name.slice(0, at) + rest.replace(/[\p{L}\d]+/gu, (word) => (PLACE_WORDS.has(stemsOf(word)) ? ' ' : word));
}

/**
 * Whose list a title says the table is. `customers` / `suppliers`: it is the
 * name of that list and names nobody else. `doubt`: it names the staff, another
 * list of persons or two groups («Vendedores y sus clientes»), so it is not
 * only of customers; `both`: customers are one of them; `clear`: it opens with
 * them, not one word of a longer name. `null`: it says nothing of whose list it
 * is, whatever words it has: «Servicio al cliente», «Nota: no incluir
 * proveedores», «Proveedor: Granos Andinos», «Clientes Felices».
 */
export function peopleInTitle(title: string): { who: 'customers' | 'suppliers' } | { who: 'doubt'; both: boolean; clear: boolean } | null {
  const plain = (text: string) =>
    headerKey(text).replace(/\b(datos?|informacion) personal(es)?\b/g, 'datos').replace(STAFF_PHRASE, 'personal').split(' ').filter(Boolean);
  if (/^(notas?|observacion(es)?|aviso|importante)$/.test(plain(title)[0] ?? '')) return null;
  const kindOf = (word: string) => {
    const kind = PEOPLE_WORDS.get(stemsOf(word));
    return kind === 'others' && !word.endsWith('s') ? undefined : kind;
  };
  const isMany = (word: string) => word.endsWith('s') || COLLECTIVE.has(word);
  const says = (word: string) => !isNumber(word) && !isNeutralName(word) && !/^(mis?|nuestr[oa]s?|directorio)$/.test(word);
  const groups = new Set<string>();
  let whole = !namesGoods(title);
  let many = false;
  let listed = false;
  for (const part of withoutPlaces(title).split(/\s[-–—|·/]\s|[:(]/)) {
    const words = plain(part);
    const from = words.findIndex(says);
    if (from < 0) continue;
    // «Precios para distribuidores», «PRODUCTOS PROVEEDOR ACME»: of goods.
    if (namesGoods(words.slice(0, from).join(' '))) return null;
    const rest = words.slice(from);
    const end = rest.findIndex((word) => says(word) && !kindOf(word) && !/^(sus?|e|o|u)$/.test(word) && !LIST_QUALIFIERS.has(stemsOf(word)));
    const run = (end < 0 ? rest : rest.slice(0, end)).filter(kindOf);
    if (end >= 0 || run.length === 0) whole = false;
    // «Cajero: Juan», «Proveedor: Granos Andinos»: one of them, a fact of the report.
    if (end >= 0 && !run.some(isMany)) continue;
    listed ||= from > 0 && run.length > 0;
    many ||= run.some(isMany);
    for (const word of run) groups.add(kindOf(word)!);
  }
  // «Clientes mayoristas», «Contactos de clientes»: which customers, not somebody else.
  const party = groups.has('customers') || groups.has('suppliers');
  if (party && !/[,/&+]|\b(y|e|o|u|sus?|con)\b/i.test(title)) groups.delete('others');
  const both = groups.has('customers') && groups.size > 1;
  const staff = plain(title).some((word) => kindOf(word) === 'staff' && isMany(word));
  if (groups.size === 0) return staff && !isBusinessName(title) ? { who: 'doubt', both: false, clear: false } : null;
  if (groups.size === 1 && !staff) {
    if (groups.has('customers')) return many && (whole || namesCustomersOf(title)) ? { who: 'customers' } : null;
    if (groups.has('suppliers') && whole) return many ? { who: 'suppliers' } : null;
  }
  // «Proveedores Unidos SAS» is a business; «Empleados Acme SAS» or «Listado de proveedores de Acme SAS», its list.
  if (isBusinessName(title) && !groups.has('staff') && !listed) return null;
  return { who: 'doubt', both, clear: whole || (groups.has('staff') && !isBusinessName(title)) };
}

/** «CONTACTOS», «Clientes y contactos»: it names contacts and, at most, the customers, who are contacts too. */
export function onlyNamesContacts(name: string): boolean {
  const words = headerKey(withoutPlaces(name)).split(' ').filter((word) => !isNumber(word) && !isNeutralName(word) && !/^(mis?|nuestr[oa]s?|sus?|directorio)$/.test(word));
  return words.some((word) => /^contactos?$/.test(word)) && words.every((word) => /^(contactos?|clientes?)$/.test(word));
}

/** What a business calls itself by: after «Clientes» it opens the name of the business, not one of its own («Clientes Felices»). */
const BUSINESS_KINDS: ReadonlySet<string> = new Set(
  [
    ...['ferreteria', 'tienda', 'almacen', 'supermercado', 'minimercado', 'autoservicio', 'distribuidora', 'comercializadora', 'papeleria', 'drogueria', 'farmacia'],
    ...['panaderia', 'pasteleria', 'cafeteria', 'restaurante', 'bar', 'licorera', 'carniceria', 'fruver', 'miscelanea', 'boutique', 'variedades'],
    ...['peluqueria', 'barberia', 'spa', 'gimnasio', 'hotel', 'taller', 'clinica', 'veterinaria', 'optica', 'empresa', 'negocio', 'local', 'sede', 'sucursal'],
  ].map(stemsOf),
);

/** Where the words that say something start, when the first one is «clientes»; -1 when it is another. */
function opensWithCustomers(words: readonly string[]): number {
  const from = words.findIndex((word) => !isNumber(word) && !isNeutralName(word) && !/^(mis?|nuestr[oa]s?|directorio)$/.test(word));
  return /^(clientes|customers)$/.test(words[from] ?? '') ? from : -1;
}

/**
 * «CLIENTES FERRETERÍA EL PAISA», «Clientes - Ferretería El Paisa», «Clientes
 * de Cali»: the list of customers, and whose or from where they are.
 */
function namesCustomersOf(title: string): boolean {
  if (namesGoods(title)) return false;
  const [opening, ...rest] = title.split(/\s[-–—|·/]\s|[:(]/);
  const words = headerKey(opening).split(' ');
  const from = opensWithCustomers(words);
  if (from < 0) return false;
  const next = words[from + 1];
  if (next === undefined) return rest.length > 0;
  // «Clientes de crédito» may be what they owe: it is asked.
  return BUSINESS_KINDS.has(stemsOf(next)) || (/^(de|del)$/.test(next) && !/^(creditos?|cartera|fiados?)$/.test(words[from + 2] ?? '') && !isBusinessName(title));
}

/** «clientes_vendedor_ana», «clientes asesores»: a file of customers, whoever attends them. «Clientes y socios» is of two groups. */
export const isCustomersFile = (name: string): boolean =>
  opensWithCustomers(headerKey(name).split(' ')) >= 0 && !/[,&+]|\b(y|e|o|u)\b/i.test(name) && !namesStaff(name);

/**
 * «Ventas El Paisa», «Facturas y Papeles El Paisa»: the name of a business, not
 * what it sold. Only when nothing else is said: a date, a place («Ventas de la
 * sede») or a second record («Ventas y facturas El Paisa») is a doubt.
 * `isRecord`: the word names a kind of record.
 */
export function isTradeName(title: string, isRecord: (word: string) => boolean): boolean {
  const match = /^(ventas?|compras?|facturas?)( y (\S+))? (el|la|los|las) (.+)$/.exec(headerKey(title));
  if (!match) return false;
  const [, , , second, , own] = match;
  if (second && isRecord(second)) return false;
  return own.split(' ').every((word) => !/\d/.test(word) && !isNeutralName(word) && !WHEN_WORDS.has(word));
}
const WHEN_WORDS: ReadonlySet<string> = new Set([
  ...['lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'sabados', 'domingo', 'domingos', 'dia', 'dias', 'semana', 'semanas', 'quincena', 'trimestre', 'semestre'],
  ...['pasado', 'pasada', 'ultimo', 'ultima', 'ultimos', 'ultimas', 'anterior', 'primer', 'primera', 'segundo', 'segunda', 'manana', 'tarde', 'noche', 'temporada', 'fecha'],
]);

/** The name is of products, prices or stock («Lista de precios clientes mayoristas»). */
export const namesGoods = (name: string): boolean => new HeaderSet([name], stemsOf).has(...LISTED_GOODS, ...ON_HAND, ...PRICE);

/** A code, a cost or what there is: no past sale is written with them, a list of products is. */
export const hasOwnGoods = (headers: readonly string[]): boolean => {
  const h = new HeaderSet(headers, stemsOf);
  return h.has(...PRODUCT_CODE, ...ON_HAND, ...UNIT_COST) || h.only(COST, ['centro']);
};

/** A column of what the staff has («Cargo», «EPS»), which a customer never does. */
export const hasStaffColumn = (headers: readonly string[]): boolean => new HeaderSet(headers, stemsOf).has(...STAFF, ...STAFF_DATA);

/**
 * How a title that names a kind of record opens, past the words that say
 * nothing («Reporte de ventas de enero» → «ventas de enero»); `null` when it is
 * the name of a business or has nothing else.
 */
export function openingOf(title: string): string | null {
  if (isBusinessName(title)) return null;
  const words = headerKey(title).split(' ');
  const from = words.findIndex((word) => !isNumber(word) && !isNeutralName(word));
  return from < 0 ? null : (/^\S+( del? (la )?\S+| \S+)?/.exec(words.slice(from).join(' '))?.[0] ?? null);
}

/**
 * A list of persons with their document and how to reach them («Nombre,
 * Cédula, Celular»): customers, when all it says is of a customer (u5-54).
 * `names`: the sheet and the titles above the table. One column nobody
 * expects, one name that says something else or one row that is not of a
 * customer (`othersBeyond`: past the sample) is already a doubt, and in doubt
 * the person is asked.
 */
export function isCustomerList(
  headers: readonly string[],
  names: readonly string[],
  rows: readonly (readonly string[])[],
  othersBeyond = false,
): boolean {
  const h = new HeaderSet(headers, stemsOf);
  if (!isOfPersons(h) || !h.has(...LIST_CONTACT, 'direccion', 'domicilio')) return false;
  if (othersBeyond || !names.every(isNeutralName)) return false;
  // A column without a name and without data is only the width of the sheet.
  const blank = (header: string, i: number) => /^columna \d+$/.test(headerKey(header)) && rows.every((row) => !(row[i] ?? '').trim());
  // «#», «N°», «Ítem» with 1, 2, 3…: the number of the row.
  const counts = (header: string, i: number) =>
    /^(|n|no|nro|num|item|columna \d+)$/.test(headerKey(header)) && rows.length > 1 && rows.every((row, at) => /^\d+$/.test(row[i] ?? '') && Number(row[i]) === Number(rows[0][i]) + at);
  return headers.every((header, i) => isCustomerColumn(header, h) || blank(header, i) || counts(header, i)) && !rows.some(otherIn(headers));
}

/**
 * {@link hasPayrollHeaders} for a hidden sheet, which nobody sees: its name
 * counts too, and one sign is enough next to a person's document («Nombre |
 * Cédula | Cargo») or when no header was found (`rows` is then the text of the
 * first ones: «Empleado | 1 | 2 | 3»). In doubt the permission is asked for.
 */
export function hiddenSheetMayBePayroll(input: {
  headers: readonly string[];
  sheet?: string;
  rows?: readonly (readonly string[])[];
}): boolean {
  if (input.sheet && (new HeaderSet([input.sheet]).has(...STAFF_SHEET) || hasPayrollHeaders([input.sheet]))) return true;
  const signed = (texts: readonly string[], set = new HeaderSet(texts)) => STAFF_SIGNS.some((names) => set.has(...names));
  if (hasPayrollHeaders(input.headers)) return true;
  if (signed(input.headers) && new HeaderSet(input.headers).has(...PERSON_DOCUMENT)) return true;
  return (input.rows ?? []).some((texts) => hasPayrollHeaders(texts) || signed(texts));
}
