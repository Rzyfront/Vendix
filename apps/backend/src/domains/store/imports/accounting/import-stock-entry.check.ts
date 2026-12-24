import { Injectable, Logger, Optional } from '@nestjs/common';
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
  block: null,
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function blockOf(keys: string[]): ImportStockEntryBlock | null {
  if (keys.length === 0) return null;
  const concepts = keys.map((key) => `«${mappingConceptLabel(key)}»`).join(' y ');
  return {
    message:
      keys.length === 1
        ? `No podemos cargar el inventario: la cuenta de ${concepts} no sirve. Corrígela en Mapeo de cuentas o carga sin la cantidad.`
        : `No podemos cargar el inventario: las cuentas de ${concepts} no sirven. Corrígelas en Mapeo de cuentas o carga sin la cantidad.`,
    mapping_keys: keys,
    path: IMPORT_ACCOUNT_MAPPINGS_PATH,
  };
}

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
    const target = this.registry.get('inventory_adjustments') as unknown as Partial<PlansInitialStock> | undefined;
    const lines = (await target?.initialStockPlan?.(run.store_id, run.id)) ?? [];
    if (lines.length === 0) return null;
    if (!(await this.applies(run))) return { ...NOT_APPLIES };
    const amounts = lines
      .filter((line) => line.emits)
      .map((line) => new Prisma.Decimal(line.unit_cost).times(line.quantity).toDecimalPlaces(2));
    const posted = amounts.filter((amount) => amount.gt(0));
    const accounts = posted.length > 0 ? await this.accounts(run) : null;
    return {
      applies: true,
      entries_count: posted.length,
      total: posted.reduce((sum, amount) => sum.plus(amount), new Prisma.Decimal(0)).toFixed(2),
      debit_account: accounts?.debit ?? null,
      credit_account: accounts?.credit ?? null,
      without_cost: amounts.length - posted.length,
      block: accounts?.block ?? null,
    };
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
    return {
      applies: true,
      entries_count: entries,
      total: loading && confirmed && confirmed.entries_count >= known ? confirmed.total : found.total,
      debit_account: confirmed?.debit_account ?? null,
      credit_account: confirmed?.credit_account ?? null,
      without_cost: loading ? Math.max(found.without_cost, confirmed?.without_cost ?? 0) : found.without_cost,
      block: null,
      created: found.created,
      in_process: entries - found.created - found.missing,
      missing: found.missing,
      missing_products: found.missing > 0 ? await this.missingProducts(run) : [],
    };
  }

  /** «Continuar» a load with stock still to write: the accounts must work now. */
  async blockOnContinue(run: StagingRunRecord): Promise<ImportStockEntryBlock | null> {
    const confirmed = this.snapshotOf(run);
    if (!confirmed?.applies || confirmed.entries_count === 0) return null;
    const found = await this.totals(run);
    if (found.created + found.in_process + found.missing >= confirmed.entries_count) return null;
    if (!(await this.applies(run))) return null;
    return (await this.accounts(run)).block;
  }

  /** The two gates of the engine: the subflow of the store and its plan. */
  private async applies(run: StagingRunRecord): Promise<boolean> {
    if (!(await this.fiscalGate.isSubflowEnabled(run.organization_id, run.store_id, 'inventory'))) return false;
    return this.planFeatures ? this.planFeatures.isEnabled('auto_accounting', run.store_id) : true;
  }

  private async accounts(run: StagingRunRecord): Promise<Accounts> {
    const { organization_id, store_id } = run;
    const keys = [DEBIT_KEY, CREDIT_KEY];
    try {
      const entity = await this.fiscalScope.resolveAccountingEntityForFiscal({ organization_id, store_id });
      const configured: { mapping_key: string; code: string; origin: 'user' | 'system' }[] = [];
      for (const mapping_key of keys) {
        const found = await this.mappings.configuredMapping(organization_id, mapping_key, store_id);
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
      // Without a ledger to read them from the engine could not post either.
      this.logger.warn(`[ImportStockEntry] run=${run.public_id} accounts not available: ${(error as Error)?.message}`);
      return { debit: null, credit: null, block: blockOf(keys) };
    }
  }

  private snapshotOf(run: StagingRunRecord): ImportStockEntrySnapshot | null {
    const stored = record(record(record(run.context).confirm).stock_entry);
    return typeof stored.applies === 'boolean' ? (stored as unknown as ImportStockEntrySnapshot) : null;
  }

  /** `accounting_entry` effects of the initial loads of the run, with their entry. */
  private effects(run: StagingRunRecord): Prisma.Sql {
    return Prisma.sql`
      SELECT f."id", f."store_id", f."ref_status", f."product_id", f."variant_id", round(COALESCE(f."amount", 0), 2) AS amount,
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
