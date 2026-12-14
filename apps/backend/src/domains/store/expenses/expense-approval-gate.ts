import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import {
  ApprovalGateInput,
  operationIsGoverned,
} from '../workflows/gates/approval-gate';

/**
 * Flujos P1.3: the approval gate input of an expense (operation
 * `expense.approve`, amount = the expense amount). Null when the expense does
 * not exist in this store.
 *
 * `db` (optional, universal importer u3-15): the caller's transaction, which
 * already holds the expense it just created (not committed yet). That client
 * has no store scope, so the reads then carry the tenant of the request
 * context explicitly. Without it, the scoped client reads as it always did.
 */
export async function expenseApprovalGateInput(
  prisma: StorePrismaService,
  id: number,
  db?: Prisma.TransactionClient,
): Promise<ApprovalGateInput | null> {
  const governedIn = db ? { withoutScope: () => db } : prisma;
  if (!(await operationIsGoverned(governedIn, 'expense.approve'))) return null;
  const reader = db ?? prisma;
  const storeId = RequestContextService.getStoreId();
  const organizationId = RequestContextService.getOrganizationId();
  const expense = await reader.expenses.findFirst({
    where: { id, ...(db ? { store_id: storeId } : {}) },
    select: {
      id: true,
      amount: true,
      description: true,
      expense_categories: { select: { name: true } },
    },
  });
  if (!expense) return null;
  const userId = RequestContextService.getUserId();
  // With `db`, the requester's name is read only inside the organization of
  // the context; without one, it is not read at all (fail closed).
  const requester = userId && (!db || organizationId)
    ? await reader.users.findFirst({
        where: {
          id: userId,
          ...(db ? { organization_id: organizationId } : {}),
        },
        select: { first_name: true, last_name: true },
      })
    : null;
  return {
    operation: 'expense.approve',
    entity_id: expense.id,
    amount: Number(expense.amount),
    context: {
      expense_id: expense.id,
      amount: expense.amount,
      category_name: expense.expense_categories?.name ?? null,
      description: expense.description,
      requested_by: requester
        ? `${requester.first_name ?? ''} ${requester.last_name ?? ''}`.trim()
        : null,
    },
  };
}
