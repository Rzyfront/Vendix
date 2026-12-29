import { Injectable, OnModuleInit } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { ExpenseFlowService } from '../../../expenses/expense-flow/expense-flow.service';
import { ExpenseOpeningService } from '../../../expenses/expense-flow/expense-opening.service';
import { ExpensesService } from '../../../expenses/expenses.service';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { OpeningBalancesImportTarget } from '../accounting/opening-balances.import-target';
import { ExpensesImportTarget } from './expenses.import-target';

/**
 * Registers the expenses target of the universal importer (u3-15, §5.3.3
 * «Gastos»). There is no legacy bulk handler to wrap: the adapter calls the
 * shared writers `ExpensesService.create` / `ExpenseFlowService.cancel` with
 * the additive `{ tx }`.
 *
 * Provider of `ImportsModule` (§16.3: the parent adds the line when it
 * integrates the unit, imports `ExpensesModule` — which already exports its
 * services — and removes `expenses` from `IMPORT_DEFERRED_KINDS`; then
 * `prisma-singleton:audit`).
 */
@Injectable()
export class ExpensesImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly expenses: ExpensesService,
    private readonly expenseFlow: ExpenseFlowService,
    private readonly expenseOpening: ExpenseOpeningService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new ExpensesImportTarget(this.prisma, this.expenses, this.expenseFlow, {
        live: this.expenseOpening,
        coming: () => {
          const opening = this.registry.get('opening_balances');
          return opening instanceof OpeningBalancesImportTarget ? opening : null;
        },
      }),
    );
  }
}
