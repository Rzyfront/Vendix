import { Prisma } from '@prisma/client';
import type { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import {
  findLockedYear,
  lockFiscalYear,
} from '../fiscal-periods/fiscal-period-lifecycle.service';

/** Room to wait for a close that holds the lock of the year. */
export const DEPRECIATION_TX_TIMEOUT_MS = 30_000;

/** `year`: the annual close is done, so the month can never be reopened. */
export type ClosedDepreciationMonth = 'month' | 'year';

/**
 * Accounting entities whose close stops the depreciation of the asset,
 * resolved like the automatic entries do (`resolveAccountingEntityForFiscal`)
 * but without creating them. With STORE fiscal scope, an asset of the
 * organization follows its active stores: all of them have to close the month.
 * If one of them keeps no books, none is returned: it never closes.
 */
export async function depreciationBooks(
  client: Pick<Prisma.TransactionClient, 'stores'>,
  fiscal_scope: FiscalScopeService,
  asset: { organization_id: number; store_id: number | null },
): Promise<number[]> {
  const { organization_id } = asset;
  let store_ids: (number | null)[] = [asset.store_id];
  if (
    asset.store_id === null &&
    (await fiscal_scope.getFiscalScope(organization_id)) === 'STORE'
  ) {
    const stores = await client.stores.findMany({
      where: { organization_id, is_active: true },
      select: { id: true },
    });
    store_ids = stores.map((store) => store.id);
  }

  const entity_ids: number[] = [];
  for (const store_id of store_ids) {
    const entity_id = await fiscal_scope.findFiscalAccountingEntityId({
      organization_id,
      store_id,
    });
    if (entity_id === null) return [];
    entity_ids.push(entity_id);
  }
  // Always the same order, so two runs never wait for each other's locks.
  return entity_ids.sort((a, b) => a - b);
}

/**
 * QUI-1401: is the month closed (or closing), or its year annually closed, in
 * ALL those books? Must run inside the transaction that moves the asset: it
 * takes the lock that closing a month takes, so a close cannot land between
 * this check and the write.
 */
export async function lockAndFindClosedMonth(
  tx: Prisma.TransactionClient,
  organization_id: number,
  entity_ids: number[],
  year: number,
  month: number,
): Promise<ClosedDepreciationMonth | null> {
  for (const entity_id of entity_ids) await lockFiscalYear(tx, entity_id, year);

  const day = new Date(Date.UTC(year, month - 1, 1));
  let every_year_locked = true;
  // Without books, only the old months without entity count.
  for (const entity_id of entity_ids.length > 0 ? entity_ids : [null]) {
    if ((await findLockedYear(tx, entity_id, [year])) !== null) continue;
    every_year_locked = false;

    const closed_period = await tx.fiscal_periods.findFirst({
      where: {
        organization_id,
        OR: [
          { accounting_entity_id: null },
          ...(entity_id !== null ? [{ accounting_entity_id: entity_id }] : []),
        ],
        status: { in: ['closing', 'closed'] },
        start_date: { lte: day },
        end_date: { gte: day },
      },
      select: { id: true },
    });
    if (!closed_period) return null;
  }
  return every_year_locked ? 'year' : 'month';
}
