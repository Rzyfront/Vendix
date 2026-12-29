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
import {
  MANUAL_ENTRY_MARKS,
  MANUAL_SOURCE_TYPES,
} from '../source-documents/source-document-registry';
import { BankAccountsService } from './bank-accounts.service';
import {
  BankReconciliationAccessService,
  ReconciliationBasis,
} from './bank-reconciliation-access.service';
import { METHODS_WITHOUT_BANK_ACCOUNT } from './unassigned-payments.service';
import { CreateReconciliationDto } from './dto/create-reconciliation.dto';
import { GroupMatchDto } from './dto/group-match.dto';
import { ManualMatchDto } from './dto/manual-match.dto';
import { UpdateStatementBalancesDto } from './dto/update-statement-balances.dto';
import { ClosingReport, readClosingReport } from './reconciliation-report.util';
import {
  AdjustmentConcept,
  CONCEPT_LABELS,
  CardFeePart,
  PendingLine,
  ROUNDING_SOURCE,
  cardFeePartLabel,
  suggestPending,
} from './statement-causes.util';
import {
  MatchRule,
  NEIGHBOR_DAYS,
  PROBABLE_BELOW,
  ProposedMatch,
  ReconciliationSupport,
  StatementLine,
  SupportKind,
  matchSignature,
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

/** Con signo visto desde el banco: lo que entra suma, lo que sale resta. */
const signedCents = (item: { type: string; amount: unknown }): number =>
  (item.type === 'credit' ? 1 : -1) * toCents(item.amount);

/** Cerrada contra los libros sin sumar registros que la tienda no ve. */
const PARTIAL_LEDGER_BASIS = 'ledger_own';
const LEDGER_BASES = ['ledger', PARTIAL_LEDGER_BASIS];

/** Un asiento de ajuste con lo necesario para decir a qué cuentas fue. */
export const ENTRY_WITH_LINES = {
  entry_number: true,
  entry_date: true,
  status: true,
  accounting_entry_lines: {
    select: {
      account_id: true,
      description: true,
      debit_amount: true,
      credit_amount: true,
    },
  },
} as const;
type EntryWithLines = Prisma.accounting_entriesGetPayload<{
  select: typeof ENTRY_WITH_LINES;
}>;

/** Contrapartidas de un ajuste: las líneas del lado contrario al banco. */
export function counterparts(
  entry: EntryWithLines | null,
  adjustment: { amount: unknown },
): Array<{ account_id: number; label: string; amount: number }> {
  const sign = Math.sign(Number(adjustment.amount));
  return (entry?.accounting_entry_lines ?? []).flatMap((line) => {
    const cents = toCents(line.credit_amount) - toCents(line.debit_amount);
    return Math.sign(cents) === sign
      ? {
          account_id: line.account_id,
          label: line.description ?? '',
          amount: cents / 100,
        }
      : [];
  });
}

/** Asiento escrito por una persona, no por una venta o un pago. */
const MANUAL_SOURCES = [null, 'manual', ...MANUAL_SOURCE_TYPES];
const OPENING_TEXT = /saldos?\s+inicial|apertura|balance\s+inicial/i;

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

/** Los tres registros posibles de un cruce, o de una parte de él. */
const SUPPORT_INCLUDE = {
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
} as const;

const MATCH_INCLUDE = {
  bank_transaction: true,
  ...SUPPORT_INCLUDE,
  items: { include: SUPPORT_INCLUDE },
  matched_by: { select: { id: true, username: true } },
} as const;

export type ReconciliationRow = Prisma.bank_reconciliationsGetPayload<{
  include: typeof RECONCILIATION_INCLUDE;
}>;
type MatchRow = Prisma.bank_reconciliation_matchesGetPayload<{
  include: typeof MATCH_INCLUDE;
}>;
/** Un cruce, o una de las partes de un cruce con varios registros. */
type SupportRow = Pick<
  MatchRow['items'][number],
  'accounting_entry' | 'payment' | 'expense'
>;
const pickSupport = ({ accounting_entry, payment, expense }: SupportRow) => ({
  accounting_entry,
  payment,
  expense,
});

/** Lo que usa el servidor por dentro no sale en las respuestas. */
function publicRow<
  T extends { undone_matches?: unknown; pending_items?: unknown },
>(row: T): Omit<T, 'undone_matches' | 'pending_items'> {
  const { undone_matches: _, pending_items: __, ...rest } = row;
  return rest;
}
/** Un registro cruzado, como se muestra. */
interface DescribedSupport {
  kind: 'entry' | 'payment' | 'expense';
  id: number;
  label: string;
  description: string;
  amount: number;
  type: 'credit' | 'debit';
}
/** Cliente con alcance de tienda: el servicio o la transacción en curso. */
export type Db = Pick<
  Prisma.TransactionClient,
  | 'accounting_entries'
  | 'accounting_entry_lines'
  | 'bank_accounts'
  | 'bank_reconciliations'
  | 'bank_reconciliation_matches'
  | 'bank_reconciliation_adjustments'
  | 'bank_reconciliation_closings'
  | 'bank_transactions'
  | 'payments'
  | 'expenses'
>;

/** Lo que dejaron pendiente los cierres anteriores de la cuenta. */
interface EarlierClosings {
  ranges: Array<{ gte: Date; lte: Date }>;
  /** Registro pendiente → si era obligatorio cruzarlo. */
  items: Map<string, boolean>;
}
interface PendingItem {
  kind: SupportKind;
  id: number;
  required: boolean;
}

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

export interface ReconciliationState {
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
  /** De un periodo anterior ya cerrado, sin explicar. */
  carried_line_ids: Set<number>;
  /** Parte de la diferencia con los libros que no sale de ningún pendiente. */
  unidentified: number | null;
  /** Cruzado con asientos posteriores al periodo; con el signo del banco. */
  later_matched: number;
  /** Un cruce cuyo registro cambió o se anuló. */
  has_invalid_matches: boolean;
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
 * - Con pendientes o descuadre solo cierra con una nota (P10); lo pendiente
 *   pasa al periodo siguiente.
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

  /** Lo que no existe en el flujo de siempre: apagado, no responde. */
  async assertEnabled(): Promise<void> {
    if (!(await this.access.isEnabled())) {
      throw new VendixHttpException(ErrorCodes.BANK_RECONCILIATION_NOT_FOUND);
    }
  }

  async capabilities(): Promise<{
    enabled: boolean;
    basis: ReconciliationBasis | null;
    /** P11: la tienda deja reabrir a quien tenga el permiso. */
    allow_reopen: boolean;
  }> {
    const enabled = await this.access.isEnabled();
    return {
      enabled,
      basis: enabled ? await this.access.resolveBasis() : null,
      allow_reopen: enabled && (await this.access.allowsReopen()),
    };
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
        ...publicRow(row),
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
    const suggestions =
      completed || (state.books && state.books.status !== 'ok')
        ? new Map<number, ProposedMatch[]>()
        : this.suggestions(state).suggestions;
    const matched_by_line = new Map(
      state.matches.map((match) => [match.bank_transaction_id, match.id]),
    );

    const closings = responsible ? await this.closings(id) : [];
    const closing = completed ? closings.at(-1) : undefined;

    // Lo cerrado muestra el saldo con el que se cerró, no el de hoy.
    const books = !responsible
      ? null
      : completed
        ? this.closedBooks(reconciliation)
        : state.books;

    return {
      ...publicRow(reconciliation),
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
      unidentified: responsible
        ? completed
          ? (closing?.report.unidentified ?? null)
          : state.unidentified
        : null,
      later_matched: responsible
        ? completed
          ? (closing?.report.later_matched ?? 0)
          : state.later_matched
        : null,
      has_invalid_matches: state.has_invalid_matches,
      closings: closings.map(({ report: _, ...item }) => item),
      closing_pending: closing
        ? {
            bank: closing.report.pending_bank,
            records: closing.report.pending_records,
          }
        : null,
      can_reopen:
        responsible &&
        completed &&
        !this.isPreviousMethod(reconciliation) &&
        (await this.reopenBlock(reconciliation)) === null,
      matches: state.matches.map((match) => ({
        ...this.visibleMatch(match, own_store_id),
        confidence_score:
          match.confidence_score === null
            ? null
            : Number(match.confidence_score),
        supported: state.supported_match_ids.has(match.id),
        support: this.describeSupport(match, own_store_id),
        supports: this.describeSupports(match, own_store_id),
        group_key: this.groupKey(this.visibleMatch(match, own_store_id)),
        probable: this.isProbable(match),
      })),
      bank_transactions: state.lines.map((line) => ({
        ...line,
        amount: Number(line.amount),
        match_id: matched_by_line.get(line.id) ?? null,
        is_matched: state.supported_line_ids.has(line.id),
        ...(state.carried_line_ids.has(line.id) && { carried: true }),
        ...(state.taken_line_ids.has(line.id) && {
          blocked_by: 'other_reconciliation' as const,
        }),
        suggestions: (suggestions.get(line.id) ?? []).map((match) => ({
          line_ids: match.line_ids,
          supports: match.supports.map(({ kind, id }) => ({ kind, id })),
          confidence: match.confidence,
          reason: match.reason,
        })),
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

      const created = await tx.bank_reconciliations.create({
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
      return publicRow(created);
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

  /**
   * Elimina una que nunca se cerró ni tiene ajustes vigentes. Los anulados
   * quedan en la auditoría: quién los aprobó, cuándo y con qué asiento.
   */
  async removeWithoutHistory(
    id: number,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const [closed, adjustments] = await Promise.all([
      tx.bank_reconciliation_closings.count({
        where: { reconciliation_id: id },
      }),
      tx.bank_reconciliation_adjustments.findMany({
        where: { reconciliation_id: id, status: 'approved' },
        include: {
          accounting_entry: { select: { entry_number: true, status: true } },
        },
        orderBy: { id: 'asc' },
      }),
    ]);
    if (
      closed > 0 ||
      adjustments.some((row) => row.accounting_entry?.status !== 'voided')
    ) {
      throw new VendixHttpException(ErrorCodes.BANK_RECONCILIATION_HAS_HISTORY);
    }
    if (adjustments.length > 0) {
      const context = RequestContextService.getContext();
      await tx.audit_logs.create({
        data: {
          user_id: context?.user_id ?? null,
          organization_id: context?.organization_id ?? null,
          store_id: context?.store_id || null,
          action: 'DELETE',
          resource: 'bank_reconciliations',
          resource_id: id,
          old_values: {
            voided_adjustments: adjustments.map((row) => ({
              id: row.id,
              concept: row.concept,
              amount: Number(row.amount),
              bank_transaction_ids: row.bank_transaction_ids,
              accounting_entry_id: row.accounting_entry_id,
              entry_number: row.accounting_entry?.entry_number ?? null,
              suggestion: row.suggestion as Prisma.InputJsonValue,
              approved_by_user_id: row.decided_by_user_id,
              approved_at: row.created_at.toISOString(),
            })),
          },
        },
      });
    }
    await tx.bank_reconciliation_adjustments.deleteMany({
      where: { reconciliation_id: id },
    });
    // Los cruces se borran con ella por la relación en la base.
    await tx.bank_reconciliations.delete({ where: { id } });
  }

  /** Con el bloqueo de las demás acciones: no borra una que se acaba de cerrar. */
  async remove(id: number): Promise<void> {
    await this.withLockedReconciliation(id, (_, __, tx) =>
      this.removeWithoutHistory(id, tx),
    );
  }

  async autoMatch(id: number) {
    const proposals = await this.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        const state = await this.buildState(reconciliation, policy, tx, null);
        this.assertBooksReady(state.books);

        const proposed = proposeMatches(
          [
            ...this.pendingLines(state),
            ...(await this.loadOutsideLines(reconciliation, state, tx)),
          ],
          state.supports,
          this.undoneMatches(reconciliation),
        );
        const free = await this.claimSupports(
          proposed.flatMap((proposal) => proposal.supports),
          reconciliation,
          policy,
          state.basis,
          tx,
        );
        const found = proposed.filter(({ supports }) =>
          supports.every(({ kind, id: support_id }) =>
            free.has(supportKey(kind, support_id)),
          ),
        );
        await this.saveMatches(
          id,
          found.map((proposal) => ({
            ...proposal,
            match_type: 'auto' as const,
          })),
          tx,
        );
        await this.persistBalances(reconciliation, policy, tx);
        return found;
      },
    );

    // Se cuentan movimientos del banco: un grupo puede traer varios.
    const count = (...rules: MatchRule[]) =>
      proposals
        .filter((proposal) => rules.includes(proposal.rule))
        .reduce((total, proposal) => total + proposal.line_ids.length, 0);
    const total_matched = proposals.reduce(
      (total, proposal) => total + proposal.line_ids.length,
      0,
    );
    this.logger.log(
      `Auto-match for reconciliation ${id}: ${total_matched} lines matched`,
    );
    return {
      total_matched,
      probable_matches: proposals
        .filter((proposal) => proposal.confidence < PROBABLE_BELOW)
        .reduce((total, proposal) => total + proposal.line_ids.length, 0),
      exact_matches: count('exact', 'reference'),
      amount_date_matches: count('amount_date'),
      approximate_matches: count('approximate', 'group'),
      details: proposals.flatMap((proposal) =>
        proposal.line_ids.flatMap((bank_transaction_id) =>
          proposal.supports.map((support) => ({
            bank_transaction_id,
            ...this.supportColumns(support.kind, support.id),
            match_type: proposal.rule,
            confidence_score: proposal.confidence,
          })),
        ),
      ),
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
    const [match] = await this.matchGroup(id, {
      bank_transaction_ids: [dto.bank_transaction_id],
      supports: [{ kind, id: support_id }],
      notes: dto.notes,
    });
    return match;
  }

  /**
   * Cruza a mano un movimiento con uno o varios registros, o varios
   * movimientos con un solo registro. La suma debe ser exacta.
   */
  async matchGroup(id: number, dto: GroupMatchDto): Promise<MatchRow[]> {
    const line_ids = [...new Set(dto.bank_transaction_ids)];
    const keys = new Set(
      dto.supports.map((item) => supportKey(item.kind, item.id)),
    );
    if (
      line_ids.length === 0 ||
      keys.size === 0 ||
      (line_ids.length > 1 && keys.size > 1)
    ) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_GROUP_INVALID,
      );
    }

    return this.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        const state = await this.buildState(reconciliation, policy, tx, null);
        this.assertBooksReady(state.books);

        const lines = state.lines.filter((item) => line_ids.includes(item.id));
        if (lines.length !== line_ids.length) {
          throw new VendixHttpException(ErrorCodes.BANK_TRANSACTION_NOT_FOUND);
        }
        const matched = new Set(
          state.matches.map((match) => match.bank_transaction_id),
        );
        if (
          lines.some(
            (line) => matched.has(line.id) || state.taken_line_ids.has(line.id),
          )
        ) {
          throw new VendixHttpException(
            ErrorCodes.BANK_TRANSACTION_ALREADY_RECONCILED,
          );
        }
        // Solo lo que la pantalla ofrece: vigente, de esta cuenta y fechas,
        // visible para la tienda y sin usar.
        const supports = state.supports.filter(
          (item) => keys.has(supportKey(item.kind, item.id)) && item.selectable,
        );
        if (supports.length !== keys.size) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE,
          );
        }
        const total = (items: Array<{ type: string; amount: unknown }>) =>
          items.reduce((sum, item) => sum + signedCents(item), 0);
        if (
          lines.some((line) => toCents(line.amount) === 0) ||
          total(lines) !== total(supports)
        ) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_AMOUNT_MISMATCH,
          );
        }
        const free = await this.claimSupports(
          supports,
          reconciliation,
          policy,
          state.basis,
          tx,
        );
        if ([...keys].some((key) => !free.has(key))) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_SUPPORT_NOT_AVAILABLE,
          );
        }

        await this.saveMatches(
          id,
          [
            {
              line_ids,
              supports,
              confidence: 1,
              match_type: 'manual',
              notes: dto.notes,
            },
          ],
          tx,
        );
        await this.persistBalances(reconciliation, policy, tx);
        return tx.bank_reconciliation_matches.findMany({
          where: {
            reconciliation_id: id,
            bank_transaction_id: { in: line_ids },
          },
          include: MATCH_INCLUDE,
        });
      },
    );
  }

  /** Deshace el cruce completo: un grupo no queda a medias. */
  async unmatch(id: number, match_id: number): Promise<void> {
    await this.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        const matches = await tx.bank_reconciliation_matches.findMany({
          where: { reconciliation_id: id },
          include: MATCH_INCLUDE,
        });
        const chosen = matches.find((match) => match.id === match_id);
        if (!chosen) {
          throw new VendixHttpException(ErrorCodes.BANK_TRANSACTION_NOT_FOUND);
        }
        const group = matches.filter(
          (match) => this.groupKey(match) === this.groupKey(chosen),
        );
        await this.assertNoPostedAdjustment(chosen, tx);
        const undone = this.undoneMatches(reconciliation);
        undone.add(
          matchSignature(
            group.map((match) => match.bank_transaction_id),
            this.supportRows(chosen).flatMap((row) => this.keyOfRow(row)),
          ),
        );
        await tx.bank_reconciliation_matches.deleteMany({
          where: {
            reconciliation_id: id,
            id: { in: group.map((match) => match.id) },
          },
        });
        await tx.bank_reconciliations.update({
          where: { id },
          data: { undone_matches: [...undone] },
        });
        await this.persistBalances(reconciliation, policy, tx);
      },
    );
  }

  /**
   * Cierra. Con pendientes o descuadre exige una nota general (P10): se guarda
   * la foto de lo que faltó y pasa al periodo siguiente.
   */
  async complete(id: number, dto: { note?: string } = {}) {
    const note = dto.note?.trim() || null;
    const user_id = RequestContextService.getContext()?.user_id ?? null;
    return this.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        // Bloquea los asientos cruzados y los de ajuste (el redondeo del
        // periodo no tiene cruce): anular uno espera a que esto termine y
        // entonces ve la conciliación completada (H8).
        const adjusted = await tx.bank_reconciliation_adjustments.findMany({
          where: { reconciliation_id: id, status: 'approved' },
          select: { accounting_entry_id: true },
        });
        const matched = (
          await tx.bank_reconciliation_matches.findMany({
            where: { reconciliation_id: id },
            select: {
              accounting_entry_id: true,
              items: { select: { accounting_entry_id: true } },
            },
          })
        ).flatMap((match) => [match, ...match.items]);
        const entry_ids = [...matched, ...adjusted].flatMap(
          ({ accounting_entry_id }) => accounting_entry_id ?? [],
        );
        if (entry_ids.length > 0) {
          await tx.$queryRaw`SELECT id FROM accounting_entries WHERE id IN (${Prisma.join(entry_ids)}) ORDER BY id FOR NO KEY UPDATE`;
        }

        const state = await this.buildState(reconciliation, policy, tx, null);
        this.assertBooksReady(state.books);
        if (!state.can_complete) {
          if (!note) this.throwPending(state);
          // La nota explica lo que falta, no un cruce que ya no es verdad.
          if (state.has_invalid_matches) {
            throw new VendixHttpException(
              ErrorCodes.BANK_RECONCILIATION_INVALID_MATCHES,
            );
          }
        }

        const pending = state.supports.filter(
          (item) =>
            !item.neighbor &&
            !item.opening &&
            // Sin contabilidad, lo que no dice de qué banco es no queda debiendo.
            (state.basis === 'ledger' || item.required),
        );
        const report = await this.closingReport(
          reconciliation,
          state,
          pending,
          note,
          user_id,
          tx,
        );
        await tx.bank_transactions.updateMany({
          where: {
            id: { in: [...state.supported_line_ids] },
            bank_account_id: reconciliation.bank_account_id,
          },
          data: { is_reconciled: true },
        });
        const closed_at = new Date();
        await tx.bank_reconciliation_closings.create({
          data: {
            reconciliation_id: id,
            closed_at,
            closed_by_user_id: user_id,
            note,
            report: report as unknown as Prisma.InputJsonValue,
          },
        });
        const closed = await tx.bank_reconciliations.update({
          where: { id },
          data: {
            status: 'completed',
            completed_at: closed_at,
            closing_basis: state.books?.partial
              ? PARTIAL_LEDGER_BASIS
              : state.basis,
            book_balance: state.books?.balance ?? null,
            // Contra los libros, lo que cuadró es banco = libros: un saldo
            // inicial mal escrito no deja guardada otra diferencia.
            reconciled_balance:
              state.books?.balance ?? state.reconciled_balance,
            difference: state.books?.difference ?? state.difference,
            ...(pending.length > 0 && {
              pending_items: pending.map(({ kind, id: item_id, required }) => ({
                kind,
                id: item_id,
                required,
              })),
            }),
          },
        });
        return publicRow(closed);
      },
    );
  }

  private throwPending(state: ReconciliationState): never {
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
    throw new VendixHttpException(
      ErrorCodes.BANK_RECONCILIATION_BALANCE_MISMATCH,
    );
  }

  private async closingReport(
    reconciliation: ReconciliationRow,
    state: ReconciliationState,
    pending: ReconciliationSupport[],
    note: string | null,
    user_id: number | null,
    tx: Prisma.TransactionClient,
  ): Promise<ClosingReport> {
    const adjustments = await tx.bank_reconciliation_adjustments.findMany({
      where: { reconciliation_id: reconciliation.id, status: 'approved' },
      include: {
        accounting_entry: { select: ENTRY_WITH_LINES },
      },
    });
    const posted = adjustments.flatMap((item) =>
      item.accounting_entry?.status === 'posted'
        ? counterparts(item.accounting_entry, item).map((part) => ({
            item,
            part,
            entry: item.accounting_entry!,
          }))
        : [],
    );
    const accounts = await tx.chart_of_accounts.findMany({
      where: {
        id: { in: posted.map(({ part }) => part.account_id) },
      },
      select: { id: true, code: true, name: true },
    });
    const names = await this.userNames([
      user_id,
      ...adjustments.map((item) => item.decided_by_user_id),
    ]);
    const amount = (item: { type: string; amount: unknown }) =>
      signedCents(item) / 100;
    return {
      account_name: reconciliation.bank_account.name,
      bank_name: reconciliation.bank_account.bank_name,
      period_start: toDayString(reconciliation.period_start),
      period_end: toDayString(reconciliation.period_end),
      basis: state.basis,
      opening_balance: Number(reconciliation.opening_balance),
      statement_balance: Number(reconciliation.statement_balance),
      book_balance: state.books?.balance ?? null,
      partial: state.books?.partial === true,
      difference: state.books?.difference ?? state.difference,
      later_matched: state.later_matched,
      unidentified: state.unidentified ?? state.statement_gap,
      note,
      closed_by: names.get(user_id ?? 0) ?? null,
      matched: state.matches
        .map((match) => ({
          date: toDayString(match.bank_transaction.transaction_date),
          description: match.bank_transaction.description,
          amount: amount(match.bank_transaction),
          supports: this.describeSupports(match, null).map(
            (support) => support.label,
          ),
          reason: match.match_reason,
          probable: this.isProbable(match),
        }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      pending_bank: state.lines
        .filter(
          (line) =>
            toCents(line.amount) !== 0 &&
            !state.supported_line_ids.has(line.id),
        )
        .map((line) => ({
          date: toDayString(line.transaction_date),
          description: line.description,
          amount: amount(line),
        })),
      pending_records: pending.map((item) => ({
        date: item.date,
        label: item.label,
        description: item.description,
        amount: amount(item),
      })),
      // Repartido en varias cuentas, una fila por cada una.
      adjustments: posted.map(({ item, part, entry }) => {
        const account = accounts.find((row) => row.id === part.account_id);
        const suggestion = item.suggestion as {
          source?: string;
          account_code?: string | null;
          parts?: Array<{ concept: CardFeePart; account_code: string | null }>;
        } | null;
        const suggested_code =
          suggestion?.parts?.find(
            ({ concept }) => cardFeePartLabel(concept) === part.label,
          )?.account_code ?? suggestion?.account_code;
        const concept = CONCEPT_LABELS[item.concept as AdjustmentConcept];
        return {
          date: toDayString(entry.entry_date),
          concept: suggestion?.parts ? `${concept}: ${part.label}` : concept,
          amount: part.amount,
          movements: item.bank_transaction_ids.length,
          account: account ? `${account.code} ${account.name}` : '',
          entry_number: entry.entry_number,
          suggested: !suggestion
            ? ''
            : [suggestion.source === 'ai' ? 'IA' : 'Regla', suggested_code]
                .filter(Boolean)
                .join(' · '),
          approved_by: names.get(item.decided_by_user_id ?? 0) ?? '',
          approved_at: item.created_at.toISOString(),
        };
      }),
    };
  }

  /** Cierres de una conciliación, del primero al último, con quién los hizo. */
  private async closings(reconciliation_id: number) {
    const rows = await this.prisma.bank_reconciliation_closings.findMany({
      where: { reconciliation_id },
      orderBy: { id: 'asc' },
    });
    const names = await this.userNames(
      rows.flatMap((row) => [row.closed_by_user_id, row.reopened_by_user_id]),
    );
    return rows.map((row) => ({
      id: row.id,
      closed_at: row.closed_at,
      closed_by: names.get(row.closed_by_user_id ?? 0) ?? null,
      note: row.note,
      reopened_at: row.reopened_at,
      reopened_by: names.get(row.reopened_by_user_id ?? 0) ?? null,
      reopen_reason: row.reopen_reason,
      report: readClosingReport(row.report),
    }));
  }

  /** Nombre visible; quien ya no está en la tienda también se muestra. */
  async userNames(ids: Array<number | null>): Promise<Map<number, string>> {
    const known = [...new Set(ids.flatMap((id) => id ?? []))];
    if (known.length === 0) return new Map();
    const users = await this.prisma.withoutScope().users.findMany({
      where: { id: { in: known } },
      select: { id: true, first_name: true, last_name: true, username: true },
    });
    return new Map(
      users.map((user) => [
        user.id,
        [user.first_name, user.last_name].filter(Boolean).join(' ') ||
          user.username,
      ]),
    );
  }

  /**
   * P11: por qué no se puede reabrir; `null` = sí se puede. Solo la última
   * cerrada: el mes siguiente ya usó su saldo y sus pendientes.
   */
  async reopenBlock(
    reconciliation: ReconciliationRow,
    db: Db = this.prisma as unknown as Db,
  ): Promise<string | null> {
    if (this.isPreviousMethod(reconciliation)) {
      return 'Se cerró con el método anterior y no se puede reabrir.';
    }
    if (
      !(await this.access.allowsReopen(reconciliation.bank_account.store_id))
    ) {
      return 'La tienda de esta cuenta no permite reabrir conciliaciones.';
    }
    const later = await db.bank_reconciliations.findFirst({
      where: {
        bank_account_id: reconciliation.bank_account_id,
        status: 'completed',
        period_start: { gt: reconciliation.period_end },
      },
      select: { id: true },
    });
    return later
      ? 'Hay un periodo posterior ya conciliado. Reabre primero ese.'
      : null;
  }

  /** Vuelve a abrir la última cerrada; su informe se conserva. */
  async reopen(id: number, reason: string) {
    return this.withLockedReconciliation(
      id,
      async (reconciliation, _, tx) => {
        const block = await this.reopenBlock(reconciliation, tx);
        if (block) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_REOPEN_NOT_ALLOWED,
            block,
          );
        }
        const matches = await tx.bank_reconciliation_matches.findMany({
          where: { reconciliation_id: id },
          select: { bank_transaction_id: true },
        });
        await tx.bank_transactions.updateMany({
          where: {
            id: { in: matches.map((match) => match.bank_transaction_id) },
            bank_account_id: reconciliation.bank_account_id,
          },
          data: { is_reconciled: false },
        });
        await tx.bank_reconciliation_closings.updateMany({
          where: { reconciliation_id: id, reopened_at: null },
          data: {
            reopened_at: new Date(),
            reopened_by_user_id:
              RequestContextService.getContext()?.user_id ?? null,
            reopen_reason: reason,
          },
        });
        const reopened = await tx.bank_reconciliations.update({
          where: { id },
          data: {
            status: 'in_progress',
            completed_at: null,
            closing_basis: null,
            book_balance: null,
            pending_items: Prisma.DbNull,
          },
        });
        return publicRow(reopened);
      },
      { completed: true },
    );
  }

  /** Un cierre con su informe; sin `closing_id`, el último. */
  async closing(id: number, closing_id?: number) {
    await this.assertCanOperate(id);
    const closings = await this.closings(id);
    const closing = closing_id
      ? closings.find((item) => item.id === closing_id)
      : closings.at(-1);
    if (!closing) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_REPORT_NOT_FOUND,
      );
    }
    const policy = await this.access.policy();
    return { closing, timezone: await this.timezone(policy.store_id) };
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

  accountVisibility(policy: BankAccountPolicy): Prisma.bank_accountsWhereInput {
    return canViewAllOrganizationBankAccounts(policy)
      ? { organization_id: policy.organization_id }
      : bankAccountAvailableInStoreWhere(
          policy.store_id,
          policy.organization_id,
        );
  }

  async load(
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
  async withLockedReconciliation<T>(
    id: number,
    action: (
      reconciliation: ReconciliationRow,
      policy: BankAccountPolicy,
      tx: Prisma.TransactionClient,
    ) => Promise<T>,
    options: {
      /** Actúa sobre una cerrada, no sobre una abierta. */
      completed?: boolean;
      /** Un traslado toca dos bancos: los aparta todos, en orden. */
      lock_all_accounts?: boolean;
    } = {},
  ): Promise<T> {
    await this.assertCanOperate(id);
    const policy = await this.access.policy();
    const { bank_account } = await this.load(id, policy);
    return this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        if (options.lock_all_accounts) {
          await tx.$queryRaw`SELECT id FROM bank_accounts WHERE organization_id = ${bank_account.organization_id} ORDER BY id FOR NO KEY UPDATE`;
        } else {
          await this.lockAccount(bank_account.id, tx);
        }
        const reconciliation = await this.load(id, policy, tx);
        const completed = reconciliation.status === 'completed';
        if (completed !== (options.completed ?? false)) {
          throw completed
            ? new VendixHttpException(
                ErrorCodes.BANK_RECONCILIATION_ALREADY_COMPLETED,
              )
            : new VendixHttpException(
                ErrorCodes.BANK_RECONCILIATION_REOPEN_NOT_ALLOWED,
                'Esta conciliación ya está abierta.',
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
  async claimSupports(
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
  async buildState(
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
    const earlier = await this.earlierClosings(reconciliation, db);
    const matched_here_where = {
      bank_reconciliation_matches: {
        some: { reconciliation_id: reconciliation.id },
      },
    };
    const [lines, matches] = await Promise.all([
      db.bank_transactions.findMany({
        where: {
          bank_account_id: reconciliation.bank_account_id,
          AND: [
            {
              OR: [
                matched_here_where,
                // Lo ya conciliado en otro periodo no vuelve a aparecer.
                ...(closed
                  ? []
                  : [
                      {
                        is_reconciled: false,
                        transaction_date: {
                          gte: reconciliation.period_start,
                          lte: reconciliation.period_end,
                        },
                      },
                    ]),
                // Pendientes de un cierre anterior con nota.
                ...(completed
                  ? []
                  : earlier.ranges.map((transaction_date) => ({
                      is_reconciled: false,
                      amount: { not: 0 },
                      transaction_date,
                    }))),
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
      closed
        ? ([] as ReconciliationSupport[])
        : this.loadSupports(reconciliation, policy, basis, db, earlier),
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
    const live = matches.filter(
      (match) =>
        this.supportRows(match).every((row) => this.isSupported(row, basis)) &&
        !closed_elsewhere.has(match.bank_transaction_id),
    );
    // Lo cerrado ya no cambia, y quien ve solo su tienda puede no ver el grupo
    // completo: la suma se comprueba en lo abierto y con todo a la vista.
    const supported =
      completed || own_store_id !== null ? live : this.withExactSum(live);
    const supported_line_ids = new Set(
      supported.map((match) => match.bank_transaction_id),
    );
    // Lo de un periodo anterior ya está en el saldo inicial.
    const carried_line_ids = new Set(
      lines
        .filter((line) => line.transaction_date < reconciliation.period_start)
        .map((line) => line.id),
    );
    const reconciled_cents = supported.reduce(
      (total, match) =>
        carried_line_ids.has(match.bank_transaction_id)
          ? total
          : total + signedCents(match.bank_transaction),
      toCents(reconciliation.opening_balance),
    );
    const difference_cents =
      toCents(reconciliation.statement_balance) - reconciled_cents;
    const statement_gap_cents = lines.reduce(
      (left, line) =>
        carried_line_ids.has(line.id) ? left : left - signedCents(line),
      toCents(reconciliation.statement_balance) -
        toCents(reconciliation.opening_balance),
    );
    // Una línea de $0 no movió plata: no hay nada que cruzar.
    const pending_lines = lines.filter(
      (line) => toCents(line.amount) !== 0 && !supported_line_ids.has(line.id),
    );
    const unmatched_bank = pending_lines.length;
    const unmatched_support = supports.filter((item) => item.required).length;
    const balanced =
      basis === 'ledger'
        ? books?.status === 'ok' && toCents(books.difference) === 0
        : difference_cents === 0;

    const later_cents =
      books?.status === 'ok' ? this.laterCents(supported, reconciliation) : 0;
    const add = (items: Array<{ type: string; amount: unknown }>) =>
      items.reduce((total, item) => total + signedCents(item), 0);
    // Lo que el banco tiene y los libros no, menos lo contrario.
    const unidentified_cents =
      books?.status === 'ok'
        ? toCents(books.difference) -
          add(pending_lines) +
          add(supports.filter((item) => !item.neighbor && !item.opening)) -
          later_cents
        : null;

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
      carried_line_ids,
      unidentified:
        unidentified_cents === null ? null : unidentified_cents / 100,
      later_matched: later_cents / 100,
      has_invalid_matches: supported.length !== matches.length,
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

  /**
   * Cruzado con un asiento posterior al periodo: el banco ya lo tiene y los
   * libros, a esta fecha, todavía no.
   */
  private laterCents(
    matches: MatchRow[],
    reconciliation: ReconciliationRow,
  ): number {
    const end = this.dayAfter(reconciliation.period_end);
    const is_later = (row: SupportRow) =>
      !!row.accounting_entry && row.accounting_entry.entry_date >= end;
    return matches.reduce((total, match) => {
      if (match.items?.length) {
        return (
          total +
          match.items
            .filter(is_later)
            .reduce((sum, item) => sum + toCents(item.amount), 0)
        );
      }
      return is_later(match)
        ? total + signedCents(match.bank_transaction)
        : total;
    }, 0);
  }

  /** Periodos anteriores cerrados con el método nuevo y lo que dejaron. */
  private async earlierClosings(
    reconciliation: ReconciliationRow,
    db: Db,
  ): Promise<EarlierClosings> {
    const rows = await db.bank_reconciliations.findMany({
      where: {
        bank_account_id: reconciliation.bank_account_id,
        status: 'completed',
        closing_basis: { not: null },
        period_end: { lt: reconciliation.period_start },
      },
      select: { period_start: true, period_end: true, pending_items: true },
      orderBy: { period_end: 'asc' },
    });
    const items = new Map<string, boolean>();
    for (const row of rows) {
      const pending = Array.isArray(row.pending_items) ? row.pending_items : [];
      for (const item of pending as unknown as PendingItem[]) {
        items.set(supportKey(item.kind, item.id), item.required);
      }
    }
    return {
      ranges: rows.map((row) => ({
        gte: row.period_start,
        lte: row.period_end,
      })),
      items,
    };
  }

  private carriedIds(earlier: EarlierClosings, kind: SupportKind): number[] {
    return [...earlier.items.keys()]
      .filter((key) => key.startsWith(`${kind}:`))
      .map((key) => Number(key.slice(kind.length + 1)));
  }

  /** Registros de Vendix del periodo que aún no soportan ninguna línea. */
  private async loadSupports(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    basis: ReconciliationBasis,
    db: Db,
    known?: EarlierClosings,
  ): Promise<ReconciliationSupport[]> {
    const earlier = known ?? (await this.earlierClosings(reconciliation, db));
    const seen = new Set<string>();
    const supports = (
      basis === 'ledger'
        ? [
            ...(await this.loadEntries(reconciliation, policy, db, earlier)),
            ...(await this.loadNeighborEntries(reconciliation, policy, db)),
          ]
        : [
            ...(await this.loadPayments(reconciliation, policy, db, earlier)),
            ...(await this.loadExpenses(reconciliation, policy, db)),
          ]
    ).filter((item) => {
      // El mismo asiento puede salir como tardío y como vecino.
      const key = supportKey(item.kind, item.id);
      if (toCents(item.amount) === 0 || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (supports.length === 0) return [];

    const ids = (kind: SupportKind) =>
      supports.filter((item) => item.kind === kind).map((item) => item.id);
    const { bank_account_id, bank_account } = reconciliation;
    const by_entry = { accounting_entry_id: { in: ids('entry') } };
    const by_record = [
      { payment_id: { in: ids('payment') } },
      { expense_id: { in: ids('expense') } },
    ];
    const columns = {
      accounting_entry_id: true,
      payment_id: true,
      expense_id: true,
    } as const;
    const used = await db.bank_reconciliation_matches.findMany({
      where: {
        OR: [
          {
            // Un traslado entre dos bancos propios es un solo asiento y
            // soporta una línea en cada uno: solo cuenta lo usado en este.
            OR: [by_entry, { items: { some: by_entry } }],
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
          ...by_record,
          { items: { some: { OR: by_record } } },
        ],
      },
      select: {
        ...columns,
        items: { select: columns },
        reconciliation_id: true,
        reconciliation: { select: { status: true } },
      },
    });
    const keysOf = (match: (typeof used)[number]) =>
      [match, ...match.items].flatMap((row) => [
        ...(row.accounting_entry_id
          ? [supportKey('entry', row.accounting_entry_id)]
          : []),
        ...(row.payment_id ? [supportKey('payment', row.payment_id)] : []),
        ...(row.expense_id ? [supportKey('expense', row.expense_id)] : []),
      ]);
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
    return (
      supports
        .filter((item) => !settled.has(supportKey(item.kind, item.id)))
        // Un registro de los días vecinos que ya usa otra no aporta aquí.
        .filter(
          (item) =>
            !item.neighbor || !elsewhere.has(supportKey(item.kind, item.id)),
        )
        .map((item) =>
          elsewhere.has(supportKey(item.kind, item.id))
            ? {
                ...item,
                selectable: false,
                blocked_by: 'other_reconciliation' as const,
              }
            : item,
        )
        .sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)
    );
  }

  private async loadEntries(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    db: Db,
    earlier: EarlierClosings,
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
          { id: { in: this.carriedIds(earlier, 'entry') } },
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

    const centsOf = (entry: (typeof entries)[number]) =>
      entry.accounting_entry_lines.reduce(
        (total, line) =>
          total + toCents(line.debit_amount) - toCents(line.credit_amount),
        0,
      );
    const opening_id = await this.openingEntryId(
      reconciliation,
      entries.map((entry) => ({ ...entry, cents: centsOf(entry) })),
      db,
    );

    return entries.flatMap((entry): ReconciliationSupport[] => {
      const { root, steps } = chainOf(entry);
      if (reversed_ids.has(entry.id) || steps % 2 === 1) return [];
      if (entry.source_type === ROUNDING_SOURCE && entry.status === 'posted') {
        return [];
      }
      // La reversión de un asiento de otro periodo sí mueve el saldo de este:
      // se muestra para explicar la diferencia, sin poder cruzarla.
      const is_reversal = root.source_type === 'reversal';
      const cents = centsOf(entry);
      if (cents === 0) return [];
      const was_required = earlier.items.get(supportKey('entry', entry.id));
      const carried = was_required !== undefined;
      const opening = entry.id === opening_id;
      const closed_period =
        !carried && entry.entry_date < reconciliation.period_start;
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
          required:
            !is_reversal &&
            !closed_period &&
            !opening &&
            was_required !== false,
          selectable: entry.status === 'posted' && !is_reversal,
          ...(carried && { carried }),
          ...(opening && { opening }),
          ...(closed_period && { closed_period }),
          ...(is_reversal && { blocked_by: 'other_period_reversal' as const }),
        },
      ];
    });
  }

  /**
   * El asiento con el que empezaron los libros de esta cuenta no pasó por el
   * banco: ya está en el saldo inicial. Es el primer movimiento de la cuenta y
   * vale lo mismo que ese saldo, o lo dice su tipo o su descripción.
   */
  private async openingEntryId(
    reconciliation: ReconciliationRow,
    entries: Array<{
      id: number;
      entry_date: Date;
      description: string | null;
      status: string;
      source_type: string | null;
      cents: number;
    }>,
    db: Db,
  ): Promise<number | null> {
    const opening = toCents(reconciliation.opening_balance);
    const [first] = entries
      .filter(
        (entry) =>
          entry.status === 'posted' &&
          MANUAL_SOURCES.includes(entry.source_type) &&
          entry.cents !== 0 &&
          (entry.cents === opening ||
            entry.source_type === MANUAL_ENTRY_MARKS.opening ||
            OPENING_TEXT.test(entry.description ?? '')),
      )
      .sort((a, b) => +a.entry_date - +b.entry_date || a.id - b.id);
    if (!first) return null;
    const before = await db.accounting_entry_lines.count({
      where: {
        account_id: reconciliation.bank_account.chart_account_id!,
        entry: {
          status: { in: REPORT_ENTRY_STATUSES },
          entry_date: { lt: first.entry_date },
        },
      },
    });
    return before === 0 ? first.id : null;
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

  /**
   * Asientos de los días vecinos al periodo: una venta del 31 que el banco
   * abona el 1 (H11). Solo los vigentes; lo de un periodo ya cerrado sale, si
   * hace falta, por `lateEntriesWhere`.
   */
  private async loadNeighborEntries(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    db: Db,
  ): Promise<ReconciliationSupport[]> {
    const account_id = reconciliation.bank_account.chart_account_id;
    if (!account_id) return [];
    const { period_start, period_end } = reconciliation;
    const { from, to } = this.neighborRange(reconciliation);
    const account_lines: Prisma.accounting_entry_linesWhereInput = {
      account_id,
      ...storeLineWhere(this.ledgerStoreId(reconciliation, policy)),
    };
    const [entries, isClosed] = await Promise.all([
      db.accounting_entries.findMany({
        where: {
          status: 'posted',
          OR: [
            { entry_date: { gte: from, lt: period_start } },
            {
              entry_date: {
                gte: this.addDays(period_end, 1),
                lt: this.addDays(to, 1),
              },
            },
          ],
          accounting_entry_lines: { some: account_lines },
        },
        select: {
          id: true,
          entry_number: true,
          entry_date: true,
          description: true,
          source_type: true,
          accounting_entry_lines: {
            where: account_lines,
            select: { debit_amount: true, credit_amount: true },
          },
        },
      }),
      this.closedDays(reconciliation, db),
    ]);
    return entries.flatMap((entry): ReconciliationSupport[] => {
      const date = toDayString(entry.entry_date);
      if (entry.source_type === 'reversal' || isClosed(date)) return [];
      const cents = entry.accounting_entry_lines.reduce(
        (total, line) =>
          total + toCents(line.debit_amount) - toCents(line.credit_amount),
        0,
      );
      return [
        {
          kind: 'entry',
          id: entry.id,
          date,
          label: entry.entry_number,
          description: entry.description ?? '',
          amount: Math.abs(cents) / 100,
          type: cents > 0 ? 'credit' : 'debit',
          required: false,
          selectable: true,
          neighbor: true,
          ...(entry.entry_date > period_end && { later: true }),
        },
      ];
    });
  }

  /** ¿Un día vecino pertenece a otro periodo ya cerrado con el método nuevo? */
  private async closedDays(
    reconciliation: ReconciliationRow,
    db: Db,
  ): Promise<(date: string) => boolean> {
    const { from, to } = this.neighborRange(reconciliation);
    const closed = await db.bank_reconciliations.findMany({
      where: {
        id: { not: reconciliation.id },
        bank_account_id: reconciliation.bank_account_id,
        status: 'completed',
        closing_basis: { not: null },
        period_start: { lte: to },
        period_end: { gte: from },
      },
      select: { period_start: true, period_end: true },
    });
    const ranges = closed.map((row) => [
      toDayString(row.period_start),
      toDayString(row.period_end),
    ]);
    return (date) =>
      ranges.some(([start, end]) => date >= start && date <= end);
  }

  /** Marca lo de los días vecinos: se ofrece, pero no es obligatorio. */
  private asNeighbor(
    support: ReconciliationSupport,
    reconciliation: ReconciliationRow,
    isClosed: (date: string) => boolean,
  ): ReconciliationSupport {
    const { date } = support;
    if (
      date >= toDayString(reconciliation.period_start) &&
      date <= toDayString(reconciliation.period_end)
    ) {
      return support;
    }
    return {
      ...support,
      required: false,
      neighbor: true,
      ...(date > toDayString(reconciliation.period_end) && { later: true }),
      ...(isClosed(date) && { closed_period: true }),
    };
  }

  /**
   * Movimientos sin cruzar de los días vecinos: si ya explican un registro, el
   * automático no se lo quita a su mes.
   */
  private async loadOutsideLines(
    reconciliation: ReconciliationRow,
    state: ReconciliationState,
    db: Db,
  ): Promise<StatementLine[]> {
    const { from, to } = this.neighborRange(reconciliation);
    const lines = await db.bank_transactions.findMany({
      where: {
        bank_account_id: reconciliation.bank_account_id,
        is_reconciled: false,
        bank_reconciliation_matches: { none: {} },
        // Lo pendiente de un cierre anterior ya compite como propio.
        id: { notIn: [...state.carried_line_ids] },
        OR: [
          { transaction_date: { gte: from, lt: reconciliation.period_start } },
          { transaction_date: { gt: reconciliation.period_end, lte: to } },
        ],
      },
    });
    return lines.map((line) => ({
      ...this.toStatementLine(line),
      outside: true,
    }));
  }

  private neighborRange(reconciliation: ReconciliationRow) {
    return {
      from: this.addDays(reconciliation.period_start, -NEIGHBOR_DAYS),
      to: this.addDays(reconciliation.period_end, NEIGHBOR_DAYS),
    };
  }

  private async loadPayments(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    db: Db,
    earlier: EarlierClosings,
  ): Promise<ReconciliationSupport[]> {
    const store_id = this.recordsStoreId(reconciliation, policy);
    const timezone = await this.timezone(store_id ?? policy.store_id);
    const { startDate, endDate } = this.localRange(reconciliation, timezone);
    const range = { gte: startDate, lte: endDate };
    const where: Prisma.paymentsWhereInput = {
      state: { in: [...RECEIVED_PAYMENT_STATES] },
      AND: [
        {
          OR: [
            { paid_at: range },
            { paid_at: null, created_at: range },
            { id: { in: this.carriedIds(earlier, 'payment') } },
          ],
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
    const payments =
      store_id !== policy.store_id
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

    const isClosed = await this.closedDays(reconciliation, db);
    return payments.map((payment) => {
      const support = {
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
        unassigned: payment.bank_account_id === null,
        reference: payment.gateway_reference,
        channel: payment.store_payment_method?.display_name ?? null,
      };
      return earlier.items.has(supportKey('payment', payment.id)) &&
        support.date < toDayString(reconciliation.period_start)
        ? { ...support, carried: true }
        : this.asNeighbor(support, reconciliation, isClosed);
    });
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
      // QUI-1423: si dice de dónde salió, solo explica la cuenta de ese banco.
      AND: [
        {
          OR: [
            { payment_source: null },
            {
              payment_source: 'bank',
              OR: [
                { bank_account_id: null },
                { bank_account_id: reconciliation.bank_account.id },
              ],
            },
          ],
        },
      ],
      OR: [
        { paid_at: { gte: startDate, lte: endDate } },
        {
          paid_at: null,
          expense_date: {
            gte: this.neighborRange(reconciliation).from,
            lt: this.dayAfter(this.neighborRange(reconciliation).to),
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
      bank_account_id: true,
    } as const;
    const expenses =
      store_id !== policy.store_id
        ? await this.prisma.withoutScope().expenses.findMany({
            where: {
              ...where,
              ...(store_id !== null && { store_id }),
              organization_id: policy.organization_id,
            },
            select,
          })
        : await db.expenses.findMany({ where, select });

    const isClosed = await this.closedDays(reconciliation, db);
    return expenses.map((expense) =>
      this.asNeighbor(
        {
          kind: 'expense' as const,
          id: expense.id,
          date: expense.paid_at
            ? localDateString(expense.paid_at, timezone)
            : toDayString(expense.expense_date),
          label: `Gasto #${expense.id}`,
          description: expense.description ?? '',
          amount: Number(expense.amount),
          type: 'debit' as const,
          // Uno sin banco no dice de qué cuenta salió: pudo ser efectivo.
          required: expense.bank_account_id != null,
          selectable: true,
          unassigned: expense.bank_account_id == null,
        },
        reconciliation,
        isClosed,
      ),
    );
  }

  /**
   * De qué tienda son los registros que explican la cuenta: la dueña, aunque
   * la persona esté parada en otra; `null` = todas las de la organización
   * (responsable de una cuenta compartida).
   */
  recordsStoreId(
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
  ledgerStoreId(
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
  assertBooksReady(books: Books | null): void {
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
  private isSupported(row: SupportRow, basis: ReconciliationBasis): boolean {
    if (row.accounting_entry) {
      return row.accounting_entry.status === 'posted';
    }
    if (basis === 'ledger') return false;
    if (row.payment) {
      return (RECEIVED_PAYMENT_STATES as readonly string[]).includes(
        row.payment.state,
      );
    }
    return (
      !!row.expense &&
      (PAID_EXPENSE_STATES as readonly string[]).includes(row.expense.state)
    );
  }

  /** Los registros de un cruce: el suyo, o los de su detalle. */
  private supportRows(match: MatchRow): SupportRow[] {
    return match.items?.length ? match.items : [match];
  }

  private keyOfRow(row: SupportRow): string[] {
    if (row.accounting_entry) {
      return [supportKey('entry', row.accounting_entry.id)];
    }
    if (row.payment) return [supportKey('payment', row.payment.id)];
    return row.expense ? [supportKey('expense', row.expense.id)] : [];
  }

  /**
   * Movimientos cruzados juntos: comparten el registro. Un cruce de antes, sin
   * valor guardado, siempre va solo.
   */
  private groupKey(match: MatchRow): string {
    const [key] = this.keyOfRow(match);
    return key && match.support_amount != null ? key : `match:${match.id}`;
  }

  /**
   * Lo repartido suma exacto con lo que valen hoy los registros. Si el valor
   * de una venta cambió, o quedó suelta una parte del grupo, el cruce ya no
   * sirve. Un registro usado dos veces sin ser un grupo tampoco.
   */
  private withExactSum(matches: MatchRow[]): MatchRow[] {
    const lines_of = new Map<string, number>();
    const uses = new Map<string, number>();
    for (const match of matches) {
      const group = this.groupKey(match);
      lines_of.set(
        group,
        (lines_of.get(group) ?? 0) + signedCents(match.bank_transaction),
      );
      for (const key of this.supportRows(match).flatMap((row) =>
        this.keyOfRow(row),
      )) {
        uses.set(key, (uses.get(key) ?? 0) + 1);
      }
    }
    const unchanged = (row: SupportRow, amount: unknown) => {
      const record = row.payment ?? row.expense;
      return !record || toCents(record.amount) === Math.abs(toCents(amount));
    };
    return matches.filter((match) => {
      const total = lines_of.get(this.groupKey(match));
      if (match.items?.length) {
        return (
          match.items.every((item) => unchanged(item, item.amount)) &&
          match.items.reduce((sum, item) => sum + toCents(item.amount), 0) ===
            total
        );
      }
      if (match.support_amount == null) {
        return this.keyOfRow(match).every((key) => uses.get(key) === 1);
      }
      return (
        unchanged(match, match.support_amount) &&
        toCents(match.support_amount) === total
      );
    });
  }

  /** Guarda los cruces: un registro en su columna; varios, en el detalle. */
  async saveMatches(
    reconciliation_id: number,
    matches: Array<
      Pick<ProposedMatch, 'line_ids' | 'supports' | 'confidence'> & {
        match_type: 'auto' | 'manual';
        reason?: string;
        notes?: string;
      }
    >,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const common = (match: (typeof matches)[number]) => ({
      reconciliation_id,
      match_type: match.match_type,
      confidence_score: match.confidence,
      match_reason: match.reason ?? null,
      notes: match.notes || null,
      matched_by_user_id: RequestContextService.getContext()?.user_id ?? null,
    });
    const single = matches.filter((match) => match.supports.length === 1);
    if (single.length > 0) {
      await tx.bank_reconciliation_matches.createMany({
        data: single.flatMap((match) =>
          match.line_ids.map((bank_transaction_id) => ({
            ...common(match),
            bank_transaction_id,
            support_amount: signedCents(match.supports[0]) / 100,
            ...this.supportColumns(
              match.supports[0].kind,
              match.supports[0].id,
            ),
          })),
        ),
      });
    }
    for (const match of matches.filter((item) => item.supports.length > 1)) {
      await tx.bank_reconciliation_matches.create({
        data: {
          ...common(match),
          bank_transaction_id: match.line_ids[0],
          items: {
            create: match.supports.map((support) => ({
              ...this.supportColumns(support.kind, support.id),
              amount: signedCents(support) / 100,
            })),
          },
        },
      });
    }
  }

  /** Movimientos del periodo que se pueden cruzar aquí. */
  pendingLines(state: ReconciliationState): StatementLine[] {
    const matched = new Set(
      state.matches.map((match) => match.bank_transaction_id),
    );
    return state.lines
      .filter(
        (line) =>
          toCents(line.amount) !== 0 &&
          !matched.has(line.id) &&
          !state.taken_line_ids.has(line.id),
      )
      .map((line) => ({
        ...this.toStatementLine(line),
        ...(state.carried_line_ids.has(line.id) && { carried: true }),
      }));
  }

  /** Pendientes y con qué se podrían cruzar: la pantalla y los ajustes leen lo mismo. */
  suggestions(state: ReconciliationState) {
    const read = new Map(state.lines.map((line) => [line.id, line]));
    const lines: PendingLine[] = this.pendingLines(state).map((line) => ({
      ...line,
      ai_cause: read.get(line.id)?.ai_cause ?? null,
      ai_confidence: Number(read.get(line.id)?.ai_confidence ?? 0),
    }));
    return {
      lines,
      ...suggestPending(lines, state.supports, state.basis === 'ledger'),
    };
  }

  private undoneMatches(reconciliation: ReconciliationRow): Set<string> {
    const saved = reconciliation.undone_matches;
    return new Set(
      Array.isArray(saved)
        ? saved.filter((item): item is string => typeof item === 'string')
        : [],
    );
  }

  /**
   * Un cruce sin los registros de otra tienda: quien no concilia la cuenta no
   * los recibe, tampoco sin mostrar.
   */
  private visibleMatch(match: MatchRow, own_store_id: number | null) {
    if (own_store_id === null) return match;
    const own = (row: SupportRow) =>
      this.storeOfRow(row) === own_store_id
        ? row
        : { accounting_entry: null, payment: null, expense: null };
    return {
      ...match,
      ...(this.storeOfRow(match) !== own_store_id && {
        accounting_entry_id: null,
        payment_id: null,
        expense_id: null,
        support_amount: null,
        match_reason: null,
        notes: null,
      }),
      ...pickSupport(own(match)),
      items: match.items.filter(
        (item) => this.storeOfRow(item) === own_store_id,
      ),
    };
  }

  private storeOfRow({ accounting_entry, payment, expense }: SupportRow) {
    return (
      accounting_entry?.store_id ??
      payment?.orders.store_id ??
      expense?.store_id ??
      null
    );
  }

  private isProbable(match: MatchRow): boolean {
    return (
      match.match_type === 'auto' &&
      match.confidence_score !== null &&
      Number(match.confidence_score) < PROBABLE_BELOW
    );
  }

  /**
   * El ajuste contabilizado no se suelta del movimiento que lo originó. Un
   * traslado cruzado en el otro banco sí: allá es un registro más.
   */
  private async assertNoPostedAdjustment(
    match: MatchRow,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    const entry_ids = this.supportRows(match).flatMap((row) =>
      row.accounting_entry?.status === 'posted' ? row.accounting_entry.id : [],
    );
    if (entry_ids.length === 0) return;
    const adjustment = await tx.bank_reconciliation_adjustments.findFirst({
      where: {
        reconciliation_id: match.reconciliation_id,
        accounting_entry_id: { in: entry_ids },
        status: 'approved',
      },
      select: { id: true },
    });
    if (adjustment) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_POSTED,
      );
    }
  }

  private describeSupport(match: MatchRow, own_store_id: number | null) {
    const [first] = this.describeSupports(match, own_store_id);
    if (!first) return null;
    const { kind, id, label, description } = first;
    return { kind, id, label, description };
  }

  /** `own_store_id`: quien no concilia la cuenta ve solo lo de su tienda. */
  private describeSupports(
    match: MatchRow,
    own_store_id: number | null,
  ): DescribedSupport[] {
    const grouped = !!match.items?.length;
    return this.supportRows(match).flatMap((row): DescribedSupport[] => {
      const amount = Number(
        grouped
          ? (row as MatchRow['items'][number]).amount
          : (match.support_amount ?? signedCents(match.bank_transaction) / 100),
      );
      const value = {
        amount: Math.abs(amount),
        type: amount < 0 ? ('debit' as const) : ('credit' as const),
      };
      const { accounting_entry: entry, payment, expense } = row;
      if (own_store_id !== null && this.storeOfRow(row) !== own_store_id) {
        return [];
      }
      if (entry) {
        return [
          {
            kind: 'entry' as const,
            id: entry.id,
            label: entry.entry_number,
            description: entry.description ?? '',
            ...value,
          },
        ];
      }
      if (payment) {
        return [
          {
            kind: 'payment' as const,
            id: payment.id,
            label: `Venta ${payment.orders.order_number}`,
            description: '',
            ...value,
          },
        ];
      }
      return expense
        ? [
            {
              kind: 'expense' as const,
              id: expense.id,
              label: `Gasto #${expense.id}`,
              description: expense.description ?? '',
              ...value,
            },
          ]
        : [];
    });
  }

  private supportColumns(kind: SupportKind, id: number) {
    return {
      accounting_entry_id: kind === 'entry' ? id : null,
      payment_id: kind === 'payment' ? id : null,
      expense_id: kind === 'expense' ? id : null,
    };
  }

  async persistBalances(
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

  toStatementLine(
    line: Prisma.bank_transactionsGetPayload<object>,
  ): StatementLine {
    return {
      id: line.id,
      date: toDayString(line.transaction_date),
      description: line.description,
      amount: Number(line.amount),
      type: line.type,
      reference: line.reference,
    };
  }

  private dayAfter(date: Date): Date {
    return this.addDays(date, 1);
  }

  private addDays(date: Date, days: number): Date {
    return new Date(date.getTime() + days * DAY_MS);
  }

  private timezone(store_id: number): Promise<string> {
    return store_id
      ? resolveStoreTimezone(this.prisma, store_id)
      : Promise.resolve(DEFAULT_STORE_TIMEZONE);
  }

  /** El periodo y sus días vecinos, en la hora de la tienda. */
  private localRange(reconciliation: ReconciliationRow, timezone: string) {
    const { from, to } = this.neighborRange(reconciliation);
    return resolveLocalDateRange(
      { date_from: toDayString(from), date_to: toDayString(to) },
      timezone,
    );
  }
}
