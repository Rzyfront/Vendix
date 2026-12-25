import { Prisma } from '@prisma/client';
import {
  WithholdingLine,
  WithholdingTypeValue,
  buildWithholdingAccountRole,
} from '../../../../common/interfaces/withholding-breakdown.interface';

type Money = Prisma.Decimal | number | string | null | undefined;

const dec = (value: Money) => new Prisma.Decimal(value ?? 0);

interface Amounts {
  subtotal_amount: Money;
  tax_amount: Money;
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
 * documento: entre todas nunca devuelven más de lo que se retuvo.
 */
export function adjustmentWithholdingLines(
  note: Amounts,
  original: Amounts,
  practiced: PracticedRow[],
  earlier: Array<{ concept_id: number; withholding_amount: Money }>,
): WithholdingLine[] {
  return practiced.flatMap((row): WithholdingLine[] => {
    const type = (row.withholding_type ?? 'retefuente') as WithholdingTypeValue;
    const part =
      type === 'reteiva'
        ? ratio(note.tax_amount, original.tax_amount)
        : ratio(note.subtotal_amount, original.subtotal_amount);
    const left = earlier
      .filter((item) => item.concept_id === row.concept_id)
      .reduce(
        (sum, item) => sum.plus(dec(item.withholding_amount)),
        dec(row.withholding_amount),
      );
    const amount = Prisma.Decimal.min(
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
        base: dec(row.base_amount).times(part).toDecimalPlaces(2).toNumber(),
        amount: amount.toNumber(),
        role: 'practiced',
        account_role: buildWithholdingAccountRole('practiced', type),
        account_code: row.concept.account_code,
      },
    ];
  });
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
} {
  const zero = new Prisma.Decimal(0);
  const cut = dec(reduction);
  const balance = Prisma.Decimal.max(zero, dec(payable.balance).minus(cut));
  return {
    original_amount: Prisma.Decimal.max(zero, dec(payable.original_amount).minus(cut)),
    balance,
    status: balance.isZero() ? 'paid' : payable.status,
    in_favor: Prisma.Decimal.max(zero, cut.minus(dec(payable.balance))),
  };
}
