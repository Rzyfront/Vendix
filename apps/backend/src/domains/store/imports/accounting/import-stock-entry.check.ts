import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  AccountMappingService,
  mappingConceptLabel,
} from '../../accounting/account-mappings/account-mapping.service';
import { REPORT_ENTRY_STATUSES } from '../../accounting/reports/accounting-reports.service';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import type { ExistingCountLine, InitialStockLine } from '../adapters/inventory-adjustments.import-target';
import type { OrgInventoryAdjustmentsImportTarget } from '../adapters/org-adjustments/org-inventory-adjustments.import-target';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { ImportInventoryReconciliationView, ImportStockCountEntries, ImportStockEntryAccount, ImportStockEntryProduct, ImportStockEntryStoreView, ImportStockEntryView } from '../contracts/imports-contract';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { INVENTORY_ADJUSTED_SOURCE_TYPE } from '../revert/posterior-activity.probe';
import type { StagingRunRecord } from '../staging/staging.types';

/**
 * Entries of the initial stock of a run (odd/tasks/importador-universal.md
 * §18.4.2; accounting contract §3, exception of the importer).
 *
 * Como dueño de una tienda, antes de cargar quiero ver cuántos asientos se
 * registrarán, por cuánto y en qué cuentas, y al final saber de qué productos
 * falta alguno.
 *
 * Reads only: the accounting engine makes each entry after its page commits
 * (`inventory.adjusted`). Here the two accounts are decided with the rule of
 * the engine (`AccountMappingService`), so a broken one stops the load instead
 * of ending in the suspense account.
 */

/** What the engine debits and credits for an initial load (`onInventoryAdjusted`). */
const DEBIT_KEY = 'inventory.adjusted.inventory';
const CREDIT_KEY = 'inventory.initial_load.equity';

/** And for a count (§18.4.3): units it adds, and units it takes. */
const COUNT_KEYS = {
  surplus: { debit: DEBIT_KEY, credit: 'inventory.adjusted.surplus' },
  shrinkage: { debit: 'inventory.adjusted.shrinkage', credit: DEBIT_KEY },
} as const;
type CountSide = keyof typeof COUNT_KEYS;
const COUNT_SIDES = ['surplus', 'shrinkage'] as const satisfies readonly CountSide[];

const sideOf = (change: number): CountSide => (change > 0 ? 'surplus' : 'shrinkage');

type AdjustmentType = 'initial_load' | 'count_variance';

export const IMPORT_ACCOUNT_MAPPINGS_PATH = '/admin/accounting/account-mappings';

const MISSING_LIMIT = 200;

export type ImportStockEntryBlock = NonNullable<ImportStockEntryView['block']>;

/** What the person confirmed (`import_runs.context.confirm.stock_entry`). */
export type ImportStockEntrySnapshot = Pick<
  ImportStockEntryView,
  'applies' | 'entries_count' | 'total' | 'debit_account' | 'credit_account' | 'without_cost' | 'counts' | 'by_store'
>;

export const stockEntrySnapshot = (view: ImportStockEntryView): ImportStockEntrySnapshot => ({
  applies: view.applies,
  entries_count: view.entries_count,
  total: view.total,
  debit_account: view.debit_account,
  credit_account: view.credit_account,
  without_cost: view.without_cost,
  ...(view.counts ? { counts: view.counts } : {}),
  ...(view.by_store ? { by_store: view.by_store } : {}),
});

interface PlansInitialStock {
  initialStockPlan(storeId: number, runId: number): Promise<InitialStockLine[]>;
  existingCountPlan(storeId: number, runId: number): Promise<ExistingCountLine[]>;
}

/** The organization target places each line in the store of its location. */
type PlansOrgStock = Pick<OrgInventoryAdjustmentsImportTarget, 'orgStockPlan'>;

/** Everything a run will post of its stock. */
interface RunStockPlan {
  lines: InitialStockLine[];
  changes: ExistingCountLine[];
  /** The stock goes to several stores: each one is said apart. */
  by_store: boolean;
}

/** Store of the stock (`null`: central warehouse). */
type StoreKey = number | null;

/** What one store will post. */
type StorePreview = Omit<ImportStockEntryStoreView, 'store_name'> & { block: ImportStockEntryBlock | null };

const CENTRAL_NAME = 'Bodega central';

/** Whose accounting: a run's store, or a location's (`null`: central warehouse). */
interface AccountingPlace {
  organization_id: number;
  store_id: number | null;
  public_id?: string;
}

interface Accounts {
  /** Account of a key, when it works. */
  of(key: string): ImportStockEntryAccount | null;
  block: ImportStockEntryBlock | null;
}

interface EffectTotals {
  place_store_id: StoreKey;
  created: number;
  in_process: number;
  missing: number;
  without_cost: number;
  loaded: number;
  total: string;
}

const noTotals = (place_store_id: StoreKey): EffectTotals => ({
  place_store_id, created: 0, in_process: 0, missing: 0, without_cost: 0, loaded: 0, total: '0.00',
});

const NOT_APPLIES: ImportStockEntryView = {
  applies: false,
  entries_count: 0,
  total: '0.00',
  debit_account: null,
  credit_account: null,
  without_cost: 0,
  without_location: 0,
  block: null,
};

