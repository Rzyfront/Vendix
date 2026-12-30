import { ConflictException, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { FiscalGateService } from '../../../../../common/services/fiscal-gate.service';
import { FiscalProcessReadinessService } from '../../../../../common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { localDateString, resolveStoreTimezoneOrDefault } from '../../../../../common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService, isEntryNumberConflict, type ImportedJournalLine } from '../../../accounting/journal-entries/journal-entries.service';
import { sellableLocationsWhere } from '../../../inventory/shared/helpers/pos-stock-scope.helper';
import { LayawayService, type OpeningLayawayState } from '../../../layaway/layaway.service';
import { resolvePriceUnitScale } from '../../../products/services/price-unit.util';
import { isNeverSellable } from '../../../products/services/product-usage-nature.util';
import { PlanFeatureGateService } from '../../../subscriptions/services/plan-feature-gate.service';
import { holdEntryPeriods } from '../../accounting/entry-periods';
import { ImportEntryReversalAdapter, withEntryReversalRetry } from '../../accounting/import-entry-reversal.adapter';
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
import { textKey } from '../../match/import-existing.core';
import { parseNumberCell } from '../../normalize/value-parsers';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { PosteriorActivityProbe, mergeLaterActivity } from '../../revert/posterior-activity.probe';
import { ADVANCES_KIND, IMPORT_TARGET_NOTICES, STAGING_IGNORED_TABLE_STATUSES, importDecisionKey, type ImportTargetCard, type ImportValidationPass } from '../../staging/staging.types';
import {
  AccountingTableReader,
  NUMBER_RETRIES,
  mayCreatePeriod,
  numberConflict,
  partyTaxId,
  periodClosedMeanwhile,
  provisionalPrefix,
  query,
  recordItemRows,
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
  lacksOnlyPeriod,
  lockOpenings,
  mappedAccount,
  missingToPost,
} from '../accounting/opening-balances.import-target';
import { discountedByOpening } from '../accounting/opening-discount';
import { formatDay, isIsoDay, monthPeriodOf, type OpeningCutoff } from '../accounting/opening-balances.plan';
import { OPENING_CUSTOMERS, answeredRepeats, groupedEvents, portfolioCutoff, portfolioParties, partyNameKey } from '../accounting/receivables-opening.import-target';
import { ImportRunStockPreview } from '../import-run-stock.preview';
import { looseKey } from '../inventory-adjustments.import-target';
import { readBatchedSkus } from '../inventory-batches/run-batches';
import { advancesColumn, includesLayaway, type AdvancesCard } from '../wallets/advances';
import { AdvancesLedger, type AdvancesLedgerDeps, type AdvancesTexts, type BringsAdvances, type RunAdvances } from '../wallets/advances-ledger';
import { advancesLeftNotice } from '../wallets/advances-notices';
import { LAYAWAY_OPENING_FIELDS } from './layaway-opening.fields';
import {
  LAYAWAY_ADVANCE_LABEL,
  LAYAWAY_DECISION_KINDS,
  LAYAWAY_STOCK_KIND,
  STARTED_AFTER_CUTOFF,
  layawayFlowOffMessage,
  planLayaways,
  type LayawayDraft,
  type LayawayFlowsOff,
  type LayawayPlan,
  type LayawayPlanInput,
  type LayawayProduct,
  type LayawayTwin,
} from './layaway-opening.plan';

/**
 * Current layaway plans that come from the previous system
 * (odd/tasks/importador-universal.md §18.3, §18.6.1, PERLA-O6; unit u6-10).
 *
 * Como dueño que llega a Vendix con planes separe a medio pagar, quiero
 * cargarlos con lo que cada cliente ya abonó para seguir recibiendo sus
 * cuotas y entregarles aquí, sin que la caja cambie ni les llegue un aviso; y
 * si me equivoco, deshacerlo.
 *
 * - One plan per number, through `LayawayService.createOpening`: its lines, its
 *   pending installments and its reservation. What was paid goes in the plan;
 *   no payment, no cash, no event.
 * - With something paid, one posted entry on the cut-off date in the same
 *   transaction: DR `opening_balance.equity` / CR
 *   `layaway.completed.customer_advance`, the key the delivery takes it down
 *   with. `source_id` = the plan.
 * - `atomicity = 'table'`: one cut-off date and one answer about the advances
 *   per table, and that answer compares their SUM with the books. A plan the
 *   preview rejects stays out without stopping the others.
 * - Without enough stock there is a card, never a negative stock: a plan always
 *   has its reservation.
 * - The undo is its own path, never `LayawayService.cancel` (money, wallet and
 *   notices): the plan is cancelled, its reservation let go and its entry
 *   reversed. A plan with something paid in Vendix is cancelled from Planes
 *   separe.
 */

export const LAYAWAY_ADVANCE_KEY = 'layaway.completed.customer_advance';
export const LAYAWAY_OPENING_SOURCE = 'import_opening_layaway';

const KEY = 'layaway_opening' as const;
const ENTRY_LABEL = 'Plan separe de apertura';
const ADVANCES_TEXTS: AdvancesTexts = { these: 'estos planes separe', taken: 'Los anticipos de clientes' };
const DISCOUNTED_NOTICE =
  'Tus saldos iniciales se cargaron descontando lo abonado de estos planes separe: si los deshaces, contabilidad quedará con menos de lo que trae tu balance. Ajústalo con un asiento o reemplaza los saldos iniciales.';

const STOCK_TAKEN =
  'El inventario cambió después de que revisaste la importación y ya no alcanza para apartar todos los planes separe. Revisa la importación y vuelve a cargar esta tabla';
/** Original number, as {@link internalNotes} leaves it: a second load of the same file is known by it. */
const ORIGINAL_NUMBER = /^Número original: (.+)$/m;
const internalNotes = (number: string | null, run_number: number): string =>
  [...(number ? [`Número original: ${number}`] : []), `Importación #${run_number}`].join('\n');

