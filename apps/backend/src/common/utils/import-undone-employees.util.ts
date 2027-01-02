import type { Prisma } from '@prisma/client';

type Db = Pick<Prisma.TransactionClient, 'employees' | 'import_run_items'>;

/**
 * Active employees of an organization whose import was undone: the undo takes
 * them out of their store and leaves their record as it was, so no store has
 * them and they count for nothing (same rule as the payroll calculation).
 * `db` must be unscoped: the organization goes explicit.
 */
export async function importUndoneEmployeeIds(db: Db, organization_id: number): Promise<number[]> {
  const loose = await db.employees.findMany({
    where: { organization_id, status: 'active', employee_stores: { none: { status: 'active' } } },
    select: { id: true },
  });
  if (loose.length === 0) return [];
  const undone = await db.import_run_items.findMany({
    where: {
      organization_id,
      entity: 'employees',
      entity_id: { in: loose.map(({ id }) => id) },
      action: { in: ['created', 'provisioned'] },
      revert_status: 'reverted',
    },
    select: { entity_id: true },
  });
  return [...new Set(undone.flatMap(({ entity_id }) => entity_id ?? []))];
}
