/**
 * Edición puntual de un borrador de orden de compra (la usa Vex).
 *
 * `PurchaseOrdersService.update()` REEMPLAZA todas las líneas con las que
 * recibe: sirve a un formulario que siempre reenvía la orden completa. Quien
 * pide «súbele el arroz a 50 y agrégale 10 aceites» solo nombra dos líneas, y
 * reemplazar borraría las demás. Aquí las líneas pedidas se casan con las que
 * ya existen; las que no se nombran no se tocan, y lo dudoso se aparta con su
 * razón para que el resto sí pueda aprobarse.
 */

/** Tope de líneas por aprobación (decisión de Rafael, 23-dic-2026). */
export const DRAFT_EDIT_MAX_LINES = 100;

export interface DraftLineInput {
  line_id?: number;
  product_id?: number;
  product_variant_id?: number;
  /** `0` quita la línea de la orden. */
  quantity?: number;
  /** Costo unitario sin impuestos y ANTES del descuento de la línea. */
  unit_price?: number;
  /** Sobre el costo antes de descuento. Sin nombrarlo se conserva el guardado. */
  discount_percentage?: number;
  /** Tarifa de IVA. Los demás impuestos de la línea se conservan. */
  tax_rate?: number;
  notes?: string;
}

export interface DraftEditInput {
  supplier_id?: number;
  location_id?: number;
  expected_date?: string;
  payment_terms?: string;
  notes?: string;
  items?: DraftLineInput[];
}

export interface DraftExistingLine {
  id: number;
  product_id: number;
  product_variant_id: number | null;
}

export interface DraftSkippedLine {
  /** Lo que se nombró: producto, variante o línea. */
  item: string;
  reason: string;
}

export interface DraftHeaderChange {
  field: string;
  label: string;
  from: string | null;
  to: string;
}

export interface DraftLineSnapshot {
  quantity: number;
  /** Costo unitario neto: sin impuestos y con el descuento ya restado. */
  unit_cost: number;
  /** Solo si la línea tiene descuento. */
  discount?: { list_cost: number; percentage: number };
  /** Impuestos legibles: «IVA 19 %», «IBUA $400/u». */
  taxes?: string[];
  /** Solo si la edición cambia la nota. */
  notes?: string | null;
}

/** Lo que ya hay pagado y cómo queda el estado de pago con el nuevo total. */
export interface DraftPaymentChange {
  paid: number;
  status_before: string;
  status_after: string;
}

export interface DraftLineChange {
  kind: 'add' | 'update' | 'remove';
  line_id: number | null;
  product_id: number;
  name: string;
  before: DraftLineSnapshot | null;
  after: DraftLineSnapshot | null;
}

export interface DraftEditPlan {
  order_number: string;
  status: string;
  supplier: string | null;
  header: DraftHeaderChange[];
  lines: DraftLineChange[];
  /** Lo que se apartó y por qué. No impide aplicar el resto. */
  skipped: DraftSkippedLine[];
  total_before: number;
  total_after: number;
  /** Descuento general de la orden: no cambia, solo se reparte de nuevo. */
  general_discount?: number;
  /** Presente cuando la orden ya tiene pagos o cambia su estado de pago. */
  payment?: DraftPaymentChange;
  warnings: string[];
  /** Impide aplicar cualquier cosa. */
  problem: string | null;
}

export type MatchedDraftLine<L extends DraftExistingLine> =
  | { kind: 'existing'; input: DraftLineInput; line: L }
  | { kind: 'new'; input: DraftLineInput & { product_id: number; quantity: number; unit_price: number } };

/** Lo que se lee de un impuesto, venga de la fila guardada o recién calculado. */
export interface DraftTaxRow {
  tax_type: string | null;
  calc_mode?: string | null;
  tax_rate?: unknown;
  fixed_amount_per_unit?: unknown;
  tax_amount?: unknown;
  /** Base sobre la que se calculó; con `base_mode` «net» es el neto de la línea. */
  taxable_amount?: unknown;
  base_mode?: string | null;
  is_inclusive?: boolean | null;
}

const isFixed = (tax: DraftTaxRow) => tax.calc_mode === 'fixed_per_unit';
const round4 = (n: number) => Math.round(n * 10000) / 10000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const numberFormat = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 });

