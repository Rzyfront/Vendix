import { Decimal } from './decimal';
import {
  absorbInclusiveLine,
  dianAmount,
  dianLineExtension,
  dianLineGross,
  toDecimal,
  type DianNumericInput,
} from './dian-money';

/**
 * Nota parcial de Súper Admin sobre una línea con impuesto incluido (QUI-1496).
 *
 * La factura guarda lo FIRMADO: el precio ya sin impuesto. La nota se escribe
 * con el precio que se cobró, con el impuesto adentro, y el núcleo lo separa una
 * sola vez. Pantalla y servidor usan estas funciones para dar la misma cifra.
 */

const CENT = new Decimal('0.01');
/** `cbc:PriceAmount` admite hasta 6 decimales. */
const MAX_PRICE_DECIMALS = 6;

export interface InclusiveNoteTax {
  tax_type: string;
  /** FRACCIÓN: 0.19. */
  rate: number;
  is_inclusive: boolean;
}

/** Lo que dejaron las notas anteriores de una línea, impuesto incluido adentro. */
export interface InclusiveNoteClosing {
  quantity: number;
  amount: string;
}

/** Línea de la factura tal como se cobró, con el impuesto adentro. */
export interface InclusiveNoteSource {
  quantity: number;
  unit_price: number;
  discount_amount: number;
  /** Sólo cuando una nota por esa cantidad completa la línea. */
  closing: InclusiveNoteClosing | null;
}

export interface SignedInclusiveLine {
  quantity: number;
  line_total?: number;
  discount_amount?: number;
  taxes?: ReadonlyArray<{
    rate: number;
    tax_amount?: number;
    is_inclusive?: boolean;
  }>;
}

export function hasInclusiveTax(
  taxes: ReadonlyArray<{ rate: number; is_inclusive?: boolean }> | undefined,
): boolean {
  return (taxes ?? []).some((t) => t.is_inclusive === true && Number(t.rate) > 0);
}

/** Valor neto de la línea firmada con sus impuestos incluidos: lo que se cobró. */
export function signedInclusiveAmount(line: SignedInclusiveLine): Decimal {
  return (line.taxes ?? []).reduce<Decimal>(
    (sum, t) => (t.is_inclusive === true ? sum.plus(toDecimal(t.tax_amount)) : sum),
    toDecimal(line.line_total),
  );
}

/**
 * Precio y descuento capturados, a partir de lo firmado. Usa los menos decimales
 * con los que `cantidad × precio − descuento` da exactamente lo cobrado.
 */
export function capturedInclusiveLine(
  line: SignedInclusiveLine,
): Pick<InclusiveNoteSource, 'unit_price' | 'discount_amount'> | null {
  const quantity = toDecimal(line.quantity);
  const amount = signedInclusiveAmount(line);
  const base = toDecimal(line.line_total);
  if (!quantity.greaterThan(0) || !base.greaterThan(0)) return null;
  // El descuento se firmó sin impuesto, en la misma proporción que la base.
  const signed_discount = toDecimal(line.discount_amount);
  const discount = signed_discount.times(amount).dividedBy(base);
  const slack = signed_discount.isZero() ? new Decimal(0) : CENT.times(2);
  for (let decimals = 2; decimals <= MAX_PRICE_DECIMALS; decimals++) {
    const unit_price = amount.plus(discount).dividedBy(quantity).toDecimalPlaces(decimals);
    const captured = toDecimal(dianLineGross({ quantity, unit_price })).minus(amount);
    if (!captured.isNegative() && captured.minus(discount).abs().lessThanOrEqualTo(slack)) {
      return { unit_price: unit_price.toNumber(), discount_amount: captured.toNumber() };
    }
  }
  return {
    unit_price: amount
      .dividedBy(quantity)
      .toDecimalPlaces(MAX_PRICE_DECIMALS, Decimal.ROUND_UP)
      .toNumber(),
    discount_amount: 0,
  };
}

