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
import { BULK_ENTITY_PROFILES } from '../../../bulk-import/services/bulk-column-mapper.service';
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
const stemsOf = (value: string): string =>
  wordsOf(value).split(' ').map((word) => (word.length > 3 ? word.replace(/(es|s|e)$/, '') : word)).join(' ');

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
      !h.has('salario', 'sueldo', 'cargo') &&
      // A priced product with the commission it pays is a product.
      !(h.is(...PRICE, ...SALE_PRICE) && !h.has(...DATE, 'periodo', 'mes', 'factura')),
  },
];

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

/** The table says it is history: `other` is a voucher that does not tell if it was sold or bought. */
export function isHistoryRecord(evidence: HistoryEvidence | null): evidence is Extract<HistoryEvidence, { level: 'strong' }> {
  return evidence?.level === 'strong' && (evidence.kind === 'other' || isPastStock(evidence.kind));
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
  | { level: 'strong'; kind: ImportUnsupportedKind; cause: HistoryCause }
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
): HistoryEvidence | null {
  const t = tableFacts(headers, rows);
  const { h, c } = t;
  if (isAccounting(h)) return null;
  const sheet = headerKey(sheetName ?? '');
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
  ['empleado', 'empleados', 'trabajador', 'trabajadores', 'colaborador', 'employee'],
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
    headers.some(isEmployeeHeader) ||
    STAFF_SIGNS.filter((names) => set.has(...names)).length >= 2
  );
}

/** A sheet called like this is of the people who work in the store. */
const STAFF_SHEET = [
  'nomina', 'nominas', 'payroll', 'salario', 'salarios', 'sueldo', 'sueldos', 'personal', 'staff',
  ...STAFF_SIGNS[0], 'empleada', 'empleadas', 'colaboradores', 'employees',
];
/** «CC», «C.C.» and «Doc.» too. Only read in hidden sheets: a visible list of customers has them as well. */
const PERSON_DOCUMENT = ['cedula', 'cc', 'c c', 'documento', 'doc', 'identificacion', 'document number', 'id number'];

