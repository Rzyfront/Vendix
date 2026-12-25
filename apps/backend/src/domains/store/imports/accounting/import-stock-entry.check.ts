import { HttpException, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FiscalGateService } from '@common/services/fiscal-gate.service';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  AccountMappingService,
  mappingConceptLabel,
} from '../../accounting/account-mappings/account-mapping.service';
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import type { InitialStockLine } from '../adapters/inventory-adjustments.import-target';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { ImportStockEntryAccount, ImportStockEntryProduct, ImportStockEntryView } from '../contracts/imports-contract';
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

export const IMPORT_ACCOUNT_MAPPINGS_PATH = '/admin/accounting/account-mappings';

const MISSING_LIMIT = 200;

export type ImportStockEntryBlock = NonNullable<ImportStockEntryView['block']>;

/** What the person confirmed (`import_runs.context.confirm.stock_entry`). */
export type ImportStockEntrySnapshot = Pick<
  ImportStockEntryView,
  'applies' | 'entries_count' | 'total' | 'debit_account' | 'credit_account' | 'without_cost'
>;

export const stockEntrySnapshot = (view: ImportStockEntryView): ImportStockEntrySnapshot => ({
  applies: view.applies,
  entries_count: view.entries_count,
  total: view.total,
  debit_account: view.debit_account,
  credit_account: view.credit_account,
  without_cost: view.without_cost,
});

interface PlansInitialStock {
  initialStockPlan(storeId: number, runId: number): Promise<InitialStockLine[]>;
}

/** Whose accounting: a run's store, or a location's (`null`: central warehouse). */
interface AccountingPlace {
  organization_id: number;
  store_id: number | null;
  public_id?: string;
}

interface Accounts {
  debit: ImportStockEntryAccount | null;
  credit: ImportStockEntryAccount | null;
  block: ImportStockEntryBlock | null;
}

