import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FiscalProcessReadinessService } from '../../../../../common/services/fiscal-process-readiness.service';
import { FiscalScopeService } from '../../../../../common/services/fiscal-scope.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { AccountMappingService } from '../../../accounting/account-mappings/account-mapping.service';
import { FiscalPeriodsService } from '../../../accounting/fiscal-periods/fiscal-periods.service';
import { JournalEntriesService } from '../../../accounting/journal-entries/journal-entries.service';
import { AccountsPayableService } from '../../../accounts-payable/accounts-payable.service';
import { AccountsReceivableService } from '../../../accounts-receivable/accounts-receivable.service';
import { importScopedExecuteRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { query, storedDigitsWanted, type Db, type Tenant } from './accounting-table-reader';
import { ChartOfAccountsImportTarget } from './chart-of-accounts.import-target';
import { JournalEntriesImportTarget } from './journal-entries.import-target';
import { OpeningBalancesImportTarget, PAYABLES_KEY } from './opening-balances.import-target';
import {
  OpeningPortfolioImportTarget,
  ReceivablesOpeningImportTarget,
  portfolioFields,
  type NewPortfolioDocument,
  type PortfolioDeps,
  type PortfolioParty,
} from './receivables-opening.import-target';

/** Opening payables (§5.3.4 «CxP de apertura»): the other side of `receivables-opening.import-target.ts` (u3-12). */

export const PAYABLES_OPENING_FIELDS = portfolioFields({
  tax_id: { label: 'NIT o documento del proveedor', synonyms: ['nit', 'nit proveedor', 'documento proveedor', 'identificacion', 'identificación', 'identificacion proveedor'] },
  name: { label: 'Proveedor', synonyms: ['proveedor', 'nombre proveedor', 'nombre del proveedor', 'razon social', 'razón social', 'tercero', 'acreedor'] },
  balance_synonyms: ['por pagar', 'saldo por pagar'],
});

const text = (value: unknown): string | null => {
  const out = value === null || value === undefined ? '' : String(value).trim();
  return out === '' ? null : out;
};

export class PayablesOpeningImportTarget extends OpeningPortfolioImportTarget {
  constructor(deps: PortfolioDeps, private readonly payables: Pick<AccountsPayableService, 'createFromEvent'>) {
    super(
      {
        key: 'payables_opening',
        documents: 'accounts_payable',
        party_target: 'suppliers',
        party_type: 'supplier',
        party_document: 'tax_id',
        upsert_updates_party: true,
        receipt_key: 'ap_id',
        source_type: 'import_opening_payable',
        mapping_key: PAYABLES_KEY,
        side: 'credit',
        entry_label: 'Cuenta por pagar de apertura',
        fields: PAYABLES_OPENING_FIELDS,
        texts: { party: { the: 'el proveedor', one: 'proveedor', many: 'proveedores', where: 'Proveedores' }, account: 'Cuentas por pagar', movement: 'compra' },
      },
      deps,
    );
  }

  protected async storedParties(db: Db, tenant: Tenant, digits: readonly string[], names: readonly string[]): Promise<PortfolioParty[]> {
    const found = await query<{ id: number; tax_id: string | null; name: string }>(
      db,
      importScopedSql`WITH wanted AS (SELECT unnest(${[...digits]}::text[]) AS digits)
        SELECT s."id", s."tax_id", s."name" FROM "suppliers" s
        WHERE ${tenantSql({ organization_id: tenant.organization_id }, 's')} AND s."state"::text <> 'archived'
          AND (s."store_id" = ${tenant.store_id} OR s."store_id" IS NULL)
          AND (${storedDigitsWanted(Prisma.sql`s."tax_id"`)}
            OR lower(regexp_replace(btrim(s."name"), '\\s+', ' ', 'g')) = ANY(${[...names]}::text[]))
        ORDER BY s."id"`,
    );
    return found.map((s) => ({ id: Number(s.id), tax_id: s.tax_id, names: [s.name] }));
  }

  protected comingParty(data: Record<string, unknown>): Omit<PortfolioParty, 'id'> {
    return { tax_id: text(data.tax_id), names: [text(data.name)].filter((n): n is string => !!n) };
  }

  protected createDocument(tx: Db, { party_id, ...document }: NewPortfolioDocument): Promise<{ id: number }> {
    return this.payables.createFromEvent({ ...document, supplier_id: party_id }, tx);
  }

  /** Its payments lock the row and read it again: the `FOR UPDATE` of the undo is enough. */
  protected async lockPayments(): Promise<void> {}

  /** `accounts_payable` has no columns for the cancellation: the reason goes to its notes. */
  protected async cancelDocument(tx: Db, scope: { store_id: number }, id: number, reason: string): Promise<void> {
    await importScopedExecuteRaw(
      tx,
      importScopedSql`UPDATE "accounts_payable" SET "status" = 'cancelled', "balance" = 0,
          "notes" = concat_ws(E'\n', NULLIF("notes", ''), ${reason}::text), "updated_at" = (now() AT TIME ZONE 'UTC')
        WHERE "id" = ${id} AND ${tenantSql({ store_id: scope.store_id })}`,
    );
  }
}

/**
 * Registers the opening receivables and payables targets (u3-12). Provider of
 * `ImportsModule`, next to `OpeningBalancesImportTargetsRegistrar` (§16.3: the
 * parent adds the line when it integrates the unit, imports the modules that
 * export both services and runs `prisma-singleton:audit`).
 */
@Injectable()
export class OpeningPortfolioImportTargetsRegistrar implements OnModuleInit {
  constructor(
    private readonly registry: ImportTargetRegistry,
    private readonly prisma: StorePrismaService,
    private readonly entries: JournalEntriesService,
    private readonly periods: FiscalPeriodsService,
    private readonly fiscalScope: FiscalScopeService,
    private readonly mappings: AccountMappingService,
    private readonly readiness: FiscalProcessReadinessService,
    private readonly receivables: AccountsReceivableService,
    private readonly payables: AccountsPayableService,
  ) {}

  onModuleInit(): void {
    const deps: PortfolioDeps = {
      prisma: this.prisma,
      entries: this.entries,
      periods: this.periods,
      fiscalScope: this.fiscalScope,
      mappings: this.mappings,
      readiness: this.readiness,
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
    };
    this.registry.register(new ReceivablesOpeningImportTarget(deps, this.receivables));
    this.registry.register(new PayablesOpeningImportTarget(deps, this.payables));
  }
}
