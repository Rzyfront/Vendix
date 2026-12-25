import { Prisma } from '@prisma/client';
import {
  WithholdingLine,
  WithholdingTypeValue,
  buildWithholdingAccountRole,
} from '../../../../common/interfaces/withholding-breakdown.interface';

import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

type Money = Prisma.Decimal | number | string | null | undefined;

const dec = (value: Money) => new Prisma.Decimal(value ?? 0);

/** Centavos que varias notas parciales pueden sumar solo por redondeo. */
const ROUNDING = new Prisma.Decimal('0.05');

interface Amounts {
  subtotal_amount: Money;
  tax_amount: Money;
  /** Solo el IVA, sin impuesto al consumo. Sin él se usa `tax_amount`. */
  iva_amount?: Money;
}

export interface PracticedRow {
  concept_id: number;
  withholding_type: string | null;
  base_amount: Money;
  withholding_rate: Money;
  withholding_amount: Money;
  concept: { code: string; name: string; account_code: string | null };
}

/** Qué parte del documento original devuelve la nota: entre 0 y 1. */
function ratio(note: Money, original: Money): Prisma.Decimal {
  const base = dec(original);
  if (base.lessThanOrEqualTo(0)) return new Prisma.Decimal(0);
  return Prisma.Decimal.min(1, Prisma.Decimal.max(0, dec(note).div(base)));
}

/**
 * Qué parte de una ReteIVA devuelve la nota. Se mide con el mismo valor sobre el
 * que se retuvo: el IVA o, si se calculó sobre todo el impuesto (retención
 * automática y documentos anteriores), el impuesto completo.
 */
function reteivaRatio(note: Amounts, original: Amounts, base: Money) {
  const from_iva =
    note.iva_amount != null &&
    original.iva_amount != null &&
    dec(base).minus(dec(original.iva_amount)).abs().lessThanOrEqualTo(ROUNDING);
  return from_iva
    ? ratio(note.iva_amount, original.iva_amount)
    : ratio(note.tax_amount, original.tax_amount);
}

/** Valor retenido sin desglose que la nota devuelve. */
export function adjustmentWithholdingScalar(
  note: Amounts,
  original: Amounts & { withholding_amount: Money },
): number {
  return dec(original.withholding_amount)
    .times(ratio(note.subtotal_amount, original.subtotal_amount))
    .toDecimalPlaces(2)
    .toNumber();
}

/**
 * Retenciones que deja sin efecto una nota de ajuste, por concepto y en
 * positivo. `earlier` son las filas (negativas) de notas anteriores del mismo
 * documento: entre todas nunca devuelven más de lo que se retuvo, y la que
 * completa la base devuelve todo lo que falta, sin dejar centavos por redondeo.
 */
export function adjustmentWithholdingLines(
  note: Amounts,
  original: Amounts,
  practiced: PracticedRow[],
  earlier: Array<{
    concept_id: number;
    base_amount: Money;
    withholding_amount: Money;
  }>,
): WithholdingLine[] {
  return practiced.flatMap((row): WithholdingLine[] => {
    const type = (row.withholding_type ?? 'retefuente') as WithholdingTypeValue;
    const part =
      type === 'reteiva'
        ? reteivaRatio(note, original, row.base_amount)
        : ratio(note.subtotal_amount, original.subtotal_amount);
    const base = dec(row.base_amount).times(part).toDecimalPlaces(2);
    const returned = earlier.filter((item) => item.concept_id === row.concept_id);
    const left = returned.reduce(
      (sum, item) => sum.plus(dec(item.withholding_amount)),
      dec(row.withholding_amount),
    );
    const base_left = returned.reduce(
      (sum, item) => sum.plus(dec(item.base_amount)),
      dec(row.base_amount).minus(base),
    );
    const completes = part.greaterThan(0) && base_left.lessThanOrEqualTo(ROUNDING);
    const amount = completes
      ? left
      : Prisma.Decimal.min(
          left,
          dec(row.withholding_amount).times(part).toDecimalPlaces(2),
        );
    if (amount.lessThanOrEqualTo(0)) return [];
    return [
      {
        withholding_type: type,
        concept_code: row.concept.code,
        concept_id: row.concept_id,
        rate: dec(row.withholding_rate).toNumber(),
        base: base.toNumber(),
        amount: amount.toNumber(),
        role: 'practiced',
        account_role: buildWithholdingAccountRole('practiced', type),
        account_code: row.concept.account_code,
      },
    ];
  });
}

/**
 * Cuánto baja la cuenta por pagar: lo devuelto menos la parte de la retención
 * que esa cuenta sí había descontado. Antes de QUI-1382 nacía con el valor
 * retenido que traía el documento, sin la retención registrada al aceptarlo;
 * restarle solo el neto dejaba una deuda que no existe.
 */
