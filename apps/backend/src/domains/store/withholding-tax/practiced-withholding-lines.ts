import { Prisma } from '@prisma/client';
import {
  WithholdingLine,
  WithholdingTypeValue,
  buildWithholdingAccountRole,
} from '../../../common/interfaces/withholding-breakdown.interface';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { buildTaxBreakdown } from '../../../common/interfaces/tax-breakdown.interface';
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
 * El IVA de un documento soporte: su impuesto menos lo que no es IVA (el
 * impuesto al consumo). Es la misma separación del asiento y la declaración.
 */
export function supportDocumentIva(
  tax_amount: Prisma.Decimal | number | string | null | undefined,
  taxes: Parameters<typeof buildTaxBreakdown>[0] | null | undefined,
): Prisma.Decimal {
  const other_taxes = buildTaxBreakdown(taxes ?? [])
    .filter((item) => item.tax_type !== 'iva')
    .reduce(
      (sum, item) => sum.plus(item.tax_amount),
      new Prisma.Decimal(0),
    );
  return Prisma.Decimal.max(
    0,
    new Prisma.Decimal(tax_amount ?? 0).minus(other_taxes).toDecimalPlaces(2),
  );
}

/**
 * Lo que se le retiene al proveedor de un documento soporte por cada concepto
 * elegido, con la tarifa vigente en la fecha de la compra. Lo usan Super Admin
 * y las tiendas: la misma compra da el mismo valor en los dos. La ReteIVA sale
 * solo del IVA; ver {@link supportDocumentIva}.
 */
export async function buildPracticedWithholdingLines(
  client: OfficialFiscalDbClient,
  concepts: PracticedConcept[],
  issue_date: string,
  amounts: { subtotal: Prisma.Decimal; iva_amount: Prisma.Decimal },
): Promise<PracticedWithholdingLine[]> {
  const effective = await applyOfficialWithholding(client, concepts, issue_date);
  return effective.map(({ concept, rate }) => {
    const type = concept.withholding_type as WithholdingTypeValue;
    const base = type === 'reteiva' ? amounts.iva_amount : amounts.subtotal;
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

/**
 * Un valor retenido sin concepto bajaba la cuenta por pagar y no llegaba a la
 * declaración (QUI-1382).
 */
export function assertWithholdingHasConcept(amount?: number): void {
  if (!(Number(amount) > 0)) return;
  throw new VendixHttpException(
    ErrorCodes.INVOICING_WITHHOLDING_002,
    'Elige la retención por su concepto: un valor escrito a mano no llega a la declaración de retenciones.',
  );
}

/** Lo mismo al crear un documento soporte: con conceptos, el valor se ignora. */
export function assertSupportWithholdingDeclared(dto: {
  withholding_amount?: number;
  withholding_concept_ids?: number[];
  withholdings?: unknown[];
}): void {
  if (dto.withholding_concept_ids || dto.withholdings?.length) return;
  assertWithholdingHasConcept(dto.withholding_amount);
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
