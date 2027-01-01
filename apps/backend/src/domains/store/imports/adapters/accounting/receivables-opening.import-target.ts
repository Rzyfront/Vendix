import { ConflictException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import type { FiscalProcessReadinessService } from '../../../../../common/services/fiscal-process-readiness.service';
import type { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import type { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import {
  ENTRY_TOTAL_MAX,
  findExistingOpenings,
  isEntryNumberConflict,
  type ImportedJournalLine,
  type JournalEntriesService,
} from '../../../accounting/journal-entries/journal-entries.service';
import { lockArPayments, type AccountsReceivableService } from '../../../accounts-receivable/accounts-receivable.service';
import { holdEntryPeriods } from '../../accounting/entry-periods';
import { ImportEntryReversalAdapter, withEntryReversalRetry } from '../../accounting/import-entry-reversal.adapter';
import {
  PORTFOLIO_OVERLAP_KIND,
  PORTFOLIO_PREFIX_DIGITS,
  addHistory,
  historyOfPortfolio,
  isIncludedPortfolioChoice,
  otherAccountsText,
  portfolioIncludedValue,
  portfolioInsideHistory,
  portfolioPostValue,
  type PortfolioHistory,
} from '../../accounting/portfolio-overlap';
import { keptInBalance } from '../../accounting/included-in-balance';
import { SUBLEDGERS_KIND, SUBLEDGERS_NO, isSubledgersYes, newlyBrought, subledgersBalances, subledgersSeenOf, withoutBookFigures } from '../import-subledgers-answer';
import { mayReadBooks, sharedBooksNotice, sharedLoadPermissions, sharedRevertNotices, sharedRevertPermissions, storesSharingBooks } from '../../accounting/shared-books';
import { ImportTableError, type ImportApplyHandlerHooks, type ImportApplyPageCtx, type ImportApplyRowEffect, type ImportApplyRowResult, type ImportPrepareControl } from '../../apply/import-apply.types';
import { importScopedExecuteRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { isChangingChoice, shownChanges } from '../../match/import-existing-choice';
import { IMPORT_MATCHED_OTHER_STORE } from '../../match/import-existing.types';
import type {
  ApplyCtx,
  ImportJobSnapshot,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
  RowGroup,
} from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type ImportDecisionKind,
  type ImportOpeningReceipt,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type ImportTableNotice,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertBlockReason,
  type RevertOutcome,
} from '../../contracts/imports-contract';
import { parseDateCell, parseNumberCell } from '../../normalize/value-parsers';
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import { STAGING_IGNORED_TABLE_STATUSES, importDecisionKey, type ImportTargetCard, type ImportValidationPass } from '../../staging/staging.types';
import {
  AccountingTableReader,
  isoDay,
  mayCreatePeriod,
  numberConflict,
  PARTY_TAX_ID_TOO_LONG,
  partyTaxId,
  partyTaxIdTooLong,
  periodClosedMeanwhile,
  provisionalPrefix,
  query,
  record,
  refusal,
  storedDigitsWanted,
  type ComingChartReader,
  type Db,
  type Granted,
  type Person,
  type TableInfo,
  type Tenant,
} from './accounting-table-reader';
import { CHART_DECISION_VALUES } from './chart-of-accounts.import-target';
import {
  OPENING_EQUITY_KEY,
  RECEIVABLES_KEY,
  asksSomethingElse,
  balanceOfRun,
  lacksOnlyPeriod,
  lockOpenings,
  mappedAccount,
  missingToPost,
  openingCutoff,
  openingHeaderDate,
  type OpeningBalancesImportTarget,
} from './opening-balances.import-target';
import { discountedByOpening } from './opening-discount';
import { OPENING_VALUES, formatAmount, formatDay, isIsoDay, mappingError, markOf, monthPeriodOf, type OpeningCutoff } from './opening-balances.plan';

/**
 * Opening receivables and payables of the universal importer
 * (odd/tasks/importador-universal.md §5.3.4, §6.4, §9.4; unit u3-12).
 *
 * Como dueño que llega a Vendix con cartera, quiero subir lo que me deben y lo
 * que debo para cobrarlo y pagarlo desde Cartera; y si me equivoco, deshacerlo
 * sin perder los documentos que ya tienen pagos.
 *
 * - One document per row, with `original_amount = balance` = what is still
 *   owed at the cut-off and nothing paid: what was paid before belongs to the
 *   former system.
 * - One posted entry per document, on the cut-off date, against
 *   `opening_balance.equity`. The dates of the document stay in the document.
 *   With D17 = «Sí» the balance already brings it: no entry.
 * - The accounts come only from `AccountMappingService`: collections, payments
 *   and write-offs use the same key, so what is opened goes down where it was.
 * - All or nothing per table; the undo goes by document: it is cancelled and
 *   its own entry reversed in one transaction, or neither. Never `writeOff`,
 *   which books a loss.
 *
 * Both targets share {@link OpeningPortfolioImportTarget}; payables live in
 * `payables-opening.import-target.ts`.
 */

const D = (value: Prisma.Decimal.Value): Prisma.Decimal => new Prisma.Decimal(value);

// ─── Fields ─────────────────────────────────────────────────────────────────

interface PartyFieldTexts {
  tax_id: Pick<FieldSpec, 'label' | 'synonyms'>;
  name: Pick<FieldSpec, 'label' | 'synonyms'>;
  balance_synonyms: string[];
}

export const portfolioFields = ({ tax_id, name, balance_synonyms }: PartyFieldTexts): readonly FieldSpec[] => [
  {
    key: 'document_number',
    label: 'Documento',
    type: 'text',
    required: false,
    synonyms: ['documento', 'factura', 'no factura', 'numero factura', 'número factura', 'numero de factura', 'número de factura', 'nro factura', 'numero documento', 'número documento', 'consecutivo', 'comprobante', 'referencia'],
    examples: ['FV-1020'],
    max_length: 100,
  },
  { key: 'party_tax_id', type: 'document', required: false, examples: ['900123456-7'], max_length: 50, ...tax_id },
  { key: 'party_name', type: 'text', required: false, examples: ['Distribuidora Andina S.A.S.'], max_length: 255, ...name },
  {
    key: 'issue_date',
    label: 'Fecha de emisión',
    type: 'date',
    required: false,
    synonyms: ['fecha emision', 'fecha emisión', 'fecha de emision', 'fecha de emisión', 'emision', 'emisión', 'fecha factura', 'fecha de factura', 'fecha documento', 'fecha'],
    examples: ['2026-11-15'],
  },
  {
    key: 'due_date',
    label: 'Fecha de vencimiento',
    type: 'date',
    required: true,
    synonyms: ['vencimiento', 'fecha vencimiento', 'fecha de vencimiento', 'vence', 'fecha vence', 'fecha limite', 'fecha límite', 'due date'],
    examples: ['2026-12-15'],
  },
  {
    key: 'balance',
    label: 'Saldo pendiente',
    type: 'money',
    required: true,
    synonyms: ['saldo', 'saldo pendiente', 'pendiente', 'valor pendiente', 'saldo actual', 'saldo a la fecha', 'saldo final', 'saldo factura', ...balance_synonyms],
    examples: ['1.000.000'],
    description: 'Lo que falta por pagar a la fecha de corte, no el valor original del documento.',
  },
];

export const RECEIVABLES_OPENING_FIELDS = portfolioFields({
  tax_id: { label: 'NIT o documento del cliente', synonyms: ['nit', 'nit cliente', 'documento cliente', 'identificacion', 'identificación', 'identificacion cliente', 'cedula', 'cédula'] },
  name: { label: 'Cliente', synonyms: ['cliente', 'nombre cliente', 'nombre del cliente', 'razon social', 'razón social', 'tercero', 'deudor'] },
  balance_synonyms: ['por cobrar', 'saldo por cobrar', 'cartera'],
});

// ─── Plan (pure) ────────────────────────────────────────────────────────────

/** A customer or supplier a row may name. `id: null`: this import creates it. */
export interface PortfolioParty {
  id: number | null;
  tax_id: string | null;
  names: string[];
}

/** A document of the portfolio of the store that is not cancelled, whatever it was born from. */
export interface PortfolioExisting {
  party_id: number;
  document_number: string;
  due_date: string;
  /** Still owed. */
  balance: Prisma.Decimal;
  /** What it was for. */
  original_amount: Prisma.Decimal;
  /** Brought by an import of opening portfolio. */
  imported: boolean;
  /** What happened to it since: the file still says what it owed (PERLA-U532 C). */
  since?: 'paid' | 'partial' | 'written_off' | null;
}

/** «se pagó»: why the balance of a document of the portfolio is not the one of the file. */
const SINCE: Readonly<Record<NonNullable<PortfolioExisting['since']>, string>> = {
  paid: 'se pagó',
  partial: 'tiene abonos',
  written_off: 'se castigó',
};

export interface PortfolioDocument {
  document_number: string | null;
  issue_date: string;
  due_date: string;
  balance: Prisma.Decimal;
  party_id: number | null;
  party_name: string;
  party_tax_id: string | null;
}

export interface PortfolioOutcome {
  action: 'create' | 'skip' | 'error';
  issues: ImportRowIssue[];
  document: PortfolioDocument | null;
}

export interface PortfolioPlan {
  rows: Map<number, PortfolioOutcome>;
  cards: ImportTargetCard[];
  pending: ImportTargetCard | null;
  /** Kinds of every card without a valid answer; `pending` is the first one. */
  unanswered: ImportTargetCard['kind'][];
  table_errors: string[];
  total: Prisma.Decimal;
}

export interface PortfolioTexts {
  /** «El cliente», «cliente», «clientes». */
  party: { the: string; one: string; many: string; where: string };
  /** Name of the mapping key, as Mapeos shows it. */
  account: string;
  /** Where a document that is not opening portfolio is registered. */
  movement: string;
}

export interface PortfolioPlanInput {
  rows: readonly ImportStagingRow[];
  parties: readonly PortfolioParty[];
  decisions: Partial<Record<string, string>>;
  cutoff: OpeningCutoff;
  accounting_excluded: boolean;
  /** `false`: the balance (D17 = «Sí») or the historical entries already bring these documents. */
  posts: boolean;
  /** Historical entries that move the account of the portfolio up to the cut-off: the card that asks (Q4). */
  overlap?: ImportTargetCard | null;
  /** The person said that those entries already bring it. */
  in_history?: boolean;
  not_ready: readonly { code: string; message: string }[];
  /** Codes the keys are set to when they do not reach a postable account. */
  broken_accounts: readonly { label: string; configured_code: string | null }[];
  /** Live documents with the number of one of the rows. */
  existing?: readonly PortfolioExisting[];
  /** Load only: rows the preview left out. They stay out although the reason is gone. */
  kept_out?: ReadonlySet<number>;
  /** Load only: the repeated documents the card listed when the person answered it. */
  answered_repeats?: AnsweredRepeats;
  texts: PortfolioTexts;
}

/** `keys` is cut at a maximum; `mark` stands for the whole list. */
export interface AnsweredRepeats {
  keys: readonly string[];
  count: number;
  mark: string | null;
}

export const PORTFOLIO_DECISION_KINDS = ['fiscal_not_ready', 'period', 'relation', 'opening_double_count', PORTFOLIO_OVERLAP_KIND] as const satisfies readonly ImportDecisionKind[];

const text = (value: unknown): string | null => {
  const out = value === null || value === undefined ? '' : String(value).trim();
  return out === '' ? null : out;
};
export const partyNameKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();
const issue = (field: string | undefined, code: string, message: string, severity: 'error' | 'warning' = 'error'): ImportRowIssue => ({
  ...(field ? { field } : {}),
  code,
  message,
  severity,
});
const chosenIn = (card: ImportTargetCard, value: string | undefined): boolean => value !== undefined && card.options.some((o) => o.value === value);
const list = (names: readonly string[], max = 5): string => `${names.slice(0, max).join(', ')}${names.length > max ? ` y ${names.length - max} más` : ''}`;

/** The party a row names: by its tax id, else by its exact name when nobody else has it. */
export function matchParty(tax_id: string | null, name: string | null, byDigits: ReadonlyMap<string, PortfolioParty[]>, byName: ReadonlyMap<string, PortfolioParty[]>): PortfolioParty[] {
  const { digits } = partyTaxId(tax_id);
  const own = digits ? byDigits.get(digits) ?? [] : [];
  if (own.length > 0 || !name) return own;
  const named = byName.get(partyNameKey(name)) ?? [];
  // Somebody with that name and ANOTHER document is another person.
  return digits ? named.filter((p) => !partyTaxId(p.tax_id).digits) : named;
}

/** The people by document and by name, for {@link matchParty}. */
export function partyIndex(parties: readonly PortfolioParty[]): { byDigits: Map<string, PortfolioParty[]>; byName: Map<string, PortfolioParty[]> } {
  const byDigits = new Map<string, PortfolioParty[]>();
  const byName = new Map<string, PortfolioParty[]>();
  const put = (map: Map<string, PortfolioParty[]>, key: string, party: PortfolioParty) => {
    const known = map.get(key);
    if (!known) map.set(key, [party]);
    else if (!known.includes(party)) known.push(party);
  };
  for (const party of parties) {
    const { digits } = partyTaxId(party.tax_id);
    if (digits) put(byDigits, digits, party);
    for (const name of party.names) if (name.trim()) put(byName, partyNameKey(name), party);
  }
  return { byDigits, byName };
}

/** Repeated documents the card lists by name. */
const MAX_LISTED_REPEATS = 500;
export const documentNumberKey = partyNameKey;

/**
 * The same document again (Q5): two equal ones are two debts and two entries,
 * so only a typed answer loads them. One of the portfolio is equal with the
 * balance it has or with the one it had at first: a paid, partly paid or
 * written off invoice comes again whole in an old file (PERLA-U532 C). With
 * another due date or another balance they may be instalments, and it is only
 * said. Against the file and against
 * the portfolio of the store, whatever the document was born from. Nothing is
 * left out by itself.
 */
function repeatedDocuments(rows: ReadonlyMap<number, PortfolioOutcome>, input: PortfolioPlanInput, partyOf: ReadonlyMap<number, string>) {
  interface Coming { id: number; outcome: PortfolioOutcome; document: PortfolioDocument }
  const refOf = new Map(input.rows.map((row) => [row.id, row.row_ref]));
  const groups = new Map<string, Coming[]>();
  for (const [id, outcome] of rows) {
    const { document } = outcome;
    if (outcome.action !== 'create' || !document?.document_number) continue;
    const key = `${partyOf.get(id)}|${documentNumberKey(document.document_number)}`;
    groups.set(key, [...(groups.get(key) ?? []), { id, outcome, document }]);
  }
  const known = new Map<string, PortfolioExisting[]>();
  for (const e of input.existing ?? []) {
    const key = `#${e.party_id}|${documentNumberKey(e.document_number)}`;
    known.set(key, [...(known.get(key) ?? []), e]);
  }
  /** Rows that say again what another one, or the portfolio, already says. */
  const equal: { id: number; key: string; label: string; stored: boolean; since: PortfolioExisting['since']; whole: boolean }[] = [];
  for (const [key, group] of groups) {
    const stored = known.get(key) ?? [];
    const seen = new Set<string>();
    const told = new Set<number>();
    for (const { id, document } of group) {
      const own = `${document.due_date}|${document.balance.toFixed(2)}`;
      const twins = stored.filter((e) => e.due_date === document.due_date && (e.balance.eq(document.balance) || e.original_amount.eq(document.balance)));
      // The one still open first: it is the debt that would be twice.
      const twin = twins.find((e) => !e.since) ?? twins[0];
      if (twin || seen.has(own)) {
        // By its row: a third party this same import creates has an id at the load and none in the preview.
        equal.push({ id, key: markOf([refOf.get(id) ?? '', documentNumberKey(document.document_number as string), own]), label: `${document.document_number} · ${document.party_name}`, stored: !!twin, since: twin?.since, whole: !!twin && !twin.balance.eq(document.balance) });
        told.add(id);
      }
      seen.add(own);
    }
    for (const { id, outcome, document } of group) {
      if (told.has(id)) continue;
      if (stored.length > 0) {
        // The one it looks like the most: a payment since then leaves another balance.
        const first = stored.find((e) => e.due_date === document.due_date && e.original_amount.eq(document.balance)) ?? stored[0];
        const paid = first.balance.eq(first.original_amount) ? '' : ` de $${formatAmount(first.original_amount)}`;
        outcome.issues.push(issue('document_number', 'document_repeated',
          `Ya tienes ${document.document_number} de «${document.party_name}» en Cartera${first.since ? ` y ${SINCE[first.since]}` : ''}, con vencimiento ${formatDay(first.due_date)} y saldo $${formatAmount(first.balance)}${paid}${first.imported ? '' : ', registrado en Vendix'}. Si es otra cuota, está bien; si es el mismo documento, déjalo por fuera.`, 'warning'));
      } else if (seen.size > 1) {
        outcome.issues.push(issue('document_number', 'document_repeated',
          `${document.document_number} de «${document.party_name}» viene en ${group.length} filas con otro vencimiento u otro saldo: si son cuotas, está bien.`, 'warning'));
      }
    }
  }
  return equal;
}

/**
 * People the rows name and the store does not have: the person creates them or
 * leaves their rows out. Marks those rows. `what`: what is left out with them.
 */
export function missingPartiesCard<T extends { action: 'create' | 'skip' | 'error'; issues: ImportRowIssue[] }>(
  missing: ReadonlyMap<string, { label: string; rows: readonly number[] }>,
  rows: Map<number, T>,
  chosen: string | undefined,
  party: PortfolioTexts['party'],
  what: 'documentos' | 'saldos' | 'planes',
  leftOut: (issues: ImportRowIssue[]) => T,
): ImportTargetCard {
  const labels = [...missing.values()].map((m) => m.label).sort((a, b) => a.localeCompare(b));
  const one = missing.size === 1;
  const leave = OPENING_VALUES.leave_out([...missing.keys()].sort());
  for (const { label, rows: ids } of missing.values()) {
    for (const id of ids) {
      const outcome = rows.get(id)!;
      if (chosen === leave) {
        rows.set(id, leftOut([issue(undefined, 'excluded_by_decision', `No se carga: «${label}» no existe y elegiste dejar fuera sus ${what}.`, 'warning')]));
      } else {
        outcome.action = 'error';
        outcome.issues.push(issue('party_tax_id', 'party_missing', `${party.the[0].toUpperCase()}${party.the.slice(1)} «${label}» no existe en Vendix.`));
      }
    }
  }
  return {
    kind: 'relation',
    impact: 'high',
    message: `${one ? `1 ${party.one} no existe` : `${missing.size} ${party.many} no existen`} en Vendix: ${list(labels)}`,
    options: [
      { value: OPENING_VALUES.fix, label: `Voy a ${one ? 'crearlo' : 'crearlos'}`, description: `Agrega la hoja de ${party.many} a esta importación, o ${one ? 'créalo' : 'créalos'} en ${party.where}.` },
      { value: leave, label: `Dejar fuera sus ${what}`, description: 'No se cargan; el resto de la tabla sí.' },
    ],
    details: { count: missing.size, rows: [...missing.values()].reduce((n, m) => n + m.rows.length, 0) },
  };
}

export function planPortfolio(input: PortfolioPlanInput): PortfolioPlan {
  const { decisions, cutoff, texts } = input;
  const cards: ImportTargetCard[] = [];
  const table_errors: string[] = [];
  const rows = new Map<number, PortfolioOutcome>();
  /** The answer covers documents the person did not see when they gave it. */
  let unseen: ImportTargetCard | null = null;
  const finish = (): PortfolioPlan => {
    const head = [...rows.values()].find((r) => r.action !== 'skip');
    if (head && table_errors.length > 0) {
      head.issues.push(...table_errors.map((m) => issue(undefined, 'opening_table', m)));
      head.action = 'error';
    }
    const open = cards.filter((c) => c === unseen || !chosenIn(c, decisions[c.kind]));
    return {
      rows,
      cards,
      pending: open[0] ?? null,
      unanswered: open.map((c) => c.kind),
      table_errors,
      total: [...rows.values()].reduce((sum, r) => (r.action === 'create' && r.document ? sum.plus(r.document.balance) : sum), D(0)),
    };
  };
  if (input.accounting_excluded) {
    for (const row of input.rows) {
      rows.set(row.id, { action: 'skip', issues: [issue(undefined, 'excluded_by_decision', 'No se carga: elegiste no cargar las tablas contables de esta importación.', 'warning')], document: null });
    }
    return finish();
  }

  // Without entries, neither the period nor the accounts are used.
  if (input.posts) {
    if (input.not_ready.length > 0) {
      const missing = input.not_ready.map((m) => m.message);
      cards.push({ kind: 'fiscal_not_ready', impact: 'high', message: `Antes de cargar contabilidad: ${missing.join(' ')}`, options: [], details: { missing } });
    }
    if (cutoff.error) table_errors.push(cutoff.error);
    if (cutoff.card) cards.push(cutoff.card);
    if (!input.not_ready.some((m) => m.code === 'CHART_OF_ACCOUNTS')) {
      table_errors.push(...input.broken_accounts.map((a) => mappingError(a.label, a.configured_code)));
    }
  }

  if (input.overlap) cards.push(input.overlap);

  const { byDigits, byName } = partyIndex(input.parties);

  const missing = new Map<string, { label: string; rows: number[] }>();
  const partyKeys = new Map<number, string>();
  for (const row of input.rows) {
    // «No cargar el repetido» still holds when the other one was paid, or cancelled, after the review.
    if (input.kept_out?.has(row.id)) {
      rows.set(row.id, { action: 'skip', issues: [issue(undefined, 'excluded_by_decision', 'No se carga: quedó por fuera al revisar la importación.', 'warning')], document: null });
      continue;
    }
    const data = row.data ?? {};
    const issues: ImportRowIssue[] = [];
    const day = (field: string, label: string): string | null => {
      const raw = text(data[field]);
      if (!raw) return null;
      const read = isIsoDay(raw) ? raw : parseDateCell(raw, 'dmy', false);
      if (isIsoDay(read)) return read;
      issues.push(issue(field, 'invalid_date', `«${raw}» no es una fecha en ${label}.`));
      return null;
    };
    const raw = data.balance;
    const value = typeof raw === 'number' ? raw : text(raw) === null ? null : parseNumberCell(String(raw));
    let balance = D(0);
    if (text(raw) === null) issues.push(issue('balance', 'required', 'Falta el saldo pendiente.'));
    else if (value === null || !Number.isFinite(value)) issues.push(issue('balance', 'invalid_amount', `«${text(raw)}» no es un valor en Saldo pendiente.`));
    else {
      const written = D(String(value));
      balance = written.toDecimalPlaces(2);
      if (written.gt(0) && balance.isZero()) issues.push(issue('balance', 'balance_not_positive', 'El saldo es menor que un centavo: no hay nada que cargar.'));
      else if (balance.lte(0)) issues.push(issue('balance', 'balance_not_positive', 'El saldo debe ser mayor que cero.'));
      else if (balance.gt(ENTRY_TOTAL_MAX)) issues.push(issue('balance', 'amount_too_large', 'El saldo supera el máximo de un documento (9.999.999.999,99).'));
      else if (!written.eq(balance)) issues.push(issue('balance', 'amounts_rounded', `El saldo se redondea a dos decimales: se carga $${formatAmount(balance)}.`, 'warning'));
    }
    const due_date = day('due_date', 'Fecha de vencimiento');
    if (!due_date && !text(data.due_date)) issues.push(issue('due_date', 'required', 'Falta la fecha de vencimiento.'));
    // Without its own, the document is of the cut-off, or older when it was already due.
    const written_issue = day('issue_date', 'Fecha de emisión');
    const issue_date = written_issue ?? (due_date && due_date < cutoff.date ? due_date : cutoff.date);
    if (due_date && due_date < issue_date) {
      issues.push(issue('due_date', 'due_before_issue', `El vencimiento (${formatDay(due_date)}) es anterior a la emisión (${formatDay(issue_date)}).`));
    }

    // After the cut-off the balance cannot bring it: without its entry it would be in no books, and its payments would leave them wrong (Q6).
    if (written_issue && written_issue > cutoff.date) {
      const later = `se emitió el ${formatDay(written_issue)}, después del corte (${formatDay(cutoff.date)})`;
      if (!input.posts) {
        rows.set(row.id, {
          action: 'skip',
          issues: [issue('issue_date', 'issued_after_cutoff', `No se carga: ${later}, y ${input.in_history ? 'tus asientos hasta esa fecha no pueden' : 'tu balance no puede'} incluirlo. Corrige la fecha de corte o registra el documento como ${texts.movement}.`, 'warning')],
          document: null,
        });
        continue;
      }
      issues.push(issue('issue_date', 'issued_after_cutoff', `Este documento ${later}: su asiento queda con la fecha de corte. Revisa las dos fechas.`, 'warning'));
    }

    const tax_id = text(data.party_tax_id);
    const name = text(data.party_name);
    if (partyTaxIdTooLong(tax_id)) issues.push(issue('party_tax_id', 'invalid_document', `${PARTY_TAX_ID_TOO_LONG[0].toUpperCase()}${PARTY_TAX_ID_TOO_LONG.slice(1)}: corrígelo o deja la celda vacía.`));
    const found = matchParty(tax_id, name, byDigits, byName);
    if (!tax_id && !name) issues.push(issue('party_tax_id', 'required', `Falta ${texts.party.the}: escribe su NIT o su nombre.`));
    else if (found.length > 1) issues.push(issue('party_name', 'party_ambiguous', tax_id
      ? `Hay ${found.length} ${texts.party.many} con ese dato: revisa en ${texts.party.where} cuál es y corrige el documento del otro.`
      : `Hay ${found.length} ${texts.party.many} con ese dato: escribe el NIT o el documento.`));
    else if (found.length === 0) {
      const key = partyTaxId(tax_id).digits || partyNameKey(name ?? '');
      const known = missing.get(key) ?? { label: name ?? (tax_id as string), rows: [] };
      known.rows.push(row.id);
      missing.set(key, known);
    }
    const [party] = found;
    partyKeys.set(row.id, typeof party?.id === 'number' ? `#${party.id}` : partyTaxId(party?.tax_id ?? tax_id).digits || partyNameKey(party?.names[0] ?? name ?? ''));
    rows.set(row.id, {
      action: issues.some((i) => i.severity === 'error') ? 'error' : 'create',
      issues,
      document: {
        document_number: text(data.document_number)?.slice(0, 100) ?? null,
        issue_date,
        due_date: due_date ?? issue_date,
        balance,
        party_id: found[0]?.id ?? null,
        party_name: name ?? found[0]?.names.find((n) => n.trim()) ?? '',
        party_tax_id: found[0]?.tax_id ?? tax_id,
      },
    });
  }

  // They must exist: the person fixes them or leaves their documents out.
  if (missing.size > 0) {
    cards.push(missingPartiesCard(missing, rows, decisions.relation, texts.party, 'documentos', (issues) => ({ action: 'skip', issues, document: null })));
  }

  const repeated = repeatedDocuments(rows, input, partyKeys);
  if (repeated.length > 0) {
    const keys = [...new Set(repeated.map((r) => r.key))].sort();
    const one = repeated.length === 1;
    const stored = repeated.filter((r) => r.stored).length;
    const where = stored === repeated.length ? 'en Cartera' : stored === 0 ? 'en otra fila del archivo' : 'en Cartera o en otra fila del archivo';
    const card: ImportTargetCard = {
      kind: 'opening_double_count',
      impact: 'high',
      message: `${one ? '1 documento ya está' : `${repeated.length} documentos ya están`} ${where}, con el mismo tercero, número, vencimiento y ${repeated.some((r) => r.whole) ? 'saldo, o el valor que tenían' : 'saldo'}: ${list([...new Set(repeated.map((r) => (r.since ? `${r.label} (${SINCE[r.since]})` : r.label)))])}. Cargarlo${one ? '' : 's'} deja la deuda dos veces`,
      options: [
        { value: OPENING_VALUES.exclude, label: one ? 'No cargar el repetido' : 'No cargar los repetidos', description: `Recomendada. Lo que ya está queda como está; el resto de la tabla se carga.` },
        { value: OPENING_VALUES.load_anyway, label: 'Cargar igual', description: `Entiendo que ${one ? 'ese documento quedará' : 'esos documentos quedarán'} dos veces.` },
      ],
      // `accounts` is what `answeredRepeats` compares; here, the mark of each repeated document.
      details: { accounts: keys.slice(0, MAX_LISTED_REPEATS), count: keys.length, documents: repeated.length },
      subject: markOf(keys),
    };
    cards.push(card);
    const seen = input.answered_repeats;
    if (seen && seen.mark !== card.subject && (keys.some((k) => !seen.keys.includes(k)) || seen.count > seen.keys.length)) unseen = card;
    const chosen = unseen ? undefined : decisions.opening_double_count;
    for (const { id, label, stored: twin, since, whole } of repeated) {
      const place = twin ? `ya está en Cartera${since ? ` y ${SINCE[since]}` : ''}` : 'viene en otra fila del archivo';
      if (chosen === OPENING_VALUES.exclude) {
        rows.set(id, { action: 'skip', issues: [issue(undefined, 'excluded_by_decision', `No se carga: ${label} ${place} y elegiste no cargar los repetidos.`, 'warning')], document: null });
      } else rows.get(id)!.issues.push(issue('document_number', 'document_repeated', whole ? `${label} ${place}: el archivo trae el mismo vencimiento y el valor que tenía.` : `${label} ${place} con el mismo vencimiento y saldo.`, 'warning'));
    }
  }
  return finish();
}

/** The later of two days (ISO). */
const laterDay = (a: string, b: string | undefined): string => (b !== undefined && b > a ? b : a);

/** What the documents of the portfolio add up to at the cut-off: a later one cannot be in the entries. */
const totalAtCutoff = (plan: PortfolioPlan, cutoff: string): Prisma.Decimal =>
  [...plan.rows.values()].reduce((sum, r) => (r.action !== 'skip' && r.document && r.document.issue_date <= cutoff ? sum.plus(r.document.balance) : sum), D(0));

/**
 * The historical entries already move the account of the portfolio (PERLA-O6
 * c.2 to c.6 and c.9): the person says whether they bring it. `history` is
 * read on the side of the account. Recommended only when both are the same;
 * without a balance there, «included» is not an option. `account`: the exact
 * one of the portfolio, which may not be the one of the entries. What another
 * load already used of that balance does not count again.
 */
export function portfolioOverlapCard(
  { net: history, accounts }: PortfolioHistory,
  documents: Prisma.Decimal,
  account: string,
  cutoff: string,
  texts: Pick<PortfolioTexts, 'account'>,
  { used, others }: PortfolioShares = NO_SHARES,
): ImportTargetCard {
  const prefix = account.slice(0, PORTFOLIO_PREFIX_DIGITS);
  const left = history.minus(used);
  const total = documents.plus(others);
  const difference = total.minus(left);
  const same = difference.isZero();
  const other_accounts = otherAccountsText(accounts, [account]);
  const gap = same
    ? `Coinciden en total${others.gt(0) ? ' entre todas las hojas' : ''}.`
    : difference.gt(0)
      ? `A tus asientos les faltan $${formatAmount(difference)}: al cobrar o pagar esos documentos, la cuenta quedaría en contra por ese valor.`
      : `De tus asientos quedan $${formatAmount(difference.abs())} sin documentos: pueden ser de otra parte de tu cartera que todavía no cargas.`;
  const said = [
    `Tus asientos históricos ya mueven ${texts.account} (${prefix}) hasta el ${formatDay(cutoff)}: dejan $${formatAmount(history)}`,
    ...(used.gt(0) ? [`, de los que $${formatAmount(used)} ya son de la cartera que cargaste antes sin asiento`] : []),
    `, y esta tabla trae $${formatAmount(documents)}`,
    ...(others.gt(0) ? [`; con las otras hojas de esta importación, $${formatAmount(total)}`] : []),
  ].join('');
  return {
    kind: PORTFOLIO_OVERLAP_KIND,
    impact: 'high',
    message: `${said}. ${other_accounts && `${other_accounts}. `}¿Ya incluyen esta cartera?`,
    options: [
      ...(left.gt(0)
        ? [{ value: portfolioIncludedValue(left, total), label: 'Sí: cargarla sin asiento', description: `${same ? 'Recomendada. ' : ''}${gap} Los documentos quedan en Cartera y tu contabilidad no cambia.` }]
        : []),
      {
        value: portfolioPostValue(left),
        label: 'No: cargarla con su asiento',
        description: left.gt(0)
          ? `Entiendo que ${texts.account} queda en $${formatAmount(history.plus(documents))}.`
          : used.gt(0)
            ? `El saldo de tus asientos ya es de otra cartera: ${texts.account} queda en $${formatAmount(history.plus(documents))}.`
            : 'Tus asientos no dejan saldo en esa cuenta.',
      },
    ],
    details: {
      account: prefix, history: history.toFixed(2), used: used.toFixed(2), documents: documents.toFixed(2), other_sheets: others.toFixed(2),
      difference: difference.toFixed(2), cutoff_date: cutoff,
    },
    // Not the other sheets: what they answer says nothing against a «No», and the value of «Sí» already has the total.
    subject: `${prefix}|${left.toFixed(2)}|${documents.toFixed(2)}`,
  };
}

/** The balance of the entries is shared by every load that counts on it (u5-39). */
export interface PortfolioShares {
  /** What other imports loaded without an entry, and is still there. */
  used: Prisma.Decimal;
  /** The other sheets of this import that say the same, or have not said yet. */
  others: Prisma.Decimal;
}
const NO_SHARES: PortfolioShares = { used: D(0), others: D(0) };

// ─── Adapter ────────────────────────────────────────────────────────────────

/** What tells receivables from payables. */
export interface PortfolioKind {
  key: 'receivables_opening' | 'payables_opening';
  /** Table of the documents. */
  documents: 'accounts_receivable' | 'accounts_payable';
  party_target: 'customers' | 'suppliers';
  party_type: 'customer' | 'supplier';
  /** Field of its sheet with the document. */
  party_document: 'document_number' | 'tax_id';
  /** «Crear y actualizar» changes the data of a person the store has; of a customer it only adds the address. */
  upsert_updates_party: boolean;
  receipt_key: 'ar_id' | 'ap_id';
  source_type: 'import_opening_receivable' | 'import_opening_payable';
  mapping_key: string;
  /** Side of the portfolio account; the opening equity goes on the other one. */
  side: 'debit' | 'credit';
  entry_label: string;
  fields: readonly FieldSpec[];
  texts: PortfolioTexts;
}

export interface NewPortfolioDocument {
  party_id: number;
  source_type: string;
  source_id: number;
  document_number?: string;
  original_amount: number;
  issue_date: Date;
  due_date: Date;
  /** Absent: the default of the service. */
  currency?: string;
  organization_id: number;
  store_id: number;
}

export interface PortfolioDeps {
  prisma: StorePrismaService;
  entries: Pick<JournalEntriesService, 'importEntries' | 'renumberProvisionalEntries'>;
  periods: Pick<FiscalPeriodsService, 'create' | 'findOpenPeriodForDate'>;
  fiscalScope: Pick<FiscalScopeService, 'findFiscalAccountingEntityId' | 'resolveAccountingEntityForFiscal' | 'getFiscalScope'>;
  mappings: Pick<AccountMappingService, 'configuredMapping' | 'decideManyInPlan'>;
  readiness: Pick<FiscalProcessReadinessService, 'isProcessReady'>;
  /** Read when they are needed: another module may register them later. */
  chart?: () => ComingChartReader | null;
  /** The historical entries of the same import, for the preview: they are not in the books yet. */
  history?: () => ComingHistoryReader | null;
  opening?: () => Pick<OpeningBalancesImportTarget, 'subledgersQuestion' | 'balanceLeft' | 'balanceNow'> | null;
  reversal?: ImportEntryReversalAdapter;
}

/** What the sheets of historical entries of an import will leave in an account (Q4). */
export interface ComingHistoryReader {
  /** Up to `until`; `null` = none of them moves it. */
  comingNet(db: Db, tenant: Tenant, entity_id: number | null, run_id: number, prefix: string, until: string): Promise<PortfolioHistory | null>;
}

const BALANCE_NOT_POSTED =
  'Dijiste que tus saldos contables ya incluyen esta cartera, pero no hay ningún balance publicado: carga primero el balance y vuelve a cargar esta tabla';
/** The balance of this same import loaded without an entry: everything it brought was in the books. */
const BALANCE_ALREADY_RECORDED =
  'Dijiste que tus saldos contables ya incluyen esta cartera, pero tu balance no publicó ningún asiento: todo lo que traía ya estaba registrado. Esta cartera no se cargó porque, sin asiento, no quedaría en ningún libro. Si estos documentos ya están en Cartera, no los subas otra vez; si son nuevos, responde «No: generar sus asientos» y vuelve a cargar esta tabla';
/** «Sí: cargarla sin asiento» counts on entries that are not in the books: their sheet failed, or somebody undid them. */
const HISTORY_NOT_POSTED =
  'Dijiste que tus asientos históricos ya incluyen esta cartera, pero esos asientos no quedaron en tu contabilidad. No la cargamos para no contabilizarla sin preguntarte: corrige lo que dice la hoja de asientos y usa «Corregir ahora» para cargar las dos. Si vas a cargar la cartera sola, responde otra vez cómo contabilizarla';
/** The entries are there, but the figures of «Sí» are others: a sheet that did not load, or another import that used them. */
export const historyChanged = ({ left, total }: HistoryShare): string =>
  `Dijiste que tus asientos históricos ya incluyen esta cartera, pero las cifras ya no son las que revisaste: ${left.gt(0) ? `tus asientos dejan $${formatAmount(left)}` : 'a tus asientos ya no les queda saldo libre'} y la cartera que esta importación carga sin asiento suma $${formatAmount(total)}. Puede que otra hoja no se haya cargado o que otra importación usara ese saldo. No la cargamos para no contabilizarla sin preguntarte: vuelve a cargar esta tabla y responde otra vez`;
/** «No» was the only answer: the balance of the review brought nothing of it. */
export const balanceBrings = (now: Prisma.Decimal): string =>
  `Cuando revisaste, tus saldos iniciales no traían esta cartera y ahora traen $${formatAmount(now)}. No se cargó para no contarla dos veces: vuelve a cargar esta tabla y responde si ya la incluyen`;
/** The balance the person compared is not the one in the books now (PERLA-CARTERA N1). */
export const balanceChanged = (seen: string, now: Prisma.Decimal): string =>
  `Dijiste que tus saldos contables ya incluyen esta cartera, pero ${now.gt(0) ? `ahora traen $${formatAmount(now)} para ella y no los $${formatAmount(D(seen))} que revisaste` : 'el balance que quedó en tu contabilidad no trae ese saldo'}. No se cargó para que no quede por fuera de tus libros: vuelve a cargar esta tabla y responde otra vez`;
const DISCOUNTED_NOTICE =
  'Tus saldos iniciales se cargaron descontando esta cartera: si la deshaces, contabilidad quedará con menos de lo que trae tu balance. Ajústalo con un asiento o reemplaza los saldos iniciales.';

/** What the historical entries leave for this import, and what it takes from them. */
export interface HistoryShare {
  left: Prisma.Decimal;
  total: Prisma.Decimal;
}

interface Evaluation {
  plan: PortfolioPlan;
  cutoff: OpeningCutoff;
  posts: boolean;
  /** The historical entries of these books already bring the portfolio: it needs no balance. */
  in_history: boolean;
  /** `null` = those entries leave nothing in the account of the portfolio. */
  history: HistoryShare | null;
  shared: number | null;
  /** Ids of the two accounts of every entry. */
  accounts: { portfolio: number | null; equity: number | null };
  info: TableInfo;
}

/** Events written per statement, all of them before the commit. */
const EVENTS_PER_INSERT = 1_000;

/**
 * The transaction as the renumbering sees it (u5-37). It announces every
 * entry to the workflows of the store, one by one and with the numbering
 * taken: with 10,000 documents every other load of the same books waited for
 * those round trips. Here the store is asked once whether it has an active
 * workflow, and the same events, in the same order, are written together by
 * `save`, still inside the transaction.
 */
export function groupedEvents(tx: Prisma.TransactionClient): { tx: Prisma.TransactionClient; save(): Promise<void> } {
  const asked = new Map<string, Promise<unknown>>();
  const events: Prisma.workflow_outboxCreateManyInput[] = [];
  const definitions = {
    findFirst: (args: Prisma.workflow_definitionsFindFirstArgs) => {
      const key = JSON.stringify(args);
      const answer = asked.get(key) ?? tx.workflow_definitions.findFirst(args);
      asked.set(key, answer);
      return answer;
    },
  };
  const outbox = {
    create: async ({ data }: { data: Prisma.workflow_outboxCreateManyInput }) => void events.push(data),
  };
  const own: Record<PropertyKey, unknown> = { workflow_definitions: definitions, workflow_outbox: outbox };
  return {
    tx: new Proxy(tx, {
      get: (target, name) => {
        if (Object.prototype.hasOwnProperty.call(own, name)) return own[name];
        const value = Reflect.get(target, name);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }),
    save: async () => {
      for (let i = 0; i < events.length; i += EVENTS_PER_INSERT) {
        await tx.workflow_outbox.createMany({ data: events.slice(i, i + EVENTS_PER_INSERT) });
      }
    },
  };
}

/**
 * The date of the table, else the one of the balance of this import, else
 * the one of the live opening: they are the same accounts.
 */
export async function portfolioCutoff(db: Db, reader: AccountingTableReader, tenant: Tenant, entity_id: number | null, info: TableInfo, chosen: string | null, may_create: boolean): Promise<OpeningCutoff> {
  const own = openingHeaderDate(info.document_header);
  const of = (dates: typeof own, answer: string | null) => openingCutoff(db, reader, tenant, entity_id, dates, answer, may_create);
  if (own.assigned || own.detected) return of(own, chosen);
  const balance = await balanceOfRun(db, reader, tenant.store_id, info.run_id);
  if (balance) {
    const cutoff = await of(openingHeaderDate(balance.document_header), balance.answers.period ?? null);
    // The balance asks for its date, or its period, once for both.
    return { ...cutoff, card: null };
  }
  const live = entity_id === null
    ? undefined
    : (await findExistingOpenings(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id })).find((o) => o.status === 'posted');
  if (live) {
    const cutoff = await of({ assigned: null, detected: live.entry_date }, chosen);
    if (!cutoff.error) return cutoff;
  }
  return of(own, chosen);
}

/** What the card of the repeated ones listed when the person answered it. */
export async function answeredRepeats(db: Db, store_id: number, run_id: number, table_id: string): Promise<AnsweredRepeats | undefined> {
  const [card] = await query<{ suggested: unknown }>(
    db,
    importScopedSql`SELECT d."suggested" FROM "import_decisions" d
      WHERE d."run_id" = ${run_id} AND d."table_id" = ${BigInt(table_id)} AND ${tenantSql({ store_id }, 'd')}
        AND d."kind" = 'opening_double_count' AND d."status" = 'resolved'
      ORDER BY d."id" DESC LIMIT 1`,
  );
  if (!card) return undefined;
  const suggested = record(card.suggested);
  const { accounts, count } = record(suggested.details);
  return {
    keys: Array.isArray(accounts) ? accounts.map(String) : [],
    count: Number(count ?? 0),
    mark: typeof suggested.subject === 'string' ? suggested.subject : null,
  };
}

/** Where the people of a sheet come from. */
export interface PartySource extends Pick<PortfolioKind, 'party_target' | 'party_document' | 'upsert_updates_party'> {
  storedParties(db: Db, tenant: Tenant, digits: readonly string[], names: readonly string[]): Promise<PortfolioParty[]>;
  /** A person of the sheet of customers or suppliers of this import. */
  comingParty(data: Record<string, unknown>): Omit<PortfolioParty, 'id'>;
}

/**
 * The people the rows may name: the ones of the store and, in the preview,
 * the ones the sheet of this import creates or changes.
 */
export async function portfolioParties(db: Db, source: PartySource, tenant: Tenant, run_id: number, rows: readonly ImportStagingRow[], loading: boolean): Promise<PortfolioParty[]> {
  const digits = new Set<string>();
  const names = new Set<string>();
  for (const { data } of rows) {
    const tax_id = partyTaxId(text(data?.party_tax_id)).digits;
    const name = text(data?.party_name);
    if (tax_id) digits.add(tax_id);
    if (name) names.add(partyNameKey(name));
  }
  if (digits.size + names.size === 0) return [];
  const stored = await source.storedParties(db, tenant, [...digits], [...names]);
  if (loading) return stored;
  const coming = await query<{ data: Record<string, unknown> | null; match_key: string | null; existing_id: number | null; matched_by: string | null; choice: string; raw: unknown }>(
    db,
    importScopedSql`SELECT r."data", r."match_key", r."existing_id", r."matched_by", r."existing_choice" AS choice, r."raw" FROM "import_staging_rows" r
      JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
      WHERE r."run_id" = ${run_id} AND ${tenantSql({ store_id: tenant.store_id }, 'r')} AND t."target_key" = ${source.party_target}
        AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'failed']}::text[]) AND (t."decided_by" -> 'replaced_by') IS NULL
        AND r."excluded" = false AND r."status" NOT IN ('excluded', 'error') AND r."action" NOT IN ('skip', 'error')
      ORDER BY r."id"`,
  );
  const documents = new Set(stored.map((p) => partyTaxId(p.tax_id).digits).filter(Boolean));
  const byKey = new Map<string, PortfolioParty>();
  const out = [...stored];
  for (const { data, match_key, existing_id, matched_by, choice, raw } of coming) {
    const party: PortfolioParty = { id: existing_id === null ? null : Number(existing_id), ...source.comingParty(data ?? {}) };
    const own = partyTaxId(party.tax_id).digits;
    // The preview already said which rows update a record of the store (`match/import-existing.core.ts`):
    // that is one person, with the document it ends with. The others create another one, whatever their name.
    const updated = party.id === null ? undefined : out.find((p) => p.id === party.id);
    const chosen = isChangingChoice(choice);
    // «Actualizar» and «Reemplazar»: the «antes y después» of the row, which is what its sheet writes.
    const change = chosen ? shownChanges(raw)?.changes.find((c) => c.field === source.party_document) : undefined;
    if (updated) {
      updated.names.push(...party.names);
      if (change) updated.tax_id = text(change.after);
      else if (own && !chosen && (source.upsert_updates_party || !partyTaxId(updated.tax_id).digits)) updated.tax_id = party.tax_id;
      const kept = partyTaxId(updated.tax_id).digits;
      if (kept) documents.add(kept);
      continue;
    }
    // A record of the store that keeps another document: nobody will have the one of the row.
    const written = !!change || (!chosen && source.upsert_updates_party);
    if (party.id !== null && !written && digits.has(own) && matched_by !== IMPORT_MATCHED_OTHER_STORE) continue;
    if (own && documents.has(own)) continue;
    // And so are two rows that its own sheet loads as one (two addresses, the same email).
    const same = !own && match_key ? byKey.get(match_key) : undefined;
    if (same) {
      same.names.push(...party.names);
      continue;
    }
    if (own) documents.add(own);
    else if (match_key) byKey.set(match_key, party);
    out.push(party);
  }
  return out;
}

export abstract class OpeningPortfolioImportTarget implements ImportTargetHandler, ImportApplyHandlerHooks {
  private readonly logger = new Logger(this.constructor.name);
  private readonly reader: AccountingTableReader;
  private readonly reversal: ImportEntryReversalAdapter;
  /** Entries each transaction wrote: {@link finishTable} holds their month. */
  private readonly written = new WeakMap<object, number[]>();

  readonly key: PortfolioKind['key'];
  readonly movements: readonly MovementKind[] = ['opening_balance'];
  readonly fields: readonly FieldSpec[];
  readonly relations: readonly RelationSpec[] = [];
  readonly dependsOn: ImportTargetHandler['dependsOn'];
  /** One invoice may come in several instalments: nothing is a duplicate by itself. */
  readonly matchKeys = [] as const;
  readonly requiredPermission: ImportTargetHandler['requiredPermission'];
  readonly revertPermission: readonly string[];
  readonly atomicity = 'table' as const;
  readonly undo = 'exact' as const;
  readonly decisionKinds: readonly ImportDecisionKind[] = PORTFOLIO_DECISION_KINDS;

  protected constructor(
    protected readonly kind: PortfolioKind,
    private readonly deps: PortfolioDeps,
  ) {
    this.key = kind.key;
    this.fields = kind.fields;
    // After the entries: what they leave in its account is what it asks about.
    this.dependsOn = ['chart_of_accounts', 'opening_balances', 'journal_entries', kind.party_target];
    this.requiredPermission = IMPORT_TARGET_PERMISSIONS[kind.key].load;
    this.revertPermission = IMPORT_TARGET_PERMISSIONS[kind.key].revert as readonly string[];
    this.reader = new AccountingTableReader(deps.prisma, kind.key, deps.chart ?? (() => null));
    this.reversal = deps.reversal ?? new ImportEntryReversalAdapter();
  }

  /** Customers or suppliers the store has with one of these digits or names. */
  protected abstract storedParties(db: Db, tenant: Tenant, digits: readonly string[], names: readonly string[]): Promise<PortfolioParty[]>;
  /** A person of the sheet of customers or suppliers of this import. */
  protected abstract comingParty(data: Record<string, unknown>): Omit<PortfolioParty, 'id'>;
  protected abstract createDocument(tx: Db, document: NewPortfolioDocument): Promise<{ id: number }>;
  /** Makes the undo and a payment of the same document take turns. */
  protected abstract lockPayments(tx: Db, id: number): Promise<void>;
  /** Cancels the document without touching what was owed at first. */
  protected abstract cancelDocument(tx: Db, scope: { store_id: number; organization_id: number }, id: number, reason: string): Promise<void>;

  /** D13: accounting is always high impact. */
  impact(): 'high' {
    return 'high';
  }

  /** «Datos del documento» gives the cut-off date. */
  headerCoveredFields(): readonly string[] {
    return ['cutoff_date'];
  }

  private partySource(): PartySource {
    return {
      party_target: this.kind.party_target,
      party_document: this.kind.party_document,
      upsert_updates_party: this.kind.upsert_updates_party,
      storedParties: (db, tenant, digits, names) => this.storedParties(db, tenant, digits, names),
      comingParty: (data) => this.comingParty(data),
    };
  }

  private base(): Db {
    return this.deps.prisma.withoutScope() as unknown as Db;
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  /** Documents of the store with the number of one of the rows, imported or born from a sale or a purchase. A cancelled one does not count. */
  private async existingOf(db: Db, tenant: Tenant, rows: readonly ImportStagingRow[], parties: readonly PortfolioParty[]): Promise<PortfolioExisting[]> {
    const numbers = new Set(rows.flatMap(({ data }) => { const n = text(data?.document_number)?.slice(0, 100); return n ? [documentNumberKey(n)] : []; }));
    const ids = parties.flatMap((p) => (p.id === null ? [] : [p.id]));
    if (numbers.size === 0 || ids.length === 0) return [];
    const party = this.kind.documents === 'accounts_receivable' ? Prisma.sql`d."customer_id"` : Prisma.sql`d."supplier_id"`;
    // A payable of the organization has no store.
    const mine = this.kind.documents === 'accounts_receivable' ? tenantSql({ store_id: tenant.store_id }, 'd') : tenantSql({ organization_id: tenant.organization_id }, 'd');
    const here = this.kind.documents === 'accounts_receivable' ? Prisma.empty : Prisma.sql`AND (d."store_id" = ${tenant.store_id} OR d."store_id" IS NULL)`;
    const found = await query<{ party_id: number; document_number: string; due_date: Date; balance: unknown; original_amount: unknown; source_type: string; status: string; paid: boolean }>(
      db,
      importScopedSql`SELECT ${party} AS party_id, d."document_number", d."due_date", d."balance", d."original_amount", d."source_type", d."status"::text AS status, d."paid_amount" > 0 AS paid
        FROM ${this.table()} d
        WHERE ${mine} ${here} AND ${party} = ANY(${ids}::int[]) AND d."status" <> 'cancelled'
          AND lower(regexp_replace(btrim(COALESCE(d."document_number", '')), '\\s+', ' ', 'g')) = ANY(${[...numbers]}::text[])
        ORDER BY d."id"`,
    );
    return found.map((d) => ({
      party_id: Number(d.party_id),
      document_number: d.document_number,
      due_date: isoDay(new Date(d.due_date)),
      balance: D(d.balance as string),
      original_amount: D(d.original_amount as string),
      imported: d.source_type === this.kind.source_type,
      since: d.status === 'written_off' ? 'written_off' : d.status === 'paid' ? 'paid' : d.paid ? 'partial' : null,
    }));
  }

  /** Which of the three questions of D17 is about this portfolio. */
  private get column(): 'receivables' | 'payables' {
    return this.kind.key === 'receivables_opening' ? 'receivables' : 'payables';
  }

  /** The answer of D17 about this portfolio, of the books of this store. */
  private subledgersOf(decisions: Partial<Record<string, string>>): string | undefined {
    return decisions[importDecisionKey(SUBLEDGERS_KIND, this.column)];
  }

  /** The card of that answer, as the person saw it. */
  private async subledgersCard(db: Db, store_id: number, run_id: number): Promise<unknown> {
    const [card] = await query<{ suggested: unknown }>(
      db,
      importScopedSql`SELECT d."suggested" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND d."table_id" IS NULL AND ${tenantSql({ store_id }, 'd')} AND d."kind" = ${SUBLEDGERS_KIND}
          AND d."status" = 'resolved' AND d."suggested" ->> 'column' = ${this.column}
        ORDER BY d."id" DESC LIMIT 1`,
    );
    return card?.suggested;
  }

  private async evaluate(db: Db, tenant: Tenant, entity_id: number | null, table_id: string, rows: ImportStagingRow[], decisions: Partial<Record<string, string>>, person: Person, loading: boolean): Promise<Evaluation> {
    const info = await this.reader.tableInfo(db, tenant, table_id);
    const accounts = await this.reader.planAccounts(db, tenant.organization_id, entity_id);
    if (!loading) await this.reader.addComingAccounts(db, tenant, entity_id, info, accounts);
    const shared = await storesSharingBooks(db, this.deps.fiscalScope, tenant.organization_id);
    const cutoff = await portfolioCutoff(db, this.reader, tenant, entity_id, info, decisions.period ?? null, mayCreatePeriod(person.granted, shared));
    const posts = !isSubledgersYes(this.subledgersOf(decisions));
    const own = await mappedAccount(this.deps.mappings, tenant, entity_id, this.kind.mapping_key, accounts);
    const equity = await mappedAccount(this.deps.mappings, tenant, entity_id, OPENING_EQUITY_KEY, accounts);
    const parties = await portfolioParties(db, this.partySource(), tenant, info.run_id, rows, loading);
    const input: PortfolioPlanInput = {
      rows,
      parties,
      existing: await this.existingOf(db, tenant, rows, parties),
      kept_out: loading ? await this.reader.leftOutRows(db, tenant.store_id, table_id) : undefined,
      answered_repeats: loading ? await answeredRepeats(db, tenant.store_id, info.run_id, table_id) : undefined,
      decisions,
      cutoff,
      accounting_excluded: info.chart_tables.length > 0 && info.puc_seed === CHART_DECISION_VALUES.puc_seed.exclude,
      posts,
      not_ready: posts ? await missingToPost(this.deps.readiness, tenant, cutoff, info, loading) : [],
      broken_accounts: [
        ...(own.account ? [] : [{ label: this.kind.texts.account, configured_code: own.configured_code }]),
        ...(equity.account ? [] : [{ label: 'Apertura: patrimonio', configured_code: equity.configured_code }]),
      ],
      texts: this.kind.texts,
    };
    let plan = planPortfolio(input);
    const history = posts && own.account && !input.accounting_excluded && plan.total.gt(0)
      ? await this.historyOf(db, tenant, entity_id, info.run_id, own.account.code.slice(0, PORTFOLIO_PREFIX_DIGITS), cutoff.date, loading)
      : null;
    let in_history = false;
    let share: HistoryShare | null = null;
    if (history && own.account) {
      const documents = totalAtCutoff(plan, cutoff.date);
      const shares = await this.sharesOf(db, tenant, entity_id, info.run_id, table_id, own.account.code.slice(0, PORTFOLIO_PREFIX_DIGITS), cutoff.date, person, loading);
      input.overlap = portfolioOverlapCard(history, documents, own.account.code, cutoff.date, this.kind.texts, shares);
      const left = history.net.minus(shares.used);
      const total = documents.plus(shares.others);
      if (history.net.gt(0)) share = { left, total };
      in_history = left.gt(0) && decisions[PORTFOLIO_OVERLAP_KIND] === portfolioIncludedValue(left, total);
      if (in_history) Object.assign(input, { posts: false, in_history, not_ready: [] });
      plan = planPortfolio(input);
    }
    // The period it lacks is one nobody created because another card asks again: that card is the reason.
    if (loading && asksSomethingElse(plan) && lacksOnlyPeriod(input.not_ready)) {
      plan = planPortfolio({ ...input, not_ready: [] });
    }
    const idOf = (account: { code: string } | null) => (account ? accounts.get(account.code)?.id ?? null : null);
    return { plan, cutoff, posts: posts && !in_history, in_history, history: share, shared, info, accounts: { portfolio: idOf(own.account), equity: idOf(equity.account) } };
  }

  /** What the other loads take of the balance those entries leave: it is not there for this one. */
  private async sharesOf(db: Db, tenant: Tenant, entity_id: number | null, run_id: number, table_id: string, prefix: string, until: string, person: Person, loading: boolean): Promise<PortfolioShares> {
    const { organization_id } = tenant;
    const used = entity_id === null
      ? D(0)
      : (await portfolioInsideHistory(db, { organization_id }, { books: { accounting_entity_id: entity_id, prefix }, other_than: run_id })).amount;
    let others = D(0);
    for (const sheet of await this.sheetsOf(db, tenant, run_id, true)) {
      if (sheet.id === table_id) continue;
      // One that failed takes what it did load, and nothing of what it did not.
      if (sheet.status === 'applied' || sheet.status === 'failed') {
        others = others.plus((await portfolioInsideHistory(db, { organization_id }, { run_id, table_id: sheet.id })).amount);
        continue;
      }
      const answers = await this.reader.answersOf(db, tenant.store_id, run_id, sheet.id);
      const said = answers[PORTFOLIO_OVERLAP_KIND];
      if (said === undefined || isIncludedPortfolioChoice(said)) others = others.plus(await this.documentsOf(db, tenant, entity_id, sheet.id, answers, person, loading, until));
    }
    return { used, others };
  }

  /** Sheets of this portfolio in the import, but the ones left out and, unless `failed`, the ones that failed. */
  private sheetsOf(db: Db, tenant: Tenant, run_id: number, failed = false): Promise<{ id: string; status: string }[]> {
    return query<{ id: string; status: string }>(
      db,
      importScopedSql`SELECT t."id"::text AS id, t."status" FROM "import_tables" t
        WHERE t."run_id" = ${run_id} AND ${tenantSql({ store_id: tenant.store_id }, 't')} AND t."target_key" = ${this.key}
          AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, ...(failed ? [] : ['failed'])]}::text[]) AND (t."decided_by" -> 'replaced_by') IS NULL
        ORDER BY t."id"`,
    );
  }

  /**
   * What a sheet that has not loaded yet brings up to the cut-off, whoever has
   * it already. `until`: another cut-off than its own; `at_least`: a day it may
   * not stop before.
   */
  private async documentsOf(db: Db, tenant: Tenant, entity_id: number | null, table_id: string, decisions: Partial<Record<string, string>>, person: Person, loading: boolean, until?: string, at_least?: string): Promise<Prisma.Decimal> {
    const info = await this.reader.tableInfo(db, tenant, table_id);
    if (info.chart_tables.length > 0 && info.puc_seed === CHART_DECISION_VALUES.puc_seed.exclude) return D(0);
    const rows = await this.reader.tableRows(db, tenant.store_id, table_id);
    const shared = await storesSharingBooks(db, this.deps.fiscalScope, tenant.organization_id);
    const cutoff = await portfolioCutoff(db, this.reader, tenant, entity_id, info, decisions.period ?? null, mayCreatePeriod(person.granted, shared));
    const parties = await portfolioParties(db, this.partySource(), tenant, info.run_id, rows, loading);
    const plan = planPortfolio({
      rows, parties, existing: await this.existingOf(db, tenant, rows, parties), decisions, cutoff,
      // The same rows its own load takes: a twin that was left out does not count, nor does the one that waits for it.
      kept_out: loading ? await this.reader.leftOutRows(db, tenant.store_id, table_id) : undefined,
      answered_repeats: loading ? await answeredRepeats(db, tenant.store_id, info.run_id, table_id) : undefined,
      accounting_excluded: false, posts: true, not_ready: [], broken_accounts: [], texts: this.kind.texts,
    });
    return totalAtCutoff(plan, until ?? laterDay(cutoff.date, at_least));
  }

  /**
   * What this import will load of this portfolio, for the question about its
   * balance (D17, §6.4). `balance_day`: a balance of a later day than the
   * cut-off of a sheet may bring what was issued in between.
   */
  async comingDocuments(tenant: Tenant, run_id: number, balance_day?: string): Promise<Prisma.Decimal> {
    const db = this.base();
    const entity_id = await this.deps.fiscalScope.findFiscalAccountingEntityId(tenant);
    const person = await this.reader.personOf(tenant.store_id);
    let total = D(0);
    for (const { id } of await this.sheetsOf(db, tenant, run_id)) {
      total = total.plus(await this.documentsOf(db, tenant, entity_id, id, await this.reader.answersOf(db, tenant.store_id, run_id, id), person, false, undefined, balance_day));
    }
    return total;
  }

  /** What the historical entries, loaded or of this same import, leave in the account of the portfolio, on its side. */
  private async historyOf(db: Db, tenant: Tenant, entity_id: number | null, run_id: number, prefix: string, until: string, loading: boolean): Promise<PortfolioHistory | null> {
    const booked = entity_id === null ? null : await historyOfPortfolio(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id }, prefix, until);
    // At the load they already went first: a sheet that failed brings nothing.
    const coming = loading ? null : ((await this.deps.history?.()?.comingNet(db, tenant, entity_id, run_id, prefix, until)) ?? null);
    const found = addHistory(booked, coming);
    return found && this.kind.side === 'credit' ? { ...found, net: found.net.negated() } : found;
  }

  // ── Preview ────────────────────────────────────────────────────────────────

  private async preview(rows: ImportStagingRow[], scope: ImportValidateScope & ImportValidationPass): Promise<Evaluation> {
    const known = scope.pass?.get(this.key) as Evaluation | undefined;
    if (known && rows.every((r) => known.plan.rows.has(r.id))) return known;
    const tenant = {
      store_id: Number(RequestContextService.getStoreId()),
      organization_id: Number(RequestContextService.getOrganizationId()),
    };
    const db = this.base();
    const entity_id = await this.deps.fiscalScope.findFiscalAccountingEntityId(tenant);
    // The page carries what was just edited; the rest comes from the staging.
    const own = new Map(rows.map((r) => [r.id, r]));
    const stored = await this.reader.tableRows(db, tenant.store_id, scope.table_id);
    const ids = new Set(stored.map((r) => r.id));
    const all = [...stored.map((r) => own.get(r.id) ?? r), ...rows.filter((r) => !ids.has(r.id))];
    const evaluation = await this.evaluate(db, tenant, entity_id, scope.table_id, all, (scope.decisions ?? {}) as Partial<Record<string, string>>, await this.reader.personOf(tenant.store_id), false);
    scope.pass?.set(this.key, evaluation);
    return evaluation;
  }

  async validateRows(rows: ImportStagingRow[], scope: ImportValidateScope & ImportValidationPass): Promise<ImportRowValidation[]> {
    const live = rows.filter((r) => r.status !== 'excluded');
    const { plan } = await this.preview(live, scope);
    return live.map((row) => {
      const outcome = plan.rows.get(row.id)!;
      return {
        row_id: row.id,
        status: outcome.action === 'error' ? 'error' : outcome.issues.length > 0 ? 'warning' : 'valid',
        action: outcome.action,
        existing_id: null,
        data: row.data,
        issues: outcome.issues,
      };
    });
  }

  /** Cards of the whole table (read-only; the staging persists them). */
  async decisionCards(scope: ImportValidateScope & ImportValidationPass): Promise<ImportTargetCard[]> {
    return (await this.preview([], scope)).plan.cards;
  }

  async tableNotices(scope: ImportValidateScope & ImportValidationPass): Promise<ImportTableNotice[]> {
    const { plan, posts, shared } = await this.preview([], scope);
    return posts && plan.total.gt(0) ? sharedBooksNotice(shared) : [];
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  loadPermissions({ organization_id }: Pick<Tenant, 'organization_id'>): Promise<string[]> {
    return sharedLoadPermissions(this.base(), this.deps.fiscalScope, this.key, organization_id);
  }

  /** The period the person accepted, committed before the table (§6.1); see the opening balances. */
  async prepareTable(
    snapshot: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id' | 'run_id' | 'public_id'>,
    decisions: Partial<Record<string, string>>,
    granted: Granted = [],
    control?: ImportPrepareControl,
  ): Promise<void> {
    const date = decisions.period;
    if (!isIsoDay(date) || isSubledgersYes(this.subledgersOf(decisions))) return;
    if (await this.deps.periods.findOpenPeriodForDate(new Date(`${date}T00:00:00Z`))) return;
    const db = this.base();
    if (!mayCreatePeriod(granted, await storesSharingBooks(db, this.deps.fiscalScope, snapshot.organization_id))) return;
    // With another card unanswered the table does not load: its period would stay open and empty.
    if (control && (await this.asksMore(db, snapshot, control.table_id.toString(), decisions, granted))) return;
    try {
      await this.deps.periods.create(monthPeriodOf(date));
    } catch (error) {
      if (!(error instanceof ConflictException) && !refusal(error)) throw error;
      this.logger.warn(`${this.key} import ${snapshot.public_id}: period not created: ${(error as Error).message}`);
    }
  }

  private async asksMore(
    db: Db,
    { store_id, organization_id, user_id }: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id'>,
    table_id: string,
    decisions: Partial<Record<string, string>>,
    granted: Granted,
  ): Promise<boolean> {
    const tenant = { store_id, organization_id };
    const entity_id = await this.deps.fiscalScope.findFiscalAccountingEntityId(tenant);
    const rows = await this.reader.tableRows(db, store_id, table_id);
    const { plan, posts } = await this.evaluate(db, tenant, entity_id, table_id, rows, decisions, { user_id, granted }, true);
    return asksSomethingElse(plan) || (posts && isIncludedPortfolioChoice(decisions[PORTFOLIO_OVERLAP_KIND]));
  }

  /** All the rows of the table in one call: one writer call, one number block. */
  async previewTree(rows: ImportStagingRow[]): Promise<readonly RowGroup[]> {
    const live = rows.filter((r) => r.status !== 'excluded' && r.status !== 'error');
    if (live.length === 0) return [];
    return [{ head_row_id: live[0].id, group_key: live[0].row_ref, row_ids: live.map((r) => r.id) }];
  }

  async applyPage(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    try {
      return await this.write(rows, ctx as ImportApplyPageCtx);
    } catch (error) {
      if (isEntryNumberConflict(error)) throw numberConflict();
      throw refusal(error) ?? (error instanceof ImportTableError ? await this.sayableTo(ctx as ImportApplyPageCtx, error) : error);
    }
  }

  /** An error with figures of the books, for whoever loads without permission to see them (PERLA-ASIENTOS 8). */
  private async sayableTo({ snapshot, options }: ImportApplyPageCtx, error: ImportTableError): Promise<ImportTableError> {
    const message = withoutBookFigures(error.message);
    if (message === error.message) return error;
    const shared = (await this.deps.fiscalScope.getFiscalScope(snapshot.organization_id)) === 'ORGANIZATION';
    return mayReadBooks(options.granted ?? [], shared, snapshot.store_id) ? error : new ImportTableError(error.code, message);
  }

  private async write(rows: ImportStagingRow[], ctx: ImportApplyPageCtx): Promise<ImportApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    const tenant = { organization_id: snapshot.organization_id, store_id: snapshot.store_id };
    const person: Person = { user_id: snapshot.user_id, granted: ctx.options.granted ?? [] };
    const decisions = ctx.options.decisions;
    const table_id = String(rows[0].table_id);
    const { id: entity_id } = await this.deps.fiscalScope.resolveAccountingEntityForFiscal({ ...tenant, tx });
    // A balance that loads meanwhile waits: it discounts what is recorded here.
    await lockOpenings(tx, tenant.organization_id, entity_id);
    const all = await this.reader.tableRows(tx, tenant.store_id, table_id);
    const { plan, cutoff, posts, in_history, history, accounts, info } = await this.evaluate(tx, tenant, entity_id, table_id, all, decisions, person, true);

    const waiting = plan.pending;
    if (waiting?.kind === 'fiscal_not_ready') throw new ImportTableError('IMPORT_FISCAL_NOT_READY', waiting.message);
    if (plan.table_errors.length > 0) throw new ImportTableError('IMPORT_ROW_INVALID', plan.table_errors.join('. '));
    // What only skips rows («no cargar las tablas contables») needs neither an answer nor a period.
    const loads = [...plan.rows.values()].some((o) => o.action !== 'skip');
    // A balance that arrived after the review: the person has not said yet whether it includes these documents.
    const subledgers = this.subledgersOf(decisions);
    if (loads && subledgers === undefined) {
      const question = await this.deps.opening?.()?.subledgersQuestion(tenant, info.run_id, this.column, (balance_day) => totalAtCutoff(plan, laterDay(cutoff.date, balance_day)));
      if (question) throw new ImportTableError('decision_required', question.message);
    }
    // «No» was the only answer because that balance brought nothing: with one that does, it would be twice.
    if (loads && posts && subledgers === SUBLEDGERS_NO) {
      const seen = subledgersSeenOf(await this.subledgersCard(tx, tenant.store_id, info.run_id), tenant.store_id);
      const now = seen && !seen.left.gt(0) ? await this.deps.opening?.()?.balanceNow(tx, tenant, info.run_id, this.column, seen.stores) : null;
      const brings = seen && now ? newlyBrought(seen, now) : null;
      if (brings) throw new ImportTableError('decision_required', balanceBrings(brings));
    }
    // What it counted on is not there: without this it would load with an entry nobody asked for.
    if (loads && posts && isIncludedPortfolioChoice(decisions[PORTFOLIO_OVERLAP_KIND]) && (!waiting || (history && waiting.kind === PORTFOLIO_OVERLAP_KIND))) {
      throw new ImportTableError('decision_required', history ? historyChanged(history) : HISTORY_NOT_POSTED);
    }
    // «Sí» counts on a balance that has them: without it they would be in no books at all.
    if (loads && !posts && !in_history) {
      const openings = (await findExistingOpenings(tx, { organization_id: tenant.organization_id, accounting_entity_id: entity_id })).filter((o) => o.status === 'posted');
      const balance = await balanceOfRun(tx, this.reader, tenant.store_id, info.run_id);
      if (openings.length === 0) throw new ImportTableError('IMPORT_ROW_INVALID', balance?.status === 'applied' ? BALANCE_ALREADY_RECORDED : BALANCE_NOT_POSTED);
      // The ones the person compared: the ones in the books, once the balance of this import is among them. When all of it
      // was already recorded it loads without an entry, and the older ones are the only ones there are.
      const settled = !balance || balance.status === 'applied' || openings.some((o) => o.kind === 'import' && o.source_id === info.run_id);
      const compared = settled ? openings : [];
      const seen = subledgersBalances(subledgers)[0];
      const now = await this.deps.opening?.()?.balanceLeft(tx, tenant, entity_id, info.run_id, this.column, compared.map((o) => o.entry_id));
      if (now && (!now.gt(0) || !now.eq(seen))) throw new ImportTableError('decision_required', balanceChanged(seen, now));
    }
    if (loads && posts && cutoff.period_id === null && !waiting) {
      throw new ImportTableError('IMPORT_ROW_INVALID', `Ningún periodo abierto cubre el ${formatDay(cutoff.date)}: créalo en Contabilidad → Periodos y vuelve a cargar`);
    }
    const failed = rows.filter((r) => plan.rows.get(r.id)?.action === 'error');
    if (failed.length > 0) {
      return failed.map((r) => {
        const why = plan.rows.get(r.id)!.issues.find((i) => i.severity === 'error')!;
        return { row_id: BigInt(r.id), status: 'error', error: { code: 'IMPORT_ROW_INVALID', field: why.field, message: why.message } };
      });
    }
    if (waiting) throw new ImportTableError('decision_required', waiting.message);

    const skipped = rows.filter((r) => plan.rows.get(r.id)?.action === 'skip').map((r): ImportApplyRowResult => ({ row_id: BigInt(r.id), status: 'skipped' }));
    const run = await tx.import_runs.findFirstOrThrow({ where: { public_id: ctx.run_public_id, store_id: tenant.store_id }, select: { id: true } });
    const currency = await this.currencyOf(tx, tenant.store_id);
    const written: { row: ImportStagingRow; document: PortfolioDocument; id: number }[] = [];
    for (const row of rows) {
      const outcome = plan.rows.get(row.id);
      if (outcome?.action !== 'create' || !outcome.document) continue;
      const { document } = outcome;
      const { id } = await this.createDocument(tx, {
        party_id: document.party_id as number,
        source_type: this.kind.source_type,
        source_id: run.id,
        ...(document.document_number ? { document_number: document.document_number } : {}),
        original_amount: document.balance.toNumber(),
        issue_date: new Date(`${document.issue_date}T00:00:00Z`),
        due_date: new Date(`${document.due_date}T00:00:00Z`),
        ...(currency ? { currency } : {}),
        ...tenant,
      });
      written.push({ row, document, id });
    }
    if (written.length === 0) return skipped;

    const entries = posts
      ? await this.deps.entries.importEntries(
          written.map(({ document, id }) => ({
            reference: `${this.kind.entry_label} ${document.document_number ?? id}`,
            entry_date: cutoff.date,
            fiscal_period_id: cutoff.period_id as number,
            description: `${this.kind.entry_label} ${document.document_number ?? ''} · ${document.party_name}`.replace(/\s+/g, ' ').slice(0, 500),
            lines: this.linesOf(document, accounts as { portfolio: number; equity: number }),
          })),
          {
            tx,
            post: true,
            entry_type: 'adjustment',
            source_type: this.kind.source_type,
            source_id: written.map((w) => w.id),
            provisional_number_prefix: provisionalPrefix(ctx.run_public_id),
          },
        )
      : [];
    this.written.set(tx, [...(this.written.get(tx) ?? []), ...entries.map((e) => e.entry_id)]);
    return [
      ...written.map(({ row, document, id }, index): ImportApplyRowResult => {
        const entry_id = entries[index]?.entry_id;
        const effect: ImportApplyRowEffect = entry_id === undefined
          ? { kind: 'accounting_entry', ref_table: this.kind.documents, ref_id: id, amount: document.balance.toFixed(2), ref_status: 'skipped_by_decision' }
          : { kind: 'accounting_entry', ref_table: 'accounting_entries', ref_id: entry_id, amount: document.balance.toFixed(2), ref_status: 'posted' };
        return {
          row_id: BigInt(row.id),
          status: 'created',
          entity_id: id,
          item_action: 'created',
          receipt: { [this.kind.receipt_key]: id, ...(entry_id === undefined ? {} : { opening_entry_id: entry_id }) },
          effects: [effect],
        };
      }),
      ...skipped,
    ];
  }

  /** The one the store sells in («Configuración general»). */
  private async currencyOf(tx: Db, store_id: number): Promise<string | null> {
    const [found] = await query<{ currency: string | null }>(
      tx,
      importScopedSql`SELECT s."settings" -> 'general' ->> 'currency' AS currency FROM "store_settings" s WHERE ${tenantSql({ store_id }, 's')}`,
    );
    return text(found?.currency);
  }

  private linesOf(document: PortfolioDocument, accounts: { portfolio: number; equity: number }): ImportedJournalLine[] {
    const amount = document.balance.toNumber();
    const { digits, dv } = partyTaxId(document.party_tax_id);
    const line = (account_id: number, side: 'debit' | 'credit'): ImportedJournalLine => ({
      account_id,
      description: document.document_number,
      debit_amount: side === 'debit' ? amount : 0,
      credit_amount: side === 'credit' ? amount : 0,
      third_party_id: document.party_id as number,
      third_party_type: this.kind.party_type,
      third_party_tax_id: digits || document.party_tax_id,
      third_party_dv: dv,
      third_party_document_type: dv ? 'NIT' : null,
      third_party_name: document.party_name.slice(0, 255) || null,
    });
    const other = this.kind.side === 'debit' ? 'credit' : 'debit';
    const own = line(accounts.portfolio, this.kind.side);
    const equity = line(accounts.equity, other);
    return this.kind.side === 'debit' ? [own, equity] : [equity, own];
  }

  /** The month held, then the final numbers: last step before the commit (§6.1). */
  async finishTable(ctx: ApplyCtx): Promise<void> {
    const { organization_id, store_id } = ctx.snapshot;
    const { id } = await this.deps.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id, tx: ctx.tx });
    const written = this.written.get(ctx.tx) ?? [];
    this.written.delete(ctx.tx);
    try {
      await holdEntryPeriods(ctx.tx, { organization_id, accounting_entity_id: id }, written);
      const events = groupedEvents(ctx.tx);
      await this.deps.entries.renumberProvisionalEntries(events.tx, id, provisionalPrefix(ctx.run_public_id));
      await events.save();
    } catch (error) {
      if (isEntryNumberConflict(error)) throw numberConflict();
      throw periodClosedMeanwhile(error, 'no entró ningún documento ni su asiento');
    }
  }

  // ── Capture ────────────────────────────────────────────────────────────────

  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  /** Only what nobody changes by itself: the overdue job moves the status and its days. */
  async captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    const found = await query<{ id: number; document_number: string | null; original_amount: unknown; issue_date: Date; due_date: Date }>(
      ctx.tx,
      importScopedSql`SELECT d."id", d."document_number", d."original_amount", d."issue_date", d."due_date"
        FROM ${this.table()} d WHERE d."id" = ANY(${ids}::int[]) AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 'd')}`,
    );
    return Object.fromEntries(
      found.map((d) => [Number(d.id), {
        document_number: d.document_number,
        original_amount: D(d.original_amount as string).toFixed(2),
        issue_date: isoDay(new Date(d.issue_date)),
        due_date: isoDay(new Date(d.due_date)),
      }]),
    );
  }

  private table(): Prisma.Sql {
    return this.kind.documents === 'accounts_receivable' ? Prisma.sql`"accounts_receivable"` : Prisma.sql`"accounts_payable"`;
  }

  // ── Undo (§6.6, §9.4) ──────────────────────────────────────────────────────

  private entryOf(item: ImportRunItem): number | null {
    return (item.receipt as Partial<ImportOpeningReceipt> | null)?.opening_entry_id ?? null;
  }

  /** Probe of later activity: never writes, never throws (§9.3). */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    try {
      const probe = await PosteriorActivityProbe.open(items, ctx);
      if (!probe) return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
      const entries = items.flatMap((item) => {
        const entity_id = this.entryOf(item);
        return entity_id === null ? [] : [{ ...item, action: 'posted' as const, entity_id }];
      });
      return mergeLaterActivity(
        probe.outOfRun(items),
        probe.windowExpired(items),
        await (this.kind.documents === 'accounts_receivable' ? probe.receivablesOpening(items) : probe.payablesOpening(items)),
        (await probe.postedEntries(entries)).filter((found) => found.reason !== 'already_reverted'),
      );
    } catch (error) {
      this.logger.warn(`${this.key} import undo ${ctx.revert_public_id}: probe failed: ${(error as Error).message}`);
      return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    }
  }

  revertPermissions(run: { id: number; store_id: number }, undoing: readonly number[], db: Db): Promise<string[]> {
    return sharedRevertPermissions(db, this.key, run, undoing);
  }

  async revertNotices(run: { id: number; store_id: number }, undoing: readonly number[], db: Db, may_read = true, going: readonly number[] = undoing): Promise<string[]> {
    const shared = await sharedRevertNotices(db, run, undoing);
    const inside = await portfolioInsideHistory(db, { store_id: run.store_id }, { run_id: run.id, items: undoing });
    return [
      ...shared,
      ...(await keptInBalance(db, run, undoing, this.column, may_read, going)),
      ...((await discountedByOpening(db, run, undoing)) ? [DISCOUNTED_NOTICE] : []),
      ...(inside.documents > 0
        ? [`Tus asientos históricos seguirán mostrando esta cartera${may_read ? ` por $${formatAmount(inside.amount)}` : ''} aunque la deshagas: se cargó sin asiento porque ellos ya la traían. Ajústala con un asiento.`]
        : []),
    ];
  }

  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<RevertOutcome[]> {
    const out: RevertOutcome[] = [];
    for (const item of items) out.push(await this.revertItem(item, ctx));
    return out;
  }

  private async revertItem(item: ImportRunItem, ctx: RevertCtx): Promise<RevertOutcome> {
    if (item.revert_status === 'reverted') return { item_id: item.id, status: 'reverted', reason: 'already_reverted' };
    const blocked = (reason: RevertBlockReason, ref?: RevertOutcome['ref']): RevertOutcome => ({
      item_id: item.id, status: 'blocked', reason, message_key: `imports.revert.blocked.${reason}`, ...(ref ? { ref } : {}),
    });
    const store = { store_id: item.store_id };
    // Locked: a payment that is being registered goes first, or finds it cancelled.
    await this.lockPayments(ctx.tx, Number(item.entity_id));
    const [document] = await query<{ status: string; paid: boolean; organization_id: number; number: number }>(
      ctx.tx,
      importScopedSql`SELECT d."status", d."paid_amount" > 0 AS paid, d."organization_id", r."number"
        FROM ${this.table()} d JOIN "import_runs" r ON r."id" = ${item.run_id} AND r."store_id" = d."store_id"
        WHERE d."id" = ${item.entity_id} AND ${tenantSql(store, 'd')} FOR UPDATE OF d`,
    );
    if (!document) return { item_id: item.id, status: 'not_applicable', reason: 'not_found' };
    if (document.paid) return blocked('payment_registered', { ref_table: this.kind.documents, ref_id: Number(item.entity_id) });
    if (document.status === 'written_off') return blocked('used_downstream', { ref_table: this.kind.documents, ref_id: Number(item.entity_id) });

    const organization_id = Number(document.organization_id);
    const entry_id = this.entryOf(item);
    let compensation: RevertOutcome['compensation'];
    if (entry_id !== null) {
      const [entry] = await query<{ accounting_entity_id: number | null }>(
        ctx.tx,
        importScopedSql`SELECT e."accounting_entity_id" FROM "accounting_entries" e WHERE e."id" = ${entry_id} AND ${tenantSql({ organization_id }, 'e')}`,
      );
      if (!entry || entry.accounting_entity_id === null) return blocked('not_found', { ref_table: 'accounting_entries', ref_id: entry_id });
      // The entry first: one that cannot be reversed leaves the document as it was.
      const done = await withEntryReversalRetry(
        (attempt) =>
          this.reversal.revert(
            {
              entry_id,
              organization_id,
              accounting_entity_id: Number(entry.accounting_entity_id),
              user_id: RequestContextService.getUserId() ?? null,
              run_number: Number(document.number),
            },
            { ...ctx, attempt },
          ),
        { delays_ms: [] },
      );
      if (done.status === 'not_applicable') return blocked('not_found', { ref_table: 'accounting_entries', ref_id: entry_id });
      if (done.status === 'blocked') return blocked(done.reason, done.ref);
      compensation = done.compensation;
      await importScopedExecuteRaw(
        ctx.tx,
        importScopedSql`UPDATE "import_run_effects" SET "compensated_by_ref_id" = ${done.compensation.ref_id}
          WHERE "run_id" = ${item.run_id} AND "item_id" = ${BigInt(item.id)} AND ${tenantSql(store)}
            AND "kind" = 'accounting_entry' AND "compensated_by_ref_id" IS NULL`,
      );
    }
    if (document.status !== 'cancelled') {
      await this.cancelDocument(ctx.tx, { store_id: item.store_id, organization_id }, Number(item.entity_id), `Reversión de importación #${Number(document.number)}`);
    }
    return { item_id: item.id, status: 'reverted', ...(compensation ? { compensation } : {}) };
  }
}