const NO_COUNT_ENTRIES: ImportStockCountEntries = { entries_count: 0, total: '0.00', debit_account: null, credit_account: null };

/** The load sets quantities of products the store has, and its accounting makes no entry of them. */
const COUNTS_WITHOUT_ENTRIES: NonNullable<ImportStockEntryView['counts']> = {
  surplus: NO_COUNT_ENTRIES,
  shrinkage: NO_COUNT_ENTRIES,
  without_cost: 0,
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The same product as the stock writer (`cost_amount`), so both round the same cent. */
const amountOf = (line: InitialStockLine): Prisma.Decimal =>
  new Prisma.Decimal(line.quantity * line.unit_cost).toDecimalPlaces(2);

const countAmountOf = (line: ExistingCountLine): Prisma.Decimal =>
  new Prisma.Decimal(Math.abs(line.change) * line.unit_cost).toDecimalPlaces(2);

const sumText = (amounts: readonly string[]): string => sum(amounts.map((amount) => new Prisma.Decimal(amount)));

/** The account all of them use, or none: the sum of several stores has no account of its own. */
const sharedAccount = (accounts: readonly (ImportStockEntryAccount | null)[]): ImportStockEntryAccount | null =>
  accounts.length > 0 && accounts.every((account) => account?.code === accounts[0]?.code && account?.name === accounts[0]?.name)
    ? accounts[0]
    : null;

const byPlace = (a: StoreKey, b: StoreKey): number => (a ?? Number.MAX_SAFE_INTEGER) - (b ?? Number.MAX_SAFE_INTEGER);

const sum = (amounts: readonly Prisma.Decimal[]): string => amounts.reduce((total, amount) => total.plus(amount), new Prisma.Decimal(0)).toFixed(2);

/** The accounts the engine will ask for: only the ones of the entries there are. */
const keysOf = (initial: boolean, sides: readonly CountSide[]): string[] => [
  ...new Set([...(initial ? [DEBIT_KEY, CREDIT_KEY] : []), ...sides.flatMap((side) => [COUNT_KEYS[side].debit, COUNT_KEYS[side].credit])]),
];

function blockOf(keys: string[], otherwise = ' o carga sin la cantidad'): ImportStockEntryBlock | null {
  if (keys.length === 0) return null;
  const concepts = keys.map((key) => `«${mappingConceptLabel(key)}»`).join(' y ');
  return {
    message:
      keys.length === 1
        ? `No podemos cargar el inventario: la cuenta de ${concepts} no sirve. Corrígela en Mapeo de cuentas${otherwise}.`
        : `No podemos cargar el inventario: las cuentas de ${concepts} no sirven. Corrígelas en Mapeo de cuentas${otherwise}.`,
    mapping_keys: keys,
    path: IMPORT_ACCOUNT_MAPPINGS_PATH,
  };
}

/** The accounts could not be read: nobody says they are wrong. */
const NOT_CHECKED: ImportStockEntryBlock = {
  message: 'No pudimos comprobar las cuentas del inventario. Intenta de nuevo en unos minutos o carga sin la cantidad.',
  mapping_keys: [],
  path: null,
};

/** The same, for a file that only brings stock. */
const STOCK_NOT_CHECKED: ImportStockEntryBlock = {
  ...NOT_CHECKED,
  message: 'No pudimos comprobar las cuentas del inventario. Intenta de nuevo en unos minutos.',
};

/** Nowhere to put it: with one warehouse the stock goes there, with several a card asks. */
const NO_WAREHOUSE: ImportStockEntryBlock = {
  message:
    'No podemos cargar el inventario: tu tienda no tiene ninguna bodega activa. Crea una en Inventario → Ubicaciones o carga sin la cantidad.',
  mapping_keys: [],
  path: null,
};

@Injectable()
export class ImportStockEntryCheck {
  private readonly logger = new Logger(ImportStockEntryCheck.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly registry: ImportTargetRegistry,
    private readonly mappings: AccountMappingService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly fiscalGate: FiscalGateService,
    /** Same optional gate as the engine: absent = on. */
    @Optional() private readonly planFeatures?: PlanFeatureGateService,
  ) {}

  /** Before loading: the entries the run will make; `null` when it loads no stock. */
  async preview(run: StagingRunRecord): Promise<ImportStockEntryView | null> {
    try {
      return await this.planned(run);
    } catch (error) {
      // The import still opens, and its stock waits until this can be read.
      this.logger.warn(`[ImportStockEntry] run=${run.public_id} preview not available: ${(error as Error)?.message}`);
      return { ...NOT_APPLIES, applies: true, block: NOT_CHECKED };
    }
  }

  private async planned(run: StagingRunRecord): Promise<ImportStockEntryView | null> {
    const { lines, changes, by_store } = await this.plan(run);
    if (lines.length === 0 && changes.length === 0) return null;
    const without_location = lines.filter((line) => line.location_id === null).length;
    const initial_lines: Record<string, number> = {};
    for (const { table_id, location_id } of lines) {
      if (location_id !== null) initial_lines[table_id] = (initial_lines[table_id] ?? 0) + 1;
    }
    const place = without_location > 0 && !(await this.hasWarehouse(run)) ? NO_WAREHOUSE : null;
    const location = by_store ? null : await this.onlyWarehouse(run, lines);
    const before = { initial_lines, ...(location ? { location } : {}) };
    const storeOf = (line: { store_id?: StoreKey }): StoreKey => (line.store_id === undefined ? run.store_id : line.store_id);
    const stores: StorePreview[] = [];
    for (const store_id of [...new Set([...lines, ...changes].map(storeOf))].sort(byPlace)) {
      stores.push(
        await this.previewOf(
          { organization_id: run.organization_id, store_id, public_id: run.public_id },
          lines.filter((line) => storeOf(line) === store_id),
          changes.filter((line) => storeOf(line) === store_id),
        ),
      );
    }
    const total = this.sumOf(stores);
    if (!by_store) return { ...total, without_location, block: stores[0].block ?? place, ...before };
    const names = await this.storeNames(run.organization_id, stores.map((store) => store.store_id));
    const blocked = stores.flatMap((store) => (store.block ? [this.blockOfStore(store.block, names.get(store.store_id) ?? '')] : []));
    return {
      ...total,
      without_location,
      block: this.blockOfStores(blocked) ?? place,
      ...before,
      by_store: stores.map(({ block: _block, ...store }) => ({ ...store, store_name: names.get(store.store_id) ?? '' })),
    };
  }

  /** The entries the stock of ONE store will make, in its accounts. */
  private async previewOf(place: AccountingPlace, lines: readonly InitialStockLine[], changes: readonly ExistingCountLine[]): Promise<StorePreview> {
    const { store_id } = place;
    if (!(await this.applies(place))) {
      // Without entries, the quantities of the products the store has change all the same.
      return {
        store_id, applies: false, entries_count: 0, total: '0.00', debit_account: null, credit_account: null, without_cost: 0, block: null,
        ...(changes.length > 0 ? { counts: COUNTS_WITHOUT_ENTRIES } : {}),
      };
    }
    const amounts = lines.filter((line) => line.emits && line.location_id !== null).map(amountOf);
    const in_balance = lines.filter((line) => !line.emits && line.location_id !== null).length;
    const posted = amounts.filter((amount) => amount.gt(0));
    const counted = changes.map((line) => ({ side: sideOf(line.change), amount: countAmountOf(line) }));
    const valued = counted.filter(({ amount }) => amount.gt(0));
    const keys = keysOf(posted.length > 0, COUNT_SIDES.filter((side) => valued.some((line) => line.side === side)));
    const accounts = keys.length > 0 ? await this.accounts(place, keys) : null;
    const entriesOf = (side: CountSide): ImportStockCountEntries => {
      const own = valued.filter((line) => line.side === side).map(({ amount }) => amount);
      const { debit, credit } = COUNT_KEYS[side];
      return {
        entries_count: own.length,
        total: sum(own),
        debit_account: own.length > 0 ? (accounts?.of(debit) ?? null) : null,
        credit_account: own.length > 0 ? (accounts?.of(credit) ?? null) : null,
      };
    };
    return {
      store_id,
      applies: true,
      entries_count: posted.length,
      total: sum(posted),
      debit_account: posted.length > 0 ? (accounts?.of(DEBIT_KEY) ?? null) : null,
      credit_account: posted.length > 0 ? (accounts?.of(CREDIT_KEY) ?? null) : null,
      without_cost: amounts.length - posted.length,
      block: accounts?.block ?? null,
      ...(in_balance > 0 ? { in_balance } : {}),
      ...(counted.length > 0
        ? { counts: { surplus: entriesOf('surplus'), shrinkage: entriesOf('shrinkage'), without_cost: counted.length - valued.length } }
        : {}),
    };
  }

  /** The figures of every store together: with one store, its own. */
  private sumOf(
    stores: readonly Omit<ImportStockEntryStoreView, 'store_name'>[],
  ): Pick<ImportStockEntryView, 'applies' | 'entries_count' | 'total' | 'debit_account' | 'credit_account' | 'without_cost' | 'counts'> {
    if (stores.length === 1) {
      const [{ applies, entries_count, total, debit_account, credit_account, without_cost, counts }] = stores;
      return { applies, entries_count, total, debit_account, credit_account, without_cost, ...(counts ? { counts } : {}) };
    }
    const posting = stores.filter((store) => store.entries_count > 0);
    const add = (of: (store: (typeof stores)[number]) => number): number => stores.reduce((total, store) => total + of(store), 0);
    const counts = stores.flatMap((store) => store.counts ?? []);
    const side = (kind: CountSide): ImportStockCountEntries => {
      const all = counts.map((count) => count[kind]);
      const own = all.filter((entries) => entries.entries_count > 0);
      const count = (key: 'entries_count' | 'created' | 'in_process' | 'missing') => all.reduce((total, entries) => total + (entries[key] ?? 0), 0);
      return {
        entries_count: count('entries_count'),
        total: sumText(all.map((entries) => entries.total)),
        debit_account: sharedAccount(own.map((entries) => entries.debit_account)),
        credit_account: sharedAccount(own.map((entries) => entries.credit_account)),
        ...(all.some((entries) => entries.created !== undefined)
          ? { created: count('created'), in_process: count('in_process'), missing: count('missing') }
          : {}),
      };
    };
    return {
      applies: stores.some((store) => store.applies),
      entries_count: add((store) => store.entries_count),
      total: sumText(stores.map((store) => store.total)),
      debit_account: sharedAccount(posting.map((store) => store.debit_account)),
      credit_account: sharedAccount(posting.map((store) => store.credit_account)),
      without_cost: add((store) => store.without_cost),
      ...(counts.length > 0
        ? { counts: { surplus: side('surplus'), shrinkage: side('shrinkage'), without_cost: counts.reduce((total, count) => total + count.without_cost, 0) } }
        : {}),
    };
  }

  /** As {@link accountsBlock} says it: which store has to fix its accounts. */
  private blockOfStore(block: ImportStockEntryBlock, name: string): ImportStockEntryBlock {
    const own = block.mapping_keys.length > 0 ? (blockOf(block.mapping_keys, '') as ImportStockEntryBlock) : STOCK_NOT_CHECKED;
    return { ...own, message: `${name}: ${own.message}` };
  }

  /** Every store with something to fix, in one block; `null` = none. */
  private blockOfStores(blocks: readonly ImportStockEntryBlock[]): ImportStockEntryBlock | null {
    if (blocks.length < 2) return blocks[0] ?? null;
    return {
      message: blocks.map((block) => block.message).join(' '),
      mapping_keys: [...new Set(blocks.flatMap((block) => block.mapping_keys))],
      path: blocks.find((block) => block.path)?.path ?? null,
    };
  }

  private async storeNames(organization_id: number, stores: readonly StoreKey[]): Promise<Map<StoreKey, string>> {
    const found = await importScopedQueryRaw<{ id: number; name: string }[]>(
      this.prisma.withoutScope() as never,
      importScopedSql`SELECT st."id", st."name" FROM "stores" st
        WHERE ${tenantSql({ organization_id }, 'st')} AND st."id" = ANY(${stores.filter((id) => id !== null)}::int[])`,
    );
    return new Map<StoreKey, string>([[null, CENTRAL_NAME], ...found.map((store) => [Number(store.id), store.name] as [StoreKey, string])]);
  }

  /** Name of the warehouse when all the initial stock goes to the same one. */
  private async onlyWarehouse(run: StagingRunRecord, lines: readonly InitialStockLine[]): Promise<string | null> {
    const [id, ...more] = new Set(lines.map((line) => line.location_id));
    if (typeof id !== 'number' || more.length > 0) return null;
    const found = await this.prisma.inventory_locations.findFirst({ where: { id, store_id: run.store_id }, select: { name: true } });
    return found?.name ?? null;
  }

  private async hasWarehouse(run: StagingRunRecord): Promise<boolean> {
    return (await this.prisma.inventory_locations.count({ where: { store_id: run.store_id, is_active: true } })) > 0;
  }

  /** From «Cargar» on: what the ledger already has of the stock the run wrote. */
  async result(run: StagingRunRecord): Promise<ImportStockEntryView | null> {
    const confirmed = this.snapshotOf(run);
    const initial = await this.totals(run, 'initial_load');
    const counted = { surplus: await this.totals(run, 'count_variance', 'surplus'), shrinkage: await this.totals(run, 'count_variance', 'shrinkage') };
    const all = [...initial, ...counted.surplus, ...counted.shrinkage];
    const count = (key: 'loaded' | 'created' | 'missing'): number => all.reduce((total, found) => total + found[key], 0);
    const [loaded, created, missing] = [count('loaded'), count('created'), count('missing')];
    if (!confirmed && loaded === 0) return null;
    if (confirmed && !confirmed.applies && created === 0) return { ...NOT_APPLIES };
    const loading = run.status === 'queued' || run.status === 'applying' || run.status === 'needs_input';
    if (!loading && loaded === 0) return null;
    const by_store = !!confirmed?.by_store || record(run.context).scope === 'organization';
    // What was confirmed of each store; the only one, when it is the one of the run.
    const asked = new Map<StoreKey, ImportStockEntrySnapshot>(
      by_store ? (confirmed?.by_store ?? []).map((store) => [store.store_id, store]) : confirmed ? [[run.store_id, confirmed]] : [],
    );
    const at = (found: readonly EffectTotals[], store_id: StoreKey): EffectTotals =>
      found.find((totals) => totals.place_store_id === store_id) ?? noTotals(store_id);
    const places = [...new Set([...asked.keys(), ...all.map((found) => found.place_store_id)])].sort(byPlace);
    const stores = places.map((store_id) =>
      this.resultOf(store_id, at(initial, store_id), at(counted.surplus, store_id), at(counted.shrinkage, store_id), asked.get(store_id), loading),
    );
    const posted = new Set(all.filter((found) => found.created > 0).map((found) => found.place_store_id));
    const suspense = await this.unclassified(run, [...posted]);
    const none_read = posted.size > 0 && suspense.unread.size === posted.size;
    const total = this.sumOf(stores);
    const names = by_store ? await this.storeNames(run.organization_id, places) : null;
    return {
      ...total,
      applies: true,
      without_location: 0,
      block: null,
      created: stores.reduce((n, store) => n + (store.created ?? 0), 0),
      in_process: stores.reduce((n, store) => n + (store.in_process ?? 0), 0),
      missing: stores.reduce((n, store) => n + (store.missing ?? 0), 0),
      missing_products: missing > 0 ? await this.missingProducts(run) : [],
      ...(none_read ? {} : { unclassified: [...suspense.of.values()].reduce((n, of) => n + of, 0) }),
      ...(names
        ? {
            by_store: stores.map((store) => ({
              ...store,
              store_name: names.get(store.store_id) ?? '',
              // Absent, the screen says of which store it is not known.
              ...(suspense.unread.has(store.store_id) ? {} : { unclassified: suspense.of.get(store.store_id) ?? 0 }),
            })),
          }
        : {}),
    };
  }

  /** What the ledger has of the stock of one store. */
  private resultOf(
    store_id: StoreKey,
    found: EffectTotals,
    surplus: EffectTotals,
    shrinkage: EffectTotals,
    confirmed: ImportStockEntrySnapshot | undefined,
    loading: boolean,
  ): Omit<ImportStockEntryStoreView, 'store_name'> {
    const known = found.created + found.in_process + found.missing;
    // While it loads, the ones of the pages to come are also in process.
    const entries = loading ? Math.max(known, confirmed?.entries_count ?? 0) : known;
    const counts =
      confirmed?.counts || surplus.loaded + shrinkage.loaded > 0
        ? {
            surplus: this.countResult(surplus, confirmed?.counts?.surplus, loading),
            shrinkage: this.countResult(shrinkage, confirmed?.counts?.shrinkage, loading),
            without_cost: Math.max(surplus.without_cost + shrinkage.without_cost, loading ? (confirmed?.counts?.without_cost ?? 0) : 0),
          }
        : null;
    const made = surplus.created + surplus.in_process + surplus.missing + shrinkage.created + shrinkage.in_process + shrinkage.missing;
    return {
      store_id,
      applies: confirmed?.applies === true || known + made > 0,
      entries_count: entries,
      total: loading && confirmed && confirmed.entries_count >= known ? confirmed.total : found.total,
      debit_account: confirmed?.debit_account ?? null,
      credit_account: confirmed?.credit_account ?? null,
      without_cost: loading ? Math.max(found.without_cost, confirmed?.without_cost ?? 0) : found.without_cost,
      created: found.created,
      in_process: entries - found.created - found.missing,
      missing: found.missing,
      ...(counts ? { counts } : {}),
    };
  }

  /**
   * What the stock is worth against the balance of its account group, read as
   * «Conciliación de inventario» does (last snapshot of each product and
   * warehouse; posted and voided entries). `null` = nothing to compare, or it
   * could not be read: the result is shown without it.
   */
  async reconciliation(run: Pick<StagingRunRecord, 'organization_id' | 'store_id' | 'public_id'>): Promise<ImportInventoryReconciliationView | null> {
    const { organization_id, store_id } = run;
    try {
      const entity = await this.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id });
      const code = (await this.accounts(run, [DEBIT_KEY])).of(DEBIT_KEY)?.code;
      if (!code) return null;
      const account_code = code.slice(0, 4);
      // Books shared by several stores: each store sees its own part of both sides.
      const shared = (await this.fiscalScope.getFiscalScope(organization_id)) === 'ORGANIZATION';
      const ownStock = shared ? Prisma.sql`AND i."store_id" = ${store_id}` : Prisma.empty;
      const ownEntries = shared ? Prisma.sql`AND e."store_id" = ${store_id}` : Prisma.empty;
      const [found] = await importScopedQueryRaw<{ inventory: string; balance: string }[]>(
        this.prisma.withoutScope() as never,
        importScopedSql`
          SELECT
            (SELECT COALESCE(SUM(x."total_value"), 0) FROM (
              SELECT DISTINCT ON (s."location_id", s."product_id", s."product_variant_id") s."total_value"
              FROM "inventory_valuation_snapshots" s
              JOIN "inventory_locations" i ON i."id" = s."location_id" ${ownStock}
              WHERE ${tenantSql({ organization_id }, 's')} AND s."accounting_entity_id" = ${entity.id}
              ORDER BY s."location_id", s."product_id", s."product_variant_id", s."snapshot_at" DESC, s."id" DESC
            ) x)::numeric(20, 2)::text AS inventory,
            (SELECT COALESCE(SUM(l."debit_amount" - l."credit_amount"), 0)
              FROM "accounting_entries" e
              JOIN "accounting_entry_lines" l ON l."entry_id" = e."id"
              JOIN "chart_of_accounts" c ON c."id" = l."account_id"
              WHERE ${tenantSql({ organization_id }, 'e')} AND e."accounting_entity_id" = ${entity.id} ${ownEntries}
                AND e."status"::text = ANY(${[...REPORT_ENTRY_STATUSES]}::text[])
                AND c."accounting_entity_id" = ${entity.id} AND c."code" LIKE ${`${account_code}%`}
            )::numeric(20, 2)::text AS balance`,
      );
      const inventory = new Prisma.Decimal(found.inventory);
      const balance = new Prisma.Decimal(found.balance);
      if (inventory.isZero() && balance.isZero()) return null;
      return { inventory: inventory.toFixed(2), account_code, balance: balance.toFixed(2), matches: inventory.equals(balance) };
    } catch (error) {
      this.logger.warn(`[ImportStockEntry] run=${run.public_id} inventory not compared: ${(error as Error)?.message}`);
      return null;
    }
  }

  /** Whether the run loaded stock with a cost and no entry, as D17 = «Sí» asks (§6.4). */
  async leftWithoutEntry(run: Pick<StagingRunRecord, 'id' | 'store_id'>): Promise<boolean> {
    const [found] = await importScopedQueryRaw<{ left_out: boolean }[]>(
      this.prisma.withoutScope() as never,
      importScopedSql`SELECT EXISTS (SELECT 1 FROM "import_run_effects" f
        WHERE f."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'f')}
          AND f."kind" = 'accounting_entry' AND f."ref_table" = 'inventory_adjustments'
          AND f."ref_status" = 'skipped_by_decision' AND f."amount" <> 0) AS left_out`,
    );
    return !!found?.left_out;
  }

  private countResult(found: EffectTotals, confirmed: ImportStockCountEntries | undefined, loading: boolean): ImportStockCountEntries {
    const known = found.created + found.in_process + found.missing;
    const entries = loading ? Math.max(known, confirmed?.entries_count ?? 0) : known;
    return {
      entries_count: entries,
      total: loading && confirmed && confirmed.entries_count >= known ? confirmed.total : found.total,
      debit_account: confirmed?.debit_account ?? null,
      credit_account: confirmed?.credit_account ?? null,
      created: found.created,
      in_process: entries - found.created - found.missing,
      missing: found.missing,
    };
  }

  /**
   * «Continuar» a load with stock still to write: the accounts must work now.
   * `snapshot`: the store turned its inventory accounting on after «Cargar»,
   * so what is left does make entries and the result has to follow them. With
   * several stores, each one has its own accounts and its own switch.
   */
  async onContinue(run: StagingRunRecord): Promise<{ block: ImportStockEntryBlock | null; snapshot?: ImportStockEntrySnapshot }> {
    const confirmed = this.snapshotOf(run);
    if (!confirmed) return { block: null };
    try {
      const { by_store, stores } = await this.keysLeft(run);
      const blocked = new Map<StoreKey, ImportStockEntryBlock>();
      let turned_on = false;
      for (const [store_id, keys] of stores) {
        const place = { organization_id: run.organization_id, store_id, public_id: run.public_id };
        if (keys.length === 0 || !(await this.applies(place))) continue;
        const { block } = await this.accounts(place, keys);
        if (block) {
          blocked.set(store_id, block);
          continue;
        }
        const before = by_store ? confirmed.by_store?.find((store) => store.store_id === store_id) : confirmed;
        turned_on ||= !before?.applies;
      }
      if (blocked.size > 0) {
        if (!by_store) return { block: [...blocked.values()][0] };
        const names = await this.storeNames(run.organization_id, [...blocked.keys()]);
        return { block: this.blockOfStores([...blocked].map(([store_id, block]) => this.blockOfStore(block, names.get(store_id) ?? ''))) };
      }
      if (!turned_on) return { block: null };
      const now = await this.planned(run);
      return { block: null, ...(now ? { snapshot: stockEntrySnapshot(now) } : {}) };
    } catch (error) {
      this.logger.warn(`[ImportStockEntry] run=${run.public_id} not checked to continue: ${(error as Error)?.message}`);
      return { block: NOT_CHECKED };
    }
  }

  /** Accounts, by store, of the stock with a cost that has not been written yet (a row that failed is not one of them). */
  private async keysLeft(run: StagingRunRecord): Promise<{ by_store: boolean; stores: Map<StoreKey, string[]> }> {
    const plan = await this.plan(run);
    const lines = plan.lines.filter((line) => line.emits && line.location_id !== null && amountOf(line).gt(0));
    const counts = plan.changes.filter((line) => countAmountOf(line).gt(0));
    const stores = new Map<StoreKey, string[]>();
    if (lines.length === 0 && counts.length === 0) return { by_store: plan.by_store, stores };
    const written = await importScopedQueryRaw<{ id: bigint | number }[]>(
      this.prisma.withoutScope() as never,
      importScopedSql`
        SELECT s."id" FROM "import_staging_rows" s
        JOIN "import_tables" t ON t."id" = s."table_id" AND t."run_id" = s."run_id"
        JOIN "import_row_outcomes" o ON o."run_id" = s."run_id" AND o."source_id" = t."source_id"
          AND o."table_key" = t."table_key" AND o."row_number" = s."row_number"
        WHERE ${tenantSql({ store_id: run.store_id }, 's')} AND s."run_id" = ${run.id} AND o."outcome" IN ('created', 'updated')`,
    );
    const done = new Set(written.map((row) => Number(row.id)));
    const left = (line: { row_id: number }): boolean => !done.has(line.row_id);
    const storeOf = (line: { store_id?: StoreKey }): StoreKey => (line.store_id === undefined ? run.store_id : line.store_id);
    const [pending, changes] = [lines.filter(left), counts.filter(left)];
    for (const store_id of new Set([...pending, ...changes].map(storeOf))) {
      const own = changes.filter((line) => storeOf(line) === store_id);
      stores.set(
        store_id,
        keysOf(pending.some((line) => storeOf(line) === store_id), COUNT_SIDES.filter((side) => own.some((line) => sideOf(line.change) === side))),
      );
    }
    return { by_store: plan.by_store, stores };
  }

  /**
   * Why the initial stock of ONE store cannot be loaded, or `null`. For the
   * organization adjustments (u3-19), whose rows go to several stores: each
   * one with its own accounts. `store_id: null` = the central warehouse.
   */
  async accountsBlock(place: { organization_id: number; store_id: number | null }): Promise<ImportStockEntryBlock | null> {
    try {
      if (!(await this.applies(place))) return null;
      const { block } = await this.accounts(place, [DEBIT_KEY, CREDIT_KEY]);
      if (!block) return null;
      return block.mapping_keys.length > 0 ? blockOf(block.mapping_keys, '') : STOCK_NOT_CHECKED;
    } catch (error) {
      this.logger.warn(`[ImportStockEntry] store=${place.store_id} accounts not checked: ${(error as Error)?.message}`);
      return STOCK_NOT_CHECKED;
    }
  }

  /**
   * Whether the engine makes entries for the stock of one store (`null`: the
   * central warehouse, which has no books when each store files on its own).
   * `null` = it could not be read.
   */
  async posts(place: { organization_id: number; store_id: number | null }): Promise<boolean | null> {
    try {
      return await this.applies(place);
    } catch (error) {
      this.logger.warn(`[ImportStockEntry] store=${place.store_id} accounting not checked: ${(error as Error)?.message}`);
      return null;
    }
  }

  /** The stock of the store of the run and, when the file goes to several, the one of each store. */
  private async plan(run: StagingRunRecord): Promise<RunStockPlan> {
    const own = this.registry.get('inventory_adjustments') as unknown as Partial<PlansInitialStock> | undefined;
    const lines = (await own?.initialStockPlan?.(run.store_id, run.id)) ?? [];
    const changes = (await own?.existingCountPlan?.(run.store_id, run.id)) ?? [];
    const org = this.registry.get('org_inventory_adjustments') as unknown as Partial<PlansOrgStock> | undefined;
    const placed = await org?.orgStockPlan?.(run);
    return {
      lines: [...lines, ...(placed?.initial ?? [])],
      changes: [...changes, ...(placed?.counts ?? [])].filter((line) => line.change !== 0),
      by_store: !!placed && placed.initial.length + placed.counts.length > 0,
    };
  }

  /**
   * The two gates of the engine: the subflow of the store and its plan. A
   * subflow that could not be read throws: answered as «off», the stock would
   * enter without its entry and nobody would say it.
   */
  private async applies(run: AccountingPlace): Promise<boolean> {
    if (!(await this.fiscalGate.isSubflowEnabled(run.organization_id, run.store_id, 'inventory', undefined, 'throw'))) return false;
    if (!this.planFeatures) return true;
    return run.store_id === null
      ? this.planFeatures.isEnabledForOrganization('auto_accounting', run.organization_id)
      : this.planFeatures.isEnabled('auto_accounting', run.store_id);
  }

  private async accounts(run: AccountingPlace, keys: readonly string[]): Promise<Accounts> {
    const { organization_id, store_id } = run;
    try {
      const entity = await this.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id });
      const configured: { mapping_key: string; code: string; origin: 'user' | 'system' }[] = [];
      for (const mapping_key of keys) {
        const found = await this.mappings.configuredMapping(organization_id, mapping_key, store_id ?? undefined);
        if (found) configured.push({ mapping_key, code: found.account_code, origin: found.origin });
      }
      const { decisions } = await this.mappings.decideManyInPlan(organization_id, entity.id, configured);
      const byKey = new Map(configured.map((entry, i) => [entry.mapping_key, decisions[i]?.account ?? null]));
      const account = (key: string): ImportStockEntryAccount | null => {
        const found = byKey.get(key);
        return found ? { code: found.code, name: found.name } : null;
      };
      return {
        of: account,
        block: blockOf(keys.filter((key) => !byKey.get(key))),
      };
    } catch (error) {
      // A refusal (no ledger to read them from) stops the engine too; anything
      // else is a failure of this moment.
      this.logger.warn(`[ImportStockEntry] run=${run.public_id ?? '-'} store=${store_id} accounts not available: ${(error as Error)?.message}`);
      return { of: () => null, block: error instanceof HttpException ? blockOf([...keys]) : NOT_CHECKED };
    }
  }

  private snapshotOf(run: StagingRunRecord): ImportStockEntrySnapshot | null {
    const stored = record(record(record(run.context).confirm).stock_entry);
    return typeof stored.applies === 'boolean' ? (stored as unknown as ImportStockEntrySnapshot) : null;
  }

  /** `accounting_entry` effects of the stock of the run, with their entry; `type`: only the initial loads, or the counts. */
  private effects(run: StagingRunRecord, type?: AdjustmentType, side?: CountSide): Prisma.Sql {
    const types: AdjustmentType[] = type ? [type] : ['initial_load', 'count_variance'];
    const change = side ? Prisma.sql`AND a."quantity_change" ${side === 'surplus' ? Prisma.sql`> 0` : Prisma.sql`< 0`}` : Prisma.empty;
    return Prisma.sql`
      SELECT f."id", f."store_id", l."store_id" AS place_store_id, f."ref_id", f."ref_status", f."product_id", f."variant_id", round(COALESCE(f."amount", 0), 2) AS amount,
        EXISTS (SELECT 1 FROM "accounting_entries" e
          WHERE e."organization_id" = ${run.organization_id} AND e."source_type" = ${INVENTORY_ADJUSTED_SOURCE_TYPE}
            AND e."source_id" = f."ref_id") AS posted
      FROM "import_run_effects" f
      JOIN "inventory_adjustments" a ON a."id" = f."ref_id" AND a."organization_id" = ${run.organization_id}
        AND a."adjustment_type"::text = ANY(${types}::text[]) ${change}
      JOIN "inventory_locations" l ON l."id" = a."location_id" AND l."organization_id" = ${run.organization_id}
      WHERE ${tenantSql({ store_id: run.store_id }, 'f')} AND f."run_id" = ${run.id}
        AND f."kind" = 'accounting_entry' AND f."ref_table" = 'inventory_adjustments'`;
  }

  private async totals(run: StagingRunRecord, type: AdjustmentType, side?: CountSide): Promise<EffectTotals[]> {
    const found = await importScopedQueryRaw<EffectTotals[]>(
      this.prisma.withoutScope() as never,
      importScopedSql`
        SELECT x.place_store_id, COUNT(*)::int AS loaded,
          COUNT(*) FILTER (WHERE x.posted)::int AS created,
          COUNT(*) FILTER (WHERE NOT x.posted AND x."ref_status" = 'emit_pending')::int AS in_process,
          COUNT(*) FILTER (WHERE NOT x.posted AND x."ref_status" = 'pending')::int AS missing,
          COUNT(*) FILTER (WHERE NOT x.posted AND x."ref_status" = 'none' AND x.amount = 0)::int AS without_cost,
          COALESCE(SUM(x.amount) FILTER (WHERE x.posted OR x."ref_status" IN ('emit_pending', 'pending')), 0)::numeric(20, 2)::text AS total
        FROM (${this.effects(run, type, side)}) x
        WHERE ${tenantSql({ store_id: run.store_id }, 'x')}
        GROUP BY x.place_store_id`,
    );
    return found.map((row) => ({ ...row, place_store_id: row.place_store_id === null ? null : Number(row.place_store_id) }));
  }

  /**
   * Entries of the run with a line in the suspense account of the books of each
   * store. `unread`: the stores that could not be read, and only them. What is in that account is read once and apart:
   * asked for each product, a load Postgres has no statistics of yet went over
   * every entry of the organization each time (104 s for 400 products, u5-38).
   */
  private async unclassified(run: StagingRunRecord, stores: readonly StoreKey[]): Promise<{ of: Map<StoreKey, number>; unread: ReadonlySet<StoreKey> }> {
    const { organization_id } = run;
    const of = new Map<StoreKey, number>();
    const unread = new Set<StoreKey>();
    for (const store_id of stores) {
      try {
        const entity = await this.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id });
        const suspense = await this.mappings.previewSuspenseAccount(organization_id, entity.id);
        if (!suspense) continue;
        const [found] = await importScopedQueryRaw<{ n: number }[]>(
          this.prisma.withoutScope() as never,
          importScopedSql`
            WITH suspense AS MATERIALIZED (
              SELECT DISTINCT e."source_id" FROM "chart_of_accounts" c
              JOIN "accounting_entry_lines" l ON l."account_id" = c."id"
              JOIN "accounting_entries" e ON e."id" = l."entry_id"
              WHERE c."accounting_entity_id" = ${entity.id} AND c."code" = ${suspense.code}
                AND e."organization_id" = ${organization_id} AND e."source_type" = ${INVENTORY_ADJUSTED_SOURCE_TYPE}
            ), stock AS MATERIALIZED (${this.effects(run)})
            SELECT COUNT(*)::int AS n FROM stock x JOIN suspense s ON s."source_id" = x."ref_id"
            WHERE ${tenantSql({ store_id: run.store_id }, 'x')} AND x.place_store_id IS NOT DISTINCT FROM ${store_id}::int AND x.posted`,
        );
        of.set(store_id, found.n);
      } catch (error) {
        unread.add(store_id);
        this.logger.warn(`[ImportStockEntry] run=${run.public_id} store=${store_id ?? 'central'} suspense account not read: ${(error as Error)?.message}`);
      }
    }
    return { of, unread };
  }

  /** Whatever store of the organization the product is of: the stock may be in the warehouse of another. */
  private async missingProducts(run: StagingRunRecord): Promise<ImportStockEntryProduct[]> {
    return importScopedQueryRaw<ImportStockEntryProduct[]>(
      this.prisma.withoutScope() as never,
      importScopedSql`
        SELECT x."product_id", x."variant_id", COALESCE(v."sku", p."sku") AS sku,
          CASE WHEN v."name" IS NULL THEN p."name" ELSE p."name" || ' - ' || v."name" END AS name, x.amount::text AS amount
        FROM (${this.effects(run)}) x
        JOIN "products" p ON p."id" = x."product_id"
        JOIN "stores" st ON st."id" = p."store_id" AND ${tenantSql({ organization_id: run.organization_id }, 'st')}
        LEFT JOIN "product_variants" v ON v."id" = x."variant_id"
        WHERE ${tenantSql({ store_id: run.store_id }, 'x')} AND NOT x.posted AND x."ref_status" = 'pending'
        ORDER BY x."id" LIMIT ${MISSING_LIMIT}`,
    );
  }
}