export function describeTax(tax: DraftTaxRow, quantity: number): string {
  const type = tax.tax_type ?? 'iva';
  const name = type === 'inc' ? 'Impoconsumo' : type.toUpperCase();
  if (!isFixed(tax)) return `${name} ${numberFormat.format(Number(tax.tax_rate ?? 0))} %`;
  const perUnit =
    tax.fixed_amount_per_unit != null
      ? Number(tax.fixed_amount_per_unit)
      : quantity > 0
        ? Number(tax.tax_amount ?? 0) / quantity
        : 0;
  return `${name} $${numberFormat.format(perUnit)}/u`;
}

/**
 * Impuestos de una línea guardada. Las órdenes anteriores al multi-impuesto no
 * tienen filas hijas: su único impuesto vive en las columnas de la línea.
 */
export function savedLineTaxes(line: any): any[] {
  const rows: any[] = line.purchase_order_item_taxes ?? [];
  if (rows.length > 0 || !(Number(line.tax_rate ?? 0) > 0)) return rows;
  const type = ['iva', 'inc', 'icui', 'ibua'].includes(line.tax_type) ? line.tax_type : 'iva';
  return [
    {
      tax_type: type,
      calc_mode: 'percent',
      tax_rate: Number(line.tax_rate),
      tax_amount: line.tax_amount,
      is_inclusive: line.prices_include_tax === true,
    },
  ];
}

/** Lo que se lee en lugar del impuesto cuando nadie ha dicho si lo lleva. */
export const UNCONFIRMED_TAX = 'impuesto sin confirmar';

/**
 * Nadie ha dicho si la línea lleva impuesto. Solo `null` cuenta: `0` es «no
 * lleva», y así llega siempre desde la pantalla de compras.
 */
export function hasUnconfirmedTax(line: any): boolean {
  return line.tax_rate === null && !(line.purchase_order_item_taxes?.length > 0);
}

/**
 * Aplica la tarifa pedida SOLO al IVA y conserva los demás impuestos. Un
 * porcentaje suelto no dice de qué impuesto habla: si la línea tiene otro
 * impuesto porcentual, o ninguno que sea IVA, se aparta en vez de adivinar.
 */
export function retaxLine<T extends DraftTaxRow>(
  taxes: T[],
  rate: number,
  quantity: number,
): { ok: true; changed: boolean; taxes: Array<T | DraftTaxRow> } | { ok: false; reason: string } {
  const newIva: DraftTaxRow = { tax_type: 'iva', calc_mode: 'percent', tax_rate: rate };
  if (taxes.length === 0) {
    return rate === 0
      ? { ok: true, changed: false, taxes }
      : { ok: true, changed: true, taxes: [newIva] };
  }
  const percent = taxes.filter((t) => !isFixed(t));
  const target = percent.find((t) => t.tax_type === 'iva') ?? (percent.length === 1 ? percent[0] : undefined);
  if (target && Number(target.tax_rate ?? 0) === rate) {
    return { ok: true, changed: false, taxes };
  }
  if (target?.tax_type !== 'iva' || percent.length > 1) {
    return {
      ok: false,
      reason: `tiene ${taxes.map((t) => describeTax(t, quantity)).join(' + ')} y no es claro cuál impuesto cambiar: cámbialo en la orden`,
    };
  }
  return {
    ok: true,
    changed: true,
    // Nombre y tarifa del catálogo eran de la tarifa anterior: se regeneran.
    taxes: taxes.flatMap((t) =>
      t !== target
        ? [t]
        : rate === 0
          ? []
          : [{ ...t, tax_rate: rate, tax_rate_id: null, tax_name: null }],
    ),
  };
}

/**
 * Neto de toda la línea. `unit_price_net` está redondeado a 4 decimales y, por
 * muchas unidades, se corre centavos: el exacto quedó como base del impuesto.
 */
export function savedLineNetTotal(line: any): number {
  const quantity = Number(line.quantity_ordered ?? 0);
  const approx = Number(line.unit_price_net ?? line.unit_cost ?? 0) * quantity;
  const row = ((line.purchase_order_item_taxes ?? []) as DraftTaxRow[]).find(
    (t) => t.taxable_amount != null && (isFixed(t) || (t.base_mode ?? 'net') === 'net'),
  );
  const exact = Number(row?.taxable_amount ?? NaN);
  return Math.abs(exact - approx) <= roundingSlack(quantity)
    ? exact
    : Math.round(approx * 100) / 100;
}