/** The customers an opening sheet names: receivables and balances in their favour. */
export const OPENING_CUSTOMERS: PartySource = {
  party_target: 'customers',
  party_document: 'document_number',
  upsert_updates_party: false,

  async storedParties(db: Db, tenant: Tenant, digits: readonly string[], names: readonly string[]): Promise<PortfolioParty[]> {
    const found = await query<{ id: number; tax_id: string | null; legal_name: string | null; name: string }>(
      db,
      importScopedSql`WITH wanted AS (SELECT unnest(${[...digits]}::text[]) AS digits), people AS (
          SELECT u."id", u."document_number" AS tax_id, u."legal_name", btrim(concat_ws(' ', u."first_name", u."last_name")) AS name FROM "users" u
          WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'u')} AND u."state"::text <> 'archived'
            AND EXISTS (SELECT 1 FROM "store_users" su WHERE su."user_id" = u."id" AND su."store_id" = ${tenant.store_id})
            AND EXISTS (SELECT 1 FROM "user_roles" ur JOIN "roles" r ON r."id" = ur."role_id" WHERE ur."user_id" = u."id" AND r."name" = 'customer'))
        SELECT p.* FROM people p
        WHERE ${storedDigitsWanted(Prisma.sql`p.tax_id`)}
          OR lower(regexp_replace(btrim(COALESCE(p."legal_name", '')), '\\s+', ' ', 'g')) = ANY(${[...names]}::text[])
          OR lower(regexp_replace(p.name, '\\s+', ' ', 'g')) = ANY(${[...names]}::text[])
        ORDER BY p."id"`,
    );
    return found.map((p) => ({ id: Number(p.id), tax_id: p.tax_id, names: [p.legal_name ?? '', p.name] }));
  },

  comingParty(data: Record<string, unknown>): Omit<PortfolioParty, 'id'> {
    return {
      tax_id: text(data.document_number),
      names: [text(data.legal_name), text(data.full_name), [text(data.first_name), text(data.last_name)].filter(Boolean).join(' ')].filter((n): n is string => !!n),
    };
  },
};

