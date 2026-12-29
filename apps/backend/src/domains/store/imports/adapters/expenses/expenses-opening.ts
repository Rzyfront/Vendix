import type { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  lastCutoff,
  openingDay,
  type ExpenseBooksTenant,
  type ExpenseOpeningService,
} from '../../../expenses/expense-flow/expense-opening.service';
import {
  IMPORT_OPENING_EXPENSES_ANSWERS,
  type ImportDecisionOption,
  type ImportOpeningExpensesAnswer,
  type ImportOpeningExpensesDetails,
} from '../../contracts/imports-contract';
import { AccountingTableReader } from '../accounting/accounting-table-reader';
import { balanceOfRun, type OpeningBalancesImportTarget } from '../accounting/opening-balances.import-target';
import { formatAmount, replacesOpening } from '../accounting/opening-balances.plan';

/**
 * Expenses dated up to the cut-off of the opening balances
 * (odd/tasks/importador-universal.md §5.3.3, PERLA-E215C point 5; unit u5-41).
 *
 * Como dueño que cargó sus saldos al 31 de diciembre y trae un Excel con
 * gastos de diciembre, quiero que Vendix me diga cuántos son y me pregunte si
 * mis saldos ya los incluyen, para no contar dos veces el gasto y su deuda.
 *
 * One card for the whole import (`table_id = null`), without a suggested
 * answer. The answer carries the cut-off it was given for: with another one
 * it says nothing, neither here nor at the load.
 */

/** What the target needs to know about the opening balances. */
export interface ExpensesOpeningDeps {
  live: Pick<ExpenseOpeningService, 'bookOf' | 'liveOpenings'>;
  /** Read when it is needed: another module may register it later. */
  coming: () => Pick<OpeningBalancesImportTarget, 'comingOpening'> | null;
}

export interface OpeningExpensesCard {
  options: ImportDecisionOption[];
  /** With another cut-off the person is asked again. */
  subject: string;
  details: ImportOpeningExpensesDetails;
}

const answerValue = (answer: ImportOpeningExpensesAnswer, cutoff: string): string => `${answer}:${cutoff}`;

/** The answer of the person and the cut-off it is about; `null` = not answered. */
export function readOpeningExpensesAnswer(value: string | undefined): { answer: ImportOpeningExpensesAnswer; cutoff: string } | null {
  const [answer, cutoff] = (value ?? '').split(':');
  const known = IMPORT_OPENING_EXPENSES_ANSWERS.find((one) => one === answer);
  return known && /^\d{4}-\d{2}-\d{2}$/.test(cutoff ?? '') ? { answer: known, cutoff } : null;
}

export function openingExpensesCard(cutoff: string, count: number, amount: Prisma.Decimal): OpeningExpensesCard {
  const one = count === 1;
  const day = openingDay(cutoff);
  return {
    subject: cutoff,
    options: [
      {
        value: answerValue('included', cutoff),
        label: one ? 'Sí, ya lo incluyen' : 'Sí, ya los incluyen',
        description: `${one ? 'No se carga' : 'No se cargan'}. Lo que todavía debas cárgalo en las cuentas por pagar de apertura, no en Gastos.`,
      },
      {
        value: answerValue('not_included', cutoff),
        label: one ? 'No, no lo incluyen' : 'No, no los incluyen',
        description: `${one ? 'Se carga pendiente. Al aprobarlo' : 'Se cargan pendientes. Al aprobarlos'}, el asiento queda en la fecha del gasto y cambia los saldos de ese día.`,
      },
    ],
    details: {
      message: `Esta importación trae ${one ? '1 gasto' : `${count.toLocaleString('es-CO')} gastos`} por $${formatAmount(amount)} con fecha hasta el ${day}, el corte de tus saldos iniciales. ¿Tus saldos iniciales ya incluyen ${one ? 'este gasto' : 'estos gastos'}?`,
      count,
      amount: amount.toNumber(),
      cutoff_date: cutoff,
    },
  };
}

/** Notice of a row the person said the balances already include. */
export const openingExpenseIncludedText = (cutoff: string): string =>
  `No se carga: dijiste que tus saldos iniciales al ${openingDay(cutoff)} ya incluyen este gasto. Si todavía lo debes, cárgalo en las cuentas por pagar de apertura.`;

/** The balances are not the ones of the review: nothing is loaded or left out on an old answer. */
export const OPENING_EXPENSES_CHANGED =
  'Tus saldos iniciales cambiaron después de que revisaste la importación. Usa «Reintentar filas con error» (o vuelve a subir el archivo, si no se cargó nada) y responde otra vez si ya incluyen este gasto';

/**
 * Cut-off the expenses of this import are compared with. In the preview, also
 * the one of the balances this same import brings, and without the ones they
 * replace; at the load they already went first (`dependsOn`).
 */
export async function openingCutoffOf(
  db: Prisma.TransactionClient,
  prisma: StorePrismaService,
  { live, coming }: ExpensesOpeningDeps,
  tenant: ExpenseBooksTenant,
  run_id: number | null,
): Promise<string | null> {
  const book = await live.bookOf(tenant, db);
  if (!book) return null;
  const openings = await live.liveOpenings(tenant, db);
  if (run_id === null) return lastCutoff(openings.map((o) => o.cutoff));
  const reader = new AccountingTableReader(prisma, 'expenses', () => null);
  const balance = await balanceOfRun(db, reader, tenant.store_id, run_id);
  const brought =
    balance && balance.status !== 'applied'
      ? await coming()?.comingOpening(db, tenant, book.accounting_entity_id, run_id)
      : null;
  return lastCutoff([
    ...openings.filter((o) => !brought || !replacesOpening(balance?.answers.opening_exists, o.entry_id)).map((o) => o.cutoff),
    ...(brought ? [brought.date] : []),
  ]);
}
