import { Prisma } from '@prisma/client';
import {
  WithholdingLine,
  WithholdingTypeValue,
  buildWithholdingAccountRole,
} from '../../../common/interfaces/withholding-breakdown.interface';
import {
  LinkableConcept,
  OfficialFiscalDbClient,
  applyOfficialWithholding,
} from '../../../common/services/official-fiscal-resolver';

export type PracticedWithholdingLine = WithholdingLine & { name: string | null };

export type PracticedConcept = LinkableConcept & {
  id: number;
  code: string;
  name: string;
  withholding_type: string;
  account_code: string | null;
};

/**
 * Lo que se le retiene al proveedor de un documento soporte por cada concepto
 * elegido, con la tarifa vigente en la fecha de la compra. Lo usan Super Admin
 * y las tiendas: la misma compra da el mismo valor en los dos.
 */
export async function buildPracticedWithholdingLines(
  client: OfficialFiscalDbClient,
  concepts: PracticedConcept[],
  issue_date: string,
  amounts: { subtotal: Prisma.Decimal; tax_amount: Prisma.Decimal },
): Promise<PracticedWithholdingLine[]> {
  const effective = await applyOfficialWithholding(client, concepts, issue_date);
  return effective.map(({ concept, rate }) => {
    const type = concept.withholding_type as WithholdingTypeValue;
    const base = type === 'reteiva' ? amounts.tax_amount : amounts.subtotal;
    return {
      withholding_type: type,
      concept_code: concept.code,
      concept_id: concept.id,
      rate,
      base: base.toNumber(),
      amount: base.times(rate).toDecimalPlaces(2).toNumber(),
      role: 'practiced',
      account_role: buildWithholdingAccountRole('practiced', type),
      account_code: concept.account_code,
      name: concept.name ?? null,
    };
  });
}

/** Por qué las retenciones elegidas no sirven, o `null` si están bien. */
export function practicedWithholdingProblem(
  lines: WithholdingLine[],
  total: Prisma.Decimal,
): string | null {
  if (lines.some((line) => line.amount <= 0)) {
    return 'Una de las retenciones queda en cero: quítala o revisa el IVA de la compra.';
  }
  const withheld = lines.reduce(
    (sum, line) => sum.plus(line.amount),
    new Prisma.Decimal(0),
  );
  return withheld.greaterThan(0) && withheld.greaterThanOrEqualTo(total)
    ? 'Las retenciones no pueden superar el total de la compra.'
    : null;
}
