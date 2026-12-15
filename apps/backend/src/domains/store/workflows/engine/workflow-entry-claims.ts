import { createHash } from 'crypto';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { WorkflowDefinitionV1, entryClaims } from '@common/workflows/contract';
import { WorkflowTx } from './workflow-engine.types';

const HOUR_MS = 3_600_000;

/** Stored key: the readable values, or their hash when they do not fit. */
const storedKey = (key: string) =>
  key.length <= 80 ? key : createHash('sha256').update(key).digest('hex');

/**
 * QUI-1258 · «No repetir en X horas»: takes the customer or record of this
 * start, or throws `WORKFLOW_ENTRY_REPEATED` when it already entered the flow
 * inside the window. Call it inside the start transaction, after the
 * idempotency replay: a start that fails later gives everything back.
 *
 * Atomic without a lock of its own: the insert rests on the unique index (a
 * simultaneous start waits for the other one to commit) and the update only
 * wins while the last entry is out of the window, checked again on the fresh
 * row. The window counts from the last request that did enter.
 */
export async function claimEntry(
  tx: WorkflowTx,
  a: {
    storeId: number;
    definitionId: number;
    definition: WorkflowDefinitionV1;
    /** Entry of the trigger registry (`order.paid`, `email`…). */
    trigger: string;
    context: Readonly<Record<string, unknown>>;
    now?: Date;
  },
): Promise<void> {
  const claims = entryClaims(a.definition, a.trigger, a.context);
  if (claims.length === 0) return;
  const now = a.now ?? new Date();
  const since = new Date(now.getTime() - a.definition.entry!.no_repeat_hours * HOUR_MS);
  for (const claim of claims) {
    const key = {
      store_id: a.storeId,
      definition_id: a.definitionId,
      entity: claim.entity,
      entity_key: storedKey(claim.key),
    };
    const insert = async () =>
      (
        await tx.workflow_entry_claims.createMany({
          data: [{ ...key, entered_at: now }],
          skipDuplicates: true,
        })
      ).count > 0;
    if (await insert()) continue;
    const again = await tx.workflow_entry_claims.updateMany({
      where: { ...key, entered_at: { lte: since } },
      data: { entered_at: now },
    });
    // The second insert only wins if the daily cleanup took the old row meanwhile.
    if (again.count === 0 && !(await insert())) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_ENTRY_REPEATED);
    }
  }
}

export function isRepeatedEntry(e: unknown): boolean {
  return e instanceof VendixHttpException && e.errorCode === 'WORKFLOW_ENTRY_REPEATED';
}
