import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { CreateExpenseDto } from './dto/create-expense.dto';
import { UpdateExpenseDto } from './dto/update-expense.dto';
import { QueryExpenseDto } from './dto/query-expense.dto';
import { CreateExpenseCategoryDto } from './dto/create-category.dto';
import { UpdateExpenseCategoryDto } from './dto/update-category.dto';
import {
  assertChangedAccountCode,
  assertEntityAccountCode,
  assertOrganizationWideAccountCode,
  EXPENSE_CATEGORY_ACCOUNT_RULE,
} from '../accounting/shared/entity-account-code';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveLocalDateOnlyRange,
  resolveStoreTimezone,
} from '../../../common/utils/store-timezone.util';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import { requestApproval } from '../workflows/gates/approval-gate';
import { expenseApprovalGateInput } from './expense-approval-gate';

/** Options of the shared expense writers (universal importer u3-15). */
export interface ExpenseWriteOptions {
  /** Caller's transaction (unscoped client): write in it, never open another. */
  tx?: Prisma.TransactionClient;
}

/**
 * `requestApproval` takes a root client and opens its own `$transaction` for
 * the new gate and its outbox row. Inside the caller's transaction that
 * becomes a SAVEPOINT of it: the gate commits or rolls back with the
 * expense, and a unique violation of a concurrent opener (the gate retries
 * on it) rolls back only the savepoint, leaving the caller's transaction
 * usable.
 *
 * Only the interactive (callback) form is supported: the array form, or any
 * transaction option (isolation, timeout), cannot be honoured inside the
 * caller's transaction, so it fails loudly instead of being ignored. If the
 * ROLLBACK TO SAVEPOINT itself fails (the caller's transaction is already
 * aborted), the original error is the one that propagates.
 *
 * Exported for its unit spec (u3-15).
 */
