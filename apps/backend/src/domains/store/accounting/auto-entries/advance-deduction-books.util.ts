import type { Prisma } from '@prisma/client';

import { RequestContextService } from '../../../../common/context/request-context.service';
import { voidEntryWithReversal } from '../journal-entries/journal-entry-flow.service';
import { PAYROLL_REAPPROVED_SOURCE, livePayrollAccrualWhere } from './payroll-accrual.util';

/**
 * QUI-1451 · Traslado entre libros del anticipo que descuenta una nómina. Es un
 * par `*.carried_out` / `*.carried_in` por descuento: `source_id` =
 * `employee_advance_payments.id`.
 */
export const ADVANCE_DEDUCTION_CARRY = 'advance_deduction';
const CARRY_SOURCES = [
  `${ADVANCE_DEDUCTION_CARRY}.carried_out`,
  `${ADVANCE_DEDUCTION_CARRY}.carried_in`,
];

/**
 * QUI-1419 — una nómina revertida deja anulado su traslado, que sigue ocupando su lugar
 * en `accounting_entries_source_entity_uq`. Al aprobarla de nuevo, el traslado lleva este
 * origen, su `source_id` es el anulado que reemplaza y el descuento va en el documento.
 */
export const RECARRIED_SOURCE = {
  [`${ADVANCE_DEDUCTION_CARRY}.carried_out`]: `${ADVANCE_DEDUCTION_CARRY}.recarried_out`,
  [`${ADVANCE_DEDUCTION_CARRY}.carried_in`]: `${ADVANCE_DEDUCTION_CARRY}.recarried_in`,
};
const DEDUCTION_DOCUMENT = 'employee_advance_payment';
export const advanceDeductionDocument = (payment_id: number) => ({
  source_document_type: DEDUCTION_DOCUMENT,
  source_document_id: payment_id,
});

const deductionsOf = (scope: {
  organization_id: number;
  payroll_run_id?: number;
  advance_id?: number;
}): Prisma.employee_advance_paymentsWhereInput => ({
  payment_type: 'payroll_deduction',
  advance: { organization_id: scope.organization_id },
  ...(scope.advance_id != null && { advance_id: scope.advance_id }),
  payroll_item:
    scope.payroll_run_id != null
      ? { payroll_run_id: scope.payroll_run_id }
      : { isNot: null },
});

export interface BookedAdvanceDeduction {
  id: number;
  amount: number;
  advance: {
    id: number;
    number: string;
    employee: { id: number; name: string; tax_id?: string };
  };
  /** Dónde quedó causada la nómina que lo descontó. */
  accrual: { entity_id: number; store_id: number | null; entry_date: Date };
  primary_store_id: number | null;
}

/** Descuentos de esa nómina (o de ese anticipo) cuya nómina ya está causada. */
export async function bookedAdvanceDeductions(
  db: Pick<Prisma.TransactionClient, 'accounting_entries' | 'employee_advance_payments'>,
  scope: { organization_id: number; payroll_run_id?: number; advance_id?: number },
): Promise<BookedAdvanceDeduction[]> {
  const payments = await db.employee_advance_payments.findMany({
    where: deductionsOf(scope),
    orderBy: { id: 'asc' },
    select: {
      id: true,
      amount: true,
      payroll_item: { select: { payroll_run_id: true } },
      advance: {
        select: {
          id: true,
          advance_number: true,
          employee: {
            select: {
              id: true,
              first_name: true,
              last_name: true,
              document_number: true,
              employee_stores: {
                where: { is_primary: true, status: 'active' },
                select: { store_id: true },
                take: 1,
              },
            },
          },
        },
      },
    },
  });
  if (payments.length === 0) return [];
  const accruals = await db.accounting_entries.findMany({
    where: {
      organization_id: scope.organization_id,
      status: 'posted',
      accounting_entity_id: { not: null },
      // También la de una nómina revertida y aprobada de nuevo (QUI-1419).
      OR: [...new Set(payments.map((row) => row.payroll_item!.payroll_run_id))].map(
        livePayrollAccrualWhere,
      ),
    },
    select: {
      source_type: true,
      source_id: true,
      source_document_id: true,
      accounting_entity_id: true,
      store_id: true,
      entry_date: true,
    },
  });
  const accrual_of = new Map(
    accruals.map((entry) => [
      entry.source_type === PAYROLL_REAPPROVED_SOURCE ? entry.source_document_id : entry.source_id,
      entry,
    ]),
  );
  return payments.flatMap(({ id, amount, payroll_item, advance }) => {
    const accrual = accrual_of.get(payroll_item!.payroll_run_id);
    if (!accrual) return [];
    const { employee } = advance;
    return [
      {
        id,
        amount: Number(amount),
        advance: {
          id: advance.id,
          number: advance.advance_number,
          employee: {
            id: employee.id,
            name: `${employee.first_name} ${employee.last_name}`.trim(),
            tax_id: employee.document_number ?? undefined,
          },
        },
        accrual: {
          entity_id: accrual.accounting_entity_id!,
          store_id: accrual.store_id,
          entry_date: accrual.entry_date,
        },
        primary_store_id: employee.employee_stores[0]?.store_id ?? null,
      },
    ];
  });
}