const stockKey = (product_id: number, variant_id: number | null): string => (variant_id === null ? `p:${product_id}` : `v:${variant_id}`);
/** Somebody created a plan with the same `LAY-` number at the same time. */
const isPlanNumberConflict = (error: unknown): boolean => {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return false;
  return JSON.stringify(error.meta ?? {}).includes('plan_number');
};
/** The reservation found less than the check a moment ago. */
const isStockShort = (error: unknown): boolean =>
  (error instanceof ConflictException && error.message.startsWith('Insufficient stock')) ||
  (error instanceof VendixHttpException && error.errorCode === ErrorCodes.INV_STOCK_001.code);

/** What the undo needs of each plan. */
interface LayawayOpeningReceipt {
  /** Account of the advances when it loaded: the plans without entry are looked for by it. */
  account_code: string;
  /** Absent: nothing was paid, or it loaded without entry. */
  opening_entry_id?: number;
}

/** What is not there yet but this import brings, by SKU (`textKey`). */
export interface ComingStock {
  owners: ReadonlyMap<string, { sku: string; name: string; tracks: boolean; variant_skus: string[] | null }>;
  /** The «Cantidad» of its Products tables. */
  column: readonly { table_id: string; sku: string; quantity: number }[];
}

export interface LayawayOpeningDeps extends AdvancesLedgerDeps {
  prisma: StorePrismaService;
  entries: Pick<JournalEntriesService, 'importEntries' | 'renumberProvisionalEntries'>;
  periods: Pick<FiscalPeriodsService, 'create' | 'findOpenPeriodForDate'>;
  fiscalScope: Pick<FiscalScopeService, 'findFiscalAccountingEntityId' | 'resolveAccountingEntityForFiscal' | 'getFiscalScope'>;
  mappings: Pick<AccountMappingService, 'configuredMapping' | 'decideManyInPlan'>;
  readiness: Pick<FiscalProcessReadinessService, 'isProcessReady'>;
  layaways: Pick<LayawayService, 'createOpening' | 'openingStates' | 'revertOpening'>;
  /** What of accounting this store has switched off: a payment or a delivery may book nothing. */
  flowsOff: (tenant: Tenant) => Promise<LayawayFlowsOff>;
  chart?: () => ComingChartReader | null;
  /** Products and stock of this same import, for the preview. */
  comingStock?: (tenant: Tenant, run_id: number) => Promise<ComingStock>;
  reversal?: ImportEntryReversalAdapter;
}

type Decisions = Partial<Record<string, string>>;
type Account = { code: string; name: string };

interface Evaluation {
  plan: LayawayPlan;
  cutoff: OpeningCutoff;
  posts: boolean;
  /** Answer about the advances, of the account of today. */
  answer: string | undefined;
  shared: number | null;
  advance: Account | null;
  /** Day of the store, `AAAA-MM-DD`. */
  today: string;
  accounts: { advance: number | null; equity: number | null };
  run_id: number;
}

const D = (value: unknown): Prisma.Decimal => new Prisma.Decimal((value as Prisma.Decimal.Value | null | undefined) ?? 0);
const receiptOf = (item: ImportRunItem): Partial<LayawayOpeningReceipt> => (item.receipt as unknown as Partial<LayawayOpeningReceipt> | null) ?? {};

export class LayawayOpeningImportTarget implements ImportTargetHandler, ImportApplyHandlerHooks {
  private readonly logger = new Logger(LayawayOpeningImportTarget.name);
  private readonly reader: AccountingTableReader;
  private readonly reversal: ImportEntryReversalAdapter;
  private readonly ledger: AdvancesLedger;
  /** What each transaction wrote: {@link finishTable} holds the month of its entries and records the rows of each plan. */
  private readonly written = new WeakMap<object, { entries: number[]; plans: { id: number; row_ids: number[] }[] }>();

  readonly key = KEY;
  readonly movements: readonly MovementKind[] = ['opening_balance'];
  readonly fields = LAYAWAY_OPENING_FIELDS;
  readonly relations: readonly RelationSpec[] = [];
  /** After the balance and the entries (what they leave in the account is what the card asks about), and after the stock it reserves. */
  readonly dependsOn = ['chart_of_accounts', 'opening_balances', 'journal_entries', 'customers', 'products', 'inventory_batches', 'inventory_adjustments'] as const;
  readonly matchKeys = [] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS[KEY].load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS[KEY].revert as readonly string[];
  readonly atomicity = 'table' as const;
  readonly undo = 'exact' as const;
  readonly decisionKinds = LAYAWAY_DECISION_KINDS;

