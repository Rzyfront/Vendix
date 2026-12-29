import { ConflictException, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { FiscalGateService } from '../../../../../common/services/fiscal-gate.service';
import { FiscalProcessReadinessService } from '../../../../../common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService, findExistingOpenings, isEntryNumberConflict, type ImportedJournalLine } from '../../../accounting/journal-entries/journal-entries.service';
import { PlanFeatureGateService } from '../../../subscriptions/services/plan-feature-gate.service';
import { WalletBalanceService } from '../../../wallet/services/wallet-balance.service';
import { holdEntryPeriods } from '../../accounting/entry-periods';
import { ImportEntryReversalAdapter, withEntryReversalRetry } from '../../accounting/import-entry-reversal.adapter';
import { historyOfPortfolio } from '../../accounting/portfolio-overlap';
import { sharedBooksNotice, sharedLoadPermissions, sharedRevertNotices, sharedRevertPermissions, storesSharingBooks } from '../../accounting/shared-books';
import { ImportTableError, type ImportApplyHandlerHooks, type ImportApplyPageCtx, type ImportApplyRowResult, type ImportPrepareControl } from '../../apply/import-apply.types';
import { importScopedExecuteRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import type { ApplyCtx, ImportJobSnapshot, ImportTargetHandler, ImportValidateScope, RevertCtx, RowGroup } from '../../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_PERMISSIONS,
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
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import { ADVANCES_KIND, IMPORT_TARGET_NOTICES, STAGING_IGNORED_TABLE_STATUSES, importDecisionKey, type ImportTargetCard, type ImportValidationPass } from '../../staging/staging.types';
import {
  AccountingTableReader,
  mayCreatePeriod,
  numberConflict,
  partyTaxId,
  periodClosedMeanwhile,
  provisionalPrefix,
  query,
  record,
  refusal,
  type ComingChartReader,
  type Db,
  type Granted,
  type Person,
  type Tenant,
} from '../accounting/accounting-table-reader';
import { CHART_DECISION_VALUES, ChartOfAccountsImportTarget } from '../accounting/chart-of-accounts.import-target';
import { JournalEntriesImportTarget } from '../accounting/journal-entries.import-target';
import {
  OPENING_EQUITY_KEY,
  OpeningBalancesImportTarget,
  asksSomethingElse,
  balanceOfRun,
  lacksOnlyPeriod,
  lockOpenings,
  mappedAccount,
  missingToPost,
} from '../accounting/opening-balances.import-target';
import { discountedByOpening } from '../accounting/opening-discount';
import { formatDay, isIsoDay, monthPeriodOf, type OpeningCutoff } from '../accounting/opening-balances.plan';
import { OPENING_CUSTOMERS, answeredRepeats, groupedEvents, portfolioCutoff, portfolioParties, type ComingHistoryReader } from '../accounting/receivables-opening.import-target';
import { advancesCards, advancesColumn, advancesWithoutEntry, advancesWithoutEntryText, includesWallets, type AdvancesBooks, type AdvancesCard } from './advances';
import { WALLETS_DECISION_KINDS, WALLETS_OPENING_FIELDS, WALLET_ACCOUNT_LABEL, flowOffMessage, planWallets, type ExistingWallet, type WalletCredit, type WalletFlowsOff, type WalletsPlan, type WalletsPlanInput } from './wallets-opening.plan';

/**
 * Opening balances in favour of customers
 * (odd/tasks/importador-universal.md §18.3, §18.6.1, PERLA-O6; unit u6-09).
 *
 * Como dueño que llega a Vendix con clientes que ya me dejaron plata, quiero
 * cargar su saldo a favor para que lo gasten aquí, sin que la caja del día
 * cambie ni les llegue un aviso; y si me equivoco, deshacerlo.
 *
 * - One credit per row in the wallet of the customer, and one posted entry on
 *   the cut-off date: DR `opening_balance.equity` / CR
 *   `wallet.debit.customer_advance`, the key the use of the wallet takes it
 *   down with. Both in one transaction; `source_id` = the row of
 *   `wallet_transactions`, never the wallet: a second load for the same
 *   customer would clash with the first one.
 * - Never `wallet.credited`: it books a top-up and moves cash. No payment, no
 *   cash movement, no message to the customer.
 * - `atomicity = 'table'`: one cut-off date and one answer about the advances
 *   per table, and that answer compares their SUM with the books: half a
 *   table would leave the account short. A row the preview rejects (a
 *   negative balance) stays out without stopping the others.
 * - The undo takes out exactly what each row put in, when what the customer
 *   has available (without what is held) covers it; else that balance is
 *   blocked whole, never in part.
 */

export const WALLET_ADVANCE_KEY = 'wallet.debit.customer_advance';
export const WALLET_OPENING_SOURCE = 'import_opening_wallet';
/** `reference_type` of what the importer writes in the ledger of a wallet. */
export const WALLET_REFERENCE = 'import_opening';

const KEY = 'wallets_opening' as const;
const ENTRY_LABEL = 'Saldo a favor de apertura';
/** The books it counted on are not there: their sheet failed, or somebody undid them. */
const ADVANCES_NOT_POSTED =
  'Dijiste que tu contabilidad ya incluye estos saldos a favor, pero ningún balance ni asiento publicado los trae en esa cuenta. No los cargamos para no dejarlos sin contabilizar: carga primero el balance o los asientos, o responde que no los incluye, y vuelve a cargar esta tabla';
const ADVANCES_CHANGED =
  'La cuenta de anticipos de clientes cambió en tu contabilidad después de que revisaste la importación. Responde otra vez si ya incluye estos saldos a favor y vuelve a cargar esta tabla';
const ADVANCES_TAKEN =
  'Los saldos a favor que otras importaciones cargaron sin asiento cambiaron después de que revisaste esta: cuentan con el mismo saldo de tu contabilidad. Responde otra vez si ya incluye estos saldos a favor y vuelve a cargar esta tabla';
const DISCOUNTED_NOTICE =
  'Tus saldos iniciales se cargaron descontando estos saldos a favor: si los deshaces, contabilidad quedará con menos de lo que trae tu balance. Ajústalo con un asiento o reemplaza los saldos iniciales.';

/** What the undo needs of each balance. */
interface WalletOpeningReceipt {
  wallet_id: number;
  /** Account of the advances when it loaded: the balances without entry are looked for by it. */
  account_code: string;
  /** Absent: it loaded without entry. */
  opening_entry_id?: number;
}

export interface WalletsOpeningDeps {
  prisma: StorePrismaService;
  entries: Pick<JournalEntriesService, 'importEntries' | 'renumberProvisionalEntries'>;
  periods: Pick<FiscalPeriodsService, 'create' | 'findOpenPeriodForDate'>;
  fiscalScope: Pick<FiscalScopeService, 'findFiscalAccountingEntityId' | 'resolveAccountingEntityForFiscal' | 'getFiscalScope'>;
  mappings: Pick<AccountMappingService, 'configuredMapping' | 'decideManyInPlan'>;
  readiness: Pick<FiscalProcessReadinessService, 'isProcessReady'>;
  balances: Pick<WalletBalanceService, 'creditInTransaction' | 'debitInTransaction'>;
  /** What of accounting this store has switched off: using the balances may book nothing. */
  flowsOff: (tenant: Tenant) => Promise<WalletFlowsOff>;
  /** Read when they are needed: another module may register them later. */
  chart?: () => ComingChartReader | null;
  history?: () => ComingHistoryReader | null;
  opening?: () => Pick<OpeningBalancesImportTarget, 'comingOpening'> | null;
  reversal?: ImportEntryReversalAdapter;
}

type Decisions = Partial<Record<string, string>>;
type Account = { code: string; name: string };

interface Evaluation {
  plan: WalletsPlan;
  cutoff: OpeningCutoff;
  posts: boolean;
  /** Answer about the advances, of the account of today. */
  answer: string | undefined;
  shared: number | null;
  advance: Account | null;
  accounts: { advance: number | null; equity: number | null };
  run_id: number;
}

/** Wallet of a loaded balance, as the undo reads it. */
interface LoadedBalance {
  transaction_id: number;
  wallet_id: number;
  customer_id: number;
  amount: Prisma.Decimal;
  available: Prisma.Decimal;
  is_active: boolean;
  organization_id: number;
}

const D = (value: unknown): Prisma.Decimal => new Prisma.Decimal((value as Prisma.Decimal.Value | null | undefined) ?? 0);
/** Who shares the account of the advances: the store, or the organization when it keeps one set of books. */
const booksTenant = (tenant: Tenant, shared: number | null): { store_id: number } | { organization_id: number } =>
  shared === null ? { store_id: tenant.store_id } : { organization_id: tenant.organization_id };
const receiptOf = (item: ImportRunItem): Partial<WalletOpeningReceipt> => (item.receipt as unknown as Partial<WalletOpeningReceipt> | null) ?? {};

export class WalletsOpeningImportTarget implements ImportTargetHandler, ImportApplyHandlerHooks {
  private readonly logger = new Logger(WalletsOpeningImportTarget.name);
  private readonly reader: AccountingTableReader;
  private readonly reversal: ImportEntryReversalAdapter;
  /** Entries each transaction wrote: {@link finishTable} holds their month. */
  private readonly written = new WeakMap<object, number[]>();

  readonly key = KEY;
  readonly movements: readonly MovementKind[] = ['opening_balance'];
  readonly fields = WALLETS_OPENING_FIELDS;
  readonly relations: readonly RelationSpec[] = [];
  /** After the balance and the entries: what they leave in the account is what the card asks about. */
  readonly dependsOn = ['chart_of_accounts', 'opening_balances', 'journal_entries', 'customers'] as const;
  readonly matchKeys = [] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS[KEY].load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS[KEY].revert as readonly string[];
  readonly atomicity = 'table' as const;
  readonly undo = 'exact' as const;
  readonly decisionKinds = WALLETS_DECISION_KINDS;

  constructor(private readonly deps: WalletsOpeningDeps) {
    this.reader = new AccountingTableReader(deps.prisma, KEY, deps.chart ?? (() => null));
    this.reversal = deps.reversal ?? new ImportEntryReversalAdapter();
  }

  /** D13: accounting is always high impact. */
  impact(): 'high' {
    return 'high';
  }

  /** «Datos del documento» gives the cut-off date. */
  headerCoveredFields(): readonly string[] {
    return ['cutoff_date'];
  }

  private base(): Db {
    return this.deps.prisma.withoutScope() as unknown as Db;
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  private async walletsOf(db: Db, tenant: Tenant, customers: readonly number[], run_id: number): Promise<ExistingWallet[]> {
    if (customers.length === 0) return [];
    const found = await query<{ customer_id: number; balance: unknown; is_active: boolean; opened: unknown; run_number: number | null }>(
      db,
      importScopedSql`SELECT w."customer_id", w."balance"::text AS balance, w."is_active", o.opened, o.run_number
        FROM "wallets" w LEFT JOIN LATERAL (
          SELECT SUM(t."amount")::text AS opened, MAX(r."number") AS run_number FROM "wallet_transactions" t
            JOIN "import_run_items" i ON i."entity" = ${KEY} AND i."entity_id" = t."id" AND i."store_id" = w."store_id" AND i."revert_status" <> 'reverted'
            JOIN "import_runs" r ON r."id" = i."run_id"
          WHERE t."wallet_id" = w."id" AND t."reference_type" = ${WALLET_REFERENCE} AND t."type"::text = 'credit' AND i."run_id" <> ${run_id}) o ON true
        WHERE ${tenantSql({ store_id: tenant.store_id }, 'w')} AND w."customer_id" = ANY(${[...new Set(customers)]}::int[])`,
    );
    return found.map((w) => ({
      customer_id: Number(w.customer_id),
      balance: D(w.balance),
      is_active: w.is_active,
      opened: w.opened === null ? null : { amount: D(w.opened), run_number: Number(w.run_number) },
    }));
  }

  private async evaluate(db: Db, tenant: Tenant, entity_id: number | null, table_id: string, rows: ImportStagingRow[], decisions: Decisions, person: Person, loading: boolean, ahead?: ReadonlyMap<string, Prisma.Decimal>): Promise<Evaluation> {
    const info = await this.reader.tableInfo(db, tenant, table_id);
    const accounts = await this.reader.planAccounts(db, tenant.organization_id, entity_id);
    if (!loading) await this.reader.addComingAccounts(db, tenant, entity_id, info, accounts);
    const shared = await storesSharingBooks(db, this.deps.fiscalScope, tenant.organization_id);
    const cutoff = await portfolioCutoff(db, this.reader, tenant, entity_id, info, decisions.period ?? null, mayCreatePeriod(person.granted, shared));
    const own = await mappedAccount(this.deps.mappings, tenant, entity_id, WALLET_ADVANCE_KEY, accounts);
    const equity = await mappedAccount(this.deps.mappings, tenant, entity_id, OPENING_EQUITY_KEY, accounts);
    const answer = own.account ? decisions[importDecisionKey(ADVANCES_KIND, advancesColumn(own.account.code))] : undefined;
    const posts = !includesWallets(answer);
    const parties = await portfolioParties(db, OPENING_CUSTOMERS, tenant, info.run_id, rows, loading);
    const not_ready = await missingToPost(this.deps.readiness, tenant, cutoff, info, loading);
    const input: WalletsPlanInput = {
      rows,
      parties,
      wallets: await this.walletsOf(db, tenant, parties.flatMap((p) => p.id ?? []), info.run_id),
      ahead,
      decisions,
      cutoff,
      accounting_excluded: info.chart_tables.length > 0 && info.puc_seed === CHART_DECISION_VALUES.puc_seed.exclude,
      posts,
      not_ready: posts ? not_ready : [],
      without_chart: not_ready.some((m) => m.code === 'CHART_OF_ACCOUNTS'),
      broken_accounts: [
        ...(own.account ? [] : [{ label: WALLET_ACCOUNT_LABEL, configured_code: own.configured_code }]),
        ...(equity.account ? [] : [{ label: 'Apertura: patrimonio', configured_code: equity.configured_code }]),
      ],
      kept_out: loading ? await this.reader.leftOutRows(db, tenant.store_id, table_id) : undefined,
      answered_repeats: loading ? await answeredRepeats(db, tenant.store_id, info.run_id, table_id) : undefined,
    };
    let plan = planWallets(input);
    // The period it lacks is one nobody created because another card asks again: that card is the reason.
    if (loading && asksSomethingElse(plan) && lacksOnlyPeriod(input.not_ready)) plan = planWallets({ ...input, not_ready: [] });
    const idOf = (account: Account | null) => (account ? accounts.get(account.code)?.id ?? null : null);
    return { plan, cutoff, posts, answer, shared, advance: own.account, accounts: { advance: idOf(own.account), equity: idOf(equity.account) }, run_id: info.run_id };
  }

  /**
   * What the balance and the historical entries leave in the account of the
   * advances up to the cut-off: the ones in the books and, in the preview, the
   * ones of this same import. `null` = neither: there is nothing to ask.
   */
  private async booksOf(db: Db, tenant: Tenant, entity_id: number | null, run_id: number, code: string, until: string, loading: boolean): Promise<AdvancesBooks | null> {
    // At the load they already went first: a sheet that failed brings nothing.
    const balance = loading ? null : await balanceOfRun(db, this.reader, tenant.store_id, run_id);
    const comes = !!balance && balance.status !== 'applied';
    const coming = comes ? (await this.deps.opening?.()?.comingOpening(db, tenant, entity_id, run_id)) ?? null : null;
    const replaced = comes ? Number(/^replace:(\d+)/.exec(balance.answers.opening_exists ?? '')?.[1] ?? 0) : 0;
    const live = entity_id === null
      ? []
      : (await findExistingOpenings(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id })).filter((o) => o.status === 'posted' && o.entry_id !== replaced);
    let net = D(0);
    if (live.length > 0) {
      const [found] = await query<{ net: unknown }>(
        db,
        importScopedSql`SELECT SUM(l."credit_amount" - l."debit_amount")::text AS net FROM "accounting_entries" e
          JOIN "accounting_entry_lines" l ON l."entry_id" = e."id" JOIN "chart_of_accounts" c ON c."id" = l."account_id"
          WHERE ${tenantSql({ organization_id: tenant.organization_id }, 'e')} AND e."id" = ANY(${live.map((o) => o.entry_id)}::int[]) AND c."code" = ${code}`,
      );
      net = net.plus(D(found?.net));
    }
    for (const line of coming?.lines ?? []) if (line.account_code === code) net = net.plus(line.credit).minus(line.debit);
    // The account of the key (a leaf), not its 4 digits: 2805 also has advances that are not of these customers.
    const booked = entity_id === null ? null : await historyOfPortfolio(db, { organization_id: tenant.organization_id, accounting_entity_id: entity_id }, code, until);
    const brought = loading ? null : (await this.deps.history?.()?.comingNet(db, tenant, entity_id, run_id, code, until)) ?? null;
    for (const history of [booked, brought]) if (history) net = net.minus(history.net);
    // A balance of this import that cannot be read yet says nothing: it blocks
    // the import, and once it is corrected its card is asked with its figures.
    if (live.length === 0 && !coming && !booked && !brought) return null;
    return { net, opening_dates: [...new Set([...live.map((o) => o.entry_date), ...(coming ? [coming.date] : [])])].sort(), history: !!booked || !!brought };
  }

  /**
   * «¿Tu balance ya incluye los anticipos de clientes?» (PERLA-O6 c): one card
   * per account for the whole import, adding all its sheets. The staging keeps
   * them without a table, like D17.
   */
  async advancesCards(tenant: Tenant, run_id: number): Promise<AdvancesCard[]> {
    const db = this.base();
    const sheets = await this.sheetsOf(db, tenant, run_id);
    if (sheets.length === 0) return [];
    const entity_id = await this.deps.fiscalScope.findFiscalAccountingEntityId(tenant);
    const person = await this.reader.personOf(tenant.store_id);
    let amount = D(0);
    let cutoff = '';
    let account: Account | null = null;
    let shared: number | null = null;
    for await (const found of this.inOrder(db, tenant, entity_id, run_id, sheets, person, new Map())) {
      ({ advance: account, shared } = found);
      amount = amount.plus(found.plan.total);
      if (found.cutoff.date > cutoff) cutoff = found.cutoff.date;
    }
    if (!account || amount.isZero()) return [];
    const { code } = account;
    const books = await this.booksOf(db, tenant, entity_id, run_id, code, cutoff, false);
    if (!books) return [];
    const already = await advancesWithoutEntry(db, booksTenant(tenant, shared), { account_codes: [code] });
    const elsewhere = await advancesWithoutEntry(db, booksTenant(tenant, shared), { account_codes: [code], not_run_id: run_id });
    return advancesCards([{ source: 'wallets', account, amount, already: already.amount, elsewhere: elsewhere.amount }], new Map([[code, books]]), cutoff);
  }

  /** Sheets of balances of the import that still have to load, in the order they do. */
  private async sheetsOf(db: Db, tenant: Tenant, run_id: number): Promise<string[]> {
    const found = await query<{ id: string }>(
      db,
      importScopedSql`SELECT t."id"::text AS id FROM "import_tables" t
        WHERE t."run_id" = ${run_id} AND ${tenantSql({ store_id: tenant.store_id }, 't')} AND t."target_key" = ${KEY}
          AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'applied']}::text[]) AND (t."decided_by" -> 'replaced_by') IS NULL
        ORDER BY t."id"`,
    );
    return found.map((t) => t.id);
  }

  /** Those sheets as they would load now, each one over what the ones before it add; `ahead` gathers it. */
  private async *inOrder(db: Db, tenant: Tenant, entity_id: number | null, run_id: number, sheets: readonly string[], person: Person, ahead: Map<string, Prisma.Decimal>): AsyncGenerator<Evaluation> {
    for (const id of sheets) {
      const rows = await this.reader.tableRows(db, tenant.store_id, id);
      const found = await this.evaluate(db, tenant, entity_id, id, rows, await this.reader.answersOf(db, tenant.store_id, run_id, id), person, false, ahead);
      for (const [customer, amount] of found.plan.added) ahead.set(customer, (ahead.get(customer) ?? D(0)).plus(amount));
      yield found;
    }
  }

  /** What the sheets of this import before `table_id` add to each customer. */
  private async aheadOf(db: Db, tenant: Tenant, entity_id: number | null, table_id: string, person: Person): Promise<Map<string, Prisma.Decimal>> {
    const { run_id } = await this.reader.tableInfo(db, tenant, table_id);
    const before = (await this.sheetsOf(db, tenant, run_id)).filter((id) => BigInt(id) < BigInt(table_id));
    const ahead = new Map<string, Prisma.Decimal>();
    const sheets = this.inOrder(db, tenant, entity_id, run_id, before, person, ahead);
    while (!(await sheets.next()).done);
    return ahead;
  }

  // ── Preview ────────────────────────────────────────────────────────────────

  private async preview(rows: ImportStagingRow[], scope: ImportValidateScope & ImportValidationPass): Promise<Evaluation> {
    const known = scope.pass?.get(KEY) as Evaluation | undefined;
    if (known && rows.every((r) => known.plan.rows.has(r.id))) return known;
    const tenant = { store_id: Number(RequestContextService.getStoreId()), organization_id: Number(RequestContextService.getOrganizationId()) };
    const db = this.base();
    const entity_id = await this.deps.fiscalScope.findFiscalAccountingEntityId(tenant);
    // The page carries what was just edited; the rest comes from the staging.
    const own = new Map(rows.map((r) => [r.id, r]));
    const stored = await this.reader.tableRows(db, tenant.store_id, scope.table_id);
    const ids = new Set(stored.map((r) => r.id));
    const all = [...stored.map((r) => own.get(r.id) ?? r), ...rows.filter((r) => !ids.has(r.id))];
    const person = await this.reader.personOf(tenant.store_id);
    const ahead = await this.aheadOf(db, tenant, entity_id, scope.table_id, person);
    const evaluation = await this.evaluate(db, tenant, entity_id, scope.table_id, all, (scope.decisions ?? {}) as Decisions, person, false, ahead);
    scope.pass?.set(KEY, evaluation);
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
    if (plan.total.isZero()) return [];
    const tenant = { store_id: Number(RequestContextService.getStoreId()), organization_id: Number(RequestContextService.getOrganizationId()) };
    const message = flowOffMessage(await this.deps.flowsOff(tenant));
    return [...(posts ? sharedBooksNotice(shared) : []), ...(message ? [{ key: IMPORT_TARGET_NOTICES.walletFlowOff, params: { message } }] : [])];
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  loadPermissions({ organization_id }: Pick<Tenant, 'organization_id'>): Promise<string[]> {
    return sharedLoadPermissions(this.base(), this.deps.fiscalScope, KEY, organization_id);
  }

  /** The period the person accepted, committed before the table (§6.1); see the opening balances. */
  async prepareTable(
    snapshot: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id' | 'run_id' | 'public_id'>,
    decisions: Decisions,
    granted: Granted = [],
    control?: ImportPrepareControl,
  ): Promise<void> {
    const date = decisions.period;
    if (!isIsoDay(date) || (await this.deps.periods.findOpenPeriodForDate(new Date(`${date}T00:00:00Z`)))) return;
    const db = this.base();
    if (!mayCreatePeriod(granted, await storesSharingBooks(db, this.deps.fiscalScope, snapshot.organization_id))) return;
    // Without entries, or with another card unanswered, its period would stay open and empty.
    if (control) {
      const tenant = { store_id: snapshot.store_id, organization_id: snapshot.organization_id };
      const entity_id = await this.deps.fiscalScope.findFiscalAccountingEntityId(tenant);
      const table_id = control.table_id.toString();
      const rows = await this.reader.tableRows(db, tenant.store_id, table_id);
      const { plan, posts } = await this.evaluate(db, tenant, entity_id, table_id, rows, decisions, { user_id: snapshot.user_id, granted }, true);
      if (!posts || asksSomethingElse(plan)) return;
    }
    try {
      await this.deps.periods.create(monthPeriodOf(date));
    } catch (error) {
      if (!(error instanceof ConflictException) && !refusal(error)) throw error;
      this.logger.warn(`${KEY} import ${snapshot.public_id}: period not created: ${(error as Error).message}`);
    }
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
      throw refusal(error) ?? error;
    }
  }

  private async write(rows: ImportStagingRow[], ctx: ImportApplyPageCtx): Promise<ImportApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    const tenant = { organization_id: snapshot.organization_id, store_id: snapshot.store_id };
    const person: Person = { user_id: snapshot.user_id, granted: ctx.options.granted ?? [] };
    const table_id = String(rows[0].table_id);
    const { id: entity_id } = await this.deps.fiscalScope.resolveAccountingEntityForFiscal({ ...tenant, tx });
    // A balance that loads meanwhile waits: it discounts what is recorded here.
    await lockOpenings(tx, tenant.organization_id, entity_id);
    const loadable = new Set(rows.map((r) => r.id));
    // A row the preview rejected stays out; it does not stop the others.
    const all = (await this.reader.tableRows(tx, tenant.store_id, table_id)).filter((r) => loadable.has(r.id));
    const found = await this.evaluate(tx, tenant, entity_id, table_id, all, ctx.options.decisions, person, true);
    const { plan, cutoff, posts, accounts, advance } = found;

    const waiting = plan.pending;
    if (waiting?.kind === 'fiscal_not_ready') throw new ImportTableError('IMPORT_FISCAL_NOT_READY', waiting.message);
    if (plan.table_errors.length > 0) throw new ImportTableError('IMPORT_ROW_INVALID', plan.table_errors.join('. '));
    const failed = rows.filter((r) => plan.rows.get(r.id)?.action === 'error');
    if (failed.length > 0) {
      return failed.map((r) => {
        const why = plan.rows.get(r.id)!.issues.find((i) => i.severity === 'error')!;
        return { row_id: BigInt(r.id), status: 'error', error: { code: 'IMPORT_ROW_INVALID', field: why.field, message: why.message } };
      });
    }
    if (waiting) throw new ImportTableError('decision_required', waiting.message);
    const loads = rows.flatMap((row) => {
      const outcome = plan.rows.get(row.id);
      return outcome?.action === 'create' && outcome.credit ? [{ row, credit: outcome.credit }] : [];
    });
    const skipped = rows.filter((r) => plan.rows.get(r.id)?.action === 'skip').map((r): ImportApplyRowResult => ({ row_id: BigInt(r.id), status: 'skipped' }));
    if (loads.length === 0) return skipped;
    await this.assertAdvances(tx, tenant, entity_id, found);
    if (posts && cutoff.period_id === null) {
      throw new ImportTableError('IMPORT_ROW_INVALID', `Ningún periodo abierto cubre el ${formatDay(cutoff.date)}: créalo en Contabilidad → Periodos y vuelve a cargar`);
    }

    const run = await tx.import_runs.findFirstOrThrow({ where: { public_id: ctx.run_public_id, store_id: tenant.store_id }, select: { id: true, number: true } });
    const wallets = await this.openWallets(tx, tenant, loads.map((l) => l.credit.customer_id as number));
    const written: { row: ImportStagingRow; credit: WalletCredit; wallet_id: number; id: number }[] = [];
    for (const { row, credit } of loads) {
      const wallet_id = wallets.get(credit.customer_id as number) as number;
      // Only the balance and its ledger: no event, so no cash, no payment and no message.
      const { transaction } = await this.deps.balances.creditInTransaction(tx, wallet_id, credit.amount.toNumber(), {
        reference_type: WALLET_REFERENCE,
        // The import that gave it; the debit of its undo points at this row instead.
        reference_id: run.id,
        description: `${ENTRY_LABEL} · Importación #${run.number}`,
        created_by: snapshot.user_id,
      });
      written.push({ row, credit, wallet_id, id: transaction.id });
    }

    const entries = posts
      ? await this.deps.entries.importEntries(
          written.map(({ credit, id }) => ({
            reference: `${ENTRY_LABEL} ${id}`,
            entry_date: cutoff.date,
            fiscal_period_id: cutoff.period_id as number,
            description: `${ENTRY_LABEL} · ${credit.customer_name}`.slice(0, 500),
            lines: this.linesOf(credit, accounts as { advance: number; equity: number }),
          })),
          {
            tx,
            post: true,
            entry_type: 'adjustment',
            source_type: WALLET_OPENING_SOURCE,
            source_id: written.map((w) => w.id),
            provisional_number_prefix: provisionalPrefix(ctx.run_public_id),
          },
        )
      : [];
    this.written.set(tx, [...(this.written.get(tx) ?? []), ...entries.map((e) => e.entry_id)]);
    return [
      ...written.map(({ row, credit, wallet_id, id }, index): ImportApplyRowResult => {
        const entry_id = entries[index]?.entry_id;
        const receipt: WalletOpeningReceipt = { wallet_id, account_code: (advance as Account).code, ...(entry_id === undefined ? {} : { opening_entry_id: entry_id }) };
        const amount = credit.amount.toFixed(2);
        return {
          row_id: BigInt(row.id),
          status: 'created',
          // The row of the ledger: two balances of one customer are two records.
          entity_id: id,
          item_action: 'created',
          receipt: receipt as unknown as ImportApplyRowResult['receipt'],
          effects: [
            entry_id === undefined
              ? { kind: 'accounting_entry', ref_table: 'wallet_transactions', ref_id: id, amount, ref_status: 'skipped_by_decision' }
              : { kind: 'accounting_entry', ref_table: 'accounting_entries', ref_id: entry_id, amount, ref_status: 'posted' },
          ],
        };
      }),
      ...skipped,
    ];
  }

  /**
   * The answer about the advances still speaks of the books of now: a balance
   * that failed, or that somebody loaded or undid after the review, would
   * leave these balances in no books, or twice. And what other imports loaded
   * without entry takes its share of that account without moving it: two
   * reviewed at once would both count on the same money.
   */
  private async assertAdvances(tx: Db, tenant: Tenant, entity_id: number, { answer, advance, run_id, cutoff, shared }: Evaluation): Promise<void> {
    const { code } = advance as Account;
    const [card] = await query<{ suggested: unknown }>(
      tx,
      importScopedSql`SELECT d."suggested" FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND ${tenantSql({ store_id: tenant.store_id }, 'd')} AND d."table_id" IS NULL AND d."kind" = ${ADVANCES_KIND}
          AND d."status" = 'resolved' AND d."suggested" ->> 'column' = ${advancesColumn(code)}
        ORDER BY d."id" DESC LIMIT 1`,
    );
    const seen = record(record(card?.suggested).details);
    const until = isIsoDay(seen.cutoff_date) ? seen.cutoff_date : cutoff.date;
    const books = await this.booksOf(tx, tenant, entity_id, run_id, code, until, true);
    if (includesWallets(answer)) {
      if (!books || books.net.lte(0)) throw new ImportTableError('decision_required', ADVANCES_NOT_POSTED);
      if (!books.net.eq(D(seen.balance))) throw new ImportTableError('decision_required', ADVANCES_CHANGED);
      const elsewhere = await advancesWithoutEntry(tx, booksTenant(tenant, shared), { account_codes: [code], not_run_id: run_id });
      if (!elsewhere.amount.eq(D(seen.loaded_elsewhere))) throw new ImportTableError('decision_required', ADVANCES_TAKEN);
      return;
    }
    // They post their entries: only books that have MORE than what the person saw may bring them now.
    if (books?.net.gt(answer === undefined ? 0 : D(seen.balance))) throw new ImportTableError('decision_required', ADVANCES_CHANGED);
  }

  /** The wallet of each customer in the store; the ones without it get theirs, empty, as when somebody opens their profile. */
  private async openWallets(tx: Db, tenant: Tenant, customers: readonly number[]): Promise<Map<number, number>> {
    const customer_ids = [...new Set(customers)];
    await tx.wallets.createMany({ data: customer_ids.map((customer_id) => ({ ...tenant, customer_id })), skipDuplicates: true });
    const found = await tx.wallets.findMany({ where: { store_id: tenant.store_id, customer_id: { in: customer_ids } }, select: { id: true, customer_id: true } });
    return new Map(found.map((w) => [w.customer_id, w.id]));
  }

  private linesOf(credit: WalletCredit, accounts: { advance: number; equity: number }): ImportedJournalLine[] {
    const amount = credit.amount.toNumber();
    const { digits, dv } = partyTaxId(credit.customer_tax_id);
    const line = (account_id: number, side: 'debit' | 'credit'): ImportedJournalLine => ({
      account_id,
      description: ENTRY_LABEL,
      debit_amount: side === 'debit' ? amount : 0,
      credit_amount: side === 'credit' ? amount : 0,
      third_party_id: credit.customer_id as number,
      third_party_type: 'customer',
      third_party_tax_id: digits || credit.customer_tax_id,
      third_party_dv: dv,
      third_party_document_type: dv ? 'NIT' : null,
      third_party_name: credit.customer_name.slice(0, 255) || null,
    });
    return [line(accounts.equity, 'debit'), line(accounts.advance, 'credit')];
  }

  /** The month held, then the final numbers: last step before the commit (§6.1). */
  async finishTable(ctx: ApplyCtx): Promise<void> {
    const { organization_id, store_id } = ctx.snapshot;
    const written = this.written.get(ctx.tx) ?? [];
    this.written.delete(ctx.tx);
    if (written.length === 0) return;
    const { id } = await this.deps.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id, tx: ctx.tx });
    try {
      await holdEntryPeriods(ctx.tx, { organization_id, accounting_entity_id: id }, written);
      const events = groupedEvents(ctx.tx);
      await this.deps.entries.renumberProvisionalEntries(events.tx, id, provisionalPrefix(ctx.run_public_id));
      await events.save();
    } catch (error) {
      if (isEntryNumberConflict(error)) throw numberConflict();
      throw periodClosedMeanwhile(error, 'no entró ningún saldo ni su asiento');
    }
  }

  // ── Capture ────────────────────────────────────────────────────────────────

  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  async captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    const found = await query<{ id: number; customer_id: number; amount: string }>(
      ctx.tx,
      importScopedSql`SELECT t."id", w."customer_id", t."amount"::text AS amount FROM "wallet_transactions" t JOIN "wallets" w ON w."id" = t."wallet_id"
        WHERE t."id" = ANY(${ids}::int[]) AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 'w')}`,
    );
    return Object.fromEntries(found.map((t) => [Number(t.id), { customer_id: Number(t.customer_id), amount: D(t.amount).toFixed(2) }]));
  }

  // ── Undo (PERLA-O6 d) ──────────────────────────────────────────────────────

  private async loadedOf(db: Db, items: readonly ImportRunItem[], { lock = false } = {}): Promise<Map<number, LoadedBalance>> {
    const ids = items.flatMap((i) => (i.entity_id === null ? [] : [Number(i.entity_id)]));
    if (ids.length === 0) return new Map();
    const found = await query<{ transaction_id: number; wallet_id: number; customer_id: number; amount: string; available: string; is_active: boolean; organization_id: number }>(
      db,
      importScopedSql`SELECT t."id" AS transaction_id, w."id" AS wallet_id, w."customer_id", t."amount"::text AS amount,
          (w."balance" - w."held_balance")::text AS available, w."is_active", w."organization_id"
        FROM "wallet_transactions" t JOIN "wallets" w ON w."id" = t."wallet_id"
        WHERE t."id" = ANY(${ids}::int[]) AND t."reference_type" = ${WALLET_REFERENCE} AND t."type"::text = 'credit'
          AND ${tenantSql({ store_id: items[0].store_id }, 'w')} ORDER BY w."id" ${lock ? Prisma.sql`FOR UPDATE OF w` : Prisma.empty}`,
    );
    return new Map(found.map((t) => [Number(t.transaction_id), {
      transaction_id: Number(t.transaction_id),
      wallet_id: Number(t.wallet_id),
      customer_id: Number(t.customer_id),
      amount: D(t.amount),
      available: D(t.available),
      is_active: t.is_active,
      organization_id: Number(t.organization_id),
    }]));
  }

  /**
   * Balances whose customer no longer has them available: all the ones of a
   * wallet together, so a file with two of the same customer does not undo one
   * and leave the other. Only a sale paid after this check can split them, and
   * then each one goes or stays whole, with its entry.
   */
  private async spent(db: Db, items: readonly ImportRunItem[]): Promise<LaterActivity[]> {
    const pending = items.filter((i) => i.revert_status !== 'reverted');
    const loaded = await this.loadedOf(db, pending);
    const wanted = new Map<number, Prisma.Decimal>();
    for (const { wallet_id, amount } of loaded.values()) wanted.set(wallet_id, (wanted.get(wallet_id) ?? D(0)).plus(amount));
    return pending.flatMap((item): LaterActivity[] => {
      const own = loaded.get(Number(item.entity_id));
      if (!own) return [{ item_id: item.id, reason: 'not_found' }];
      const ref = { ref_table: 'wallets', ref_id: own.wallet_id };
      if (!own.is_active) return [{ item_id: item.id, reason: 'changed_after_import', ref }];
      return own.available.lt(wanted.get(own.wallet_id)!) ? [{ item_id: item.id, reason: 'used_downstream', ref }] : [];
    });
  }

  /** Probe of later activity: never writes, never throws (§9.3). */
  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    try {
      const probe = await PosteriorActivityProbe.open(items, ctx);
      if (!probe) return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
      const entries = items.flatMap((item) => {
        const entity_id = receiptOf(item).opening_entry_id;
        return entity_id === undefined ? [] : [{ ...item, action: 'posted' as const, entity_id }];
      });
      return mergeLaterActivity(
        probe.outOfRun(items),
        probe.windowExpired(items),
        await this.spent(ctx.tx, items),
        (await probe.postedEntries(entries)).filter((found) => found.reason !== 'already_reverted'),
      );
    } catch (error) {
      this.logger.warn(`${KEY} import undo ${ctx.revert_public_id}: probe failed: ${(error as Error).message}`);
      return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    }
  }

  /** The probe goes by pages: the balances of one customer may be in two. */
  scopeActivity(items: readonly ImportRunItem[], { tx }: Pick<RevertCtx, 'tx'>): Promise<LaterActivity[]> {
    return items.length === 0 ? Promise.resolve([]) : this.spent(tx, items);
  }

  /** Each balance uses its customer: one that stays keeps them too. */
  async revertReferences(items: ImportRunItem[], { tx }: Pick<RevertCtx, 'tx'>): Promise<{ item_id: number; entity: string; entity_id: number }[]> {
    const loaded = await this.loadedOf(tx, items);
    return items.map((item) => ({ item_id: item.id, entity: 'customers', entity_id: loaded.get(Number(item.entity_id))?.customer_id ?? 0 }));
  }

  revertPermissions(run: { id: number; store_id: number }, undoing: readonly number[], db: Db): Promise<string[]> {
    return sharedRevertPermissions(db, KEY, run, undoing);
  }

  async revertNotices(run: { id: number; store_id: number }, undoing: readonly number[], db: Db, may_read = true, going: readonly number[] = undoing): Promise<string[]> {
    // With the balance in this same import, its own warning already names them (§9.5).
    const [balance] = await query<{ id: string }>(
      db,
      importScopedSql`SELECT i."id"::text AS id FROM "import_run_items" i
        WHERE i."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'i')} AND i."entity" = 'opening_balances' AND i."revert_status" <> 'reverted' LIMIT 1`,
    );
    // The entries that brought them go in this same undo: nothing stays in the books.
    const gone = !balance && (await this.entriesGoToo(db, run, undoing, going));
    const without = balance || gone ? { count: 0, amount: D(0) } : await advancesWithoutEntry(db, { store_id: run.store_id }, { run_id: run.id, items: undoing });
    return [
      ...(await sharedRevertNotices(db, run, undoing)),
      ...((await discountedByOpening(db, run, undoing)) ? [DISCOUNTED_NOTICE] : []),
      ...(without.count > 0
        ? [`${advancesWithoutEntryText(without, may_read)} porque tu contabilidad ya ${without.count === 1 ? 'lo' : 'los'} traía: si ${without.count === 1 ? 'lo' : 'los'} deshaces, contabilidad seguirá mostrando ese anticipo. Ajústalo con un asiento o deshaz también el balance o los asientos que lo traen.`]
        : []),
    ];
  }

  /** Whether historical entries of this import that move the account of these balances are undone with them. */
  private async entriesGoToo(db: Db, run: { id: number; store_id: number }, undoing: readonly number[], going: readonly number[]): Promise<boolean> {
    if (going.length <= undoing.length) return false;
    const [found] = await query<{ gone: boolean }>(
      db,
      importScopedSql`SELECT EXISTS (SELECT 1 FROM "import_run_items" i
          JOIN "accounting_entry_lines" l ON l."entry_id" = i."entity_id" JOIN "chart_of_accounts" c ON c."id" = l."account_id" AND c."organization_id" = i."organization_id"
          JOIN "import_run_items" w ON w."run_id" = i."run_id" AND w."id" = ANY(${undoing.map(BigInt)}::bigint[]) AND w."receipt" ->> 'account_code' = c."code"
        WHERE i."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'i')} AND i."id" = ANY(${going.map(BigInt)}::bigint[]) AND i."entity" = 'journal_entries') AS gone`,
    );
    return !!found?.gone;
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
    // The lock every writer of a wallet takes: a sale that is being paid goes first, or finds it already taken out.
    const own = (await this.loadedOf(ctx.tx, [item], { lock: true })).get(Number(item.entity_id));
    if (!own) return { item_id: item.id, status: 'not_applicable', reason: 'not_found' };
    const wallet = { ref_table: 'wallets', ref_id: own.wallet_id };
    if (!own.is_active) return blocked('changed_after_import', wallet);
    if (own.available.lt(own.amount)) return blocked('used_downstream', wallet);
    const run = await ctx.tx.import_runs.findFirstOrThrow({ where: { id: item.run_id, store_id: item.store_id }, select: { number: true } });

    const user_id = RequestContextService.getUserId() ?? null;
    const entry_id = receiptOf(item).opening_entry_id;
    let compensation: RevertOutcome['compensation'];
    if (entry_id !== undefined) {
      const [entry] = await query<{ accounting_entity_id: number | null }>(
        ctx.tx,
        importScopedSql`SELECT e."accounting_entity_id" FROM "accounting_entries" e WHERE e."id" = ${entry_id} AND ${tenantSql({ organization_id: own.organization_id }, 'e')}`,
      );
      if (!entry || entry.accounting_entity_id === null) return blocked('not_found', { ref_table: 'accounting_entries', ref_id: entry_id });
      // The entry first: one that cannot be reversed leaves the balance as it was.
      const done = await withEntryReversalRetry(
        (attempt) =>
          this.reversal.revert(
            { entry_id, organization_id: own.organization_id, accounting_entity_id: Number(entry.accounting_entity_id), user_id, run_number: run.number },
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
    // Never `wallet.debited`: it would book the undo as a sale.
    await this.deps.balances.debitInTransaction(ctx.tx, own.wallet_id, own.amount.toNumber(), {
      reference_type: WALLET_REFERENCE,
      reference_id: own.transaction_id,
      description: `Reversión de la importación #${run.number}`,
      ...(user_id === null ? {} : { created_by: user_id }),
      expected_store_id: item.store_id,
      expected_customer_id: own.customer_id,
    });
    return { item_id: item.id, status: 'reverted', ...(compensation ? { compensation } : {}) };
  }
}

/**
 * Registers the target. Provider of `ImportsModule`, next to the ones of the
 * opening portfolio (§16.3: whoever turns it on, u6-31, adds the line and
 * imports `WalletModule`, then runs `prisma-singleton:audit`).
 */
@Injectable()
export class WalletsOpeningImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly entries: JournalEntriesService,
    private readonly periods: FiscalPeriodsService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly mappings: AccountMappingService,
    private readonly readiness: FiscalProcessReadinessService,
    private readonly balances: WalletBalanceService,
    private readonly fiscalGate: FiscalGateService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new WalletsOpeningImportTarget({
        prisma: this.prisma,
        entries: this.entries,
        periods: this.periods,
        fiscalScope: this.fiscalScope,
        mappings: this.mappings,
        readiness: this.readiness,
        balances: this.balances,
        // The switches the automatic entries read: a sale paid with the wallet goes by `payments`; a top-up or an adjustment, by `wallet`.
        flowsOff: async ({ organization_id, store_id }) => ({
          automatic:
            !(await this.fiscalGate.isAreaEnabled(organization_id, store_id, 'accounting')) ||
            (!!this.planFeatures && !(await this.planFeatures.isEnabled('auto_accounting', store_id))),
          payments: !(await this.fiscalGate.isSubflowEnabled(organization_id, store_id, 'payments')),
          wallet: !(await this.fiscalGate.isSubflowEnabled(organization_id, store_id, 'wallet')),
        }),
        chart: () => {
          const chart = this.registry.get('chart_of_accounts');
          return chart instanceof ChartOfAccountsImportTarget ? chart : null;
        },
        history: () => {
          const entries = this.registry.get('journal_entries');
          return entries instanceof JournalEntriesImportTarget ? entries : null;
        },
        opening: () => {
          const opening = this.registry.get('opening_balances');
          return opening instanceof OpeningBalancesImportTarget ? opening : null;
        },
      }),
    );
  }
}
