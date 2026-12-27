import { Injectable, Logger } from '@nestjs/common';
import { payment_methods_type_enum, Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { BankAccountPolicy } from '../../../../common/helpers/bank-account-availability.helper';
import { normalizeNit } from '../../../../common/utils/nit.util';
import { recordTriggerEvent } from '../../workflows/engine/workflow-trigger.outbox';
import {
  ensureFiscalMonthPeriodInTx,
  findLockedYear,
} from '../fiscal-periods/fiscal-period-lifecycle.service';
import { MANUAL_SOURCE_TYPES } from '../source-documents/source-document-registry';
import { entryLineStoreId } from '../shared/entry-line-store';
import {
  ADJUSTMENT_ACCOUNT_PREFIXES,
  suggestAccount,
} from './adjustment-accounts.util';
import { BankReconciliationAccessService } from './bank-reconciliation-access.service';
import {
  AdjustmentChoiceDto,
  ApproveAdjustmentDto,
  ManualAdjustmentDto,
} from './dto/adjustments.dto';
import { ReconciliationCauseAiService } from './reconciliation-cause-ai.service';
import {
  ADJUSTMENT_SOURCE,
  AdjustmentConcept,
  AdjustmentDraft,
  CARD_FEE_PARTS,
  CauseInput,
  CONCEPT_LABELS,
  LineCause,
  OtherAccountLine,
  RecordedCost,
  ROUNDING_LIMIT_CENTS,
  ROUNDING_SOURCE,
  cardFeePartLabel,
  draftNotice,
  explainLines,
  isAcquirer,
  isAcquirerFee,
  isWithholding,
  money,
  namesBankCost,
} from './statement-causes.util';
import {
  NEIGHBOR_DAYS,
  ReconciliationSupport,
  StatementLine,
  suggestMatches,
  supportKey,
  toCents,
  toDayString,
} from './statement-matching.util';
import {
  Db,
  ENTRY_WITH_LINES,
  ReconciliationRow,
  ReconciliationState,
  StatementReconciliationService,
  counterparts,
} from './statement-reconciliation.service';

const ROUNDING_KEY = 'rounding';
const MAX_CANDIDATES = 3;
/** Lo que cuentan los asientos de un gasto. */
const EXPENSE_SOURCES = [
  'expense.approved',
  'expense.paid',
  'expense.cancelled',
  'expense.refunded',
];
/** Lo que descuenta el banco al abonar: tarjetas y pasarelas. */
const CARD_METHODS: payment_methods_type_enum[] = ['card', 'wompi', 'paypal', 'addi'];
const DAY_MS = 86_400_000;

export interface Account {
  id: number;
  code: string;
  name: string;
}
/** Venta o cartera sin pago por el mismo valor de un abono (P8). */
export interface PaymentCandidate {
  kind: 'order' | 'receivable';
  id: number;
  label: string;
}
interface Analysis {
  causes: Map<number, LineCause>;
  drafts: AdjustmentDraft[];
  candidates: Map<number, PaymentCandidate[]>;
}
type AdjustmentRow = Prisma.bank_reconciliation_adjustmentsGetPayload<{
  include: {
    accounting_entry: { select: typeof ENTRY_WITH_LINES };
  };
}>;

/** Una contrapartida del asiento, en centavos y sin signo. */
interface EntryPart {
  account_id: number;
  label: string;
  cents: number;
  /** Solo si no es la del asiento. */
  store_id?: number | null;
  /** Quien practicó la retención. */
  third_party?: {
    third_party_document_type: string;
    third_party_tax_id: string;
    third_party_dv: string;
    third_party_name: string;
  };
}

/** El nombre del gasto o su categoría dicen que es un costo del banco. */
const isBankExpense = (
  expense:
    | {
        description: string | null;
        expense_categories: {
          name: string;
          account_code: string | null;
        } | null;
      }
    | undefined,
): boolean =>
  namesBankCost(expense?.description) ||
  namesBankCost(expense?.expense_categories?.name) ||
  !!expense?.expense_categories?.account_code?.startsWith('5305');

const signed = (line: Pick<StatementLine, 'type' | 'amount'>): number =>
  (line.type === 'credit' ? 1 : -1) * toCents(line.amount);

/** `2026-11` → `noviembre de 2026`. */
const monthLabel = (month: string): string =>
  new Intl.DateTimeFormat('es-CO', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${month}-01`));

/**
 * QUI-1330 (E3) — causas de lo que no cruza y ajustes contables. Las
 * propuestas se calculan al leer; un asiento existe solo cuando una persona
 * con permiso lo aprueba, y nace cruzado con sus movimientos. Todo va con la
 * cuenta bloqueada: un segundo clic ya no encuentra el movimiento pendiente.
 */
@Injectable()
export class ReconciliationAdjustmentsService {
  private readonly logger = new Logger(ReconciliationAdjustmentsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly statement: StatementReconciliationService,
    private readonly access: BankReconciliationAccessService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly ai: ReconciliationCauseAiService,
  ) {}

  /** Causas, propuestas y lo ya aprobado, para quien concilia la cuenta. */
  async overview(id: number) {
    await this.statement.assertCanOperate(id);
    const db = this.prisma as unknown as Db;
    const policy = await this.access.policy();
    const reconciliation = await this.statement.load(id, policy);
    const open = reconciliation.status !== 'completed';
    const state = open
      ? await this.statement.buildState(reconciliation, policy, db, null)
      : null;
    const ready =
      !!state && (state.books === null || state.books.status === 'ok');
    const analysis = ready
      ? await this.analyze(reconciliation, policy, state, db)
      : null;
    const [applied, accounts, ai] = await Promise.all([
      this.applied(id),
      this.suggestedAccounts(analysis?.drafts ?? []),
      analysis ? this.ai.status() : ('off' as const),
    ]);
    const several_months =
      toDayString(reconciliation.period_start).slice(0, 7) !==
      toDayString(reconciliation.period_end).slice(0, 7);
    const lines = new Map((state?.lines ?? []).map((line) => [line.id, line]));
    return {
      can_adjust: ready && state.basis === 'ledger',
      ai,
      /** Lo que las reglas no reconocen y la IA todavía no ha visto. */
      can_ask_ai: [...(analysis?.causes ?? [])].filter(([line_id, cause]) => {
        const line = lines.get(line_id);
        return (
          cause.kind === 'unknown' &&
          !!line &&
          !line.ai_cause &&
          this.ai.canAsk(line)
        );
      }).length,
      causes: [...(analysis?.causes ?? [])].map(([line_id, cause]) => ({
        bank_transaction_id: line_id,
        ...cause,
        candidates: analysis?.candidates.get(line_id) ?? [],
      })),
      proposals: (analysis?.drafts ?? []).map((draft) => ({
        key: draft.key,
        concept: draft.concept,
        label: [
          CONCEPT_LABELS[draft.concept],
          several_months && draft.month && monthLabel(draft.month),
        ]
          .filter(Boolean)
          .join(' · '),
        reason: draft.reason,
        source: draft.source,
        confidence: draft.confidence,
        amount: draft.cents / 100,
        bank_transaction_ids: draft.line_ids,
        supports: draft.supports.map((support) => ({
          kind: support.kind,
          id: support.id,
          label: support.label,
          date: support.date,
          amount: support.amount,
        })),
        account: accounts.get(draft.key) ?? null,
        /** La otra cuenta del traslado no se elige. */
        account_fixed: draft.fixed_account_id !== undefined,
        ...(draft.counterpart && {
          counterpart: {
            bank_account_name: draft.counterpart.bank_account_name,
            date: draft.counterpart.date,
            description: draft.counterpart.description,
          },
        }),
        /** El gasto que ya está en los libros, para comparar los dos. */
        ...(draft.recorded && {
          recorded: draft.recorded.map((item) => ({
            id: item.id,
            label: item.label,
            description: item.description,
            date: item.date,
            amount: item.amount,
          })),
        }),
        notice: draftNotice(draft),
        /** Se aprueba repartido, con los valores del soporte. */
        ...(draft.concept === 'card_fee' && {
          parts: CARD_FEE_PARTS.map((concept) => ({
            concept,
            label: cardFeePartLabel(concept),
            account: accounts.get(`${draft.key}|${concept}`) ?? null,
          })),
        }),
      })),
      applied,
    };
  }

  /** Contabiliza lo aprobado, uno o varios a la vez: todo o nada. */
  async approve(id: number, items: ApproveAdjustmentDto[]) {
    const entries = await this.statement.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        const state = await this.openLedger(reconciliation, policy, tx);
        const { drafts } = await this.analyze(
          reconciliation,
          policy,
          state,
          tx,
        );
        const accounts = await this.suggestedAccounts(drafts, tx);
        const numbers: string[] = [];
        for (const item of items) {
          const chosen = this.choose(drafts, item, state);
          if (chosen.cents !== toCents(item.amount) || chosen.cents === 0) {
            throw new VendixHttpException(
              ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED,
            );
          }
          const suggested = accounts.get(chosen.key);
          const parts = this.partsOf(chosen, item);
          numbers.push(
            await this.post(
              reconciliation,
              policy,
              {
                ...chosen,
                parts,
                suggestion: {
                  source: chosen.source,
                  concept: chosen.concept,
                  account_code: suggested?.code ?? null,
                  ...(item.parts && {
                    parts: item.parts.map(({ concept }) => ({
                      concept,
                      account_code:
                        accounts.get(`${chosen.key}|${concept}`)?.code ?? null,
                    })),
                  }),
                  amount: chosen.cents / 100,
                  confidence: chosen.confidence,
                  reason: chosen.reason,
                  ...(chosen.recorded && {
                    recorded: chosen.recorded.map(({ id, amount }) => ({
                      entry_id: id,
                      // Un total puede quedar aprobado por partes.
                      cents:
                        chosen.recorded!.length === 1
                          ? Math.abs(chosen.cents)
                          : toCents(amount),
                    })),
                  }),
                },
              },
              tx,
            ),
          );
        }
        await this.statement.persistBalances(reconciliation, policy, tx);
        return numbers;
      },
      {
        // Un gasto no dice de qué banco es: dos bancos podrían usar el mismo.
        lock_all_accounts: items.some((item) =>
          /^(?:transfer|expense):/.test(item.key),
        ),
      },
    );
    this.logger.log(
      `Reconciliation ${id}: ${entries.length} adjustments approved`,
    );
    return { entry_numbers: entries };
  }

  /** Ajuste que arma la persona sobre movimientos pendientes. */
  async createManual(id: number, dto: ManualAdjustmentDto) {
    const entry_number = await this.statement.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        const state = await this.openLedger(reconciliation, policy, tx);
        const lines = this.pending(state, dto.bank_transaction_ids);
        const cents = lines.reduce((total, line) => total + signed(line), 0);
        if (cents === 0) {
          throw new VendixHttpException(
            ErrorCodes.BANK_RECONCILIATION_AMOUNT_MISMATCH,
            'Los movimientos elegidos suman $0: no hay nada que ajustar.',
          );
        }
        const number = await this.post(
          reconciliation,
          policy,
          {
            concept: 'other',
            line_ids: dto.bank_transaction_ids,
            supports: [],
            cents,
            parts: [
              {
                account_id: dto.account_id,
                label: CONCEPT_LABELS.other,
                cents: Math.abs(cents),
              },
            ],
            suggestion: null,
            description: dto.description?.trim(),
          },
          tx,
        );
        await this.statement.persistBalances(reconciliation, policy, tx);
        return number;
      },
    );
    return { entry_numbers: [entry_number] };
  }

  /** «No es eso»: queda guardado y no se vuelve a proponer. */
  async discard(id: number, item: AdjustmentChoiceDto): Promise<void> {
    await this.statement.withLockedReconciliation(
      id,
      async (reconciliation, policy, tx) => {
        const state = await this.openLedger(reconciliation, policy, tx);
        const { drafts } = await this.analyze(
          reconciliation,
          policy,
          state,
          tx,
        );
        const chosen = this.choose(drafts, item, state);
        await tx.bank_reconciliation_adjustments.create({
          data: {
            reconciliation_id: id,
            concept: chosen.concept,
            status: 'discarded',
            amount: chosen.cents / 100,
            bank_transaction_ids: chosen.line_ids,
            suggestion: {
              source: chosen.source,
              concept: chosen.concept,
              amount: chosen.cents / 100,
              confidence: chosen.confidence,
              reason: chosen.reason,
            },
            decided_by_user_id: this.userId(),
          },
        });
      },
    );
  }

  /** Pregunta a la IA por lo que las reglas no reconocen (T12). */
  async explain(id: number) {
    await this.statement.assertCanOperate(id);
    const db = this.prisma as unknown as Db;
    const policy = await this.access.policy();
    const reconciliation = await this.statement.load(id, policy);
    if (reconciliation.status === 'completed') {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_ALREADY_COMPLETED,
      );
    }
    const state = await this.statement.buildState(
      reconciliation,
      policy,
      db,
      null,
    );
    this.statement.assertBooksReady(state.books);
    const { causes } = await this.analyze(reconciliation, policy, state, db);
    const unknown = state.lines.filter(
      (line) => causes.get(line.id)?.kind === 'unknown' && !line.ai_cause,
    );
    const answers = await this.ai.classify(
      id,
      unknown.map((line) => this.statement.toStatementLine(line)),
    );
    // «No sé» también se guarda: no se vuelve a preguntar ni a cobrar.
    for (const { id: line_id, cause, confidence } of answers) {
      await this.prisma.bank_transactions.updateMany({
        where: {
          id: line_id,
          bank_account_id: reconciliation.bank_account_id,
        },
        data: { ai_cause: cause, ai_confidence: confidence },
      });
    }
    return {
      asked: answers.length,
      recognized: answers.filter((item) => item.cause !== 'unknown').length,
    };
  }

  // ─── Análisis ──────────────────────────────────────────────────────

  private async analyze(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    state: ReconciliationState,
    db: Db,
  ): Promise<Analysis> {
    // Lo que tiene con qué cruzarse no se ajusta: se cruza.
    const {
      lines: pending,
      suggestions,
      reserved,
    } = this.statement.suggestions(state);
    const lines = pending.filter((line) => !suggestions.has(line.id));
    const [others, candidates, discarded, known, commissions] =
      await Promise.all([
        state.basis === 'ledger'
          ? this.otherAccountLines(reconciliation, policy, lines, db)
          : [],
        this.paymentCandidates(reconciliation, policy, lines),
        db.bank_reconciliation_adjustments.findMany({
          where: { reconciliation_id: reconciliation.id, status: 'discarded' },
          select: { concept: true, bank_transaction_ids: true },
        }),
        state.basis === 'ledger'
          ? this.recordedCosts(reconciliation, policy, lines, state, db)
          : { recorded: [], outside: [] },
        state.basis === 'ledger'
          ? this.cardCommissions(reconciliation, policy, lines, state, db)
          : undefined,
      ]);
    const { causes, drafts } = explainLines({
      period_start: toDayString(reconciliation.period_start),
      lines,
      matched: state.matches.map((match) =>
        this.statement.toStatementLine(match.bank_transaction),
      ),
      supports: state.supports.filter(
        ({ kind, id }) => !reserved.has(supportKey(kind, id)),
      ),
      other_accounts: others,
      ...known,
      commissions,
      unrecorded: new Set(candidates.keys()),
      discarded: new Set(
        discarded.flatMap((row) =>
          row.bank_transaction_ids.length === 0
            ? [row.concept]
            : row.bank_transaction_ids.map((line) => `${row.concept}|${line}`),
        ),
      ),
    });
    if (state.basis !== 'ledger') return { causes, drafts: [], candidates };

    const rounding = this.periodRounding(state);
    if (
      rounding &&
      !(await this.hasEarlierPending(reconciliation, state, db)) &&
      !discarded.some(
        (row) =>
          row.concept === ROUNDING_KEY && row.bank_transaction_ids.length === 0,
      )
    ) {
      drafts.push(rounding);
    }
    return { causes, drafts, candidates };
  }

  /** P9: centavos que sobran cuando todo lo demás tiene explicación. */
  private periodRounding(state: ReconciliationState): AdjustmentDraft | null {
    const cents = toCents(state.unidentified);
    if (
      cents === 0 ||
      Math.abs(cents) > ROUNDING_LIMIT_CENTS ||
      toCents(state.statement_gap) !== 0 ||
      state.has_invalid_matches ||
      state.books?.partial
    ) {
      return null;
    }
    return {
      key: ROUNDING_KEY,
      concept: 'rounding',
      line_ids: [],
      supports: [],
      cents,
      source: 'rules',
      confidence: 0.8,
      reason: `Los libros difieren del banco en ${money(cents)} y ningún movimiento lo explica`,
    };
  }

  /**
   * ¿Queda algo sin resolver antes de este periodo? Esos centavos pueden ser
   * un cobro de otro mes, que allá se propone con su propia causa. Lo que dejó
   * un cierre con nota no cuenta: ya se ve y se resta aquí.
   */
  private async hasEarlierPending(
    { bank_account_id, period_start }: ReconciliationRow,
    state: ReconciliationState,
    db: Db,
  ): Promise<boolean> {
    const [open, lines] = await Promise.all([
      db.bank_reconciliations.count({
        where: {
          bank_account_id,
          status: { not: 'completed' },
          period_start: { lt: period_start },
        },
      }),
      db.bank_transactions.count({
        where: {
          bank_account_id,
          is_reconciled: false,
          amount: { not: 0 },
          transaction_date: { lt: period_start },
          bank_reconciliation_matches: { none: {} },
          id: { notIn: [...state.carried_line_ids] },
        },
      }),
    ]);
    return open + lines > 0;
  }

  /** Movimientos sin explicar de las otras cuentas a cargo de la persona. */
  private async otherAccountLines(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    lines: StatementLine[],
    db: Db,
  ): Promise<OtherAccountLine[]> {
    if (lines.length === 0) return [];
    const days = lines.map((line) => Date.parse(line.date));
    const rows = await db.bank_transactions.findMany({
      where: {
        is_reconciled: false,
        bank_reconciliation_matches: { none: {} },
        amount: { in: [...new Set(lines.map((line) => line.amount))] },
        transaction_date: {
          gte: new Date(Math.min(...days) - 2 * DAY_MS),
          lte: new Date(Math.max(...days) + 2 * DAY_MS),
        },
        bank_account: {
          AND: [
            this.statement.accountVisibility(policy),
            {
              id: { not: reconciliation.bank_account_id },
              status: { not: 'closed' },
            },
          ],
        },
      },
      include: { bank_account: { include: { store_assignments: true } } },
    });
    const result: OtherAccountLine[] = [];
    for (const { bank_account, ...line } of rows) {
      const { chart_account_id } = bank_account;
      if (
        chart_account_id === null ||
        chart_account_id === reconciliation.bank_account.chart_account_id ||
        !(await this.access.isResponsible(bank_account, policy))
      ) {
        continue;
      }
      result.push({
        ...this.statement.toStatementLine(line),
        bank_account_id: bank_account.id,
        bank_account_name: bank_account.name,
        account_id: chart_account_id,
      });
    }
    return this.withoutOwnEntry(result, policy.organization_id);
  }

  /**
   * Quita lo que en su banco ya tiene con qué cruzarse en los libros: es un
   * cobro o un pago registrado, y tomarlo como traslado lo contaría dos veces.
   * Mira los asientos de toda la organización, aunque aquí no se muestren.
   */
  private async withoutOwnEntry(
    lines: OtherAccountLine[],
    organization_id: number,
  ): Promise<OtherAccountLine[]> {
    if (lines.length === 0) return lines;
    // El mes completo: también se registra días después o a fin de mes.
    const dates = lines.map((line) => line.date).sort();
    const from = new Date(`${dates[0].slice(0, 7)}-01`);
    const to = new Date(`${dates[dates.length - 1].slice(0, 7)}-01`);
    to.setUTCMonth(to.getUTCMonth() + 1);
    const account_ids = [...new Set(lines.map((line) => line.account_id))];
    const all = this.prisma.withoutScope();
    const entries = await all.accounting_entries.findMany({
      where: {
        organization_id,
        status: 'posted',
        entry_date: {
          gte: new Date(from.getTime() - NEIGHBOR_DAYS * DAY_MS),
          lt: new Date(to.getTime() + NEIGHBOR_DAYS * DAY_MS),
        },
        accounting_entry_lines: { some: { account_id: { in: account_ids } } },
      },
      select: {
        id: true,
        entry_number: true,
        entry_date: true,
        description: true,
        source_type: true,
        accounting_entry_lines: {
          where: { account_id: { in: account_ids } },
          select: { account_id: true, debit_amount: true, credit_amount: true },
        },
      },
    });
    if (entries.length === 0) return lines;
    const used = await this.usedEntries(
      entries.map((entry) => entry.id),
      account_ids,
    );
    const free = new Map(
      account_ids.map((account_id) => [
        account_id,
        entries.flatMap((entry): ReconciliationSupport[] => {
          const cents = entry.accounting_entry_lines
            .filter((line) => line.account_id === account_id)
            .reduce(
              (total, line) =>
                total +
                toCents(line.debit_amount) -
                toCents(line.credit_amount),
              0,
            );
          if (
            cents === 0 ||
            entry.source_type === 'reversal' ||
            used.has(`${account_id}|${entry.id}`)
          ) {
            return [];
          }
          return [
            {
              kind: 'entry',
              id: entry.id,
              date: toDayString(entry.entry_date),
              label: entry.entry_number,
              description: entry.description ?? '',
              amount: Math.abs(cents) / 100,
              type: cents > 0 ? 'credit' : 'debit',
              required: true,
              selectable: true,
            },
          ];
        }),
      ]),
    );
    return lines.filter((line) => {
      const supports = free.get(line.account_id) ?? [];
      return (
        !supports.some(
          (item) =>
            item.type === line.type &&
            toCents(item.amount) === toCents(line.amount),
        ) && !suggestMatches([line], supports).has(line.id)
      );
    });
  }

  /** Asientos ya cruzados en esas cuentas contables, como `cuenta|asiento`. */
  private async usedEntries(
    entry_ids: number[],
    account_ids: number[],
  ): Promise<Set<string>> {
    if (entry_ids.length === 0 || account_ids.length === 0) return new Set();
    const by_entry = { accounting_entry_id: { in: entry_ids } };
    const matches = await this.prisma
      .withoutScope()
      .bank_reconciliation_matches.findMany({
        where: {
          OR: [by_entry, { items: { some: by_entry } }],
          reconciliation: {
            bank_account: { chart_account_id: { in: account_ids } },
          },
        },
        select: {
          accounting_entry_id: true,
          items: { select: { accounting_entry_id: true } },
          reconciliation: {
            select: { bank_account: { select: { chart_account_id: true } } },
          },
        },
      });
    // Un traslado soporta una línea en cada banco: cuenta lo usado en ese.
    return new Set(
      matches.flatMap((match) =>
        [match, ...match.items].map(
          (row) =>
            `${match.reconciliation.bank_account.chart_account_id}|${row.accounting_entry_id}`,
        ),
      ),
    );
  }

  /**
   * Costos que ya están en los libros y no se ofrecen para cruzar: gastos y
   * asientos que salieron de otra cuenta, lo registrado mucho después y lo que
   * registró la organización sin que la tienda lo vea. Hasta hoy, y en toda la
   * organización: proponerlos otra vez doblaría el gasto.
   */
  private async recordedCosts(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    lines: StatementLine[],
    state: ReconciliationState,
    db: Db,
  ): Promise<{ recorded: RecordedCost[]; outside: StatementLine[] }> {
    if (lines.length === 0) return { recorded: [], outside: [] };
    const { bank_account_id, period_start, period_end } = reconciliation;
    const first = Math.min(
      period_start.getTime(),
      ...lines.map((line) => Date.parse(line.date)),
    );
    const from = new Date(first - NEIGHBOR_DAYS * DAY_MS);
    const [on_bank, elsewhere, pending, outside] = await Promise.all([
      this.unseenEntries(reconciliation, policy, state, from),
      this.costsPaidElsewhere(reconciliation, policy, from, db),
      this.expensesToApprove(reconciliation, policy, from),
      db.bank_transactions.findMany({
        where: {
          bank_account_id,
          is_reconciled: false,
          bank_reconciliation_matches: { none: {} },
          id: { notIn: lines.map((line) => line.id) },
          OR: [
            { transaction_date: { gte: from, lt: period_start } },
            { transaction_date: { gt: period_end } },
          ],
        },
      }),
    ]);
    return {
      recorded: [...on_bank, ...elsewhere, ...pending].filter(
        (item) => item.date >= toDayString(from),
      ),
      outside: outside.map((line) => this.statement.toStatementLine(line)),
    };
  }

  /** Asientos de este banco que la conciliación no muestra. */
  private async unseenEntries(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    state: ReconciliationState,
    from: Date,
  ): Promise<RecordedCost[]> {
    const account_id = reconciliation.bank_account.chart_account_id;
    if (!account_id) return [];
    const store_id = this.statement.ledgerStoreId(reconciliation, policy);
    const last_shown = new Date(
      reconciliation.period_end.getTime() + NEIGHBOR_DAYS * DAY_MS,
    );
    const entries = await this.prisma
      .withoutScope()
      .accounting_entries.findMany({
        where: {
          organization_id: policy.organization_id,
          status: 'posted',
          // Con todo a la vista, solo falta mirar lo posterior.
          entry_date: store_id === null ? { gt: last_shown } : { gte: from },
          accounting_entry_lines: { some: { account_id } },
        },
        select: {
          id: true,
          store_id: true,
          entry_number: true,
          entry_date: true,
          description: true,
          source_type: true,
          accounting_entry_lines: {
            where: { account_id },
            select: { store_id: true, debit_amount: true, credit_amount: true },
          },
        },
      });
    const shown = new Set(
      state.supports
        .filter((item) => item.kind === 'entry')
        .map((item) => item.id),
    );
    const used = await this.usedEntries(
      entries.map((entry) => entry.id),
      [account_id],
    );
    return entries.flatMap((entry): RecordedCost[] => {
      const hidden =
        store_id !== null &&
        entry.accounting_entry_lines.every(
          (line) => (line.store_id ?? entry.store_id) !== store_id,
        );
      const cents = entry.accounting_entry_lines.reduce(
        (total, line) =>
          total + toCents(line.debit_amount) - toCents(line.credit_amount),
        0,
      );
      if (
        cents === 0 ||
        shown.has(entry.id) ||
        used.has(`${account_id}|${entry.id}`) ||
        entry.source_type === 'reversal' ||
        entry.source_type === ROUNDING_SOURCE ||
        (!hidden && entry.entry_date <= last_shown)
      ) {
        return [];
      }
      return [
        this.recordedCost({
          id: entry.id,
          date: entry.entry_date,
          label: entry.entry_number,
          description: entry.description,
          cents,
          origin: hidden ? 'hidden' : 'later',
          account_id: null,
          store_id: null,
          // Ya mueve este banco: no importa cómo se llame.
          bank_cost: true,
        }),
      ];
    });
  }

  /**
   * Gastos registrados, y costos bancarios escritos a mano contra la caja. El
   * gasto que no dice de dónde salió se acredita a la cuenta asignada, que de
   * fábrica es Caja; si dice que no fue de este banco, solo se avisa.
   */
  private async costsPaidElsewhere(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    from: Date,
    db: Db,
  ): Promise<RecordedCost[]> {
    const { organization_id } = policy;
    const all = this.prisma.withoutScope();
    const plan = await all.chart_of_accounts.findMany({
      where: {
        organization_id,
        OR: [
          { code: { startsWith: '5305' } },
          { code: { startsWith: '1105' } },
        ],
      },
      select: { id: true, code: true },
    });
    const idsOf = (prefix: string) =>
      plan.filter(({ code }) => code.startsWith(prefix)).map(({ id }) => id);
    const [costs, cash] = [idsOf('5305'), idsOf('1105')];
    const store_id = this.statement.recordsStoreId(reconciliation, policy);
    const entries = await all.accounting_entries.findMany({
      where: {
        organization_id,
        status: 'posted',
        entry_date: { gte: from },
        AND: [
          // Los de otra tienda no explican la cuenta de esta.
          store_id === null ? {} : { OR: [{ store_id }, { store_id: null }] },
          {
            OR: [
              { source_type: { in: EXPENSE_SOURCES } },
              {
                AND: [
                  {
                    OR: [
                      { source_type: null },
                      {
                        source_type: { in: ['manual', ...MANUAL_SOURCE_TYPES] },
                      },
                    ],
                  },
                  {
                    accounting_entry_lines: {
                      some: { account_id: { in: costs } },
                    },
                  },
                  {
                    accounting_entry_lines: {
                      some: { account_id: { in: cash } },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
      select: {
        id: true,
        store_id: true,
        entry_number: true,
        entry_date: true,
        description: true,
        source_type: true,
        source_id: true,
        accounting_entry_lines: {
          select: {
            account_id: true,
            store_id: true,
            debit_amount: true,
            credit_amount: true,
          },
        },
      },
    });
    if (entries.length === 0) return [];
    type Entry = (typeof entries)[number];

    const by_expense = new Map<number, Map<string, Entry>>();
    const manual: Entry[] = [];
    for (const entry of entries) {
      if (!EXPENSE_SOURCES.includes(entry.source_type ?? '')) {
        manual.push(entry);
      } else if (entry.source_id !== null) {
        const steps = by_expense.get(entry.source_id) ?? new Map();
        by_expense.set(entry.source_id, steps.set(entry.source_type!, entry));
      }
    }
    // Cancelado o devuelto, el gasto ya no está en los libros.
    const live = [...by_expense].flatMap(([expense_id, steps]) => {
      if (steps.has('expense.cancelled') || steps.has('expense.refunded')) {
        return [];
      }
      const paid = steps.get('expense.paid');
      const entry = paid ?? steps.get('expense.approved')!;
      return [{ expense_id, entry, paid: !!paid }];
    });
    const credited = (entry: Entry) => [
      ...new Set(
        entry.accounting_entry_lines
          .filter((line) => toCents(line.credit_amount) > 0)
          .map((line) => line.account_id),
      ),
    ];
    const [expenses, banks, spent] = await Promise.all([
      all.expenses.findMany({
        where: {
          organization_id,
          id: { in: live.map(({ expense_id }) => expense_id) },
        },
        select: {
          id: true,
          description: true,
          expense_date: true,
          payment_source: true,
          bank_account_id: true,
          expense_categories: { select: { name: true, account_code: true } },
        },
      }),
      all.bank_accounts.findMany({
        where: {
          organization_id,
          chart_account_id: { in: entries.flatMap(credited) },
        },
        select: { chart_account_id: true },
      }),
      this.spentCosts(db),
    ]);
    const bank_ids = new Set(
      banks.flatMap((row) => row.chart_account_id ?? []),
    );
    const used = await this.usedEntries(
      entries.map((entry) => entry.id),
      [...bank_ids],
    );
    const settled = new Set([...used].map((key) => Number(key.split('|')[1])));
    // El ajuste va en los libros de esta tienda: la caja de otra no se toca.
    const own_store = reconciliation.bank_account.store_id ?? policy.store_id;
    const describe = (
      entry: Entry,
      paid: boolean,
      cents: number,
      text: {
        label: string;
        description: string | null;
        date: Date;
        bank_cost: boolean;
      },
      declared?: 'other_bank' | 'other_source',
    ): RecordedCost[] => {
      const left = cents - (spent.get(entry.id) ?? 0);
      const accounts = credited(entry);
      // Si ya salió de este banco, se cruza como cualquier otro asiento.
      if (
        left <= 0 ||
        settled.has(entry.id) ||
        accounts.includes(reconciliation.bank_account.chart_account_id!)
      ) {
        return [];
      }
      const own =
        policy.fiscal_scope === 'ORGANIZATION' || entry.store_id === own_store;
      const source = entry.accounting_entry_lines.find(
        (line) => toCents(line.credit_amount) > 0,
      );
      return [
        this.recordedCost({
          id: entry.id,
          ...text,
          cents: -left,
          origin: !own
            ? 'organization'
            : !paid
              ? 'unpaid'
              : (declared ??
                (accounts.some((id) => bank_ids.has(id))
                  ? 'other_bank'
                  : 'paid')),
          account_id: own && paid && accounts.length === 1 ? accounts[0] : null,
          store_id: entryLineStoreId(source?.store_id, entry.store_id),
        }),
      ];
    };
    return [
      ...live.flatMap(({ expense_id, entry, paid }) => {
        const expense = expenses.find((row) => row.id === expense_id);
        return describe(
          entry,
          paid,
          entry.accounting_entry_lines.reduce(
            (total, line) => total + toCents(line.credit_amount),
            0,
          ),
          {
            label: `Gasto #${expense_id}`,
            description: expense?.description ?? null,
            date: expense?.expense_date ?? entry.entry_date,
            bank_cost: isBankExpense(expense),
          },
          expense?.payment_source === 'cash' ||
            expense?.payment_source === 'other'
            ? 'other_source'
            : expense?.bank_account_id &&
                expense.bank_account_id !== reconciliation.bank_account.id
              ? 'other_bank'
              : undefined,
        );
      }),
      ...manual
        // Si dice que salió de un banco, es el costo de ese banco.
        .filter((entry) => !credited(entry).some((id) => bank_ids.has(id)))
        .flatMap((entry) =>
          describe(
            entry,
            true,
            entry.accounting_entry_lines
              .filter((line) => costs.includes(line.account_id))
              .reduce(
                (total, line) =>
                  total +
                  toCents(line.debit_amount) -
                  toCents(line.credit_amount),
                0,
              ),
            {
              label: entry.entry_number,
              description: entry.description,
              date: entry.entry_date,
              // Su cuenta contable ya dice que es un costo del banco.
              bank_cost: true,
            },
          ),
        ),
    ];
  }

  /**
   * Gastos por aprobar: su asiento nace al aprobarlos. Si ya se ajustó ese
   * cobro, aprobarlos después lo dejaría dos veces.
   */
  private async expensesToApprove(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    from: Date,
  ): Promise<RecordedCost[]> {
    const store_id = this.statement.recordsStoreId(reconciliation, policy);
    const expenses = await this.prisma.withoutScope().expenses.findMany({
      where: {
        organization_id: policy.organization_id,
        state: 'pending',
        expense_date: { gte: from },
        ...(store_id !== null && { store_id }),
      },
      select: {
        id: true,
        store_id: true,
        amount: true,
        description: true,
        expense_date: true,
        expense_categories: { select: { name: true, account_code: true } },
      },
    });
    return expenses.map((expense) =>
      this.recordedCost({
        id: expense.id,
        date: expense.expense_date,
        label: `Gasto #${expense.id}`,
        description: expense.description,
        cents: -toCents(expense.amount),
        origin: 'pending',
        account_id: null,
        store_id: expense.store_id,
        bank_cost: isBankExpense(expense),
      }),
    );
  }

  /**
   * Comisiones que Vendix registró sola al cobrar (gasto contra «Comisiones
   * por pagar») y que todavía no se han pagado desde el banco. Solo las del
   * medio de pago: las demás reglas son de vendedores.
   */
  private async cardCommissions(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    lines: StatementLine[],
    state: ReconciliationState,
    db: Db,
  ): Promise<CauseInput['commissions']> {
    const charged = lines.some(isAcquirerFee);
    if (!charged && !lines.some(isAcquirer)) return undefined;
    const { organization_id } = policy;
    const all = this.prisma.withoutScope();
    const sales = await all.accounting_entries.findMany({
      where: {
        organization_id,
        source_type: 'payment.received',
        id: {
          in: state.supports
            .filter((item) => item.kind === 'entry' && item.type === 'credit')
            .map((item) => item.id),
        },
      },
      select: { id: true, source_id: true },
    });
    const sale_of = new Map<number, string>();
    for (const { id, source_id } of sales) {
      if (source_id !== null) sale_of.set(source_id, supportKey('entry', id));
    }
    const store_id = this.statement.recordsStoreId(reconciliation, policy);
    // El banco puede cobrar en un mes las ventas del anterior.
    const from = new Date(
      Math.min(
        ...lines.map((line) => Date.parse(line.date)),
        reconciliation.period_start.getTime(),
      ),
    );
    from.setUTCMonth(from.getUTCMonth() - 1, 1);
    const found = await all.accounting_entries.findMany({
      where: {
        organization_id,
        status: 'posted',
        source_type: 'commission',
        OR: [
          { source_id: { in: [...sale_of.keys()] } },
          ...(charged
            ? [
                {
                  entry_date: {
                    gte: from,
                    lte: new Date(
                      reconciliation.period_end.getTime() +
                        NEIGHBOR_DAYS * DAY_MS,
                    ),
                  },
                  ...(store_id !== null && { store_id }),
                },
              ]
            : []),
        ],
      },
      select: {
        id: true,
        store_id: true,
        entry_number: true,
        entry_date: true,
        description: true,
        source_id: true,
        accounting_entry_lines: {
          select: { account_id: true, store_id: true, credit_amount: true },
        },
      },
    });
    const by_method = await this.paymentMethodCommissions(
      found.flatMap((entry) => entry.source_id ?? []),
    );
    const entries = found.filter(
      ({ source_id }) => source_id !== null && by_method.has(source_id),
    );
    if (entries.length === 0) return undefined;
    const [spent, card_payments] = await Promise.all([
      this.spentCosts(db),
      charged
        ? all.payments.findMany({
            where: {
              id: { in: entries.flatMap((entry) => entry.source_id ?? []) },
              store_payment_method: {
                system_payment_method: { type: { in: CARD_METHODS } },
              },
            },
            select: { id: true },
          })
        : [],
    ]);
    const by_card = new Set(card_payments.map((payment) => payment.id));
    const by_sale = new Map<string, RecordedCost[]>();
    const card: RecordedCost[] = [];
    for (const entry of entries) {
      const payable = entry.accounting_entry_lines.filter(
        (line) => toCents(line.credit_amount) > 0,
      );
      const accounts = [...new Set(payable.map((line) => line.account_id))];
      const left =
        payable.reduce((sum, line) => sum + toCents(line.credit_amount), 0) -
        (spent.get(entry.id) ?? 0);
      // Si salió directo de este banco, se cruza como cualquier asiento.
      if (
        left <= 0 ||
        accounts.includes(reconciliation.bank_account.chart_account_id!)
      ) {
        continue;
      }
      const cost = this.recordedCost({
        id: entry.id,
        date: entry.entry_date,
        label: entry.entry_number,
        description: entry.description,
        cents: -left,
        origin: 'paid',
        account_id: accounts.length === 1 ? accounts[0] : null,
        store_id: entryLineStoreId(payable[0].store_id, entry.store_id),
        bank_cost: true,
      });
      const sale = sale_of.get(entry.source_id!);
      if (sale) by_sale.set(sale, [...(by_sale.get(sale) ?? []), cost]);
      if (by_card.has(entry.source_id!)) card.push(cost);
    }
    return { by_sale, card };
  }

  /** De esos pagos, los que generaron comisión por el medio de pago. */
  private async paymentMethodCommissions(
    payment_ids: number[],
  ): Promise<Set<number>> {
    if (payment_ids.length === 0) return new Set();
    const rows = await this.prisma
      .withoutScope()
      .commission_calculations.findMany({
        where: { source_type: 'payment', source_id: { in: payment_ids } },
        select: {
          source_id: true,
          calculation_detail: true,
          commission_rule: { select: { rule_type: true } },
        },
      });
    return new Set(
      rows
        .filter(({ calculation_detail, commission_rule }) => {
          // La regla se puede editar después: vale la que se aplicó.
          const applied = (calculation_detail ?? {}) as { rule_type?: string };
          return (
            (applied.rule_type ?? commission_rule.rule_type) ===
            'payment_method'
          );
        })
        .map((row) => row.source_id),
    );
  }

  /** Lo que otros ajustes vigentes ya pasaron al banco, por asiento. */
  private async spentCosts(db: Db): Promise<Map<number, number>> {
    const rows = await db.bank_reconciliation_adjustments.findMany({
      where: {
        concept: 'recorded_expense',
        status: 'approved',
        accounting_entry: { status: 'posted' },
      },
      select: { suggestion: true },
    });
    const spent = new Map<number, number>();
    for (const { suggestion } of rows) {
      const { recorded } = (suggestion ?? {}) as {
        recorded?: Array<{ entry_id: number; cents: number }>;
      };
      for (const { entry_id, cents } of recorded ?? []) {
        spent.set(entry_id, (spent.get(entry_id) ?? 0) + cents);
      }
    }
    return spent;
  }

  private recordedCost({
    date,
    description,
    cents,
    ...cost
  }: Pick<
    RecordedCost,
    'id' | 'label' | 'origin' | 'account_id' | 'store_id' | 'bank_cost'
  > & {
    date: Date;
    description: string | null;
    /** Con el signo del banco. */
    cents: number;
  }): RecordedCost {
    return {
      ...cost,
      kind: 'entry',
      date: toDayString(date),
      description: description ?? '',
      amount: Math.abs(cents) / 100,
      type: cents > 0 ? 'credit' : 'debit',
      required: false,
      selectable: true,
    };
  }

  /** P8: ventas y cartera pendientes por el valor de un abono sin registrar. */
  private async paymentCandidates(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    lines: StatementLine[],
  ): Promise<Map<number, PaymentCandidate[]>> {
    const credits = lines.filter((line) => line.type === 'credit');
    const found = new Map<number, PaymentCandidate[]>();
    const { store_id } = reconciliation.bank_account;
    // Las ventas son de la tienda en la que está la persona.
    if (
      credits.length === 0 ||
      !policy.store_id ||
      (store_id !== null && store_id !== policy.store_id)
    ) {
      return found;
    }
    const values = [...new Set(credits.map((line) => line.amount))];
    const [receivables, orders] = await Promise.all([
      this.prisma.accounts_receivable.findMany({
        where: {
          balance: { in: values },
          status: { in: ['open', 'partial', 'overdue'] },
        },
        select: {
          id: true,
          balance: true,
          document_number: true,
          customer: { select: { first_name: true, last_name: true } },
        },
        orderBy: { id: 'desc' },
        take: 100,
      }),
      this.prisma.orders.findMany({
        where: { grand_total: { in: values }, state: 'pending_payment' },
        select: { id: true, grand_total: true, order_number: true },
        orderBy: { id: 'desc' },
        take: 100,
      }),
    ]);
    for (const line of credits) {
      const same = (value: unknown) => toCents(value) === toCents(line.amount);
      const items: PaymentCandidate[] = [
        ...receivables
          .filter((row) => same(row.balance))
          .map((row) => ({
            kind: 'receivable' as const,
            id: row.id,
            label: [
              'Cartera',
              [row.customer.first_name, row.customer.last_name]
                .filter(Boolean)
                .join(' '),
              row.document_number,
            ]
              .filter(Boolean)
              .join(' · '),
          })),
        ...orders
          .filter((row) => same(row.grand_total))
          .map((row) => ({
            kind: 'order' as const,
            id: row.id,
            label: `Venta ${row.order_number} por cobrar`,
          })),
      ].slice(0, MAX_CANDIDATES);
      if (items.length > 0) found.set(line.id, items);
    }
    return found;
  }

  /**
   * Cuenta sugerida por propuesta, o por parte (`clave|concepto`) si va
   * repartida. Sin una que se llame como el concepto, no hay sugerencia.
   */
  private async suggestedAccounts(
    drafts: AdjustmentDraft[],
    db: Pick<Prisma.TransactionClient, 'chart_of_accounts'> = this
      .prisma as unknown as Prisma.TransactionClient,
  ): Promise<Map<string, Account>> {
    if (drafts.length === 0) return new Map();
    const plan = await db.chart_of_accounts.findMany({
      where: {
        OR: [
          ...ADJUSTMENT_ACCOUNT_PREFIXES.map((prefix) => ({
            code: { startsWith: prefix },
          })),
          { id: { in: drafts.flatMap((item) => item.fixed_account_id ?? []) } },
        ],
        is_active: true,
        accepts_entries: true,
      },
      select: {
        id: true,
        code: true,
        name: true,
        account_type: true,
        nature: true,
        parent: { select: { name: true } },
      },
      orderBy: { id: 'asc' },
    });
    const accounts = plan.map(({ parent, ...account }) => ({
      ...account,
      parent_name: parent?.name ?? null,
    }));
    const result = new Map<string, Account>();
    const add = (key: string, account: Account | null | undefined) => {
      if (!account) return;
      const { id, code, name } = account;
      result.set(key, { id, code, name });
    };
    for (const draft of drafts) {
      if (draft.fixed_account_id !== undefined) {
        add(
          draft.key,
          accounts.find((row) => row.id === draft.fixed_account_id),
        );
      } else if (draft.concept === 'card_fee') {
        for (const part of CARD_FEE_PARTS) {
          add(
            `${draft.key}|${part}`,
            suggestAccount(part, draft.cents, accounts),
          );
        }
      } else {
        add(draft.key, suggestAccount(draft.concept, draft.cents, accounts));
      }
    }
    return result;
  }

  private async applied(reconciliation_id: number) {
    const rows: AdjustmentRow[] =
      await this.prisma.bank_reconciliation_adjustments.findMany({
        where: { reconciliation_id, status: 'approved' },
        include: {
          accounting_entry: { select: ENTRY_WITH_LINES },
        },
        orderBy: { id: 'asc' },
      });
    const parts = new Map(
      rows.map((row) => [row.id, counterparts(row.accounting_entry, row)]),
    );
    const [names, accounts] = await Promise.all([
      this.statement.userNames(rows.map((row) => row.decided_by_user_id)),
      this.prisma.chart_of_accounts.findMany({
        where: {
          id: {
            in: [...parts.values()].flat().map((part) => part.account_id),
          },
        },
        select: { id: true, code: true, name: true },
      }),
    ]);
    const accountOf = (id: number) =>
      accounts.find((account) => account.id === id) ?? null;
    return rows.map((row) => ({
      id: row.id,
      concept: row.concept,
      label: CONCEPT_LABELS[row.concept as AdjustmentConcept] ?? row.concept,
      amount: Number(row.amount),
      movements: row.bank_transaction_ids.length,
      parts: (parts.get(row.id) ?? []).map((part) => ({
        label: part.label,
        amount: part.amount,
        account: accountOf(part.account_id),
      })),
      accounting_entry_id: row.accounting_entry_id,
      entry_number: row.accounting_entry?.entry_number ?? null,
      voided: row.accounting_entry?.status === 'voided',
      approved_by: names.get(row.decided_by_user_id ?? 0) ?? null,
      approved_at: row.created_at,
    }));
  }

  // ─── Escritura ─────────────────────────────────────────────────────

  private async openLedger(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    tx: Prisma.TransactionClient,
  ): Promise<ReconciliationState> {
    const state = await this.statement.buildState(
      reconciliation,
      policy,
      tx,
      null,
    );
    if (state.basis !== 'ledger') {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_NOT_ALLOWED,
      );
    }
    this.statement.assertBooksReady(state.books);
    return state;
  }

  private pending(
    state: ReconciliationState,
    line_ids: number[],
  ): StatementLine[] {
    const lines = this.statement
      .pendingLines(state)
      .filter((line) => line_ids.includes(line.id));
    if (lines.length !== line_ids.length) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED,
      );
    }
    return lines;
  }

  /**
   * La propuesta de hoy, con los movimientos que la persona dejó. Si ya se
   * aprobó o cambió, no aparece.
   */
  private choose(
    drafts: AdjustmentDraft[],
    item: AdjustmentChoiceDto,
    state: ReconciliationState,
  ): AdjustmentDraft {
    const draft = drafts.find((row) => row.key === item.key);
    const ids = item.bank_transaction_ids;
    if (
      !draft ||
      (ids.length === 0) !== (draft.line_ids.length === 0) ||
      ids.some((id) => !draft.line_ids.includes(id))
    ) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_CHANGED,
      );
    }
    if (ids.length === draft.line_ids.length) return draft;
    return {
      ...draft,
      line_ids: ids,
      cents: this.pending(state, ids).reduce(
        (total, line) => total + signed(line),
        0,
      ),
    };
  }

  /**
   * Contrapartidas del ajuste. Los descuentos de tarjetas llegan repartidos:
   * las retenciones son un saldo a favor, no un gasto, y solo el soporte dice
   * cuánto es cada cosa.
   */
  private partsOf(
    draft: AdjustmentDraft,
    item: ApproveAdjustmentDto,
  ): EntryPart[] {
    const total = Math.abs(draft.cents);
    if (draft.concept !== 'card_fee') {
      const account_id = draft.fixed_account_id ?? item.account_id;
      if (item.parts || account_id === undefined) {
        throw new VendixHttpException(
          ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_ACCOUNT,
        );
      }
      const label = CONCEPT_LABELS[draft.concept];
      // El dinero vuelve a la caja de la tienda que pagó cada gasto.
      const by_store = new Map<number | null, number>();
      for (const { store_id, amount } of draft.recorded ?? []) {
        const cents = draft.recorded!.length === 1 ? total : toCents(amount);
        by_store.set(store_id, (by_store.get(store_id) ?? 0) + cents);
      }
      return by_store.size === 0
        ? [{ account_id, label, cents: total }]
        : [...by_store].map(([store_id, cents]) => ({
            account_id,
            label,
            cents,
            store_id,
          }));
    }
    const third_party = (item.parts ?? []).some(({ concept }) =>
      isWithholding(concept),
    )
      ? this.withholder(item)
      : undefined;
    const parts = (item.parts ?? []).map((part) => ({
      account_id: part.account_id,
      label: cardFeePartLabel(part.concept),
      cents: toCents(part.amount),
      ...(isWithholding(part.concept) && { third_party }),
    }));
    if (parts.reduce((sum, part) => sum + part.cents, 0) !== total) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_PARTS,
      );
    }
    return parts;
  }

  /** Sin tercero, la retención descuadra después la información exógena. */
  private withholder({
    withheld_by,
  }: ApproveAdjustmentDto): NonNullable<EntryPart['third_party']> {
    const { number, dv, dv_mismatch } = normalizeNit(withheld_by?.tax_id);
    const name = withheld_by?.name.trim();
    if (!/^\d{9}$/.test(number) || dv_mismatch || !name) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_PARTS,
        'Escribe el nombre y el NIT, de 9 dígitos, de quien practicó la retención: el banco o la pasarela.',
      );
    }
    return {
      third_party_document_type: 'NIT',
      third_party_tax_id: number,
      third_party_dv: dv,
      third_party_name: name,
    };
  }

  private userId(): number | null {
    return RequestContextService.getContext()?.user_id ?? null;
  }

  /** Un asiento contabilizado, cruzado con sus movimientos y con su rastro. */
  private async post(
    reconciliation: ReconciliationRow,
    policy: BankAccountPolicy,
    adjustment: Pick<
      AdjustmentDraft,
      'concept' | 'line_ids' | 'supports' | 'cents'
    > & {
      parts: EntryPart[];
      suggestion: Prisma.InputJsonObject | null;
      description?: string;
    },
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const { bank_account } = reconciliation;
    const { organization_id } = policy;
    const { concept, line_ids, cents, parts } = adjustment;
    // La misma tienda con la que se leen los libros de esta cuenta; sin
    // tienda = asiento de la organización.
    const store_id =
      policy.fiscal_scope === 'ORGANIZATION'
        ? (this.statement.ledgerStoreId(reconciliation, policy) ??
          bank_account.store_id)
        : (bank_account.store_id ?? policy.store_id);
    const entity = await this.fiscalScope.resolveAccountingEntityForFiscal({
      organization_id,
      store_id: store_id ?? policy.store_id,
      tx,
    });
    const bank_account_id = bank_account.chart_account_id!;
    const account_ids = new Set(parts.map((part) => part.account_id));
    const accounts = await tx.chart_of_accounts.findMany({
      where: {
        id: { in: [...account_ids] },
        is_active: true,
        accepts_entries: true,
      },
      select: { id: true },
    });
    if (
      accounts.length !== account_ids.size ||
      account_ids.has(bank_account_id)
    ) {
      throw new VendixHttpException(
        ErrorCodes.BANK_RECONCILIATION_ADJUSTMENT_ACCOUNT,
      );
    }

    const entry_date = await this.entryDate(reconciliation, line_ids, tx);
    const year = entry_date.getUTCFullYear();
    // Bloquea el año: también ordena la numeración.
    const period = await ensureFiscalMonthPeriodInTx(tx, {
      organization_id,
      accounting_entity_id: entity.id,
      year,
      month: entry_date.getUTCMonth() + 1,
    });
    const locked = await findLockedYear(tx, entity.id, [year]);
    if (period.status !== 'open' || locked !== null) {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_NOT_OPEN,
        'El ajuste no se puede contabilizar: ese mes está cerrado en Contabilidad. Pídele al contador que lo abra, o cierra la conciliación con una nota.',
      );
    }

    const label = CONCEPT_LABELS[concept];
    const day = (date: Date) =>
      toDayString(date).split('-').reverse().join('/');
    const description = `${adjustment.description || label} · ${bank_account.name} · ${day(reconciliation.period_start)} a ${day(reconciliation.period_end)}`;
    const amount = Math.abs(cents) / 100;
    const user_id = this.userId();
    const row = await tx.bank_reconciliation_adjustments.create({
      data: {
        reconciliation_id: reconciliation.id,
        concept,
        status: 'approved',
        amount: cents / 100,
        bank_transaction_ids: line_ids,
        // Repartido, cada cuenta queda en las líneas del asiento.
        account_id: parts[0].account_id,
        suggestion: adjustment.suggestion ?? undefined,
        decided_by_user_id: user_id,
      },
    });
    const entry = await tx.accounting_entries.create({
      data: {
        organization_id,
        store_id,
        accounting_entity_id: entity.id,
        entry_number: await this.nextNumber(organization_id, entity.id, tx),
        entry_type: 'adjustment',
        status: 'posted',
        fiscal_period_id: period.id,
        entry_date,
        description: description.slice(0, 500),
        source_type:
          line_ids.length === 0 ? ROUNDING_SOURCE : ADJUSTMENT_SOURCE,
        source_id: row.id,
        total_debit: amount,
        total_credit: amount,
        created_by_user_id: user_id,
        posted_by_user_id: user_id,
        posted_at: new Date(),
      },
    });
    // Entra al banco: débito al banco. Sale: crédito al banco.
    const line = (part: EntryPart, side: 'debit' | 'credit') => ({
      entry_id: entry.id,
      description: part.label,
      store_id: entryLineStoreId(part.store_id, store_id),
      account_id: part.account_id,
      debit_amount: side === 'debit' ? part.cents / 100 : 0,
      credit_amount: side === 'credit' ? part.cents / 100 : 0,
      ...part.third_party,
    });
    const bank = {
      account_id: bank_account_id,
      label,
      cents: Math.abs(cents),
    };
    await tx.accounting_entry_lines.createMany({
      data:
        cents > 0
          ? [line(bank, 'debit'), ...parts.map((part) => line(part, 'credit'))]
          : [...parts.map((part) => line(part, 'debit')), line(bank, 'credit')],
    });
    await tx.bank_reconciliation_adjustments.update({
      where: { id: row.id },
      data: { accounting_entry_id: entry.id },
    });
    await recordTriggerEvent(tx, 'journal_entry.posted', {
      store_id: store_id ?? policy.store_id,
      journal_entry_id: entry.id,
      entry_number: entry.entry_number,
      entry_type: entry.entry_type,
      total_debit: entry.total_debit,
    });
    if (line_ids.length > 0) {
      await this.statement.saveMatches(
        reconciliation.id,
        [
          {
            line_ids,
            supports: [
              ...adjustment.supports,
              {
                kind: 'entry',
                id: entry.id,
                date: toDayString(entry_date),
                label: entry.entry_number,
                description,
                amount,
                type: cents > 0 ? 'credit' : 'debit',
                required: true,
                selectable: true,
              },
            ],
            confidence: 1,
            match_type: 'manual',
            reason: `Ajuste aprobado: ${label}`,
          },
        ],
        tx,
      );
    }
    return entry.entry_number;
  }

  /** El último movimiento del grupo, siempre dentro del periodo. */
  private async entryDate(
    { period_start, period_end }: ReconciliationRow,
    line_ids: number[],
    tx: Prisma.TransactionClient,
  ): Promise<Date> {
    if (line_ids.length === 0) return period_end;
    const lines = await tx.bank_transactions.findMany({
      where: { id: { in: line_ids } },
      select: { transaction_date: true },
    });
    const last = Math.max(
      period_start.getTime(),
      ...lines.map((line) => line.transaction_date.getTime()),
    );
    return new Date(Math.min(last, period_end.getTime()));
  }

  private async nextNumber(
    organization_id: number,
    accounting_entity_id: number,
    tx: Prisma.TransactionClient,
  ): Promise<string> {
    const prefix = `AE-${new Date().getFullYear()}-`;
    const latest = await tx.accounting_entries.findFirst({
      where: {
        organization_id,
        accounting_entity_id,
        entry_number: { startsWith: prefix },
      },
      orderBy: { entry_number: 'desc' },
      select: { entry_number: true },
    });
    const last = Number(latest?.entry_number.slice(prefix.length)) || 0;
    return `${prefix}${String(last + 1).padStart(6, '0')}`;
  }
}
