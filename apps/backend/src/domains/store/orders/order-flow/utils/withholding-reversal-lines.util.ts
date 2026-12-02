/**
 * QUI-576 (regla A) — reparto de la reversa de la retención sufrida (1355xx)
 * entre los conceptos de la orden.
 *
 * Una devolución o cancelación de una venta POS de contado a un cliente
 * agente retenedor saca de caja el NETO y reversa la retención en proporción.
 * Las líneas salen de `withholding_calculations` (role `suffered`), por mayor
 * residuo sobre lo ACUMULADO (reparto de `prior + actual` menos reparto de
 * `prior`): la última reversa cierra cada concepto al centavo. Mismo
 * `account_role` que emitió `payment.received`, así el asiento acredita la
 * misma cuenta 1355xx.
 *
 * Puro: lo usan el cálculo de devoluciones y la entrega durable de la
 * resolución manual.
 */
import { Prisma } from '@prisma/client';
import type { WithholdingLine } from '@common/interfaces/withholding-breakdown.interface';
import { buildWithholdingAccountRole } from '@common/interfaces/withholding-breakdown.interface';

export interface SufferedWithholdingRow {
  concept_id: number | null;
  withholding_type: string | null;
  base_amount: Prisma.Decimal | number | string | null;
  withholding_rate: Prisma.Decimal | number | string | null;
  withholding_amount: Prisma.Decimal | number | string | null;
  concept?: { code: string | null } | null;
}

/** Select de `withholding_calculations` que alimenta {@link buildWithholdingReversalLines}. */
export const SUFFERED_WITHHOLDING_SELECT = {
  concept_id: true,
  withholding_type: true,
  base_amount: true,
  withholding_rate: true,
  withholding_amount: true,
  concept: { select: { code: true } },
} as const;

const toCents = (value: Prisma.Decimal | number | string | null | undefined) =>
  new Prisma.Decimal(value ?? 0).times(100).toDecimalPlaces(0).toNumber();

/** Reparte `amountCents` sobre `weights` por mayor residuo; Σ = amountCents. */
export function allocateCents(amountCents: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (total <= 0 || amountCents <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (amountCents * w) / total);
  const floors = raw.map((r) => Math.floor(r));
  let left = amountCents - floors.reduce((a, b) => a + b, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i] += 1;
    left -= 1;
  }
  return floors;
}

/**
 * Líneas CR 1355xx de una reversa de `reversalCents`, dado lo ya reversado
 * (`priorReversedCents`). Sin filas tipadas (dato histórico) queda una sola
 * línea de retefuente por el total, para que el asiento cuadre.
 */
export function buildWithholdingReversalLines(
  rows: ReadonlyArray<SufferedWithholdingRow>,
  priorReversedCents: number,
  reversalCents: number,
): WithholdingLine[] {
  if (reversalCents <= 0) return [];
  const typed = (rows ?? []).filter(
    (row) =>
      row.withholding_type != null && toCents(row.withholding_amount) > 0,
  );
  if (typed.length === 0) {
    return [
      {
        withholding_type: 'retefuente',
        concept_code: '',
        rate: 0,
        base: 0,
        amount: reversalCents / 100,
        role: 'suffered',
        account_role: buildWithholdingAccountRole('suffered', 'retefuente'),
      },
    ];
  }
  const weights = typed.map((row) => toCents(row.withholding_amount));
  const before = allocateCents(priorReversedCents, weights);
  const after = allocateCents(priorReversedCents + reversalCents, weights);
  let shares = after.map((cents, index) => cents - before[index]);
  // Paradoja del mayor residuo (rarísima): si el acumulado deja un concepto
  // negativo se reparte sólo esta reversa.
  if (shares.some((cents) => cents < 0)) {
    shares = allocateCents(reversalCents, weights);
  }
  return typed
    .map((row, index) => ({
      withholding_type: row.withholding_type as WithholdingLine['withholding_type'],
      concept_code: row.concept?.code ?? '',
      concept_id: row.concept_id ?? undefined,
      rate: Number(row.withholding_rate ?? 0),
      base: Number(row.base_amount ?? 0),
      amount: shares[index] / 100,
      role: 'suffered' as const,
      account_role: buildWithholdingAccountRole(
        'suffered',
        row.withholding_type as WithholdingLine['withholding_type'],
      ),
    }))
    .filter((line) => line.amount > 0);
}