/**
 * Al revertir la aprobación de una nómina, sus traslados también se deshacen: el
 * anticipo vuelve a deberse donde se entregó. Los que esperan en la bandeja se
 * cierran, porque ya no hay causación que cuadrar.
 *
 * `tx` es la transacción con alcance de la reversión, que solo ve el libro
 * vigente: cada asiento se anula con el contexto de SU libro. `db` va sin alcance
 * y solo se usa para encontrarlos. `place` dice en qué mes va cada reversión: la
 * misma regla de la causación (QUI-1419).
 */
export async function voidAdvanceDeductionCarries(
  tx: Prisma.TransactionClient,
  db: Pick<Prisma.TransactionClient, 'accounting_entries' | 'employee_advance_payments'>,
  scope: { organization_id: number; payroll_run_id: number; user_id?: number | null },
  place: (entry: {
    organization_id: number;
    accounting_entity_id: number;
    fiscal_period_id: number;
    entry_date: Date;
    fiscal_period: { status: string };
  }) => Promise<{ fiscal_period_id: number; entry_date: Date }>,
): Promise<void> {
  const { organization_id, user_id } = scope;
  const payments = await db.employee_advance_payments.findMany({
    where: deductionsOf(scope),
    select: { id: true },
  });
  if (payments.length === 0) return;
  const ids = payments.map((row) => row.id);
  const source = { source_type: { in: CARRY_SOURCES }, source_id: { in: ids } };
  const carries = await db.accounting_entries.findMany({
    where: {
      organization_id,
      status: 'posted',
      accounting_entity_id: { not: null },
      OR: [
        source,
        {
          source_type: { in: Object.values(RECARRIED_SOURCE) },
          source_document_type: DEDUCTION_DOCUMENT,
          source_document_id: { in: ids },
        },
      ],
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      accounting_entity_id: true,
      accounting_entity: { select: { store_id: true } },
    },
  });
  for (const carry of carries) {
    const accounting_entity_id = carry.accounting_entity_id!;
    const revert = async () => {
      const entry = await tx.accounting_entries.findFirst({
        where: { id: carry.id, status: 'posted' },
        include: {
          accounting_entry_lines: true,
          fiscal_period: { select: { status: true } },
        },
      });
      // Se anuló a mano mientras tanto.
      if (!entry) return;
      const own = { ...entry, accounting_entity_id };
      await voidEntryWithReversal(tx, own, { organization_id, user_id }, await place(own));
    };
    const context = RequestContextService.getContext();
    await (context
      ? RequestContextService.runIsolated(
          {
            ...context,
            store_id: carry.accounting_entity?.store_id ?? context.store_id,
            previous_book_entity_id: accounting_entity_id,
          },
          revert,
        )
      : revert());
  }
  await tx.accounting_entry_failures.updateMany({
    where: { organization_id, ...source, resolved_at: null },
    data: { resolved_at: new Date() },
  });
}
