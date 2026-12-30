import { Prisma } from '@prisma/client';
import type { SubledgersComing } from '../adapters/accounting/opening-balances.import-target';
import type { OpeningPortfolioImportTarget } from '../adapters/accounting/receivables-opening.import-target';
import type { InventoryAdjustmentsImportTarget } from '../adapters/inventory-adjustments.import-target';
import type { OrgInventoryAdjustmentsImportTarget } from '../adapters/org-adjustments/org-inventory-adjustments.import-target';
import type { ImportTargetKey } from '../contracts/imports-contract';
import type { ImportTargetRegistry } from '../registry/import-target-registry';

type Run = { id: number; store_id: number; organization_id: number };

/**
 * What an import loads of the stock, the receivables and the payables, as its
 * own targets work it out: what D17 compares with the balance (§6.4,
 * PERLA-CARTERA N1). `places`: where the stock of an organization goes;
 * `undefined` = the import has no target of that kind.
 */
export async function subledgersPlaces(registry: Pick<ImportTargetRegistry, 'get'>, run: Run): Promise<(number | null)[] | undefined> {
  const org = registry.get('org_inventory_adjustments') as unknown as Partial<Pick<OrgInventoryAdjustmentsImportTarget, 'initialStockStores'>> | undefined;
  return org?.initialStockStores?.(run);
}

/** `balance_day`: the one of the balance the portfolio is compared with. */
export async function comingSubledgers(registry: Pick<ImportTargetRegistry, 'get'>, run: Run, balance_day?: string): Promise<SubledgersComing> {
  const own = registry.get('inventory_adjustments') as unknown as Partial<Pick<InventoryAdjustmentsImportTarget, 'initialStockPlan'>> | undefined;
  const org = registry.get('org_inventory_adjustments') as unknown as Partial<Pick<OrgInventoryAdjustmentsImportTarget, 'orgStockPlan'>> | undefined;
  const lines = [...((await own?.initialStockPlan?.(run.store_id, run.id)) ?? []), ...((await org?.orgStockPlan?.(run, { waiting: true }))?.initial ?? [])];
  const documents = async (key: ImportTargetKey): Promise<Prisma.Decimal> => {
    const target = registry.get(key) as unknown as Partial<Pick<OpeningPortfolioImportTarget, 'comingDocuments'>> | undefined;
    return (await target?.comingDocuments?.(run, run.id, balance_day)) ?? new Prisma.Decimal(0);
  };
  return {
    stock: lines.map((line) => ({
      store_id: line.store_id === undefined ? run.store_id : line.store_id,
      // Each entry is of its row, to the cent.
      amount: new Prisma.Decimal(line.quantity).times(line.unit_cost).toDecimalPlaces(2),
    })),
    receivables: await documents('receivables_opening'),
    payables: await documents('payables_opening'),
  };
}
