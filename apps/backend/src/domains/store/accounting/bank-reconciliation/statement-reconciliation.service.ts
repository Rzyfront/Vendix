import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  BANK_ACCOUNT_AVAILABILITY_SELECT,
  BankAccountPolicy,
  bankAccountAvailableInStoreWhere,
  canViewAllOrganizationBankAccounts,
} from '../../../../common/helpers/bank-account-availability.helper';
import {
  DEFAULT_STORE_TIMEZONE,
  localDateString,
  resolveLocalDateRange,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import {
  REPORT_ENTRY_STATUSES,
  lineStoreOf,
  storeLineWhere,
} from '../reports/accounting-reports.service';
import { BankAccountsService } from './bank-accounts.service';
import {
  BankReconciliationAccessService,
  ReconciliationBasis,
} from './bank-reconciliation-access.service';
import { METHODS_WITHOUT_BANK_ACCOUNT } from './unassigned-payments.service';
import { CreateReconciliationDto } from './dto/create-reconciliation.dto';
import { ManualMatchDto } from './dto/manual-match.dto';
import { UpdateStatementBalancesDto } from './dto/update-statement-balances.dto';
import {
  ProposedMatch,
  ReconciliationSupport,
  StatementLine,
  SupportKind,
  proposeMatches,
  supportKey,
  toCents,
  toDayString,
} from './statement-matching.util';

const DAY_MS = 86_400_000;

/** El dinero llegó, aunque después se haya devuelto. */
const RECEIVED_PAYMENT_STATES = [
  'succeeded',
  'captured',
  'refunded',
  'partially_refunded',
] as const;

/** El dinero salió, aunque después lo hayan devuelto. */
const PAID_EXPENSE_STATES = ['paid', 'refunded'] as const;

/** Cerrada contra los libros sin sumar registros que la tienda no ve. */
const PARTIAL_LEDGER_BASIS = 'ledger_own';
const LEDGER_BASES = ['ledger', PARTIAL_LEDGER_BASIS];

const ACCOUNT_SELECT = {
  id: true,
  name: true,
  account_number: true,
  bank_name: true,
  opening_balance: true,
  chart_account_id: true,
  chart_account: { select: { id: true, code: true, name: true } },
  ...BANK_ACCOUNT_AVAILABILITY_SELECT,
} as const;

const RECONCILIATION_INCLUDE = {
  bank_account: { select: ACCOUNT_SELECT },
  created_by: { select: { id: true, username: true } },
} as const;

const MATCH_INCLUDE = {
  bank_transaction: true,
  accounting_entry: {
    select: {
      id: true,
      store_id: true,
      entry_number: true,
      description: true,
      entry_date: true,
      total_debit: true,
      total_credit: true,
      status: true,
    },
  },
  payment: {
    select: {
      id: true,
      amount: true,
      state: true,
      paid_at: true,
      created_at: true,
      orders: { select: { order_number: true, store_id: true } },
    },
  },
  expense: {
    select: {
      id: true,
      store_id: true,
      amount: true,
      description: true,
      state: true,
      paid_at: true,
      expense_date: true,
    },
  },
  matched_by: { select: { id: true, username: true } },
} as const;

type ReconciliationRow = Prisma.bank_reconciliationsGetPayload<{
  include: typeof RECONCILIATION_INCLUDE;
}>;
type MatchRow = Prisma.bank_reconciliation_matchesGetPayload<{
  include: typeof MATCH_INCLUDE;
}>;
/** Cliente con alcance de tienda: el servicio o la transacción en curso. */
type Db = Pick<
  Prisma.TransactionClient,
  | 'accounting_entries'
  | 'accounting_entry_lines'
  | 'bank_accounts'
  | 'bank_reconciliations'
  | 'bank_reconciliation_matches'
  | 'bank_transactions'
  | 'payments'
  | 'expenses'
>;

export type BooksStatus =
  | 'ok'
  | 'missing_ledger_account'
  | 'shared_ledger_account';

interface Books {
  status: BooksStatus;
  balance: number | null;
  /** Saldo del banco − saldo en libros. */
  difference: number | null;
  /** Hay registros en esta cuenta contable que la tienda no ve ni suma. */
  partial?: boolean;
}

interface ReconciliationState {
  basis: ReconciliationBasis;
  lines: Array<Prisma.bank_transactionsGetPayload<object>>;
  matches: MatchRow[];
  supported_line_ids: Set<number>;
  supported_match_ids: Set<number>;
  /** Líneas sin cruzar aquí que ya usa otra conciliación. */
  taken_line_ids: Set<number>;
  supports: ReconciliationSupport[];
  books: Books | null;
  reconciled_balance: number;
  difference: number;
  /** Saldo final − (saldo inicial + movimientos importados). */
  statement_gap: number;
  unmatched_bank: number;
  unmatched_support: number;
  can_complete: boolean;
}

/**
 * QUI-1330 — conciliación bancaria detrás del interruptor por tienda.
 *
 * - Compara el banco con el saldo real de los libros (H5) o, sin contabilidad
 *   activa, contra ventas y gastos (P1).
 * - Una línea sin registro vigente que la soporte nunca cuenta (H7).
 * - No completa con movimientos pendientes ni descuadre (H6).
 *
 * Cruzar y completar nunca crean asientos.
 */
@Injectable()
export class StatementReconciliationService {
  private readonly logger = new Logger(StatementReconciliationService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly bankAccounts: BankAccountsService,
    private readonly access: BankReconciliationAccessService,
  ) {}

  isEnabled(): Promise<boolean> {
    return this.access.isEnabled();
  }

  async capabilities(): Promise<{
    enabled: boolean;
    basis: ReconciliationBasis | null;
  }> {
    const enabled = await this.access.isEnabled();
    return { enabled, basis: enabled ? await this.access.resolveBasis() : null };
  }

  // ─── Lecturas ──────────────────────────────────────────────────────

  async findAll(query: { bank_account_id?: number; status?: string }) {
    const policy = await this.access.policy();
    const basis = await this.access.resolveBasis();
    const rows = await this.prisma.bank_reconciliations.findMany({
      where: {
        ...(query.bank_account_id && {
          bank_account_id: query.bank_account_id,
        }),
        ...(query.status && {
          status:
            query.status as Prisma.bank_reconciliationsWhereInput['status'],
        }),
        bank_account: this.accountVisibility(policy),
      },
      orderBy: { created_at: 'desc' },
      include: {
        ...RECONCILIATION_INCLUDE,
        _count: { select: { matches: true } },
      },
    });

    const result: Array<Record<string, unknown>> = [];
    for (const row of rows) {
      const responsible = await this.access.isResponsible(
        row.bank_account,
        policy,
      );
      const books =
        responsible && row.status !== 'completed' && basis === 'ledger'
          ? await this.loadBooks(row, policy, this.prisma as unknown as Db)
          : null;
      result.push({
        ...row,
        ...this.balances(row, responsible),
        difference_to_explain: responsible
          ? this.differenceToExplain(row, basis, books)
          : null,
        previous_method: this.isPreviousMethod(row),
        can_operate: responsible,
      });
    }
    return result;
  }

  async findOne(id: number) {
    const policy = await this.access.policy();
    const reconciliation = await this.load(id, policy);
    const responsible = await this.access.isResponsible(
      reconciliation.bank_account,
      policy,
    );
    const own_store_id = responsible ? null : policy.store_id;
    const state = await this.buildState(
      reconciliation,
      policy,
      this.prisma as unknown as Db,
      own_store_id,
    );
    const completed = reconciliation.status === 'completed';
    const matched_by_line = new Map(
      state.matches.map((match) => [match.bank_transaction_id, match.id]),
    );

    // Lo cerrado muestra el saldo con el que se cerró, no el de hoy.
    const books =
      !responsible
        ? null
        : completed
          ? this.closedBooks(reconciliation)
          : state.books;

    return {
      ...reconciliation,
      ...this.balances(reconciliation, responsible),
      ...(responsible &&
        !completed && {
          reconciled_balance: state.reconciled_balance,
          difference: state.difference,
        }),
      basis: this.isPreviousMethod(reconciliation) ? null : state.basis,
      previous_method: this.isPreviousMethod(reconciliation),
      can_operate: responsible,
      can_complete: responsible && state.can_complete,
      books,
      statement_gap: responsible && !completed ? state.statement_gap : null,
      matches: state.matches.map((match) => ({
        ...match,
        confidence_score:
          match.confidence_score === null
            ? null
            : Number(match.confidence_score),
        supported: state.supported_match_ids.has(match.id),
        support: this.describeSupport(match),
      })),
      bank_transactions: state.lines.map((line) => ({
        ...line,
        amount: Number(line.amount),
        match_id: matched_by_line.get(line.id) ?? null,
        is_matched: state.supported_line_ids.has(line.id),
        ...(state.taken_line_ids.has(line.id) && {
          blocked_by: 'other_reconciliation' as const,
        }),
      })),
      supports: state.supports,
      summary: {
        matched: state.supported_line_ids.size,
        unmatched_bank: state.unmatched_bank,
        unmatched_accounting: state.unmatched_support,
        difference: responsible
          ? completed
            ? Number(reconciliation.difference)
            : state.difference
          : null,
      },
    };
  }

  // ─── Acciones ──────────────────────────────────────────────────────

  async create(dto: CreateReconciliationDto) {
    const account = await this.bankAccounts.findOne(dto.bank_account_id);
    await this.assertResponsible(account);

    const period_start = new Date(dto.period_start);
    const period_end = new Date(dto.period_end);
    if (
      isNaN(period_start.getTime()) ||
      isNaN(period_end.getTime()) ||
      period_end < period_start
    ) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_INVALID_PERIOD,
      );
    }

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await this.lockAccount(account.id, tx);
      // Dos abiertas sobre los mismos días se disputarían los movimientos.
      const open = await tx.bank_reconciliations.findFirst({
        where: {
          bank_account_id: account.id,
          status: { not: 'completed' },
          period_start: { lte: period_end },
          period_end: { gte: period_start },
        },
        select: { id: true },
      });
      if (open) {
        throw new VendixHttpException(
          ErrorCodes.BANK_RECONCILIATION_PERIOD_OPEN,
        );
      }

      // Lo cerrado contra libros o ventas no se repite: saldría vacío y
      // quedarían dos cierres del mismo mes.
      const closed = await tx.bank_reconciliations.findFirst({
        where: {
          bank_account_id: account.id,
          status: 'completed',
          closing_basis: { not: null },
          period_start: { lte: period_end },
          period_end: { gte: period_start },
        },
        orderBy: { period_end: 'desc' },
        select: { period_start: true, period_end: true },
      });
      if (closed) {
        const day = (date: Date) =>
          toDayString(date).split('-').reverse().join('/');
        throw new VendixHttpException(
          ErrorCodes.BANK_RECONCILIATION_PERIOD_CLOSED,
          `Esta cuenta ya está conciliada del ${day(closed.period_start)} al ${day(closed.period_end)}. Elige otras fechas.`,
        );
      }

      // El mes empieza donde terminó el último conciliado; si es el primero,
      // en el saldo inicial de la cuenta.
      let opening_balance = dto.opening_balance;
      if (opening_balance === undefined) {
        const previous = await tx.bank_reconciliations.findFirst({
          where: {
            bank_account_id: account.id,
            status: 'completed',
            period_end: { lt: period_start },
          },
          orderBy: { period_end: 'desc' },
          select: { statement_balance: true },
        });
        opening_balance = Number(
          previous?.statement_balance ?? account.opening_balance,
        );
      }

      return tx.bank_reconciliations.create({
        data: {
          bank_account_id: account.id,
          period_start,
          period_end,
          opening_balance,
          statement_balance: dto.statement_balance,
          reconciled_balance: opening_balance,
          difference:
            (toCents(dto.statement_balance) - toCents(opening_balance)) / 100,
          created_by_user_id:
            RequestContextService.getContext()?.user_id ?? null,
        },
        include: RECONCILIATION_INCLUDE,
      });
    });
  }

  /** Corrige los saldos escritos del extracto sin perder los cruces. */
  async updateBalances(id: number, dto: UpdateStatementBalancesDto) {
    return this.withLockedReconciliation(id, async (_, policy, tx) => {
      const updated = await tx.bank_reconciliations.update({
        where: { id },
        data: {
          opening_balance: dto.opening_balance,
          statement_balance: dto.statement_balance,
        },
        include: RECONCILIATION_INCLUDE,
      });
      await this.persistBalances(updated, policy, tx);
      return { id };
    });
  }

  /** Con el bloqueo de las demás acciones: no borra una que se acaba de cerrar. */
  async remove(id: number): Promise<void> {
    await this.withLockedReconciliation(id, async (_, __, tx) => {
      // Los cruces se borran con ella por la relación en la base.
      await tx.bank_reconciliations.delete({ where: { id } });
    });
  }

  async autoMatch(id: number) {
    const proposals = await this.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        const state = await this.buildState(reconciliation, policy, tx, null);
        this.assertBooksReady(state.books);

        const matched = new Set(
          state.matches.map((match) => match.bank_transaction_id),
        );
        const lines: StatementLine[] = state.lines
          .filter(
            (line) =>
              !matched.has(line.id) && !state.taken_line_ids.has(line.id),
          )
          .map((line) => this.toStatementLine(line));
        const proposed = proposeMatches(lines, state.supports);
        const free = await this.claimSupports(
          proposed.map((proposal) => proposal.support),
          reconciliation,
          policy,
          state.basis,
          tx,
        );
        const found = proposed.filter(({ support }) =>
          free.has(supportKey(support.kind, support.id)),
        );
        if (found.length > 0) {
          await tx.bank_reconciliation_matches.createMany({
            data: found.map((proposal) => ({
              reconciliation_id: id,
              bank_transaction_id: proposal.line_id,
              match_type: 'auto' as const,
              confidence_score: proposal.confidence,
              matched_by_user_id:
                RequestContextService.getContext()?.user_id ?? null,
              ...this.supportColumns(proposal.support.kind, proposal.support.id),
            })),
          });
        }
        await this.persistBalances(reconciliation, policy, tx);
        return found;
      },
    );

    const count = (rule: ProposedMatch['rule']) =>
      proposals.filter((proposal) => proposal.rule === rule).length;
    this.logger.log(
      `Auto-match for reconciliation ${id}: ${proposals.length} matches found`,
    );
    return {
      total_matched: proposals.length,
      exact_matches: count('exact'),
      amount_date_matches: count('amount_date'),
      approximate_matches: count('approximate'),
      details: proposals.map((proposal) => ({
        bank_transaction_id: proposal.line_id,
        accounting_entry_id:
          proposal.support.kind === 'entry' ? proposal.support.id : null,
        payment_id:
          proposal.support.kind === 'payment' ? proposal.support.id : null,
        expense_id:
          proposal.support.kind === 'expense' ? proposal.support.id : null,
        match_type: proposal.rule,
        confidence_score: proposal.confidence,
      })),
    };
  }

  async manualMatch(id: number, dto: ManualMatchDto) {
    const chosen = (
      [
        ['entry', dto.accounting_entry_id],
        ['payment', dto.payment_id],
        ['expense', dto.expense_id],
      ] as Array<[SupportKind, number | undefined]>
    ).filter(([, support_id]) => !!support_id);
    if (chosen.length !== 1) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_SUPPORT_REQUIRED,
      );
    }
    const [kind, support_id] = chosen[0] as [SupportKind, number];

    return this.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        const state = await this.buildState(reconciliation, policy, tx, null);
        this.assertBooksReady(state.books);

        const line = state.lines.find(
          (item) => item.id === dto.bank_transaction_id,
        );
        if (!line) {
          throw new VendixHttpException(ErrorCodes.BANK_TRANSACTION_NOT_FOUND);
        }
        if (
          state.taken_line_ids.has(line.id) ||
          state.matches.some((match) => match.bank_transaction_id === line.id)
        ) {
          throw new VendixHttpException(
            ErrorCodes.BANK_TRANSACTION_ALREADY_RECONCILED,
          );
        }
        // Solo lo que la pantalla ofrece: vigente, de esta cuenta y periodo,
        // visible para la tienda y sin usar.
        const support = state.supports.find(
          (item) =>
            item.kind === kind && item.id === support_id && item.selectable,
        );
        if (!support) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE,
          );
        }
        if (
          support.type !== line.type ||
          toCents(support.amount) !== toCents(line.amount)
        ) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_AMOUNT_MISMATCH,
          );
        }
        const free = await this.claimSupports(
          [support],
          reconciliation,
          policy,
          state.basis,
          tx,
        );
        if (!free.has(supportKey(kind, support_id))) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE,
          );
        }

        const match = await tx.bank_reconciliation_matches.create({
          data: {
            reconciliation_id: id,
            bank_transaction_id: line.id,
            match_type: 'manual',
            confidence_score: 1,
            notes: dto.notes || null,
            matched_by_user_id:
              RequestContextService.getContext()?.user_id ?? null,
            ...this.supportColumns(kind, support_id),
          },
          include: MATCH_INCLUDE,
        });
        await this.persistBalances(reconciliation, policy, tx);
        return match;
      },
    );
  }

  async unmatch(id: number, match_id: number): Promise<void> {
    await this.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        const { count } = await tx.bank_reconciliation_matches.deleteMany({
          where: { id: match_id, reconciliation_id: id },
        });
        if (count === 0) {
          throw new VendixHttpException(ErrorCodes.BANK_TRANSACTION_NOT_FOUND);
        }
        await this.persistBalances(reconciliation, policy, tx);
      },
    );
  }

  async complete(id: number) {
    return this.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        // Bloquea los asientos cruzados: anular uno espera a que esto termine
        // y entonces ve la conciliación completada (H8).
        const entry_ids = (
          await tx.bank_reconciliation_matches.findMany({
            where: { reconciliation_id: id, accounting_entry_id: { not: null } },
            select: { accounting_entry_id: true },
            orderBy: { accounting_entry_id: 'asc' },
          })
        ).map((match) => match.accounting_entry_id as number);
        if (entry_ids.length > 0) {
          await tx.$queryRaw`SELECT id FROM accounting_entries WHERE id IN (${Prisma.join(entry_ids)}) ORDER BY id FOR NO KEY UPDATE`;
        }

        const state = await this.buildState(reconciliation, policy, tx, null);
        this.assertBooksReady(state.books);
        if (state.unmatched_bank > 0 || state.unmatched_support > 0) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_PENDING_ITEMS,
            `Faltan por cruzar ${state.unmatched_bank} movimientos del banco y ${state.unmatched_support} de Vendix.`,
            {
              unmatched_bank: state.unmatched_bank,
              unmatched_accounting: state.unmatched_support,
            },
          );
        }
        if (!state.can_complete) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_BALANCE_MISMATCH,
          );
        }

        await tx.bank_transactions.updateMany({
          where: {
            id: { in: [...state.supported_line_ids] },
            bank_account_id: reconciliation.bank_account_id,
          },
          data: { is_reconciled: true },
        });
        return tx.bank_reconciliations.update({
          where: { id },
          data: {
            status: 'completed',
            completed_at: new Date(),
            closing_basis: state.books?.partial
              ? PARTIAL_LEDGER_BASIS
              : state.basis,
            book_balance: state.books?.balance ?? null,
            // Contra los libros, lo que cuadró es banco = libros: un saldo
            // inicial mal escrito no deja guardada otra diferencia.
            reconciled_balance:
              state.books?.balance ?? state.reconciled_balance,
            difference: state.books?.difference ?? state.difference,
          },
        });
      },
    );
  }

  /** Conciliación visible y a cargo de esta persona. */
  async assertCanOperate(id: number): Promise<void> {
    const policy = await this.access.policy();
    const { bank_account } = await this.load(id, policy);
    if (!(await this.access.isResponsible(bank_account, policy))) {
      throw new VendixHttpException(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED);
    }
  }

  /** Quien concilia una cuenta compartida es también quien sube su extracto. */
  async assertResponsible(
    account: Parameters<BankReconciliationAccessService['isResponsible']>[0],
  ): Promise<void> {
    const policy = await this.access.policy();
    if (!(await this.access.isResponsible(account, policy))) {
      throw new VendixHttpException(ErrorCodes.BANK_ACCOUNT_ORG_MANAGED);
    }
  }

  // ─── Internos ──────────────────────────────────────────────────────

  private accountVisibility(
    policy: BankAccountPolicy,
  ): Prisma.bank_accountsWhereInput {
    return canViewAllOrganizationBankAccounts(policy)
      ? { organization_id: policy.organization_id }
      : bankAccountAvailableInStoreWhere(
          policy.store_id,
          policy.organization_id,
        );
  }

  private async load(
    id: number,
    policy: BankAccountPolicy,
    db: Db = this.prisma as unknown as Db,
  ): Promise<ReconciliationRow> {
    const reconciliation = await db.bank_reconciliations.findFirst({
      where: { id, bank_account: this.accountVisibility(policy) },
      include: RECONCILIATION_INCLUDE,
    });
    if (!reconciliation) {
      throw new VendixHttpException(ErrorCodes.BANK_RECONCILIATION_NOT_FOUND);
    }
    return reconciliation;
  }

  /** NO KEY: un cobro con esta cuenta no espera a que esto termine. */
  private async lockAccount(
    id: number,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM bank_accounts WHERE id = ${id} FOR NO KEY UPDATE`;
  }

  /**
   * Una acción a la vez por cuenta bancaria: el mismo registro no puede
   * soportar dos líneas aunque dos personas crucen al tiempo. Lo que se
   * ofrece en varios bancos se aparta además con `claimSupports`.
   */
  private async withLockedReconciliation<T>(
    id: number,
    action: (
      reconciliation: ReconciliationRow,
      policy: BankAccountPolicy,
      tx: Prisma.TransactionClient,
    ) => Promise<T>,
  ): Promise<T> {
    await this.assertCanOperate(id);
    const policy = await this.access.policy();
    const { bank_account } = await this.load(id, policy);
    return this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        await this.lockAccount(bank_account.id, tx);
        const reconciliation = await this.load(id, policy, tx);
        if (reconciliation.status === 'completed') {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_ALREADY_COMPLETED,
          );
        }
        return action(reconciliation, policy, tx);
      },
      { timeout: 30_000 },
    );
  }

  /**
   * Una venta o un gasto sin cuenta se ofrece en varios bancos: bloquea la
   * fila y vuelve a mirar, por si otra persona lo acaba de usar en otro banco.
   * Devuelve los que siguen libres.
   */
  private async claimSupports(
    supports: ReconciliationSupport[],
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    basis: ReconciliationBasis,
    tx: Prisma.TransactionClient,
  ): Promise<Set<string>> {
    const ids = (kind: SupportKind) =>
      supports.filter((item) => item.kind === kind).map((item) => item.id);
    const payment_ids = ids('payment');
    const expense_ids = ids('expense');
    if (payment_ids.length > 0) {
      await tx.$queryRaw`SELECT id FROM payments WHERE id IN (${Prisma.join(payment_ids)}) ORDER BY id FOR NO KEY UPDATE`;
    }
    if (expense_ids.length > 0) {
      await tx.$queryRaw`SELECT id FROM expenses WHERE id IN (${Prisma.join(expense_ids)}) ORDER BY id FOR NO KEY UPDATE`;
    }
    const current =
      payment_ids.length + expense_ids.length > 0
        ? await this.loadSupports(reconciliation, policy, basis, tx)
        : supports;
    return new Set(
      current
        .filter((item) => item.selectable)
        .map((item) => supportKey(item.kind, item.id)),
    );
  }

  /** `own_store_id`: solo lo de esa tienda (persona que no es responsable). */
  private async buildState(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    db: Db,
    own_store_id: number | null,
  ): Promise<ReconciliationState> {
    const completed = reconciliation.status === 'completed';
    // Lo cerrado se lee con lo que se cerró, aunque la tienda active o apague
    // la contabilidad después. El método anterior siempre usó asientos.
    const basis: ReconciliationBasis = !completed
      ? await this.access.resolveBasis()
      : reconciliation.closing_basis === 'sales'
        ? 'sales'
        : 'ledger';
    // Lo que entró después del cierre no hace parte de lo cerrado.
    const closed = completed && !this.isPreviousMethod(reconciliation);
    const own_lines =
      own_store_id === null ? {} : this.access.ownLinesWhere(own_store_id);
    const [lines, matches] = await Promise.all([
      db.bank_transactions.findMany({
        where: {
          bank_account_id: reconciliation.bank_account_id,
          transaction_date: {
            gte: reconciliation.period_start,
            lte: reconciliation.period_end,
          },
          AND: [
            {
              // Lo ya conciliado en otro periodo no vuelve a aparecer.
              OR: [
                ...(closed ? [] : [{ is_reconciled: false }]),
                {
                  bank_reconciliation_matches: {
                    some: { reconciliation_id: reconciliation.id },
                  },
                },
              ],
            },
            own_lines,
          ],
        },
        orderBy: [{ transaction_date: 'asc' }, { id: 'asc' }],
      }),
      db.bank_reconciliation_matches.findMany({
        where: {
          reconciliation_id: reconciliation.id,
          ...(own_store_id !== null && { bank_transaction: own_lines }),
        },
        include: MATCH_INCLUDE,
        orderBy: { matched_at: 'desc' },
      }),
    ]);

    const [elsewhere, supports, books] = await Promise.all([
      db.bank_reconciliation_matches.findMany({
        where: {
          bank_transaction_id: { in: lines.map((line) => line.id) },
          reconciliation_id: { not: reconciliation.id },
        },
        select: {
          bank_transaction_id: true,
          reconciliation: { select: { status: true } },
        },
      }),
      closed ? [] : this.loadSupports(reconciliation, policy, basis, db),
      basis === 'ledger' && own_store_id === null && !completed
        ? this.loadBooks(reconciliation, policy, db)
        : Promise.resolve(null),
    ]);

    // Una línea del banco explica un solo registro: si otra conciliación la
    // cruzó, aquí no se usa; si además ya cerró, aquí tampoco cuenta.
    const matched_here = new Set(
      matches.map((match) => match.bank_transaction_id),
    );
    const taken_line_ids = new Set(
      elsewhere
        .map((match) => match.bank_transaction_id)
        .filter((line_id) => !matched_here.has(line_id)),
    );
    const closed_elsewhere = new Set(
      completed
        ? []
        : elsewhere
            .filter((match) => match.reconciliation.status === 'completed')
            .map((match) => match.bank_transaction_id),
    );
    const supported = matches.filter(
      (match) =>
        this.isSupported(match, basis) &&
        !closed_elsewhere.has(match.bank_transaction_id),
    );
    const supported_line_ids = new Set(
      supported.map((match) => match.bank_transaction_id),
    );
    const reconciled_cents = supported.reduce(
      (total, match) =>
        total +
        (match.bank_transaction.type === 'credit' ? 1 : -1) *
          toCents(match.bank_transaction.amount),
      toCents(reconciliation.opening_balance),
    );
    const difference_cents =
      toCents(reconciliation.statement_balance) - reconciled_cents;
    const statement_gap_cents = lines.reduce(
      (left, line) =>
        left - (line.type === 'credit' ? 1 : -1) * toCents(line.amount),
      toCents(reconciliation.statement_balance) -
        toCents(reconciliation.opening_balance),
    );
    // Una línea de $0 no movió plata: no hay nada que cruzar.
    const unmatched_bank = lines.filter(
      (line) => toCents(line.amount) !== 0 && !supported_line_ids.has(line.id),
    ).length;
    const unmatched_support = supports.filter((item) => item.required).length;
    const balanced =
      basis === 'ledger'
        ? books?.status === 'ok' && toCents(books.difference) === 0
        : difference_cents === 0;

    return {
      basis,
      lines,
      matches,
      supported_line_ids,
      supported_match_ids: new Set(supported.map((match) => match.id)),
      taken_line_ids,
      supports,
      books,
      reconciled_balance: reconciled_cents / 100,
      difference: difference_cents / 100,
      statement_gap: statement_gap_cents / 100,
      unmatched_bank,
      unmatched_support,
      can_complete:
        !completed &&
        balanced &&
        unmatched_bank === 0 &&
        unmatched_support === 0 &&
        supported.length === matches.length,
    };
  }

  /** Registros de Vendix del periodo que aún no soportan ninguna línea. */
  private async loadSupports(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    basis: ReconciliationBasis,
    db: Db,
  ): Promise<ReconciliationSupport[]> {
    const supports = (
      basis === 'ledger'
        ? await this.loadEntries(reconciliation, policy, db)
        : [
            ...(await this.loadPayments(reconciliation, policy, db)),
            ...(await this.loadExpenses(reconciliation, policy, db)),
          ]
    ).filter((item) => toCents(item.amount) !== 0);
    if (supports.length === 0) return [];

    const ids = (kind: SupportKind) =>
      supports.filter((item) => item.kind === kind).map((item) => item.id);
    const { bank_account_id, bank_account } = reconciliation;
    const used = await db.bank_reconciliation_matches.findMany({
      where: {
        OR: [
          {
            // Un traslado entre dos bancos propios es un solo asiento y
            // soporta una línea en cada uno: solo cuenta lo usado en este.
            accounting_entry_id: { in: ids('entry') },
            reconciliation: {
              OR: [
                { bank_account_id },
                {
                  bank_account: {
                    chart_account_id: bank_account.chart_account_id,
                  },
                },
              ],
            },
          },
          { payment_id: { in: ids('payment') } },
          { expense_id: { in: ids('expense') } },
        ],
      },
      select: {
        accounting_entry_id: true,
        payment_id: true,
        expense_id: true,
        reconciliation_id: true,
        reconciliation: { select: { status: true } },
      },
    });
    const keysOf = (match: (typeof used)[number]) => [
      ...(match.accounting_entry_id
        ? [supportKey('entry', match.accounting_entry_id)]
        : []),
      ...(match.payment_id ? [supportKey('payment', match.payment_id)] : []),
      ...(match.expense_id ? [supportKey('expense', match.expense_id)] : []),
    ];
    // Cruzado aquí o en una ya cerrada: explicado. Cruzado en otra que sigue
    // abierta: no se puede usar, pero aquí sigue sin explicar.
    const settled = new Set<string>();
    const elsewhere = new Set<string>();
    for (const match of used) {
      const done =
        match.reconciliation_id === reconciliation.id ||
        match.reconciliation.status === 'completed';
      for (const key of keysOf(match)) (done ? settled : elsewhere).add(key);
    }
    return supports
      .filter((item) => !settled.has(supportKey(item.kind, item.id)))
      .map((item) =>
        elsewhere.has(supportKey(item.kind, item.id))
          ? {
              ...item,
              selectable: false,
              blocked_by: 'other_reconciliation' as const,
            }
          : item,
      )
      .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id);
  }

  private async loadEntries(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    db: Db,
  ): Promise<ReconciliationSupport[]> {
    const account_id = reconciliation.bank_account.chart_account_id;
    if (!account_id) return [];
    const end = this.dayAfter(reconciliation.period_end);
    const account_lines: Prisma.accounting_entry_linesWhereInput = {
      account_id,
      ...storeLineWhere(this.ledgerStoreId(reconciliation, policy)),
    };
    const late = await this.lateEntriesWhere(reconciliation, db);
    const entries = await db.accounting_entries.findMany({
      where: {
        status: { in: REPORT_ENTRY_STATUSES },
        OR: [
          { entry_date: { gte: reconciliation.period_start, lt: end } },
          ...(late ? [late] : []),
        ],
        accounting_entry_lines: { some: account_lines },
      },
      select: {
        id: true,
        entry_number: true,
        entry_date: true,
        description: true,
        status: true,
        source_type: true,
        source_id: true,
        accounting_entry_lines: {
          where: account_lines,
          select: { debit_amount: true, credit_amount: true },
        },
      },
    });

    // Un asiento anulado y su reversión se compensan si los dos ya están en
    // los libros de este periodo; si falta uno, explica la diferencia.
    const voided_ids = entries
      .filter((entry) => entry.status === 'voided')
      .map((entry) => entry.id);
    const reversed_ids = new Set(
      voided_ids.length > 0
        ? (
            await db.accounting_entries.findMany({
              where: {
                source_type: 'reversal',
                source_id: { in: voided_ids },
                entry_date: { lt: end },
              },
              select: { source_id: true },
            })
          ).map((entry) => entry.source_id)
        : [],
    );

    // Cadena de anulaciones dentro del periodo: el asiento, su reversión, la
    // reversión de esa reversión… De dos en dos se compensan; si sobra una,
    // esa última es la que vale. Con una sola vuelta, todo se compensa.
    const by_id = new Map(entries.map((entry) => [entry.id, entry]));
    const chainOf = (entry: (typeof entries)[number]) => {
      let root = entry;
      let steps = 0;
      while (root.source_type === 'reversal' && root.source_id !== null) {
        const source = by_id.get(root.source_id);
        if (!source || steps >= entries.length) break;
        root = source;
        steps++;
      }
      return { root, steps };
    };

    return entries.flatMap((entry): ReconciliationSupport[] => {
      const { root, steps } = chainOf(entry);
      if (reversed_ids.has(entry.id) || steps % 2 === 1) return [];
      // La reversión de un asiento de otro periodo sí mueve el saldo de este:
      // se muestra para explicar la diferencia, sin poder cruzarla.
      const is_reversal = root.source_type === 'reversal';
      const cents = entry.accounting_entry_lines.reduce(
        (total, line) =>
          total + toCents(line.debit_amount) - toCents(line.credit_amount),
        0,
      );
      if (cents === 0) return [];
      const closed_period = entry.entry_date < reconciliation.period_start;
      return [
        {
          kind: 'entry',
          id: entry.id,
          date: toDayString(entry.entry_date),
          label: entry.entry_number,
          description: root.description ?? '',
          amount: Math.abs(cents) / 100,
          type: cents > 0 ? 'credit' : 'debit',
          // Si no pasó por el banco lo dice la diferencia, no el pendiente.
          required: !is_reversal && !closed_period,
          selectable: entry.status === 'posted' && !is_reversal,
          ...(closed_period && { closed_period }),
          ...(is_reversal && { blocked_by: 'other_period_reversal' as const }),
        },
      ];
    });
  }

  /**
   * Asientos contabilizados después de cerrar contra libros el último periodo
   * anterior, con fecha de ese periodo o antes: mueven el saldo de este mes y
   * sin mostrarlos la diferencia no tendría causa visible.
   */
  private async lateEntriesWhere(
    reconciliation: ReconciliationRow,
    db: Db,
  ): Promise<Prisma.accounting_entriesWhereInput | null> {
    const previous = await db.bank_reconciliations.findFirst({
      where: {
        bank_account_id: reconciliation.bank_account_id,
        status: 'completed',
        closing_basis: { in: LEDGER_BASES },
        period_end: { lt: reconciliation.period_start },
      },
      orderBy: [{ period_end: 'desc' }, { completed_at: 'desc' }],
      select: { period_end: true, completed_at: true },
    });
    if (!previous?.completed_at) return null;
    const after = { gt: previous.completed_at };
    return {
      entry_date: { lt: this.dayAfter(previous.period_end) },
      OR: [{ posted_at: after }, { posted_at: null, created_at: after }],
    };
  }

  private async loadPayments(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    db: Db,
  ): Promise<ReconciliationSupport[]> {
    const store_id = this.recordsStoreId(reconciliation, policy);
    const timezone = await this.timezone(store_id ?? policy.store_id);
    const { startDate, endDate } = this.localRange(reconciliation, timezone);
    const range = { gte: startDate, lte: endDate };
    const where: Prisma.paymentsWhereInput = {
      state: { in: [...RECEIVED_PAYMENT_STATES] },
      AND: [
        {
          OR: [{ paid_at: range }, { paid_at: null, created_at: range }],
        },
        {
          OR: [
            { bank_account_id: reconciliation.bank_account_id },
            {
              // Sin cuenta asignada: puede ser de este banco, no es seguro.
              bank_account_id: null,
              store_payment_method: {
                system_payment_method: {
                  type: { notIn: [...METHODS_WITHOUT_BANK_ACCOUNT, 'wallet'] },
                },
              },
            },
          ],
        },
      ],
    };
    const select = {
      id: true,
      amount: true,
      paid_at: true,
      created_at: true,
      bank_account_id: true,
      gateway_reference: true,
      orders: { select: { order_number: true } },
      store_payment_method: { select: { display_name: true } },
    } as const;
    const payments = store_id !== policy.store_id
      ? await this.prisma.withoutScope().payments.findMany({
          where: {
            ...where,
            orders: {
              ...(store_id !== null && { store_id }),
              stores: { organization_id: policy.organization_id },
            },
          },
          select,
        })
      : await db.payments.findMany({ where, select });

    return payments.map((payment) => ({
      kind: 'payment' as const,
      id: payment.id,
      date: localDateString(
        payment.paid_at ?? payment.created_at ?? reconciliation.period_start,
        timezone,
      ),
      label: `Venta ${payment.orders.order_number}`,
      description: [
        payment.store_payment_method?.display_name,
        payment.gateway_reference,
      ]
        .filter(Boolean)
        .join(' · '),
      amount: Number(payment.amount),
      type: 'credit' as const,
      required: payment.bank_account_id !== null,
      selectable: true,
    }));
  }

  private async loadExpenses(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    db: Db,
  ): Promise<ReconciliationSupport[]> {
    const store_id = this.recordsStoreId(reconciliation, policy);
    const timezone = await this.timezone(store_id ?? policy.store_id);
    const { startDate, endDate } = this.localRange(reconciliation, timezone);
    const where: Prisma.expensesWhereInput = {
      state: { in: [...PAID_EXPENSE_STATES] },
      OR: [
        { paid_at: { gte: startDate, lte: endDate } },
        {
          paid_at: null,
          expense_date: {
            gte: reconciliation.period_start,
            lt: this.dayAfter(reconciliation.period_end),
          },
        },
      ],
    };
    const select = {
      id: true,
      amount: true,
      description: true,
      paid_at: true,
      expense_date: true,
    } as const;
    const expenses = store_id !== policy.store_id
      ? await this.prisma.withoutScope().expenses.findMany({
          where: {
            ...where,
            ...(store_id !== null && { store_id }),
            organization_id: policy.organization_id,
          },
          select,
        })
      : await db.expenses.findMany({ where, select });

    return expenses.map((expense) => ({
      kind: 'expense' as const,
      id: expense.id,
      date: expense.paid_at
        ? localDateString(expense.paid_at, timezone)
        : toDayString(expense.expense_date),
      label: `Gasto #${expense.id}`,
      description: expense.description ?? '',
      amount: Number(expense.amount),
      type: 'debit' as const,
      // Un gasto no dice de qué cuenta salió: pudo pagarse en efectivo.
      required: false,
      selectable: true,
    }));
  }

  /**
   * De qué tienda son los registros que explican la cuenta: la dueña, aunque
   * la persona esté parada en otra; `null` = todas las de la organización
   * (responsable de una cuenta compartida).
   */
  private recordsStoreId(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
  ): number | null {
    const { store_id } = reconciliation.bank_account;
    if (store_id !== null) return store_id;
    return policy.can_manage_organization_accounts ? null : policy.store_id;
  }

  /**
   * Bajo un solo NIT, de qué tienda son las líneas contables que ve esta
   * persona, con la misma regla de los reportes; `null` = todas las de la
   * cuenta contable, que es solo de este banco (responsable de la
   * organización, o NIT por tienda).
   */
  private ledgerStoreId(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
  ): number | null {
    return lineStoreOf({
      fiscal_scope: policy.fiscal_scope,
      store_id: policy.can_manage_organization_accounts
        ? null
        : this.recordsStoreId(reconciliation, policy),
    });
  }

  /** H5: saldo real de la cuenta contable del banco al final del periodo. */
  private async loadBooks(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    db: Db,
  ): Promise<Books> {
    const { chart_account_id, organization_id, id } =
      reconciliation.bank_account;
    if (!chart_account_id) {
      return {
        status: 'missing_ledger_account',
        balance: null,
        difference: null,
      };
    }
    const sharing = await db.bank_accounts.count({
      where: {
        organization_id,
        chart_account_id,
        id: { not: id },
        status: { not: 'closed' },
      },
    });
    if (sharing > 0) {
      return {
        status: 'shared_ledger_account',
        balance: null,
        difference: null,
      };
    }
    // Anulado + reversión, como en todos los reportes (C-02).
    const all_lines: Prisma.accounting_entry_linesWhereInput = {
      account_id: chart_account_id,
      entry: {
        organization_id,
        status: { in: REPORT_ENTRY_STATUSES },
        entry_date: { lt: this.dayAfter(reconciliation.period_end) },
      },
    };
    const ledger_store_id = this.ledgerStoreId(reconciliation, policy);
    const [{ _sum }, hidden] = await Promise.all([
      db.accounting_entry_lines.aggregate({
        where: { AND: [all_lines, storeLineWhere(ledger_store_id)] },
        _sum: { debit_amount: true, credit_amount: true },
      }),
      ledger_store_id === null
        ? 0
        : db.accounting_entry_lines.count({
            // Sin `NOT`: en SQL una tienda vacía no cumple ni la regla ni su
            // negación, y son justo los asientos de la organización.
            where: {
              AND: [
                all_lines,
                {
                  OR: [
                    { store_id: { not: ledger_store_id } },
                    {
                      store_id: null,
                      entry: {
                        OR: [
                          { store_id: null },
                          { store_id: { not: ledger_store_id } },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          }),
    ]);
    const cents = toCents(_sum.debit_amount) - toCents(_sum.credit_amount);
    return {
      status: 'ok',
      balance: cents / 100,
      difference: (toCents(reconciliation.statement_balance) - cents) / 100,
      ...(hidden > 0 && { partial: true }),
    };
  }

  private closedBooks(reconciliation: ReconciliationRow): Books | null {
    if (reconciliation.book_balance === null) return null;
    return {
      status: 'ok',
      balance: Number(reconciliation.book_balance),
      difference:
        (toCents(reconciliation.statement_balance) -
          toCents(reconciliation.book_balance)) /
        100,
      ...(reconciliation.closing_basis === PARTIAL_LEDGER_BASIS && {
        partial: true,
      }),
    };
  }

  /** H12: decir qué falta en vez de «0 cruces». */
  private assertBooksReady(books: Books | null): void {
    if (books?.status === 'missing_ledger_account') {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_LEDGER_ACCOUNT_REQUIRED,
      );
    }
    if (books?.status === 'shared_ledger_account') {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_LEDGER_ACCOUNT_SHARED,
      );
    }
  }

  /** H7: sin registro vigente no hay soporte. */
  private isSupported(match: MatchRow, basis: ReconciliationBasis): boolean {
    if (match.accounting_entry) {
      return match.accounting_entry.status === 'posted';
    }
    if (basis === 'ledger') return false;
    if (match.payment) {
      return (RECEIVED_PAYMENT_STATES as readonly string[]).includes(
        match.payment.state,
      );
    }
    return (
      !!match.expense &&
      (PAID_EXPENSE_STATES as readonly string[]).includes(match.expense.state)
    );
  }

  private describeSupport(match: MatchRow) {
    if (match.accounting_entry) {
      return {
        kind: 'entry' as const,
        id: match.accounting_entry.id,
        label: match.accounting_entry.entry_number,
        description: match.accounting_entry.description ?? '',
      };
    }
    if (match.payment) {
      return {
        kind: 'payment' as const,
        id: match.payment.id,
        label: `Venta ${match.payment.orders.order_number}`,
        description: '',
      };
    }
    if (match.expense) {
      return {
        kind: 'expense' as const,
        id: match.expense.id,
        label: `Gasto #${match.expense.id}`,
        description: match.expense.description ?? '',
      };
    }
    return null;
  }

  private supportColumns(kind: SupportKind, id: number) {
    return {
      accounting_entry_id: kind === 'entry' ? id : null,
      payment_id: kind === 'payment' ? id : null,
      expense_id: kind === 'expense' ? id : null,
    };
  }

  private async persistBalances(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    db: Db,
  ): Promise<void> {
    const state = await this.buildState(reconciliation, policy, db, null);
    await db.bank_reconciliations.update({
      where: { id: reconciliation.id },
      data: {
        reconciled_balance: state.reconciled_balance,
        difference: state.difference,
      },
    });
  }

  /** Los saldos de una cuenta compartida son de su responsable (P12). */
  private balances(row: ReconciliationRow, responsible: boolean) {
    const value = (amount: unknown) => (responsible ? Number(amount) : null);
    return {
      opening_balance: value(row.opening_balance),
      statement_balance: value(row.statement_balance),
      reconciled_balance: value(row.reconciled_balance),
      difference: value(row.difference),
      book_balance:
        responsible && row.book_balance !== null
          ? Number(row.book_balance)
          : null,
      bank_account: {
        ...row.bank_account,
        opening_balance: value(row.bank_account.opening_balance),
      },
    };
  }

  private differenceToExplain(
    row: ReconciliationRow,
    basis: ReconciliationBasis,
    books: Books | null,
  ): number | null {
    if (row.status === 'completed') {
      return this.closedBooks(row)?.difference ?? Number(row.difference);
    }
    return basis === 'ledger'
      ? (books?.difference ?? null)
      : Number(row.difference);
  }

  private isPreviousMethod(row: ReconciliationRow): boolean {
    return row.status === 'completed' && row.closing_basis === null;
  }

  private toStatementLine(
    line: Prisma.bank_transactionsGetPayload<object>,
  ): StatementLine {
    return {
      id: line.id,
      date: toDayString(line.transaction_date),
      description: line.description,
      amount: Number(line.amount),
      type: line.type,
    };
  }

  private dayAfter(date: Date): Date {
    return new Date(date.getTime() + DAY_MS);
  }

  private timezone(store_id: number): Promise<string> {
    return store_id
      ? resolveStoreTimezone(this.prisma, store_id)
      : Promise.resolve(DEFAULT_STORE_TIMEZONE);
  }

  private localRange(reconciliation: ReconciliationRow, timezone: string) {
    return resolveLocalDateRange(
      {
        date_from: toDayString(reconciliation.period_start),
        date_to: toDayString(reconciliation.period_end),
      },
      timezone,
    );
  }
}