interface EffectTotals {
  created: number;
  in_process: number;
  missing: number;
  without_cost: number;
  loaded: number;
  total: string;
}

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

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** The same product as the stock writer (`cost_amount`), so both round the same cent. */
const amountOf = (line: InitialStockLine): Prisma.Decimal =>
  new Prisma.Decimal(line.quantity * line.unit_cost).toDecimalPlaces(2);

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
    const lines = await this.plan(run);
    if (lines.length === 0) return null;
    const without_location = lines.filter((line) => line.location_id === null).length;
    const place = without_location > 0 && !(await this.hasWarehouse(run)) ? NO_WAREHOUSE : null;
    if (!(await this.applies(run))) return { ...NOT_APPLIES, without_location, block: place };
    const amounts = lines.filter((line) => line.emits && line.location_id !== null).map(amountOf);
    const posted = amounts.filter((amount) => amount.gt(0));
    const accounts = posted.length > 0 ? await this.accounts(run) : null;
    return {
      applies: true,
      entries_count: posted.length,
      total: posted.reduce((sum, amount) => sum.plus(amount), new Prisma.Decimal(0)).toFixed(2),
      debit_account: accounts?.debit ?? null,
      credit_account: accounts?.credit ?? null,
      without_cost: amounts.length - posted.length,
      without_location,
      block: accounts?.block ?? place,
    };
  }

  private async hasWarehouse(run: StagingRunRecord): Promise<boolean> {
    return (await this.prisma.inventory_locations.count({ where: { store_id: run.store_id, is_active: true } })) > 0;
  }

  /** From «Cargar» on: what the ledger already has of the stock the run wrote. */
  async result(run: StagingRunRecord): Promise<ImportStockEntryView | null> {
    const confirmed = this.snapshotOf(run);
    const found = await this.totals(run);
    if (!confirmed && found.loaded === 0) return null;
    if (confirmed && !confirmed.applies && found.created === 0) return { ...NOT_APPLIES };
    const loading = run.status === 'queued' || run.status === 'applying' || run.status === 'needs_input';
    const known = found.created + found.in_process + found.missing;
    // While it loads, the ones of the pages to come are also in process.
    const entries = loading ? Math.max(known, confirmed?.entries_count ?? 0) : known;
    if (!loading && found.loaded === 0) return null;
    const unclassified = found.created > 0 ? await this.unclassified(run) : 0;
    return {
      applies: true,
      entries_count: entries,
      total: loading && confirmed && confirmed.entries_count >= known ? confirmed.total : found.total,
      debit_account: confirmed?.debit_account ?? null,
      credit_account: confirmed?.credit_account ?? null,
      without_cost: loading ? Math.max(found.without_cost, confirmed?.without_cost ?? 0) : found.without_cost,
      without_location: 0,
      block: null,
      created: found.created,
      in_process: entries - found.created - found.missing,
      missing: found.missing,
      missing_products: found.missing > 0 ? await this.missingProducts(run) : [],
      ...(unclassified === null ? {} : { unclassified }),
    };
  }

  /**
   * «Continuar» a load with stock still to write: the accounts must work now.
   * `snapshot`: the store turned its inventory accounting on after «Cargar»,
   * so what is left does make entries and the result has to follow them.
   */
  async onContinue(run: StagingRunRecord): Promise<{ block: ImportStockEntryBlock | null; snapshot?: ImportStockEntrySnapshot }> {
    const confirmed = this.snapshotOf(run);
    if (!confirmed) return { block: null };
    try {
      if (!(await this.stockLeft(run)) || !(await this.applies(run))) return { block: null };
      const { block } = await this.accounts(run);
      if (block || confirmed.applies) return { block };
      const now = await this.planned(run);
      return { block: null, ...(now ? { snapshot: stockEntrySnapshot(now) } : {}) };
    } catch (error) {
      this.logger.warn(`[ImportStockEntry] run=${run.public_id} not checked to continue: ${(error as Error)?.message}`);
      return { block: NOT_CHECKED };
    }
  }

  /** Some row with stock and a cost has not been written yet (a row that failed is not one of them). */
  private async stockLeft(run: StagingRunRecord): Promise<boolean> {
    const lines = (await this.plan(run)).filter((line) => line.emits && line.location_id !== null && amountOf(line).gt(0));
    if (lines.length === 0) return false;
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
    return lines.some((line) => !done.has(line.row_id));
  }

  /**
   * Why the initial stock of ONE store cannot be loaded, or `null`. For the
   * organization adjustments (u3-19), whose rows go to several stores: each
   * one with its own accounts. `store_id: null` = the central warehouse.
   */
  async accountsBlock(place: { organization_id: number; store_id: number | null }): Promise<ImportStockEntryBlock | null> {
    try {
      if (!(await this.applies(place))) return null;
      const { block } = await this.accounts(place);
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

  private async plan(run: StagingRunRecord): Promise<InitialStockLine[]> {
    const target = this.registry.get('inventory_adjustments') as unknown as Partial<PlansInitialStock> | undefined;
    return (await target?.initialStockPlan?.(run.store_id, run.id)) ?? [];
  }

  /** The two gates of the engine: the subflow of the store and its plan. */
  private async applies(run: AccountingPlace): Promise<boolean> {
    if (!(await this.fiscalGate.isSubflowEnabled(run.organization_id, run.store_id, 'inventory'))) return false;
    if (!this.planFeatures) return true;
    return run.store_id === null
      ? this.planFeatures.isEnabledForOrganization('auto_accounting', run.organization_id)
      : this.planFeatures.isEnabled('auto_accounting', run.store_id);
  }

  private async accounts(run: AccountingPlace): Promise<Accounts> {
    const { organization_id, store_id } = run;
    const keys = [DEBIT_KEY, CREDIT_KEY];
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
        debit: account(DEBIT_KEY),
        credit: account(CREDIT_KEY),
        block: blockOf(keys.filter((key) => !byKey.get(key))),
      };
    } catch (error) {
      // A refusal (no ledger to read them from) stops the engine too; anything
      // else is a failure of this moment.
      this.logger.warn(`[ImportStockEntry] run=${run.public_id ?? '-'} store=${store_id} accounts not available: ${(error as Error)?.message}`);
      return { debit: null, credit: null, block: error instanceof HttpException ? blockOf(keys) : NOT_CHECKED };
    }
  }

  private snapshotOf(run: StagingRunRecord): ImportStockEntrySnapshot | null {
    const stored = record(record(record(run.context).confirm).stock_entry);
    return typeof stored.applies === 'boolean' ? (stored as unknown as ImportStockEntrySnapshot) : null;
  }

  /** `accounting_entry` effects of the initial loads of the run, with their entry. */
  private effects(run: StagingRunRecord): Prisma.Sql {
    return Prisma.sql`
      SELECT f."id", f."store_id", f."ref_id", f."ref_status", f."product_id", f."variant_id", round(COALESCE(f."amount", 0), 2) AS amount,
        EXISTS (SELECT 1 FROM "accounting_entries" e
          WHERE e."organization_id" = ${run.organization_id} AND e."source_type" = ${INVENTORY_ADJUSTED_SOURCE_TYPE}
            AND e."source_id" = f."ref_id") AS posted
      FROM "import_run_effects" f
      JOIN "inventory_adjustments" a ON a."id" = f."ref_id" AND a."organization_id" = ${run.organization_id}
        AND a."adjustment_type" = 'initial_load'
      WHERE ${tenantSql({ store_id: run.store_id }, 'f')} AND f."run_id" = ${run.id}
        AND f."kind" = 'accounting_entry' AND f."ref_table" = 'inventory_adjustments'`;
  }

  private async totals(run: StagingRunRecord): Promise<EffectTotals> {
    const [found] = await importScopedQueryRaw<EffectTotals[]>(
      this.prisma.withoutScope() as never,
      importScopedSql`
        SELECT COUNT(*)::int AS loaded,
          COUNT(*) FILTER (WHERE x.posted)::int AS created,
          COUNT(*) FILTER (WHERE NOT x.posted AND x."ref_status" = 'emit_pending')::int AS in_process,
          COUNT(*) FILTER (WHERE NOT x.posted AND x."ref_status" = 'pending')::int AS missing,
          COUNT(*) FILTER (WHERE NOT x.posted AND x."ref_status" = 'none')::int AS without_cost,
          COALESCE(SUM(x.amount) FILTER (WHERE x.posted OR x."ref_status" IN ('emit_pending', 'pending')), 0)::numeric(20, 2)::text AS total
        FROM (${this.effects(run)}) x
        WHERE ${tenantSql({ store_id: run.store_id }, 'x')}`,
    );
    return found;
  }

  /** Entries of the run with a line in the suspense account of its books; `null` = not read. */
  private async unclassified(run: StagingRunRecord): Promise<number | null> {
    const { organization_id, store_id } = run;
    try {
      const entity = await this.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id });
      const suspense = await this.mappings.previewSuspenseAccount(organization_id, entity.id);
      if (!suspense) return 0;
      const [found] = await importScopedQueryRaw<{ n: number }[]>(
        this.prisma.withoutScope() as never,
        importScopedSql`
          SELECT COUNT(*)::int AS n FROM (${this.effects(run)}) x
          WHERE ${tenantSql({ store_id }, 'x')} AND x.posted AND EXISTS (
            SELECT 1 FROM "accounting_entries" e
            JOIN "accounting_entry_lines" l ON l."entry_id" = e."id"
            JOIN "chart_of_accounts" c ON c."id" = l."account_id"
            WHERE e."organization_id" = ${organization_id} AND e."source_type" = ${INVENTORY_ADJUSTED_SOURCE_TYPE}
              AND e."source_id" = x."ref_id" AND c."accounting_entity_id" = ${entity.id} AND c."code" = ${suspense.code})`,
      );
      return found.n;
    } catch (error) {
      this.logger.warn(`[ImportStockEntry] run=${run.public_id} suspense account not read: ${(error as Error)?.message}`);
      return null;
    }
  }

  private async missingProducts(run: StagingRunRecord): Promise<ImportStockEntryProduct[]> {
    return importScopedQueryRaw<ImportStockEntryProduct[]>(
      this.prisma.withoutScope() as never,
      importScopedSql`
        SELECT x."product_id", x."variant_id", COALESCE(v."sku", p."sku") AS sku,
          CASE WHEN v."name" IS NULL THEN p."name" ELSE p."name" || ' - ' || v."name" END AS name, x.amount::text AS amount
        FROM (${this.effects(run)}) x
        JOIN "products" p ON p."id" = x."product_id" AND ${tenantSql({ store_id: run.store_id }, 'p')}
        LEFT JOIN "product_variants" v ON v."id" = x."variant_id"
        WHERE NOT x.posted AND x."ref_status" = 'pending'
        ORDER BY x."id" LIMIT ${MISSING_LIMIT}`,
    );
  }
}