export function transactionGateRoot(tx: Prisma.TransactionClient) {
  // Savepoint names only need to be unique inside this transaction.
  let savepoints = 0;
  const nested = async <T>(
    fn: (db: Prisma.TransactionClient) => Promise<T>,
    ...rest: unknown[]
  ): Promise<T> => {
    if (typeof fn !== 'function' || rest.some((arg) => arg !== undefined)) {
      throw new Error(
        'transactionGateRoot only supports $transaction(callback) without options inside the caller transaction',
      );
    }
    savepoints += 1;
    const savepoint = `expense_gate_${savepoints}`;
    await tx.$executeRawUnsafe(`SAVEPOINT ${savepoint}`);
    try {
      const result = await fn(tx);
      await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      } catch {
        // The original failure is the meaningful one.
      }
      throw error;
    }
  };
  const client = new Proxy(tx, {
    get: (target, prop) => {
      if (prop === '$transaction') return nested;
      const value: unknown = Reflect.get(target, prop);
      // Methods keep the real client as `this`.
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { withoutScope: () => client };
}

@Injectable()
export class ExpensesService {
  private readonly logger = new Logger(ExpensesService.name);

  constructor(private readonly prisma: StorePrismaService) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  /**
   * Inclusive filter for the DATE-ONLY column `expense_date` (naive midnight).
   * Accepts a single bound; each bound is a whole local day built with
   * `resolveLocalDateOnlyRange` (start of day for date_from, 23:59:59.999 for date_to).
   */
  private async buildExpenseDateFilter(
    date_from?: string,
    date_to?: string,
  ): Promise<Prisma.DateTimeFilter | undefined> {
    if (!date_from && !date_to) return undefined;

    const store_id = this.getContext().store_id;
    const tz = store_id
      ? await resolveStoreTimezone(this.prisma, store_id)
      : DEFAULT_STORE_TIMEZONE;
    const filter: Prisma.DateTimeFilter = {};
    if (date_from) {
      filter.gte = resolveLocalDateOnlyRange(
        { date_from, date_to: date_from },
        tz,
      ).startDate;
    }
    if (date_to) {
      filter.lte = resolveLocalDateOnlyRange(
        { date_from: date_to, date_to },
        tz,
      ).endDate;
    }
    return filter;
  }

  async findAll(query: QueryExpenseDto) {
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      state,
      category_id,
      date_from,
      date_to,
    } = query;

    const skip = (page - 1) * limit;

    const expense_date = await this.buildExpenseDateFilter(date_from, date_to);

    const where: Prisma.expensesWhereInput = {
      ...(search && {
        OR: [
          { description: { contains: search, mode: 'insensitive' as const } },
          { notes: { contains: search, mode: 'insensitive' as const } },
        ],
      }),
      ...(state && { state: state as any }),
      ...(category_id && { category_id }),
      ...(expense_date && {
        expense_date, // tz-audit:date-only — business-date; ventana de resolveLocalDateOnlyRange
      }),
    };

    const [data, total] = await Promise.all([
      this.prisma.expenses.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: {
          expense_categories: {
            select: { id: true, name: true, color: true },
          },
          created_by_user: {
            select: { id: true, first_name: true, last_name: true },
          },
          approved_by_user: {
            select: { id: true, first_name: true, last_name: true },
          },
          bank_account: { select: { id: true, name: true, bank_name: true } },
        },
      }),
      this.prisma.expenses.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    const expense = await this.prisma.expenses.findFirst({
      where: { id },
      include: {
        expense_categories: true,
        created_by_user: {
          select: { id: true, first_name: true, last_name: true, email: true },
        },
        approved_by_user: {
          select: { id: true, first_name: true, last_name: true, email: true },
        },
        bank_account: { select: { id: true, name: true, bank_name: true } },
      },
    });

    if (!expense) {
      throw new VendixHttpException(ErrorCodes.INV_FIND_001);
    }

    return expense;
  }

  /**
   * Creates a `pending` expense with its items and the `expense.created`
   * trigger; when a flow governs expenses, asks its approval.
   *
   * `options.tx` (optional, universal importer u3-15, §5.3.3): the caller's
   * transaction. The expense, its items and the trigger are written in it
   * (no transaction of its own: Prisma does not nest), and the approval
   * request opens in the SAME transaction, so a rollback of the caller
   * leaves neither the expense nor its request. That client has no store
   * scope: the store and organization come from the request context and go
   * explicit. Without `tx`, it behaves exactly as before.
   */
  async create(createExpenseDto: CreateExpenseDto, options: ExpenseWriteOptions = {}) {
    const { category_id, items, ...data } = createExpenseDto;
    const context = this.getContext();
    const { tx } = options;
    if (tx && (!context.store_id || !context.organization_id)) {
      throw new Error('ExpensesService.create with tx needs a store and an organization in the request context');
    }

    if (category_id) {
      const category = tx
        ? await tx.expense_categories.findFirst({
            where: { id: category_id, organization_id: context.organization_id },
          })
        : await this.prisma.expense_categories.findFirst({
            where: {
              id: category_id,
              ...this.prisma.organizationWhere,
            },
          });

      if (!category) {
        throw new VendixHttpException(
          ErrorCodes.INV_FIND_001,
          'La categoría elegida ya no existe. Elige otra o deja el gasto sin categoría.',
        );
      }
    }

    const write = async (db: Prisma.TransactionClient) => {
      const created = await db.expenses.create({
        data: {
          ...data,
          amount: new Prisma.Decimal(data.amount),
          store_id: context.store_id,
          organization_id: context.organization_id,
          category_id,
          created_by_user_id: context.user_id,
          expense_date: new Date(createExpenseDto.expense_date),
          expense_items: items?.length
            ? {
                create: items.map((it, idx) => ({
                  description: it.description,
                  quantity: new Prisma.Decimal(it.quantity),
                  unit_price: new Prisma.Decimal(it.unit_price),
                  amount: new Prisma.Decimal(it.amount),
                  line_index: it.line_index ?? idx,
                })),
              }
            : undefined,
        } as Prisma.expensesUncheckedCreateInput,
        include: {
          expense_categories: true,
          expense_items: { orderBy: { line_index: 'asc' } },
          created_by_user: {
            select: { id: true, first_name: true, last_name: true },
          },
        },
      });
      // Flujos P1.1: expense.created in the same transaction
      await recordTriggerEvent(db, 'expense.created', {
        store_id: created.store_id,
        expense_id: created.id,
        amount: created.amount,
        category_id: created.category_id,
        description: created.description,
      });
      return created;
    };

    if (tx) {
      const expense = await write(tx);
      // Same gate as below, read and opened inside the caller's transaction.
      const gateInput = await expenseApprovalGateInput(this.prisma, expense.id, tx);
      if (gateInput) await requestApproval(transactionGateRoot(tx), gateInput);
      return expense;
    }

    const expense = await this.prisma.$transaction(write);

    // Flujos P1.3: an expense a flow governs is born held until its request
    // is approved; `ExpenseFlowService.approve` enforces it.
    // QUI-1270: the expense is already committed here. Failing the response
    // would tell the person it was not saved and make them save it twice; the
    // hold does not depend on this call, `approve` opens the request itself.
    try {
      const gateInput = await expenseApprovalGateInput(this.prisma, expense.id);
      if (gateInput) await requestApproval(this.prisma, gateInput);
    } catch (error) {
      this.logger.error(
        `Expense #${expense.id} was saved but its approval request failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        error instanceof Error ? error.stack : undefined,
      );
    }

    return expense;
  }

  async update(id: number, updateExpenseDto: UpdateExpenseDto) {
    const expense = await this.findOne(id);

    // Only allow editing expenses in pending state
    if (expense.state !== 'pending') {
      throw new ConflictException(
        `Cannot edit expense in '${expense.state}' state. Only pending expenses can be edited.`,
      );
    }

    const { category_id, ...data } = updateExpenseDto;

    if (category_id) {
      const category = await this.prisma.expense_categories.findFirst({
        where: {
          id: category_id,
          ...this.prisma.organizationWhere,
        },
      });

      if (!category) {
        throw new VendixHttpException(ErrorCodes.INV_FIND_001);
      }
    }

    const updated = await this.prisma.expenses.update({
      where: { id },
      data: {
        ...data,
        ...(data.amount && { amount: new Prisma.Decimal(data.amount) }),
        ...(category_id && { category_id }),
        ...(data.expense_date && { expense_date: new Date(data.expense_date) }),
      },
      include: {
        expense_categories: true,
        created_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
        approved_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
      },
    });

    return updated;
  }

  async approve(id: number) {
    const expense = await this.findOne(id);
    const context = this.getContext();

    if (expense.state !== 'pending') {
      throw new ConflictException('Expense can only be approved when pending');
    }

    return this.prisma.expenses.update({
      where: { id },
      data: {
        state: 'approved',
        approved_by_user_id: context.user_id,
        approved_at: new Date(),
      },
      include: {
        expense_categories: true,
        created_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
        approved_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
      },
    });
  }

  async reject(id: number) {
    const expense = await this.findOne(id);
    const context = this.getContext();

    if (expense.state !== 'pending') {
      throw new ConflictException('Expense can only be rejected when pending');
    }

    // Fix: reject should NOT set approved_at (semantically incorrect)
    return this.prisma.expenses.update({
      where: { id },
      data: {
        state: 'rejected',
        approved_by_user_id: context.user_id,
      },
      include: {
        expense_categories: true,
        created_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
        approved_by_user: {
          select: { id: true, first_name: true, last_name: true },
        },
      },
    });
  }

  async remove(id: number) {
    const expense = await this.findOne(id);

    // Only allow deleting expenses in pending or rejected state
    if (!['pending', 'rejected'].includes(expense.state)) {
      throw new ConflictException(
        `Cannot delete expense in '${expense.state}' state. Only pending or rejected expenses can be deleted. Use cancel instead.`,
      );
    }

    await this.prisma.expenses.delete({
      where: { id },
    });
  }

  async getExpensesSummary(date_from?: string, date_to?: string) {
    const expense_date = await this.buildExpenseDateFilter(date_from, date_to);
    const where: Prisma.expensesWhereInput = {
      ...(expense_date && {
        expense_date, // tz-audit:date-only — business-date; ventana de resolveLocalDateOnlyRange
      }),
    };

    // Aggregate totals for approved+paid expenses
    const approvedPaidWhere: Prisma.expensesWhereInput = {
      ...where,
      state: { in: ['approved', 'paid'] },
    };

    const [summary, expensesByCategory, countsByState] = await Promise.all([
      this.prisma.expenses.aggregate({
        where: approvedPaidWhere,
        _sum: { amount: true },
        _count: { id: true },
      }),
      this.prisma.expenses.groupBy({
        by: ['category_id'],
        where: approvedPaidWhere,
        _sum: { amount: true },
        _count: { id: true },
      }),
      // Count by state (all states, for dashboard cards)
      this.prisma.expenses.groupBy({
        by: ['state'],
        where,
        _count: { id: true },
      }),
    ]);

    const context = this.getContext();

    const categories = await this.prisma.expense_categories.findMany({
      where: {
        id: {
          in: expensesByCategory
            .map((item) => item.category_id)
            .filter((id): id is number => id !== null),
        },
        organization_id: context.organization_id,
      },
    });

    const categorySummary = expensesByCategory.map((item) => {
      const category = categories.find((cat) => cat.id === item.category_id);
      return {
        category_id: item.category_id,
        category_name: category?.name || 'Uncategorized',
        color: category?.color || '#6b7280',
        total_amount: item._sum.amount || 0,
        count: item._count.id,
      };
    });

    // Build counts_by_state map
    const counts_by_state: Record<string, number> = {
      pending: 0,
      approved: 0,
      rejected: 0,
      paid: 0,
      cancelled: 0,
      refunded: 0,
    };
    for (const row of countsByState) {
      if (row.state) {
        counts_by_state[row.state] = row._count.id;
      }
    }

    return {
      total_amount: summary._sum.amount || 0,
      total_count: summary._count.id,
      counts_by_state,
      category_breakdown: categorySummary,
    };
  }

  // --- Categories Management ---

  async findAllCategories() {
    const categories = await this.prisma.expense_categories.findMany({
      where: this.prisma.organizationWhere,
      orderBy: { name: 'asc' },
    });
    return this.withAccountNames(categories);
  }

  /**
   * r6 H9 — show «513530 · Arrendamientos», not the bare code. The store
   * scoped `chart_of_accounts` is the PUC this store posts to (its fiscal
   * entity plus legacy rows), the same one the save validates against.
   */
  private async withAccountNames<T extends { account_code: string | null }>(
    categories: T[],
  ): Promise<Array<T & { account_name: string | null }>> {
    const codes = [
      ...new Set(
        categories
          .map((c) => c.account_code)
          .filter((code): code is string => !!code),
      ),
    ];
    const names = new Map<string, string>();
    if (codes.length > 0) {
      const accounts = await this.prisma.chart_of_accounts.findMany({
        where: { code: { in: codes } },
        select: { code: true, name: true },
        orderBy: [{ accepts_entries: 'desc' }, { is_active: 'desc' }],
      });
      for (const account of accounts) {
        if (!names.has(account.code)) names.set(account.code, account.name);
      }
    }
    return categories.map((c) => ({
      ...c,
      account_name: c.account_code ? (names.get(c.account_code) ?? null) : null,
    }));
  }

  async createCategory(data: CreateExpenseCategoryDto) {
    const organization_id = this.getContext().organization_id;
    if (!organization_id) {
      throw new VendixHttpException(ErrorCodes.ORG_CONTEXT_001);
    }
    const account_code = await assertEntityAccountCode(
      this.prisma,
      organization_id,
      data.account_code,
      EXPENSE_CATEGORY_ACCOUNT_RULE,
    );
    // r3 H8: expense categories are organization-wide: the account posts in
    // the chart of every store, so it must be the same account in all.
    await assertOrganizationWideAccountCode(
      this.prisma,
      organization_id,
      account_code,
      EXPENSE_CATEGORY_ACCOUNT_RULE,
    );
    const created = await this.prisma.expense_categories.create({
      data: {
        ...data,
        account_code,
        organization_id,
      },
    });
    const [row] = await this.withAccountNames([created]);
    return row;
  }

  async updateCategory(id: number, data: UpdateExpenseCategoryDto) {
    const category = await this.prisma.expense_categories.findFirst({
      where: {
        id,
        ...this.prisma.organizationWhere,
      },
    });

    if (!category) {
      throw new VendixHttpException(ErrorCodes.INV_FIND_001);
    }

    const update: UpdateExpenseCategoryDto = { ...data };
    // r7 H7: only a CHANGED account is validated (a store renaming a shared
    // category does not need the account in its own plan).
    const account_code = await assertChangedAccountCode(
      data.account_code,
      (category as { account_code?: string | null }).account_code,
      async (code) => {
        const checked = await assertEntityAccountCode(
          this.prisma,
          category.organization_id,
          code,
          EXPENSE_CATEGORY_ACCOUNT_RULE,
        );
        await assertOrganizationWideAccountCode(
          this.prisma,
          category.organization_id,
          checked,
          EXPENSE_CATEGORY_ACCOUNT_RULE,
        );
        return checked;
      },
    );
    if (account_code !== undefined) update.account_code = account_code;

    const updated = await this.prisma.expense_categories.update({
      where: { id },
      data: update,
    });
    const [row] = await this.withAccountNames([updated]);
    return row;
  }

  async removeCategory(id: number) {
    const category = await this.prisma.expense_categories.findFirst({
      where: {
        id,
        ...this.prisma.organizationWhere,
      },
    });

    if (!category) {
      throw new VendixHttpException(ErrorCodes.INV_FIND_001);
    }

    // Check if used
    const usageCount = await this.prisma.expenses.count({
      where: { category_id: id },
    });

    if (usageCount > 0) {
      throw new ConflictException(
        'Cannot delete category with associated expenses',
      );
    }

    await this.prisma.expense_categories.delete({
      where: { id },
    });
  }
}
