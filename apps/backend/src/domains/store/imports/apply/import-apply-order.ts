import { SUBLEDGERS_KIND, isSubledgersYes } from '../adapters/import-subledgers-answer';
import { importDecisionKey } from '../staging/staging.types';
import type { ImportApplyTableRow } from './import-apply.repository';

/** The balance, and the accounts it is posted in. */
const BALANCE_TARGETS: readonly (string | null)[] = ['chart_of_accounts', 'opening_balances'];
const STOCK_ANSWER = importDecisionKey(SUBLEDGERS_KIND, 'stock');

type OrderedTable = Pick<ImportApplyTableRow, 'target_key' | 'status' | 'movement' | 'column_movements'>;

const waits = (t: OrderedTable): boolean => t.status !== 'applied' && t.status !== 'failed';
const bringsInitialStock = (t: OrderedTable): boolean => t.movement === 'initial_stock' || t.column_movements.includes('initial_stock');

/**
 * «Sí, mis saldos ya incluyen el inventario» (D17, PERLA-ASIENTOS 4): the
 * balance of the import loads before the stock that counts on it. If it fails,
 * the stock does not come in without being in any book. What the balance looks
 * for in the import (customers, suppliers) keeps its place before both. With
 * any other answer the order does not change.
 */
export async function balanceBeforeItsStock<T extends OrderedTable>(
  tables: readonly T[],
  answersOf: (table: T) => Promise<Partial<Record<string, string>>>,
): Promise<readonly T[]> {
  const first = tables.findIndex((t) => waits(t) && bringsInitialStock(t));
  if (first === -1) return tables;
  const rest = tables.slice(first);
  const ahead = rest.filter((t) => waits(t) && BALANCE_TARGETS.includes(t.target_key));
  if (!ahead.some((t) => t.target_key === 'opening_balances')) return tables;
  if (!isSubledgersYes((await answersOf(tables[first]))[STOCK_ANSWER])) return tables;
  return [...tables.slice(0, first), ...ahead, ...rest.filter((t) => !ahead.includes(t))];
}
