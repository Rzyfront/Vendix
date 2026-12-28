import type { Prisma } from '@prisma/client';

/**
 * QUI-1419 — causación de una nómina que se revirtió y se aprobó de nuevo. La primera
 * (`payroll.approved` + id de la nómina) queda anulada y sigue ocupando su lugar en
 * `accounting_entries_source_entity_uq`, así que la nueva lleva este origen y su
 * `source_id` es el asiento anulado que reemplaza. La nómina va en `source_document`.
 */
export const PAYROLL_REAPPROVED_SOURCE = 'payroll.reapproved';

/** Documento de la causación nueva: por él se llega a ella desde la nómina. */
export const payrollRunDocument = (payroll_run_id: number) => ({
  source_document_type: 'payroll_run',
  source_document_id: payroll_run_id,
});

/** La causación vigente de una nómina: la primera o la de una aprobación posterior. */
export const livePayrollAccrualWhere = (
  payroll_run_id: number,
): Prisma.accounting_entriesWhereInput => ({
  status: { not: 'voided' },
  OR: [
    { source_type: 'payroll.approved', source_id: payroll_run_id },
    { source_type: PAYROLL_REAPPROVED_SOURCE, ...payrollRunDocument(payroll_run_id) },
  ],
});