  constructor(private readonly deps: LayawayOpeningDeps) {
    this.reader = new AccountingTableReader(deps.prisma, KEY, deps.chart ?? (() => null));
    this.reversal = deps.reversal ?? new ImportEntryReversalAdapter();
    this.ledger = new AdvancesLedger(this.reader, () => this.base(), deps);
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

  /** The products and variants of the store that the rows name, with the stock their reservation would find. */
  private async storedProducts(db: Db, tenant: Tenant, rows: readonly ImportStagingRow[]): Promise<{ products: LayawayProduct[]; stock: Map<string, number[]> }> {
    const skus = [...new Set(rows.flatMap((r) => textKey(r.data?.product_sku) ?? []))];
    const names = [...new Set(rows.flatMap((r) => (textKey(r.data?.product_name) ? [partyNameKey(String(r.data?.product_name))] : [])))];
    if (skus.length + names.length === 0) return { products: [], stock: new Map() };
    const store = tenantSql({ store_id: tenant.store_id }, 'p');
    const found = await query<{
      product_id: number; variant_id: number | null; sku: string | null; name: string; variant_name: string | null; price: string | null; tracks: boolean;
      by_variant: boolean; usage_nature: string | null; is_ingredient: boolean; is_sellable: boolean; price_units: number;
    }>(
      db,
      importScopedSql`SELECT p."id" AS product_id, NULL::int AS variant_id, p."sku", p."name", NULL::text AS variant_name, p."base_price"::text AS price, p."track_inventory" AS tracks,
          EXISTS (SELECT 1 FROM "product_variants" v WHERE v."product_id" = p."id") AS by_variant,
          p."usage_nature"::text AS usage_nature, p."is_ingredient", p."is_sellable", p."price_unit_quantity" AS price_units
        FROM "products" p
        WHERE ${store} AND p."state"::text <> 'archived'
          AND (lower(btrim(p."sku")) = ANY(${skus}::text[]) OR lower(regexp_replace(btrim(p."name"), '\\s+', ' ', 'g')) = ANY(${names}::text[]))
        UNION ALL
        SELECT p."id", v."id", v."sku", p."name", COALESCE(v."name", v."sku"), COALESCE(v."price_override", p."base_price")::text,
          COALESCE(v."track_inventory_override", p."track_inventory"), false, p."usage_nature"::text, p."is_ingredient", p."is_sellable", p."price_unit_quantity"
        FROM "product_variants" v JOIN "products" p ON p."id" = v."product_id"
        WHERE ${store} AND p."state"::text <> 'archived' AND lower(btrim(v."sku")) = ANY(${skus}::text[])
        ORDER BY 1, 2 NULLS FIRST`,
    );
    const products = found.map((p): LayawayProduct => ({
      key: stockKey(p.product_id, p.variant_id),
      product_id: Number(p.product_id),
      variant_id: p.variant_id === null ? null : Number(p.variant_id),
      sku: p.sku,
      name: p.name,
      variant_name: p.variant_name,
      price: D(p.price),
      tracks: p.tracks,
      never_sold: isNeverSellable({ id: p.product_id, name: p.name, usage_nature: p.usage_nature, is_ingredient: p.is_ingredient, is_sellable: p.is_sellable }),
      by_variant: p.by_variant,
      price_units: resolvePriceUnitScale(p.price_units),
    }));
    // The same locations `getDefaultLocationForProduct` chooses from.
    const levels = await db.stock_levels.findMany({
      where: {
        product_id: { in: [...new Set(products.flatMap((p) => p.product_id ?? []))] },
        quantity_available: { gt: 0 },
        inventory_locations: sellableLocationsWhere(tenant.store_id),
      },
      select: { product_id: true, product_variant_id: true, quantity_available: true },
      orderBy: { location_id: 'asc' },
    });
    const stock = new Map<string, number[]>();
    for (const level of levels) {
      const key = stockKey(level.product_id, level.product_variant_id);
      stock.set(key, [...(stock.get(key) ?? []), level.quantity_available]);
    }
    return { products, stock };
  }

  /** Adds what this import creates and the stock it brings: the preview reads the store as it will be. */
  private async addComing(db: Db, tenant: Tenant, run_id: number, { products, stock }: { products: LayawayProduct[]; stock: Map<string, number[]> }): Promise<void> {
    const coming = await this.deps.comingStock?.(tenant, run_id);
    if (!coming) return;
    const bySku = new Map(products.flatMap((p) => { const sku = textKey(p.sku); return sku ? [[sku, p] as const] : []; }));
    const variants = new Set([...coming.owners.values()].flatMap((o) => o.variant_skus ?? []).map((sku) => textKey(sku)));
    for (const [sku, owner] of coming.owners) {
      if (bySku.has(sku)) continue;
      const product: LayawayProduct = {
        key: `sku:${sku}`, product_id: null, variant_id: null, sku: owner.sku, name: owner.name, variant_name: variants.has(sku) ? owner.name : null,
        price: D(0), tracks: owner.tracks, never_sold: false, by_variant: !!owner.variant_skus?.length, price_units: 1,
      };
      products.push(product);
      bySku.set(sku, product);
    }
    const add = (levels: number[], units: number): number[] => {
      const [first = 0, ...others] = [...levels].sort((a, b) => b - a);
      return [first + units, ...others];
    };
    // A product with batches comes with the units of its batches (u6-08): the sheets add them.
    const batched = await readBatchedSkus(db, tenant.store_id, run_id);
    const column = coming.column.filter(({ sku }) => !batched.has(textKey(sku) ?? ''));
    await this.addSheets(db, tenant, run_id, column, bySku, stock, add);
  }

  /**
   * The «Cantidad» of the products first, then the stock sheets of this import,
   * with the rule of their movement: a count SETS the units of its location,
   * also the ones the column has just left there; the others add or take them.
   */
  private async addSheets(db: Db, tenant: Tenant, run_id: number, column: ComingStock['column'], bySku: ReadonlyMap<string, LayawayProduct>, stock: Map<string, number[]>, add: (levels: number[], units: number) => number[]): Promise<void> {
    const store = { store_id: tenant.store_id };
    const sheets = await query<{ table_id: string; movement: string | null; sku: string; quantity: string; location: string | null }>(
      db,
      importScopedSql`SELECT t."id"::text AS table_id, t."movement", r."data" ->> 'sku' AS sku, r."data" ->> 'quantity' AS quantity, r."data" ->> 'location' AS location
        FROM "import_staging_rows" r JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
        WHERE r."run_id" = ${run_id} AND ${tenantSql(store, 'r')} AND t."target_key" IN ('inventory_adjustments', 'inventory_batches')
          AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'failed', 'applied']}::text[]) AND (t."decided_by" -> 'replaced_by') IS NULL
          AND r."excluded" = false AND r."status" NOT IN ('excluded', 'error') AND r."action" NOT IN ('skip', 'error')
          AND r."data" ->> 'sku' IS NOT NULL AND r."data" ->> 'quantity' IS NOT NULL
        ORDER BY t."id", r."row_number"`,
    );
    const rows = [...column.map(({ table_id, sku, quantity }) => ({ table_id, movement: 'initial_stock', sku, quantity: String(quantity), location: null })), ...sheets];
    if (rows.length === 0) return;
    const locations = await db.inventory_locations.findMany({ where: { ...store, is_active: true }, select: { id: true, code: true, name: true }, orderBy: { id: 'asc' } });
    const sells = new Set((await db.inventory_locations.findMany({ where: sellableLocationsWhere(tenant.store_id), select: { id: true } })).map((l) => l.id));
    const chosen = new Map<string, string | undefined>();
    for (const { table_id } of rows) {
      if (!chosen.has(table_id)) chosen.set(table_id, (await this.reader.answersOf(db, tenant.store_id, run_id, table_id)).location);
    }
    /** As that sheet resolves it; `null` = it is still asked there. */
    const locationOf = (written: string | null, table_id: string): number | null => {
      const key = looseKey(written ?? '');
      if (key) return (locations.find((l) => looseKey(l.code) === key) ?? locations.find((l) => looseKey(l.name) === key))?.id ?? null;
      const decided = chosen.get(table_id);
      if (decided) return locations.find((l) => String(l.id) === decided)?.id ?? null;
      return locations.length === 1 ? locations[0].id : null;
    };
    const found = await db.stock_levels.findMany({
      where: { product_id: { in: [...new Set([...bySku.values()].flatMap((p) => p.product_id ?? []))] }, inventory_locations: store },
      select: { product_id: true, product_variant_id: true, location_id: true, quantity_on_hand: true, quantity_available: true },
    });
    const levels = new Map(found.map((l) => [`${stockKey(l.product_id, l.product_variant_id)}@${l.location_id}`, { on_hand: l.quantity_on_hand, available: l.quantity_available }]));
    for (const { table_id, movement, sku, quantity, location } of rows) {
      const product = bySku.get(textKey(sku) ?? '');
      const units = parseNumberCell(quantity);
      if (!product || units === null || !Number.isInteger(units)) continue;
      const at = locationOf(location, table_id);
      if (at === null) {
        // Not known yet: what comes in counts, what a count or an exit changes is not guessed.
        if (movement !== 'stock_count' && units > 0) stock.set(product.key, add(stock.get(product.key) ?? [], units));
        continue;
      }
      const key = `${product.key}@${at}`;
      const level = levels.get(key) ?? { on_hand: 0, available: 0 };
      const change = movement === 'stock_count' ? units - level.on_hand : units;
      levels.set(key, { on_hand: level.on_hand + change, available: level.available + change });
      if (!sells.has(at)) continue;
      // The list only knows figures: the one of this location goes out and comes back changed.
      const left = [...(stock.get(product.key) ?? [])];
      const was = left.indexOf(level.available);
      if (was >= 0) left.splice(was, 1);
      stock.set(product.key, [...left, Math.max(level.available + change, 0)]);
    }
  }

  /** Plans of these customers that are still there, imported or not. */
  private async twinsOf(db: Db, tenant: Tenant, customers: readonly number[]): Promise<LayawayTwin[]> {
    if (customers.length === 0) return [];
    const found = await query<{ customer_id: number; plan_number: string; notes: string | null; total: string; paid: string; run_number: number | null; variants: number[]; products: number[] }>(
      db,
      importScopedSql`SELECT p."customer_id", p."plan_number", p."internal_notes" AS notes, p."total_amount"::text AS total,
          CASE WHEN r."id" IS NULL THEN p."paid_amount" ELSE p."down_payment_amount" END::text AS paid, r."number" AS run_number,
          ARRAY(SELECT l."product_variant_id" FROM "layaway_items" l WHERE l."layaway_plan_id" = p."id" AND l."product_variant_id" IS NOT NULL) AS variants,
          ARRAY(SELECT l."product_id" FROM "layaway_items" l WHERE l."layaway_plan_id" = p."id" AND l."product_variant_id" IS NULL) AS products
        FROM "layaway_plans" p
        LEFT JOIN "import_run_items" i ON i."entity" = ${KEY} AND i."entity_id" = p."id" AND i."store_id" = p."store_id"
        LEFT JOIN "import_runs" r ON r."id" = i."run_id"
        WHERE ${tenantSql({ store_id: tenant.store_id }, 'p')} AND p."state"::text <> 'cancelled' AND p."customer_id" = ANY(${[...new Set(customers)]}::int[])
        ORDER BY p."id"`,
    );
    return found.map((p) => ({
      customer_id: Number(p.customer_id),
      customer_ref: null,
      number: ORIGINAL_NUMBER.exec(p.notes ?? '')?.[1] ?? null,
      total: D(p.total),
      paid: D(p.paid),
      products: [...p.products.map((id) => stockKey(Number(id), null)), ...p.variants.map((id) => stockKey(0, Number(id)))],
      label: `ya está como ${p.plan_number}${p.run_number === null ? '' : `, de la importación #${p.run_number}`}`,
    }));
  }

  private async evaluate(db: Db, tenant: Tenant, entity_id: number | null, table_id: string, rows: ImportStagingRow[], decisions: Decisions, person: Person, loading: boolean, { ahead, posts: asked }: { ahead?: readonly LayawayDraft[]; posts?: boolean } = {}): Promise<Evaluation> {
    const info = await this.reader.tableInfo(db, tenant, table_id);
    const accounts = await this.reader.planAccounts(db, tenant.organization_id, entity_id);
    if (!loading) await this.reader.addComingAccounts(db, tenant, entity_id, info, accounts);
    const shared = await storesSharingBooks(db, this.deps.fiscalScope, tenant.organization_id);
    const cutoff = await portfolioCutoff(db, this.reader, tenant, entity_id, info, decisions.period ?? null, mayCreatePeriod(person.granted, shared));
    const own = await mappedAccount(this.deps.mappings, tenant, entity_id, LAYAWAY_ADVANCE_KEY, accounts);
    const equity = await mappedAccount(this.deps.mappings, tenant, entity_id, OPENING_EQUITY_KEY, accounts);
    const answer = own.account ? decisions[importDecisionKey(ADVANCES_KIND, advancesColumn(own.account.code))] : undefined;
    const posts = asked ?? !includesLayaway(answer);
    const parties = await portfolioParties(db, OPENING_CUSTOMERS, tenant, info.run_id, rows, loading);
    const not_ready = await missingToPost(this.deps.readiness, tenant, cutoff, info, loading);
    const found = await this.storedProducts(db, tenant, rows);
    if (!loading) await this.addComing(db, tenant, info.run_id, found);
    const input: LayawayPlanInput = {
      rows,
      parties,
      products: found.products,
      stock: found.stock,
      twins: await this.twinsOf(db, tenant, parties.flatMap((p) => p.id ?? [])),
      ahead,
      decisions,
      cutoff,
      accounting_excluded: info.chart_tables.length > 0 && info.puc_seed === CHART_DECISION_VALUES.puc_seed.exclude,
      posts,
      not_ready: posts ? not_ready : [],
      without_chart: not_ready.some((m) => m.code === 'CHART_OF_ACCOUNTS'),
      broken_accounts: [
        ...(own.account ? [] : [{ label: LAYAWAY_ADVANCE_LABEL, configured_code: own.configured_code }]),
        ...(equity.account ? [] : [{ label: 'Apertura: patrimonio', configured_code: equity.configured_code }]),
      ],
      excluded_rows: loading ? undefined : await this.reader.tableRows(db, tenant.store_id, table_id, { excluded: true }),
      kept_out: loading ? await this.reader.leftOutRows(db, tenant.store_id, table_id) : undefined,
      answered_repeats: loading ? await answeredRepeats(db, tenant.store_id, info.run_id, table_id) : undefined,
      today: localDateString(new Date(), await resolveStoreTimezoneOrDefault(db as unknown as StorePrismaService, tenant.store_id)),
    };
    let plan = planLayaways(input);
    // The period it lacks is one nobody created because another card asks again: that card is the reason.
    if (loading && asksSomethingElse(plan) && lacksOnlyPeriod(input.not_ready)) plan = planLayaways({ ...input, not_ready: [] });
    const idOf = (account: Account | null) => (account ? accounts.get(account.code)?.id ?? null : null);
    return { plan, cutoff, posts, answer, shared, today: input.today, advance: own.account, accounts: { advance: idOf(own.account), equity: idOf(equity.account) }, run_id: info.run_id };
  }

  /** What the sheets of this import that still have to load add to the account of the advances. */
  async advancesPart(tenant: Tenant, run_id: number): Promise<RunAdvances | null> {
    const db = this.base();
    const sheets = await this.sheetsOf(db, tenant, run_id);
    if (sheets.length === 0) return null;
    const entity_id = await this.deps.fiscalScope.findFiscalAccountingEntityId(tenant);
    const person = await this.reader.personOf(tenant.store_id);
    // The card is the same whatever was answered: it reads both answers, with the rules of the load.
    const read = async (posts: boolean) => {
      const out = { amount: D(0), cutoff: '', account: null as Account | null, shared: null as number | null, late: D(0), any_late: false };
      for await (const found of this.inOrder(db, tenant, entity_id, run_id, sheets, person, [], posts)) {
        out.account = found.advance;
        out.shared = found.shared;
        out.amount = out.amount.plus(found.plan.total);
        out.late = out.late.plus(found.plan.late);
        out.any_late ||= [...found.plan.rows.values()].some((r) => r.issues.some((i) => i.code === STARTED_AFTER_CUTOFF));
        if (found.cutoff.date > out.cutoff) out.cutoff = found.cutoff.date;
      }
      return out;
    };
    const { amount, cutoff, account, shared, late, any_late } = await read(true);
    if (!account || amount.isZero()) return null;
    // «Sí, los incluye» leaves out the plans of after the cut-off: the books of that day cannot have them.
    const included = any_late ? (await read(false)).amount : amount;
    return { source: 'layaway', account, amount, included, late, cutoff, shared, entity_id };
  }

  /**
   * «¿Tu balance ya incluye los anticipos de clientes?» (PERLA-O6 c): one card
   * per account for the whole import, adding all its sheets and what the
   * `others` bring. The staging keeps them without a table, like D17.
   */
  async advancesCards(tenant: Tenant, run_id: number, others: readonly BringsAdvances[] = []): Promise<AdvancesCard[]> {
    return this.ledger.cards(tenant, run_id, [this, ...others]);
  }

  /** Sheets of plans of the import that still have to load, in the order they do. */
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

  /** What was answered about the advances, once for the whole import: the load gives it to every sheet. */
  private async advancesAnswers(db: Db, tenant: Tenant, run_id: number): Promise<Decisions> {
    const found = await query<{ column: string; value: string | null }>(
      db,
      importScopedSql`SELECT d."suggested" ->> 'column' AS "column", d."chosen" ->> 'value' AS value FROM "import_decisions" d
        WHERE d."run_id" = ${run_id} AND ${tenantSql({ store_id: tenant.store_id }, 'd')} AND d."table_id" IS NULL AND d."kind" = ${ADVANCES_KIND} AND d."status" = 'resolved'
        ORDER BY d."id"`,
    );
    return Object.fromEntries(found.flatMap(({ column, value }) => (value === null ? [] : [[importDecisionKey(ADVANCES_KIND, column), value]])));
  }

  /**
   * Those sheets as they would load now, each one over what the ones before it
   * set aside; `ahead` gathers it. `posts`: as if that were the answer about
   * the advances; without it, the one that was given.
   */
  private async *inOrder(db: Db, tenant: Tenant, entity_id: number | null, run_id: number, sheets: readonly string[], person: Person, ahead: LayawayDraft[], posts?: boolean): AsyncGenerator<Evaluation> {
    const given = sheets.length > 0 && posts === undefined ? await this.advancesAnswers(db, tenant, run_id) : {};
    for (const id of sheets) {
      const rows = await this.reader.tableRows(db, tenant.store_id, id);
      const found = await this.evaluate(db, tenant, entity_id, id, rows, { ...given, ...(await this.reader.answersOf(db, tenant.store_id, run_id, id)) }, person, false, { ahead, posts });
      ahead.push(...found.plan.drafts);
      yield found;
    }
  }

  /** The plans of the sheets of this import before `table_id`. */
  private async aheadOf(db: Db, tenant: Tenant, entity_id: number | null, table_id: string, person: Person): Promise<LayawayDraft[]> {
    const { run_id } = await this.reader.tableInfo(db, tenant, table_id);
    const before = (await this.sheetsOf(db, tenant, run_id)).filter((id) => BigInt(id) < BigInt(table_id));
    const ahead: LayawayDraft[] = [];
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
    const evaluation = await this.evaluate(db, tenant, entity_id, scope.table_id, all, (scope.decisions ?? {}) as Decisions, person, false, { ahead });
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
    if (![...plan.rows.values()].some((r) => r.action !== 'skip')) return [];
    const tenant = { store_id: Number(RequestContextService.getStoreId()), organization_id: Number(RequestContextService.getOrganizationId()) };
    const message = layawayFlowOffMessage(await this.deps.flowsOff(tenant));
    return [...(posts && !plan.total.isZero() ? sharedBooksNotice(shared) : []), ...(message ? [{ key: IMPORT_TARGET_NOTICES.layawayFlowOff, params: { message } }] : [])];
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
      if (!posts || plan.total.isZero() || asksSomethingElse(plan)) return;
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
      if (isPlanNumberConflict(error)) {
        throw new ImportTableError('IMPORT_TABLE_NUMBER_CONFLICT', 'Se creó otro plan separe a la vez; vuelve a intentar', { retries: NUMBER_RETRIES });
      }
      if (isStockShort(error)) throw new ImportTableError('decision_required', STOCK_TAKEN);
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
    // Sold after the review: it asks again, no plan goes in without its reservation.
    if (waiting?.kind === LAYAWAY_STOCK_KIND) throw new ImportTableError('decision_required', `${waiting.message}. Revisa la importación y vuelve a cargar`);
    const failed = rows.filter((r) => plan.rows.get(r.id)?.action === 'error');
    if (failed.length > 0) {
      return failed.map((r) => {
        const why = plan.rows.get(r.id)!.issues.find((i) => i.severity === 'error')!;
        return { row_id: BigInt(r.id), status: 'error', error: { code: 'IMPORT_ROW_INVALID', field: why.field, message: why.message } };
      });
    }
    if (waiting) throw new ImportTableError('decision_required', waiting.message);
    const skipped = rows.filter((r) => plan.rows.get(r.id)?.action === 'skip').map((r): ImportApplyRowResult => ({ row_id: BigInt(r.id), status: 'skipped' }));
    const { drafts } = plan;
    if (drafts.length === 0) return skipped;
    const owing = drafts.filter((d) => d.paid.gt(0));
    const { code } = advance as Account;
    if (owing.length > 0) {
      await this.ledger.assertAnswer(tx, tenant, entity_id, { includes: !posts, answer: found.answer, code, run_id: found.run_id, cutoff: cutoff.date, shared: found.shared }, ADVANCES_TEXTS);
      if (posts && cutoff.period_id === null) {
        throw new ImportTableError('IMPORT_ROW_INVALID', `Ningún periodo abierto cubre el ${formatDay(cutoff.date)}: créalo en Contabilidad → Periodos y vuelve a cargar`);
      }
    }

    const run = await tx.import_runs.findFirstOrThrow({ where: { public_id: ctx.run_public_id, store_id: tenant.store_id }, select: { id: true, number: true } });
    const written: { draft: LayawayDraft; id: number; plan_number: string }[] = [];
    for (const draft of drafts) {
      const { id, plan_number } = await this.deps.layaways.createOpening(tx, {
        store_id: tenant.store_id,
        customer_id: draft.customer_id as number,
        total_amount: draft.total,
        paid_amount: draft.paid,
        items: draft.items.map(({ product, quantity, unit_price, subtotal }) => ({
          product_id: product.product_id as number,
          product_variant_id: product.variant_id,
          product_name: product.name,
          variant_name: product.variant_name,
          sku: product.sku,
          quantity,
          unit_price,
          subtotal,
        })),
        installments: draft.installments.map(({ amount, date }) => ({ amount, due_date: new Date(date) })),
        today: found.today,
        started_at: new Date(draft.start_date),
        currency: null,
        notes: draft.number ? `Plan ${draft.number} del sistema anterior` : 'Plan del sistema anterior',
        internal_notes: internalNotes(draft.number, run.number),
        created_by_user_id: snapshot.user_id,
      });
      written.push({ draft, id, plan_number });
    }

    const posted = posts ? written.filter((w) => w.draft.paid.gt(0)) : [];
    const entries = posted.length > 0
      ? await this.deps.entries.importEntries(
          posted.map(({ draft, plan_number }) => ({
            reference: plan_number,
            entry_date: cutoff.date,
            fiscal_period_id: cutoff.period_id as number,
            description: `${ENTRY_LABEL} ${plan_number} · ${draft.customer_name}`.slice(0, 500),
            lines: this.linesOf(draft, accounts as { advance: number; equity: number }),
          })),
          {
            tx,
            post: true,
            entry_type: 'adjustment',
            source_type: LAYAWAY_OPENING_SOURCE,
            source_id: posted.map((w) => w.id),
            provisional_number_prefix: provisionalPrefix(ctx.run_public_id),
          },
        )
      : [];
    const entryOf = new Map(posted.map((w, i) => [w.id, entries[i].entry_id]));
    const known = this.written.get(tx) ?? { entries: [], plans: [] };
    this.written.set(tx, {
      entries: [...known.entries, ...entries.map((e) => e.entry_id)],
      plans: [...known.plans, ...written.map(({ id, draft }) => ({ id, row_ids: draft.row_ids }))],
    });
    return [
      ...written.flatMap(({ draft, id }): ImportApplyRowResult[] => {
        const entry_id = entryOf.get(id);
        const receipt: LayawayOpeningReceipt = { account_code: code, ...(entry_id === undefined ? {} : { opening_entry_id: entry_id }) };
        const amount = draft.paid.toFixed(2);
        const [head, ...others] = draft.row_ids;
        return [
          {
            row_id: BigInt(head),
            status: 'created',
            entity_id: id,
            item_action: 'created',
            receipt: receipt as unknown as ImportApplyRowResult['receipt'],
            // Nothing paid: the books have nothing to say of it.
            effects: draft.paid.isZero()
              ? []
              : [
                  entry_id === undefined
                    ? { kind: 'accounting_entry', ref_table: 'layaway_plans', ref_id: id, amount, ref_status: 'skipped_by_decision' }
                    : { kind: 'accounting_entry', ref_table: 'accounting_entries', ref_id: entry_id, amount, ref_status: 'posted' },
                ],
          },
          // In the item of its plan, and its result says which one it is.
          ...others.map((row_id): ImportApplyRowResult => ({ row_id: BigInt(row_id), status: 'created', entity_id: id, items: [] })),
        ];
      }),
      ...skipped,
    ];
  }

  private linesOf(draft: LayawayDraft, accounts: { advance: number; equity: number }): ImportedJournalLine[] {
    const amount = draft.paid.toNumber();
    const { digits, dv } = partyTaxId(draft.customer_tax_id);
    const line = (account_id: number, side: 'debit' | 'credit'): ImportedJournalLine => ({
      account_id,
      description: ENTRY_LABEL,
      debit_amount: side === 'debit' ? amount : 0,
      credit_amount: side === 'credit' ? amount : 0,
      third_party_id: draft.customer_id as number,
      third_party_type: 'customer',
      third_party_tax_id: digits || draft.customer_tax_id,
      third_party_dv: dv,
      third_party_document_type: dv ? 'NIT' : null,
      third_party_name: draft.customer_name.slice(0, 255) || null,
    });
    return [line(accounts.equity, 'debit'), line(accounts.advance, 'credit')];
  }

  /** The month held, then the final numbers: last step before the commit (§6.1). */
  async finishTable(ctx: ApplyCtx): Promise<void> {
    const { organization_id, store_id } = ctx.snapshot;
    const written = this.written.get(ctx.tx);
    this.written.delete(ctx.tx);
    await this.recordRows(ctx, written?.plans ?? []);
    if (!written || written.entries.length === 0) return;
    const { id } = await this.deps.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id, tx: ctx.tx });
    try {
      await holdEntryPeriods(ctx.tx, { organization_id, accounting_entity_id: id }, written.entries);
      const events = groupedEvents(ctx.tx);
      await this.deps.entries.renumberProvisionalEntries(events.tx, id, provisionalPrefix(ctx.run_public_id));
      await events.save();
    } catch (error) {
      if (isEntryNumberConflict(error)) throw numberConflict();
      throw periodClosedMeanwhile(error, 'no entró ningún plan ni su asiento');
    }
  }

  /** «Lo importado» shows every row of the plan, not only the first one. */
  private async recordRows({ tx, run_public_id, snapshot }: ApplyCtx, plans: readonly { id: number; row_ids: number[] }[]): Promise<void> {
    const several = plans.filter((p) => p.row_ids.length > 1);
    if (several.length === 0) return;
    const { store_id } = snapshot;
    const items = await query<{ id: bigint; entity_id: number }>(
      tx,
      importScopedSql`SELECT i."id", i."entity_id" FROM "import_run_items" i JOIN "import_runs" r ON r."id" = i."run_id" AND r."public_id" = ${run_public_id}::uuid
        WHERE ${tenantSql({ store_id }, 'i')} AND i."entity" = ${KEY} AND i."entity_id" = ANY(${several.map((p) => p.id)}::int[])`,
    );
    const itemOf = new Map(items.map((i) => [Number(i.entity_id), BigInt(i.id)]));
    await recordItemRows(tx, store_id, several.flatMap((p) => {
      const item_id = itemOf.get(p.id);
      return item_id === undefined ? [] : p.row_ids.map((row_id) => ({ item_id, row_id }));
    }));
  }

  // ── Capture ────────────────────────────────────────────────────────────────

  async snapshotBefore(): Promise<Record<number, object>> {
    return {};
  }

  async captureAfter(ids: number[], _fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    const found = await ctx.tx.layaway_plans.findMany({
      where: { id: { in: ids }, store_id: ctx.snapshot.store_id },
      select: { id: true, plan_number: true, customer_id: true, total_amount: true, paid_amount: true },
    });
    return Object.fromEntries(found.map((p) => [p.id, { plan_number: p.plan_number, customer_id: p.customer_id, total: p.total_amount.toFixed(2), paid: p.paid_amount.toFixed(2) }]));
  }

  // ── Undo (PERLA-O6 d) ──────────────────────────────────────────────────────

  /** Why a plan cannot be undone; `null` = nothing happened to it since the load. */
  private blockOf(own: OpeningLayawayState | undefined): RevertBlockReason | null {
    if (!own) return 'not_found';
    // Its way out is «Cancelar» in Planes separe, that gives the money back.
    if (own.state === 'completed' || own.state === 'cancelled') return 'used_downstream';
    return own.has_payments ? 'payment_registered' : null;
  }

  private statesOf(db: Db, items: readonly ImportRunItem[], options?: { lock: boolean }): Promise<Map<number, OpeningLayawayState>> {
    const ids = items.flatMap((i) => (i.entity_id === null ? [] : [Number(i.entity_id)]));
    return ids.length === 0 ? Promise.resolve(new Map()) : this.deps.layaways.openingStates(db, items[0].store_id, ids, options);
  }

  private async moved(db: Db, items: readonly ImportRunItem[]): Promise<LaterActivity[]> {
    const pending = items.filter((i) => i.revert_status !== 'reverted');
    const states = await this.statesOf(db, pending);
    return pending.flatMap((item): LaterActivity[] => {
      const own = states.get(Number(item.entity_id));
      const reason = this.blockOf(own);
      return reason ? [{ item_id: item.id, reason, ...(own ? { ref: { ref_table: 'layaway_plans', ref_id: own.id } } : {}) }] : [];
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
        await this.moved(ctx.tx, items),
        (await probe.postedEntries(entries)).filter((found) => found.reason !== 'already_reverted'),
      );
    } catch (error) {
      this.logger.warn(`${KEY} import undo ${ctx.revert_public_id}: probe failed: ${(error as Error).message}`);
      return items.map((item) => ({ item_id: item.id, reason: 'not_found' as const }));
    }
  }

  /** Each plan uses its customer and what it sets aside: one that stays keeps them too. */
  async revertReferences(items: ImportRunItem[], { tx }: Pick<RevertCtx, 'tx'>): Promise<{ item_id: number; entity: string; entity_id: number }[]> {
    if (items.length === 0) return [];
    const plans = await tx.layaway_plans.findMany({
      where: { id: { in: items.flatMap((i) => (i.entity_id === null ? [] : [Number(i.entity_id)])) }, store_id: items[0].store_id },
      select: { id: true, customer_id: true, layaway_items: { select: { product_id: true, product_variant_id: true } } },
    });
    const byId = new Map(plans.map((p) => [p.id, p]));
    return items.flatMap((item) => {
      const plan = byId.get(Number(item.entity_id));
      if (!plan) return [];
      return [
        { item_id: item.id, entity: 'customers', entity_id: plan.customer_id },
        ...plan.layaway_items.flatMap((line) => [
          { item_id: item.id, entity: 'products', entity_id: line.product_id },
          ...(line.product_variant_id === null ? [] : [{ item_id: item.id, entity: 'product_variants', entity_id: line.product_variant_id }]),
        ]),
      ];
    });
  }

  revertPermissions(run: { id: number; store_id: number }, undoing: readonly number[], db: Db): Promise<string[]> {
    return sharedRevertPermissions(db, KEY, run, undoing);
  }

  async revertNotices(run: { id: number; store_id: number }, undoing: readonly number[], db: Db, may_read = true, going: readonly number[] = undoing): Promise<string[]> {
    const left = await advancesLeftNotice(db, run, undoing, going, may_read);
    return [
      ...(await sharedRevertNotices(db, run, undoing)),
      ...((await discountedByOpening(db, run, undoing)) ? [DISCOUNTED_NOTICE] : []),
      ...(left ? [left] : []),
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
    // The lock a payment takes too: one that is being received goes first, or finds the plan already cancelled.
    const own = (await this.statesOf(ctx.tx, [item], { lock: true })).get(Number(item.entity_id));
    if (!own) return { item_id: item.id, status: 'not_applicable', reason: 'not_found' };
    const reason = this.blockOf(own);
    if (reason) return blocked(reason, { ref_table: 'layaway_plans', ref_id: own.id });
    const run = await ctx.tx.import_runs.findFirstOrThrow({ where: { id: item.run_id, store_id: item.store_id }, select: { number: true, organization_id: true } });

    const user_id = RequestContextService.getUserId() ?? null;
    const entry_id = receiptOf(item).opening_entry_id;
    let compensation: RevertOutcome['compensation'];
    if (entry_id !== undefined) {
      const [entry] = await query<{ accounting_entity_id: number | null }>(
        ctx.tx,
        importScopedSql`SELECT e."accounting_entity_id" FROM "accounting_entries" e WHERE e."id" = ${entry_id} AND ${tenantSql({ organization_id: run.organization_id }, 'e')}`,
      );
      if (!entry || entry.accounting_entity_id === null) return blocked('not_found', { ref_table: 'accounting_entries', ref_id: entry_id });
      // The entry first: one that cannot be reversed leaves the plan as it was.
      const done = await withEntryReversalRetry(
        (attempt) =>
          this.reversal.revert(
            { entry_id, organization_id: run.organization_id, accounting_entity_id: Number(entry.accounting_entity_id), user_id, run_number: run.number },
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
          WHERE "run_id" = ${item.run_id} AND "item_id" = ${BigInt(item.id)} AND ${tenantSql({ store_id: item.store_id })}
            AND "kind" = 'accounting_entry' AND "compensated_by_ref_id" IS NULL`,
      );
    }
    await this.deps.layaways.revertOpening(ctx.tx, item.store_id, own.id, `Reversión de la importación #${run.number}`);
    return { item_id: item.id, status: 'reverted', ...(compensation ? { compensation } : {}) };
  }
}

/**
 * Registers the target. Provider of `ImportsModule`, next to the ones of the
 * opening portfolio (§16.3: whoever turns it on, u6-31, adds the line and
 * imports `LayawayModule`, then runs `prisma-singleton:audit`).
 */
@Injectable()
export class LayawayOpeningImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly entries: JournalEntriesService,
    private readonly periods: FiscalPeriodsService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly mappings: AccountMappingService,
    private readonly readiness: FiscalProcessReadinessService,
    private readonly layaways: LayawayService,
    private readonly fiscalGate: FiscalGateService,
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {}

  onModuleInit(): void {
    this.registry.register(
      new LayawayOpeningImportTarget({
        prisma: this.prisma,
        entries: this.entries,
        periods: this.periods,
        fiscalScope: this.fiscalScope,
        mappings: this.mappings,
        readiness: this.readiness,
        layaways: this.layaways,
        // The switches the automatic entries read: the payments and the delivery of a plan go by `layaway`.
        flowsOff: async ({ organization_id, store_id }) => ({
          automatic:
            !(await this.fiscalGate.isAreaEnabled(organization_id, store_id, 'accounting')) ||
            (!!this.planFeatures && !(await this.planFeatures.isEnabled('auto_accounting', store_id))),
          layaway: !(await this.fiscalGate.isSubflowEnabled(organization_id, store_id, 'layaway')),
        }),
        comingStock: ({ store_id }, run_id) => new ImportRunStockPreview(this.prisma, this.registry).read(store_id, run_id),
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