/** The people of a store: an employee, by any of its names. */
const STAFF = [
  ...['empleado', 'empleados', 'empleada', 'trabajador', 'trabajadores', 'colaborador', 'colaboradores', 'employee', 'employees'],
  ...['funcionario', 'funcionarios', 'funcionaria', 'funcionarias'],
];
/** What a list of employees has and one of customers never does. */
const STAFF_DATA = ['cargo', 'puesto', 'nomina', 'sueldo', 'salario', 'eps', 'arl', 'devengado', 'devengados'];
/** Jobs of the people of a store, besides {@link STAFF}. */
const STAFF_JOBS = [
  ...['vendedor', 'vendedores', 'vendedora', 'vendedoras', 'asesor', 'asesores', 'asesora', 'asesoras', 'mesero', 'meseros', 'mesera', 'meseras'],
  ...['cajero', 'cajeros', 'cajera', 'cajeras', 'conductor', 'conductores', 'conductora', 'conductoras', 'personal'],
];
/** A code only a product has. */
const PRODUCT_CODE = ['sku', 'plu', 'ean', 'ean13', 'ean 13', 'upc', 'gtin', 'isbn', 'barras', 'barcode'];
/** What there is of a product today. «Cantidad», «Saldo» or «Conteo» alone may be of anything. */
const ON_HAND = ['existencia', 'exist', 'stock', 'stk', 'inventario'];
/** What one of them costs; a cost alone may be of anything. */
const UNIT_COST = ['costo unitario', 'costo unit', 'cto unitario', 'cto unit', 'costo por unidad', 'costo und', 'unit cost'];
/** A way to reach somebody, also shortened. */
const LIST_CONTACT = ['telefono', 'celular', 'correo', 'email', 'tel', 'cel', 'movil', 'whatsapp', 'e mail', 'mail'];
/** What a list of products or people is called. */
const LISTED_GOODS = [...PRODUCT_ONLY, 'catalogo'];
const LISTED_PARTIES = ['cliente', 'proveedor', 'tercero', 'customer', 'supplier'];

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
const SAYS_OTHER = [
  ...[...SUPPLIER, 'proveedora', 'distribuidor', 'distribuidora', 'contratista'],
  ...STAFF,
  ...STAFF_JOBS.filter((job) => job !== 'personal'),
  ...['operario', 'operaria', 'cocinero', 'cocinera', 'domiciliario', 'domiciliaria', 'mensajero', 'mensajera', 'barbero', 'estilista'],
];
/** The same in a note, where it is not the surname of anybody. */
const NOTE_SAYS_OTHER = [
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

/** The column says which kind of person each one is («Tipo», «Estado»): only a closed list of values is of a customer. */
const isKindColumn = (header: string): boolean => {
  const words = stemsOf(header).split(' ');
  return words.includes('tipo') || !words.some((word) => FREE_COLUMN_WORDS.has(word));
};
/** A value, a figure or a date that a customer may have there. */
const isCustomerValue = (cell: string): boolean => /^[\d\s.,:/+()-]*( años?)?$/i.test(cell) || CUSTOMER_VALUES.has(stemsOf(cell));

/** Whether a text has one of the words. They are read once: this runs on every row of the file. */
const sayerOf = (words: readonly string[]): ((text: string) => boolean) => {
  const keys = [...new Set(words.map((word) => ` ${stemsOf(word)} `))];
  return (text) => {
    const read = ` ${stemsOf(text)} `;
    return keys.some((key) => read.includes(key));
  };
};
/** «Barbero» is also a surname: in a name it is a job only where {@link BARBER_FIRST} says so. */
const nameSaysOther = sayerOf(SAYS_OTHER.filter((word) => word !== 'barbero'));
const noteSaysOther = sayerOf(NOTE_SAYS_OTHER);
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
  const words = stemsOf(name).split(' ').filter((word) => !isNumber(word));
  const who = new Set([...LISTED_PARTIES, ...STAFF, ...STAFF_JOBS, ...STAFF_SHEET].map(stemsOf));
  const names = words.filter((word) => who.has(word) || LISTS_OF_OTHERS.has(word));
  return names.length > 0 && words.every((word) => names.includes(word) || isNeutralName(word)) && !namesGoods(name);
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
  for (const part of title.split(/\s[-–—|·/]\s|[:(]/)) {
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
  return BUSINESS_KINDS.has(stemsOf(next)) || (/^(de|del)$/.test(next) && !isBusinessName(title));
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
 * Cédula, Celular»): customers, when all it says is of a customer (QUI-1469).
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
  if (!h.has(...PERSON_NAME) || !isDocumentColumn(h) || !h.has(...LIST_CONTACT, 'direccion', 'domicilio')) return false;
  if (othersBeyond || !names.every(isNeutralName)) return false;
  // A column without a name and without data is only the width of the sheet.
  const blank = (header: string, i: number) => /^columna \d+$/.test(headerKey(header)) && rows.every((row) => !(row[i] ?? '').trim());
  // «#», «N°», «Ítem» with 1, 2, 3…: the number of the row.
  const counts = (header: string, i: number) =>
    /^(|n|no|nro|num|item|columna \d+)$/.test(headerKey(header)) && rows.length > 1 && rows.every((row, at) => /^\d+$/.test(row[i] ?? '') && Number(row[i]) === Number(rows[0][i]) + at);
  return headers.every((header, i) => isCustomerColumn(header, h) || blank(header, i) || counts(header, i)) && !rows.some(otherIn(headers));
}

/** The rows of a table past the sample, one by one as they are read: whether one is not of a customer ({@link isCustomerList}). */
export class RowsBeyondSample {
  private width = -1;
  private isOther: (cells: readonly string[]) => boolean = () => false;
  private seen = false;

  /** `headers` may grow: a column that was empty until this row. */
  add(headers: readonly { header: string }[], cells: readonly { raw: string }[]): void {
    if (this.seen) return;
    if (headers.length !== this.width) {
      this.width = headers.length;
      this.isOther = otherIn(headers.map((c) => c.header));
    }
    this.seen = this.isOther(cells.map((cell) => cell.raw));
  }

  /** Some of them is of a company, a supplier or an employee. */
  get others(): boolean {
    return this.seen;
  }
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