/** §5.3.4 «CxC de apertura». */
export class ReceivablesOpeningImportTarget extends OpeningPortfolioImportTarget {
  constructor(deps: PortfolioDeps, private readonly receivables: Pick<AccountsReceivableService, 'createFromEvent'>) {
    super(
      {
        key: 'receivables_opening',
        documents: 'accounts_receivable',
        party_target: OPENING_CUSTOMERS.party_target,
        party_type: 'customer',
        party_document: OPENING_CUSTOMERS.party_document,
        upsert_updates_party: OPENING_CUSTOMERS.upsert_updates_party,
        receipt_key: 'ar_id',
        source_type: 'import_opening_receivable',
        mapping_key: RECEIVABLES_KEY,
        side: 'debit',
        entry_label: 'Cartera de apertura',
        fields: RECEIVABLES_OPENING_FIELDS,
        texts: { party: { the: 'el cliente', one: 'cliente', many: 'clientes', where: 'Clientes' }, account: 'Cuentas por cobrar', movement: 'venta' },
      },
      deps,
    );
  }

  protected storedParties(db: Db, tenant: Tenant, digits: readonly string[], names: readonly string[]): Promise<PortfolioParty[]> {
    return OPENING_CUSTOMERS.storedParties(db, tenant, digits, names);
  }

  protected comingParty(data: Record<string, unknown>): Omit<PortfolioParty, 'id'> {
    return OPENING_CUSTOMERS.comingParty(data);
  }

  protected createDocument(tx: Db, { party_id, ...document }: NewPortfolioDocument): Promise<{ id: number }> {
    return this.receivables.createFromEvent({ ...document, customer_id: party_id }, tx);
  }

  /** Payments and write-offs read the receivable without locking its row. */
  protected async lockPayments(tx: Db, id: number): Promise<void> {
    await lockArPayments(tx, id);
  }

  protected async cancelDocument(tx: Db, scope: { store_id: number }, id: number, reason: string): Promise<void> {
    await importScopedExecuteRaw(
      tx,
      importScopedSql`UPDATE "accounts_receivable" SET "status" = 'cancelled', "cancelled_amount" = "balance", "balance" = 0,
          "cancelled_at" = (now() AT TIME ZONE 'UTC'), "cancellation_reason" = ${reason}, "updated_at" = (now() AT TIME ZONE 'UTC')
        WHERE "id" = ${id} AND ${tenantSql({ store_id: scope.store_id })}`,
    );
  }
}