/** Lo máximo que se corre una línea por guardar su unitario a 4 decimales. */
function roundingSlack(quantity: number): number {
  return quantity * 0.00005 + 0.01;
}

/** Centavos que la línea puede haber perdido al guardar su unitario redondeado. */
function maxLineResidue(line: any): number {
  return Math.floor(Number(line.quantity_ordered ?? 0) * 0.005 + 0.5 + 1e-9) / 100;
}

/**
 * Diferencia entre el neto con que se sumó la línea al total y el que se lee de
 * lo guardado; `null` si lo guardado no alcanza para saberla.
 */
function knownLineResidue(line: any): number | null {
  const saved = savedLineNetTotal(line);
  const quantity = Number(line.quantity_ordered ?? 0);
  const base = ((line.purchase_order_item_taxes ?? []) as DraftTaxRow[]).some(
    (t) => t.taxable_amount != null && Number(t.taxable_amount) === saved,
  );
  if (base || !(quantity > 0)) return 0;
  if (savedLineTaxes(line).some((t) => t.is_inclusive === true)) return null;
  // El costo se digitó en centavos: se rehace la línea y se comprueba que da el
  // mismo unitario guardado.
  const { net, list, discount_per_unit } = savedLinePricing(line);
  const exact = round2(round2(list) * quantity - discount_per_unit * quantity);
  return round4(exact / quantity) === round4(net) ? round2(exact - saved) : null;
}

/**
 * Centavos que el total de la orden trae y que sus líneas guardadas no muestran,
 * contando SOLO los de las líneas que no cambian: los de una línea quitada o
 * recalculada se van con ella.
 */
export function keptRounding(
  lines: any[],
  unchanged: (line: any) => boolean,
  rounding: number,
): number {
  const rows = lines.map((line) => ({
    kept: unchanged(line),
    known: knownLineResidue(line),
    max: maxLineResidue(line),
  }));
  const sum = (list: typeof rows, of: (r: (typeof rows)[number]) => number) =>
    list.reduce((s, r) => s + of(r), 0);
  // Más de lo que el redondeo explica: el total guardado no salió de estas líneas.
  if (Math.abs(rounding) > sum(rows, (r) => r.max) + 0.005) return 0;

  const known = rows.filter((r) => r.known !== null);
  const unknown = rows.filter((r) => r.known === null);
  const keptKnown = sum(known.filter((r) => r.kept), (r) => r.known as number);
  const rest = rounding - sum(known, (r) => r.known as number);
  // Lo que falta por explicar sale de las líneas dudosas, según su tamaño.
  const pool = sum(unknown, (r) => r.max) > 0 ? unknown : rows;
  const poolMax = sum(pool, (r) => r.max);
  const keptMax = sum(pool.filter((r) => r.kept), (r) => r.max);
  const share = poolMax > 0 ? (rest * keptMax) / poolMax : 0;
  return round2(keptKnown + Math.max(-keptMax, Math.min(keptMax, share)));
}

/**
 * La columna del porcentaje guarda 2 decimales, pero el descuento se calculó con
 * todos los que se escribieron. Devuelve el porcentaje más corto que redondea al
 * guardado y sí explica los pesos de la línea; `null` si ninguno lo hace.
 */
