import { Prisma } from '@prisma/client';
import {
  Injectable,
  NotFoundException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import {
  consumeApproval,
  enforceApproval,
  gateMessage,
  peekApproval,
} from '../../workflows/gates/approval-gate';
import { expenseApprovalGateInput } from '../expense-approval-gate';
import {
  MANUAL_ENTRY_NO_RETRY,
  closedMonthOfPendingEntry,
} from '../../accounting/auto-entries/closed-month-warning.util';
import type { ExpenseWriteOptions } from '../expenses.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { bankAccountAvailableInStoreWhere } from '../../../../common/helpers/bank-account-availability.helper';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { MovementsService } from '../../cash-registers/movements/movements.service';
import { PayExpenseDto } from '../dto/pay-expense.dto';
import type { ApproveExpenseDto } from './approve-expense.dto';
import {
  ExpenseOpeningService,
  expenseBeforeOpeningText,
} from './expense-opening.service';

type ExpenseState =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'paid'
  | 'cancelled'
  | 'refunded';

const VALID_TRANSITIONS: Record<ExpenseState, ExpenseState[]> = {
  pending: ['approved', 'rejected', 'cancelled'],
  approved: ['paid', 'cancelled'],
  rejected: [],
  paid: ['refunded'],
  cancelled: [],
  refunded: [],
};

const EXPENSE_INCLUDE = {
  expense_categories: true,
  created_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  approved_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  refunded_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  bank_account: { select: { id: true, name: true, bank_name: true } },
};

/** `cash_register_movements.source_type` of the drawer money of an expense. */
export const EXPENSE_CASH_MOVEMENT_SOURCE = 'expense';

@Injectable()
export class ExpenseFlowService {
  private readonly logger = new Logger(ExpenseFlowService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly event_emitter: EventEmitter2,
    private readonly movements: MovementsService,
    private readonly opening: ExpenseOpeningService,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  private async getExpense(id: number) {
    const expense = await this.prisma.expenses.findFirst({
      where: { id },
      include: EXPENSE_INCLUDE,
    });

    if (!expense) {
      throw new NotFoundException(`Expense #${id} not found`);
    }

    return expense;
  }

  private validateTransition(
    currentState: string,
    targetState: ExpenseState,
  ): void {
    const validTargets = VALID_TRANSITIONS[currentState as ExpenseState] || [];
    if (!validTargets.includes(targetState)) {
      throw new ConflictException(
        `Invalid state transition: cannot change from '${currentState}' to '${targetState}'. ` +
          `Valid transitions from '${currentState}': [${validTargets.join(', ') || 'none (terminal state)'}]`,
      );
    }
  }

  /**
   * Si aprobar este gasto está frenado por un flujo, sin pedir nada todavía:
   * `held` es el motivo que lo impide y `will_request` avisa que intentarlo
   * solo enviaría la solicitud de aprobación. `opening_cutoff` es el corte de
   * los saldos iniciales que la persona tiene que confirmar antes.
   */
  async previewApproval(id: number): Promise<{
    held: string | null;
    will_request: boolean;
    opening_cutoff: string | null;
  }> {
    const opening_cutoff = await this.openingCutoff(await this.getExpense(id));
    const gateInput = await expenseApprovalGateInput(this.prisma, id);
    if (!gateInput) return { held: null, will_request: false, opening_cutoff };
    const decision = await peekApproval(this.prisma, gateInput);
    return {
      held:
        decision.status === 'pending' || decision.status === 'rejected'
          ? await gateMessage(this.prisma, decision.gate)
          : null,
      will_request: decision.status === 'would_request',
      opening_cutoff,
    };
  }

  private async openingCutoff(expense: {
    id: number;
    expense_date: Date;
  }): Promise<string | null> {
    const { store_id, organization_id } = this.getContext();
    if (!store_id || !organization_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return this.opening.cutoffToConfirm(expense, { store_id, organization_id });
  }

  /**
   * `opening_cutoff`: la persona vio que el gasto importado es anterior a ese
   * corte de sus saldos iniciales y confirmó que no está incluido (u5-41).
   */
  async approve(id: number, { opening_cutoff }: ApproveExpenseDto = {}) {
    const expense = await this.getExpense(id);
    const context = this.getContext();

    this.validateTransition(expense.state, 'approved');

    // Antes del flujo: sin confirmar no se abre ni se gasta ninguna solicitud.
    const cutoff = await this.openingCutoff(expense);
    if (cutoff !== null && cutoff !== opening_cutoff) {
      throw new VendixHttpException(
        ErrorCodes.EXPENSE_BEFORE_OPENING_BALANCE,
        expenseBeforeOpeningText(cutoff),
        { opening_cutoff: cutoff },
      );
    }

    // Flujos P1.3: a governed expense waits for its request (409 while
    // pending, from any route). An approval is used once, with the write.
    const gateInput = await expenseApprovalGateInput(this.prisma, id);
    const gate = gateInput
      ? await enforceApproval(this.prisma, gateInput)
      : ({ status: 'free' } as const);

    const approve = async (tx: Prisma.TransactionClient) => {
      await consumeApproval(tx, gate);
      const approved = await tx.expenses.update({
        where: { id },
        data: {
          state: 'approved',
          approved_by_user_id: context.user_id,
          approved_at: new Date(),
        },
        include: EXPENSE_INCLUDE,
      });
      await recordTriggerEvent(tx, 'expense.approved', {
        store_id: context.store_id,
        expense_id: approved.id,
        amount: approved.amount,
        category_id: approved.category_id,
      });
      return approved;
    };
    const updated: Awaited<ReturnType<typeof approve>> =
      await this.prisma.$transaction(approve);

    this.logger.log(`Expense #${id} approved by user #${context.user_id}`);

    // Emit event for Accounting AutoEntryService to create automatic journal entries.
    // QUI-1419: se espera el asiento para poder avisar si su mes está cerrado.
    try {
      await this.event_emitter.emitAsync('expense.approved', {
        expense_id: updated.id,
        organization_id: context.organization_id,
        store_id: context.store_id,
        amount: updated.amount,
        category_id: updated.category_id,
        expense_date: updated.expense_date,
      });
    } catch (error) {
      this.logger.error(
        `Expense #${id}: a listener of its approval failed: ${(error as Error).message}`,
      );
    }
    // Bug 5 — evento cross-domain adicional para invalidación de cache del
    // dashboard. NO reemplaza a expense.approved; ambos coexisten (listener
    // contable y listener de analytics escuchan eventos distintos).
    this.event_emitter.emit('expense.state_changed', {
      expense_id: updated.id,
      store_id: context.store_id,
      organization_id: context.organization_id,
      new_state: updated.state,
    });

    const closed_month = context.organization_id
      ? await closedMonthOfPendingEntry(this.prisma, {
          organization_id: context.organization_id,
          source_type: 'expense.approved',
          source_id: updated.id,
        })
      : null;
    return {
      ...updated,
      ...(closed_month && {
        accounting_warnings: [
          `El gasto quedó aprobado, pero ${closed_month} está cerrado en Contabilidad y su asiento quedó pendiente. ` +
            `Si se puede, reabre ese mes y pídele a Vex, o a Soporte (en Ayuda) si no tienes Vex, que reintente el asiento, o cancela el gasto y regístralo con una fecha de un mes abierto.`,
        ],
      }),
    };
  }

  async reject(id: number, reason?: string) {
    const expense = await this.getExpense(id);
    const context = this.getContext();

    this.validateTransition(expense.state, 'rejected');

    // Flujos P1.3: a rejected approval request keeps its reason in the notes.
    const note = reason?.trim()
      ? `Rechazado: ${reason.trim().slice(0, 500)}`
      : null;
    const updated = await this.prisma.expenses.update({
      where: { id },
      data: {
        state: 'rejected',
        approved_by_user_id: context.user_id,
        ...(note && {
          notes: expense.notes ? `${expense.notes}\n${note}` : note,
        }),
      },
      include: EXPENSE_INCLUDE,
    });

    this.logger.log(`Expense #${id} rejected by user #${context.user_id}`);
    return updated;
  }

  /** QUI-1423: de dónde puede salir el dinero de un gasto en esta tienda. */
  async paymentSources() {
    const { store_id, organization_id } = this.getContext();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const [register_enabled, sessions, accounts] = await Promise.all([
      this.movements.isCashRegisterEnabled(this.prisma, store_id),
      this.movements.operableOpenSessions(this.prisma, store_id),
      this.prisma.bank_accounts.findMany({
        where: {
          status: 'active',
          ...bankAccountAvailableInStoreWhere(store_id, organization_id),
        },
        select: { id: true, name: true, bank_name: true, account_number: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return {
      cash: { register_enabled, sessions: register_enabled ? sessions : [] },
      bank_accounts: accounts.map((account) => ({
        id: account.id,
        name: account.name,
        bank_name: account.bank_name,
        last4: account.account_number.trim().slice(-4) || null,
      })),
    };
  }

  /** La cuenta de la que salió el pago; obligatoria si la tienda tiene cuentas. */
  async resolveBankAccount(
    bank_account_id: number | undefined,
  ): Promise<number | null> {
    const { store_id, organization_id } = this.getContext();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const available = {
      status: 'active' as const,
      ...bankAccountAvailableInStoreWhere(store_id, organization_id),
    };
    const account = await this.prisma.bank_accounts.findFirst({
      where: { ...available, ...(bank_account_id && { id: bank_account_id }) },
      select: { id: true },
    });
    if (bank_account_id) {
      if (!account) {
        throw new VendixHttpException(
          ErrorCodes.EXPENSE_PAY_BANK_ACCOUNT_INVALID,
        );
      }
      return account.id;
    }
    if (account) {
      throw new VendixHttpException(
        ErrorCodes.EXPENSE_PAY_BANK_ACCOUNT_REQUIRED,
      );
    }
    return null;
  }

  /**
   * La caja abierta que mueve este gasto: la elegida; si no, la propia; si no,
   * la única que la persona puede operar. Con varias ajenas hay que elegir.
   * `null` = la tienda no usa cajas: no hay movimiento que registrar.
   */
  async resolveCashSession(
    chosen?: number,
    preferred?: number,
  ): Promise<number | null> {
    const { store_id } = this.getContext();
    if (!store_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    if (!(await this.movements.isCashRegisterEnabled(this.prisma, store_id))) {
      return null;
    }
    if (chosen) return chosen;
    const sessions = await this.movements.operableOpenSessions(
      this.prisma,
      store_id,
    );
    const session =
      sessions.find(({ id }) => id === preferred) ??
      sessions.find(({ is_own }) => is_own) ??
      (sessions.length === 1 ? sessions[0] : undefined);
    if (session) return session.id;
    throw new VendixHttpException(
      sessions.length
        ? ErrorCodes.EXPENSE_CASH_SESSION_CHOICE_REQUIRED
        : ErrorCodes.EXPENSE_CASH_SESSION_REQUIRED,
    );
  }

  /** Cambia el estado solo si nadie lo cambió antes (doble clic, otra pantalla). */
  private async transition(
    tx: Prisma.TransactionClient,
    id: number,
    from: ExpenseState,
    data: Prisma.expensesUncheckedUpdateInput,
  ) {
    try {
      return await tx.expenses.update({
        where: { id, state: from },
        data,
        include: EXPENSE_INCLUDE,
      });
    } catch (error) {
      if ((error as { code?: string } | null)?.code === 'P2025') {
        throw new ConflictException(
          'El gasto ya cambió de estado. Actualiza la lista e intenta de nuevo.',
        );
      }
      throw error;
    }
  }

  /**
   * `payment` dice de dónde salió el dinero (QUI-1423). Sin él (un flujo
   * automático, donde no hay a quién preguntar), en la tienda que usa cajas
   * queda como «otro medio»: va a la cuenta por legalizar y no a Caja, porque
   * ninguna caja tuvo la salida. Sin cajas se contabiliza como siempre.
   */
  async pay(id: number, payment?: PayExpenseDto) {
    const expense = await this.getExpense(id);
    const context = this.getContext();

    this.validateTransition(expense.state, 'paid');

    const source =
      payment?.payment_source ??
      (context.store_id &&
      (await this.movements.isCashRegisterEnabled(
        this.prisma,
        context.store_id,
      ))
        ? 'other'
        : null);
    const bank_account_id =
      source === 'bank'
        ? await this.resolveBankAccount(payment?.bank_account_id)
        : null;
    const cash_session_id =
      source === 'cash'
        ? await this.resolveCashSession(payment?.cash_session_id)
        : null;

    // `paid_at` es el instante real en que el dinero salió de la caja. El
    // dashboard en base caja resta el gasto por ESTE instante, no por
    // `expense_date` (fecha del documento) ni por `approved_at` (autorización).
    // Es columna de instante: se guarda en UTC y el bucketing por día lo hace
    // la capa de analítica con el timezone de la tienda.
    const updated = await this.prisma.$transaction(async (tx) => {
      const paid = await this.transition(tx, id, 'approved', {
        state: 'paid',
        paid_at: new Date(),
        ...(source && { payment_source: source, bank_account_id }),
      });
      if (cash_session_id) {
        await this.recordCashMovement(tx, paid, 'out', cash_session_id);
      }
      // Flujos P1.1: expense.paid in the same transaction
      await recordTriggerEvent(tx, 'expense.paid', {
        store_id: context.store_id,
        expense_id: paid.id,
        amount: paid.amount,
        category_id: paid.category_id,
      });
      return paid;
    });

    this.logger.log(
      `Expense #${id} marked as paid by user #${context.user_id}`,
    );

    // Emit event for Accounting AutoEntryService to create automatic journal entries.
    // QUI-1419: se espera el asiento para avisar si quedó pendiente por un mes cerrado.
    try {
      await this.event_emitter.emitAsync('expense.paid', {
        expense_id: updated.id,
        organization_id: context.organization_id,
        store_id: context.store_id,
        amount: updated.amount,
        paid_at: updated.paid_at,
        ...(source && { payment_source: source, bank_account_id }),
      });
    } catch (error) {
      this.logger.error(
        `Expense #${id}: a listener of its payment failed: ${(error as Error).message}`,
      );
    }
    // Bug 5 — invalidación de cache del dashboard.
    this.event_emitter.emit('expense.state_changed', {
      expense_id: updated.id,
      store_id: context.store_id,
      organization_id: context.organization_id,
      new_state: updated.state,
    });

    const closed_month = context.organization_id
      ? await closedMonthOfPendingEntry(
          this.prisma,
          {
            organization_id: context.organization_id,
            source_type: 'expense.paid',
            source_id: updated.id,
          },
          'expense.approved',
        )
      : null;
    return {
      ...updated,
      ...(closed_month && {
        accounting_warnings: [
          `El gasto quedó pagado, pero ${closed_month} está cerrado en Contabilidad y su asiento quedó pendiente. ` +
            `Si se puede, reabre ese mes y pídele a Vex, o a Soporte (en Ayuda) si no tienes Vex, que reintente los asientos pendientes de este gasto, o pide a tu contador que lo registre en un mes abierto. ${MANUAL_ENTRY_NO_RETRY}`,
        ],
      }),
    };
  }

  /**
   * Cancels an expense.
   *
   * `options.tx` (optional, universal importer u3-15, §5.3.3 «Deshace»): the
   * caller's transaction (the undo's Serializable one, unscoped). Then ONLY
   * `pending → cancelled` is allowed, written in that transaction with the
   * store of the request context explicit, and nothing is emitted: a pending
   * expense has no journal entry to reverse and no figure of the financial
   * analytics, and an event fired before the caller commits would act on
   * data that may still roll back. Any other state is a 409 and writes
   * nothing. Without `tx`, it behaves exactly as before.
   */
  async cancel(id: number, options: ExpenseWriteOptions = {}) {
    if (options.tx) return this.cancelPendingInTransaction(id, options.tx);
    const expense = await this.getExpense(id);
    const context = this.getContext();

    this.validateTransition(expense.state, 'cancelled');

    // Si alguien lo pagó mientras tanto, gana el pago: su salida ya está en la caja.
    const updated = await this.prisma.$transaction((tx) =>
      this.transition(tx, id, expense.state as ExpenseState, {
        state: 'cancelled',
      }),
    );

    this.logger.log(`Expense #${id} cancelled by user #${context.user_id}`);

    if (expense.state === 'approved') {
      this.event_emitter.emit('expense.cancelled', {
        expense_id: updated.id,
        organization_id: context.organization_id,
        store_id: context.store_id,
        amount: updated.amount,
        expense_date: updated.expense_date,
      });
    }
    // Bug 5 — invalidación de cache del dashboard (cubre refund también).
    this.event_emitter.emit('expense.state_changed', {
      expense_id: updated.id,
      store_id: context.store_id,
      organization_id: context.organization_id,
      new_state: updated.state,
    });

    return updated;
  }

  private async cancelPendingInTransaction(
    id: number,
    tx: Prisma.TransactionClient,
  ) {
    const context = this.getContext();
    const storeId = context.store_id;
    if (!storeId) {
      throw new Error('ExpenseFlowService.cancel with tx needs a store in the request context');
    }
    const expense = await tx.expenses.findFirst({
      where: { id, store_id: storeId },
      select: { id: true, state: true },
    });
    if (!expense) {
      throw new NotFoundException(`Expense #${id} not found`);
    }
    if (expense.state !== 'pending') {
      throw new ConflictException(
        `Cannot cancel expense in '${expense.state}' state here. Only pending expenses can be cancelled inside a transaction.`,
      );
    }
    // Conditional on the state: a concurrent approval wins, nothing changes.
    const { count } = await tx.expenses.updateMany({
      where: { id, store_id: storeId, state: 'pending' },
      data: { state: 'cancelled' },
    });
    if (count === 0) {
      throw new ConflictException(
        `Expense #${id} is no longer pending and was not cancelled.`,
      );
    }

    // The import undo may run without a user in the context (engine-set store).
    this.logger.log(
      `Expense #${id} cancelled ${context.user_id ? `by user #${context.user_id}` : 'by the system (no user in context)'}`,
    );

    return tx.expenses.findFirstOrThrow({
      where: { id, store_id: storeId },
      include: EXPENSE_INCLUDE,
    });
  }

  async refund(id: number, reason: string, chosen_session_id?: number) {
    const expense = await this.getExpense(id);
    const context = this.getContext();

    this.validateTransition(expense.state, 'refunded');

    // QUI-1423: el dinero vuelve a donde salió. Si fue de una caja, entra a la
    // misma si sigue abierta, o a la que la persona elija o tenga abierta.
    const cash_out =
      expense.payment_source === 'cash'
        ? await this.prisma.cash_register_movements.findFirst({
            where: {
              source_type: EXPENSE_CASH_MOVEMENT_SOURCE,
              source_id: id,
              type: 'cash_out',
            },
            select: { session_id: true },
          })
        : null;
    // Sin salida de caja (la tienda no usaba cajas) no hay nada que devolverle.
    const cash_session_id = cash_out
      ? await this.resolveCashSession(chosen_session_id, cash_out.session_id)
      : null;

    const updated = await this.prisma.$transaction(async (tx) => {
      const refunded = await this.transition(tx, id, 'paid', {
        state: 'refunded',
        refunded_at: new Date(),
        refunded_by_user_id: context.user_id,
        refund_reason: reason,
      });
      if (cash_session_id) {
        await this.recordCashMovement(tx, refunded, 'in', cash_session_id);
      }
      return refunded;
    });

    this.logger.log(
      `Expense #${id} refunded by user #${context.user_id}. Reason: ${reason}`,
    );

    this.event_emitter.emit('expense.refunded', {
      expense_id: updated.id,
      organization_id: context.organization_id,
      store_id: context.store_id,
      amount: updated.amount,
      refunded_at: updated.refunded_at,
      ...(updated.payment_source && {
        payment_source: updated.payment_source,
        bank_account_id: updated.bank_account_id,
      }),
    });

    return updated;
  }

  /**
   * Entrada o salida en la caja abierta, en la misma transacción del gasto. No
   * emite `cash_register.movement`: el asiento es el del propio gasto.
   */
  private async recordCashMovement(
    tx: Prisma.TransactionClient,
    expense: { id: number; amount: Prisma.Decimal; description: string | null },
    direction: 'in' | 'out',
    session_id: number,
  ): Promise<void> {
    const context = this.getContext();
    const label = direction === 'out' ? 'Pago de gasto' : 'Reembolso de gasto';
    await this.movements.recordModuleCashMovement(tx, {
      store_id: context.store_id!,
      user_id: context.user_id!,
      direction,
      amount: Number(expense.amount),
      payment_method: 'cash',
      source_type: EXPENSE_CASH_MOVEMENT_SOURCE,
      source_id: expense.id,
      session_id,
      reference: `Gasto #${expense.id}`,
      notes: expense.description
        ? `${label}: ${expense.description}`
        : `${label} #${expense.id}`,
    });
  }

  getValidTransitions(currentState: string): ExpenseState[] {
    return VALID_TRANSITIONS[currentState as ExpenseState] || [];
  }
}