/** Descuento de la factura que le toca a esa cantidad, truncado a centavos. */
function proratedDiscount(source: InclusiveNoteSource, quantity: Decimal): Decimal {
  return toDecimal(
    dianAmount(toDecimal(source.discount_amount).times(quantity).dividedBy(source.quantity)),
  );
}

/**
 * Saldo que completa la línea, o `null`. Sólo corrige los centavos del truncado
 * (uno por nota): si una nota previa llevó otro precio, no se toca nada.
 */
export function inclusiveNoteClosing(
  source: Omit<InclusiveNoteSource, 'closing'> & { amount: DianNumericInput },
  prior: ReadonlyArray<{ quantity: DianNumericInput; amount: DianNumericInput }>,
): InclusiveNoteClosing | null {
  if (prior.length === 0) return null;
  const quantity = prior.reduce<Decimal>(
    (left, note) => left.minus(toDecimal(note.quantity)),
    toDecimal(source.quantity),
  );
  const amount = prior.reduce<Decimal>(
    (left, note) => left.minus(toDecimal(note.amount)),
    toDecimal(source.amount),
  );
  if (!quantity.greaterThan(0) || !amount.greaterThan(0)) return null;
  const regular = dianLineExtension({
    quantity,
    unit_price: source.unit_price,
    discount_amount: proratedDiscount({ ...source, closing: null }, quantity),
  });
  return amount.minus(regular).abs().lessThanOrEqualTo(CENT.times(prior.length + 1))
    ? { quantity: quantity.toNumber(), amount: dianAmount(amount) }
    : null;
}

/**
 * Precio y descuento con los que se calcula la línea de la nota. Con el precio
 * de la factura, arrastra su descuento; con otro precio, vale lo escrito.
 */
export function resolveInclusiveNoteLine(
  line: { quantity: number; unit_price: number },
  source: InclusiveNoteSource | null,
): { unit_price: number; discount_amount: number } {
  const quantity = toDecimal(line.quantity);
  if (
    !source ||
    !quantity.greaterThan(0) ||
    !toDecimal(line.unit_price).equals(source.unit_price)
  ) {
    return { unit_price: line.unit_price, discount_amount: 0 };
  }
  const discount = proratedDiscount(source, quantity);
  const regular = { unit_price: line.unit_price, discount_amount: discount.toNumber() };
  const { closing } = source;
  if (!closing || !quantity.equals(closing.quantity)) return regular;

  const missing = toDecimal(closing.amount).minus(dianLineExtension({ quantity, ...regular }));
  if (missing.isZero()) return regular;
  const adjusted = discount.minus(missing);
  if (discount.greaterThan(0) && !adjusted.isNegative()) {
    return { unit_price: line.unit_price, discount_amount: adjusted.toNumber() };
  }
  // Sin descuento donde ponerlo, el centavo va en los decimales del precio.
  return {
    unit_price: toDecimal(closing.amount)
      .plus(discount)
      .dividedBy(quantity)
      .toDecimalPlaces(MAX_PRICE_DECIMALS, Decimal.ROUND_UP)
      .toNumber(),
    discount_amount: discount.toNumber(),
  };
}

/** Total de la línea con impuestos, con la misma regla del centavo de QUI-1490. */
export function inclusiveNoteLineTotal(
  line: { quantity: number; unit_price: number },
  taxes: ReadonlyArray<InclusiveNoteTax>,
  source: InclusiveNoteSource | null,
): number {
  return absorbInclusiveLine({
    gross: dianLineExtension({
      quantity: line.quantity,
      ...resolveInclusiveNoteLine(line, source),
    }),
    rates: taxes.map((t) => ({
      rate: t.rate,
      rate_basis: 'fraction',
      tax_type: t.tax_type.toLowerCase(),
      is_inclusive: t.is_inclusive,
    })),
  }).closed_total.toNumber();
}