function finerPercentage(
  stored: number,
  estimate: number,
  explains: (percentage: number) => boolean,
): number | null {
  if (!(stored > 0) || !Number.isFinite(estimate)) return null;
  for (const decimals of [3, 4, 5, 6]) {
    const candidate = Number(estimate.toFixed(decimals));
    if (Math.abs(candidate - stored) <= 0.005 + 1e-9 && explains(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface SavedLinePricing {
  net: number;
  /** Costo unitario sin impuestos antes del descuento. */
  list: number;
  /** Descuento por unidad, sin impuestos. */
  discount_per_unit: number;
  /** Descuento de toda la línea, sin impuestos. */
  discount_total: number;
  /** Porcentaje si explica el descuento completo; si no, `null`. */
  exact_percentage: number | null;
  /** Porcentaje para mostrar. */
  percentage: number;
}

/**
 * Costo antes y después del descuento. `discount_amount` es de toda la línea y,
 * si el precio traía el impuesto incluido, también lo trae el descuento.
 */
export function savedLinePricing(line: any): SavedLinePricing {
  const quantity = Number(line.quantity_ordered ?? 0);
  const net = Number(line.unit_price_net ?? line.unit_cost ?? 0);
  const amount = Number(line.discount_amount ?? 0);
  if (!(amount > 0) || !(quantity > 0)) {
    return { net, list: net, discount_per_unit: 0, discount_total: 0, exact_percentage: null, percentage: 0 };
  }
  const inclusive = savedLineTaxes(line).filter((t) => t.is_inclusive === true && !isFixed(t));
  const ratio =
    net > 0
      ? inclusive.reduce((sum, t) => sum + Number(t.tax_amount ?? 0), 0) / (net * quantity)
      : inclusive.reduce((sum, t) => sum + Number(t.tax_rate ?? 0) / 100, 0);
  const perUnit = amount / quantity / (1 + ratio);
  const list = round4(net + perUnit);
  const stored = Number(line.discount_percentage ?? 0);
  // Tolerancia de un centavo por el redondeo del descuento y otro por el neto.
  const explains = (percentage: number) =>
    percentage > 0 &&
    Math.abs((list * percentage) / 100 - perUnit) * quantity <= 0.02 + quantity * 0.0001;
  const exact = explains(stored)
    ? stored
    : finerPercentage(stored, (perUnit / list) * 100, explains);
  return {
    net,
    list,
    discount_per_unit: perUnit,
    discount_total: round2(perUnit * quantity),
    exact_percentage: exact,
    percentage: exact ?? Math.round((perUnit / list) * 10000) / 100,
  };
}

/**
 * Precio unitario como se digitó: con los impuestos incluidos dentro y antes del
 * descuento. El neto guardado ya viene redondeado a centavos para la cantidad
 * vieja; multiplicarlo por otra cantidad corre el total.
 */
export function savedLineEntryPrice(line: any): number {
  const quantity = Number(line.quantity_ordered ?? 0);
  if (!(quantity > 0)) return Number(line.unit_price_net ?? line.unit_cost ?? 0);
  const total = savedLineTaxes(line)
    .filter((t) => t.is_inclusive === true)
    .reduce(
      (s, t) => s + Number(t.tax_amount ?? 0),
      savedLineNetTotal(line) + Number(line.discount_amount ?? 0),
    );
  // Lo normal es un precio en centavos: se usa si explica la línea guardada.
  const cents = round2(total / quantity);
  const exact = ((line.purchase_order_item_taxes ?? []) as DraftTaxRow[]).some(
    (t) => t.taxable_amount != null,
  );
  const slack = 0.005 + (exact ? 0 : quantity * 0.00005);
  return Math.abs(cents * quantity - total) <= slack + 1e-6 ? cents : total / quantity;
}

export interface SavedLineEntry {
  unit_price: number;
  /** Descuento propio: el porcentaje sigue a la cantidad; los pesos son de toda la línea. */
  discount: { discount_percentage?: number; discount_amount?: number };
  /** Parte del descuento general de la orden guardada dentro de la línea. */
  share: number;
}

/**
 * Separa el descuento propio de cada línea de su parte del descuento general:
 * `discount_amount` guarda la suma de los dos. La parte se rehace con el mismo
 * reparto de crear la orden; `null` si lo guardado no salió de ese reparto.
 */
export function splitGeneralDiscount(
  lines: any[],
  generalDiscount: number,
  prorate: (
    items: Array<{ unit_price: number; quantity: number }>,
    discount: number,
  ) => number[],
): Map<number, SavedLineEntry> | null {
  const items = lines.map((line) => ({
    unit_price: savedLineEntryPrice(line),
    quantity: Number(line.quantity_ordered ?? 0),
  }));
  const shares = prorate(items, generalDiscount);
  const entries = new Map<number, SavedLineEntry>();
  for (const [index, line] of lines.entries()) {
    const { unit_price, quantity } = items[index];
    const share = shares[index];
    const saved = Number(line.discount_amount ?? 0);
    const stored = Number(line.discount_percentage ?? 0);
    const gross = unit_price * quantity;
    // Misma operación que el kernel: otra redondea distinto los medios centavos.
    const byPercentage = (extra: number, percentage = stored) =>
      percentage > 0 &&
      Math.abs(round2(Math.min(gross * (percentage / 100) + extra, gross)) - saved) < 0.005;
    if (byPercentage(share)) {
      entries.set(line.id, { unit_price, discount: { discount_percentage: stored }, share });
      continue;
    }
    const own = round2(saved - share);
    // Un precio que no va en centavos solo permite rehacer la parte aproximada.
    const slack =
      share > 0 ? (round2(unit_price) === unit_price ? 0.005 : 0.02 + quantity * 0.0001) : 0;
    if (own < -slack || (share > 0 && byPercentage(0))) return null;
    // Entre los dos cubrieron la línea completa: lo que sobró no quedó guardado.
    if (share > 0 && own > slack && saved >= round2(gross)) return null;
    const finer = finerPercentage(stored, (own / gross) * 100, (p) => byPercentage(share, p));
    entries.set(line.id, {
      unit_price,
      discount:
        finer !== null
          ? { discount_percentage: finer }
          : own > slack
            ? { discount_amount: own }
            : {},
      share,
    });
  }
  return entries;
}

/** Línea guardada, con todo lo que define su costo. */
export function savedLineSnapshot(line: any): DraftLineSnapshot {
  const quantity = Number(line.quantity_ordered ?? 0);
  const pricing = savedLinePricing(line);
  return {
    quantity,
    unit_cost: pricing.net,
    ...(pricing.discount_per_unit > 0
      ? { discount: { list_cost: pricing.list, percentage: pricing.percentage } }
      : {}),
    taxes: hasUnconfirmedTax(line)
      ? [UNCONFIRMED_TAX]
      : savedLineTaxes(line).map((t) => describeTax(t, quantity)),
  };
}

/**
 * Costo y descuento con los que se recalcula una línea existente. Lo que no se
 * nombra se conserva. `shown` es la línea como se lee en la orden, con su parte
 * del descuento general; `pricing` solo trae el descuento propio.
 */
export function repriceLine(
  pricing: SavedLinePricing,
  input: Pick<DraftLineInput, 'unit_price' | 'discount_percentage'>,
  quantity: number,
  shown: SavedLinePricing = pricing,
):
  | { ok: true; changed: false }
  | {
      ok: true;
      changed: true;
      unit_price: number;
      discount_percentage: number;
      discount_amount?: number;
    }
  | { ok: false; reason: string } {
  const { discount_percentage: discount } = input;
  const price = input.unit_price === shown.list ? pricing.list : input.unit_price;
  const discounted = pricing.discount_per_unit > 0;
  if (
    shown !== pricing &&
    discount !== undefined &&
    discount !== pricing.exact_percentage &&
    (discount === shown.percentage || (discount === 0 && !discounted))
  ) {
    return {
      ok: false,
      reason: `su descuento de ${numberFormat.format(shown.percentage)} % incluye el descuento general de la orden: cámbialo en la orden`,
    };
  }
  const resendsNet =
    shown.discount_per_unit > 0 &&
    (price === pricing.net || price === shown.net) &&
    price !== pricing.list;
  if (resendsNet && discount !== undefined && discount > 0) {
    return {
      ok: false,
      reason: `$${numberFormat.format(price as number)} ya tiene descuento: indica solo el nuevo descuento, que se aplica sobre $${numberFormat.format(pricing.list)}`,
    };
  }
  const target =
    price === undefined || (resendsNet && discount === undefined) ? pricing.list : price;
  const discountChanged =
    discount !== undefined &&
    (discounted ? discount !== pricing.exact_percentage : discount > 0);
  if (target === pricing.list && !discountChanged) return { ok: true, changed: false };

  const percentage = discount ?? (discounted ? pricing.exact_percentage : 0);
  if (percentage !== null) {
    return { ok: true, changed: true, unit_price: target, discount_percentage: percentage };
  }
  // Descuento en pesos: es de toda la línea y no crece con la cantidad.
  if (pricing.discount_total > target * quantity + 0.005) {
    return { ok: false, reason: discountExceeds(pricing.discount_total) };
  }
  return {
    ok: true,
    changed: true,
    unit_price: target,
    discount_percentage: 0,
    discount_amount: pricing.discount_total,
  };
}

/** Razón para apartar una línea cuyo descuento en pesos ya no cabe en su valor. */
export function discountExceeds(amount: number): string {
  return `su descuento de $${numberFormat.format(amount)} supera el nuevo valor de la línea: indica también el descuento`;
}

function describeInput(input: DraftLineInput): string {
  if (input.line_id !== undefined) return `línea #${input.line_id}`;
  return input.product_variant_id !== undefined
    ? `producto #${input.product_id ?? '?'}, variante #${input.product_variant_id}`
    : `producto #${input.product_id ?? '?'}`;
}

/** Razón por la que los números pedidos no sirven, o `null`. */
function invalidNumbers(input: DraftLineInput): string | null {
  const { quantity, unit_price, discount_percentage, tax_rate } = input;
  if (quantity !== undefined && (!Number.isInteger(quantity) || quantity < 0)) {
    return 'la cantidad debe ser un número entero (0 para quitarla de la orden)';
  }
  if (unit_price !== undefined && (!Number.isFinite(unit_price) || unit_price < 0)) {
    return 'el costo unitario debe ser cero o mayor';
  }
  for (const [label, value] of [
    ['el descuento', discount_percentage],
    ['el impuesto', tax_rate],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 100)) {
      return `${label} debe ser un porcentaje entre 0 y 100`;
    }
  }
  return null;
}

/**
 * Casa cada línea pedida con la de la orden. Nunca adivina: si un producto
 * está en varias líneas, se aparta y pide el `line_id`.
 */
export function matchDraftLines<L extends DraftExistingLine>(
  inputs: DraftLineInput[],
  existing: L[],
): { matched: MatchedDraftLine<L>[]; skipped: DraftSkippedLine[] } {
  const matched: MatchedDraftLine<L>[] = [];
  const skipped: DraftSkippedLine[] = [];
  const taken = new Set<string>();

  for (const input of inputs) {
    const item = describeInput(input);
    const skip = (reason: string) => skipped.push({ item, reason });

    const invalid = invalidNumbers(input);
    if (invalid) {
      skip(invalid);
      continue;
    }

    let line: L | undefined;
    if (input.line_id !== undefined) {
      line = existing.find((l) => l.id === input.line_id);
      if (!line) {
        skip('esa línea no está en esta orden');
        continue;
      }
    } else {
      if (!Number.isInteger(input.product_id) || Number(input.product_id) <= 0) {
        skip('falta decir qué producto es');
        continue;
      }
      const candidates = existing.filter(
        (l) =>
          l.product_id === input.product_id &&
          (input.product_variant_id === undefined ||
            l.product_variant_id === input.product_variant_id),
      );
      if (candidates.length > 1) {
        skip(
          `está en ${candidates.length} líneas de la orden (${candidates.map((l) => `#${l.id}`).join(', ')}): indica cuál con line_id`,
        );
        continue;
      }
      line = candidates[0];
    }

    const key = line
      ? `line:${line.id}`
      : `new:${input.product_id}:${input.product_variant_id ?? ''}`;
    if (taken.has(key)) {
      skip('viene repetido en la lista; se tomó el primero');
      continue;
    }

    if (line) {
      taken.add(key);
      matched.push({ kind: 'existing', input, line });
      continue;
    }
    if (input.quantity === undefined) {
      skip('no está en la orden y falta la cantidad para agregarlo');
      continue;
    }
    if (input.quantity === 0) {
      skip('no está en la orden, así que no hay nada que quitar');
      continue;
    }
    if (input.unit_price === undefined) {
      skip('no está en la orden y falta el costo unitario para agregarlo');
      continue;
    }
    taken.add(key);
    matched.push({
      kind: 'new',
      input: {
        ...input,
        product_id: Number(input.product_id),
        quantity: input.quantity,
        unit_price: input.unit_price,
      },
    });
  }

  return { matched, skipped };
}