export function adjustmentPayableReduction(
  note: { total_amount: Money; withholding_amount: Money },
  /** Lo que el documento original descontó al crear su cuenta por pagar. */
  deducted: Money,
  /** Lo que el documento original dejó registrado como retenido. */
  practiced: Money[],
): Prisma.Decimal {
  const registered = practiced.reduce<Prisma.Decimal>(
    (sum, amount) => sum.plus(dec(amount)),
    dec(0),
  );
  const returned = registered.greaterThan(0)
    ? dec(note.withholding_amount).times(dec(deducted)).div(registered)
    : dec(note.withholding_amount);
  return Prisma.Decimal.max(
    0,
    dec(note.total_amount).minus(returned).toDecimalPlaces(2),
  );
}

/**
 * Entre todas sus notas no se puede devolver más de lo que se compró: ni en
 * total, ni en impuesto, ni antes de impuestos. Sin separar los dos últimos, una
 * nota por el total «Sin impuesto» dejaba vivo el IVA descontable de la compra.
 */
export async function assertAdjustmentFitsOriginal(
  prisma: {
    invoices: {
      aggregate(
        args: any,
      ): Promise<{ _sum: { total_amount?: Money; tax_amount?: Money } }>;
      findFirst(args: any): Promise<{ invoice_number: string | null } | null>;
    };
  },
  original: {
    id: number;
    invoice_number: string | null;
    total_amount: Money;
    tax_amount: Money;
  },
  note: { total_amount: Money; tax_amount: Money },
  note_id?: number,
): Promise<void> {
  const others = {
    related_invoice_id: original.id,
    invoice_type: 'support_adjustment_note',
    ...(note_id ? { id: { not: note_id } } : {}),
  };
  const earlier = await prisma.invoices.aggregate({
    where: { ...others, status: { notIn: ['cancelled', 'voided'] } },
    _sum: { total_amount: true, tax_amount: true },
  });
  const left = dec(original.total_amount).minus(dec(earlier._sum.total_amount));
  const tax_left = dec(original.tax_amount).minus(dec(earlier._sum.tax_amount));
  const net_left = left.minus(tax_left);
  const tax = dec(note.tax_amount);
  const net = dec(note.total_amount).minus(tax);
  const over_total = dec(note.total_amount).greaterThan(left);
  const over_tax = tax.greaterThan(tax_left.plus(ROUNDING));
  const over_net = net.greaterThan(net_left.plus(ROUNDING));
  if (!over_total && !over_tax && !over_net) return;
  // Una nota sin aceptar también ocupa cupo: hay que decir cuál es.
  const pending = await prisma.invoices.findFirst({
    where: { ...others, status: { notIn: ['cancelled', 'voided', 'accepted'] } },
    select: { invoice_number: true },
    orderBy: { id: 'desc' },
  });
  const money = (value: Prisma.Decimal) =>
    `$${Prisma.Decimal.max(0, value).toFixed(2)}`;
  const split = over_tax
    ? `La nota devuelve ${money(tax)} de impuesto y al documento ${original.invoice_number} le quedan ${money(tax_left)} por ajustar.`
    : `La nota devuelve ${money(net)} antes de impuestos y al documento ${original.invoice_number} le quedan ${money(net_left)} por ajustar.`;
  const over = !over_total
    ? `${split} Elige en cada línea el mismo impuesto de la compra.`
    : left.greaterThan(0)
      ? `La nota supera lo que queda por ajustar del documento ${original.invoice_number}: $${left.toFixed(2)}.`
      : pending
        ? `No queda valor por ajustar en el documento ${original.invoice_number}.`
        : `El documento ${original.invoice_number} ya fue ajustado por completo.`;
  throw new VendixHttpException(
    ErrorCodes.INVOICING_VALIDATE_001,
    pending
      ? `${over} La nota ${pending.invoice_number ?? 'anterior'} aún no está aceptada y ocupa parte de ese valor: envíala o anúlala primero.`
      : over,
    {
      related_invoice_id: original.id,
      available: left.toFixed(2),
      available_tax: tax_left.toFixed(2),
    },
  );
}

/** Cómo queda la cuenta por pagar de la compra después de la nota. */
export function adjustPayable(
  payable: { original_amount: Money; paid_amount: Money; balance: Money; status: string },
  reduction: Money,
): {
  original_amount: Prisma.Decimal;
  balance: Prisma.Decimal;
  status: string;
  /** Lo ya pagado de más: queda a favor de la tienda. */
  in_favor: Prisma.Decimal;
  /** Parte que baja una deuda ya castigada: su asiento ya la sacó de Proveedores. */
  written_off: Prisma.Decimal;
} {
  const zero = new Prisma.Decimal(0);
  const cut = dec(reduction);
  const is_written_off = payable.status === 'written_off';
  const balance = Prisma.Decimal.max(zero, dec(payable.balance).minus(cut));
  return {
    original_amount: Prisma.Decimal.max(zero, dec(payable.original_amount).minus(cut)),
    balance,
    status: balance.isZero() && !is_written_off ? 'paid' : payable.status,
    in_favor: Prisma.Decimal.max(zero, cut.minus(dec(payable.balance))),
    written_off: is_written_off ? dec(payable.balance).minus(balance) : zero,
  };
}
