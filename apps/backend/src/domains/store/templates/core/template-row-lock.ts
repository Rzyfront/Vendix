import { Prisma } from '@prisma/client';

/** Tables whose rows a template assignment or a delete serializes on. */
export type LockableTemplateTable = 'email_templates' | 'crm_message_templates' | 'print_templates';

/**
 * QUI-1199 (D7, r9 H11) · Locks one template row inside an interactive
 * transaction and says whether it still exists. A delete takes it `FOR UPDATE`
 * and recounts the uses after the lock; an assignment takes it `FOR SHARE`
 * before writing. The two serialize: a delete never misses an assignment
 * switched on meanwhile, and an assignment never points at a deleted template
 * (`template_assignments.template_id` has no FK to stop it).
 *
 * `table` comes from the closed union above, never from input.
 */
export async function lockTemplateRow(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  table: LockableTemplateTable,
  id: number,
  mode: 'update' | 'share',
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT id FROM ${Prisma.raw(table)} WHERE id = ${id} FOR ${Prisma.raw(mode === 'update' ? 'UPDATE' : 'SHARE')}`,
  );
  return rows.length > 0;
}
